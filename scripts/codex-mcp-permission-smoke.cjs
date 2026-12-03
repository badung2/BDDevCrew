const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');

const { outputFiles: [bundle] } = buildSync({
  entryPoints: ['electron/plugins/agent-codex/bridge.ts'],
  bundle: true, platform: 'node', format: 'cjs', write: false,
});
const compiled = { exports: {} };
new Function('module', 'exports', 'require', bundle.text)(compiled, compiled.exports, require);
const { CodexPluginBridge } = compiled.exports;

async function main() {
  const stream = [];
  const emitted = [];
  const bridge = new CodexPluginBridge({ getConfig: () => ({}), emit(ev) { emitted.push(ev); } });
  let turnNumber = 0;
  bridge.getClient = () => ({
    isAlive: true,
    async ensureStarted() {},
    async request(method, params) {
      if (method === 'turn/interrupt') {
        stream.push({ method, params });
        setTimeout(() => {
          bridge.handleNotification('turn/completed', { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' } });
        }, 25);
        return {};
      }
      stream.push({ method, params });
      if (method === 'skills/list') return { data: [] };
      if (method === 'config/read') return { config: { mcp_servers: { outside: {} } } };
      if (method === 'thread/start' || method === 'thread/resume') {
        return { thread: { id: params.threadId ?? 'thread-' + stream.length } };
      }
      if (method === 'turn/start') return { turn: { id: 'turn-' + ++turnNumber } };
      return {};
    },
  });
  const mcp = { name: 'homeserver', transport: 'http', url: 'https://example.invalid/mcp' };
  async function send(tabSessionId, mode, extra = {}, finishTurn = true) {
    const start = stream.length;
    const result = await bridge.sendPrompt({
      tabSessionId, mode, model: 'default', effort: 'default', agyConversationId: null,
      prompt: '검증', cwd: process.cwd(), crewMcps: [mcp], disallowedTools: ['Bash'], ...extra,
    });
    if (!finishTurn) return { result, calls: stream.slice(start) };
    assert.equal(result.ok, true, result.error);
    const state = bridge.tabToThread.get(tabSessionId);
    bridge.handleNotification('turn/completed', { threadId: state.threadId, turn: { id: state.activeTurnId, status: 'completed' } });
    return stream.slice(start);
  }
  try {
    // 1. Lead turbo -> approve registered crew MCP, keep shell disabled
    const [first] = (await send('lead', 'turbo')).filter(({ method }) => method === 'thread/start');
    assert.equal(first.params.config.mcp_servers.homeserver.default_tools_approval_mode, 'approve');
    assert.equal(first.params.config['features.shell_tool'], false);
    assert.equal(first.params.config['features.unified_exec'], false);
    assert.equal(first.params.approvalPolicy, 'on-request');

    // 2. Switching lead thread back to auto -> unsubscribe & remove auto-approve
    const threadId = bridge.tabToThread.get('lead').threadId;
    const switched = await send('lead', 'auto', { externalSessionId: threadId });
    assert.ok(switched.some(({ method }) => method === 'thread/unsubscribe'));
    const resumed = switched.find(({ method }) => method === 'thread/resume');
    assert.equal(resumed.params.threadId, threadId);
    assert.equal(resumed.params.config.mcp_servers.homeserver.default_tools_approval_mode, undefined);

    // 3. Writable subagent inheriting turbo -> approve assigned crew MCP, still block outside MCPs & shell
    const subWritable = (await send('subagent-writable', 'turbo', { isSubagent: true, allowedMcps: [] }))
      .find(({ method }) => method === 'thread/start');
    assert.equal(subWritable.params.config.mcp_servers.homeserver.default_tools_approval_mode, 'approve');
    assert.equal(subWritable.params.config.mcp_servers.outside.enabled, false);
    assert.equal(subWritable.params.config['features.shell_tool'], false);
    assert.equal(subWritable.params.config['features.multi_agent'], false);
    assert.equal(subWritable.params.config['features.collab'], false);

    // 4. Non-turbo, read-only guard, and edit-blocked modes must NOT auto-approve crew MCPs
    for (const [id, mode, extra] of [
      ['strict', 'strict', {}], ['plan', 'plan', {}], ['edit-mode', 'accept-edits', {}],
      ['guard', 'turbo', { readOnlyGuard: true }],
      ['sub-readonly', 'plan', { isSubagent: true, readOnlyGuard: true, allowedMcps: [] }],
      ['sub-readonly-turbo', 'turbo', { isSubagent: true, readOnlyGuard: true, allowedMcps: [] }],
      ['edit-blocked', 'turbo', { disallowedTools: ['Bash', 'Edit'] }],
      ['sub-edit-blocked', 'turbo', { isSubagent: true, disallowedTools: ['Bash', 'Edit'], allowedMcps: [] }],
    ]) {
      const thread = (await send(id, mode, extra)).find(({ method }) => method === 'thread/start');
      assert.equal(thread.params.config.mcp_servers.homeserver.default_tools_approval_mode, undefined, id);
      if (extra.isSubagent) assert.equal(thread.params.config.mcp_servers.outside.enabled, false, id);
    }

    // 5. MCP elicitation approval routing in non-turbo subagent: strictly scoped per (server, tool)
    await send('subagent-auto', 'auto', { isSubagent: true, allowedMcps: [] });
    const autoState = bridge.tabToThread.get('subagent-auto');
    const ac = new AbortController();
    emitted.length = 0;
    const reqPromise = bridge.handleServerRequest(
      'mcpServer/elicitation/request',
      {
        threadId: autoState.threadId, turnId: 'turn-x', serverName: 'homeserver', environmentId: null,
        mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'bd_repl' },
        message: 'Allow homeserver/bd_repl?', requestedSchema: { type: 'object', properties: {} },
      },
      'req-1', ac.signal
    );
    const permEv = emitted.find((e) => e.type === 'permission_request' && e.tabSessionId === 'subagent-auto');
    assert.ok(permEv, 'Non-turbo MCP tool approval must emit permission_request');
    assert.equal(permEv.request.toolName, 'MCP: homeserver/bd_repl');
    assert.ok(permEv.request.options.some((o) => o.optionId === 'acceptForSession'));
    bridge.respondPermission('subagent-auto', permEv.request.requestId, 'acceptForSession');
    assert.deepEqual(await reqPromise, { action: 'accept', content: {}, _meta: null });

    // Same server + same tool is cached in sessionAllowance
    emitted.length = 0;
    const resSameTool = await bridge.handleServerRequest(
      'mcpServer/elicitation/request',
      {
        threadId: autoState.threadId, turnId: 'turn-x', serverName: 'homeserver', environmentId: null,
        mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'bd_repl' },
        message: 'Allow homeserver/bd_repl again?', requestedSchema: { type: 'object', properties: {} },
      },
      'req-2', ac.signal
    );
    assert.deepEqual(resSameTool, { action: 'accept', content: {}, _meta: null });
    assert.equal(emitted.filter((e) => e.type === 'permission_request').length, 0);

    // Same server + DIFFERENT tool must still prompt (no server-wide blanket approval!)
    emitted.length = 0;
    const diffToolPromise = bridge.handleServerRequest(
      'mcpServer/elicitation/request',
      {
        threadId: autoState.threadId, turnId: 'turn-x', serverName: 'homeserver', environmentId: null,
        mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'bd_delete' },
        message: 'Allow homeserver/bd_delete?', requestedSchema: { type: 'object', properties: {} },
      },
      'req-diff', ac.signal
    );
    const diffPerm = emitted.find((e) => e.type === 'permission_request' && e.tabSessionId === 'subagent-auto');
    assert.ok(diffPerm, 'Different tool on same MCP server must require separate approval');
    assert.equal(diffPerm.request.toolName, 'MCP: homeserver/bd_delete');
    bridge.respondPermission('subagent-auto', diffPerm.request.requestId, 'decline');
    assert.deepEqual(await diffToolPromise, { action: 'decline', content: null, _meta: null });

    // 6. Unidentified empty form (no tool_name) must NOT auto-approve even in turbo and must NOT offer acceptForSession
    const turboState = bridge.tabToThread.get('subagent-writable');
    emitted.length = 0;
    const unidPromise = bridge.handleServerRequest(
      'mcpServer/elicitation/request',
      {
        threadId: turboState.threadId, turnId: 'turn-u', serverName: 'homeserver', environmentId: null,
        mode: 'form', _meta: null, message: 'Unidentified empty form', requestedSchema: { type: 'object', properties: {} },
      },
      'req-unid', ac.signal
    );
    const unidPerm = emitted.find((e) => e.type === 'permission_request' && e.tabSessionId === 'subagent-writable');
    assert.ok(unidPerm, 'Unidentified empty form must prompt even in turbo');
    assert.equal(unidPerm.request.options.some((o) => o.optionId === 'acceptForSession'), false);
    bridge.respondPermission('subagent-writable', unidPerm.request.requestId, 'cancel');
    assert.deepEqual(await unidPromise, { action: 'cancel', content: null, _meta: null });

    // 7. Plan mode, read-only guard, URL elicitation, and input-field forms must cancel safely without prompt
    for (const [label, st, payload] of [
      ['plan', bridge.tabToThread.get('plan'), {
        serverName: 'homeserver', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'bd_repl' },
        message: 'Write in plan?', requestedSchema: { type: 'object', properties: {} },
      }],
      ['readonly', bridge.tabToThread.get('sub-readonly'), {
        serverName: 'homeserver', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'bd_repl' },
        message: 'Write in readonly?', requestedSchema: { type: 'object', properties: {} },
      }],
      ['url', autoState, {
        serverName: 'homeserver', mode: 'url', _meta: null, message: 'OAuth', url: 'https://example.invalid', elicitationId: 'e1',
      }],
      ['form-fields', autoState, {
        serverName: 'homeserver', mode: 'form', _meta: null, message: 'Enter token',
        requestedSchema: { type: 'object', properties: { token: { type: 'string' } } },
      }],
    ]) {
      emitted.length = 0;
      const r = await bridge.handleServerRequest(
        'mcpServer/elicitation/request',
        { threadId: st.threadId, turnId: 't', environmentId: null, ...payload },
        'req-' + label, ac.signal
      );
      assert.deepEqual(r, { action: 'cancel', content: null, _meta: null }, label);
      assert.equal(emitted.filter((e) => e.type === 'permission_request').length, 0, label);
    }

    // 8. Active turn must reject permission mode change via steer, and cancelTurn must wait for turn/completed before restart
    const activeStart = await send('active-mode-test', 'turbo', { isSubagent: true, allowedMcps: [] }, false);
    assert.equal(activeStart.result.ok, true);
    const steerDowngrade = await send('active-mode-test', 'plan', { isSubagent: true, allowedMcps: [] }, false);
    assert.equal(steerDowngrade.result.ok, false);
    const activeThreadId = bridge.tabToThread.get('active-mode-test').threadId;
    await bridge.cancelTurn('active-mode-test');
    const restartedPlan = await send('active-mode-test', 'plan', { externalSessionId: activeThreadId, isSubagent: true, readOnlyGuard: true, allowedMcps: [] });
    const resumedPlan = restartedPlan.find(({ method }) => method === 'thread/resume');
    assert.ok(resumedPlan, 'After cancelTurn waits for turn/completed, downgraded turn must resume cleanly');
    assert.equal(resumedPlan.params.config.mcp_servers.homeserver.default_tools_approval_mode, undefined);

    console.log('통과: 리드·쓰기 서브에이전트 터보 크루 MCP 자동 승인, 도구 단위 세션 승인, plan·읽기전용·편집차단·URL/폼·활성턴 모드변경 차단');
  } finally {
    bridge.dispose();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
