// node --experimental-transform-types --test tests/command-guard.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-command-guard-profile-'));
process.env.BDDEVCREW_HOME = profile;
process.once('exit', () => fs.rmSync(profile, { recursive: true, force: true }));

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && !path.extname(specifier)) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});

const {
  COMMAND_GUARD_TOOLS,
  DEFAULT_COMMAND_GUARD_CONFIG,
  classifyAgyBuiltinCommandGuardTool,
  classifyClaudeBuiltinCommandGuardTool,
  formatCommandGuardDenyReason,
  mapCommandGuardBlockedToolsToAgyDisabled,
  normalizeCommandGuardConfig,
  resolveActiveCommandGuard,
} = await import('../src/shared/commandGuard.ts');
const { createWorkflowStore } = await import('../Daemon/workflows.ts');
const { createSubagentOrchestrator } = await import('../Daemon/subagentOrchestrator.ts');
hooks.deregister();

test('DEFAULT_COMMAND_GUARD_CONFIG and normalizeCommandGuardConfig handle partial and invalid inputs', () => {
  assert.deepEqual(COMMAND_GUARD_TOOLS, ['Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);
  assert.equal(DEFAULT_COMMAND_GUARD_CONFIG.read.Bash, false);
  assert.equal(DEFAULT_COMMAND_GUARD_CONFIG.read.Edit, false);
  assert.equal(DEFAULT_COMMAND_GUARD_CONFIG.read.Write, false);
  assert.equal(DEFAULT_COMMAND_GUARD_CONFIG.read.Read, true);
  assert.equal(DEFAULT_COMMAND_GUARD_CONFIG.readWrite.Bash, true);
  assert.equal(DEFAULT_COMMAND_GUARD_CONFIG.denyMessage, '');

  const normalized = normalizeCommandGuardConfig({
    read: { Bash: true, Read: 'nope', Unknown: false },
    readWrite: { Write: false },
    denyMessage: 'a'.repeat(1200),
  });
  assert.equal(normalized.read.Bash, true);
  assert.equal(normalized.read.Read, true);
  assert.equal(normalized.read.Edit, false);
  assert.equal(normalized.readWrite.Write, false);
  assert.equal(normalized.readWrite.Edit, true);
  assert.equal(normalized.denyMessage.length, 1000);
});

test('formatCommandGuardDenyReason appends custom deny message only when non-empty', () => {
  assert.equal(formatCommandGuardDenyReason('BDDevCrew command guard', ''), 'BDDevCrew command guard');
  assert.equal(formatCommandGuardDenyReason('BDDevCrew command guard', '   \n  '), 'BDDevCrew command guard');
  assert.equal(
    formatCommandGuardDenyReason('BDDevCrew command guard', '  Use custom MCP instead.  '),
    'BDDevCrew command guard\nUse custom MCP instead.'
  );
});

test('classifyClaudeBuiltinCommandGuardTool and classifyAgyBuiltinCommandGuardTool isolate built-ins from MCP and connectors', () => {
  assert.equal(classifyClaudeBuiltinCommandGuardTool('Bash'), 'Bash');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('powershell'), 'Bash');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('Edit'), 'Edit');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('MultiEdit'), 'Edit');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('NotebookEdit'), 'Edit');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('Write'), 'Write');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('Read'), 'Read');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('LS'), 'Read');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('Glob'), 'Glob');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('Grep'), 'Grep');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('WebFetch'), 'WebFetch');
  assert.equal(classifyClaudeBuiltinCommandGuardTool('WebSearch'), 'WebSearch');

  assert.equal(classifyAgyBuiltinCommandGuardTool('run_command'), 'Bash');
  assert.equal(classifyAgyBuiltinCommandGuardTool('edit_file'), 'Edit');
  assert.equal(classifyAgyBuiltinCommandGuardTool('write_file'), 'Write');
  assert.equal(classifyAgyBuiltinCommandGuardTool('create_file'), 'Write');
  assert.equal(classifyAgyBuiltinCommandGuardTool('read_file'), 'Read');
  assert.equal(classifyAgyBuiltinCommandGuardTool('list_files'), 'Read');
  assert.equal(classifyAgyBuiltinCommandGuardTool('find_by_name'), 'Glob');
  assert.equal(classifyAgyBuiltinCommandGuardTool('grep_search'), 'Grep');
  assert.equal(classifyAgyBuiltinCommandGuardTool('read_url_content'), 'WebFetch');
  assert.equal(classifyAgyBuiltinCommandGuardTool('search_web'), 'WebSearch');
  assert.equal(classifyAgyBuiltinCommandGuardTool('tool', 'execute', { command: 'dir' }), 'Bash');

  const nonBuiltins = [
    'mcp__homeserver_r__bd_repl_read',
    'mcp__custom_pc__run',
    'mcp_myserver_exec',
    'call_mcp_tool',
    'list_resources',
    'read_resource',
    'AskUserQuestion',
    'ExitPlanMode',
    'custom_connector',
  ];
  const allBlocked = resolveActiveCommandGuard(
    {
      read: { Bash: false, Edit: false, Write: false, Read: false, Glob: false, Grep: false, WebFetch: false, WebSearch: false },
      readWrite: { Bash: false, Edit: false, Write: false, Read: false, Glob: false, Grep: false, WebFetch: false, WebSearch: false },
      denyMessage: 'blocked',
    },
    'read'
  );
  for (const name of nonBuiltins) {
    assert.equal(classifyClaudeBuiltinCommandGuardTool(name), null);
    assert.equal(classifyAgyBuiltinCommandGuardTool(name, 'execute', { command: 'echo hi' }), null);
  }
  const agyDisabled = mapCommandGuardBlockedToolsToAgyDisabled(allBlocked);
  assert.ok(agyDisabled.includes('run_command') && agyDisabled.includes('edit_file') && agyDisabled.includes('search_web'));
  assert.ok(!agyDisabled.some((entry) => entry.startsWith('mcp')));
});

