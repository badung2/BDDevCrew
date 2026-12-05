const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const code = buildSync({ stdin: { contents: [
  "export { ClaudePluginBridge } from './electron/plugins/agent-claude/bridge';",
  "export { loadClaudeTranscript } from './electron/plugins/agent-claude/transcript';",
  "export { mergeRemoteHistory } from './src/plugins/pane-chat/remoteHistory';",
  "export { useChatSessionStore as store } from './src/plugins/pane-chat/chatStore';",
  "export { createTurnInventory } from './Daemon/turnInventory';",
  "export { startRemoteSessionReconciliation } from './src/plugins/pane-chat/remoteSessionReconciliation';",
  "export { useLayoutStore } from './src/kernel/client';",
  "export { AGENT_BUS } from './src/shared/agentProtocol';",
  "export { prependCrewTitleDirective, hideCrewTitleInHistory } from './src/shared/crewTitle';",
].join('\n'), resolveDir: root }, bundle: true, platform: 'node', format: 'cjs', write: false,
external: ['electron', '@anthropic-ai/claude-agent-sdk'] }).outputFiles[0].text;
const mod = { exports: {} };
new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
const { ClaudePluginBridge, loadClaudeTranscript, mergeRemoteHistory, store, createTurnInventory } = mod.exports;
const thought = (thinking) => ({ type: 'thinking', thinking });
const text = (text) => ({ type: 'text', text });
const tool = { type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'README.md' } };
const card = (sid) => store.getState().messagesBySession[sid]?.filter((m) => m.role === 'assistant') ?? [];
const views = (m) => m.blocks.filter((b) => b.type !== 'tool').map(({ id, type, text }) => [id, type, text]);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-claude-replay-'));
  fs.mkdirSync(path.join(dir, 'projects', 'fixture'), { recursive: true });
  const log = path.join(dir, 'projects', 'fixture', 'native.jsonl');
  const records = [];
  const events = [];
  const tabSessionId = 'tab::fixture';
  const output = (ev) => { events.push(ev); store.getState().handleAgentEvent(ev); };
  const inventory = createTurnInventory((_, event) => output(event));
  const config = { cliPath: '', configDir: dir, defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' };
  const bridge = new ClaudePluginBridge({ getConfig: () => config, quota: {}, emit: (ev) => inventory.emit('agent:event', ev) });
  t.after(() => { bridge.dispose(); fs.rmSync(dir, { force: true, recursive: true }); });
  store.setState({ messagesBySession: {}, runningSessions: {} });
  let worker;
  let seq = 0;
  // Inject only the native SDK worker boundary; real sendPrompt mints the UUID.
  bridge.openWorker = async (opts) => {
    worker = { ...opts, tabSessionId, sessionId: 'native', closed: false, inTurn: false, hasCommittedTurn: true,
      openedPermissionMode: 'default', currentPermissionMode: 'default', responses: new Map(), seenFrames: new Set(),
      emittedToolIds: new Set(), blockOffsets: new Map(), noticeTexts: new Set(), subagents: new Map(), activeBashTails: new Map(),
      abortController: new AbortController(), inputQueue: { push: (msg) => record(msg), close() {} }, queryRuntime: {} };
    bridge.workers.set(tabSessionId, worker);
    return { ok: true, worker };
  };
  function record(msg) {
    records.push({ ...msg, timestamp: new Date(1000 + records.length).toISOString() });
    return msg;
  }
  function feed(msg) { bridge.handleSdkMessage(worker, { session_id: 'native', parent_tool_use_id: null, ...msg }); }
  function stream(event) { const msg = { type: 'stream_event', uuid: 'event-' + ++seq, event }; feed(msg); return msg; }
  function assistant(id, content, stop_reason = null, uuid = 'assistant-' + ++seq) {
    const msg = record({ type: 'assistant', uuid, message: { id, model: 'fixture', content, stop_reason } }); feed(msg); return msg;
  }
  return { records, events, tabSessionId, inventory, feed, stream, assistant,
    async send(prompt = '반복 질문') {
      const state = store.getState();
      store.setState({ messagesBySession: { ...state.messagesBySession, [tabSessionId]: [
        ...(state.messagesBySession[tabSessionId] ?? []), { id: 'optimistic-' + ++seq, role: 'user', text: prompt, createdAt: Date.now() },
      ] } });
      const req = { tabSessionId, externalSessionId: 'native', prompt, cwd: dir, mode: 'turbo' };
      const result = await inventory.invoke((r) => bridge.sendPrompt(r), 'agent-claude', req, {});
      assert.equal(result.ok, true, result.error);
      assert.equal(card(tabSessionId).at(-1).providerTurnId, 'claude-turn:' + records.at(-1).uuid);
      return records.at(-1).uuid;
    },
    start(id) { stream({ type: 'message_start', message: { id } }); },
    block(index, kind, chunks, stop = true) {
      const frames = [stream({ type: 'content_block_start', index, content_block: { type: kind, [kind]: '' } })];
      for (const value of chunks) frames.push(stream({ type: 'content_block_delta', index, delta: { type: kind + '_delta', [kind]: value } }));
      if (stop) frames.push(stream({ type: 'content_block_stop', index }));
      return frames;
    },
    done() { stream({ type: 'message_stop' }); feed({ type: 'result', subtype: 'success' }); return card(tabSessionId).at(-1); },
    read() { fs.writeFileSync(log, records.map((r) => JSON.stringify(r)).join('\n')); return loadClaudeTranscript('native', undefined, dir).messages; },
  };
}

