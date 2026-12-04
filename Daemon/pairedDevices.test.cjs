const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const WebSocket = require('ws');
const root = path.join(__dirname, '..');
function bundle(entry, requireOverride = require) {
  const { text } = require('esbuild').buildSync({ absWorkingDir: root, entryPoints: [entry],
    bundle: true, format: 'cjs', platform: 'node', write: false, external: ['electron'] }).outputFiles[0];
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', text)(requireOverride, mod, mod.exports);
  return mod.exports;
}

const randomToken = () => randomBytes(32).toString('base64url');
const host = 'crew.test';
const origin = 'https://' + host;
const jsonHeaders = { 'Content-Type': 'application/json' };
const pair = (base, route, code, headers = {}) => fetch(base + route, {
  method: 'POST', headers: { ...jsonHeaders, ...headers }, body: JSON.stringify({ code, label: 'test device' }),
});
// Use node:http so the fixture can send the same Host header as the HTTPS edge.
function mobileRequest(port, route, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: route,
      method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? headers : { ...jsonHeaders, ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: () => JSON.parse(Buffer.concat(chunks)) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
function upgrade(port, route, headers) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + route, { headers, handshakeTimeout: 4000 });
    ws.once('error', reject);
    ws.once('unexpected-response', (request, response) => { resolve(response.statusCode); request.destroy(); });
    ws.once('open', () => ws.send(JSON.stringify({ since: 0 })));
    ws.once('message', (data) => {
      try { assert.equal(JSON.parse(data).ready, true); resolve(101); } catch (error) { reject(error); }
      finally { ws.terminate(); }
    });
  });
}
const bearer = token => ({ Authorization: 'Bearer ' + token });

test('device store keeps only hashes, separates device kinds and persists revocation', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-device-store-'));
  try {
    const { createPairedDevices } = bundle('Daemon/pairedDevices.ts');
    let store = createPairedDevices(profile);
    const { token, deviceId } = store.issueDeviceToken('Test PC', 'desktop');
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(store.verifyDeviceToken(token, 'mobile'), null);
    const text = fs.readFileSync(path.join(profile, 'pairing', 'devices.json'), 'utf8');
    assert.ok(!text.includes(token));
    assert.equal(JSON.parse(text)[0].tokenHash, createHash('sha256').update(token).digest('hex'));
    assert.equal(store.listDevices()[0].tokenHash, undefined);
    store = createPairedDevices(profile);
    assert.equal(store.verifyDeviceToken(token, 'desktop').label, 'Test PC');
    assert.equal(store.revokeDevice(deviceId), true);
    assert.equal(store.revokeDevice(deviceId), false);
    assert.equal(createPairedDevices(profile).verifyDeviceToken(token), null);
  } finally { fs.rmSync(profile, { recursive: true, force: true }); }
});

async function mobileDeviceFixture(t, requireOverride = require) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-mobile-device-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const { createPairedDevices } = bundle('Daemon/pairedDevices.ts', requireOverride);
  const devices = createPairedDevices(profile);
  const { createMobileHttp } = bundle('Daemon/mobileHttp.ts');
  const pairing = randomToken(), proxyToken = randomToken();
  const assets = ['index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png', 'icon-maskable.png'];
  const mobile = createMobileHttp({ origin: new URL(origin), pairing, proxyToken,
    pairingExchange: { devices, consume: () => false }, assets: Object.fromEntries(assets.map(n => [n, 'YQ=='])) });
  const server = http.createServer(mobile.handle);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = await listen(server);
  const headers = { host, origin, 'x-forwarded-proto': 'https', 'x-bddevcrew-mobile-proxy': proxyToken };
  return { devices, mobile, reload: () => createPairedDevices(profile),
    request: (route, cookie, body) => mobileRequest(port, '/mobile/api/' + route, cookie ? { ...headers, cookie } : headers, body),
    register: cookie => mobileRequest(port, '/mobile/api/pair', cookie ? { ...headers, cookie } : headers, { code: pairing }) };
}

const setCookie = response => response.headers['set-cookie']?.[0];
const cookiePair = response => setCookie(response).split(';')[0];

test('mobile status renews only a valid device cookie for one year; logout clears it', async t => {
  const { request, register } = await mobileDeviceFixture(t);
  assert.equal(setCookie(await request('status')), undefined);
  assert.equal(setCookie(await request('status', '__Secure-bdcrew-mobile=' + randomToken())), undefined);
  const paired = await register();
  assert.equal(paired.status, 200);
  const cookie = cookiePair(paired);
  const status = await request('status', cookie);
  assert.equal(status.status, 200);
  assert.equal(status.json().paired, true);
  assert.equal(cookiePair(status), cookie);
  assert.match(setCookie(status), /; Max-Age=31536000$/);
  assert.match(setCookie(await request('logout', cookie, {})), /; Max-Age=0$/);
  assert.equal(setCookie(await request('status', cookie)), undefined);
});

