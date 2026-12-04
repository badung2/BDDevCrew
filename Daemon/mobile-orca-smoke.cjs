const assert = require('node:assert/strict');
const http = require('node:http');
const { randomBytes, randomUUID } = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const WebSocket = require('ws');

const root = path.resolve(__dirname, '..');
const assets = require(path.join(root, 'dist-electron', 'mobile-assets.cjs'));
const { createMobileHttp, MOBILE_WS_PATH } = require('esbuild').buildSync({
  entryPoints: [path.join(root, 'Daemon', 'mobileHttp.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
}).outputFiles.map((f) => {
  const mod = { exports: {} };
  new Function('exports', 'require', 'module', f.text)(mod.exports, require, mod);
  return mod.exports;
})[0];

const PROXY_HEADER = 'x-bddevcrew-mobile-proxy';
const ORIGIN = 'https://bddc.badung.net';
const HOST = 'bddc.badung.net';

function req(port, reqPath, opts = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method: opts.method || 'GET',
        headers: {
          Host: HOST,
          'x-forwarded-proto': 'https',
          ...opts.headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    r.on('error', reject);
    if (opts.body) r.write(opts.body);
    r.end();
  });
}

async function runHttpAndWsAuthTest() {
  const pairing = randomBytes(32).toString('base64url');
  const interactivePairing = randomBytes(32).toString('base64url');
  const serverPairing = randomBytes(32).toString('base64url');
  const proxyToken = randomBytes(32).toString('base64url');

  const mobile = createMobileHttp({
    origin: new URL(ORIGIN),
    pairing,
    interactivePairing,
    serverPairing,
    proxyToken,
    assets,
    serverInfo: { version: '0.1.17', updateStatus: 'current' },
  });

  const { WebSocketServer } = WebSocket;
  const wss = new WebSocketServer({ noServer: true });
  const activeSockets = new Map();
  mobile.onSessionRevoked((sid) => {
    for (const ws of activeSockets.get(sid) || []) ws.close(4001, 'revoked');
    activeSockets.delete(sid);
  });

  const server = http.createServer((rq, rs) => {
    if (rq.url === '/mobile' || rq.url?.startsWith('/mobile/')) void mobile.handle(rq, rs);
    else rs.writeHead(404).end();
  });
  server.on('upgrade', (rq, sock, head) => {
    const auth = mobile.authorizeUpgrade(rq);
    if (!auth) {
      sock.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(rq, sock, head, (ws) => {
      let set = activeSockets.get(auth.sessionId);
      if (!set) { set = new Set(); activeSockets.set(auth.sessionId, set); }
      set.add(ws);
      ws.on('close', () => set.delete(ws));
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        if (Number.isSafeInteger(msg.since)) {
          ws.send(JSON.stringify({ ready: true, seq: 0, daemonId: 'test-daemon' }));
        } else if (msg.id) {
          ws.send(JSON.stringify({ id: msg.id, value: { ok: true, method: msg.method } }));
        }
      });
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    // 1. Missing proxy token -> 404
    const noProxy = await req(port, '/mobile/api/status');
    assert.equal(noProxy.status, 404, 'missing proxy header must return 404');

    const edge = { [PROXY_HEADER]: proxyToken };

    // 2. Unauthenticated status -> paired: false
    const st0 = await req(port, '/mobile/api/status', { headers: edge });
    assert.equal(st0.status, 200);
    assert.deepEqual(JSON.parse(st0.body.toString()), { paired: false });

    // 3. Static HTML & gzipped app.js
    const htmlRes = await req(port, '/mobile/', { headers: { ...edge, 'Accept-Encoding': 'gzip' } });
    assert.equal(htmlRes.status, 200);
    const htmlText = htmlRes.headers['content-encoding'] === 'gzip'
      ? gunzipSync(htmlRes.body).toString('utf8')
      : htmlRes.body.toString('utf8');
    assert.ok(htmlText.includes('data-crew-mobile="true"'), 'index.html should include mobile marker');
    assert.ok(String(htmlRes.headers['content-security-policy']).includes('wss://bddc.badung.net'), 'CSP must allow wss same-host');

    const jsRes = await req(port, '/mobile/app.js', { headers: { ...edge, 'Accept-Encoding': 'gzip' } });
    assert.equal(jsRes.status, 200);
    assert.equal(jsRes.headers['content-encoding'], 'gzip', 'app.js must be gzip-compressed');
    const jsRaw = gunzipSync(jsRes.body).toString('utf8');
    assert.ok(jsRaw.length > 500_000, 'mobile bundle should include full PC plugin suite');

    // 4. Unauthenticated WS upgrade -> 401
    await assert.rejects(
      () => new Promise((res, rej) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_WS_PATH}`, {
          headers: { ...edge, Host: HOST, 'x-forwarded-proto': 'https', Origin: ORIGIN },
        });
        ws.once('open', () => { ws.close(); res(); });
        ws.once('unexpected-response', (_r, resp) => rej(new Error(`HTTP ${resp.statusCode}`)));
        ws.once('error', rej);
      }),
      /HTTP 401/
    );

    // 5. Wrong code -> 401
    const badPair = await req(port, '/mobile/api/pair', {
      method: 'POST',
      headers: { ...edge, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'invalid' }),
    });
    assert.equal(badPair.status, 401);

    // 6. Valid mobile pairing code -> 200 + HttpOnly cookie + full scope
    const goodPair = await req(port, '/mobile/api/pair', {
      method: 'POST',
      headers: { ...edge, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairing }),
    });
    assert.equal(goodPair.status, 200);
    const pairJson = JSON.parse(goodPair.body.toString());
    assert.equal(pairJson.paired, true);
    assert.equal(pairJson.scope, 'full');
    assert.equal(pairJson.wsPath, '/mobile/ws');
    const setCookie = goodPair.headers['set-cookie']?.[0] || '';
    assert.ok(setCookie.startsWith('__Secure-bdcrew-mobile='), 'cookie header present');
    assert.ok(setCookie.includes('HttpOnly') && setCookie.includes('Secure') && setCookie.includes('SameSite=Strict'));
    const cookieHeader = setCookie.split(';', 1)[0];

    // 7. Authenticated WS upgrade with cookie -> succeeds & completes handshake + RPC
    const ws = new WebSocket(`ws://127.0.0.1:${port}${MOBILE_WS_PATH}`, {
      headers: { ...edge, Host: HOST, 'x-forwarded-proto': 'https', Origin: ORIGIN, Cookie: cookieHeader },
    });
    const closedPromise = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
    await new Promise((resolve, reject) => {
      ws.once('open', () => {
        ws.send(JSON.stringify({ since: 0, clientId: randomUUID() }));
      });
      ws.once('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        assert.equal(frame.ready, true);
        resolve();
      });
      ws.once('error', reject);
    });

    // 8. Also test daemon restart survivability: new createMobileHttp with same pairing keys accepts existing cookie!
    const restarted = createMobileHttp({
      origin: new URL(ORIGIN),
      pairing,
      interactivePairing,
      serverPairing,
      proxyToken,
      assets,
    });
    const survived = restarted.authorizeUpgrade({
      url: MOBILE_WS_PATH,
      socket: { remoteAddress: '127.0.0.1' },
      headers: { ...edge, host: HOST, 'x-forwarded-proto': 'https', origin: ORIGIN, cookie: cookieHeader },
    });
    assert.ok(survived && survived.sessionId.startsWith('mobile:'), 'cookie survives daemon restart');

    // 9. Logout revokes cookie and closes active WS with 4001
    const out = await req(port, '/mobile/api/logout', {
      method: 'POST',
      headers: { ...edge, Origin: ORIGIN, Cookie: cookieHeader, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(out.status, 200);
    const closeCode = await closedPromise;
    assert.equal(closeCode, 4001, 'logout must close live mobile WS with 4001');

    // 10. Server desktop pairing code is also accepted for mobile pairing
    const desktopPair = await req(port, '/mobile/api/pair', {
      method: 'POST',
      headers: { ...edge, Origin: ORIGIN, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: serverPairing }),
    });
    assert.equal(desktopPair.status, 200, 'desktop server pairing code must also work on mobile');

    console.log('[mobile-orca-smoke] HTTP, gzip, CSP, HMAC cookie, WS upgrade, restart survival & logout revocation PASSED');
  } finally {
    wss.close();
    server.close();
  }
}

async function runRealDaemonWsRpcTest() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-mobile-smoke-'));
  const port = 27000 + Math.floor(Math.random() * 10000);
  const daemonPath = path.join(root, 'dist-electron', 'daemon.cjs');
  const child = spawn(process.execPath, [daemonPath], {
    cwd: root,
    env: {
      ...process.env,
      BDDEVCREW_HOME: tmpHome,
      BDDEVCREW_PORT: String(port),
      BDDEVCREW_PUBLIC_URL: 'wss://bddc.badung.net/bddevcrew',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let pairingCode = '';
  try {
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Daemon start timeout')), 15000);
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const m = buf.match(/BDDevCrew 페어링 코드:\s*([A-Za-z0-9_-]{43})/);
        if (m) {
          pairingCode = m[1];
          clearTimeout(deadline);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(deadline);
        reject(new Error(`Daemon exited early (${code})`));
      });
    });

    const pairResponse = await fetch('http://127.0.0.1:' + port + '/api/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: pairingCode }),
    });
    assert.equal(pairResponse.status, 200);
    const { token } = await pairResponse.json();
    // Connect as remote client & verify core PC RPC methods respond cleanly
    const ws = new WebSocket(`ws://127.0.0.1:${port}/bddevcrew`, {
      headers: { Authorization: 'Bearer ' + token },
    });
    const pending = new Map();
    const invoke = (method, payload) => new Promise((resolve, reject) => {
      const id = randomUUID();
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, payload }));
    });

    await new Promise((resolve, reject) => {
      ws.once('open', () => ws.send(JSON.stringify({ since: 0, clientId: randomUUID() })));
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString());
        if (frame.ready) resolve();
        if (frame.id && pending.has(frame.id)) {
          const p = pending.get(frame.id);
          pending.delete(frame.id);
          if (frame.error) p.reject(new Error(frame.error));
          else p.resolve(frame.value);
        }
      });
      ws.once('error', reject);
    });

    const status = await invoke('daemon:status');
    assert.equal(status.protocol, 1);
    assert.equal(status.agentState, true);
    const agentState = await invoke('daemon:agent-state');
    assert.ok(agentState['agent-claude'] && agentState['agent-codex'] && agentState['agent-agy']);
    const projects = await invoke('daemon-projects:list');
    assert.ok(Array.isArray(projects));
    const shells = await invoke('pane-terminal:shells');
    assert.ok(Array.isArray(shells) && shells.length > 0);
    const mgmt = await invoke('daemon:management.get');
    assert.ok(mgmt && typeof mgmt === 'object');

    ws.close();
    console.log('[mobile-orca-smoke] Real daemon WS RPC parity (status, 3 agent engines, projects, terminal shells, management) PASSED');
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

(async () => {
  await runHttpAndWsAuthTest();
  await runRealDaemonWsRpcTest();
  console.log('[mobile-orca-smoke] ALL CHECKS PASSED');
})().catch((err) => {
  console.error('[mobile-orca-smoke] FAILED:', err);
  process.exitCode = 1;
});
