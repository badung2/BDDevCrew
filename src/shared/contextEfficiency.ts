export interface ContextEfficiencyInput {
  adapterId: string;
  currentContext: number;
  baselineContext?: number;
  assetTokens?: number;
  lastCallAt?: number | null;
  now?: number;
  expectedSteps?: number;
  promptText?: string;
  messageCount?: number;
  supportsCompact?: boolean;
}

export interface ContextOptionEstimate {
  estimatedCost: number;
  savedTokens: number;
  savedPct: number;
  beneficial: boolean;
}

export interface ContextEfficiencyResult {
  shouldWarn: boolean;
  recommended: 'new_session' | 'compact' | 'keep';
  supportsCompact: boolean;
  cacheExpired: boolean;
  currentContext: number;
  baselineContext: number;
  historyTokens: number;
  expectedSteps: number;
  keepCost: number;
  newSession: ContextOptionEstimate;
  compact: ContextOptionEstimate;
  reason: string;
}

export const MIN_HISTORY_TOKENS = 15_000;
export const MIN_MESSAGE_COUNT = 4;
export const MIN_SAVED_TOKENS = 5_000;
export const MIN_SAVED_PCT = 15;

function harnessRates(adapterId: string) {
  switch (adapterId) {
    case 'agent-agy':
      return { alpha: 0.10, beta: 1.00, ttlMs: 600_000, defaultBaseline: 24_000, supportsCompact: true };
    case 'agent-claude':
      return { alpha: 0.10, beta: 1.25, ttlMs: 300_000, defaultBaseline: 18_000, supportsCompact: true };
    case 'agent-codex':
      return { alpha: 0.15, beta: 1.00, ttlMs: 600_000, defaultBaseline: 14_000, supportsCompact: false };
    default:
      return { alpha: 0.10, beta: 1.00, ttlMs: 600_000, defaultBaseline: 20_000, supportsCompact: true };
  }
}

function estimateOption(keepCost: number, estimatedCost: number): ContextOptionEstimate {
  const safeCost = Math.max(0, Math.round(estimatedCost));
  const savedTokens = Math.max(0, Math.round(keepCost - safeCost));
  const rawSavedPct = keepCost > 0 ? Math.max(0, Math.min(100, (savedTokens / keepCost) * 100)) : 0;
  const savedPct = Math.round(rawSavedPct);
  const beneficial = savedTokens >= MIN_SAVED_TOKENS && rawSavedPct >= MIN_SAVED_PCT;
  return { estimatedCost: safeCost, savedTokens, savedPct, beneficial };
}

export function evaluateContextEfficiency(input: ContextEfficiencyInput): ContextEfficiencyResult {
  const rates = harnessRates(input.adapterId);
  const { alpha, beta, ttlMs, defaultBaseline } = rates;
  const supportsCompact = input.supportsCompact ?? rates.supportsCompact;
  const currentContext = Number.isFinite(input.currentContext) ? Math.max(0, input.currentContext) : 0;
  const safeAssetTokens = Number.isFinite(input.assetTokens) ? Math.max(0, input.assetTokens as number) : 0;
  const rawBaseline = input.baselineContext ?? Math.max(defaultBaseline, safeAssetTokens);
  const baselineContext = Number.isFinite(rawBaseline) ? Math.max(0, rawBaseline) : defaultBaseline;
  const historyTokens = Math.max(0, currentContext - baselineContext);

  const prompt = input.promptText?.trim() ?? '';
  const shortPrompt = prompt.length > 0 && prompt.length <= 15 && !/[\r\n]/.test(prompt);
  const rawSteps = input.expectedSteps ?? (shortPrompt ? 4 : 6);
  const expectedSteps = Number.isFinite(rawSteps) ? Math.max(1, Math.round(rawSteps)) : 6;
  const now = input.now ?? Date.now();
  const cacheExpired = Boolean(input.lastCallAt && (now - input.lastCallAt) >= ttlMs);

  const coldCost = (context: number) => beta * context + (expectedSteps - 1) * alpha * context;
  const keepCost = Math.round(cacheExpired ? coldCost(currentContext) : expectedSteps * alpha * currentContext);
  const newSession = estimateOption(keepCost, coldCost(Math.min(currentContext, baselineContext)));
  const compactContext = Math.min(currentContext, baselineContext + Math.min(historyTokens * 0.35, 18_000));
  const compressionCost = (cacheExpired ? beta : alpha) * currentContext + 2_500;
  const compact = supportsCompact
    ? estimateOption(keepCost, compressionCost + coldCost(compactContext))
    : { estimatedCost: keepCost, savedTokens: 0, savedPct: 0, beneficial: false };

  const hasEnoughTurns = input.messageCount === undefined || input.messageCount >= MIN_MESSAGE_COUNT;
  const eligible = currentContext > 0 && historyTokens >= MIN_HISTORY_TOKENS && hasEnoughTurns && !prompt.startsWith('/');
  const shouldWarn = eligible && (newSession.beneficial || (supportsCompact && compact.beneficial));
  let recommended: 'new_session' | 'compact' | 'keep' = 'keep';
  if (shouldWarn) {
    if (newSession.beneficial && (!supportsCompact || !compact.beneficial || newSession.savedTokens >= compact.savedTokens)) {
      recommended = 'new_session';
    } else if (supportsCompact && compact.beneficial) {
      recommended = 'compact';
    }
  }
  const reason = `캐시 ${cacheExpired ? '만료' : '유효'} · 현재 컨텍스트 ${formatTokenCountKo(currentContext)}토큰 (대화 약 ${formatTokenCountKo(historyTokens)}토큰) 기준`;

  return {
    shouldWarn, recommended, supportsCompact, cacheExpired, currentContext, baselineContext,
    historyTokens, expectedSteps, keepCost, newSession, compact, reason,
  };
}

const tokenCountFormatter = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 });

export function formatTokenCountKo(tokens: number): string {
  return tokenCountFormatter.format(Math.max(0, Math.round(tokens)));
}