test('whole replay: per-block SDK frames, full snapshot and repeated stream add nothing', async (t) => {
  const f = fixture(t); await f.send(); f.start('msg-a');
  f.block(0, 'thinking', ['reason']); f.assistant('msg-a', [thought('reason')]);
  const replay = f.block(1, 'text', ['answer']); const frame = f.assistant('msg-a', [text('answer')]);
  f.feed(frame); replay.forEach(f.feed);
  f.assistant('msg-a', [thought('reason'), text('answer')], 'end_turn');
  f.assistant('msg-a', [thought('reason'), text('answer')], 'end_turn');
  const live = f.done(); const saved = f.read().at(-1);
  assert.equal(live.text, 'answer'); assert.equal(live.thinking, 'reason');
  assert.deepEqual(views(live), views(saved));
});

test('fresh UUID replay does not create a block without matching indexed stream content', async (t) => {
  const f = fixture(t); await f.send(); f.start('msg-replay');
  f.block(0, 'text', ['same'], false);
  const first = f.assistant('msg-replay', [text('same')]);
  f.stream({ type: 'content_block_stop', index: 0 });
  f.feed({ ...first, uuid: 'fresh-replay-before-next-start' });
  assert.deepEqual(views(card(f.tabSessionId)[0]).map((b) => b[2]), ['same']);
  f.stream({ type: 'content_block_start', index: 1, content_block: text('') });
  f.feed({ ...first, uuid: 'fresh-replay-during-next-block' });
  assert.deepEqual(views(card(f.tabSessionId)[0]).map((b) => b[2]), ['same']);
  f.stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'sa' } });
  f.feed({ ...first, uuid: 'fresh-replay-during-shared-prefix' });
  assert.deepEqual(views(card(f.tabSessionId)[0]).map((b) => b[2]), ['same']);
  f.stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'me' } });
  const second = f.assistant('msg-replay', [text('same')]);
  f.stream({ type: 'content_block_stop', index: 1 });
  f.feed({ ...second, uuid: 'fresh-replay-after-second-stop' });
  f.stream({ type: 'message_stop' });
  f.feed({ ...first, uuid: 'fresh-replay-after-message-stop' });
  const live = f.done();
  assert.deepEqual(views(live).map((b) => b[2]), ['same', 'same']);
  // The native CLI persists both singleton rows with the final stop reason.
  for (const record of [first, second]) {
    f.records.find((r) => r.uuid === record.uuid).message.stop_reason = 'end_turn';
  }
  assert.deepEqual(views(live), views(f.read().at(-1)));
});

