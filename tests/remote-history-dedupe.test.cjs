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

const keyed = (message, n) => ({ ...message, providerTurnId: 'agy-turn-' + n });

test('AGY keyed streaming card remains the delta target while history has different planner grouping', () => {
  const sid = 'agy-keyed-active';
  const store = useChatSessionStore.getState();
  const savedUser = keyed(user('u-saved', '다른 형식', 50000), 1);
  const saved = keyed(assistant('a-saved', '이력 중간 응답\n\n최종 응답', 51000, 51001), 1);
  useChatSessionStore.setState({ messagesBySession: { [sid]: [user('u-live', '질문', 5), assistant('a-live', '', 5, undefined, true)] } });
  const emit = (ev) => store.handleAgentEvent({ ...ev, adapterId: 'agent-agy', tabSessionId: sid, providerTurnId: saved.providerTurnId });
  emit({ type: 'turn_start' });
  emit({ type: 'text_delta', delta: 'ACP 중간' });
  store.reconcileRemoteSession(sid, [savedUser, saved], undefined, true);
  const messages = () => useChatSessionStore.getState().messagesBySession[sid];
  assert.equal(messages().length, 2);
  assert.equal(messages()[1].text, 'ACP 중간');
  assert.equal(messages()[1].id, 'a-live');
  emit({ type: 'text_delta', delta: ' 응답' });
  assert.equal(messages()[1].text, 'ACP 중간 응답');
  emit({ type: 'done', exitCode: 0 });
  store.reconcileRemoteSession(sid, [savedUser, { ...saved, text: '짧음' }], undefined, false);
  assert.equal(messages()[1].text, 'ACP 중간 응답');
  store.reconcileRemoteSession(sid, [savedUser, saved], undefined, false);
  assert.equal(messages().length, 2);
  assert.equal(messages()[1].text, saved.text);
  assert.equal(messages()[1].streaming, false);
});

