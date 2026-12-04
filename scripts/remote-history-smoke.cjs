// node --test scripts/remote-history-smoke.cjs
const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('esbuild');

const output = buildSync({
  absWorkingDir: path.resolve(__dirname, '..'),
  entryPoints: ['src/plugins/pane-chat/remoteHistory.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
}).outputFiles[0];
const compiled = { exports: {} };
new Function('module', 'exports', output.text)(compiled, compiled.exports);
const { mergeRemoteHistory } = compiled.exports;

// Anonymized AGY session: the locally completed reply contains the first planner
// segment, while sessions.load groups two planner segments under the same user.
const at = 1_796_362_095_000;
const first = 'I will investigate the failed operation.';
const second = 'Both background checks are running.';
const tools = [{ id: 'tool-1' }, { id: 'tool-2' }];
const savedUser = { id: 'u-0', role: 'user', text: 'Fix the operation', createdAt: at };
const savedReply = {
  id: 'a-2', role: 'assistant', text: first + '\n\n' + second,
  createdAt: at + 2_000, endedAt: at + 28_000, tools,
  blocks: [{ id: 'tx-2', type: 'text', text: first }, { id: 'tx-6', type: 'text', text: second }],
};
const savedNext = { id: 'u-7', role: 'user', text: 'Background result', createdAt: at + 121_000 };
const liveUser = { ...savedUser, id: 'live-u', createdAt: at - 500 };
const liveReply = { id: 'live-a', role: 'assistant', text: first, createdAt: at - 500, endedAt: at + 32_500, tools };
const saved = [savedUser, savedReply, savedNext];
const ids = (messages) => messages.map(({ id }) => id);

test('reconciles the completed first planner segment in place and restores the saved suffix', () => {
  const merged = mergeRemoteHistory([liveUser, liveReply], saved);
  assert.deepEqual(ids(merged), ids(saved));
  assert.equal(merged[1].text, savedReply.text);
  assert.deepEqual(merged[1].blocks, savedReply.blocks);
  assert.equal(merged[1].tools.length, 2);
  assert.equal(merged[1].endedAt - merged[1].createdAt, 26_000);
  const reloaded = mergeRemoteHistory(merged, saved);
  assert.deepEqual(ids(reloaded), ids(saved));
  assert.deepEqual(reloaded.map(({ role, text }) => [role, text]), merged.map(({ role, text }) => [role, text]));
});

test('never prepends an unmatched reply belonging to an already matched prompt', () => {
  const earlierUser = { ...liveUser, id: 'old-u', text: 'Earlier question', createdAt: at - 4000 };
  const earlierReply = { ...liveReply, id: 'old-a', text: 'Earlier answer', createdAt: at - 3000 };
  const local = [earlierUser, earlierReply, liveUser, { ...liveReply, text: 'Different local text' }];
  assert.deepEqual(ids(mergeRemoteHistory(local, saved)), ['old-u', 'old-a', ...ids(saved)]);
});

test('keeps an identical opening in a separate pending user turn', () => {
  const pendingUser = { ...liveUser, id: 'pending-u', text: 'Different new question', createdAt: at + 130_000 };
  const pendingReply = { ...liveReply, id: 'pending-a', createdAt: pendingUser.createdAt, streaming: true };
  assert.deepEqual(ids(mergeRemoteHistory([liveUser, liveReply, pendingUser, pendingReply], saved, true)),
    [...ids(saved), 'pending-u', 'pending-a']);
});

test('does not prefix-match distinct provider turns', () => {
  const local = { ...liveReply, providerTurnId: 'live-turn', createdAt: at + 30_000 };
  const history = [savedUser, { ...savedReply, providerTurnId: 'saved-turn' }];
  assert.deepEqual(ids(mergeRemoteHistory([liveUser, local], history)), ['u-0', 'a-2', 'live-a']);
});

for (const identity of ['message ID', 'provider turn ID']) {
  test('reserves an earlier exact ' + identity + ' match before a later fuzzy match', () => {
    const images = ['live-only.png'];
    const byId = identity === 'message ID';
    const local = { ...liveReply, images, ...(byId ? {} : { providerTurnId: 'exact-turn' }) };
    const exact = {
      ...savedReply, id: byId ? local.id : 'exact-reply', text: 'Exact saved reply',
      ...(byId ? {} : { providerTurnId: 'exact-turn' }),
    };
    const fuzzy = byId ? savedReply : { ...savedReply, text: first };
    const merged = mergeRemoteHistory([liveUser, local], [savedUser, exact, fuzzy]);
    assert.deepEqual(ids(merged), [savedUser.id, exact.id, fuzzy.id]);
    assert.deepEqual(merged[1].images, images);
    assert.equal(merged[2].images, undefined);
  });
}

test('keeps a distinct older provider turn inside its matched user turn on every reload', () => {
  const localUser = { ...liveUser, createdAt: 990 };
  const local = { ...liveReply, providerTurnId: 'turn-a', createdAt: 990, endedAt: 995 };
  const user = { ...savedUser, createdAt: 1000 };
  const reply = { ...savedReply, providerTurnId: 'turn-b', createdAt: 1010, endedAt: 1100 };
  const next = { ...savedNext, createdAt: 1200 };
  const history = [user, reply, next];
  const merged = mergeRemoteHistory([localUser, local], history);
  assert.deepEqual(ids(merged), [user.id, reply.id, local.id, next.id]);
  assert.equal(merged[2], local);
  assert.deepEqual(ids(mergeRemoteHistory(merged, history)), ids(merged));
});

test('a saved stream cannot steal a stream reserved for an earlier exact ID', () => {
  const local = { ...liveReply, streaming: true, images: ['live-only.png'] };
  const exact = { ...savedReply, id: local.id, streaming: true };
  const fuzzy = { ...savedReply, streaming: true };
  const merged = mergeRemoteHistory([liveUser, local], [savedUser, exact, fuzzy], true);
  assert.deepEqual(ids(merged), [savedUser.id, exact.id, fuzzy.id]);
  assert.deepEqual(merged[1].images, local.images);
  assert.equal(merged[2].images, undefined);
});

test('keeps an unmatched streaming reply last while running', () => {
  const stream = {
    id: 'live-stream', role: 'assistant', text: 'Still generating',
    providerTurnId: 'live-turn', createdAt: liveUser.createdAt, streaming: true,
  };
  const history = [savedUser, { ...savedReply, providerTurnId: 'saved-turn' }, savedNext];
  const merged = mergeRemoteHistory([liveUser, stream], history, true);
  assert.deepEqual(ids(merged), [...ids(history), stream.id]);
  assert.equal(merged.at(-1), stream);
});
