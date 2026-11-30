// Run from an already-built Windows checkout; does not touch the host's production instance/profile.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const WS = require('ws');

const root = process.cwd();
const exe = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-workspace-win-'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
const shutdown = (server) => new Promise((resolve) => server.close(resolve));
async function until(test, timeout = 16000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await test();
    if (value) return value;
    await sleep(160);
  }
  throw new Error('fixture timeout');
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Windows fixtures only');
  const app = http.createServer((request, response) => {
    if (request.url === '/redirect') { response.writeHead(302, { Location: '/' }); response.end(); return; }
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('<h1>isolated windows server</h1>');
  });
  let daemon;
  const sockets = [];
  try {
    const freeServer = net.createServer();
    const daemonPort = await listen(freeServer);
    await shutdown(freeServer);
    const previewPort = await listen(app);
    daemon = cp.spawn(exe, ['.', '--serv'], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BDDEVCREW_HOME: temp, BDDEVCREW_PORT: String(daemonPort), BDDEVCREW_PUBLIC_URL: '',
        BDDEVCREW_PREVIEW_PORTS: String(previewPort) },
    });
    let output = '';
    daemon.stdout.on('data', (chunk) => { output = (output + chunk).slice(-64_000); });
    daemon.stderr.on('data', () => {});
    let spawnError;
    daemon.once('error', (error) => { spawnError = error; });
    const code = await until(() => {
      if (spawnError) throw spawnError;
      if (daemon.exitCode !== null) throw new Error('isolated daemon exited: ' + daemon.exitCode);
      return output.match(/([A-Za-z0-9_-]{43})\s*$/m)?.[1];
    });
    async function connect(clientId, since = 0, daemonId = undefined) {
      const ws = new WS('ws://127.0.0.1:' + daemonPort + '/bddevcrew', {
        headers: { Authorization: 'Bearer ' + code }, handshakeTimeout: 4000,
      });
      sockets.push(ws);
      const events = [];
      const requests = new Map();
      ws.on('message', (data) => {
        const message = JSON.parse(data.toString());
        if (requests.has(message.id)) requests.get(message.id)(message);
        else events.push(message);
      });
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      ws.send(JSON.stringify({ since, clientId, daemonId }));
      const ready = await until(() => events.find((event) => event.ready));
      return {
        ready, events, ws,
        rpc(method, payload) {
          const id = randomUUID();
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { requests.delete(id); reject(Error('RPC timeout: ' + method)); }, 15000);
            requests.set(id, (reply) => {
              requests.delete(id);
              clearTimeout(timer);
              if (reply.error) reject(Error(reply.error)); else resolve(reply.value);
            });
            ws.send(JSON.stringify({ id, method, payload }));
          });
        },
      };
    }
    const id = randomUUID();
    const first = await connect(id);
    const second = await connect(randomUUID());
    const [base, available] = await Promise.all([first.rpc('daemon:workspace.get'), first.rpc('pane-terminal:shells')]);
    assert.equal(base.workspace, null);
    assert.ok(available.some((shell) => shell.id === 'cmd'));
    await assert.rejects(first.rpc('pane-terminal:create', { terminalId: 'invalid-shell', cwd: temp, shellId: 'bad.exe' }));
    assert.equal((await first.rpc('pane-terminal:create', { terminalId: 'qa-pty', cwd: temp, shellId: 'cmd' })).ok, true);
    assert.ok((await second.rpc('pane-terminal:list')).some((terminal) => terminal.terminalId === 'qa-pty'));
    const saved = await first.rpc('daemon:workspace.put', {
      base: base.revision, workspace: {
        schemaVersion: 4, sidebarOpen: false, focusedGroupId: 'main', layout: { type: 'leaf', groupId: 'main' },
        groups: { main: { id: 'main', activeTabId: 'tab-qa', tabs: [
          { id: 'tab-qa', paneType: 'terminal', ownerPluginId: 'pane-terminal', title: 'qa', state: { terminalId: 'qa-pty', cwd: temp, shellId: 'cmd' } },
        ] } },
      },
    });
    assert.equal(saved.accepted, true);
    assert.equal((await second.rpc('daemon:workspace.get')).workspace.groups.main.tabs[0].state.terminalId, 'qa-pty');
    await until(() => second.events.find((event) => event.event === 'workspace:remote-changed'));
    first.ws.terminate();
    await second.rpc('pane-terminal:write', { terminalId: 'qa-pty', data: 'echo crew_windows_pty_reconnected\r' });
    await until(async () => (await second.rpc('pane-terminal:create', { terminalId: 'qa-pty', attachOnly: true })).replay?.includes('crew_windows_pty_reconnected'));
    const again = await connect(id, first.ready.seq, first.ready.daemonId);
    const attached = await again.rpc('pane-terminal:create', { terminalId: 'qa-pty', attachOnly: true });
    assert.match(attached.replay, /crew_windows_pty_reconnected/);
    assert.equal(attached.shellId, 'cmd');
    assert.ok(attached.offset > 0);
    assert.ok((await again.rpc('pane-terminal:ports')).some((entry) => entry.port === previewPort && entry.preview));
    assert.equal((await again.rpc('pane-webview:server-preview', { url: 'http://localhost:' + previewPort + '/' })).body,
      '<h1>isolated windows server</h1>');
    await assert.rejects(again.rpc('pane-webview:server-preview', { url: 'http://localhost:' + previewPort + '/redirect' }));
    await again.rpc('pane-terminal:kill', { terminalId: 'qa-pty' });
    const missing = await again.rpc('pane-terminal:create', { terminalId: 'qa-pty', attachOnly: true });
    assert.equal(missing.missing, true);
    console.log('Windows daemon: two clients share workspace, shell inventory and replay, listening port scan and preview: PASS');
  } finally {
    for (const ws of sockets) ws.terminate();
    if (daemon?.pid && daemon.exitCode === null)
      cp.spawnSync('taskkill.exe', ['/PID', String(daemon.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    await shutdown(app);
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
