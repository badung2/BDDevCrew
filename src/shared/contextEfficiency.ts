export interface ContextEfficiencyInput {
  adapterId: string;
  currentContext: number;
  baselineContext?: number;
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
  expectedSteps: number;
  keepCost: number;
  newSession: ContextOptionEstimate;
  compact: ContextOptionEstimate;
  reason: string;
}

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
  const safeCost = Math.max(0, estimatedCost);
  const savedTokens = Math.max(0, Math.round(keepCost - safeCost));
  const savedPct = keepCost > 0 ? Math.max(0, Math.min(100, Math.round((savedTokens / keepCost) * 100))) : 0;
  return { estimatedCost: safeCost, savedTokens, savedPct, beneficial: savedTokens > 0 };
}

export function evaluateContextEfficiency(input: ContextEfficiencyInput): ContextEfficiencyResult {
  const rates = harnessRates(input.adapterId);
  const { alpha, beta, ttlMs, defaultBaseline } = rates;
  const supportsCompact = input.supportsCompact ?? rates.supportsCompact;
  const currentContext = Number.isFinite(input.currentContext) ? Math.max(0, input.currentContext) : 0;
  const rawBaseline = input.baselineContext ?? defaultBaseline;
  const baselineContext = Number.isFinite(rawBaseline) ? Math.max(0, rawBaseline) : defaultBaseline;
  const prompt = input.promptText?.trim() ?? '';
  const shortPrompt = prompt.length > 0 && prompt.length <= 15 && !/[\r\n]/.test(prompt);
  const rawSteps = input.expectedSteps ?? (shortPrompt ? 6 : 10);
  const expectedSteps = Number.isFinite(rawSteps) ? Math.max(1, Math.round(rawSteps)) : 10;
  const now = input.now ?? Date.now();
  const cacheExpired = Boolean(input.lastCallAt && (now - input.lastCallAt) >= ttlMs);

  const coldCost = (context: number) => beta * context + (expectedSteps - 1) * alpha * context;
  const keepCost = cacheExpired ? coldCost(currentContext) : expectedSteps * alpha * currentContext;
  const newSession = estimateOption(keepCost, coldCost(Math.min(currentContext, baselineContext)));
  const compactContext = Math.min(currentContext * 0.35, baselineContext + 18_000);
  const compressionCost = (cacheExpired ? beta : alpha) * currentContext + 2_500;
  const compact = supportsCompact
    ? estimateOption(keepCost, compressionCost + coldCost(compactContext))
    : { estimatedCost: keepCost, savedTokens: 0, savedPct: 0, beneficial: false };

  const eligible = currentContext > 0 && input.messageCount !== 0 && !prompt.startsWith('/');
  const shouldWarn = eligible && (newSession.beneficial || (supportsCompact && compact.beneficial));
  const recommended = shouldWarn
    ? (!supportsCompact || newSession.savedTokens >= compact.savedTokens ? 'new_session' : 'compact')
    : 'keep';
  const reason = `캐시 ${cacheExpired ? '만료' : '유효'} · 현재 컨텍스트 ${formatTokenCountKo(currentContext)}토큰 기준`;

  return {
    shouldWarn, recommended, supportsCompact, cacheExpired, currentContext, baselineContext,
    expectedSteps, keepCost, newSession, compact, reason,
  };
}

const tokenCountFormatter = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 });

export function formatTokenCountKo(tokens: number): string {
  return tokenCountFormatter.format(Math.max(0, Math.round(tokens)));
}
