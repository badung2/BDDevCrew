// Build with npm run build:electron, then node --test Daemon/sidebar-rpc.test.mjs.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && !path.extname(specifier)) return next(specifier + '.ts', context);
    return next(specifier, context);
  },
});
const { groupProjectSessions, sessionHasUnread } = await import('../src/plugins/sidebar-workspace/projectSessions.ts');
const { PROJECT_RPC, projectSessionKey } = await import('../src/shared/projectProtocol.ts');
hooks.deregister();

const daemon = fileURLToPath(new URL('../dist-electron/daemon.cjs', import.meta.url));

function start(profile) {
  const pending = new Map();
  const child = fork(daemon, ['--local'], {
    env: { ...process.env, HOME: profile, USERPROFILE: profile, BDDEVCREW_HOME: profile },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const ready = new Promise((resolve, reject) => {
    child.on('exit', (code) => reject(new Error('Daemon exited before startup: ' + code)));
    child.on('error', reject);
    child.on('message', (frame) => {
      if (frame.ready) resolve();
      const match = pending.get(frame.id);
      if (!match) return;
      pending.delete(frame.id);
      clearTimeout(match.timer);
      if (frame.error) match.reject(new Error(frame.error));
      else match.resolve(frame.value);
    });
  });
  const invoke = async (method, payload = {}) => {
    await ready;
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Timed out: ' + method)); }, 8000);
      pending.set(id, { resolve, reject, timer });
      child.send({ id, method, payload });
    });
  };
  return { invoke, async close() {
    if (child.exitCode !== null) return;
    const done = once(child, 'exit');
    if (child.connected) child.disconnect();
    await done;
  } };
}

test('project-backed sidebar preserves request order and only applicable real sessions', () => {
  const root = { id: 'root', path: '/projects/a' };
  const nested = { id: 'nested', path: '/projects/a/sub' };
  const sessions = [
    { adapterId: 'agent-codex', conversationId: 'recent-request', cwd: '/projects/a', updatedAt: 40, latestUserRequestAt: 30, latestAssistantResponseAt: 32 },
    { adapterId: 'agent-claude', conversationId: 'recent-finish', cwd: '/projects/a', updatedAt: 99, latestUserRequestAt: 10, latestAssistantResponseAt: 98 },
    { adapterId: 'agent-agy', conversationId: 'fallback', cwd: '/projects/a/sub', updatedAt: 60 },
    { adapterId: 'agent-agy', conversationId: 'outside', cwd: '/projects/ab', updatedAt: 100 },
    { adapterId: 'agent-claude', conversationId: 'removed', cwd: '/projects/a', updatedAt: 80 },
  ];
  const visibility = {
    [projectSessionKey('agent-claude', 'recent-finish')]: 'hidden',
    [projectSessionKey('agent-claude', 'removed')]: 'removed',
  };
  const ids = (rows) => rows.map((x) => x.conversationId);
  let result = groupProjectSessions([root, nested], sessions, visibility, 30);
  assert.deepEqual(ids(result.get('root')), ['recent-request']);
  assert.deepEqual(ids(result.get('nested')), ['fallback']);
  assert.equal(result.size, 2);
  result = groupProjectSessions([{ ...root, showHidden: true }, nested], sessions, visibility, 30);
  assert.deepEqual(ids(result.get('root')), ['recent-request', 'recent-finish']);
});

test('unread only marks new unviewed assistant responses', () => {
  assert.equal(sessionHasUnread(undefined, 100), false);
  assert.equal(sessionHasUnread(90, 100), false);
  assert.equal(sessionHasUnread(110, 100), true);
  assert.equal(sessionHasUnread(110, 100, 110), false);
  assert.equal(sessionHasUnread(120, 100, 110), true);
});

