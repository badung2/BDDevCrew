'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');

async function run() {
  const repoRoot = path.resolve(__dirname, '..');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bddevcrew-subagent-smoke-'));
  const profileDir = path.join(tmpRoot, 'profile');
  const projectDir = path.join(tmpRoot, 'project');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  const bundlePath = path.join(tmpRoot, 'smoke-bundle.cjs');

  try {
    buildSync({
      stdin: {
        contents: [
          "export * from './Daemon/workflows';",
          "export * from './Daemon/crewPlugins';",
          "export * from './src/shared/crewPluginProtocol';",
          "export * from './Daemon/crewMcpServer';",
          "export * from './Daemon/subagentOrchestrator';",
          "export * from './Daemon/projectSessionCatalog';",
          "export * from './src/shared/workflowProtocol';",
        ].join('\n'),
        resolveDir: repoRoot,
      },
      platform: 'node',
      format: 'cjs',
      bundle: true,
      outfile: bundlePath,
    });
    const m = require(bundlePath);

    // Central plugin RPCs, restart persistence, and allowlist resolution.
    const pluginDbPath = path.join(profileDir, 'crew-plugins.sqlite');
    let plugins = m.createCrewPluginStore(pluginDbPath);
    const pluginRpc = new Map();
    const registerPlugins = () => m.registerCrewPluginRpc((key, fn) => pluginRpc.set(key, fn), plugins);
    registerPlugins();
    assert.deepEqual([...pluginRpc.keys()].sort(), Object.values(m.CREW_PLUGIN_RPC).sort());
    const rpc = (key, payload) => pluginRpc.get(m.CREW_PLUGIN_RPC[key])(payload);
    const connectorCatalog = rpc('STATE_GET').connectors;
    assert.deepEqual(connectorCatalog.map(({ mode }) => mode), [...Array(26).fill('remote'), ...Array(34).fill('local')]);
    assert.equal(new Set(connectorCatalog.map(({ id }) => id)).size, 60);
    assert.ok(connectorCatalog.every((item) => !item.enabled && item.status === 'not_installed'));
    const seededDb = new DatabaseSync(pluginDbPath, { readOnly: true });
    try {
      const rows = seededDb.prepare("SELECT id, description, config_json FROM crew_plugins WHERE kind = 'connector'").all();
      assert.equal(rows.length, 60);
      const byId = new Map(connectorCatalog.map((item) => [item.id, item]));
      for (const row of rows) {
        assert.match(row.description, /[\uac00-\ud7a3]/u);
        assert.equal(row.description, byId.get(row.id).description);
        assert.deepEqual(JSON.parse(row.config_json), byId.get(row.id));
      }
    } finally {
      seededDb.close();
    }
    const legacyDbPath = path.join(profileDir, 'legacy-crew-plugins.sqlite');
    const oldDb = new DatabaseSync(legacyDbPath);
    oldDb.exec('CREATE TABLE crew_plugins (kind TEXT NOT NULL, id TEXT NOT NULL, config_json TEXT NOT NULL, PRIMARY KEY (kind, id))');
    const insertLegacyConnector = oldDb.prepare("INSERT INTO crew_plugins VALUES ('connector', ?, ?)");
    const outdated = {
      id: 'github', name: 'Old GitHub', description: 'Stale', category: 'Stale', icon: 'old',
      mode: 'local', authType: 'none', endpointUrl: 'https://example.invalid', enabled: true, status: 'unavailable',
    };
    const connected = { id: 'memory', name: 'Legacy connected', status: 'connected', enabled: true };
    const userEnabled = { id: 'git-github', name: 'Legacy enabled', status: 'not_installed', enabled: true };
    insertLegacyConnector.run(outdated.id, JSON.stringify(outdated));
    insertLegacyConnector.run(connected.id, JSON.stringify(connected));
    insertLegacyConnector.run(userEnabled.id, JSON.stringify(userEnabled));
    for (const id of ['browser-use', 'computer-use', 'office', 'media-generation', 'code-cleanup', 'local-provider', 'auto-reasoning']) {
      insertLegacyConnector.run(id, JSON.stringify({ id, name: id, status: 'not_installed', enabled: false }));
    }
    oldDb.close();
    const migratedStore = m.createCrewPluginStore(legacyDbPath);
    const [github, ...remainingConnectors] = migratedStore.getStateSnapshot().connectors;
    assert.deepEqual(github, { ...connectorCatalog[0], enabled: true, status: 'unavailable' });
    assert.deepEqual(remainingConnectors, [...connectorCatalog.slice(1), userEnabled, connected]);
    migratedStore.close();
    const migratedDb = new DatabaseSync(legacyDbPath, { readOnly: true });
    try {
      const rows = migratedDb.prepare("SELECT id, description FROM crew_plugins WHERE kind = 'connector'").all();
      assert.equal(rows.length, 62);
      assert.equal(rows.find(({ id }) => id === github.id).description, github.description);
    } finally {
      migratedDb.close();
    }
    const allowedMcp = rpc('MCP_SAVE', {
      name: 'Smoke MCP', description: '스모크 테스트용 도구입니다.', transport: 'stdio', command: 'node', args: ['smoke.cjs'],
    });
    const otherMcp = rpc('MCP_SAVE', { name: 'Other MCP', transport: 'http', url: 'https://example.invalid/mcp' });
    assert.throws(() => rpc('MCP_SAVE', { ...allowedMcp, id: undefined, name: '  Crew_Orchestrator  ' }), /Reserved crew MCP name/);
    assert.throws(() => rpc('MCP_SAVE', { ...allowedMcp, name: 'crew_orchestrator' }), /Reserved crew MCP name/);
    const allowedSkill = rpc('SKILL_SAVE', { name: 'Smoke Skill', path: 'example/SKILL.md' });
    const disabledSkill = rpc('SKILL_SAVE', { name: 'Disabled Skill', path: 'disabled/SKILL.md' });
    rpc('SKILL_TOGGLE', { id: disabledSkill.id, enabled: false });
    rpc('CONNECTOR_TOGGLE', { id: 'github', enabled: true });
    assert.throws(() => rpc('MCP_SAVE', { name: 'Invalid', transport: 'http', url: 'file:///foo' }));
    plugins.close();
    const legacyPluginDb = new DatabaseSync(pluginDbPath);
    assert.equal(legacyPluginDb.prepare("SELECT description FROM crew_plugins WHERE kind = 'mcp' AND id = ?")
      .get(allowedMcp.id).description, allowedMcp.description);
    legacyPluginDb.prepare('INSERT INTO crew_plugins(kind, id, config_json) VALUES (?, ?, ?)')
      .run('mcp', 'reserved-legacy', JSON.stringify({ ...allowedMcp, id: 'reserved-legacy', name: '  CREW_ORCHESTRATOR  ' }));
    legacyPluginDb.close();
    plugins = m.createCrewPluginStore(pluginDbPath);
    registerPlugins();
    assert.equal(rpc('STATE_GET').connectors.find(({ id }) => id === 'github').enabled, true);
    assert.equal(m.resolveCrewPluginsForLead(plugins).crewMcps.length, 2);
    const resolved = m.resolveCrewPluginsForAgent({ allowedCrewMcps: [allowedMcp.id, 'reserved-legacy'], allowedCrewSkills: [disabledSkill.id] }, plugins);
    assert.deepEqual(resolved.crewMcps.map(({ id }) => id), [allowedMcp.id]);
    assert.deepEqual(resolved.crewSkills, []);
    assert.equal(rpc('MCP_TOGGLE', { id: otherMcp.id, enabled: false }).enabled, false);
    assert.equal(m.resolveCrewPluginsForLead(plugins).crewMcps.length, 1);
    assert.equal(rpc('MCP_DELETE', { id: otherMcp.id }), true);
    assert.equal(rpc('SKILL_DELETE', { id: disabledSkill.id }), true);

    // 1. Daemon SQLite persistence + restart recovery
    const dbPath = path.join(profileDir, 'workflows.sqlite');
    const migrationStore = m.createWorkflowStore(dbPath);
    migrationStore.openDb();
    migrationStore.close();
    const legacyDb = new DatabaseSync(dbPath);
    for (const column of ['allowed_crew_mcps_json', 'allowed_crew_skills_json', 'allowed_crew_connectors_json', 'disallowed_tools_json']) {
      legacyDb.exec(`ALTER TABLE workflow_agents DROP COLUMN ${column}`);
    }
    legacyDb.close();
    let store = m.createWorkflowStore(dbPath);
    const initial = store.getStateSnapshot();
    assert.ok(initial.workflows.some((w) => w.id === 'default' && !w.hidden));
    assert.ok(!initial.workflows.some((w) => w.id === 'headless'), 'headless should stay hidden from UI list');
    assert.ok(store.getWorkflow('headless')?.isHidden === true, 'headless pack must exist as hidden in SQLite');
    assert.ok(initial.agents.length >= 11, 'Expected >=11 seeded default agents');
    assert.deepEqual(store.getAgent('worker').allowedCrewMcps, []);

    const customPack = store.saveWorkflow({ name: 'Smoke Custom Pack', description: 'temp', body: 'Always write tests.' });
    const customAgent = store.saveAgent({ name: 'Smoke Specialist', description: 'temp specialist', instructions: 'Focus on smoke tests.', permission: 'read', harnessId: 'agent-codex', model: 'gpt-5.4', effort: 'medium', enabled: true });
    store.saveAgent({ id: customAgent.id, allowedCrewMcps: [allowedMcp.id], allowedCrewSkills: [allowedSkill.id],
      allowedCrewConnectors: ['git-github'], disallowedTools: ['Shell'] });
    store.setProjectPref({ projectId: 'proj-smoke', workflowId: customPack.id, orchestrationMode: 'swarm' });
    const interruptedId = 'run-interrupted-1';
    const doneId = 'run-done-1';
    store.upsertSubagentRun({
      id: interruptedId, parentSessionId: 'lead-boot', parentAdapterId: 'agent-claude',
      cwd: projectDir, agentId: 'worker', agentName: 'Worker', tag: 'boot-w', harnessId: 'agent-claude',
      model: 'claude-sonnet-4-6', permissionMode: 'accept-edits', status: 'running', stage: 'running',
      externalSessionId: 'ext-boot-1', startedAt: Date.now() - 5000, updatedAt: Date.now() - 1000,
    });
    store.upsertSubagentRun({
      id: doneId, parentSessionId: 'lead-boot', parentAdapterId: 'agent-claude',
      cwd: projectDir, agentId: 'reviewer', agentName: 'Reviewer', tag: 'boot-r', harnessId: 'agent-codex',
      model: 'gpt-5.4', permissionMode: 'plan', status: 'done', stage: 'done',
      externalSessionId: 'ext-boot-2', startedAt: Date.now() - 9000, endedAt: Date.now() - 6000, updatedAt: Date.now() - 6000,
    });
    store.close();

    // Simulate daemon reboot
    store = m.createWorkflowStore(dbPath);
    store.markInterruptedRunsOnBoot();
    assert.equal(store.getSubagentRun(interruptedId).status, 'failed');
    assert.equal(store.getSubagentRun(doneId).status, 'done');
    assert.equal(store.getProjectPref('proj-smoke').workflowId, customPack.id);
    assert.equal(store.getProjectPref('proj-smoke').orchestrationMode, 'swarm');
    assert.ok(store.getStateSnapshot().agents.some((a) => a.id === customAgent.id && a.permission === 'read'));
    const reloadedAgent = store.getAgent(customAgent.id);
    assert.deepEqual(reloadedAgent.allowedCrewMcps, [allowedMcp.id]);
    assert.deepEqual(reloadedAgent.allowedCrewSkills, [allowedSkill.id]);
    assert.deepEqual(reloadedAgent.allowedCrewConnectors, ['git-github']);
    assert.deepEqual(reloadedAgent.disallowedTools, ['Shell']);

    // 2. Orchestrator + MCP loopback + stdio bridge child process + explore + 8 actions
    const events = [];
    const wakeups = [];
    const dispatched = [];
    const permReplies = [];
    const cancelled = [];
    const makeAdapter = (id, steering) => ({
      id, displayName: id,
      capabilities: { quota: false, runtimeAssets: false, sessionHistory: true, interactiveApproval: true, userQuestions: true, steering },
      sendPrompt: async (req) => { dispatched.push({ id, req }); return { ok: true }; },
      cancelTurn: async (sid) => { cancelled.push({ id, sid }); },
      respondPermission: (sid, reqId, opt) => { permReplies.push({ id, sid, reqId, opt }); return true; },
      respondQuestion: () => true,
      listSessions: () => [
        { sessionId: 'ext-lead-main', cwd: projectDir, title: 'Main Lead Chat', updatedAt: Date.now() },
        { sessionId: 'ext-sub-worker', cwd: projectDir, title: 'Hidden Subagent Chat', updatedAt: Date.now() },
      ],
      loadSession: () => ({ messages: [{ id: 'm1', role: 'assistant', text: 'Original transcript ok', timestamp: Date.now() }], metrics: null }),
      resolveSessionPath: (convId) => path.join(profileDir, convId + '.jsonl'),
      getQuota: async () => ({ buckets: [], updatedAt: null }),
      listModels: async () => [],
      getRuntimeInfo: () => ({ appVersion: '0.1', cliVersion: '0.1', hostname: 'smoke', email: null, planTier: null }),
    });
    const adapters = {
      'agent-agy': makeAdapter('agent-agy', false),
      'agent-claude': makeAdapter('agent-claude', false),
      'agent-codex': makeAdapter('agent-codex', true),
    };
    const rpcMap = new Map();
    const orch = m.createSubagentOrchestrator({
      resolveCrewPlugins: (agent) => m.resolveCrewPluginsForAgent(agent, plugins),
      store,
      publish: (topic, payload) => events.push({ topic, payload }),
      getAdapter: (id) => adapters[id],
      sendToLead: async (lead) => { wakeups.push(lead); },
    });
    orch.registerRpc((name, fn) => rpcMap.set(name, fn));
    const mcp = m.createCrewMcpServer(orch.mcpHandler, profileDir);
    await mcp.start();
    assert.ok(fs.existsSync(mcp.getBridgePath()), 'crew-mcp-bridge.cjs should be generated');

    const cred = mcp.issueSessionToken({
      parentSessionId: 'lead-smoke',
      parentAdapterId: 'agent-agy',
      cwd: projectDir,
      permissionMode: 'full',
      exploreAvailable: true,
    });
    orch.registerLeadTurn({
      tabSessionId: 'lead-smoke',
      adapterId: 'agent-agy',
      conversationId: 'ext-lead-main',
      cwd: projectDir,
      model: 'gemini-3.1-pro',
      effort: 'high',
      mode: 'full',
    });

    // Verify real stdio bridge script over stdin/stdout JSON-RPC
    const stdioResult = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cred.bridgePath], {
        env: { ...process.env, CREW_MCP_URL: cred.url, CREW_MCP_TOKEN: cred.token },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let errOut = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('stdio bridge timeout: ' + errOut)); }, 8000);
      child.stdout.on('data', (chunk) => {
        out += chunk.toString();
        const lines = out.trim().split(/\r?\n/).filter(Boolean);
        if (lines.length >= 2) {
          clearTimeout(timer);
          const parsed = lines.map((l) => JSON.parse(l));
          child.once('close', () => resolve(parsed));
          child.kill();
        }
      });
      child.stderr.on('data', (d) => { errOut += d.toString(); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    });
    assert.equal(stdioResult[0].result.serverInfo.name, 'crew_orchestrator');
    const toolNames = stdioResult[1].result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, ['agent', 'explore']);

    const callMcp = async (toolName, args) => {
      const r = await fetch(cred.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cred.token },
        body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method: 'tools/call', params: { name: toolName, arguments: args } }),
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      return JSON.parse(j.result.content[0].text);
    };

    // Configure harness+model for worker & explore (default agents start unassigned until configured in Workflows)
    store.saveAgent({ id: 'worker', harnessId: 'agent-claude', model: 'claude-sonnet-4-6', effort: 'high', enabled: true,
      allowedCrewMcps: [allowedMcp.id], allowedCrewSkills: [allowedSkill.id], disallowedTools: ['Shell'] });
    store.saveAgent({ id: 'explore', harnessId: 'agent-codex', model: 'gpt-5.4-mini', effort: 'low', enabled: true });
    // Spawn worker + read-only explore
    const wSpawn = await callMcp('agent', { type: 'spawn', agent: 'worker', tag: 'w-main', prompt: 'Implement module X' });
    assert.equal(wSpawn.ok, true);
    const eSpawn = await callMcp('explore', { query: 'Locate config parser files' });
    assert.equal(eSpawn.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0].req.isSubagent, true);
    assert.equal(dispatched[0].req.readOnlyGuard, false);
    assert.equal(dispatched[1].req.isSubagent, true);
    assert.equal(dispatched[1].req.readOnlyGuard, true);
    assert.equal(dispatched[1].req.mode, 'plan');
    assert.deepEqual(dispatched[0].req.crewMcps.map(({ id }) => id), [allowedMcp.id]);
    assert.deepEqual(dispatched[0].req.crewSkills.map(({ id }) => id), [allowedSkill.id]);
    assert.deepEqual(dispatched[0].req.disallowedTools, ['Shell']);
    assert.deepEqual(dispatched[1].req.crewMcps, []);
    assert.deepEqual(dispatched[1].req.crewSkills, []);

    // Wire external session ID + verify left sidebar exclusion via real SQLite session catalog
    orch.handleAdapterEvent({ type: 'session_init', tabSessionId: wSpawn.task_id, adapterId: dispatched[0].id, agyConversationId: 'ext-sub-worker' });
    const excludedIds = store.listSubagentExternalIds();
    assert.ok(excludedIds.has(dispatched[0].id + ':ext-sub-worker'));
    const catalog = m.createProjectSessionCatalog(
      path.join(profileDir, 'session-catalog.sqlite'),
      () => [{
        adapterId: dispatched[0].id,
        scope: 'smoke',
        scan: () => [
          { adapterId: dispatched[0].id, conversationId: 'ext-lead-main', cwd: projectDir, title: 'Main Lead Chat', updatedAt: Date.now(), source: 'app', currentContext: 0, model: '' },
          { adapterId: dispatched[0].id, conversationId: 'ext-sub-worker', cwd: projectDir, title: 'Hidden Subagent Chat', updatedAt: Date.now(), source: 'app', currentContext: 0, model: '' },
        ],
      }],
      (aid, cid) => excludedIds.has(aid + ':' + cid) || excludedIds.has(cid)
    );
    const visibleSessions = await catalog.list([{ id: 'p1', name: 'SmokeProj', path: projectDir, createdAt: 1, updatedAt: 1 }], undefined, 20, () => ({}));
    const listedIds = visibleSessions.map((s) => s.conversationId);
    assert.ok(listedIds.includes('ext-lead-main'), 'Main Lead session should remain in sidebar catalog');
    assert.ok(!listedIds.includes('ext-sub-worker'), 'Subagent session must be excluded from left sidebar catalog');
    catalog.close();

    // Test list, status, read, approval bubbling & RPC resolve, cancel, close, cleanup
    const listed = await callMcp('agent', { type: 'list' });
    assert.equal(listed.workers.length, 2);
    const st = await callMcp('agent', { type: 'status', task_id: wSpawn.task_id });
    assert.equal(st.task_id, wSpawn.task_id);

    orch.handleAdapterEvent({
      type: 'permission_request',
      tabSessionId: wSpawn.task_id,
      adapterId: dispatched[0].id,
      request: { requestId: 'perm-smoke-1', toolName: 'write_file', title: 'Write X', argsSummary: 'x.ts', options: [{ optionId: 'allow_once', name: 'Allow' }] },
    });
    assert.equal(store.getSubagentRun(wSpawn.task_id).status, 'waiting_approval');
    assert.ok(events.some((e) => e.topic === m.SUBAGENT_BUS.APPROVAL && e.payload.runId === wSpawn.task_id));
    await rpcMap.get(m.SUBAGENT_RPC.RESOLVE_PERMISSION)({ runId: wSpawn.task_id, requestId: 'perm-smoke-1', optionId: 'allow_once' });
    assert.equal(permReplies.length, 1);
    assert.equal(store.getSubagentRun(wSpawn.task_id).status, 'running');

    // Finish worker & load transcript via RPC
    orch.handleAdapterEvent({ type: 'text_delta', tabSessionId: wSpawn.task_id, adapterId: dispatched[0].id, delta: 'Status: done\nResult: Module X ready' });
    orch.handleAdapterEvent({ type: 'done', tabSessionId: wSpawn.task_id, adapterId: dispatched[0].id, exitCode: 0 });
    const loaded = await rpcMap.get(m.SUBAGENT_RPC.LOAD_TRANSCRIPT)({ runId: wSpawn.task_id, limit: 20 });
    assert.equal(loaded.messages[0].text, 'Original transcript ok');

    // Cancel explore, close worker, cleanup
    const cOut = await callMcp('agent', { type: 'cancel', task_id: eSpawn.task_id });
    assert.equal(cOut.ok, true);
    assert.equal(cancelled.length, 1);
    const closeOut = await callMcp('agent', { type: 'close', task_id: wSpawn.task_id });
    assert.equal(closeOut.ok, true);
    const cleanOut = await callMcp('agent', { type: 'cleanup' });
    assert.equal(cleanOut.ok, true);

    // Cascade delete when main Lead session is removed
    orch.deleteRunsForParent('lead-smoke');
    assert.equal(store.listSubagentRuns('lead-smoke').length, 0);

    // 3. Static wiring invariants (bus topics, remote toggle ACL, mobile bar filtering, zero bridge.events)
    const daemonMain = fs.readFileSync(path.join(repoRoot, 'Daemon/main.ts'), 'utf8');
    assert.ok(daemonMain.includes("!method.startsWith('workflow:')") || daemonMain.includes("/^(workflow|bot|schedule):/.test(method)"), 'Remote workflow:agent.toggle must be allowed');
    assert.match(daemonMain, /remoteCrewPluginMethods = new Set<string>\(Object\.values\(CREW_PLUGIN_RPC\)\)/);
    assert.match(daemonMain, /method\.endsWith\('\.toggle'\)[^\n]*&& !remoteCrewPluginMethods\.has\(method\)/,
      'Remote toggle ACL must allow the exact crew plugin RPC methods');
    const electronMain = fs.readFileSync(path.join(repoRoot, 'electron/main.ts'), 'utf8');
    assert.ok(electronMain.includes('Object.values(CREW_PLUGIN_RPC)'), 'Desktop must route all crew plugin RPCs');
    assert.ok(electronMain.includes('workflow:|subagent:'), 'Desktop bus bridge must forward workflow & subagent events');
    const webKernel = fs.readFileSync(path.join(repoRoot, 'Daemon/mobile-web/webDeskKernel.ts'), 'utf8');
    assert.ok(webKernel.includes('workflow:|subagent:'), 'Mobile bus bridge must forward workflow & subagent events');
    const subStore = fs.readFileSync(path.join(repoRoot, 'src/plugins/pane-subagent-activity/subagentStore.ts'), 'utf8');
    const wfStore = fs.readFileSync(path.join(repoRoot, 'src/plugins/workflow/workflowStore.ts'), 'utf8');
    assert.ok(!subStore.includes('bridge.events'), 'subagentStore must use bridge.bus, not bridge.events');
    assert.ok(!wfStore.includes('bridge.events'), 'workflowStore must use bridge.bus, not bridge.events');
    const mobBar = fs.readFileSync(path.join(repoRoot, 'Daemon/mobile-web/MobileSubagentBar.tsx'), 'utf8');
    assert.ok(mobBar.includes('승인대기중') && mobBar.includes('활동중'), 'MobileSubagentBar must render compact Korean badges');

    mcp.close();
    orch.dispose();
    plugins.close();
    store.close();
    console.log('SUBAGENT_WORKFLOW_SMOKE_OK');
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch {}
  }
}

run().catch((err) => { console.error(err); process.exit(1); });