for (const ending of ['block_stop', 'message_stop', 'different_completion', 'different_delta']) {
  test('shared prefix resolves at ' + ending, async (t) => {
    const f = fixture(t); await f.send(); f.start('msg-prefix');
    f.block(0, 'text', ['same'], false);
    f.assistant('msg-prefix', [text('same')]);
    f.stream({ type: 'content_block_stop', index: 0 });
    f.block(1, 'text', ['sa'], false);
    const ambiguous = f.assistant('msg-prefix', [text('same')]);
    assert.deepEqual(views(card(f.tabSessionId)[0]).map((b) => b[2]), ['same']);
    let expected = 'same';
    if (ending === 'different_completion' || ending === 'different_delta') {
      f.records.pop(); // Injected replay was never a second native JSONL row.
      expected = ending === 'different_delta' ? 'salt' : 'sa';
      if (ending === 'different_delta') f.stream({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'lt' } });
      if (ending === 'different_completion') {
        f.assistant('msg-prefix', [text(expected)]);
        f.feed({ ...ambiguous, uuid: 'late-replay-after-distinct-completion' });
      }
      else f.records.push({ ...ambiguous, message: { ...ambiguous.message, content: [text(expected)] } });
    } else {
      f.feed({ ...ambiguous, uuid: 'replay-of-held-completion' });
    }
    if (ending !== 'message_stop') f.stream({ type: 'content_block_stop', index: 1 });
    const live = f.done();
    assert.equal(live.text, 'same\n\n' + expected);
    assert.deepEqual(views(live), views(f.read().at(-1)));
  });
}

test('partial replay: final snapshots fill an empty stream and append only missing suffixes', async (t) => {
  const f = fixture(t); await f.send(); f.start('msg-b');
  f.block(0, 'thinking', []); f.assistant('msg-b', [thought('reason')]);
  f.block(1, 'text', ['pre']); f.assistant('msg-b', [text('prefix')]);
  f.start('msg-b'); f.block(1, 'text', ['pr', 'efix', '!']);
  const replayed = f.assistant('msg-b', [text('prefix!')]);
  f.feed(replayed);
  // The stream restarted with new frame IDs. Its replayed final retains the original envelope UUID on disk.
  f.records.pop();
  f.records.push(f.records.at(-1));
  f.assistant('msg-b', [thought('reason'), text('prefix!')], 'end_turn');
  const live = f.done();
  assert.equal(live.text, 'prefix!'); assert.equal(live.thinking, 'reason');
  assert.deepEqual(views(live), views(f.read().at(-1)));
});

test('reconnect: lagging JSONL, gap tail repair and repeated event delivery share one turn', async (t) => {
  const f = fixture(t); await f.send(); f.start('msg-c');
  f.assistant('msg-c', [thought('reason')]); f.assistant('msg-c', [tool]);
  f.assistant('msg-c', [text('pre')]);
  const lag = f.read(); const [turn] = f.inventory.list();
  const reconnect = 'reattach';
  const replay = (ev) => store.getState().handleAgentEvent({ ...ev, tabSessionId: reconnect });
  store.getState().reconcileRemoteSession(reconnect, lag, undefined, true, turn);
  f.assistant('msg-c', [thought('reason'), tool, text('prefix')], 'end_turn');
  const live = f.done();
  const content = f.events.filter((e) => e.type === 'text_delta');
  assert.deepEqual(content.map((e) => e.delta), ['pre', 'fix']);
  replay(content[1]); content.forEach(replay);
  assert.equal(card(reconnect).length, 1); assert.equal(card(reconnect)[0].text, 'prefix');
  const replayOnly = 'replay-only';
  for (const event of [...content].reverse()) store.getState().handleAgentEvent({ ...event, tabSessionId: replayOnly });
  assert.equal(card(replayOnly)[0].text, 'prefix');
  const gap = 'gap';
  store.getState().handleAgentEvent({ ...content[1], tabSessionId: gap });
  store.getState().reconcileRemoteSession(gap, lag, undefined, true, turn);
  assert.equal(card(gap).length, 1); assert.equal(card(gap)[0].text, 'prefix');
  const saved = f.read();
  const current = store.getState().messagesBySession[f.tabSessionId];
  const merged = mergeRemoteHistory([...current, { ...live, id: 'duplicate' }], saved);
  assert.deepEqual(views(merged.at(-1)), views(live));
  assert.equal(merged.filter((m) => m.role === 'assistant').length, 1);
  assert.deepEqual(mergeRemoteHistory(merged, saved), merged);
});

