const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildSync } = require('esbuild');

const code = buildSync({
  stdin: { resolveDir: path.resolve(__dirname, '..'), contents: [
    "export { mergeRemoteHistory } from './src/plugins/pane-chat/remoteHistory';",
    "export { useChatSessionStore } from './src/plugins/pane-chat/chatStore';",
  ].join('\n') },
  bundle: true, platform: 'node', format: 'cjs', write: false,
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', code)(mod, mod.exports);
const { mergeRemoteHistory, useChatSessionStore } = mod.exports;

const user = (id, text, createdAt) => ({ id, role: 'user', text, createdAt });
const assistant = (id, text, createdAt, endedAt, streaming = false) => ({
  id, role: 'assistant', text, createdAt, endedAt, streaming,
  blocks: [
    { id: id + '-thinking', type: 'thinking', text: '검토 중', startedAt: createdAt, endedAt: streaming ? undefined : endedAt },
    { id: id + '-text', type: 'text', text },
  ],
});
const replies = (local, saved, running) => mergeRemoteHistory(local, saved, running).filter((message) => message.role === 'assistant');

test('AGY transcript with the same text does not replace a streaming assistant', () => {
  const live = assistant('a-live', '답변', 1000, undefined, true);
  const saved = assistant('a-2', '답변', 2000, 2000);
  assert.deepEqual(replies([user('u-live', '질문', 1000), live], [user('u-1', '질문', 1010), saved]), [live]);
});

test('AGY transcript ahead of ACP leaves the remaining text for incoming deltas', () => {
  const live = assistant('a-live', '답변 ', 1000, undefined, true);
  const saved = assistant('a-2', '답변 완료', 2000, 2000);
  assert.deepEqual(replies([user('u-live', '질문', 1000), live], [user('u-1', '질문', 1010), saved], true), [live]);
});

test('AGY completed snapshot restores the missing suffix without resetting live timing', () => {
  const live = assistant('a-live', '답변', 1000, undefined, true);
  live.blocks[0].endedAt = 1500;
  const saved = assistant('a-2', '답변 완료', 2000, 2000);
  const sid = 'completed-agy-snapshot';
  useChatSessionStore.setState({ messagesBySession: { [sid]: [user('u-live', '질문', 1000), live] } });
  useChatSessionStore.getState().reconcileRemoteSession(sid, [user('u-1', '질문', 1010), saved], undefined, false);
  const result = useChatSessionStore.getState().messagesBySession[sid].filter((message) => message.role === 'assistant');
  assert.equal(result.length, 1);
  const [merged] = result;
  assert.equal(merged.text, '답변 완료');
  assert.equal(merged.streaming, false);
  assert.ok(merged.endedAt > merged.createdAt);
  assert.deepEqual(merged.blocks[1], saved.blocks[1]);
  assert.deepEqual([merged.id, merged.createdAt], [live.id, live.createdAt]);
  assert.deepEqual([merged.blocks[0].startedAt, merged.blocks[0].endedAt], [1000, 1500]);
});

test('AGY transcript behind ACP does not roll back the streamed reply', () => {
  const live = assistant('a-live', '답변 완료', 1000, undefined, true);
  const saved = assistant('a-2', '답변', 2000, 2000);
  assert.deepEqual(replies([user('u-live', '질문', 1000), live], [user('u-1', '질문', 1010), saved]), [live]);
});

test('AGY trimmed snapshot after done does not erase live elapsed times', () => {
  const live = assistant('a-live', '답변\n ', 1000, 3000);
  live.blocks[0].endedAt = 1800;
  const saved = assistant('a-2', '답변', 2000, 2000);
  const firstMerge = mergeRemoteHistory([user('u-live', '질문', 1000), live], [user('u-1', '질문', 1010), saved]);
  for (const local of [[user('u-live', '질문', 1000), live], firstMerge]) {
    const result = replies(local, [user('u-1', '질문', 1010), saved]);
    assert.equal(result.length, 1);
    const [merged] = result;
    assert.equal(merged.streaming, false);
    assert.deepEqual([merged.createdAt, merged.endedAt], [1000, 3000]);
    assert.deepEqual([merged.blocks[0].startedAt, merged.blocks[0].endedAt], [1000, 1800]);
  }
});

for (const streaming of [true, false]) {
  test('AGY lagging snapshot does not consume an identical reply in the next user turn (streaming=' + streaming + ')', () => {
    const local = [
      user('u-live-1', '반복 질문', 1000), assistant('a-live-1', '같은 답변', 1000, 1400),
      user('u-live-2', '반복 질문', 1500), assistant('a-live-2', '같은 답변', 1500, streaming ? undefined : 1900, streaming),
    ];
    const saved = [user('u-1', '반복 질문', 1010), assistant('a-2', '같은 답변', 1300, 1300)];
    const result = replies(local, saved);
    assert.equal(result.length, 2);
    assert.equal(result[0].createdAt, 1000);
    assert.deepEqual(result[1], local[3]);
  });
}
