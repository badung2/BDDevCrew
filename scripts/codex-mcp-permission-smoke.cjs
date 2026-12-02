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
  const bridge = new CodexPluginBridge({ getConfig: () => ({}), emit() {} });
  let turnNumber = 0;
  bridge.getClient = () => ({
    async ensureStarted() {},
    async request(method, params) {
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
  async function send(tabSessionId, mode, extra = {}) {
    const start = stream.length;
    const result = await bridge.sendPrompt({
      tabSessionId, mode, model: 'default', effort: 'default', agyConversationId: null,
      prompt: '검증', cwd: process.cwd(), crewMcps: [mcp], disallowedTools: ['Bash'], ...extra,
    });
    assert.equal(result.ok, true, result.error);
    const state = bridge.tabToThread.get(tabSessionId);
    bridge.handleNotification('turn/completed', { threadId: state.threadId, turn: { id: state.activeTurnId, status: 'completed' } });
    return stream.slice(start);
  }
  try {
    const [first] = (await send('lead', 'turbo')).filter(({ method }) => method === 'thread/start');
    assert.equal(first.params.config.mcp_servers.homeserver.default_tools_approval_mode, 'approve');
    assert.equal(first.params.config['features.shell_tool'], false);
    assert.equal(first.params.config['features.unified_exec'], false);
    assert.equal(first.params.approvalPolicy, 'on-request');
    const threadId = bridge.tabToThread.get('lead').threadId;
    const switched = await send('lead', 'auto', { externalSessionId: threadId });
    assert.ok(switched.some(({ method }) => method === 'thread/unsubscribe'));
    const resumed = switched.find(({ method }) => method === 'thread/resume');
    assert.equal(resumed.params.threadId, threadId);
    assert.equal(resumed.params.config.mcp_servers.homeserver.default_tools_approval_mode, undefined);
    for (const [id, mode, extra] of [
      ['strict', 'strict', {}], ['plan', 'plan', {}], ['edit-mode', 'accept-edits', {}],
      ['guard', 'turbo', { readOnlyGuard: true }],
      ['edit-blocked', 'turbo', { disallowedTools: ['Bash', 'Edit'] }],
      ['subagent', 'turbo', { isSubagent: true, allowedMcps: [] }],
    ]) {
      const thread = (await send(id, mode, extra)).find(({ method }) => method === 'thread/start');
      assert.equal(thread.params.config.mcp_servers.homeserver.default_tools_approval_mode, undefined);
      if (extra.isSubagent) assert.equal(thread.params.config.mcp_servers.outside.enabled, false);
    }
    console.log('통과: 리드 터보, 동일 스레드 권한 복귀, 보호 모드·서브에이전트·셸 제한');
  } finally {
    bridge.dispose();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