test('createWorkflowStore persists commandGuard settings across reopen', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cg-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'workflows.sqlite');

  let store = createWorkflowStore(dbPath);
  assert.deepEqual(store.getCommandGuard(), DEFAULT_COMMAND_GUARD_CONFIG);
  const saved = store.saveCommandGuard({
    read: { Bash: true, Read: false },
    readWrite: { WebFetch: false },
    denyMessage: 'Use configured MCP instead.',
  });
  assert.equal(saved.read.Bash, true);
  assert.equal(saved.read.Read, false);
  assert.equal(saved.read.Edit, false);
  assert.equal(saved.readWrite.WebFetch, false);
  assert.equal(saved.readWrite.Edit, true);
  assert.equal(saved.denyMessage, 'Use configured MCP instead.');
  store.close();

  store = createWorkflowStore(dbPath);
  assert.deepEqual(store.getCommandGuard(), saved);
  assert.deepEqual(store.getStateSnapshot().commandGuard, saved);
  store.close();
});

test('createSubagentOrchestrator dispatches scope-matched commandGuard and restarts active runs on guard change', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cg-orch-'));
  const store = createWorkflowStore(path.join(dir, 'workflows.sqlite'));
  store.saveAgent({ id: 'worker', enabled: true, harnessId: 'agent-claude', model: 'claude-sonnet-4-6' });
  store.saveAgent({ id: 'reviewer', enabled: true, harnessId: 'agent-claude', model: 'claude-sonnet-4-6' });
  store.saveCommandGuard({
    read: { Bash: false, Edit: false, Write: false, Read: true, Glob: true, Grep: true, WebFetch: false, WebSearch: true },
    readWrite: { Bash: true, Edit: true, Write: false, Read: true, Glob: true, Grep: true, WebFetch: true, WebSearch: true },
    denyMessage: 'Custom deny guidance',
  });

  const dispatched = [];
  const cancelled = [];
  const orch = createSubagentOrchestrator({
    store,
    publish: () => {},
    getAdapter: () => ({
      id: 'agent-claude',
      displayName: 'Claude',
      capabilities: { quota: false, runtimeAssets: false, sessionHistory: false, interactiveApproval: false, userQuestions: false, steering: true },
      sendPrompt: async (req) => { dispatched.push(req); return { ok: true }; },
      cancelTurn: async (sid) => { cancelled.push(sid); },
      respondPermission: () => true,
      respondQuestion: () => true,
      listModels: async () => [],
      getQuota: async () => ({ buckets: [], updatedAt: null }),
      getRuntimeInfo: () => ({ appVersion: '0.1', cliVersion: '0.1', hostname: 'test', email: null, planTier: null }),
    }),
    sendToLead: async () => {},
  });
  t.after(() => { orch.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  orch.bindLeadTab('tab-1', 'agent-claude', 'conv-1', true);
  const settle = orch.registerLeadTurn({
    tabSessionId: 'tab-1',
    adapterId: 'agent-claude',
    conversationId: 'conv-1',
    parentSessionId: 'conv-1',
    projectId: 'proj-1',
    workflowId: 'default',
    orchestrationMode: 'balanced',
    cwd: dir,
    model: 'claude-sonnet-4-6',
    effort: 'default',
    mode: 'accept-edits',
  });
  settle(true);

  const leadCtx = { parentSessionId: 'conv-1', parentAdapterId: 'agent-claude', cwd: dir, projectId: 'proj-1', permissionMode: 'accept-edits', exploreAvailable: false };
  const wRes = JSON.parse(await orch.mcpHandler.handleAgentTool(leadCtx, { type: 'spawn', agent: 'worker', tag: 'w-1', prompt: 'Do work' }));
  const rRes = JSON.parse(await orch.mcpHandler.handleAgentTool(leadCtx, { type: 'spawn', agent: 'reviewer', tag: 'r-1', prompt: 'Review work' }));
  assert.equal(wRes.ok, true);
  assert.equal(rRes.ok, true);
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[0].commandGuard.scope, 'readWrite');
  assert.equal(dispatched[0].commandGuard.allowedTools.Write, false);
  assert.equal(dispatched[0].commandGuard.denyMessage, 'Custom deny guidance');
  assert.equal(dispatched[1].commandGuard.scope, 'read');
  assert.equal(dispatched[1].commandGuard.allowedTools.WebFetch, false);
  assert.equal(dispatched[1].commandGuard.allowedTools.Bash, false);

  // Changing commandGuard invalidates policyFingerprint and restarts active steering-capable subagent
  store.saveCommandGuard({ readWrite: { Write: true }, denyMessage: 'Updated guidance' });
  const wSteer = JSON.parse(await orch.mcpHandler.handleAgentTool(leadCtx, { type: 'send', task_id: wRes.task_id, message: 'Continue' }));
  assert.equal(wSteer.status, 'restarted');
  assert.ok(cancelled.includes(wRes.task_id));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dispatched.at(-1).commandGuard.allowedTools.Write, true);
  assert.equal(dispatched.at(-1).commandGuard.denyMessage, 'Updated guidance');
});

test('BDDevCrew sources and bridges contain zero hardcoded homeserver references', () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const files = [
    'Daemon/workflowSeeds.ts',
    'src/plugins/sidebar-plugins/PluginsPane.tsx',
    'Daemon/install-codex-local-tool-hook.ps1',
    'electron/plugins/agent-claude/bridge.ts',
    'electron/plugins/agent-agy/bridge.ts',
    'electron/plugins/agent-codex/bridge.ts',
  ];
  for (const rel of files) {
    const body = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.equal(/homeserver/i.test(body), false, `Unexpected homeserver reference in ${rel}`);
  }
});
