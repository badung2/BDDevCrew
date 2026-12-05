import http from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { portableServerPairing } from './portableRun';
import { createRuntime, DaemonUserError } from './runtime';
import { localIpcCaller, type RuntimeCaller } from './runtimeCaller';
import { WorkspacePathError } from './projects';
import { createRequestMemo } from './requestMemo';
import { formatLocalTimestamp, writeError } from './log';
import { DEFAULT_SERV_PORT, LOCAL_SERV_PATH, reserveDaemon } from './localServ';
import { createMobileHttp, MOBILE_WS_PATH } from './mobileHttp';
import { createPairedDevices } from './pairedDevices';
import { createServerPairing, desktopPairingPaths } from './serverPairing';
import path from 'node:path';
import { runningVersion } from './management';
import { CREW_PLUGIN_RPC } from '../src/shared/crewPluginProtocol';
import { McpProbeError } from './crewPlugins';

declare const __BUILD_TIME__: string;

type Frame = { id?: string; method?: string; payload?: unknown; since?: number; clientId?: string; daemonId?: string };
type Emit = (message: any) => void;
const remoteCrewPluginMethods = new Set<string>(Object.values(CREW_PLUGIN_RPC));

async function main() {
  const local = process.argv.includes('--local');
  if (!local) console.log(`[${runningVersion}]-[${typeof __BUILD_TIME__ === 'undefined' ? '빌드 시각 미상' : formatLocalTimestamp(__BUILD_TIME__, false)}]`);
  const port = Number(process.env.BDDEVCREW_PORT || DEFAULT_SERV_PORT);
  if (!local && (!Number.isInteger(port) || port < 1024 || port > 65535)) throw new Error('Invalid BDDEVCREW_PORT');
  const localEndpoint = reserveDaemon(local ? null : port);
  const publicUrl = process.env.BDDEVCREW_PUBLIC_URL ?? 'wss://bddc.badung.net/bddevcrew';
  delete process.env.BDDEVCREW_SERVER_MODE;
  delete process.env.BDDEVCREW_PAIRING_CODE;
  delete process.env.BDDEVCREW_CF_ACCESS_JWT;
  delete process.env.ELECTRON_RUN_AS_NODE;
  const daemonId = randomUUID();
  const subscribers = new Map<Emit, string>();
  let seq = 0;
  let bytes = 0;
  const events: Array<{ frame: any; bytes: number }> = [];
  const requests = createRequestMemo();
  const HIGH_FREQ_EVENT_RE = /^(?:subagent:(?:delta|stream)|agent(?:-[a-z0-9]+)?:event|terminal:data)$/;
  const streamEventCounts = new Map<string, number>();
  const flushStreamEvents = () => {
    if (local || streamEventCounts.size === 0) return;
    const summary = Array.from(streamEventCounts.entries()).map(([k, n]) => `${k}×${n}`).join(', ');
    streamEventCounts.clear();
    console.log(formatLocalTimestamp(), 'TX', '[stream]', summary);
  };
  const streamLogTimer = !local ? setInterval(flushStreamEvents, 10_000) : null;
  streamLogTimer?.unref?.();
  const trace = (direction: string, method: string, result = '') => {
    if (!local) console.log(formatLocalTimestamp(), direction, method, result);
  };
  const runtime = await createRuntime((topic, payload, targetConnectionId) => {
    if (targetConnectionId) {
      const notice = { event: topic, payload, private: true };
      for (const [emit, id] of subscribers) if (id === targetConnectionId) emit(notice);
      return;
    }
    const frame = { event: topic, payload, seq: ++seq };
    const size = Buffer.byteLength(JSON.stringify(frame));
    if (size <= 2_000_000) {
      events.push({ frame, bytes: size });
      bytes += size;
      while (events.length > 2048 || bytes > 2_000_000) bytes -= events.shift()!.bytes;
    } else {
      events.length = 0;
      bytes = 0;
    }
    if (subscribers.size) {
      if (HIGH_FREQ_EVENT_RE.test(topic)) streamEventCounts.set(topic, (streamEventCounts.get(topic) || 0) + 1);
      else trace('TX', topic, 'event');
    }
    for (const emit of subscribers.keys()) emit(frame);
  });
  const dispatch = async (msg: Frame, emit: Emit, caller: RuntimeCaller) => {
    const { trustedLocal } = caller;
    if (Number.isSafeInteger(msg?.since)) {
      const start = msg.since || 0;
      const oldest = events[0]?.frame.seq ?? seq + 1;
      if ((msg.daemonId && msg.daemonId !== daemonId) || start < oldest - 1 || start > seq) emit({ reset: true, seq });
      else for (const { frame } of events) if (frame.seq > start) emit(frame);
      emit({ ready: true, seq, daemonId });
      return;
    }
    if (!msg || typeof msg.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(msg.id)
      || typeof msg.method !== 'string' || !/^[a-z][a-z0-9-]*:[a-zA-Z0-9.-]{1,65}$/.test(msg.method)) return;
    const { id, method } = msg as Required<Frame>;
    const logMethod = runtime.hasMethod(method) ? method : '<unregistered>';
    const fail = (stage: string, error: unknown, safeError?: { code: string; message: string }, message = safeError?.message) => {
      const requestId = randomBytes(8).toString('hex');
      writeError('daemon', logMethod, error, { requestId, stage, payload: msg.payload, safeError });
      const reason = message ?? '서버에서 요청을 처리하지 못했습니다. 데몬 오류 로그를 확인해 주세요.';
      return { id, requestId, errorCode: safeError?.code, error: `${reason} (요청 ID: ${requestId})` };
    };
    // Authentication and OS dialogs stay local. Remote uses accounts already signed in on host.
    if (!trustedLocal && (method.includes(':auth.') || (
      method.endsWith('.toggle') && !/^(workflow|bot|schedule):/.test(method) && !remoteCrewPluginMethods.has(method)
    ))) {
      emit(fail('policy', undefined, { code: 'LOCAL_ONLY', message: '이 설정은 서버에서 직접 변경해야 합니다.' }));
      return;
    }
    trace('RX', logMethod);
    const connectionBound = method === 'pane-artifact:watch' || method === 'pane-artifact:unwatch'
      || method.startsWith('pane-chat:remoteUpload');
    const key = (connectionBound ? caller.connectionId : caller.clientId) + ':' + id;
    const response = await requests.run(key, async () => {
      let stage = 'validation';
      try {
        return { id, value: await runtime.invoke(method, msg.payload, caller, () => { stage = 'handler'; }) };
      } catch (error) {
        if (error instanceof DaemonUserError) return fail('validation', error, { code: error.code, message: error.message });
        const message = error instanceof WorkspacePathError || error instanceof McpProbeError ? error.message.slice(0, 240) : undefined;
        return fail(stage, error, undefined, message);
      }
    }, () => fail('capacity', undefined, { code: 'SERVER_BUSY', message: '서버에 처리 중인 요청이 너무 많습니다.' }));
    trace('TX', logMethod, 'error' in response ? 'error' : 'ok');
    emit(response);
  };
  let close = () => {};
  let stopped = false;
  const shutdown = async () => {
    if (stopped) return;
    stopped = true;
    if (streamLogTimer) clearInterval(streamLogTimer);
    flushStreamEvents();
    close();
    const deadline = setTimeout(() => process.exit(1), 3500);
    deadline.unref();
    await runtime.dispose();
    process.exit(0);
  };
  process.on('disconnect', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  if (local) {
    if (!process.send || !process.connected) throw new Error('Local daemon requires inherited IPC');
    const emit: Emit = (frame) => { if (process.connected) process.send?.(frame, () => {}); };
    subscribers.set(emit, localIpcCaller.connectionId);
    process.on('message', (msg: Frame) => void dispatch(msg, emit, localIpcCaller));

    emit({ ready: true, seq, daemonId });
    return;
  }
  const advertised = publicUrl ? new URL(publicUrl) : new URL(`ws://127.0.0.1:${port}/bddevcrew`);
  if (advertised.pathname === LOCAL_SERV_PATH) throw new Error('Reserved WebSocket path');
  if (publicUrl && (advertised.protocol !== 'wss:' || advertised.username || advertised.password || advertised.search || advertised.hash)) {
    throw new Error('BDDEVCREW_PUBLIC_URL must be a wss URL without credentials or query');
  }
  const devices = createPairedDevices();
  const legacyPairing = portableServerPairing();
  const printPairingCode = (code: string) => console.log('BDDevCrew 페어링 코드:', code);
  const pairing = createServerPairing(devices, printPairingCode);
  const pairPaths = desktopPairingPaths(advertised.pathname);
  const { WebSocketServer } = require('ws');
  let mobile: ReturnType<typeof createMobileHttp> | undefined;
  const mobileSockets = new Map<string, Set<any>>();
  if (publicUrl) try {
    const { readMobileSecrets } = require('./mobile-secrets.cjs');
    const credentials = readMobileSecrets();
    if (credentials) {
      const assets = require(path.join(__dirname, 'mobile-assets.cjs')) as Record<string, string>;
      const update = process.env.BDDEVCREW_UPDATE_RESULT;
      const updateStatus = update === 'current' || update === 'updated' || update === 'unavailable' ? update : 'unknown';
      mobile = createMobileHttp({
        ...credentials,
        serverPairing: legacyPairing,
        pairingExchange: { devices, consume: pairing.consume },
        serverInfo: { version: process.env.BDDEVCREW_PORTABLE_VERSION, updateStatus },
        origin: new URL('https://' + advertised.host),
        assets,
      });
      mobile.onSessionRevoked((sessionId) => {
        const set = mobileSockets.get(sessionId);
        if (!set) return;
        for (const ws of set) {
          try { ws.close(4001, 'Session revoked'); } catch {}
        }
        mobileSockets.delete(sessionId);
      });
    }
  } catch (err) {
    writeError('daemon', 'mobile-init', err);
    console.error('BDDevCrew 휴대폰 접속이 비활성화되었습니다. 보호된 설정과 앱 파일을 확인해 주세요.');
  }
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url && pairPaths.has(req.url)) { void pairing.handle(req, res); }
    else if (mobile && (req.url === '/mobile' || req.url?.startsWith('/mobile/'))) { void mobile.handle(req, res); }
    else res.writeHead(404).end();
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
    perMessageDeflate: {
      threshold: 1024,
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      concurrencyLimit: 8,
    },
  });
  const legacyExpected = legacyPairing.map((key) => Buffer.from('Bearer ' + key));
  const localExpected = Buffer.from('Bearer ' + localEndpoint!.key);
  const equals = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);
  server.on('upgrade', (req, socket, head) => {
    if (req.url === MOBILE_WS_PATH) {
      const mobileAuth = mobile?.authorizeUpgrade(req);
      if (!mobileAuth) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      if (wss.clients.size >= 16) { socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, (ws: any) => wss.emit('connection', ws, false, mobileAuth.sessionId));
      return;
    }
    const supplied = Buffer.from(req.headers.authorization || '');
    const localPath = req.url === LOCAL_SERV_PATH;
    const trustedLocal = localPath && socket.remoteAddress === '127.0.0.1' && req.headers.host === '127.0.0.1:' + port &&
      !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'] && equals(supplied, localExpected);
    const remoteAuthorized = () => {
      const authorization = req.headers.authorization;
      return legacyExpected.some((expected) => equals(supplied, expected)) ||
        (authorization?.startsWith('Bearer ') && devices.verifyDeviceToken(authorization.slice(7), 'desktop'));
    };
    if (!trustedLocal && (localPath || req.url !== advertised.pathname || !remoteAuthorized())) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    if (wss.clients.size >= 16) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws: any) => wss.emit('connection', ws, trustedLocal, undefined));
  });
  wss.on('connection', (ws: any, trustedLocal: boolean, mobileSessionId?: string) => {
    const connectionId = randomUUID();
    const caller: RuntimeCaller = { webContentsId: -1, connectionId, clientId: mobileSessionId ?? connectionId, trustedLocal };
    if (mobileSessionId) {
      let set = mobileSockets.get(mobileSessionId);
      if (!set) { set = new Set(); mobileSockets.set(mobileSessionId, set); }
      set.add(ws);
    }
    let alive = true;
    const heartbeat = setInterval(() => { if (!alive) ws.terminate(); else { alive = false; ws.ping(); } }, 25_000);
    ws.on('pong', () => { alive = true; });
    const emit: Emit = (frame) => {
      if (ws.readyState !== 1) return;
      if (ws.bufferedAmount > 12_000_000) { ws.terminate(); return; }
      ws.send(JSON.stringify(frame));
    };
    ws.on('message', (data: Buffer) => {
      try {
        const frame = JSON.parse(data.toString()) as Frame;
        if (!subscribers.has(emit)) {
          if (!Number.isSafeInteger(frame?.since)) { ws.close(1008); return; }
          if (typeof frame.clientId === 'string' && /^[a-f0-9-]{36}$/i.test(frame.clientId)) {
            caller.clientId = (trustedLocal ? 'local:' : mobileSessionId ? 'mobile:' : 'remote:') + frame.clientId;
          }
          void dispatch(frame, emit, caller); // Replay before admitting live events.
          subscribers.set(emit, connectionId);
        } else void dispatch(frame, emit, caller);
      } catch (error) { writeError('daemon', 'parse', error); }
    });
    ws.on('error', (error: unknown) => writeError('daemon', 'socket', error));
    ws.on('close', () => {
      clearInterval(heartbeat);
      subscribers.delete(emit);
      if (mobileSessionId) {
        const set = mobileSockets.get(mobileSessionId);
        set?.delete(ws);
        if (set?.size === 0) mobileSockets.delete(mobileSessionId);
      }
      runtime.closeCaller(connectionId);
    });
  });
  close = () => { for (const ws of wss.clients) ws.terminate(); wss.close(); server.close(); };
  server.once('error', (error) => { writeError('daemon', 'listen', error); console.error(error.message); void shutdown(); });
  server.listen(port, '127.0.0.1', () => {
    if (process.env.BDDEVCREW_PORTABLE_MODE === 'serv' && process.connected) process.send?.('portable-serv-ready');
    console.log('BDDevCrew 연결 주소:', advertised.href);
    printPairingCode(pairing.code());
  });
}
process.on('uncaughtExceptionMonitor', (error) => writeError('daemon', 'uncaught', error));
void main().catch((error) => { writeError('daemon', 'start', error); console.error(error.message); process.exit(1); });