test('reconnect range replay: all orders, overlaps and independent blocks', () => {
  const chunks = [['ab', 2], ['cd', 4], ['ef', 6]];
  for (const order of [[2, 0, 1], [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 1, 0]]) {
    for (const kind of ['text', 'thinking']) {
      const sid = kind + order.join('');
      const providerTurnId = 'claude-turn:' + sid;
      const send = (delta, endOffset, blockId = 'block') => store.getState().handleAgentEvent({
        type: kind + '_delta', tabSessionId: sid, providerTurnId, delta, endOffset, blockId,
      });
      send('other', 5, 'other');
      for (const i of order) send(...chunks[i]);
      assert.deepEqual(views(card(sid)[0]), [['other', kind, 'other'], ['block', kind, 'abcdef']], sid);
      send('bcde', 5); send('efg', 7); send('ab', 2);
      assert.deepEqual(views(card(sid)[0]), [['other', kind, 'other'], ['block', kind, 'abcdefg']], sid);
    }
  }
});

test('JSONL repairs sparse blocks before or after done without leaking to the next turn', async (t) => {
  const f = fixture(t); await f.send();
  f.assistant('msg-gap', [text('abc')]);
  const history = f.read();
  const saved = history.at(-1);
  const providerTurnId = saved.providerTurnId;
  const blockId = saved.blocks[0].id;
  for (const doneFirst of [false, true]) {
    const sid = 'sparse-' + doneFirst;
    const emit = (ev) => store.getState().handleAgentEvent({ ...ev, tabSessionId: sid, providerTurnId });
    emit({ type: 'text_delta', blockId, delta: 'ef', endOffset: 6 });
    emit({ type: 'text_delta', blockId, delta: 'ab', endOffset: 2 });
    const done = () => emit({ type: 'done', exitCode: 0 });
    if (doneFirst) done();
    store.getState().reconcileRemoteSession(sid, history, undefined, !doneFirst, { providerTurnId });
    assert.equal(card(sid)[0].text, 'abcef');
    if (!doneFirst) done();
    assert.equal(card(sid)[0].streaming, false);
    assert.equal(store.getState().runningSessions[sid], false);
    // Later JSONL fills the remaining hole after the live turn has stopped.
    f.records.at(-1).message.content = [text('abcd')];
    const newer = f.read();
    f.records.at(-1).message.content = [text('abc')];
    store.getState().reconcileRemoteSession(sid, newer, undefined, false);
    assert.equal(card(sid)[0].text, 'abcdef');
    assert.equal(card(sid)[0].blocks[0].sourceRanges, undefined);
    emit({ type: 'text_delta', blockId, delta: 'fg', endOffset: 7 });
    assert.equal(card(sid)[0].streaming, false);
    assert.equal(store.getState().runningSessions[sid], false);
    store.getState().handleAgentEvent({ type: 'text_delta', tabSessionId: sid,
      providerTurnId: providerTurnId + '-next', blockId, delta: 'ok', endOffset: 2 });
    assert.deepEqual(card(sid).map(({ text }) => text), ['abcdefg', 'ok']);
  }
});

test('cardless done survives reconnect alias removal and late first delta', () => {
  const api = store.getState();
  const sid = 'done-first-local', remote = 'done-first-remote';
  const providerTurnId = 'claude-turn:done-first';
  const emit = (event) => api.handleAgentEvent({ ...event, tabSessionId: remote, providerTurnId });
  api.bindTurnAlias(remote, sid);
  emit({ type: 'done', exitCode: 0 });
  assert.deepEqual(card(sid), []);
  emit({ type: 'text_delta', blockId: 'a', delta: 'late', endOffset: 4 });
  assert.deepEqual(card(sid).map((m) => [m.text, m.streaming]), [['late', false]]);
  assert.equal(store.getState().runningSessions[sid], false);
  assert.deepEqual(card(remote), []);
  api.cleanupSession(sid);
  api.bindTurnAlias(remote, sid);
  emit({ type: 'text_delta', blockId: 'a', delta: 'new', endOffset: 3 });
  assert.deepEqual(card(sid).map((m) => [m.text, m.streaming]), [['new', true]]);
});

