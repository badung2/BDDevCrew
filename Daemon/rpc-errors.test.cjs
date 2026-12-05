const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { randomUUID, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WS = require('ws');

async function receive(emitter, predicate, send) {
  const signal = AbortSignal.timeout(8000);
  for await (const [data] of messages(emitter, signal, send)) {
    const frame = Buffer.isBuffer(data) ? JSON.parse(data) : data;
    if (predicate(frame)) return frame;
  }
}

async function* messages(emitter, signal, send) {
  const iterator = require('node:events').on(emitter, 'message', { signal });
  try { send?.(); yield* iterator; } finally { await iterator.return(); }
}

function invoke(emitter, method, payload) {
  const id = randomUUID();
  const frame = { id, method, payload };
  return receive(emitter, (msg) => msg.id === id, () => emitter.send(emitter instanceof WS ? JSON.stringify(frame) : frame));
}

function assertFailure(frame, code, message) {
  assert.match(frame.requestId, /^[0-9a-f]{16}$/);
  assert.equal(frame.errorCode, code);
  assert.equal(frame.error, message + ' (요청 ID: ' + frame.requestId + ')');
}

for (const local of [true, false]) test(local ? 'inherited IPC is trusted' : 'shared loopback is trusted; paired WS is not', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-rpc-'));
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const remoteKey = randomBytes(32).toString('base64url');
  fs.writeFileSync(path.join(profile, 'server.key'), remoteKey);
  const child = fork(path.join(__dirname, '../dist-electron/daemon.cjs'), local ? ['--local'] : [], {
    env: { ...process.env, BDDEVCREW_HOME: profile, BDDEVCREW_PUBLIC_URL: '', BDDEVCREW_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
  });
  const closed = once(child, 'exit');
  const sockets = [];
  try {
    let client = child;
    let remote;
    let denied;
    if (local) await receive(child, (msg) => msg.ready);
    else {
      const signal = AbortSignal.timeout(8000);
      const lines = require('node:readline').createInterface({ input: child.stdout });
      try {
        for await (const [line] of require('node:events').on(lines, 'line', { signal })) {
          if (line.includes('ws://127.0.0.1:')) break;
        }
      } finally { lines.close(); child.stdout.resume(); }
      const key = JSON.parse(fs.readFileSync(path.join(profile, 'local-serv.json'), 'utf8')).key;
      const connect = async (route, token) => {
        const ws = new WS('ws://127.0.0.1:' + port + route, { headers: { Authorization: 'Bearer ' + token } });
        sockets.push(ws);
        await once(ws, 'open', { signal: AbortSignal.timeout(8000) });
        await receive(ws, (msg) => msg.ready, () => ws.send(JSON.stringify({ since: 0 })));
        return ws;
      };
      client = await connect('/_bddevcrew_local', key);
      remote = await connect('/bddevcrew', remoteKey);
      denied = await invoke(remote, 'agent-claude:auth.login');
      assertFailure(denied, 'LOCAL_ONLY', '이 설정은 서버에서 직접 변경해야 합니다.');
      assert.equal((await invoke(remote, 'test:unknown')).errorCode, 'METHOD_NOT_REGISTERED');
    }
    assert.equal((await invoke(client, 'test:auth.check')).errorCode, 'METHOD_NOT_REGISTERED');
    await invoke(client, 'daemon:agent-state.enable', { pluginId: 'agent-claude', enabled: false });
    const disabled = await invoke(remote ?? client, 'agent-claude:prompt.send', {});
    assertFailure(disabled, 'HARNESS_DISABLED', '하네스가 비활성화되어 있습니다.');
    await invoke(client, 'daemon:agent-state.enable', { pluginId: 'agent-claude', enabled: true });
    assert.equal((await invoke(client, 'agent-claude:prompt.send', { tabSessionId: 'sess_bot_missing' })).errorCode, 'BOT_HOME_UNAVAILABLE');
    const payload = { sessionId: randomUUID(), tabSessionId: 'sk-private-session-token', externalSessionId: 'private.external.token', prompt: 'private prompt', token: 'private-token', apiKey: 'private-key', Authorization: 'private-auth' };
    const missing = await invoke(client, 'test:private-method-token', payload);
    assertFailure(missing, 'METHOD_NOT_REGISTERED', 'Unsupported daemon method');
    const failed = await invoke(client, 'daemon:agent-state.enable', null);
    assert.match(failed.requestId, /^[0-9a-f]{16}$/);
    assert.equal(failed.error, '서버에서 요청을 처리하지 못했습니다. 데몬 오류 로그를 확인해 주세요. (요청 ID: ' + failed.requestId + ')');
    const log = fs.readFileSync(path.join(profile, 'logs/daemon-error.log'), 'utf8');
    assert.doesNotMatch(log, /private[- .]/);
    const rows = log.trim().split('\n').map((line) => JSON.parse(line.slice(line.indexOf('{'))));
    const row = rows.find((record) => record.requestId === failed.requestId);
    assert.equal(row.method, 'daemon:agent-state.enable');
    assert.equal(row.stage, 'handler');
    assert.match(row.message, /^TypeError:/);
    assert.ok(row.stack.length >= 3 && row.stack.length <= 5);
    const missingRow = rows.find((record) => record.requestId === missing.requestId);
    assert.equal(missingRow.method, '<unregistered>');
    assert.equal(missingRow.sessionId, payload.sessionId.slice(0, 8) + '…');
    assert.ok(!log.includes(payload.sessionId));
    assert.equal(missingRow.tabSessionId, '[redacted]');
    assert.equal(missingRow.externalSessionId, '[redacted]');
    assert.equal(rows.find((record) => record.requestId === disabled.requestId).code, 'HARNESS_DISABLED');
    if (denied) assert.equal(rows.find((record) => record.requestId === denied.requestId).stage, 'policy');
  } finally {
    for (const socket of sockets) socket.terminate();
    if (child.connected) child.disconnect();
    await closed;
    fs.rmSync(profile, { recursive: true, force: true });
  }
});


test('capacity rejection includes a logged request ID', async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'daemon-capacity-'));
  let child;
  try {
    const outfile = path.join(profile, 'daemon.cjs');
    // Hold calls in a stub runtime; exercise the real dispatch, memo and logger.
    await require('esbuild').build({
      entryPoints: [path.join(__dirname, 'main.ts')], outfile, bundle: true, platform: 'node', packages: 'external',
      plugins: [{ name: 'hold-rpc', setup(build) {
        build.onResolve({ filter: /^\.\/runtime$/ }, () => ({ path: 'runtime', namespace: 'hold-rpc' }));
        build.onLoad({ filter: /.*/, namespace: 'hold-rpc' }, () => ({ contents:
          'exports.DaemonUserError = class extends Error {}; exports.createRuntime = async () => ({ hasMethod: () => true, invoke: () => new Promise(() => {}), dispose: async () => {} });' }));
      } }],
    });
    child = fork(outfile, ['--local'], { env: { ...process.env, BDDEVCREW_HOME: profile, NODE_PATH: path.join(__dirname, '../node_modules') } });
    await receive(child, (msg) => msg.ready);
    for (let i = 0; i < 256; i++) child.send({ id: randomUUID(), method: 'daemon:status' });
    const busy = await invoke(child, 'daemon:status');
    assertFailure(busy, 'SERVER_BUSY', '서버에 처리 중인 요청이 너무 많습니다.');
    const log = fs.readFileSync(path.join(profile, 'logs/daemon-error.log'), 'utf8');
    const row = JSON.parse(log.slice(log.indexOf('{')));
    assert.equal(row.requestId, busy.requestId);
    assert.equal(row.stage, 'capacity');
    assert.equal(row.method, 'daemon:status');
  } finally {
    if (child?.connected) {
      const exited = once(child, 'exit');
      child.disconnect();
      await exited;
    }
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
