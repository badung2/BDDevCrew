const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { constants, generateKeyPairSync, privateDecrypt, randomBytes } = require('node:crypto');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-mobile-smoke-'));
const previousProfile = process.env.BDDEVCREW_HOME;
const marker = randomBytes(32).toString('base64url');
const code = randomBytes(32).toString('base64url');
const origin = new URL('https://crew-mobile-test.example');
let server;
let time = Date.now();

async function run() {
  process.env.BDDEVCREW_HOME = temp;
  const bundle = path.join(temp, 'mobile-smoke.cjs');
  buildSync({
    stdin: { resolveDir: root, loader: 'ts', contents: [
      "export { createMobileHttp } from './Daemon/mobileHttp';",
      "export { registerProjects } from './Daemon/projects';",
      "export { registerFileExplorer } from './Daemon/fileExplorer';",
    ].join('\n') },
    bundle: true, platform: 'node', format: 'cjs', outfile: bundle,
  });
  const { createMobileHttp, registerProjects, registerFileExplorer } = require(bundle);
  const methods = new Map();
  const permissions = [];
  let holdChat;
  const register = (name, fn) => methods.set(name, fn);
  const main = path.join(temp, 'main');
  const other = path.join(temp, 'other');
  fs.mkdirSync(main);
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(main, 'README.md'), 'wheel fixture');
  const png = Buffer.alloc(24);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png);
  png.write('IHDR', 12);
  fs.writeFileSync(path.join(main, 'pixel.PNG'), png);
  fs.writeFileSync(path.join(other, 'SECRET.txt'), 'not authorized here');
  const conversationId = 'native-fixture-id';
  registerProjects(register, { sessionSources: () => [{
    adapterId: 'agent-codex', scope: 'test',
    scan: () => [{ conversationId, title: 'fixture', cwd: fs.realpathSync.native(main), source: 'cli', updatedAt: 100 }],
  }] });
  registerFileExplorer(register);
  methods.get('daemon-projects:create')({ path: main, name: 'Primary Mobile Project' });
  methods.get('daemon-projects:create')({ path: other, name: 'Other Project' });
  const [p1, p2] = methods.get('daemon-projects:list')();
  register('agent-codex:sessions.load', ({ conversationId: id }) => {
    assert.equal(id, conversationId);
    const result = { messages: [{ id: 'one', role: 'assistant', text: 'safe text', thinking: 'private', createdAt: 99 }] };
    if (!holdChat) return result;
    holdChat.enter();
    return holdChat.wait.then(() => result);
  });
  const invoke = async (name, params, caller) => {
    permissions.push(name);
    assert.equal(caller.trustedLocal, false);
    assert.match(caller.clientId, /^mobile:/);
    return methods.get(name)(params, caller);
  };
  const assets = Object.fromEntries(['index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'sw.js',
    'icon-192.png', 'icon-512.png', 'icon-maskable.png'].map(name => [name, Buffer.from(name).toString('base64')]));
  const handle = createMobileHttp({ origin, pairing: code, proxyToken: marker, assets, invoke, now: () => time,
    serverInfo:{version:'0.1.16',updateStatus:'updated'} });
  server = http.createServer((request, response) => { void handle(request, response); });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));

  function request(endpoint, opts = {}) {
    const { method = 'GET', body, cookie, headers = {} } = opts;
    const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: endpoint, method,
        headers: { Host: origin.host, 'X-Forwarded-Proto': 'https', 'X-BDDevCrew-Mobile-Proxy': marker,
          ...(method === 'POST' ? { Origin: origin.origin, 'Sec-Fetch-Site': 'same-origin' } : {}),
          ...(payload === undefined ? {} : { 'Content-Length': Buffer.byteLength(payload), 'Content-Type': 'application/json' }),
          ...(cookie ? { Cookie: cookie } : {}), ...headers },
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, headers: res.headers, body: text.startsWith('{') ? JSON.parse(text) : text });
        });
      });
      req.on('error', reject);
      req.end(payload);
    });
  }
  const post = (name, body, cookie, headers) => request('/mobile/api/' + name, { method: 'POST', body, cookie, headers });
  const rpc = (method, params, cookie) => post('rpc', { method, params }, cookie);

  assert.equal((await request('/mobile/')).status, 200);
  assert.equal((await request('/mobile')).headers.location, '/mobile/');
  assert.equal((await request('/mobile/', { headers: { 'X-Forwarded-Proto': 'http' } })).status, 404);
  assert.equal((await request('/mobile/', { headers: { 'X-BDDevCrew-Mobile-Proxy': 'forged' } })).status, 404);
  assert.equal((await request('/mobile/', { headers: { Host: 'unexpected.example' } })).status, 404);
  assert.equal((await request('/mobile/../assets')).status, 404);
  assert.equal((await request('/bddevcrew')).status, 404);
  assert.deepEqual((await request('/mobile/api/status')).body, { paired: false });
  assert.equal((await post('rpc', { method: 'projects.list' }, undefined, { Authorization: 'Bearer anything' })).status, 401);
  assert.equal((await post('pair', { code }, undefined, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await post('pair', { code: '' })).status, 401);
  assert.equal((await post('pair', ' '.repeat(9000))).status, 413);

  const pair = await post('pair', { code });
  assert.equal(pair.status, 200);
  assert.deepEqual(pair.body, { paired: true, scope: 'read' });
  assert.equal(pair.headers['cache-control'], 'no-store');
  const rawCookie = pair.headers['set-cookie'][0];
  assert.match(rawCookie, /^__Secure-bdcrew-mobile=/);
  for (const name of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/mobile/', 'Max-Age=28800']) assert.ok(rawCookie.includes(name));
  assert.doesNotMatch(rawCookie, /Domain=/i);
  assert.ok(!JSON.stringify(pair).includes(code));
  const cookie = rawCookie.split(';')[0];
  assert.deepEqual((await request('/mobile/api/status', { cookie })).body, { paired: true, scope: 'read', version:'0.1.16', updateStatus:'updated' });
  assert.equal((await request('/mobile/api/status', { cookie: cookie + '; ' + cookie })).body.paired, false);
  assert.equal((await post('rpc', { method: 'projects.list' }, cookie, { Origin: 'https://untrusted.example' })).status, 403);
  assert.equal((await post('rpc', { method: 'projects.list' }, cookie, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.deepEqual((await rpc('projects.list', {}, cookie)).body.result, [p1, p2].map(({ id, name }) => ({ id, name })));
  assert.equal((await rpc('sessions.list', { projectId: p1.id }, cookie)).body.result[0].conversationId, conversationId);
  const goodChat = await rpc('chat.load', { projectId: p1.id, adapterId: 'agent-codex', conversationId }, cookie);
  assert.deepEqual(goodChat.body.result.messages, [{ id: 'one', role: 'assistant', text: 'safe text', createdAt: 99 }]);
  assert.equal((await rpc('chat.load', { projectId: p2.id, adapterId: 'agent-codex', conversationId }, cookie)).status, 403);
  assert.equal((await rpc('chat.load', { projectId: p1.id, adapterId: 'agent-agy', conversationId }, cookie)).status, 403);
  assert.equal((await rpc('sessions.list', { projectId: randomBytes(16).toString('hex') }, cookie)).status, 400);
  const entries = (await rpc('files.list', { projectId: p1.id }, cookie)).body.result.entries;
  assert.ok(entries.find(entry => entry.name === 'README.md').openable);
  assert.equal(entries.find(entry => entry.name === 'pixel.PNG').openable, false);
  const beforeImage = permissions.length;
  assert.equal((await rpc('files.read', { projectId: p1.id, path: 'pixel.PNG' }, cookie)).status, 403);
  assert.equal(permissions.length, beforeImage);
  assert.equal((await rpc('files.read', { projectId: p1.id, path: 'README.md' }, cookie)).body.result.text, 'wheel fixture');
  assert.equal((await rpc('files.read', { projectId: p1.id, path: '../other/SECRET.txt' }, cookie)).status, 403);
  assert.equal((await rpc('files.read', { projectId: '11111111-1111-4111-8111-111111111111', path: 'README.md' }, cookie)).status, 403);
  assert.equal((await rpc('file-explorer:write', { projectId: p1.id, path: 'README.md', text: 'no' }, cookie)).status, 403);
  assert.equal((await rpc('pane-terminal:create', {}, cookie)).status, 403);
  assert.equal((await rpc('agent-codex:prompt.send', {}, cookie)).status, 403);
  assert.equal((await rpc('projects.list', { trustedLocal: true }, cookie)).status, 400);
  assert.equal(permissions.filter(name => name.endsWith(':sessions.load')).length, 1);

  let enter;
  let release;
  const entered = new Promise(resolve => { enter = resolve; });
  holdChat = { enter, wait: new Promise(resolve => { release = resolve; }) };
  const pending = rpc('chat.load', { projectId: p1.id, adapterId: 'agent-codex', conversationId }, cookie);
  await entered;
  assert.deepEqual((await post('logout', {}, cookie)).body, { paired: false });
  release();
  const revoked = await pending;
  assert.equal(revoked.status, 401);
  assert.ok(!JSON.stringify(revoked.body).includes('safe text'));
  assert.equal((await rpc('projects.list', {}, cookie)).status, 401);
  const expiring = (await post('pair', { code })).headers['set-cookie'][0].split(';')[0];
  time += 8 * 60 * 60 * 1000;
  assert.equal((await rpc('projects.list', {}, expiring)).status, 401);
  for (let i = 0; i < 8; i++) assert.equal((await post('pair', { code: '' })).status, 401);
  assert.equal((await post('pair', { code })).status, 429);
  console.log('PASS: HTTPS-edge/host/origin checks, token isolation, strict cookie, no-cache, logout, expiration and limits');
  console.log('PASS: real project/file guards and association-only chat; no terminal, send, or file mutation');

  if (process.platform === 'win32') {
    const cli = action => execFileSync(process.execPath, [path.join(root, 'Daemon', 'mobile-secrets.cjs'), ...action], {
      encoding: 'utf8', env: process.env, timeout: 16000,
    }).trim();
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const pub64 = Buffer.from(keys.publicKey).toString('base64');
    const read = kind => privateDecrypt({ key: keys.privateKey, oaepHash: 'sha256',
      padding: constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(cli(['export-' + kind, pub64]), 'base64url')).toString();
    cli(['provision']);
    const mobilePair = read('pairing');
    const edge = read('edge');
    assert.equal(mobilePair.length, 43);
    assert.equal(edge.length, 43);
    assert.notEqual(edge, mobilePair);
    const sealed = fs.readFileSync(path.join(temp, 'mobile-secrets.dpapi'), 'utf8');
    assert.ok(!sealed.includes(mobilePair) && !sealed.includes(edge));
    cli(['enable-interactive']);
    const action = read('interactive');
    assert.notEqual(action,mobilePair);
    assert.notEqual(action,edge);
    assert.equal(read('pairing'),mobilePair);
    cli(['rotate-interactive']);
    assert.notEqual(read('interactive'),action);
    cli(['disable-interactive']);
    const {readMobileSecrets}=require(path.join(root,'Daemon','mobile-secrets.cjs'));
    assert.equal(readMobileSecrets().interactivePairing,undefined);
    cli(['rotate-pairing']);
    assert.notEqual(read('pairing'), mobilePair);
    assert.equal(read('edge'), edge);
    console.log('PASS: Windows user DPAPI, RSA-OAEP encrypted transfer, separate and rotatable mobile credential');
  }
}

run().catch(error => { console.error(error.stack); process.exitCode = 1; }).finally(() => {
  if (server) { server.closeAllConnections(); server.close(); }
  if (previousProfile === undefined) delete process.env.BDDEVCREW_HOME;
  else process.env.BDDEVCREW_HOME = previousProfile;
  fs.rmSync(temp, { force: true, recursive: true });
});
