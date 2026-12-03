const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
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
    revokeLeadToken: () => {},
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
    fs.rmSync(temp, { recursive: true, force: true });
  }
});