test('AGY late history claims all copies of its key without dropping a distinct notification and unsaved reply', () => {
  const prompt = keyed(user('u-live', '질문', 10), 1);
  const live = keyed(assistant('a-live', '최종 응답', 10, 20), 1);
  const notification = { ...keyed(user('notification', '<task-notification>실제 알림</task-notification>', 11), 2), taskNotification: true };
  const unsaved = keyed(assistant('a-unsaved', live.text, 11, 22), 2);
  const savedPrompt = keyed(user('u-100', '질문', 600), 1);
  const previous = [keyed(user('u-older', '이전 질문', 490), 99), keyed(assistant('a-older', '이전 턴', 500, 510), 99)];
  const lag = [...previous, savedPrompt];
  const first = mergeRemoteHistory([prompt, live, notification, unsaved], lag);
  assert.ok(first.includes(live));
  assert.ok(first.includes(unsaved));
  const saved = keyed(assistant('a-saved', live.text, 650, 651), 1);
  const second = mergeRemoteHistory([...first, { ...saved }, { ...live, id: 'a-stuck', streaming: true }], [...lag, saved]);
  assert.deepEqual(second.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  assert.equal(second.filter((m) => m.role === 'assistant' && m.providerTurnId === live.providerTurnId).length, 1);
  assert.equal(second[4], notification);
  assert.equal(second[5], unsaved);
  assert.deepEqual(mergeRemoteHistory(second, [...lag, saved]), second);
});

test('AGY keyless SQLite card with the same saved ID disappears once JSONL publishes the key', () => {
  const prompt = keyed(user('u-1', '질문', 1), 0);
  const live = keyed(assistant('a-live', '전체 답변', 8, undefined, true), 0);
  const legacy = assistant('a-2', '중간', 2, 3);
  const first = mergeRemoteHistory([prompt, live], [prompt, legacy], true);
  assert.equal(first.filter((m) => m.role === 'assistant').length, 2);
  const saved = keyed({ ...legacy, text: '전체 답변' }, 0);
  assert.deepEqual(replies(first, [prompt, saved], true), [live]);
  const upgraded = replies([prompt, legacy], [prompt, saved]);
  assert.equal(upgraded.length, 1);
  assert.equal(upgraded[0].providerTurnId, 'agy-turn-0');
});

for (const hydrate of [true, false]) {
  test('reconnected AGY deltas retain saved body and blocks (inventory=' + hydrate + ')', () => {
    const sid = 'agy-reconnect-' + hydrate;
    const store = useChatSessionStore.getState();
    const saved = keyed(assistant('a-2', '저장 본문', 2, 3), 0);
    useChatSessionStore.setState({ messagesBySession: { [sid]: [saved] } });
    if (hydrate) store.reconcileRemoteSession(sid, [saved], undefined, true, { providerTurnId: saved.providerTurnId });
    const emit = (ev) => store.handleAgentEvent({ ...ev, adapterId: 'agent-agy', tabSessionId: sid, providerTurnId: saved.providerTurnId });
    emit({ type: 'text_delta', delta: ' 다음' });
    emit({ type: 'thinking_delta', delta: '검증' });
    emit({ type: 'tool_use', tool: { id: 'tool-new', name: 'Read', status: 'running' } });
    emit({ type: 'steps_update', steps: [{ title: '다음 단계', status: 'in_progress' }] });
    const messages = () => useChatSessionStore.getState().messagesBySession[sid];
    assert.equal(messages().length, 1);
    const [card] = messages();
    assert.equal(card.id, saved.id);
    assert.equal(card.text, '저장 본문 다음');
    assert.deepEqual(card.blocks.map((b) => b.type), ['thinking', 'text', 'thinking', 'tool', 'steps']);
    assert.equal(card.streaming, true);
    assert.equal(card.endedAt, undefined);
    emit({ type: 'done', exitCode: 0 });
    assert.equal(messages()[0].streaming, false);
  });
}

test('task_notification before turn_start assigns one shared key to notification and assistant', () => {
  const sid = 'agy-notification-key';
  const store = useChatSessionStore.getState();
  const earlier = keyed(user('previous', '질문', 1), 0);
  const reply = keyed(assistant('previous-answer', '응답', 2, 3), 0);
  useChatSessionStore.setState({ messagesBySession: { [sid]: [earlier, reply] } });
  const emit = (ev) => store.handleAgentEvent({ ...ev, adapterId: 'agent-agy', tabSessionId: sid });
  const text = '<task-notification><task-id>x</task-id><agent>a</agent><status>done</status></task-notification>';
  emit({ type: 'task_notification', id: 'notification', text, createdAt: 4 });
  emit({ type: 'turn_start', providerTurnId: 'agy-turn-1' });
  emit({ type: 'text_delta', providerTurnId: 'agy-turn-1', delta: '후속' });
  emit({ type: 'done', providerTurnId: 'agy-turn-1', exitCode: 0 });
  const cards = useChatSessionStore.getState().messagesBySession[sid];
  assert.deepEqual(cards.map((m) => m.providerTurnId), ['agy-turn-0', 'agy-turn-0', 'agy-turn-1', 'agy-turn-1']);
  assert.equal(cards[2].taskNotification, true);
  assert.equal(cards[3].text, '후속');
});

test('released AGY ordinal does not retain its key on the rejected cards', () => {
  const sid = 'agy-released-ordinal';
  const store = useChatSessionStore.getState();
  const providerTurnId = 'agy-turn-0';
  useChatSessionStore.setState({ messagesBySession: { [sid]: [user('rejected', '질문', 1)] } });
  const emit = (ev) => store.handleAgentEvent({ ...ev, adapterId: 'agent-agy', tabSessionId: sid, providerTurnId });
  emit({ type: 'turn_start' });
  emit({ type: 'done', exitCode: 1, error: 'rejected', unrecordedTurn: true });
  const cards = useChatSessionStore.getState().messagesBySession[sid];
  assert.equal(cards.some((m) => m.providerTurnId === providerTurnId), false);
});
