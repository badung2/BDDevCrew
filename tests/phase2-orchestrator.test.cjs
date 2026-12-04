const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const root = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-p2-'));
const bundle = path.join(temp, 'bundle.cjs');
buildSync({ stdin: { contents: [
  "export * from './Daemon/workflows';",
  "export * from './Daemon/crewMcpServer';",
  "export * from './Daemon/subagentOrchestrator';",
  "export * from './src/shared/workflowProtocol';",
].join('\n'), resolveDir: root }, platform: 'node', format: 'cjs', bundle: true, outfile: bundle });
const m = require(bundle);

test('crew_orchestrator MCP auth + cross-harness spawn + read-only guard + approval bubbling + user-direct resume notification', async () => {
  const dbFile = path.join(temp, 'wf.sqlite');
  const store = m.createWorkflowStore(dbFile);
  store.saveAgent({ id: 'front-worker', harnessId: 'agent-agy', model: 'gemini-3.1-pro', effort: 'high', enabled: true });
  store.saveAgent({ id: 'reviewer', harnessId: 'agent-codex', model: 'gpt-5.4', effort: 'xhigh', enabled: true });

  const published = [];
  const leadWakeups = [];
  const sentToAdapters = [];
  const permReplies = [];
  const makeAdapter = (id, steering) => ({
    id, displayName: id,
    capabilities: { quota: false, runtimeAssets: false, sessionHistory: true, interactiveApproval: true, userQuestions: true, steering },
    sendPrompt: async (req) => { sentToAdapters.push({ id, req }); return { ok: true }; },
    cancelTurn: async () => {},
    respondPermission: (sid, reqId, opt) => { permReplies.push({ sid, reqId, opt }); return true; },
    listSessions: () => [],
    loadSession: () => ({ messages: [], metrics: null }),
    resolveSessionPath: (convId) => path.join(temp, convId + '.jsonl'),
    getQuota: async () => ({ buckets: [], updatedAt: null }),
    listModels: async () => [],
    getRuntimeInfo: () => ({ appVersion: '1', cliVersion: '1', hostname: 'h', email: null, planTier: null }),
  });
  const adapters = { 'agent-agy': makeAdapter('agent-agy', false), 'agent-codex': makeAdapter('agent-codex', true), 'agent-claude': makeAdapter('agent-claude', false) };

  const orch = m.createSubagentOrchestrator({
    store,
    publish: (topic, payload) => published.push({ topic, payload }),
    getAdapter: (id) => adapters[id],
    sendToLead: async (lead) => { leadWakeups.push(lead); },
  });
  const mcp = m.createCrewMcpServer(orch.mcpHandler, temp);
  await mcp.start();
  try {
  const leadParent = orch.bindLeadTab('lead-1', 'agent-claude', undefined, true);
  const { token, url } = mcp.issueSessionToken({ parentSessionId: leadParent, parentAdapterId: 'agent-claude', cwd: temp, permissionMode: 'turbo', exploreAvailable: false });
  orch.registerLeadTurn({ parentSessionId: leadParent, projectId: 'proj-1', workflowId: 'default', orchestrationMode: 'balanced', tabSessionId: 'lead-1', adapterId: 'agent-claude', conversationId: 'conv-lead-1', cwd: temp, model: 'claude-opus-4-6', effort: 'high', mode: 'turbo' });

  const unauth = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(unauth.status, 401);

  const listRes = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
  const listJson = await listRes.json();
  assert.deepEqual(listJson.result.tools.map((t) => t.name), ['agent_spawn', 'agent_send', 'agent_manage']);

  const spawnRes = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_spawn', arguments: { agent: 'reviewer', tag: 'rev-1', prompt: 'Inspect diff' } } }) });
  const spawnOut = JSON.parse((await spawnRes.json()).result.content[0].text);
  assert.equal(spawnOut.ok, true);
  assert.equal(spawnOut.harness, 'agent-codex');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentToAdapters.length, 1);
  assert.equal(sentToAdapters[0].req.isSubagent, true);
  assert.equal(sentToAdapters[0].req.readOnlyGuard, true);
  assert.equal(sentToAdapters[0].req.mode, 'plan');
  assert.equal(sentToAdapters[0].req.crewMcpToken, undefined);

  const runId = spawnOut.task_id;
  orch.handleAdapterEvent({ type: 'session_init', tabSessionId: runId, adapterId: 'agent-codex', agyConversationId: 'ext-rev-99' });
  assert.ok(store.listSubagentExternalIds().has('agent-codex:ext-rev-99'));
  orch.handleAdapterEvent({ type: 'permission_request', tabSessionId: runId, adapterId: 'agent-codex', request: { requestId: 'p1', toolName: 'read_file', title: 'Read', argsSummary: 'a.ts', options: [{ optionId: 'allow', name: 'Allow' }] } });
  assert.ok(published.some((e) => e.topic === m.SUBAGENT_BUS.APPROVAL && e.payload.pendingApproval?.requestId === 'p1'));
  orch.handleAdapterEvent({ type: 'text_delta', tabSessionId: runId, adapterId: 'agent-codex', delta: 'Status: done\nResult: 이상 없음' });
  orch.handleAdapterEvent({ type: 'done', tabSessionId: runId, adapterId: 'agent-codex', exitCode: 0 });
  assert.equal(leadWakeups.length, 0);
  orch.handleAdapterEvent({ type: 'done', tabSessionId: 'lead-1', adapterId: 'agent-claude', exitCode: 0 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(leadWakeups.length, 1);
  assert.ok(leadWakeups[0].prompt.includes('<task-notification>'));
  assert.ok(leadWakeups[0].prompt.includes('이상 없음'));

  orch.handleAdapterEvent({ type: 'done', tabSessionId: 'lead-1', adapterId: 'agent-claude', exitCode: 0 });
  const direct = await orch.sendUserDirect(runId, '에러 처리 경로도 추가로 점검해줘');
  assert.equal(direct.ok, true);
  assert.equal(direct.mode, 'resumed');
  assert.equal(sentToAdapters.at(-1).req.externalSessionId, 'ext-rev-99');
  orch.handleAdapterEvent({ type: 'text_delta', tabSessionId: runId, adapterId: 'agent-codex', delta: 'Status: done\nResult: 에러 처리 추가 검증 완료' });
  orch.handleAdapterEvent({ type: 'done', tabSessionId: runId, adapterId: 'agent-codex', exitCode: 0 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(leadWakeups.length, 2);
  assert.ok(leadWakeups[1].prompt.includes('origin="user-direct"'));
  assert.ok(leadWakeups[1].prompt.includes('Reviewer'));

  orch.deleteRunsForParent(leadParent);
  assert.equal(store.listSubagentRuns(leadParent).length, 0);
  } finally {
    mcp.close();
    orch.dispose();
    store.close();
  }
});

require('node:test').after(() => fs.rmSync(temp, { recursive: true, force: true }));

test('reopening an existing workflow DB seeds a missing integrator without overwriting user settings', () => {
  const dbFile = path.join(temp, 'before-integrator.sqlite');
  const store = m.createWorkflowStore(dbFile);
  try {
    store.saveWorkflow({ id: 'default', name: 'My default workflow', body: 'Keep the customized workflow body.' });
    store.openDb().prepare('DELETE FROM workflow_agents WHERE id = ?').run('integrator');
  } finally { store.close(); }
  const updated = m.createWorkflowStore(dbFile);
  try {
    const integrator = updated.getAgent('integrator');
    assert.equal(integrator?.isBuiltin, true);
    assert.equal(integrator.permission, 'read-write');
    assert.equal(integrator.enabled, false);
    assert.equal(integrator.harnessId, null);
    assert.equal(integrator.model, null);
    assert.equal(integrator.effort, null);
    updated.saveAgent({ id: 'reviewer', harnessId: 'agent-claude', model: 'claude-opus-4-6', effort: 'high', enabled: true, allowedMcps: ['review-mcp'], allowedCrewMcps: ['crew-review'] });
    assert.equal(updated.getWorkflow('default').body, 'Keep the customized workflow body.');
    updated.saveAgent({ id: 'integrator', harnessId: 'agent-codex', model: 'gpt-5.4', enabled: true });
  } finally { updated.close(); }
  const reopened = m.createWorkflowStore(dbFile);
  try {
    assert.equal(reopened.getAgent('integrator').enabled, true);
    assert.equal(reopened.getAgent('integrator').model, 'gpt-5.4');
    assert.deepEqual(reopened.getAgent('integrator').allowedMcps, []);
    assert.deepEqual(reopened.getAgent('integrator').allowedCrewMcps, []);
  }
  finally { reopened.close(); }
});

test('a missing integrator inherits an existing configured reviewer route and enabled state', async t => {
  for (const enabled of [true, false]) await t.test('reviewer enabled=' + enabled, () => {
    const dbFile = path.join(temp, 'reviewer-route-' + enabled + '.sqlite');
    const route = { harnessId: 'agent-codex', model: 'gpt-5.4', effort: enabled ? 'xhigh' : null, enabled };
    const mcps = { allowedMcps: ['review-mcp'], allowedCrewMcps: ['crew-review'] };
    const initial = m.createWorkflowStore(dbFile);
    try {
      initial.saveAgent({ id: 'reviewer', ...route, ...mcps, allowedCrewSkills: ['review-skill'] });
      initial.openDb().prepare('DELETE FROM workflow_agents WHERE id = ?').run('integrator');
    } finally { initial.close(); }
    const reopened = m.createWorkflowStore(dbFile);
    try {
      const integrator = reopened.getAgent('integrator');
      assert.equal(integrator.isBuiltin, true);
      assert.equal(integrator.permission, 'read-write');
      const { harnessId, model, effort, enabled: active } = integrator;
      assert.deepEqual({ harnessId, model, effort, enabled: active }, route);
      assert.deepEqual(integrator.allowedMcps, mcps.allowedMcps);
      assert.deepEqual(integrator.allowedCrewMcps, mcps.allowedCrewMcps);
      assert.deepEqual(integrator.allowedCrewSkills, []);
    } finally { reopened.close(); }
  });
});

const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function worktreeFixture(t, orchestrationMode, cancelTurn = async () => {}) {
  const sandbox = fs.mkdtempSync(path.join(temp, 'worktrees-'));
  const repo = path.join(sandbox, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '--quiet');
  git(repo, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', 'base.txt');
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base');
  const store = m.createWorkflowStore(path.join(sandbox, 'wf.sqlite'));
  t.after(() => store.close());
  for (const id of ['worker', 'reviewer', 'releaser', 'integrator']) {
    store.saveAgent({ id, name: id, kind: 'subagent', permission: id === 'reviewer' ? 'read' : 'read-write', harnessId: 'agent-codex', model: 'gpt-5.4', enabled: true });
  }
  const sent = [];
  const notifications = [];
  let delivered = 0;
  const adapter = { capabilities: { steering: false }, sendPrompt: async req => { sent.push(req); return { ok: true }; }, cancelTurn };
  const makeOrchestrator = () => m.createSubagentOrchestrator({
    store, publish: () => {}, getAdapter: () => adapter,
    sendToLead: async lead => { notifications.push(lead.prompt); },
  });
  let tickWatchdog;
  const setInterval = globalThis.setInterval;
  const timerMock = t.mock.method(globalThis, 'setInterval', (callback, delay, ...args) => {
    if (delay === 30_000) tickWatchdog = callback;
    return setInterval(callback, delay, ...args);
  });
  let orch;
  try { orch = makeOrchestrator(); }
  finally { timerMock.mock.restore(); }
  let mcp;
  t.after(() => { mcp?.close(); orch.dispose(); });
  const parentSessionId = orch.bindLeadTab('lead-worktrees', 'agent-claude', undefined, true);
  const ctx = { parentSessionId, parentAdapterId: 'agent-claude', cwd: repo, permissionMode: 'turbo', exploreAvailable: false };
  orch.registerLeadTurn({ parentSessionId, projectId: 'p', workflowId: 'default', orchestrationMode,
    tabSessionId: 'lead-worktrees', adapterId: 'agent-claude', cwd: repo, model: 'claude', effort: 'high', mode: 'turbo' });
  orch.handleAdapterEvent({ type: 'done', tabSessionId: 'lead-worktrees', adapterId: 'agent-claude', exitCode: 0 });
  mcp = m.createCrewMcpServer(orch.mcpHandler, sandbox);
  await mcp.start();
  const { url, token } = mcp.issueSessionToken(ctx);
  async function tool(name, args, raw = false) {
    const response = await fetch(url, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = await response.json();
    assert.ok(!result.isError, result.content[0].text);
    return raw ? result.content[0].text : JSON.parse(result.content[0].text);
  }
  return {
    repo, sandbox, store, sent, notifications,
    spawn: (agent, tag, options) => tool('agent_spawn', { agent, tag, prompt: 'Test worktree', ...options }),
    read: task_id => tool('agent_manage', { action: 'read', task_id }, true),
    manage: (action, task_id, options) => tool('agent_manage', { action, task_id, ...options }),
    done(run, error) { orch.handleAdapterEvent({ type: 'done', tabSessionId: run.task_id, adapterId: 'agent-codex', exitCode: error ? 1 : 0, error }); },
    text(run, delta) { orch.handleAdapterEvent({ type: 'text_delta', tabSessionId: run.task_id, adapterId: 'agent-codex', delta }); },
    stall() {
      const future = Date.now() + 60 * 60_000;
      const clock = t.mock.method(Date, 'now', () => future);
      try { tickWatchdog(); }
      finally { clock.mock.restore(); }
    },
    async complete(run, detail, { emitDone = true } = {}) {
      if (emitDone) orch.handleAdapterEvent({ type: 'done', tabSessionId: run.task_id, adapterId: 'agent-codex', exitCode: 0 });
      const until = Date.now() + 10000;
      while (Date.now() < until) {
        const message = notifications.find((item, index) => index >= delivered && item.includes('<task-id>' + run.task_id + '</task-id>') && (!detail || item.includes(detail)));
        if (message) {
          delivered = notifications.indexOf(message, delivered) + 1;
          orch.handleAdapterEvent({ type: 'done', tabSessionId: 'lead-worktrees', adapterId: 'agent-claude', exitCode: 0 });
          return message;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('No matching completion notification for ' + run.task_id + ': ' + notifications.join('\n'));
    },
    session(run) { orch.handleAdapterEvent({ type: 'session_init', tabSessionId: run.task_id, adapterId: 'agent-codex', agyConversationId: 'session-' + run.task_id }); },
    restart() {
      orch.dispose();
      orch = makeOrchestrator();
      return async (action, task_id, options) => JSON.parse(await orch.mcpHandler.handleAgentTool(ctx, { type: action, task_id, ...options }));
    },
  };
}

test('conductor and swarm isolate writers, not reviewers or auto releasers and integrators', async t => {
  for (const mode of ['conductor', 'swarm']) await t.test(mode, async t => {
    const f = await worktreeFixture(t, mode);
    const reviewer = await f.spawn('reviewer', 'review', { isolation: 'worktree' });
    assert.equal(reviewer.isolation, 'shared');
    assert.equal(f.sent.at(-1).cwd, f.repo);
    assert.equal(f.sent.at(-1).readOnlyGuard, true);
    await f.complete(reviewer);
    const releaser = await f.spawn('releaser', 'release');
    assert.equal(releaser.isolation, 'shared');
    assert.equal(f.sent.at(-1).cwd, f.repo);
    await f.complete(releaser);
    const writer = await f.spawn('worker', 'write');
    assert.equal(writer.isolation, 'worktree');
    assert.equal(f.sent.at(-1).cwd, writer.worktreePath);
    assert.equal(f.store.getSubagentRun(writer.task_id).worktreeBranch, writer.worktreeBranch);
    const integrator = await f.spawn('integrator', 'integrate');
    assert.equal(integrator.isolation, 'shared');
    assert.equal(f.sent.at(-1).cwd, f.repo);
    assert.equal(f.sent.at(-1).readOnlyGuard, false);
    assert.equal((await f.manage('status', integrator.task_id)).worktreePath, null);
    await f.complete(integrator);
    const note = await f.complete(writer, 'cleaned="true"');
    assert.ok(note.includes('<worktree branch="' + writer.worktreeBranch + '" changed_files="0" cleaned="true" />'));
    assert.equal(fs.existsSync(writer.worktreePath), false);
    assert.equal((await f.manage('status', writer.task_id)).worktreePath, null);
    const shared = await f.spawn('worker', 'shared', { isolation: 'shared' });
    assert.equal(shared.isolation, 'shared');
    await f.complete(shared);
  });
});

test('parallel writers isolate automatically and an explicit non-Git request warns and falls back', async t => {
  const f = await worktreeFixture(t, 'balanced');
  const a = await f.spawn('worker', 'first');
  const b = await f.spawn('worker', 'second');
  assert.equal(a.isolation, 'shared');
  assert.equal(b.isolation, 'worktree');
  assert.equal((await f.manage('merge', b.task_id)).ok, false);
  await f.complete(a);
  await f.complete(b, 'cleaned="true"');
  const fallback = await f.spawn('worker', 'no-git', { cwd: f.sandbox, isolation: 'worktree' });
  assert.equal(fallback.isolation, 'shared');
  assert.match(fallback.warning, /Git/);
  assert.equal(f.sent.at(-1).cwd, f.sandbox);
  await f.complete(fallback);
});

test('changed worktree notifies, protects unmerged changes, then diff and merge clean it', async t => {
  const f = await worktreeFixture(t, 'conductor');
  const run = await f.spawn('worker');
  assert.equal(run.isolation, 'worktree');
  f.session(run);
  fs.writeFileSync(path.join(run.worktreePath, 'result.txt'), 'worker output\n');
  const note = await f.complete(run, 'changed_files="1"');
  assert.match(note, /merged="false"/);
  assert.ok(note.includes("`integrator`에게 워크트리 검수를 위임한 뒤 승인되면 `agent_manage(action:'merge')`로 병합·정리하거나, 직접 `agent_manage(action:'diff'/'merge')`를 사용하세요."));
  const reused = await f.spawn('worker');
  assert.equal(reused.reused, true);
  assert.equal(reused.task_id, run.task_id);
  assert.equal(reused.worktreePath, run.worktreePath);
  assert.equal(f.sent.at(-1).cwd, run.worktreePath);
  fs.appendFileSync(path.join(run.worktreePath, 'result.txt'), 'follow-up\n');
  await f.complete(run, 'changed_files="1"');
  // Restart the orchestrator: SQLite metadata and merge-base recovery are the only inputs.
  const manage = f.restart();
  const status = await manage('status', run.task_id);
  assert.equal(status.worktreePath, run.worktreePath);
  assert.equal(status.worktreeBranch, run.worktreeBranch);
  assert.equal(status.worktreeMerged, false);
  const protection = await manage('cleanup', run.task_id);
  assert.equal(protection.cleaned, 0);
  assert.match(protection.warnings[0].warning, /미병합/);
  assert.ok(fs.existsSync(run.worktreePath));
  const diff = await manage('diff', run.task_id);
  assert.equal(diff.ok, true, diff.error);
  assert.deepEqual(diff.changedFiles, ['result.txt']);
  assert.match(diff.stat, /result\.txt/);
  assert.match(diff.diff, /\+follow-up/);
  assert.equal(diff.truncated, false);
  const result = await manage('merge', run.task_id);
  assert.equal(result.ok, true, result.error);
  assert.equal(result.cleaned, true, result.cleanupError);
  assert.equal(fs.readFileSync(path.join(f.repo, 'result.txt'), 'utf8'), 'worker output\nfollow-up\n');
  assert.equal(fs.existsSync(run.worktreePath), false);
  assert.equal(git(f.repo, 'branch', '--list', run.worktreeBranch), '');
  const row = (await manage('list')).workers.find(row => row.task_id === run.task_id);
  assert.equal(row.worktreePath, null);
  assert.equal(row.worktreeMerged, true);
  assert.equal(f.store.getSubagentRun(run.task_id).worktreeMerged, true);
});

test('merge and cleanup wait for the adapter to finish explicit or watchdog cancellation', async t => {
  for (const reason of ['cancel', 'watchdog']) await t.test(reason, { timeout: 10000 }, async t => {
    let startCancel;
    let finishCancel;
    const started = new Promise(resolve => { startCancel = resolve; });
    const cancellation = new Promise(resolve => { finishCancel = resolve; });
    const f = await worktreeFixture(t, 'swarm', id => {
      startCancel(id);
      return cancellation;
    });
    const run = await f.spawn('worker', reason);
    assert.equal(run.isolation, 'worktree');
    const workerFile = path.join(run.worktreePath, 'result.txt');
    const mainFile = path.join(f.repo, 'result.txt');
    fs.writeFileSync(workerFile, 'cancelled worker output');
    let cancelRequest;
    try {
      if (reason === 'cancel') cancelRequest = f.manage('cancel', run.task_id);
      else f.stall();
      assert.equal(await started, run.task_id);
      // The adapter may emit done before its asynchronous cancellation actually settles.
      f.done(run);
      const status = await f.manage('status', run.task_id);
      assert.equal(status.status, reason === 'cancel' ? 'cancelled' : 'failed');
      const merge = await f.manage('merge', run.task_id);
      assert.equal(merge.ok, false);
      assert.equal(merge.error, '실행 또는 취소가 아직 완료되지 않았습니다');
      const cleanup = await f.manage('cleanup', run.task_id, { force: true });
      assert.equal(cleanup.cleaned, 0);
      assert.equal(cleanup.warnings[0].warning, merge.error);
      assert.equal(fs.readFileSync(workerFile, 'utf8'), 'cancelled worker output');
      assert.equal(fs.existsSync(mainFile), false);
    } finally {
      finishCancel();
      if (cancelRequest) assert.equal((await cancelRequest).ok, true);
    }
    const merged = await f.manage('merge', run.task_id);
    assert.equal(merged.ok, true, merged.error);
    assert.equal(merged.cleaned, true);
    assert.equal(fs.readFileSync(mainFile, 'utf8'), 'cancelled worker output');
    assert.equal(fs.existsSync(run.worktreePath), false);
  });
});

test('failed explicit or watchdog cancellation keeps the worktree guarded until a terminal event', async t => {
  for (const reason of ['cancel', 'watchdog']) await t.test(reason, { timeout: 10000 }, async t => {
    let attempted;
    const called = new Promise(resolve => { attempted = resolve; });
    const f = await worktreeFixture(t, 'swarm', async id => {
      attempted(id);
      throw new Error('adapter cancellation rejected');
    });
    const run = await f.spawn('worker', 'rejected-' + reason);
    assert.equal(run.isolation, 'worktree');
    const workerFile = path.join(run.worktreePath, 'result.txt');
    const mainFile = path.join(f.repo, 'result.txt');
    fs.writeFileSync(workerFile, 'keep until actual stop');
    if (reason === 'cancel') {
      const result = await f.manage('cancel', run.task_id);
      assert.deepEqual(result, { ok: false, error: 'adapter cancellation rejected' });
    } else f.stall();
    assert.equal(await called, run.task_id);
    // Allow the rejected promise and its finally handler to settle before checking the guard.
    await new Promise(resolve => setImmediate(resolve));
    const merge = await f.manage('merge', run.task_id);
    assert.equal(merge.ok, false);
    assert.equal(merge.error, '실행 또는 취소가 아직 완료되지 않았습니다');
    const cleanup = await f.manage('cleanup', run.task_id, { force: true });
    assert.equal(cleanup.cleaned, 0);
    assert.equal(cleanup.warnings[0].warning, merge.error);
    assert.equal(fs.readFileSync(workerFile, 'utf8'), 'keep until actual stop');
    assert.equal(fs.existsSync(mainFile), false);
    f.done(run, reason === 'watchdog' ? 'worker stopped with an error' : undefined);
    if (reason === 'cancel') await f.complete(run, 'changed_files="1"', { emitDone: false });
    const merged = await f.manage('merge', run.task_id, { cleanup: false });
    assert.equal(merged.ok, true, merged.error);
    assert.equal(merged.cleaned, false);
    assert.equal((await f.manage('cleanup', run.task_id)).cleaned, 1);
    assert.equal(fs.readFileSync(mainFile, 'utf8'), 'keep until actual stop');
    assert.equal(fs.existsSync(run.worktreePath), false);
  });
});

test('merge conflicts preserve the worktree; cleanup can force discard or remove a retained merged tree', async t => {
  const f = await worktreeFixture(t, 'swarm');
  const run = await f.spawn('worker', 'conflict');
  fs.writeFileSync(path.join(run.worktreePath, 'base.txt'), 'worker\n');
  await f.complete(run, 'changed_files="1"');
  fs.writeFileSync(path.join(f.repo, 'base.txt'), 'lead\n');
  git(f.repo, 'add', 'base.txt');
  const failed = await f.manage('merge', run.task_id);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.conflicts, ['base.txt']);
  assert.ok(failed.error);
  assert.equal(failed.worktreePath, run.worktreePath);
  assert.equal(failed.worktreeBranch, run.worktreeBranch);
  assert.equal(fs.readFileSync(path.join(f.repo, 'base.txt'), 'utf8'), 'lead\n');
  assert.equal(fs.readFileSync(path.join(run.worktreePath, 'base.txt'), 'utf8'), 'worker\n');
  assert.equal((await f.manage('cleanup', run.task_id, { force: true })).cleaned, 1);
  assert.equal(fs.existsSync(run.worktreePath), false);
  const retained = await f.spawn('worker', 'retain');
  fs.writeFileSync(path.join(retained.worktreePath, 'other.txt'), 'other\n');
  await f.complete(retained, 'changed_files="1"');
  const result = await f.manage('merge', retained.task_id, { cleanup: false });
  assert.equal(result.ok, true, result.error);
  assert.equal(result.cleaned, false);
  assert.ok(fs.existsSync(retained.worktreePath));
  assert.equal((await f.manage('status', retained.task_id)).worktreeMerged, true);
  assert.equal((await f.manage('cleanup', retained.task_id)).cleaned, 1);
  assert.equal(fs.existsSync(retained.worktreePath), false);
});


test('lead notifications inline 1200 chars and preview only the first 500 of longer results', async t => {
  const f = await worktreeFixture(t, 'swarm');
  const short = await f.spawn('reviewer', 'short');
  const inline = 's'.repeat(1200);
  f.text(short, inline);
  assert.ok((await f.complete(short)).includes('<result>' + inline + '</result>'));

  const long = await f.spawn('reviewer', 'long');
  const preview = 'p'.repeat(500);
  const full = preview + 'x'.repeat(4000);
  f.text(long, full);
  const message = await f.complete(long);
  assert.ok(message.includes('<result truncated="true" total_chars="4500">' + preview + '\n... [truncated: 4500 chars total; 필요 시 agent_manage(action: "read", task_id: "' + long.task_id + '")로 전문 조회]</result>'));
  assert.equal(f.store.getSubagentRun(long.task_id).resultSummary, full.slice(0, 4000));
});

test('barrier holds its own completions while immediate tasks wake the lead separately', async t => {
  const f = await worktreeFixture(t, 'swarm');
  const a = await f.spawn('reviewer', 'a', { barrier_group: 'join' });
  const b = await f.spawn('reviewer', 'b', { barrier_group: 'join' });
  f.done(a);
  assert.equal(f.notifications.length, 0);
  const independent = await f.spawn('reviewer', 'independent');
  assert.ok(!(await f.complete(independent)).includes(a.task_id));
  const batch = await f.complete(b);
  assert.ok(batch.includes(a.task_id) && batch.includes(b.task_id));
  assert.equal(f.notifications.length, 2);
});

for (const terminal of ['cancel', 'close', 'error', 'blocked']) {
  test('barrier releases held completions on ' + terminal, async t => {
    const f = await worktreeFixture(t, 'swarm');
    const a = await f.spawn('reviewer', 'a', { barrier_group: 'join' });
    const b = await f.spawn('reviewer', 'b', { barrier_group: 'join' });
    const urgent = terminal === 'error' || terminal === 'blocked';
    if (urgent) await f.spawn('reviewer', 'still-running', { barrier_group: 'join' });
    f.done(a);
    assert.equal(f.notifications.length, 0);
    if (terminal === 'error') f.done(b, 'failed');
    else if (terminal === 'blocked') { f.text(b, 'Status: blocked'); f.done(b); }
    else assert.equal((await f.manage(terminal, b.task_id)).ok, true);
    assert.equal(f.notifications.length, 1);
    assert.ok(f.notifications[0].includes(a.task_id));
    if (urgent) assert.ok(f.notifications[0].includes(b.task_id));
  });
}


test('same-tag queued spawn without a group clears it only when the next turn starts', async t => {
  const f = await worktreeFixture(t, 'swarm');
  const a = await f.spawn('reviewer', 'a', { barrier_group: 'join' });
  const b = await f.spawn('reviewer', 'b', { barrier_group: 'join' });
  const queued = await f.spawn('reviewer', 'a');
  assert.equal(queued.task_id, a.task_id);
  assert.equal(queued.status, 'queued');
  f.text(a, 'first grouped turn');
  f.done(a);
  assert.equal(f.notifications.length, 0);
  f.text(a, 'second immediate turn');
  const notification = await f.complete(a, 'second immediate turn');
  assert.ok(!notification.includes('first grouped turn'));
  assert.ok((await f.complete(b)).includes('first grouped turn'));
});

test('read retains the full last completed result when the next turn has not streamed text', async t => {
  const f = await worktreeFixture(t, 'swarm');
  const run = await f.spawn('reviewer', 'read-full');
  const full = 'r'.repeat(4500);
  f.text(run, full);
  assert.match(await f.complete(run), /truncated="true"/);
  assert.equal(await f.read(run.task_id), full);
  const resumed = await f.spawn('reviewer', 'read-full');
  assert.equal(resumed.task_id, run.task_id);
  assert.equal(resumed.status, 'resumed');
  assert.equal(await f.read(run.task_id), full);
  f.text(run, 'new output');
  assert.equal(await f.read(run.task_id), 'new output');
});


test('a same-group queued turn keeps the barrier closed until both turns complete', async t => {
  const f = await worktreeFixture(t, 'swarm');
  const run = await f.spawn('reviewer', 'queued-join', { barrier_group: 'join' });
  const queued = await f.spawn('reviewer', 'queued-join', { barrier_group: 'join' });
  assert.equal(queued.task_id, run.task_id);
  assert.equal(queued.status, 'queued');
  f.text(run, 'first joined turn');
  f.done(run);
  assert.equal(f.notifications.length, 0);
  f.text(run, 'second joined turn');
  const batch = await f.complete(run, 'second joined turn');
  assert.ok(batch.includes('first joined turn'));
  assert.equal(f.notifications.length, 1);
});
