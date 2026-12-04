// Run after `npm run build`: node Daemon/workspace-views-transport-smoke.cjs
const assert = require('node:assert/strict');
const { execFileSync, fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WS = require('ws');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(predicate, message, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const result = predicate();
    if (result) return result;
    await wait(25);
  }
  throw Error(message);
}
async function freePort() {
  const listener = net.createServer();
  await new Promise((res, rej) => { listener.once('error', rej); listener.listen(0, '127.0.0.1', res); });
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-views-transport-'));
  let child;
  const sockets = [];
  try {
    const profile = path.join(root, 'profile');
    const repo = path.join(root, 'server');
    const marker = path.join(repo, '문서.md');
    const decoy = path.join(root, '문서.md');
    fs.mkdirSync(profile);
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(profile, 'projects.json'), JSON.stringify([{ id: 'project', name: 'Transport', path: repo }]));
    fs.writeFileSync(marker, '# Remote original\n');
    fs.writeFileSync(decoy, '# Local decoy\n');
    const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', windowsHide: true });
    git('init', '-b', 'transport-test');
    git('add', '--all');
    git('-c', 'user.name=Transport QA', '-c', 'user.email=qa@example.invalid', 'commit', '-m', 'baseline');
    fs.writeFileSync(marker, '# Remote actual\n');
    const port = await freePort();
    child = fork(path.resolve(__dirname, '../dist-electron/daemon.cjs'), ['--serv'], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
        BDDEVCREW_HOME: profile, BDDEVCREW_PORT: String(port), BDDEVCREW_PUBLIC_URL: '',
        BDDEVCREW_PORTABLE_ROOT: '', BDDEVCREW_PORTABLE_MODE: '', BDDEVCREW_PORTABLE_VERSION: '' },
    });
    let stdout = '';
    let daemonError = '';
    child.stdout.on('data', (data) => { stdout += String(data); });
    child.stderr.on('data', (data) => { daemonError += String(data); });
    const code = await until(() => {
      if (child.exitCode !== null) throw Error('Test daemon stopped: ' + daemonError);
      return stdout.match(/페어링 코드:\s*([A-Za-z0-9_-]{43})/u)?.[1];
    }, 'test daemon did not listen');

    const pairResponse = await fetch('http://127.0.0.1:' + port + '/api/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
    });
    assert.equal(pairResponse.status, 200);
    const { token } = await pairResponse.json();

    async function connect(clientId) {
      const ws = new WS('ws://127.0.0.1:' + port + '/bddevcrew', { headers: { Authorization: 'Bearer ' + token } });
      sockets.push(ws);
      const events = [];
      const replies = new Map();
      let connected = false;
      ws.on('message', (buffer) => {
        const frame = JSON.parse(String(buffer));
        if (frame.ready) connected = true;
        else if (frame.event) events.push(frame);
        else if (frame.id) replies.set(frame.id, frame);
      });
      await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
      ws.send(JSON.stringify({ since: 0, clientId }));
      await until(() => connected, 'no WSS ready frame');
      return {
        events,
        async invoke(method, payload) {
          const id = randomUUID();
          ws.send(JSON.stringify({ id, method, payload }));
          const result = await until(() => replies.get(id), 'no reply for ' + method);
          replies.delete(id);
          if (result.error) throw Error(method + ': ' + result.error);
          return result.value;
        },
        close() {
          return new Promise((resolve) => { ws.once('close', resolve); ws.close(); });
        },
      };
    }

    const firstId = randomUUID();
    const a = await connect(firstId);
    const b = await connect(randomUUID());
    const status = await a.invoke('pane-git-diff:snapshot', { cwd: repo, diffBase: 'head' });
    assert.equal(status.ok, true, status.error);
    assert.equal(status.branch, 'transport-test');
    assert.match(status.diffText, /Remote actual/);
    assert.equal((await a.invoke('pane-artifact:read-file', { filePath: marker })).content, '# Remote actual\n');
    assert.equal((await a.invoke('pane-artifact:read-file', { filePath: decoy })).ok, false);
    const request = { filePath: marker, watchId: 'same' };
    assert.equal(await a.invoke('pane-artifact:watch', request), true);
    assert.equal(await b.invoke('pane-artifact:watch', request), true);
    assert.equal(await b.invoke('pane-artifact:unwatch', { watchId: 'same' }), true);
    fs.writeFileSync(marker, '# Change for A\n');
    const onlyA = await until(() => a.events.find((e) => e.event === 'pane-artifact:changed'), 'A received no watch event');
    assert.equal(onlyA.private, true);
    assert.equal(onlyA.payload.watchId, 'same');
    assert.ok(!b.events.some((e) => e.event === 'pane-artifact:changed'), 'watch event reached B');
    await a.close();

    const reconnect = await connect(firstId);
    assert.ok(!reconnect.events.some((e) => e.event === 'pane-artifact:changed'), 'private event replayed');
    fs.writeFileSync(marker, '# Change before resubscribe\n');
    await wait(450);
    assert.ok(!reconnect.events.some((e) => e.event === 'pane-artifact:changed'), 'old watch survived disconnect');
    assert.equal(await reconnect.invoke('pane-artifact:watch', request), true);
    fs.writeFileSync(marker, '# Change after resubscribe\n');
    await until(() => reconnect.events.find((e) => e.event === 'pane-artifact:changed'), 'reconnection did not get watch event');
    assert.equal((await reconnect.invoke('pane-artifact:read-file', { filePath: marker })).content, '# Change after resubscribe\n');

    console.log('PASS: paired WebSocket daemon Git/read/watch, per-connection unwatch, private event delivery and reconnect');
  } finally {
    for (const ws of sockets) ws.terminate();
    if (child?.connected) {
      const done = new Promise((resolve) => child.once('exit', resolve));
      child.disconnect();
      await Promise.race([done, wait(4500)]);
      if (child.exitCode === null) { child.kill(); await done; }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
