import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateContextEfficiency, formatTokenCountKo } from '../src/shared/contextEfficiency.ts';

test('fresh cache: compares both alternatives against cached steps', () => {
  const r = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 300_000,
    lastCallAt: 100_000,
    now: 200_000,
    promptText: '이 모듈의 버그를 찾아서 수정해줘',
    messageCount: 10,
  });
  assert.equal(r.cacheExpired, false);
  assert.equal(r.keepCost, 300_000);
  assert.equal(r.newSession.beneficial, true);
  assert.equal(r.compact.beneficial, true);
  assert.equal(r.shouldWarn, true);
  assert.equal(r.recommended, 'new_session');
});

test('harness baselines, rates, compact support and exact TTL boundaries', () => {
  const claudeFresh = evaluateContextEfficiency({
    adapterId: 'agent-claude',
    currentContext: 120_000,
    lastCallAt: 1_000_000,
    now: 1_299_999,
    promptText: '긴 작업을 진행해줘요',
    messageCount: 4,
  });
  assert.equal(claudeFresh.cacheExpired, false);
  assert.equal(claudeFresh.supportsCompact, true);

  const claudeExpired = evaluateContextEfficiency({
    adapterId: 'agent-claude',
    currentContext: 120_000,
    lastCallAt: 1_000_000,
    now: 1_300_000,
    promptText: '긴 작업을 진행해줘요',
    messageCount: 4,
  });
  assert.equal(claudeExpired.cacheExpired, true);
  assert.ok(claudeExpired.keepCost > claudeFresh.keepCost);

  const codex = evaluateContextEfficiency({
    adapterId: 'agent-codex',
    currentContext: 120_000,
    lastCallAt: 1_000_000,
    now: 1_100_000,
    promptText: '코드 분석해줘요',
    messageCount: 4,
  });
  assert.equal(codex.supportsCompact, false);
  assert.equal(codex.compact.beneficial, false);
  assert.equal(codex.compact.savedTokens, 0);
  assert.equal(codex.recommended, 'new_session');
});

test('pure math comparison warns whenever new session saves tokens (even at 65k)', () => {
  const r = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 65_000,
    lastCallAt: 100_000,
    now: 150_000,
    promptText: '짧은 요청',
    messageCount: 3,
  });
  assert.equal(r.expectedSteps, 6);
  assert.equal(r.newSession.beneficial, true);
  assert.equal(r.shouldWarn, true);
});

test('guards suppress warnings for empty history, slash commands, or small context', () => {
  const slash = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 300_000,
    promptText: '/compact',
    messageCount: 10,
  });
  assert.equal(slash.shouldWarn, false);
  assert.equal(slash.recommended, 'keep');

  const noHistory = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 300_000,
    promptText: '작업 시작해줘',
    messageCount: 0,
  });
  assert.equal(noHistory.shouldWarn, false);

  const smallCtx = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 20_000,
    promptText: '작업 시작해줘',
    messageCount: 2,
  });
  assert.equal(smallCtx.shouldWarn, false);
});

test('clamps invalid negative baselineContext and zero expectedSteps safely', () => {
  const r = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 100_000,
    baselineContext: -1000,
    expectedSteps: 0,
    promptText: '테스트 요청입니다',
    messageCount: 3,
  });
  assert.equal(r.baselineContext, 0);
  assert.equal(r.expectedSteps, 1);
  assert.ok(r.newSession.estimatedCost >= 0);
  assert.ok(r.newSession.savedPct <= 100);
});

test('Korean token count formatting rounds and groups whole tokens', () => {
  assert.equal(formatTokenCountKo(48234.6), '48,235');
  assert.equal(formatTokenCountKo(-10), '0');
});