test('built daemon IPC preserves project-fold and reorder; hidden and deleted session state is host-owned', { timeout: 20_000 }, async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'crew-sidebar-test-'));
  const profileA = path.join(temp, 'A');
  const profileB = path.join(temp, 'B');
  const folder1 = path.join(profileA, 'work');
  const folder2 = path.join(profileA, 'notes');
  for (const dir of [folder1, folder2, profileB]) mkdirSync(dir, { recursive: true });
  const cfgDir = path.join(profileA, '.gemini', 'antigravity');
  const claudeDir = path.join(profileA, '.claude', 'projects', 'test');
  for (const dir of [cfgDir, claudeDir]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(cfgDir, 'agy-desk-plugins.json'), JSON.stringify({
    schemaVersion: 1, mounts: [], slots: {}, plugins: {
      'sidebar-workspace': { config: { projectFolders: [folder1] } },
      'agent-claude': { config: { configDir: path.join(profileA, '.claude') } },
    },
  }));
  const conversationId = randomUUID();
  const transcript = path.join(claudeDir, conversationId + '.jsonl');
  const requestMoment = '2026-01-02T03:04:05Z';
  writeFileSync(transcript, [
    { type: 'user', cwd: folder1, timestamp: requestMoment, message: { content: 'An actual user request' } },
    { type: 'assistant', cwd: folder1, timestamp: '2026-01-03T00:00:00Z', message: { model: 'test', content: [{ type: 'text', text: 'An assistant answer' }], usage: { input_tokens: 12 } } },
    { type: 'user', cwd: folder1, timestamp: '2026-01-03T01:00:00Z', message: { content: [{ type: 'tool_result', content: 'A tool result, not a new user request' }] } },
  ].map((entry) => JSON.stringify(entry)).join('\n'));
  let a, b;
  try {
    a = start(profileA);
    b = start(profileB);
    const list = await a.invoke(PROJECT_RPC.list);
    assert.equal(list.length, 1);
    const first = list[0];
    const [, second] = await a.invoke(PROJECT_RPC.create, { path: folder2 });
    const afterFold = await a.invoke(PROJECT_RPC.update, { id: first.id, collapsed: true, showHidden: true });
    assert.equal(afterFold[0].collapsed, true);
    const ordered = await a.invoke(PROJECT_RPC.reorder, { id: second.id, targetId: first.id, placement: 'before' });
    assert.deepEqual(ordered.map(({ id }) => id), [second.id, first.id]);
    const sessions = await a.invoke('agent-claude:sessions.list', { limit: 10 });
    assert.equal(sessions.find((session) => session.conversationId === conversationId)?.latestUserRequestAt, Date.parse(requestMoment));
    assert.equal(sessions.find((session) => session.conversationId === conversationId)?.latestAssistantResponseAt, Date.parse('2026-01-03T00:00:00Z'));
    const target = { adapterId: 'agent-claude', conversationId };
    const key = projectSessionKey(target.adapterId, target.conversationId);
    assert.equal((await a.invoke(PROJECT_RPC.sessionVisibility, { ...target, visibility: 'hidden' }))[key], 'hidden');
    assert.equal((await a.invoke(PROJECT_RPC.sessionVisibility, { ...target, visibility: 'visible' }))[key], undefined);
    assert.equal((await a.invoke(PROJECT_RPC.sessionVisibility, { ...target, visibility: 'removed' }))[key], 'removed');
    assert.equal((await a.invoke(PROJECT_RPC.sessionVisibility, { ...target, visibility: 'visible' }))[key], 'removed');
    assert.deepEqual(await b.invoke(PROJECT_RPC.list), []);
    assert.deepEqual(await b.invoke(PROJECT_RPC.sessionVisibility), {});
    await a.close();
    a = start(profileA);
    assert.deepEqual((await a.invoke(PROJECT_RPC.list)).map(({ id, collapsed }) => [id, collapsed]), [[second.id, undefined], [first.id, true]]);
    assert.equal((await a.invoke(PROJECT_RPC.sessionVisibility))[key], 'removed');
    assert.equal(existsSync(transcript), true);
  } finally {
    await Promise.all([a?.close(), b?.close()]);
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
});
