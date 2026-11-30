// Run after npm run build:electron. Native agy command fixture runs on POSIX only.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocket } = require('ws');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-management-smoke-'));
const home = path.join(temp, 'home');
const config = path.join(home, '.gemini', 'config');
const portable = path.join(temp, 'portable');
const profile = path.join(temp, 'profile');
const plugin = 'crew-smoke-plugin';
const pluginPath = path.join(config, 'plugins', plugin);
const skillPath = path.join(pluginPath, 'skills', 'crew-smoke-skill');
const agy = path.join(home, '.local', 'bin', 'agy');
const version = '99.9.9';
const hidden = 'SENSITIVE_BODY_SHOULD_NOT_TRAVEL';
let child;
let socket;

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function start(port) {
  child = spawn(process.execPath, [path.join(__dirname, '../dist-electron/bootstrap.cjs'), '--serv'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, BDDEVCREW_HOME: profile,
      BDDEVCREW_PORT: String(port), BDDEVCREW_PUBLIC_URL: '', BDDEVCREW_PORTABLE_ROOT: portable,
      BDDEVCREW_PORTABLE_MODE: 'serv', BDDEVCREW_PORTABLE_VERSION: version,
      BDDEVCREW_UPDATE_RESULT: 'updated' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error('Daemon startup timed out')), 15_000);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('exit', (code) => { clearTimeout(timeout); reject(new Error('Daemon exited: ' + code)); });
    child.stdout.on('data', (data) => {
      output += data;
      const code = output.match(/:\s+([A-Za-z0-9_-]{43})\r?\n/m);
      if (code) { clearTimeout(timeout); resolve(code[1]); }
    });
  });
}

async function main() {
  fs.mkdirSync(skillPath, { recursive: true });
  fs.writeFileSync(path.join(pluginPath, 'plugin.json'), JSON.stringify({ name: 'Crew Smoke Plugin', description: hidden }));
  fs.writeFileSync(path.join(skillPath, 'SKILL.md'), '---\nname: Crew Smoke Skill\n---\n' + hidden);
  fs.writeFileSync(path.join(config, 'config.json'), '{}');
  if (process.platform !== 'win32') {
    fs.mkdirSync(path.dirname(agy), { recursive: true });
    fs.writeFileSync(agy, '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
const [cmd, verb, name] = process.argv.slice(2);
if (cmd !== 'plugin' || !['enable', 'disable'].includes(verb) || name !== ${JSON.stringify(plugin)}) process.exit(2);
fs.writeFileSync(${JSON.stringify(path.join(config, 'config.json'))}, JSON.stringify({ plugins: { [name]: { enabled: verb === 'enable' } } }));
`, { mode: 0o700 });
    fs.symlinkSync(pluginPath, path.join(config, 'plugins', 'crew-smoke-symlink'), 'dir');
  }
  const port = await freePort();
  const code = await start(port);
  const url = 'ws://127.0.0.1:' + port + '/bddevcrew';
  const wrong = new WebSocket(url, { headers: { authorization: 'Bearer incorrect' }, handshakeTimeout: 3000 });
  assert.equal(await new Promise((resolve, reject) => {
    wrong.once('unexpected-response', (request, response) => {
      resolve(response.statusCode);
      response.destroy();
      request.destroy();
    });
    wrong.once('error', reject);
  }), 401);

  socket = new WebSocket(url, { headers: { authorization: 'Bearer ' + code }, handshakeTimeout: 3000 });
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  socket.send(JSON.stringify({ since: 0 }));
  const invoke = (method, payload) => new Promise((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => { socket.off('message', receive); reject(new Error('Timeout: ' + method)); }, 5000);
    const receive = (data) => {
      const frame = JSON.parse(data.toString());
      assert.notEqual(frame.event, 'agent-agy:assets.updated', 'Managed mutations must not broadcast full projections');
      if (frame.id !== id) return;
      clearTimeout(timer);
      socket.off('message', receive);
      if (frame.error) reject(new Error(frame.error)); else resolve(frame.value);
    };
    socket.on('message', receive);
    socket.send(JSON.stringify({ id, method, payload }));
  });

  assert.equal((await invoke('daemon:status')).management, true);
  const status = await invoke('daemon:management.get', { cwd: temp });
  assert.equal(status.version, version);
  assert.equal(status.mode, 'serv');
  assert.equal(status.update, 'updated');
  assert.ok(status.capabilities.installedAgyPluginControl);
  const assets = status.inventory.find((adapter) => adapter.id === 'agent-agy').assets;
  assert.ok(assets.some((asset) => asset.name === 'Crew Smoke Skill' && asset.kind === 'skill' && !asset.controlId));
  assert.ok(assets.some((asset) => asset.name === 'Crew Smoke Plugin' && asset.controlId === 'plugin:' + plugin));
  assert.ok(!JSON.stringify(status).includes(hidden) && !JSON.stringify(status).includes(pluginPath));
  for (const id of ['plugin:--help', 'plugin:not-installed', 'plugin:crew-smoke-symlink', 'skill:crew-smoke-skill']) {
    await assert.rejects(invoke('daemon:management.agy-plugin-set', { assetId: id, enabled: false }));
  }
  await assert.rejects(invoke('daemon:management.agy-plugin-set', { assetId: 'plugin:' + plugin, enabled: 'false' }));
  await assert.rejects(invoke('daemon:management.install', { url: 'https://example.invalid' }));
  const set = (enabled) => invoke('daemon:management.agy-plugin-set', { assetId: 'plugin:' + plugin, enabled });
  assert.deepEqual(await set(true), { enabled: true, changed: false });
  if (process.platform !== 'win32') {
    assert.deepEqual(await set(false), { enabled: false, changed: true });
    const next = await invoke('daemon:management.get');
    assert.equal(next.inventory.find((adapter) => adapter.id === 'agent-agy').assets
      .find((asset) => asset.controlId === 'plugin:' + plugin).enabled, false);
    assert.deepEqual(await set(true), { enabled: true, changed: true });
  }
  console.log('PASS: server management authorization, status, inventory redaction and mutation allowlist' +
    (process.platform === 'win32' ? ' (Windows agy CLI fixture not exercised)' : ', native adapter command / persisted state reread'));
}

main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(async () => {
  socket?.terminate();
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await closed;
  }
  fs.rmSync(temp, { recursive: true, force: true });
});
