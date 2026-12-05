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

test('worktree guidance covers lead integration and worker isolation', () => {
  const lead = m.LEAD_RULES_KO;
  assert.match(lead, /isolation: "worktree".*auto.*읽기 전용.*작업 트리를 공유/);
  assert.match(lead, /완료 알림에 미병합 워크트리.*cwd.*worktreePath.*브랜치.*integrator.*검수한다/);
  assert.match(lead, /승인\(병합 가능\).*리드가.*agent_manage\(action: "merge"\).*병합·정리/);
  for (const mode of ['swarm', 'conductor']) {
    assert.match(m.ORCHESTRATION_TEXTS_KO[mode], /병렬 쓰기 워커.*워크트리 격리가 자동 적용/, mode);
  }
  const worker = m.DEFAULT_AGENTS.find((agent) => agent.id === 'worker');
  assert.match(m.composeSubagentPrompt(worker), /워크트리 격리.*cwd.*밖의 메인 저장소를 수정하지 말고.*메인 브랜치로 직접 merge·push하지 않는다/);
});

test('integrator uses reviewer defaults and escalates unsafe merges', () => {
  const reviewer = m.DEFAULT_AGENTS.find((agent) => agent.id === 'reviewer');
  const integrator = m.DEFAULT_AGENTS.find((agent) => agent.id === 'integrator');
  assert.equal(integrator.name, 'Integrator');
  assert.equal(integrator.permission, 'read-write');
  for (const field of ['harnessId', 'model', 'effort']) {
    assert.equal(integrator[field], reviewer[field], field);
  }
  const prompt = m.composeSubagentPrompt(integrator);
  assert.match(prompt, /cwd.*worktreePath.*브랜치.*diff·충돌 위험·테스트/);
  assert.match(prompt, /승인\(병합 가능\).*검증 요약을 리드에게 보고/);
  assert.match(prompt, /병합 충돌 위험.*동시성·상태 불변식·아키텍처 경계.*치명적 결함·요구사항 누락.*리드에게 에스컬레이션하고 즉시 턴을 마친다/);
  assert.match(prompt, /메인 작업 트리를 변경하지 않는다.*agent_manage.*git merge.*커밋·푸시하지 않는다/);
});

test('workflows.sqlite seeds Mixdog Korean defaults, persists CRUD + project prefs across reopen', () => {
  const dbFile = path.join(temp, 'workflows.sqlite');
  const s1 = m.createWorkflowStore(dbFile);
  const snap = s1.getStateSnapshot();
  assert.equal(snap.workflows.length, 1);
  assert.equal(snap.workflows[0].id, 'default');
  assert.equal(snap.agents.length, 12);
  assert.equal(snap.agents.filter((a) => a.kind === 'builtin').length, 3);
  assert.equal(snap.agents.filter((a) => a.kind === 'subagent').length, 8);
  assert.ok(snap.commandGuard);
  assert.equal(snap.commandGuard.read.Bash, false);
  assert.equal(snap.commandGuard.readWrite.Bash, true);

  const custom = s1.saveWorkflow({ name: '엄격 검수', description: '리뷰 강화', body: '모든 변경을 엄격히 검증한다.' });
  s1.setProjectPref({ projectId: 'proj-1', workflowId: custom.id, orchestrationMode: 'swarm' });
  s1.saveAgent({ id: 'worker', harnessId: 'agent-codex', model: 'gpt-5.4', effort: 'high', enabled: true });
  s1.saveAgent({ id: 'reviewer', harnessId: 'agent-claude', model: 'claude-sonnet-4-6', enabled: true });
  const reviewer = s1.getAgent('reviewer');
  s1.saveAgent({ id: 'integrator', harnessId: reviewer.harnessId, model: reviewer.model, effort: reviewer.effort, enabled: true });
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
  assert.ok(leadPrompt.includes('`integrator` (Integrator): 워크트리 병합 전 검수 전담 에이전트'));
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

test('parallel modes alone report the effective limit', () => {
  const opts = { workflow: null, leadAgent: m.DEFAULT_AGENTS.find((agent) => agent.id === 'lead'), availableSubagents: [], exploreAvailable: true };
  for (const mode of ['swarm', 'conductor', 'balanced', 'focused', 'none']) {
    const prompt = m.composeLeadWorkflowPrompt({ ...opts, orchestrationMode: mode, concurrency: { ...m.DEFAULT_ORCHESTRATION_CONCURRENCY, [mode]: 1 } });
    assert.equal(prompt.includes('최대 동시 실행은 1개'), ['swarm', 'conductor'].includes(mode));
    if (mode === 'none') {
      assert.doesNotMatch(prompt, /Available Agents|새 독립|병렬 위임|`reviewer`/);
      assert.match(prompt, /스펙 준수와 코드 품질을 직접 검수/);
    } else {
      assert.match(prompt, /새 독립 `reviewer`/);
    }
    if (mode === 'swarm' || mode === 'conductor') {
      assert.match(prompt, /한 턴에 가용 슬롯 범위에서[^\n]*디스패치/);
      assert.match(prompt, /남은 작업은 슬롯이 비면 위임/);
    }
  }
  assert.equal(m.resolveOrchestrationLimit('swarm', undefined, 2), 2);
  assert.equal(m.resolveOrchestrationLimit('none', undefined, 2), 0);
});
