import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { WebSocket } from 'ws';

const waitFor = (condition) => new Promise((resolve, reject) => {
  const timeout = Date.now() + 10_000;
  const check = () => {
    if (condition()) resolve();
    else if (Date.now() > timeout) reject(new Error('Timed out waiting for remote harness'));
    else setTimeout(check, 30);
  };
  check();
});

async function isolatedDaemon(name) {
  const dir = await mkdtemp(path.join(tmpdir(), 'crew-agent-'));
  const profile = path.join(dir, '.claude');
  const alt = path.join(dir, 'profile-work');
  const fixture = path.join(dir, 'fixture.json');
  const bin = path.join(dir, 'bin');
  await Promise.all([mkdir(profile), mkdir(alt), mkdir(bin)]);
  const claude = (id) => JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:20128' },
    modelPicker: { replaceBuiltInOptions: true, options: [{ model: id }] } });
  await writeFile(path.join(profile, 'settings.json'), claude(name + '-model'));
  await writeFile(path.join(alt, 'settings.json'), claude(name + '-other-model'));
  await writeFile(fixture, JSON.stringify({ source: '9Router', status: 'ok', capturedAt: new Date().toISOString(),
    accounts: [{ provider: 'fixture', id: name, windows: [{ label: '5h', remainingPercent: name === 'A' ? 40 : 80 }] }] }));
  if (process.platform !== 'win32') {
    const marker = path.join(dir, 'live');
    await writeFile(marker, 'on');
    await writeFile(path.join(bin, 'agy'), '#!/bin/sh\n[ "$1" = "--version" ] && { echo agy-fixture; exit; }\n' +
      '[ "$1" = "models" ] && [ -s "$CREW_AGY_FIXTURE" ] && { printf "fixture-model  Fixture model\\n"; exit; }\nexit 1\n',
      { mode: 0o700 });
  }
  const free = net.createServer();
  free.listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address();
  free.close();
  await once(free, 'close');
  const child = spawn(process.execPath, ['dist-electron/daemon.cjs'], { env: { ...process.env,
    HOME: dir, USERPROFILE: dir, PATH: bin + path.delimiter + process.env.PATH,
    CREW_AGY_FIXTURE: path.join(dir, 'live'),
    BDDEVCREW_HOME: path.join(dir, 'crew'), BDDEVCREW_PORT: String(port),
    BDDEVCREW_PUBLIC_URL: 'wss://localhost/bddevcrew',
    BDDEVCREW_9ROUTER_ORIGIN: 'http://127.0.0.1:20128', BDDEVCREW_9ROUTER_QUOTA_SNAPSHOT: fixture,
    ANTHROPIC_BASE_URL: '', CLAUDE_CONFIG_DIR: profile, BDDEVCREW_CLAUDE_PROFILES: alt,
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (data) => { output += data.toString(); });
  child.stderr.on('data', (data) => { output += data.toString(); });
  await waitFor(() => /페어링 코드: \S+/.test(output));
  const code = output.match(/페어링 코드: (\S+)/)[1];
  const pairResponse = await fetch('http://127.0.0.1:' + port + '/api/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
  });
  assert.equal(pairResponse.status, 200);
  const { token } = await pairResponse.json();

  const connect = async () => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/bddevcrew', { headers: { Authorization: 'Bearer ' + token } });
    const events = [];
    ws.on('message', (data) => { events.push(JSON.parse(data.toString())); });
    await once(ws, 'open');
    ws.send(JSON.stringify({ since: 0 }));
    await waitFor(() => events.some((frame) => frame.ready));
    const invoke = async (method, payload) => {
      const id = randomUUID();
      ws.send(JSON.stringify({ id, method, payload }));
      await waitFor(() => events.some((frame) => frame.id === id));
      const frame = events.find((item) => item.id === id);
      if (frame.error) throw new Error(frame.error);
      return frame.value;
    };
    return { invoke, events, close: () => ws.terminate() };
  };
  return { connect, dir, fixture, close: async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore' });
      else child.kill('SIGTERM');
      await done;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } };
}

