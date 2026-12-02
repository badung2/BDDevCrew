import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Disposer, HostPluginModule } from '../src/kernel/shared/types';
import { writeError } from './log';
import { getLocalServ, LOCAL_SERV_PATH } from './localServ';
import { claudeQuotaSource, fetchRouterQuota } from '../electron/plugins/agent-claude/routerQuota';
import type { RuntimeAssetsProjection } from '../src/kernel/shared/types';

export const TERMINAL_METHODS = ['pane-terminal:create', 'pane-terminal:write', 'pane-terminal:resize', 'pane-terminal:kill', 'pane-terminal:list', 'pane-terminal:shells', 'pane-terminal:ports'];
const notifications = new Set(['pane-terminal:write', 'pane-terminal:resize']);
type Frame = { id?: string; event?: string; payload?: unknown; ready?: boolean; reset?: boolean; seq?: number; value?: unknown; error?: string; private?: boolean; daemonId?: string };
type Request = { id: string; method: string; payload?: unknown };
export type RemoteTarget = { url: string; code: string };

export async function startDaemonClient(target?: RemoteTarget, verifyOnly = false) {
  let child: ChildProcess | undefined;
  let socket: any;
  let ready = false;
  let closed = false;
  let cursor = 0;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let disconnected = false;
  let daemonId: string | undefined;
  const clientId = randomUUID();
  const listeners = new Set<(topic: string, payload: unknown) => void>();
  const pending = new Map<string, { frame: Request; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const shared = !target ? await getLocalServ() : null;
  const remoteLink = target?.url ?? (shared ? 'ws://127.0.0.1:' + shared.port + LOCAL_SERV_PATH : undefined);
  const pairingCode = shared?.key ?? target?.code;
  delete process.env.BDDEVCREW_PAIRING_CODE;
  delete process.env.BDDEVCREW_CF_ACCESS_JWT;
  let probeError: Error | undefined;
  function send(frame: Request) {
    if (child?.connected) child.send(frame, () => {});
    else if (socket?.readyState === 1) socket.send(JSON.stringify(frame));
  }
  function receive(frame: Frame) {
    if (frame.reset) {
      cursor = frame.seq || 0;
      if (disconnected) for (const l of listeners) l('daemon:replay-gap', {});
    }
    if (frame.event) {
      if (!frame.private) {
        if (typeof frame.seq !== 'number' || frame.seq <= cursor) return;
        cursor = frame.seq;
      }
      for (const l of listeners) l(frame.event, frame.payload);
      return;
    }
    if (frame.ready) {
      cursor = Math.max(cursor, frame.seq || 0);
      ready = true;
      const wasDisconnected = disconnected;
      const restarted = Boolean(daemonId && frame.daemonId && daemonId !== frame.daemonId);
      daemonId = frame.daemonId;
      disconnected = false;
      if (restarted) {
        for (const p of pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('서버가 재시작돼 진행 중인 요청을 다시 보내지 않았어.'));
        }
        pending.clear();
      } else {
        for (const p of pending.values()) send(p.frame);
      }
      if (wasDisconnected) for (const l of listeners) l('daemon:reconnected', { restarted });
      return;
    }
    if (!frame.id) return;
    const p = pending.get(frame.id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(frame.id);
    if (frame.error) p.reject(new Error(frame.error)); else p.resolve(frame.value);
  }
  function connect() {
    if (closed) return;
    const url = new URL(remoteLink!);
    if (url.username || url.password || url.search || url.hash ||
        (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && url.hostname === '127.0.0.1'))) {
      throw new Error('보안 연결은 wss:// 주소만 허용해.');
    }
    if (pairingCode?.length !== 43 || !/^[A-Za-z0-9_-]+$/.test(pairingCode)) throw new Error('BDDEVCREW_PAIRING_CODE가 없거나 유효하지 않습니다.');
    const WS = require('ws');
    const headers: Record<string, string> = { Authorization: 'Bearer ' + pairingCode };
    const connection = new WS(url, { headers, maxPayload: 16 * 1024 * 1024,
      handshakeTimeout: 8000, followRedirects: false, perMessageDeflate: url.protocol === 'wss:' });
    socket = connection;
    connection.on('open', () => connection.send(JSON.stringify({ since: cursor, clientId, daemonId })));
    connection.on('message', (incoming: Buffer) => {
      if (socket !== connection) return;
      try { receive(JSON.parse(incoming.toString())); } catch (err) { writeError('ui', 'remote-frame', err); }
    });
    function failProbe(message: string) {
      probeError = new Error(message);
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(probeError); }
      pending.clear();
    }
    if (verifyOnly) {
      connection.on('unexpected-response', (_request: unknown, response: {statusCode?: number; destroy: () => void}) => {
        const status = response.statusCode;
        const denied = status === 401 || status === 403;
        failProbe(denied ? `인증이 거부됐어 (HTTP ${status}). 서버 콘솔의 페어링 코드를 확인해 주세요.`
          : status && status >= 300 && status < 400 ? '서버 주소가 다른 곳으로 이동했어. WSS 주소를 확인해 주세요.'
          : `데몬 연결이 거부됐어 (HTTP ${status ?? '?'}).`);
        response.destroy();
        connection.terminate();
      });
    }
    connection.on('error', (err: unknown) => {
      if (!verifyOnly) writeError('ui', 'remote-socket', err);
      else if (!probeError) failProbe('데몬에 연결하지 못했습니다. 주소와 네트워크를 확인해 주세요.');
    });
    connection.on('close', () => {
      if (socket !== connection) return;
      ready = false;
      for (const [id, p] of pending) {
        if (!notifications.has(p.frame.method)) continue;
        clearTimeout(p.timer);
        pending.delete(id);
        p.reject(new Error("데몬 연결이 끊겨 터미널 입력을 다시 보내지 않았어."));
      }
      disconnected = true;
      for (const l of listeners) l('daemon:disconnected', {});
      if (!closed && !verifyOnly) reconnect = setTimeout(connect, 1600);
      if (!closed && verifyOnly && !probeError) failProbe('인증 확인을 끝내기 전에 데몬 연결이 닫혔어.');
    });
  }
  if (target || shared) {
    if (!remoteLink) throw new Error('--connect requires a WebSocket URL');
    connect();
  } else {
    child = fork(path.join(__dirname, 'daemon.cjs'), ['--local'], {
      execPath: process.execPath, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.on('message', (frame: Frame) => receive(frame));
    child.on('error', (err) => writeError('ui', 'local-daemon', err));
    child.on('exit', () => {
      ready = false;
      for (const l of listeners) l('daemon:disconnected', {});
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('로컬 데몬이 종료되었습니다.')); }
      pending.clear();
    });
  }

  function invoke(method: string, payload?: unknown, timeout = method === 'pane-chat:translateThinking' ? 120_000 : 30_000) {
    return new Promise<unknown>((resolve, reject) => {
      if (probeError) { reject(probeError); return; }
      if (!ready && notifications.has(method)) { reject(new Error('데몬이 연결된 뒤 다시 입력해 주세요.')); return; }
      if (closed || pending.size >= 128) { reject(new Error('데몬 연결이 없거나 요청이 너무 많습니다.')); return; }
      const id = randomUUID();
      const frame = { id, method, payload };
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('데몬 응답 시간 초과: ' + method));
      }, timeout);
      pending.set(id, { frame, resolve, reject, timer });
      if (ready) send(frame);
    });
  }
  return {
    remote: Boolean(target), shared: Boolean(shared), invoke,
    subscribe(fn: (topic: string, payload: unknown) => void): Disposer {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    close() {
      closed = true;
      if (reconnect) clearTimeout(reconnect);
      if (socket) socket.close();
      if (child?.connected) child.disconnect();
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('UI가 종료되었습니다.')); }
      pending.clear();
    },
  };
}
export type DaemonClient = Awaited<ReturnType<typeof startDaemonClient>>;

export function daemonHost(getClient: () => DaemonClient, methods: readonly string[]): HostPluginModule {
  return {
    activate(ctx) {
      for (const method of methods) {
        if (notifications.has(method)) ctx.rpc.onNotify(method, (p) => {
          void getClient().invoke(method, p).catch((err) => writeError('ui', method, err));
        });
        else ctx.rpc.handle(method, (p) => {
          const client = getClient();
          if (!client.remote && method === 'agent-claude:quota.get' &&
              claudeQuotaSource(String(ctx.config.get().configDir || '')) === '9Router') {
            return fetchRouterQuota().catch((error) => ({
              adapterId: 'agent-claude', sourceLabel: '9Router · 대시보드', buckets: [], updatedAt: null,
              error: error.message,
            }));
          }
          return client.invoke(method, p);
        });
      }
      const assets = methods.find((name) => name.endsWith(':assets.scan'));
      if (assets) ctx.host.registerRuntimeAssetProvider({
        adapterPluginId: ctx.pluginId,
        adapterLabel: ctx.manifest.name,
        scanAssets: (cwd) => getClient().invoke(assets, { cwd }) as Promise<RuntimeAssetsProjection>,
      });

    },
  };
}
