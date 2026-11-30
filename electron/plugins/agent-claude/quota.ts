import { createHash } from 'node:crypto';
import os from 'node:os';
import type { AgentModelOption } from '../../../src/shared/agentProtocol';
import type { AccountQuotaSnapshot, QuotaBucket } from '../../../src/shared/types';
import { loadCachedAdapterQuota, saveCachedAdapterQuota } from '../shared/quotaCache';
import {
  buildClaudeSpawnEnv,
  hasManagedMcpJson,
  loadClaudeAgentSdk,
  resolveClaudeBinary,
  resolveClaudeConfigDir,
  suppressClaudeShadowedWarning,
} from './env';
import { normalizeClaudeSdkModels } from './models';
import { claudeQuotaSource, fetchRouterQuota, type ClaudeQuotaSource } from './routerQuota';

interface RawRateLimitWindow {
  utilization?: number | null;
  resets_at?: string | null;
}

interface RawModelScopedLimit {
  display_name?: string;
  utilization?: number | null;
  resets_at?: string | null;
}

interface RawUsageResponse {
  rate_limits_available?: boolean;
  rate_limits?: {
    five_hour?: RawRateLimitWindow | null;
    seven_day?: RawRateLimitWindow | null;
    model_scoped?: RawModelScopedLimit[] | null;
  } | null;
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function computeResetInSeconds(iso?: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return Math.max(0, Math.round((ms - Date.now()) / 1000));
}

function makeBucket(
  id: string,
  groupName: string,
  window: '5h' | 'weekly',
  utilizationPct: number | null | undefined,
  resetsAt: string | null | undefined
): QuotaBucket | null {
  if (utilizationPct == null || !Number.isFinite(utilizationPct)) return null;
  const remainingFraction = clamp01(1 - utilizationPct / 100);
  return {
    id,
    group: 'claude',
    groupName,
    window,
    remainingFraction,
    resetInSeconds: computeResetInSeconds(resetsAt),
    resetTime: resetsAt ?? null,
  };
}

/**
 * Clean, zero-telemetry Claude quota tracker ported from t3code `claudeUsageLimits.ts` + `ClaudeProvider.ts`.
 * Uses the zero-API-call SDK control RPC `get_usage({ skipBehaviors: true })` so macOS Keychain OAuth
 * works seamlessly with zero Keychain prompts and zero user hooks executed (`disableAllHooks: true`).
 */
export class ClaudeQuotaService {
  private snapshot: AccountQuotaSnapshot = { adapterId: 'agent-claude', buckets: [], updatedAt: null };
  private inflight: Promise<AccountQuotaSnapshot> | null = null;
  private inflightScope = '';
  private inflightInitModels: { scope: string; promise: Promise<AgentModelOption[]> } | null = null;
  private lastFetchAt = 0;
  private snapshotSource: ClaudeQuotaSource = 'anthropic';
  private quotaScope = '';
  private listeners = new Set<(snap: AccountQuotaSnapshot) => void>();
  private primaryScopedModelName: string | null = null;
  private readonly getConfigDir: () => string;
  private readonly getCliPath: () => string;
  private readonly onModelsDiscovered?: (models: AgentModelOption[]) => void;

  constructor(opts: {
    getConfigDir: () => string;
    getCliPath: () => string;
    onModelsDiscovered?: (models: AgentModelOption[]) => void;
  }) {
    this.getConfigDir = opts.getConfigDir;
    this.getCliPath = opts.getCliPath;
    this.onModelsDiscovered = opts.onModelsDiscovered;
    this.syncQuotaScope();
  }

  private syncQuotaScope(): string {
    const source = claudeQuotaSource(this.getConfigDir());
    const profile = resolveClaudeConfigDir(this.getConfigDir());
    const scope = 'agent-claude:' + createHash('sha256').update(JSON.stringify([source, profile])).digest('hex');
    if (scope === this.quotaScope) return scope;
    this.quotaScope = scope;
    this.snapshotSource = source;
    this.lastFetchAt = 0;
    this.primaryScopedModelName = null;
    this.snapshot = { adapterId: 'agent-claude', buckets: [], updatedAt: null };
    if (source === 'anthropic') {
      const persisted = loadCachedAdapterQuota(scope);
      if (persisted?.snapshot.buckets.length) this.snapshot = persisted.snapshot;
    }
    return scope;
  }

