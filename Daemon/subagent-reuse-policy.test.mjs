import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultReuseModeForAgent,
  pickReusableSubagentRun,
  resolveModelCacheProfile,
} from './subagentReusePolicy.ts';

const NOW = 1_750_000_000_000;

function makeRun(overrides = {}) {
  return {
    id: 'sub-1',
    parentSessionId: 'lead-1',
    parentAdapterId: 'agent-agy',
    cwd: 'C:/repo',
    tag: 'worker-1',
    agentId: 'worker',
    agentName: 'Worker',
    harnessId: 'agent-claude',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'accept-edits',
    status: 'done',
    stage: 'done',
    externalSessionId: 'ext-1',
    briefSummary: 'prev task',
    tokenTotal: 15000,
    lastContextUsed: 25000,
    contextWindow: 200000,
    lastUsedPct: 12.5,
    lastCacheRead: 20000,
    lastCacheWrite: 1500,
    lastCacheHitPct: 80,
    lastCallAt: NOW - 60_000,
    reuseCount: 0,
    turnCount: 1,
    startedAt: NOW - 120_000,
    endedAt: NOW - 60_000,
    updatedAt: NOW - 60_000,
    ...overrides,
  };
}

const BASE_REQ = {
  parentSessionId: 'lead-1',
  agentId: 'worker',
  harnessId: 'agent-claude',
  cwd: 'C:/repo',
  model: 'claude-sonnet-4-6',
  effort: 'medium',
  permissionMode: 'accept-edits',
  reuseMode: 'auto',
};

test('model profile resolves by model id, not harness', () => {
  assert.equal(resolveModelCacheProfile('claude-sonnet-4-6').safeTtlMs, 4.5 * 60_000);
  assert.equal(resolveModelCacheProfile('gpt-5.3-codex').safeTtlMs, 8 * 60_000);
  assert.equal(resolveModelCacheProfile('gpt-4o').maxUsedPct, 35);
  assert.equal(resolveModelCacheProfile('gemini-2.5-pro').maxUsedPct, 45);
});

test('fresh-only roles default to fresh mode', () => {
  assert.equal(defaultReuseModeForAgent('reviewer'), 'fresh');
  assert.equal(defaultReuseModeForAgent('security'), 'fresh');
  assert.equal(defaultReuseModeForAgent('advisor'), 'fresh');
  assert.equal(defaultReuseModeForAgent('worker'), 'auto');
  assert.equal(defaultReuseModeForAgent('explore'), 'auto');
});

test('reuses most recent eligible idle session within TTL and context cutoff', () => {
  const older = makeRun({ id: 'sub-old', lastCallAt: NOW - 120_000 });
  const newer = makeRun({ id: 'sub-new', lastCallAt: NOW - 30_000 });
  const res = pickReusableSubagentRun([older, newer], BASE_REQ, NOW);
  assert.equal(res.selected?.id, 'sub-new');
});

test('rejects session when TTL expired for model family', () => {
  const expiredClaude = makeRun({ lastCallAt: NOW - 5 * 60_000 });
  assert.equal(pickReusableSubagentRun([expiredClaude], BASE_REQ, NOW).selected, null);

  // Same 5 min age is still valid for Codex (8 min TTL)
  const validCodex = makeRun({
    model: 'gpt-5.3-codex',
    lastCallAt: NOW - 5 * 60_000,
  });
  assert.equal(
    pickReusableSubagentRun([validCodex], { ...BASE_REQ, model: 'gpt-5.3-codex' }, NOW).selected?.id,
    'sub-1'
  );
});

test('rejects running/failed sessions and enforces context cutoff & reuse cap', () => {
  assert.equal(pickReusableSubagentRun([makeRun({ status: 'running' })], BASE_REQ, NOW).selected, null);
  assert.equal(pickReusableSubagentRun([makeRun({ status: 'failed' })], BASE_REQ, NOW).selected, null);
  assert.equal(pickReusableSubagentRun([makeRun({ lastUsedPct: 50 })], BASE_REQ, NOW).selected, null);
  assert.equal(pickReusableSubagentRun([makeRun({ reuseCount: 5 })], BASE_REQ, NOW).selected, null);
});

test('self-adaptive check rejects low cache hit or zero cache read after 2+ turns', () => {
  const lowHit = makeRun({ turnCount: 2, lastCacheRead: 500, lastCacheHitPct: 18 });
  assert.equal(pickReusableSubagentRun([lowHit], BASE_REQ, NOW).selected, null);

  const proxyNoCache = makeRun({ turnCount: 2, lastCacheRead: 0, lastCacheHitPct: 0 });
  assert.equal(pickReusableSubagentRun([proxyNoCache], BASE_REQ, NOW).selected, null);

  const healthyImplicit = makeRun({ turnCount: 2, lastCacheWrite: 0, lastCacheRead: 22000, lastCacheHitPct: 78 });
  assert.equal(pickReusableSubagentRun([healthyImplicit], BASE_REQ, NOW).selected?.id, 'sub-1');
});

test('rejects reuse when harnessId changed even with same model id', () => {
  const claudeHarnessRun = makeRun({ harnessId: 'agent-claude', model: 'gpt-5.3-codex' });
  const res = pickReusableSubagentRun(
    [claudeHarnessRun],
    { ...BASE_REQ, harnessId: 'agent-codex', model: 'gpt-5.3-codex' },
    NOW
  );
  assert.equal(res.selected, null);
});

test('never reuses reviewer/fresh roles', () => {
  const revRun = makeRun({ agentId: 'reviewer' });
  const res = pickReusableSubagentRun([revRun], { ...BASE_REQ, agentId: 'reviewer', reuseMode: undefined }, NOW);
  assert.equal(res.selected, null);
  assert.equal(res.reason, 'reuse_mode_fresh');
});
