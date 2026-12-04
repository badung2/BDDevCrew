'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-agy-steps-'));
const prevHome = process.env.HOME;
const prevProfile = process.env.USERPROFILE;
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
const bundle = path.join(tmp, 'bundle.cjs');
buildSync({
  stdin: {
    contents: [
      "export { AgyPluginBridge } from './electron/plugins/agent-agy/bridge';",
      "export { createTurnInventory } from './Daemon/turnInventory';",
      "export { countAgyTranscriptTurns, loadTranscriptMessages } from './electron/plugins/agent-agy/transcript';",
    ].join('\n'),
    resolveDir: root,
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  outfile: bundle,
});
const mod = require(bundle);

test('turnInventory caches latest steps and focus across client restarts', async () => {
  const emitted = [];
  const inv = mod.createTurnInventory((topic, payload) => emitted.push({ topic, payload }));
  await inv.invoke(async () => ({ ok: true }), 'agent-agy', { tabSessionId: 'tab-old', cwd: tmp, prompt: 'hi' }, {});
  inv.emit('agent:event', { type: 'session_init', tabSessionId: 'tab-old', adapterId: 'agent-agy', agyConversationId: 'conv-1' });
  const s1 = [{ title: '1단계', status: 'in_progress' }, { title: '2단계', status: 'pending' }];
  const s2 = [{ title: '1단계', status: 'done' }, { title: '2단계', status: 'in_progress' }];
  inv.emit('agent:event', { type: 'steps_update', tabSessionId: 'tab-old', adapterId: 'agent-agy', steps: s1 });
  inv.emit('agent:event', { type: 'steps_update', tabSessionId: 'tab-old', adapterId: 'agent-agy', steps: s2 });
  inv.emit('agent:event', { type: 'focus_update', tabSessionId: 'tab-old', adapterId: 'agent-agy', focus: '빌드 검수' });
  const list = inv.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].conversationId, 'conv-1');
  assert.deepEqual(list[0].steps, s2);
  assert.equal(list[0].focus, '빌드 검수');
});

test('agy transcript loader parses JSON-stringified update_steps and keeps single latest block per turn', () => {
  const cid = '11111111-1111-4111-8111-111111111111';
  const logDir = path.join(tmp, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const jsonl = path.join(logDir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-02T01:00:00Z', content: '작업 시작' }),
    JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:05Z', tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify([{ title: 'A', status: 'in_progress' }, { title: 'B', status: 'pending' }]) } }] }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-02T01:00:10Z', tool_calls: [{ name: 'update_steps', args: { steps: JSON.stringify([{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }]) } }], content: '중간 보고' }),
  ];
  fs.writeFileSync(jsonl, lines.join('\n') + '\n', 'utf8');
  const msgs = mod.loadTranscriptMessages(cid, jsonl);
  const assistant = msgs.find((m) => m.role === 'assistant');
  assert.ok(assistant, 'assistant message should be loaded');
  const stepBlocks = (assistant.blocks || []).filter((b) => b.type === 'steps');
  assert.equal(stepBlocks.length, 1, 'duplicate steps blocks must collapse into one latest block');
  assert.equal(stepBlocks[0].items[0].status, 'done');
  assert.equal(stepBlocks[0].items[1].status, 'in_progress');
});

