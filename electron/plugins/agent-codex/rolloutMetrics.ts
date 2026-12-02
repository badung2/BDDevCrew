import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import type { SessionMetrics, TurnHistoryItem } from '../../../src/shared/types';

type RolloutMetrics = Omit<SessionMetrics, 'conversationId' | 'model' | 'quotaBuckets' | 'quotaUpdatedAt'>;

function tokenNumber(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function readUsage(usage: Record<string, unknown>) {
  return {
    input: tokenNumber(usage.input_tokens),
    cached: tokenNumber(usage.cached_input_tokens),
    output: tokenNumber(usage.output_tokens),
    total: tokenNumber(usage.total_tokens),
  };
}

const pct = (part: number, whole: number) => whole > 0 ? Number(((part / whole) * 100).toFixed(1)) : 0;

/** Reads a resolved profile rollout, keeping only the latest 20 usage samples. */
export async function readCodexRolloutMetrics(file: string | undefined): Promise<RolloutMetrics | null> {
  if (!file) return null;
  try {
    if (!(await stat(file)).isFile()) return null;
    const stream = createReadStream(file, { encoding: 'utf8' });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let baseline: ReturnType<typeof readUsage> | undefined;
    let contextWindow = 400_000;
    let currentContext = 0;
    let invocations = 0;
    let sessionCumulative = 0;
    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let lastInputTokens = 0;
    let lastCacheRead = 0;
    let lastTurnOutput = 0;
    let lastCacheHitPct = 0;
    let lastCallAt: number | null = null;
    const recentTurns: TurnHistoryItem[] = [];
    try {
      for await (const line of lines) {
        if (!line.includes('token_count')) continue;
        let entry;
        try { entry = JSON.parse(line); }
        catch { continue; } // A rollout may end with a partially written line.
        if (entry?.type !== 'event_msg' || entry.payload?.type !== 'token_count') continue;
        const info = entry.payload.info;
        if (!info?.last_token_usage || typeof info.last_token_usage !== 'object') continue;
        const last = readUsage(info.last_token_usage);
        if (last.total === 0 && last.input === 0 && last.output === 0) continue;
        const total = info.total_token_usage && typeof info.total_token_usage === 'object'
          ? readUsage(info.total_token_usage) : undefined;
        contextWindow = tokenNumber(info.model_context_window) || contextWindow;
        // Rate-limit updates can repeat unchanged token usage without a new call.
        if (total && baseline && total.input === baseline.input && total.cached === baseline.cached
          && total.output === baseline.output && total.total === baseline.total) continue;
        const delta = (key: 'input' | 'cached' | 'output') =>
          total && baseline && total[key] >= baseline[key] ? total[key] - baseline[key] : last[key];
        const input = delta('input');
        // Codex includes cached input in input_tokens, not in addition to it.
        lastCacheRead = Math.min(input, delta('cached'));
        lastInputTokens = input - lastCacheRead;
        lastTurnOutput = delta('output');
        lastCacheHitPct = pct(lastCacheRead, input);
        baseline = total;
        totalInput += input;
        totalCached += lastCacheRead;
        totalOutput += lastTurnOutput;
        sessionCumulative += lastInputTokens + lastTurnOutput;
        invocations += 1;
        const prevContext = currentContext;
        currentContext = last.total || last.input + last.output;
        const at = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
        lastCallAt = Number.isFinite(at) ? at : null;
        recentTurns.unshift({
          invocation: invocations,
          contextAtCall: currentContext,
          cacheHitPct: lastCacheHitPct,
          outputTokens: lastTurnOutput,
          tokPerSec: null,
          compacted: prevContext > 20_000 && currentContext < prevContext * 0.65,
          cacheMiss: invocations > 1 && currentContext > 5000 && lastCacheHitPct < 20,
        });
        if (recentTurns.length > 20) recentTurns.pop();
      }
    } finally {
      lines.close();
      stream.destroy();
    }
    return invocations > 0 ? {
      currentContext, contextWindow, usedPct: pct(currentContext, contextWindow),
      invocations, lastInputTokens, lastCacheRead, lastCacheHitPct, lastCallAt,
      lastTurnTokens: lastInputTokens + lastTurnOutput, lastTurnCalls: 1, lastTurnOutput,
      sessionCumulative, overallCacheHitPct: pct(totalCached, totalInput), recentTurns,
      totalInputTokens: Math.max(0, totalInput - totalCached), totalOutputTokens: totalOutput,
      totalCacheRead: totalCached, totalCacheWrite: 0, lastCacheWrite: 0,
      tokPerSec: null, toolDeltas: [],
    } : null;
  } catch {
    return null;
  }
}