test('mobile re-registration saves once and preserves the old session when rename fails', async t => {
  let fail = false, saves = 0;
  const fsWithFailure = { ...fs, renameSync(from, to) {
    ++saves;
    if (fail) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    return fs.renameSync(from, to);
  } };
  const { devices, mobile, reload, request, register } = await mobileDeviceFixture(t,
    name => name === 'node:fs' ? fsWithFailure : require(name));
  const revoked = [];
  mobile.onSessionRevoked(id => revoked.push(id));
  const initial = await register();
  assert.equal(initial.status, 200);
  const oldCookie = cookiePair(initial);
  const [oldDevice] = devices.listDevices();
  fail = true;
  const failed = await register(oldCookie);
  assert.equal(failed.status, 500);
  assert.equal(setCookie(failed), undefined);
  assert.equal(saves, 2);
  assert.deepEqual(revoked, []);
  assert.deepEqual(reload().listDevices(), [oldDevice]);
  assert.equal((await request('status', oldCookie)).json().paired, true);

  fail = false;
  const replaced = await register(oldCookie);
  assert.equal(replaced.status, 200);
  assert.equal(saves, 3);
  assert.deepEqual(revoked, ['mobile:' + oldDevice.id]);
  assert.equal((await request('status', oldCookie)).json().paired, false);
  assert.equal((await request('status', cookiePair(replaced))).json().paired, true);
  const persisted = reload();
  assert.equal(persisted.listDevices().length, 1);
  const tokenFrom = cookie => cookie.slice(cookie.indexOf('=') + 1);
  assert.equal(persisted.verifyDeviceToken(tokenFrom(oldCookie), 'mobile'), null);
  assert.ok(persisted.verifyDeviceToken(tokenFrom(cookiePair(replaced)), 'mobile'));
});