test('ACP and full JSONL share the request key across intermediate and final planner steps', async () => {
  const cid = '22222222-2222-4222-8222-222222222222';
  const tab = 'tab-acp';
  const adapterId = 'agent-agy';
  const events = [];
  const inventory = mod.createTurnInventory(() => {});
  const bridge = new mod.AgyPluginBridge({ getConfig: () => ({}), quota: { getCachedSnapshot: () => ({ buckets: [] }) }, emit: (ev) => {
    events.push(ev);
    inventory.emit('agent:event', { ...ev, adapterId });
  } });
  const daemon = { closed: false };
  bridge.ensureDaemon = async () => daemon;
  bridge.ensureWatcher = () => {};
  let finish, input;
  bridge.sendRequest = async (_daemon, method, params) => {
    if (method === 'session/new' || method === 'session/resume') return { sessionId: cid };
    if (method === 'session/prompt') {
      input = params.prompt.find((block) => block.type === 'text').text;
      return new Promise((resolve) => { finish = () => resolve({ stopReason: 'end_turn' }); });
    }
    return {};
  };
  const req = { tabSessionId: tab, agyConversationId: null, prompt: '반복 질문', cwd: tmp };
  const logDir = path.join(tmp, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const jsonl = path.join(logDir, 'transcript_full.jsonl');
  const save = (...rows) => fs.appendFileSync(jsonl, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const read = () => mod.loadTranscriptMessages(cid, jsonl);
  const notice = '<task-notification><task-id>real-task</task-id><agent>worker</agent><status>done</status></task-notification>';
  await inventory.invoke(() => bridge.sendPrompt(req), adapterId, req, {});
  const firstKey = events.find((e) => e.type === 'turn_start').providerTurnId;
  assert.equal(input, req.prompt);
  assert.equal(firstKey, 'agy-turn-0');
  assert.equal(inventory.list()[0].providerTurnId, firstKey);
  bridge.handleSessionUpdate(cid, { sessionUpdate: 'agent_message_chunk', content: { text: '중간 보고' } });
  bridge.handleSessionUpdate(cid, { sessionUpdate: 'tool_call', toolCallId: 't1', name: 'Read' });
  bridge.handleSessionUpdate(cid, { sessionUpdate: 'tool_call', toolCallId: 't2', name: 'update_steps', args: { steps: [{ title: '검사', status: 'done' }] } });
  assert.deepEqual(events.filter((e) => ['text_delta', 'tool_use', 'steps_update'].includes(e.type)).map((e) => e.providerTurnId), [firstKey, firstKey, firstKey]);
  save({ step_index: 20, type: 'USER_INPUT', content: '<USER_REQUEST>\n' + input + '\n</USER_REQUEST>' },
    { step_index: 21, type: 'PLANNER_RESPONSE', content: '중간 보고', tool_calls: [{ id: 't1', name: 'Read' }] },
    { step_index: 22, type: 'GENERIC', content: '도구 결과' },
    { step_index: 23, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'update_steps', args: { steps: [{ title: '검사', status: 'done' }] } }] });
  assert.deepEqual(read().map((m) => [m.role, m.providerTurnId, m.text]), [['user', firstKey, '반복 질문'], ['assistant', firstKey, '중간 보고']]);
  assert.deepEqual(read()[1].blocks.map((b) => b.type), ['tool', 'text', 'steps']);
  finish();
  await bridge.tabBindings.get(tab).activePromptPromise;
  assert.equal(events.at(-1).providerTurnId, firstKey);
  assert.equal(read()[1].providerTurnId, firstKey);
  save({ step_index: 24, type: 'PLANNER_RESPONSE', content: '최종 답변' });
  assert.equal(read()[1].text, '중간 보고\n\n최종 답변');
  const next = { ...req, agyConversationId: cid, prompt: notice };
  await inventory.invoke(() => bridge.sendPrompt(next), adapterId, next, {});
  const secondKey = events.filter((e) => e.type === 'turn_start').at(-1).providerTurnId;
  assert.equal(secondKey, 'agy-turn-1');
  assert.equal(input, notice);
  finish();
  await bridge.tabBindings.get(tab).activePromptPromise;
  // Send another request while ordinal 1 is not yet in either source.
  await inventory.invoke(() => bridge.sendPrompt(next), adapterId, next, {});
  assert.equal(events.filter((e) => e.type === 'turn_start').at(-1).providerTurnId, 'agy-turn-2');
  save({ step_index: 25, type: 'USER_INPUT', content: input }, { step_index: 26, type: 'PLANNER_RESPONSE', content: '최종 답변' });
  assert.deepEqual(read().map((m) => m.providerTurnId), [firstKey, firstKey, secondKey, secondKey]);
  assert.equal(read()[2].text, notice);
  save({ step_index: 40, type: 'USER_INPUT', content: notice }, { step_index: 41, type: 'PLANNER_RESPONSE', content: '다음 답변' });
  finish();
  await bridge.tabBindings.get(tab).activePromptPromise;
  const reopened = new mod.AgyPluginBridge({ getConfig: () => ({}), quota: { getCachedSnapshot: () => ({ buckets: [] }) }, emit: (ev) => events.push(ev) });
  reopened.ensureDaemon = bridge.ensureDaemon;
  reopened.ensureWatcher = bridge.ensureWatcher;
  reopened.sendRequest = bridge.sendRequest;
  assert.equal((await reopened.sendPrompt(next)).ok, true);
  assert.equal(events.at(-1).providerTurnId, 'agy-turn-3');
  finish();
  await reopened.tabBindings.get(tab).activePromptPromise;
});

