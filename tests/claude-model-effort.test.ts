import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import { ClaudePluginBridge } from '../electron/plugins/agent-claude/bridge';
import { claudePickerFromSettings, normalizeClaudeSdkModels } from '../electron/plugins/agent-claude/models';
import { FALLBACK_CLAUDE_MODELS } from '../src/plugins/agent-claude/types';
import { groupModelsIntoFamilies } from '../src/plugins/pane-chat/modelCatalog';

const published = normalizeClaudeSdkModels([
  { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-actual', supportsEffort: true,
    supportedEffortLevels: ['low', 'high', 'high', 'invalid', 'max'] },
  { value: 'haiku', displayName: 'Haiku', supportsEffort: false, supportedEffortLevels: ['high'] },
  { value: 'cx/router-with-sdk', displayName: 'Declared by harness', supportedEffortLevels: ['medium', 'high'] },
]);

function temporarySettings(t: TestContext, settings: object) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'crew-effort-'));
  const prior = process.env.CLAUDE_CODE_EFFORT_LEVEL;
  delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (prior === undefined) delete process.env.CLAUDE_CODE_EFFORT_LEVEL;
    else process.env.CLAUDE_CODE_EFFORT_LEVEL = prior;
  });
  writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings));
  return dir;
}

test('uses only native SDK advertised levels, with current per-model settings, cap and environment lock', (t) => {
  const dir = temporarySettings(t, { effortLevel: 'low', maxEffortLevel: 'high',
    modelSettings: { 'claude-opus-actual': { effortLevel: 'high' } } });
  let opts = claudePickerFromSettings(dir, published.filter((model) => !model.value.startsWith('cx/')));
  assert.deepEqual(opts[0].supportedEfforts, ['low', 'high']);
  assert.equal(opts[0].defaultEffort, 'high');
  assert.equal(opts[0].defaultEffortSource, 'claude-settings');
  assert.equal(opts[1].effortAvailability, 'unsupported');
  assert.equal(opts[1].defaultEffort, undefined);
  let picker = groupModelsIntoFamilies(opts, 'agent-claude');
  assert.deepEqual(picker[0].variants.map((v) => v.effort), ['default', 'low', 'high']);
  assert.match(picker[0].variants[0].tierLabel, /Claude 사용자 설정/);
  assert.equal(picker[1].isEffortSubmenu, false);
  process.env.CLAUDE_CODE_EFFORT_LEVEL = 'auto';
  opts = claudePickerFromSettings(dir, published);
  picker = groupModelsIntoFamilies(opts, 'agent-claude');
  assert.equal(opts[0].defaultEffort, 'auto');
  assert.equal(opts[0].effortAvailability, 'locked');
  assert.match(picker[0].effortHint!, /자동/);
  assert.deepEqual(picker[0].variants.map((v) => v.effort), ['default']);
});

test('9Router replacement models keep source order and saved settings without inventing support', async (t) => {
  const dir = temporarySettings(t, {
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:20128' },
    modelPicker: { replaceBuiltInOptions: true, options: [
      { model: 'cx/gpt-6-luna', label: 'Luna' },
      { model: 'cx/gpt-6.1-terra', label: 'Terra' },
      { model: 'cx/gpt-6.2-sol', label: 'Sol' },
      { model: 'cx/router-with-sdk', label: 'SDK exact' },
      { model: 'cx/router-with-mapping', label: 'Mapped', behavesAs: 'claude-opus-actual' },
    ] },
    modelSettings: { 'cx/gpt-6-luna': { effortLevel: 'low' }, 'cx/gpt-6.1-terra': { autoCompactWindow: 1100 } },
  });
  const bridge = new ClaudePluginBridge({
    getConfig: () => ({ defaultEffort: 'default', defaultModel: 'default', configDir: dir, cliPath: '', localPermission: 'auto' }),
    emit: () => {},
    quota: { getInflightModelsPromise: () => null } as never,
  });
  // Stub only the external CLI/SDK boundary. Real catalog, profile, and picker paths run unchanged.
  let probes = 0;
  bridge['runSdkModelsProbe'] = async () => { probes++; return published; };
  const result = await bridge.listModelCatalog(true);
  assert.equal(probes, 1, 'replaceBuiltInOptions must not bypass SDK probing');
  assert.equal(result.source, 'settings');
  assert.deepEqual(result.models.map((m) => m.value), [
    'default', 'cx/gpt-6-luna', 'cx/gpt-6.1-terra', 'cx/gpt-6.2-sol', 'cx/router-with-sdk', 'cx/router-with-mapping',
  ]);
  const [, luna, terra, sol, sdk, mapping] = result.models;
  assert.equal(luna.defaultEffort, 'low');
  assert.equal(luna.effortAvailability, 'unknown');
  assert.equal(luna.supportedEfforts, undefined);
  assert.equal(terra.defaultEffort, undefined);
  assert.equal(sol.defaultEffort, undefined);
  assert.deepEqual(sdk.supportedEfforts, ['medium', 'high']);
  assert.equal(mapping.effortAvailability, 'mapped');
  const groups = groupModelsIntoFamilies(result.models, 'agent-claude');
  assert.match(groups[1].effortHint!, /설정: 낮음 · 적용 미확인/);
  assert.equal(groups[1].isEffortSubmenu, false);
  assert.deepEqual(groups[4].variants.map((item) => item.effort), ['default', 'medium', 'high']);
  const noSdk = claudePickerFromSettings(dir, FALLBACK_CLAUDE_MODELS, undefined, undefined, false);
  assert.ok(noSdk.every((m) => !m.supportedEfforts?.length));
  const reject = await bridge.sendPrompt({ tabSessionId: 'fake', agyConversationId: null, prompt: 'fixture',
    cwd: dir, model: 'cx/router-with-sdk', effort: 'max', mode: 'auto' });
  assert.equal(reject.ok, false, 'unsupported known level must not reach worker');
});