test('old cardless turn replay leaves the next Claude turn running and last', () => {
  const api = store.getState();
  const tabSessionId = 'done-first-next';
  const old = 'claude-turn:old-empty', next = 'claude-turn:next-running';
  const emit = (providerTurnId, event) => api.handleAgentEvent({ ...event, tabSessionId, providerTurnId });
  emit(old, { type: 'done', exitCode: 0 });
  emit(next, { type: 'turn_start' });
  emit(next, { type: 'text_delta', blockId: 'a', delta: 'current', endOffset: 7 });
  emit(old, { type: 'text_delta', blockId: 'a', delta: 'late', endOffset: 4 });
  emit(old, { type: 'done', exitCode: 0 });
  assert.deepEqual(card(tabSessionId).map((m) => [m.providerTurnId, m.text, m.streaming]),
    [[old, 'late', false], [next, 'current', true]]);
  assert.equal(store.getState().runningSessions[tabSessionId], true);
});

for (const mode of ['keyed', 'legacy-keyless', 'keyless', 'keyless-with-local-next', 'keyless-newer-run']) {
test('stale work.turns cannot revive a remotely completed turn or strand its body: ' + mode, async (t) => {
  const { startRemoteSessionReconciliation, useLayoutStore, AGENT_BUS } = mod.exports;
  const api = store.getState();
  const sid = 'inventory-local', remote = 'inventory-remote';
  const old = 'claude-turn:inventory-old', next = 'claude-turn:inventory-next';
  const listeners = new Map();
  const publish = (name, payload) => { for (const fn of listeners.get(name) ?? []) fn({ payload }); };
  const subscribe = (name, fn) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name).add(fn);
    return () => listeners.get(name).delete(fn);
  };
  const emit = (tabSessionId, providerTurnId, event) => publish(AGENT_BUS.EVENT,
    { ...event, adapterId: 'agent-claude', tabSessionId, providerTurnId });
  const delta = (delta, endOffset) => ({ type: 'text_delta', blockId: 'a', delta, endOffset });
  const pending = [];
  const layout = useLayoutStore.getState();
  const priorWindow = global.window;
  let dispose;
  t.after(() => {
    dispose?.();
    useLayoutStore.setState(layout);
    if (priorWindow === undefined) delete global.window; else global.window = priorWindow;
    for (const id of [sid, remote]) api.cleanupSession(id);
  });
  global.window = { deskKernel: { env: { workspaceDaemonOwned: true } } };
  useLayoutStore.setState({ bootPhase: 'hydrated', groups: { test: { tabs: [{ paneType: 'chat',
    state: { sessionId: sid, adapterId: 'agent-claude', externalSessionId: 'inventory-conv' } }] } } });
  subscribe(AGENT_BUS.EVENT, ({ payload }) => api.handleAgentEvent(payload));
  startRemoteSessionReconciliation({ bus: { subscribe }, scope: { onDispose: (fn) => { dispose = fn; } },
    rpc: { invoke: (method) => method === 'daemon:work.turns' ? new Promise((resolve) => pending.push(resolve)) : Promise.resolve(undefined) } });
  publish('daemon:reconnected');
  assert.equal(pending.length, 1);
  const inventory = createTurnInventory((_, event) => publish(AGENT_BUS.EVENT, event));
  const req = { tabSessionId: remote, externalSessionId: 'inventory-conv' };
  await inventory.invoke(() => ({ ok: true }), 'agent-claude', req, {});
  const [snapshot] = inventory.list();
  assert.equal(snapshot.providerTurnId, undefined);
  if (mode === 'keyless-newer-run') {
    // Snapshot a genuinely new run after a previous completion on this SID.
    inventory.emit('agent:event', { type: 'done', tabSessionId: remote, adapterId: 'agent-claude', providerTurnId: old, exitCode: 0 });
    await inventory.invoke(() => ({ ok: true }), 'agent-claude', req, {});
    const [newer] = inventory.list();
    pending.shift()([newer]);
    await new Promise(setImmediate);
    assert.equal(store.getState().runningSessions[sid], true);
    emit(remote, next, { type: 'turn_start' });
    emit(remote, next, delta('new', 3));
    assert.deepEqual(card(sid).map((m) => [m.providerTurnId, m.text]), [[next, 'new']]);
    return;
  }
  inventory.emit('agent:event', { type: 'done', tabSessionId: remote, adapterId: 'agent-claude', providerTurnId: old, exitCode: 0 });
  emit(remote, old, delta('ab', 2));
  emit(remote, next, { type: 'turn_start' });
  emit(remote, next, delta('other', 5));
  const localNext = 'claude-turn:local-next';
  if (mode === 'keyless-with-local-next') {
    emit(sid, localNext, { type: 'turn_start' });
    emit(sid, localNext, delta('local', 5));
  }
  pending.shift()([mode === 'keyed' ? { ...snapshot, providerTurnId: old } :
    mode === 'legacy-keyless' ? { ...snapshot, runId: undefined } : snapshot]);
  await new Promise(setImmediate);
  assert.equal(Boolean(store.getState().runningSessions[sid]), mode === 'keyless-with-local-next');
  assert.deepEqual(card(sid).map((m) => [m.text, m.streaming]), mode === 'keyless-with-local-next' ? [['ab', false], ['local', true]] : [['ab', false]]);
  emit(remote, old, delta('cd', 4));
  assert.deepEqual(card(remote).map((m) => [m.providerTurnId, m.text]), [[next, 'other']]);
  assert.equal(card(sid)[0].text, 'abcd');
  if (mode !== 'keyless-with-local-next') {
    emit(sid, localNext, { type: 'turn_start' });
    emit(sid, localNext, delta('local', 5));
  }
  emit(remote, old, delta('ef', 6));
  assert.deepEqual(card(sid).map((m) => [m.text, m.streaming]), [['abcdef', false], ['local', true]]);
  assert.equal(store.getState().runningSessions[sid], true);
});

}

