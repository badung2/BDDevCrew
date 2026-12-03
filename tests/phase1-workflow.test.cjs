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
  assert.ok(snap.commandGuard);
  assert.equal(snap.commandGuard.read.Bash, false);
  assert.equal(snap.commandGuard.readWrite.Bash, true);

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

  // Conductor (풀위임) persistence across reopen, guide ordering (right after swarm), and prompt override rules
  s2.setProjectPref({ projectId: 'proj-conductor', workflowId: 'default', orchestrationMode: 'conductor' });
  s2.close();

  const s3 = m.createWorkflowStore(dbFile);
  const condPref = s3.getProjectPref('proj-conductor');
  assert.equal(condPref.orchestrationMode, 'conductor');
  const guideIds = m.ORCHESTRATION_MODE_GUIDES.map((g) => g.id);
  assert.equal(guideIds.indexOf('conductor'), guideIds.indexOf('swarm') + 1);
  const conductorPrompt = m.composeLeadWorkflowPrompt({
    workflow: s3.getWorkflow('default'),
    leadAgent: s3.getAgent('lead'),
    orchestrationMode: condPref.orchestrationMode,
    availableSubagents: s3.listAgents().filter((a) => a.kind === 'subagent' && a.enabled && a.harnessId && a.model),
    exploreAvailable: true,
  });
  assert.ok(conductorPrompt.includes('# 위임 모드: Conductor (풀위임)'));
  assert.ok(conductorPrompt.includes('작업 규칙·리드 추가 지침에서 실행을 요구하더라도 이 모드에서는 서브에이전트에게 위임하여 수행한다'));
  assert.ok(conductorPrompt.includes('2회 검수 반려 시에도 리드가 직접 diff를 수정하지 않고'));
  const leadExtraIdx = conductorPrompt.indexOf('# 리드 추가 지침');
  assert.ok(leadExtraIdx >= 0);
  assert.ok(conductorPrompt.indexOf('# 위임 모드: Conductor (풀위임)') > leadExtraIdx);

  s3.close();
  fs.rmSync(temp, { recursive: true, force: true });
});
