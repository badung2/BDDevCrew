const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { transformSync } = require('esbuild');
const api = {};
new Function('module', 'exports', transformSync(readFileSync(join(__dirname, 'modelDefaults.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code)(api, {});
const { rememberModel, resolveNewChatModel } = api.exports;
const storage = new Map();
Object.defineProperty(globalThis, 'localStorage', { value: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) } });
beforeEach(() => storage.clear());
const models = [
  { value: 'default', label: 'Default' },
  { value: 'first', label: 'First', supportedEfforts: ['high', 'low'] },
  { value: 'second', label: 'Second', supportedEfforts: ['medium', 'high'] },
];
const fallback = { model: 'first', effort: 'low' };

test('restores the last model and effort only for that adapter', () => {
  const last = { model: 'second', effort: 'high' };
  rememberModel('agent-codex', last);
  assert.deepEqual(resolveNewChatModel('agent-codex', models, {}), last);
  assert.deepEqual(resolveNewChatModel('agent-claude', models, {}), fallback);
});
test('keeps a catalog-only saved model before the catalog arrives', () => {
  const last = { model: 'catalog-only', effort: 'high' };
  rememberModel('agent-codex', last);
  assert.deepEqual(resolveNewChatModel('agent-codex', models, {}, false), last);
  const loaded = [...models, { value: last.model, label: 'Live', supportedEfforts: ['high'] }];
  assert.deepEqual(resolveNewChatModel('agent-codex', loaded, {}, true), last);
  assert.deepEqual(resolveNewChatModel('agent-codex', models, {}, true), fallback);
});

test('unused adapter selects the first real model and low', () => {
  assert.deepEqual(resolveNewChatModel('agent-codex', models, {}), fallback);
});
test('discard invalid remembered models and efforts', () => {
  for (const last of [{ model: 'removed', effort: 'high' }, { model: 'second', effort: 'low' }]) {
    rememberModel('agent-codex', last);
    assert.deepEqual(resolveNewChatModel('agent-codex', models, {}), fallback);
  }
});
test('choose the lowest supported effort or use the model default', () => {
  assert.deepEqual(resolveNewChatModel('agent-codex', [{ ...models[2], supportedEfforts: ['high', 'medium'] }], {}), { model: 'second', effort: 'medium' });
  assert.deepEqual(resolveNewChatModel('agent-claude', [{ ...models[1], effortAvailability: 'locked' }], {}), { model: 'first', effort: 'default' });
});
test('existing sessions never receive a defaults patch', () => {
  rememberModel('agent-codex', fallback);
  for (const session of [{ externalSessionId: 'remote' }, { agyConversationId: 'legacy' }, { hasMessages: true }, { source: 'cli' }, { source: 'app' }]) {
    assert.equal(resolveNewChatModel('agent-codex', models, session), undefined);
  }
});