test('legitimate repetition: identical chunks, blocks and subsequent turns survive', async (t) => {
  const f = fixture(t);
  for (const id of ['msg-1', 'msg-2']) {
    await f.send(); f.start(id);
    f.block(0, 'text', ['same', 'same']); f.assistant(id, [text('samesame')]);
    f.block(1, 'text', ['samesame']); f.assistant(id, [text('samesame')]);
    f.assistant(id, [text('samesame'), text('samesame')], 'end_turn');
    assert.equal(f.done().text, 'samesame\n\nsamesame');
  }
  const loaded = f.read();
  const merged = mergeRemoteHistory(store.getState().messagesBySession[f.tabSessionId], loaded);
  assert.equal(merged.length, 4);
  assert.deepEqual(merged.map((m) => m.providerTurnId), loaded.map((m) => m.providerTurnId));
  assert.notEqual(merged[0].providerTurnId, merged[2].providerTurnId);
});


test('a first old done after the next aliased turn starts cannot clear its running state or alias', () => {
  const api = store.getState();
  const sid = 'late-done-local', remote = 'late-done-remote';
  const old = 'claude-turn:late-done-old', next = 'claude-turn:late-done-next';
  const emit = (providerTurnId, event) => api.handleAgentEvent({ ...event, tabSessionId: remote, providerTurnId });
  const delta = (delta, endOffset) => ({ type: 'text_delta', blockId: 'a', delta, endOffset });
  api.bindTurnAlias(remote, sid, next);
  emit(next, { type: 'turn_start' });
  emit(old, { type: 'done', exitCode: 0 });
  emit(old, delta('late', 4));
  emit(next, delta('current', 7));
  assert.deepEqual(card(sid).map((m) => [m.providerTurnId, m.text, m.streaming]),
    [[old, 'late', false], [next, 'current', true]]);
  assert.deepEqual(card(remote), []);
  assert.equal(store.getState().runningSessions[sid], true);
  api.cleanupSession(sid);
});

test('bind moves an already-streaming remote reply before done or subsequent delta', () => {
  const api = store.getState();
  const sid = 'live-alias-local', remote = 'live-alias-remote';
  const providerTurnId = 'claude-turn:live-alias';
  const emit = (event) => api.handleAgentEvent({ ...event, tabSessionId: remote, providerTurnId });
  emit({ type: 'text_delta', blockId: 'a', delta: 'pre', endOffset: 3 });
  api.bindTurnAlias(remote, sid, providerTurnId);
  emit({ type: 'done', exitCode: 0 });
  emit({ type: 'text_delta', blockId: 'a', delta: 'fix', endOffset: 6 });
  assert.deepEqual(card(sid).map((m) => [m.text, m.streaming]), [['prefix', false]]);
  assert.deepEqual(card(remote), []);
  assert.notEqual(store.getState().runningSessions[remote], true);
  api.cleanupSession(sid);
});

