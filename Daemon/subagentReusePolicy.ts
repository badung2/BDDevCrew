import type { ChatMode } from '../src/shared/types';
import type { SubagentRunRecord, SubagentSessionReuseMode } from '../src/shared/workflowProtocol';

export const FRESH_ONLY_AGENT_IDS = new Set(['reviewer', 'security', 'advisor']);

export const REUSED_TASK_HEADER =
  '[새 독립 작업] 이전 작업 맥락은 참고만 하고 아래 새 요청에 집중하세요.\n\n';

export interface ModelCacheProfile {
  family: string;
  safeTtlMs: number;
  maxUsedPct: number;
  minCacheHitPct: number;
  maxReuseCount: number;
}

export function defaultReuseModeForAgent(agentId: string): SubagentSessionReuseMode {
  return FRESH_ONLY_AGENT_IDS.has(String(agentId || '').trim().toLowerCase()) ? 'fresh' : 'auto';
}

export function resolveModelCacheProfile(model: string): ModelCacheProfile {
  const m = String(model || '').trim().toLowerCase();
  if (m.includes('claude')) {
    return {
      family: 'claude',
      safeTtlMs: 4.5 * 60_000,
      maxUsedPct: 50,
      minCacheHitPct: 30,
      maxReuseCount: 5,
    };
  }
  if (m.includes('gpt-5') || m.includes('codex')) {
    return {
      family: 'openai-modern',
      safeTtlMs: 8 * 60_000,
      maxUsedPct: 50,
      minCacheHitPct: 30,
      maxReuseCount: 5,
    };
  }
  if (m.includes('gpt-4') || /(^|[-_/])o[134]($|[-_.])/.test(m)) {
    return {
      family: 'openai-legacy',
      safeTtlMs: 5 * 60_000,
      maxUsedPct: 35,
      minCacheHitPct: 30,
      maxReuseCount: 4,
    };
  }
  if (m.includes('gemini')) {
    return {
      family: 'gemini',
      safeTtlMs: 5 * 60_000,
      maxUsedPct: 45,
      minCacheHitPct: 30,
      maxReuseCount: 5,
    };
  }
  return {
    family: 'default',
    safeTtlMs: 4.5 * 60_000,
    maxUsedPct: 45,
    minCacheHitPct: 30,
    maxReuseCount: 4,
  };
}

export interface ReuseSelectionRequest {
  parentSessionId: string;
  agentId: string;
  harnessId: string;
  cwd: string;
  model: string;
  effort: string;
  permissionMode: ChatMode;
  reuseMode?: SubagentSessionReuseMode;
}

export interface ReuseDecision {
  selected: SubagentRunRecord | null;
  profile: ModelCacheProfile;
  reason: string;
}

export function pickReusableSubagentRun(
  candidates: readonly SubagentRunRecord[],
  req: ReuseSelectionRequest,
  now = Date.now()
): ReuseDecision {
  const profile = resolveModelCacheProfile(req.model);
  const mode = req.reuseMode || defaultReuseModeForAgent(req.agentId);
  if (mode !== 'auto') {
    return { selected: null, profile, reason: `reuse_mode_${mode}` };
  }
  const reqEffort = req.effort || 'default';
  const eligible: Array<{ run: SubagentRunRecord; lastActivity: number }> = [];

  for (const run of candidates) {
    if (run.status !== 'done') continue;
    if (!run.externalSessionId) continue;
    if (run.parentSessionId !== req.parentSessionId) continue;
    if (run.agentId !== req.agentId) continue;
    if (run.harnessId !== req.harnessId) continue;
    if (run.cwd !== req.cwd) continue;
    if (run.model !== req.model) continue;
    if ((run.effort || 'default') !== reqEffort) continue;
    if (run.permissionMode !== req.permissionMode) continue;

    const reuseCount = Number(run.reuseCount || 0);
    if (reuseCount >= profile.maxReuseCount) continue;

    const lastActivity = Number(run.lastCallAt || run.endedAt || 0);
    if (lastActivity <= 0 || now - lastActivity > profile.safeTtlMs) continue;

    const usedPct =
      typeof run.lastUsedPct === 'number' && run.lastUsedPct > 0
        ? run.lastUsedPct
        : run.contextWindow && run.contextWindow > 0 && run.lastContextUsed
          ? (run.lastContextUsed / run.contextWindow) * 100
          : 0;
    if (usedPct >= profile.maxUsedPct) continue;

    // Self-adaptive check: after 2+ turns (or 1+ reuse), require actual cache reads and healthy hit rate.
    const turnCount = Number(run.turnCount || 0);
    if (turnCount >= 2 || reuseCount >= 1) {
      const cacheRead = Number(run.lastCacheRead || 0);
      const hitPct = Number(run.lastCacheHitPct || 0);
      if (cacheRead <= 0 || hitPct < profile.minCacheHitPct) continue;
    }

    eligible.push({ run, lastActivity });
  }

  if (eligible.length === 0) {
    return { selected: null, profile, reason: 'no_eligible_session' };
  }
  eligible.sort((a, b) => b.lastActivity - a.lastActivity);
  return { selected: eligible[0].run, profile, reason: 'eligible_reused' };
}
