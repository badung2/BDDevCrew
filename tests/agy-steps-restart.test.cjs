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
      "export { createTurnInventory } from './Daemon/turnInventory';",
      "export { loadTranscriptMessages } from './electron/plugins/agent-agy/transcript';",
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