  /** Allows `ClaudePluginBridge.listModels` to piggyback on an already-running SDK init probe. */
  getInflightModelsPromise(): Promise<AgentModelOption[]> | null {
    return this.inflightInitModels?.scope === this.syncQuotaScope() ? this.inflightInitModels.promise : null;
  }

  getCachedSnapshot(): AccountQuotaSnapshot {
    this.syncQuotaScope();
    return this.snapshot;
  }

  onChange(cb: (snap: AccountQuotaSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emitChange(): void {
    for (const cb of this.listeners) {
      try {
        cb(this.snapshot);
      } catch {
        // isolate listener error
      }
    }
  }

  /** Merges live `rate_limit_event` stream frames (`utilization` is 0..1, `resetsAt` is epoch seconds!). */
  applyStreamRateLimitEvent(info: Record<string, unknown>): void {
    this.syncQuotaScope();
    if (this.snapshotSource !== 'anthropic') return;
    const rateLimitType = String(info.rateLimitType || info.rate_limit_type || '');
    const rawUtil = typeof info.utilization === 'number' ? info.utilization : null;
    const rawResetsAt = typeof info.resetsAt === 'number' ? info.resetsAt : null;
    if (rawUtil == null || !Number.isFinite(rawUtil)) return;

    // Stream event reports 0..1 scale; convert to 0..100
    const utilizationPct = rawUtil <= 1 ? rawUtil * 100 : rawUtil;
    const resetIso = rawResetsAt && rawResetsAt > 0 ? new Date(rawResetsAt * 1000).toISOString() : null;

    let bucket: QuotaBucket | null = null;
    if (rateLimitType === 'five_hour') {
      bucket = makeBucket('claude-5h', 'Claude Code', '5h', utilizationPct, resetIso);
    } else if (rateLimitType === 'seven_day') {
      bucket = makeBucket('claude-weekly', 'Claude Code', 'weekly', utilizationPct, resetIso);
    } else if (rateLimitType === 'seven_day_overage_included' && this.primaryScopedModelName) {
      const slug = this.primaryScopedModelName.toLowerCase().replace(/[^a-z0-9]+/g, '_');
      bucket = makeBucket(
        `claude-weekly-${slug}`,
        `Claude · ${this.primaryScopedModelName}`,
        'weekly',
        utilizationPct,
        resetIso
      );
    }

    if (!bucket) return;
    const existing = this.snapshot.buckets.filter((b) => b.id !== bucket!.id);
    this.snapshot = {
      adapterId: 'agent-claude',
      buckets: [...existing, bucket],
      updatedAt: new Date().toISOString(),
    };
    saveCachedAdapterQuota(this.quotaScope, this.snapshot);
    this.emitChange();
  }

  async fetchLiveQuota(force = false): Promise<AccountQuotaSnapshot> {
    const scope = this.syncQuotaScope();
    const source = this.snapshotSource;
    if (this.inflight && this.inflightScope !== scope) {
      await this.inflight;
      return this.fetchLiveQuota(force);
    }
    const now = Date.now();
    if (!force && this.snapshot.buckets.length > 0 && now - this.lastFetchAt < 60_000) {
      return this.snapshot;
    }
    if (this.inflight) return this.inflight;

    const run = source === '9Router' ? fetchRouterQuota()
      : source === 'anthropic' ? this.runSdkUsageProbe(scope)
      : Promise.reject(new Error('이 Claude 라우터의 쿼터 조회는 지원하지 않아.'));
    this.inflightScope = scope;
    this.inflight = run.then((snap) => {
        if (this.syncQuotaScope() !== scope) return this.snapshot;
        this.lastFetchAt = Date.now();
        if (source !== 'anthropic' || snap.buckets.length > 0 || !this.snapshot.buckets.length) {
          this.snapshot = snap;
          if (source === 'anthropic' && snap.buckets.length > 0) {
            saveCachedAdapterQuota(this.quotaScope, snap);
          }
          this.emitChange();
        }
        return this.snapshot;
      })
      .catch((err) => {
        if (this.syncQuotaScope() !== scope) return this.snapshot;
        const msg = err instanceof Error ? err.message : String(err);
        if (source !== 'anthropic' || !this.snapshot.buckets.length) {
          this.snapshot = {
            adapterId: 'agent-claude', buckets: [], updatedAt: null, error: msg,
            ...(source !== 'anthropic' ? { sourceLabel: source === '9Router' ? '9Router · 대시보드' : '외부 라우터' } : {}),
          };
          this.emitChange();
        }
        return this.snapshot;
      })
      .finally(() => {
        this.inflight = null;
      });

    return this.inflight;
  }

  private async runSdkUsageProbe(scope: string): Promise<AccountQuotaSnapshot> {
    suppressClaudeShadowedWarning();
    const sdk = await loadClaudeAgentSdk();
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 18_000);

    // Never-yielding prompt iterable -> zero Anthropic completion calls, control IPC only
    async function* idlePrompt() {
      await new Promise<void>((resolve) => {
        if (abortController.signal.aborted) {
          resolve();
          return;
        }
        abortController.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }

    const strictMcp = !hasManagedMcpJson();
    let resolveInitModels: ((models: AgentModelOption[]) => void) | null = null;
    const initModels = new Promise<AgentModelOption[]>((resolve) => {
      resolveInitModels = resolve;
    });
    this.inflightInitModels = { scope, promise: initModels };
    const finishInitModels = (models: AgentModelOption[]) => {
      if (resolveInitModels) {
        const fn = resolveInitModels;
        resolveInitModels = null;
        fn(models);
      }
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q: any = null;
    try {
      q = sdk.query({
        prompt: idlePrompt(),
        options: {
          cwd: os.homedir(),
          pathToClaudeCodeExecutable: resolveClaudeBinary(this.getCliPath()),
          env: buildClaudeSpawnEnv({ configDir: this.getConfigDir(), isProbe: true }),
          persistSession: false,
          settingSources: ['user', 'project', 'local'],
          settings: { disableAllHooks: true },
          allowedTools: [],
          mcpServers: {},
          ...(strictMcp ? { strictMcpConfig: true } : {}),
          abortController,
        },
      });

      const init = (await q.initializationResult()) as { models?: unknown } | undefined;
      let rawModels = init?.models;
      if (!Array.isArray(rawModels) || rawModels.length === 0) {
        rawModels = await q.supportedModels?.().catch(() => []);
      }
      const discoveredModels = normalizeClaudeSdkModels(rawModels);
      finishInitModels(discoveredModels);
      if (discoveredModels.length > 0 && this.syncQuotaScope() === scope) {
        try {
          this.onModelsDiscovered?.(discoveredModels);
        } catch {
          // isolate callback error
        }
      }

      const usageFn = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof usageFn !== 'function') {
        return {
          adapterId: 'agent-claude',
          buckets: [],
          updatedAt: null,
          error: '현재 Claude Code SDK에서 get_usage RPC를 지원하지 않습니다.',
        };
      }

      const raw = (await usageFn.call(q, { skipBehaviors: true })) as RawUsageResponse;
      const buckets: QuotaBucket[] = [];
      const rl = raw?.rate_limits;
      if (rl?.five_hour) {
        const b = makeBucket('claude-5h', 'Claude Code', '5h', rl.five_hour.utilization, rl.five_hour.resets_at);
        if (b) buckets.push(b);
      }
      if (rl?.seven_day) {
        const b = makeBucket('claude-weekly', 'Claude Code', 'weekly', rl.seven_day.utilization, rl.seven_day.resets_at);
        if (b) buckets.push(b);
      }
      if (Array.isArray(rl?.model_scoped) && rl.model_scoped.length > 0) {
        const first = rl.model_scoped[0];
        if (first?.display_name) this.primaryScopedModelName = first.display_name;
        for (const scoped of rl.model_scoped) {
          if (!scoped?.display_name) continue;
          const slug = scoped.display_name.toLowerCase().replace(/[^a-z0-9]+/g, '_');
          const b = makeBucket(
            `claude-weekly-${slug}`,
            `Claude · ${scoped.display_name}`,
            'weekly',
            scoped.utilization,
            scoped.resets_at
          );
          if (b) buckets.push(b);
        }
      }

      return {
        adapterId: 'agent-claude',
        buckets,
        updatedAt: new Date().toISOString(),
        ...(buckets.length === 0 && raw?.rate_limits_available === false
          ? { error: 'API 키 모드이거나 구독 한도 정보를 사용할 수 없습니다.' }
          : {}),
      };
    } finally {
      finishInitModels([]);
      if (this.inflightInitModels?.promise === initModels) this.inflightInitModels = null;
      clearTimeout(timeout);
      abortController.abort();
      try {
        q?.close?.();
      } catch {
        // ignore close errors
      }
    }
  }

  dispose(): void {
    this.listeners.clear();
  }
}