test('replayed blocks of a single SDK message render in native index order', () => {
  const api = store.getState();
  const tabSessionId = 'replay-block-order', providerTurnId = 'claude-turn:replay-block-order';
  api.handleAgentEvent({ type: 'text_delta', tabSessionId, providerTurnId,
    blockId: JSON.stringify(['claude', 'msg', 1]), delta: 'body', endOffset: 4 });
  api.handleAgentEvent({ type: 'thinking_delta', tabSessionId, providerTurnId,
    blockId: JSON.stringify(['claude', 'msg', 0]), delta: 'reason', endOffset: 6 });
  assert.deepEqual(views(card(tabSessionId)[0]).map((b) => b.slice(1)), [['thinking', 'reason'], ['text', 'body']]);
  api.cleanupSession(tabSessionId);
});


test('first-turn title removal preserves source positions through replay and history repair', async () => {
  const api = store.getState();
  const tabSessionId = 'title-indexed', providerTurnId = 'claude-turn:title-indexed';
  const { prependCrewTitleDirective, hideCrewTitleInHistory } = mod.exports;
  const raw = '[Model]\n<title>Heading</title>\n\nBody';
  const request = prependCrewTitleDirective('Question');
  const sent = [];
  const inventory = createTurnInventory((_, event) => { if (event.type === 'text_delta') sent.push(event); });
  await inventory.invoke(() => ({ ok: true }), 'agent-claude', { tabSessionId, requestCrewTitle: true, prompt: request }, {});
  inventory.emit('agent:event', { type: 'text_delta', adapterId: 'agent-claude', tabSessionId, providerTurnId,
    blockId: 'title-block', endOffset: raw.length, delta: raw });
  assert.deepEqual(sent.map(({ delta, endOffset }) => [delta, endOffset]), [['[Model]\n', 8], ['Body', raw.length]]);
  for (const event of [...sent].reverse()) api.handleAgentEvent(event);
  const history = hideCrewTitleInHistory([
    { role: 'user', id: 'title-q', text: request, createdAt: 0 },
    { role: 'assistant', id: 'title-a', providerTurnId, text: raw, createdAt: 1,
      blocks: [{ type: 'text', id: 'title-block', text: raw, sourceEndOffset: raw.length }] },
  ], 'Heading');
  api.reconcileRemoteSession(tabSessionId, history, undefined, false);
  assert.deepEqual(card(tabSessionId).map(({ text }) => text), ['[Model]\nBody']);
  api.cleanupSession(tabSessionId);
});


test('fresh UUID prefix replay of an earlier confirmed block does not create a third block', async (t) => {
  const f = fixture(t); await f.send(); f.start('msg-prefix-replay');
  f.block(0, 'text', ['alpha']);
  const first = f.assistant('msg-prefix-replay', [text('alpha')]);
  f.block(1, 'text', ['beta']);
  f.assistant('msg-prefix-replay', [text('beta')]);
  const partial = { ...first, uuid: 'fresh-prefix', message: { ...first.message, content: [text('alp')] } };
  f.feed(partial);
  f.stream({ type: 'message_stop' });
  f.feed({ ...partial, uuid: 'fresh-prefix-after-stop' });
  const live = f.done();
  assert.equal(live.text, 'alpha\n\nbeta');
  assert.deepEqual(views(live), views(f.read().at(-1)));
});


test('a partial replay match cannot swallow the active block completion', async (t) => {
  const f = fixture(t); await f.send(); f.start('msg-active-prefix');
  f.block(0, 'text', ['alpha']);
  f.assistant('msg-active-prefix', [text('alpha')]);
  f.block(1, 'text', ['al'], false);
  f.assistant('msg-active-prefix', [text('alp')]);
  assert.equal(card(f.tabSessionId)[0].text, 'alpha\n\nalp');
  f.stream({ type: 'content_block_stop', index: 1 });
  const live = f.done();
  assert.deepEqual(views(live).map((b) => b[2]), ['alpha', 'alp']);
  assert.deepEqual(views(live), views(f.read().at(-1)));
});