test('real daemon: one-use desktop exchange, guarded mobile cookie, restart and logout', { timeout: 45_000 }, async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-device-daemon-'));
  const env = { ...process.env, BDDEVCREW_HOME: profile, BDDEVCREW_PUBLIC_URL: origin.replace('https:', 'wss:') + '/bddevcrew',
    BDDEVCREW_PORTABLE_MODE: '', BDDEVCREW_PORTABLE_ROOT: '', BDDEVCREW_SERVER_MODE: '1' };
  const legacy = randomToken();
  fs.writeFileSync(path.join(profile, 'server.key'), legacy);
  // Compile the actual daemon into the temporary profile, using repository dependencies and tiny PWA assets.
  const daemon = path.join(profile, 'daemon.cjs');
  const assets = ['index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'sw.js', 'icon-192.png', 'icon-512.png', 'icon-maskable.png'];
  fs.writeFileSync(path.join(profile, 'mobile-assets.cjs'), 'module.exports = ' + JSON.stringify(Object.fromEntries(assets.map(n => [n, 'YQ==']))));
  require('esbuild').buildSync({ absWorkingDir: root, entryPoints: ['Daemon/main.ts'], outfile: daemon, bundle: true,
    platform: 'node', format: 'cjs', packages: 'external' });
  env.NODE_PATH = path.join(root, 'node_modules');
  let edge;
  if (process.platform === 'win32') {
    execFileSync(process.execPath, [path.join(root, 'Daemon', 'mobile-secrets.cjs'), 'provision'], { env, stdio: 'pipe', timeout: 15000 });
    edge = execFileSync(process.execPath, ['-e', 'process.stdout.write(require(process.argv[1]).readMobileSecrets().proxyToken)',
      path.join(root, 'Daemon', 'mobile-secrets.cjs')], { env, encoding: 'utf8', timeout: 15000 });
  }
  const edgeHeaders = { host, origin, 'x-forwarded-proto': 'https', 'x-bddevcrew-mobile-proxy': edge };
  const probe = http.createServer();
  const port = await listen(probe);
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
  const base = 'http://127.0.0.1:' + port;
  let child;
  const stop = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  };
  t.after(async () => { await stop(); fs.rmSync(profile, { recursive: true, force: true }); });
  async function start() {
    child = spawn(process.execPath, [daemon, '--serv'], { env: { ...env, BDDEVCREW_PORT: String(port) },
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const codes = [];
    let buffer = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      const lines = (buffer + chunk).split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const code = line.match(/페어링 코드:\s*([A-Za-z0-9_-]{43})/)?.[1];
        if (code) codes.push(code);
      }
    });
    return async (index) => {
      const deadline = Date.now() + 15000;
      while (!codes[index] && child.exitCode === null && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
      assert.ok(codes[index], 'daemon did not announce a pairing code (exit ' + child.exitCode + ')');
      return codes[index];
    };
  }
  const nextCode = await start();
  const code = await nextCode(0);
  assert.equal(await upgrade(port, '/bddevcrew', bearer(code)), 401);
  const attempts = await Promise.all([pair(base, '/api/pair', code), pair(base, '/bddevcrew/api/pair', code)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401]);
  const { token, deviceId, ok } = await attempts.find(r => r.ok).json();
  assert.equal(ok, true);
  assert.equal(typeof deviceId, 'string');
  assert.equal(await upgrade(port, '/bddevcrew', bearer(token)), 101);
  const rotated = await nextCode(1);
  assert.notEqual(rotated, code);
  let cookie;
  if (edge) {
    const mobile = await mobileRequest(port, '/mobile/api/pair', edgeHeaders, { code: rotated });
    assert.equal(mobile.status, 200);
    const header = mobile.headers['set-cookie'][0];
    for (const attr of ['Path=/mobile/', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Max-Age=31536000']) assert.ok(header.includes(attr));
    cookie = header.split(';')[0];
    assert.equal((await pair(base, '/api/pair', rotated)).status, 401);
    assert.equal(await upgrade(port, '/mobile/ws', { ...edgeHeaders, cookie }), 101);
  } else t.diagnostic('Windows DPAPI not available: skipped mobile portion');
  await stop();
  const codeAfterRestart = await (await start())(0);
  assert.notEqual(codeAfterRestart, rotated);
  assert.equal(await upgrade(port, '/bddevcrew', bearer(token)), 101);
  assert.equal(await upgrade(port, '/bddevcrew', bearer(legacy)), 101);
  assert.equal(await upgrade(port, '/bddevcrew', bearer(codeAfterRestart)), 401);
  if (cookie) {
    const status = await mobileRequest(port, '/mobile/api/status', { ...edgeHeaders, cookie });
    assert.equal((await status.json()).paired, true);
    assert.equal(await upgrade(port, '/mobile/ws', { ...edgeHeaders, cookie }), 101);
    const logout = await mobileRequest(port, '/mobile/api/logout', { ...edgeHeaders, cookie }, {});
    assert.equal(logout.status, 200);
    await stop();
    await (await start())(0);
    assert.equal(await upgrade(port, '/mobile/ws', { ...edgeHeaders, cookie }), 401);
  }
  const oversized = await pair(base, '/api/pair', 'A'.repeat(4097));
  assert.equal(oversized.status, 413);
  for (let i = 0; i < 15; ++i) assert.equal((await pair(base, '/api/pair', '')).status, 401);
  assert.equal((await pair(base, '/api/pair', '')).status, 429);
});

test('Electron save verifies the exchanged token, keeps it on rename and falls back only on 404', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-device-electron-'));
  const code = randomToken(), token = randomToken();
  const fakeElectron = { app: { getPath: () => profile }, safeStorage: { isEncryptionAvailable: () => true,
    encryptString: value => Buffer.from('encrypted:' + value), decryptString: value => value.toString().slice(10) } };
  const { readConnection, getSavedRemote, saveServer } = bundle('electron/connectionSettings.ts', n => n === 'electron' ? fakeElectron : require(n));
  let mode = 'success';
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, params: JSON.parse(Buffer.concat(chunks)) });
    if (mode !== 'success') { res.writeHead(mode === 'legacy' ? 404 : 401).end(); return; }
    res.end(JSON.stringify({ ok: true, token }));
  });
  t.after(async () => { await new Promise(r => server.close(r)); fs.rmSync(profile, { recursive: true, force: true }); });
  const url = 'ws://127.0.0.1:' + await listen(server) + '/bddevcrew';
  const input = { action: 'save', name: 'PC', url, pairingCode: code };
  await saveServer(readConnection(), input, async target => assert.deepEqual(target, { url, code: token }));
  assert.deepEqual(requests, [{ url: '/bddevcrew/api/pair', params: { code, label: os.hostname() } }]);
  assert.equal(getSavedRemote(readConnection().servers[0]).code, token);
  const encrypted = readConnection().servers[0].code;
  await saveServer(readConnection(), { ...input, name: 'Renamed', pairingCode: '' }, async target => assert.equal(target.code, token));
  assert.equal(readConnection().servers[0].code, encrypted);
  assert.equal(requests.length, 1);
  mode = 'reject';
  await assert.rejects(saveServer(readConnection(), input, async () => assert.fail('401 must never reach WS')), /페어링 코드가 맞지 않아/);
  assert.equal(requests.length, 2);
  assert.equal(readConnection().servers[0].code, encrypted);
  mode = 'legacy';
  await saveServer(readConnection(), input, async target => assert.equal(target.code, code));
  assert.deepEqual(requests.slice(2).map(r => r.url), ['/bddevcrew/api/pair', '/api/pair']);
  assert.equal(getSavedRemote(readConnection().servers[0]).code, code);
});
