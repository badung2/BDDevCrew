import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateContextEfficiency,
  formatTokenCountKo,
  MIN_HISTORY_TOKENS,
  MIN_MESSAGE_COUNT,
  MIN_SAVED_TOKENS,
  MIN_SAVED_PCT,
} from '../src/shared/contextEfficiency.ts';

test('fresh cache: compares both alternatives against cached steps on large context', () => {
  const r = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 300_000,
    lastCallAt: 100_000,
    now: 200_000,
    promptText: '이 모듈의 버그를 찾아서 수정해줘',
    messageCount: 10,
  });
  assert.equal(r.cacheExpired, false);
  assert.equal(r.expectedSteps, 6);
  assert.equal(r.keepCost, 180_000);
  assert.equal(r.newSession.beneficial, true);
  assert.equal(r.compact.beneficial, true);
  assert.equal(r.shouldWarn, true);
  assert.equal(r.recommended, 'new_session');
});

test('does not warn on turn 2 when context is mostly fixed baseline (regression)', () => {
  const r = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 24_249,
    assetTokens: 23_000,
    lastCallAt: 100_000,
    now: 520_000, // 7 minutes ago (< 10m TTL)
    promptText: '어떻게 구현해야할까? 검토해줘',
    messageCount: 2,
  });
  assert.equal(r.cacheExpired, false);
  assert.equal(r.baselineContext, 24_000);
  assert.equal(r.historyTokens, 249);
  assert.equal(r.compact.beneficial, false);
  assert.equal(r.compact.savedTokens, 0);
  assert.equal(r.newSession.beneficial, false);
  assert.equal(r.shouldWarn, false);
  assert.equal(r.recommended, 'keep');
});

test('respects higher assetTokens as fixed baseline and prevents false compact savings', () => {
  const r = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 55_000,
    assetTokens: 45_000,
    lastCallAt: 100_000,
    now: 200_000,
    promptText: '이 파일 구조를 분석하고 수정해줘',
    messageCount: 6,
  });
  assert.equal(r.baselineContext, 45_000);
  assert.equal(r.historyTokens, 10_000);
  assert.ok(r.historyTokens < MIN_HISTORY_TOKENS);
  assert.equal(r.shouldWarn, false);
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

test('minimum gates: suppresses warnings for short fresh-cache prompts, low turn count, or small savings', () => {
  // Fresh cache + short prompt at 65k: 4 steps keepCost (26k) < cold newSession (31.2k)
  const freshShort = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 65_000,
    lastCallAt: 100_000,
    now: 150_000,
    promptText: '짧은 요청',
    messageCount: 4,
  });
  assert.equal(freshShort.expectedSteps, 4);
  assert.equal(freshShort.shouldWarn, false);

  // Expired cache at 65k: cold keepCost (84.5k) >> cold newSession (31.2k) -> warns
  const expiredShort = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 65_000,
    lastCallAt: 100_000,
    now: 800_000,
    promptText: '짧은 요청',
    messageCount: 4,
  });
  assert.equal(expiredShort.cacheExpired, true);
  assert.equal(expiredShort.newSession.beneficial, true);
  assert.equal(expiredShort.shouldWarn, true);

  // Fewer than MIN_MESSAGE_COUNT messages suppresses warning even at high context
  const earlyTurn = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 200_000,
    lastCallAt: 100_000,
    now: 200_000,
    promptText: '긴 작업을 계속 진행하고 코드도 검증해줘',
    messageCount: MIN_MESSAGE_COUNT - 1,
  });
  assert.equal(earlyTurn.shouldWarn, false);

  // 14.53% raw savings (rounds to 15% for display) must not pass the 15% gate
  const subFifteenPct = evaluateContextEfficiency({
    adapterId: 'agent-agy',
    currentContext: 70_200,
    lastCallAt: 100_000,
    now: 200_000,
    promptText: '긴 작업을 계속 진행하고 코드도 검증해줘',
    messageCount: 4,
  });
  assert.equal(subFifteenPct.newSession.savedTokens, 6_120);
  assert.equal(subFifteenPct.newSession.savedPct, 15);
  assert.equal(subFifteenPct.newSession.beneficial, false);
  assert.equal(subFifteenPct.shouldWarn, false);

  assert.equal(MIN_SAVED_TOKENS, 5_000);
  assert.equal(MIN_SAVED_PCT, 15);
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
    messageCount: 6,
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
    messageCount: 6,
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
