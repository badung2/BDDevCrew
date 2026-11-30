const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } = require('node:fs');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { randomUUID } = require('node:crypto');
const WebSocket = require('ws');
const temp = mkdtempSync(path.join(tmpdir(), 'crew-remote-core-'));
const children = [];
const sockets = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function freePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function start(label) {
  const profile = path.join(temp, label);
  const project = path.join(profile, '같은 이름');
  mkdirSync(project, { recursive: true });
  const port = await freePort();
  const p = spawn(process.execPath, ['dist-electron/bootstrap.cjs', '--serv'], {
    cwd: process.cwd(), windowsHide: true,
    env: { ...process.env, BDDEVCREW_HOME: profile, BDDEVCREW_PORT: String(port), BDDEVCREW_PUBLIC_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(p);
  let output = '';
  p.stdout.on('data', (value) => { output = (output + value).slice(-8_000); });
  p.stderr.resume();
  const deadline = Date.now() + 10_000;
  let code;
  while (!code && Date.now() < deadline && p.exitCode === null) {
    code = output.match(/([A-Za-z0-9_-]{43})\s*$/m)?.[1];
    if (!code) await sleep(35);
  }
  assert.ok(code, 'isolated daemon did not expose pairing');
  return { url: 'ws://127.0.0.1:' + port + '/bddevcrew', code, project, profile };
}

async function connect(host, clientId = randomUUID()) {
  const ws = new WebSocket(host.url, { headers: { Authorization: 'Bearer ' + host.code } });
  sockets.push(ws);
  const replies = new Map();
  let ready;
  const admitted = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ready timeout')), 6_000);
    ready = (frame) => { clearTimeout(timer); resolve(frame); };
    ws.once('error', (error) => { clearTimeout(timer); reject(error); });
  });
  ws.on('message', (raw) => {
    const frame = JSON.parse(raw.toString());
    if (frame.ready) ready(frame);
    if (!replies.has(frame.id)) return;
    const cb = replies.get(frame.id);
    replies.delete(frame.id);
    cb(frame);
  });
  ws.once('open', () => ws.send(JSON.stringify({ since: 0, clientId })));
  const banner = await admitted;
  return {
    banner,
    run(method, payload, requestId = randomUUID()) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { replies.delete(requestId); reject(new Error('RPC timeout: ' + method)); }, 8_000);
        replies.set(requestId, (frame) => {
          clearTimeout(timer);
          if (frame.error) reject(new Error(frame.error)); else resolve(frame.value);
        });
        ws.send(JSON.stringify({ id: requestId, method, payload }));
      });
    },
  };
}
(async () => {
  const [hostA, hostB] = await Promise.all([start('A'), start('B')]);
  const [a, b] = await Promise.all([connect(hostA), connect(hostB)]);
  assert.notEqual(a.banner.daemonId, b.banner.daemonId);
  assert.deepEqual(await a.run('daemon-projects:list'), []);
  assert.deepEqual(await b.run('daemon-projects:list'), []);
  const [projectA] = await a.run('daemon-projects:create', { path: hostA.project });
  const [projectB] = await b.run('daemon-projects:create', { path: hostB.project });
  assert.notEqual(projectA.id, projectB.id);
  assert.equal(projectA.name, projectB.name);
  assert.equal((await a.run('daemon-projects:verify', { path: hostA.project, projectId: projectA.id })).path, realpathSync.native(hostA.project));
  await assert.rejects(a.run('daemon-projects:verify', { path: hostB.project, projectId: projectA.id }));
  await assert.rejects(a.run('daemon-projects:remove', { id: projectB.id }));
  assert.equal((await a.run('daemon-projects:browse', { path: hostA.profile })).entries.some((entry) => entry.name === projectA.name), true);
  const requestId = randomUUID();
  const seenA = await a.run('daemon-projects:list', undefined, requestId);
  assert.equal(seenA[0].id, projectA.id);
  const anotherSessionOnA = await connect(hostA);
  const result = await anotherSessionOnA.run('daemon-projects:update', { id: projectA.id, name: '서버 A만' }, requestId);
  assert.equal(result[0].name, '서버 A만', 'reply from another caller cannot be reused');
  assert.equal((await b.run('daemon-projects:list'))[0].name, '같은 이름');
  assert.ok(existsSync(path.join(hostA.profile, 'projects.json')));
  writeFileSync(path.join(hostA.project, '서버 한글.txt'), 'server bytes');
  const results = await a.run('pane-chat:remoteWorkspaceFiles', { cwd: hostA.project, query: '한글' });
  assert.equal(results[0].name, '서버 한글.txt');
  const file = Buffer.from('청크 바이트 일치');
  const transfer = await a.run('pane-chat:remoteUploadBegin', { name: '검수.txt', size: file.length });
  await assert.rejects(anotherSessionOnA.run('pane-chat:remoteUploadAppend', { id: transfer.id, offset: 0, base64: file.toString('base64') }));
  await a.run('pane-chat:remoteUploadAppend', { id: transfer.id, offset: 0, base64: file.toString('base64') });
  const finalized = await a.run('pane-chat:remoteUploadFinish', { id: transfer.id });
  assert.deepEqual(readFileSync(typeof finalized === 'string' ? finalized : finalized.path), file);
  console.log('PASS paired A/B: distinct daemon ID and catalog; empty projects; server browse; guarded launch paths; per-client reply isolation; server search/upload.');
})().catch((error) => { console.error(error); process.exitCode = 1; }).finally(async () => {
  for (const socket of sockets) socket.terminate();
  for (const child of children) if (child.exitCode === null) child.kill();
  await Promise.all(children.map((child) => child.exitCode === null ? Promise.race([once(child, 'exit'), sleep(3000)]) : undefined));
  rmSync(temp, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
});
