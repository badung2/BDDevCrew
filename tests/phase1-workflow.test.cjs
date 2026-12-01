const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const root = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-p1-'));
const bundle = path.join(temp, 'bundle.cjs');
buildSync({ stdin: { contents: [
  "export * from './Daemon/workflows';",
  "export * from './Daemon/workflowSeeds';",
  "export * from './src/shared/workflowProtocol';",
].join('\n'), resolveDir: root }, platform: 'node', format: 'cjs', bundle: true, outfile: bundle });
const m = require(bundle);

test('workflows.sqlite seeds Mixdog Korean defaults, persists CRUD + project prefs across reopen', () => {
  const dbFile = path.join(temp, 'workflows.sqlite');
  const s1 = m.createWorkflowStore(dbFile);
  const snap = s1.getStateSnapshot();
  assert.equal(snap.workflows.length, 1);
  assert.equal(snap.workflows[0].id, 'default');
  assert.equal(snap.agents.length, 11);
  assert.equal(snap.agents.filter((a) => a.kind === 'builtin').length, 3);
  assert.equal(snap.agents.filter((a) => a.kind === 'subagent').length, 7);

  const custom = s1.saveWorkflow({ name: '엄격 검수', description: '리뷰 강화', body: '모든 변경을 엄격히 검증한다.' });
  s1.setProjectPref({ projectId: 'proj-1', workflowId: custom.id, orchestrationMode: 'swarm' });
  s1.saveAgent({ id: 'worker', harnessId: 'agent-codex', model: 'gpt-5.4', effort: 'high', enabled: true });
  s1.saveAgent({ id: 'reviewer', harnessId: 'agent-claude', model: 'claude-sonnet-4-6', enabled: true });
  s1.close();

  // Reopen fresh store from same daemon sqlite file
  const s2 = m.createWorkflowStore(dbFile);
  const pref = s2.getProjectPref('proj-1');
  assert.equal(pref.workflowId, custom.id);
  assert.equal(pref.orchestrationMode, 'swarm');
  const worker = s2.getAgent('worker');
  assert.equal(worker.harnessId, 'agent-codex');
  assert.equal(worker.enabled, true);

  const leadPrompt = m.composeLeadWorkflowPrompt({
    workflow: s2.getWorkflow(pref.workflowId),
    leadAgent: s2.getAgent('lead'),
    orchestrationMode: pref.orchestrationMode,
    availableSubagents: s2.listAgents().filter((a) => a.kind === 'subagent' && a.enabled && a.harnessId && a.model),
    exploreAvailable: false,
  });
  assert.ok(leadPrompt.includes('엄격 검수'));
  assert.ok(leadPrompt.includes('Swarm (병렬)'));
  assert.ok(leadPrompt.includes('`worker`'));
  assert.ok(leadPrompt.includes('`reviewer`'));
  assert.ok(!leadPrompt.includes('`heavy-worker`'));
  s2.close();
  fs.rmSync(temp, { recursive: true, force: true });
});