for (const failure of ['rpc-error', 'refusal', 'recorded-error']) {
  test('ACP ordinal follows recorded boundaries after ' + failure, async () => {
    const cid = '44444444-4444-4444-8444-44444444444' + ['rpc-error', 'refusal', 'recorded-error'].indexOf(failure);
    const tab = 'tab-ordinal';
    const log = path.join(tmp, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const save = (...steps) => fs.appendFileSync(log, steps.map((step) => JSON.stringify(step)).join('\n') + '\n');
    save({ step_index: 0, type: 'USER_INPUT', content: 'existing' });
    const events = [];
    const bridge = new mod.AgyPluginBridge({ getConfig: () => ({}), quota: { getCachedSnapshot: () => ({ buckets: [] }) }, emit: (ev) => events.push(ev) });
    bridge.ensureDaemon = async () => ({ closed: false });
    bridge.ensureWatcher = () => {};
    let attempt = 0;
    bridge.sendRequest = async (_daemon, method) => {
      if (method === 'session/resume') return { sessionId: cid };
      if (method !== 'session/prompt') return {};
      const index = ++attempt * 10;
      if (attempt === 1) {
        if (failure === 'refusal') return { stopReason: 'refusal' };
        if (failure === 'recorded-error') save({ step_index: index, type: 'USER_INPUT', content: 'recorded failure' });
        throw new Error('rejected');
      }
      save({ step_index: index, type: 'USER_INPUT', content: 'success ' + attempt },
        { step_index: index + 1, type: 'PLANNER_RESPONSE', content: 'answer ' + attempt });
      return { stopReason: 'end_turn' };
    };
    const run = async () => {
      assert.equal((await bridge.sendPrompt({ agyConversationId: cid, tabSessionId: tab, prompt: 'question', cwd: tmp })).ok, true);
      await bridge.tabBindings.get(tab).activePromptPromise;
      const start = events.filter((ev) => ev.type === 'turn_start').at(-1);
      const done = events.at(-1);
      assert.equal(done.type, 'done');
      assert.equal(start.providerTurnId, done.providerTurnId);
      return done;
    };
    const rejected = await run();
    assert.equal(rejected.providerTurnId, 'agy-turn-1');
    assert.equal(rejected.exitCode, 1);
    assert.equal(Boolean(rejected.unrecordedTurn), failure !== 'recorded-error');
    const first = failure === 'recorded-error' ? 2 : 1;
    for (const ordinal of [first, first + 1]) {
      const done = await run();
      assert.equal(done.exitCode, 0);
      assert.equal(done.providerTurnId, 'agy-turn-' + ordinal);
      assert.equal(mod.loadTranscriptMessages(cid).at(-1).providerTurnId, done.providerTurnId);
    }
  });
}

test('SQLite input boundaries count even without display payload; full JSONL overlap is counted once', () => {
  const { DatabaseSync } = require('node:sqlite');
  const cid = '33333333-3333-4333-8333-333333333333';
  const cli = path.join(tmp, '.gemini', 'antigravity-cli');
  const native = path.join(cli, 'conversations');
  fs.mkdirSync(native, { recursive: true });
  const db = new DatabaseSync(path.join(native, cid + '.db'));
  db.exec('CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)');
  db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(cid);
  const insert = db.prepare('INSERT INTO steps VALUES(?,?,?,NULL)');
  const planner = (text) => {
    const bytes = Buffer.from(text);
    return Buffer.concat([Buffer.from([8, 15, 162, 1, bytes.length + 2, 10, bytes.length]), bytes]);
  };
  insert.run(0, 14, null);
  insert.run(7, 14, null);
  insert.run(8, 15, planner('sqlite'));
  db.close();
  assert.equal(mod.countAgyTranscriptTurns(cid), 2);
  assert.deepEqual(mod.loadTranscriptMessages(cid).map((m) => [m.id, m.providerTurnId, m.text]), [['a-8', 'agy-turn-1', 'sqlite']]);
  const log = path.join(cli, 'brain', cid, '.system_generated', 'logs', 'transcript_full.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, [
    { step_index: 0, type: 'USER_INPUT', content: 'first' },
    { type: 'USER_INPUT', content: 'ignore unindexed input' },
    { type: 'PLANNER_RESPONSE', content: 'ignore unindexed response' },
  ].map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(mod.countAgyTranscriptTurns(cid), 2);
  assert.deepEqual(mod.loadTranscriptMessages(cid).map((m) => [m.id, m.providerTurnId, m.text]), [
    ['u-0', 'agy-turn-0', 'first'], ['a-8', 'agy-turn-1', 'sqlite'],
  ]);
  fs.writeFileSync(log, [
    { step_index: 0, type: 'USER_INPUT', content: 'first' },
    { step_index: 7, type: 'USER_INPUT', content: 'second' },
    { step_index: 8, type: 'PLANNER_RESPONSE', content: 'jsonl' },
  ].map((row) => JSON.stringify(row)).join('\n'));
  assert.equal(mod.countAgyTranscriptTurns(cid), 2);
  assert.deepEqual(mod.loadTranscriptMessages(cid).map((m) => [m.id, m.providerTurnId, m.text]), [
    ['u-0', 'agy-turn-0', 'first'], ['u-7', 'agy-turn-1', 'second'], ['a-8', 'agy-turn-1', 'jsonl'],
  ]);
});

test('ChatPaneView pins steps while isRunning and App.tsx links build version to GitHub releases', () => {
  const cpv = fs.readFileSync(path.join(root, 'src/plugins/pane-chat/ChatPaneView.tsx'), 'utf8');
  assert.ok(cpv.includes('(!last.streaming && !isRunning)'), 'pinnedSteps must remain visible when isRunning is true after restart');
  const app = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.ok(app.includes('https://github.com/badung2/BDDevCrew/releases'), 'bottom-left version button must target GitHub releases');
  assert.ok(app.includes('kernel:shell:open-external'), 'version button must open via kernel:shell:open-external');
  process.env.HOME = prevHome;
  process.env.USERPROFILE = prevProfile;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});