test('two daemon targets isolate settings, accounts, model lists and router quotas', async (t) => {
  const a = await isolatedDaemon('A'); t.after(() => a.close());
  const b = await isolatedDaemon('B'); t.after(() => b.close());
  const one = await a.connect(), two = await a.connect(), other = await b.connect();
  t.after(() => { one.close(); two.close(); other.close(); });
  const pluginId = 'agent-claude';
  const models = (client) => client.invoke('agent-claude:models.catalog');
  assert.deepEqual((await models(one)).models.map((m) => m.value), ['default', 'A-model']);
  assert.equal((await models(one)).source, 'settings');
  assert.deepEqual((await models(other)).models.map((m) => m.value), ['default', 'B-model']);
  assert.equal((await one.invoke('agent-claude:quota.get')).buckets[0].remainingFraction, 0.4);
  assert.equal((await other.invoke('agent-claude:quota.get')).buckets[0].remainingFraction, 0.8);
  const quota = JSON.parse(await readFile(a.fixture, 'utf8'));
  await writeFile(a.fixture, JSON.stringify({ ...quota, capturedAt: new Date(Date.now() - 16 * 60_000).toISOString() }));
  const stale = await one.invoke('agent-claude:quota.get', { force: true });
  assert.match(stale.sourceLabel, /^9Router/);
  assert.equal(stale.buckets.length, 0);
  assert.match(stale.error, /15분/);

  await one.invoke('daemon:agent-settings.update', { pluginId, patch: { defaultModel: 'A-override' } });
  await waitFor(() => two.events.some((frame) => frame.event === 'agent:state.changed'));
  const state = () => two.invoke('daemon:agent-state');
  assert.equal((await state())[pluginId].config.defaultModel, 'A-override');
  assert.notEqual((await other.invoke('daemon:agent-state'))[pluginId].config.defaultModel, 'A-override');
  const roster = await one.invoke('daemon:agent-accounts', { pluginId });
  assert.equal(roster.profiles.length, 2);
  assert.equal(Object.hasOwn(roster.profiles[0], 'root'), false);
  await one.invoke('daemon:agent-accounts.select', { pluginId, profileId: roster.profiles.find((record) => !record.active).id });
  assert.deepEqual((await models(two)).models.map((m) => m.value), ['default', 'A-other-model']);
  await assert.rejects(one.invoke('daemon:agent-accounts.select', { pluginId, profileId: '/not-registered' }));
  await assert.rejects(one.invoke('daemon:agent-settings.update', { pluginId, patch: { configDir: '/not-registered' } }));
  await assert.rejects(one.invoke('daemon:agent-settings.update', { pluginId, patch: { localPermission: 'invalid' } }));
  await assert.rejects(one.invoke('daemon:agent-settings.update', { pluginId, patch: { authToken: 'synthetic' } }));
  await assert.rejects(one.invoke('agent-claude:auth.login'));
  await one.invoke('daemon:agent-state.enable', { pluginId, enabled: false });
  assert.equal((await state())[pluginId].enabled, false);
  await assert.rejects(models(two));
  assert.equal((await other.invoke('daemon:agent-state'))[pluginId].enabled, true);

  if (process.platform !== 'win32') {
    const getAgy = (client, force) => client.invoke('agent-agy:models.catalog', { force });
    const live = await getAgy(two, true);
    assert.equal(live.source, 'live');
    assert.equal(live.models[0].value, 'fixture-model');
    assert.equal((await getAgy(one, false)).observedAt, live.observedAt);
    await writeFile(path.join(a.dir, 'live'), '');
    await writeFile(path.join(b.dir, 'live'), '');
    const cached = await getAgy(two, true);
    assert.equal(cached.source, 'cache');
    assert.equal(cached.lookupFailed, true);
    assert.equal(cached.observedAt, live.observedAt);
    const defaults = await getAgy(other, true);
    assert.equal(defaults.source, 'fallback');
    assert.equal(defaults.lookupFailed, true);
    assert.equal(defaults.observedAt, null);
  }
});
