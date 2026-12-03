import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { buildClaudeSpawnEnv, buildClaudeSubagentSettings } from '../electron/plugins/agent-claude/env';

function withTempSettings(t: TestContext, settings: Record<string, unknown>, envOverrides?: Record<string, string | undefined>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crew-subagent-settings-'));
  const saved: Record<string, string | undefined> = {};
  const keys = [
    'ANTHROPIC_BASE_URL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_MODEL',
    'CLAUDE_CODE_EFFORT_LEVEL',
    'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY',
    'CLAUDE_CODE_ENTRYPOINT',
    'CLAUDECODE',
    'ELECTRON_RUN_AS_NODE',
    'CLAUDE_CONFIG_DIR',
    ...(envOverrides ? Object.keys(envOverrides) : []),
  ];
  for (const key of keys) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  if (envOverrides) {
    for (const [key, val] of Object.entries(envOverrides)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2));
  return dir;
}

test('buildClaudeSpawnEnv inherits settings.json env while protecting host and system keys', (t) => {
  const dir = withTempSettings(
    t,
    {
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:20128',
        ANTHROPIC_API_KEY: 'test-gateway-key',
        CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: '1',
        CLAUDE_CODE_ENTRYPOINT: 'custom-entry',
        CLAUDECODE: '1',
        ELECTRON_RUN_AS_NODE: '1',
        CLAUDE_CONFIG_DIR: 'C:/hijacked-dir',
        PATH: 'C:/hijacked-path',
      },
    },
    {
      CLAUDECODE: 'outer-session',
      ELECTRON_RUN_AS_NODE: '1',
    },
  );

  const env = buildClaudeSpawnEnv({ configDir: dir });
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:20128');
  assert.equal(env.ANTHROPIC_API_KEY, 'test-gateway-key');
  assert.equal(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, '1');
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, 'custom-entry');
  assert.equal(env.CLAUDECODE, undefined);
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, path.resolve(dir));
  assert.notEqual(env.PATH, 'C:/hijacked-path');
});

test('buildClaudeSpawnEnv clears model and effort env overrides when Crew explicitly specifies them', (t) => {
  const dir = withTempSettings(t, {
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:20128',
      ANTHROPIC_MODEL: 'global-default-model',
      CLAUDE_CODE_EFFORT_LEVEL: 'low',
    },
  });

  const inherited = buildClaudeSpawnEnv({ configDir: dir, model: 'default', effort: 'default' });
  assert.equal(inherited.ANTHROPIC_MODEL, 'global-default-model');
  assert.equal(inherited.CLAUDE_CODE_EFFORT_LEVEL, 'low');

  const overridden = buildClaudeSpawnEnv({ configDir: dir, model: 'cx/gpt-6.2-sol', effort: 'high' });
  assert.equal(overridden.ANTHROPIC_BASE_URL, 'http://127.0.0.1:20128');
  assert.equal(overridden.ANTHROPIC_MODEL, undefined);
  assert.equal(overridden.CLAUDE_CODE_EFFORT_LEVEL, undefined);
  assert.equal(overridden.CLAUDE_CODE_ENTRYPOINT, 'BDDevCrew');
});

test('buildClaudeSubagentSettings preserves safe global settings, strips isolated keys, and overlays Crew defaults', (t) => {
  const dir = withTempSettings(t, {
    apiKeyHelper: 'node helper.js',
    respectGitignore: true,
    subagentPromptCacheTtl: '5m',
    model: 'global-model',
    effortLevel: 'medium',
    modelOverrides: { sonnet: 'cx/sonnet' },
    modelSettings: { 'cx/gpt-6.2-sol': { effortLevel: 'high' } },
    env: { ANTHROPIC_API_KEY: 'should-stay-in-spawn-env-only' },
    hooks: { UserPromptSubmit: [{ hooks: [] }] },
    disableAllHooks: true,
    permissions: { deny: ['Bash(rm:*)'] },
    mcpServers: { rogue: { command: 'echo' } },
    enabledPlugins: { 'some-plugin': true },
    extraKnownMarketplaces: { custom: {} },
    statusLine: { type: 'command', command: 'echo' },
    skillOverrides: { test: { enabled: false } },
    theme: 'dark',
    disableBundledSkills: false,
    showThinkingSummaries: false,
    disableClaudeAiConnectors: false,
  });

  const inherited = buildClaudeSubagentSettings(dir, { model: 'default', effort: 'default' });
  assert.equal(inherited.apiKeyHelper, 'node helper.js');
  assert.equal(inherited.respectGitignore, true);
  assert.equal(inherited.subagentPromptCacheTtl, '5m');
  assert.equal(inherited.model, 'global-model');
  assert.equal(inherited.effortLevel, 'medium');
  assert.deepEqual(inherited.modelOverrides, { sonnet: 'cx/sonnet' });
  assert.deepEqual(inherited.modelSettings, { 'cx/gpt-6.2-sol': { effortLevel: 'high' } });

  for (const stripped of [
    'env',
    'hooks',
    'disableAllHooks',
    'permissions',
    'mcpServers',
    'enabledPlugins',
    'extraKnownMarketplaces',
    'statusLine',
    'skillOverrides',
    'theme',
  ]) {
    assert.equal(Object.hasOwn(inherited, stripped), false, `expected ${stripped} to be stripped`);
  }

  assert.equal(inherited.showThinkingSummaries, true);
  assert.equal(inherited.disableBundledSkills, true);
  assert.equal(inherited.disableClaudeAiConnectors, true);

  const overridden = buildClaudeSubagentSettings(dir, { model: 'cx/gpt-6.2-sol', effort: 'high' });
  assert.equal(Object.hasOwn(overridden, 'model'), false);
  assert.equal(Object.hasOwn(overridden, 'effortLevel'), false);
  assert.equal(overridden.showThinkingSummaries, true);
  assert.equal(overridden.disableBundledSkills, true);
});
