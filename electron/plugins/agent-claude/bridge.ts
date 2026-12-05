import { checkDangerousCommand, crewSkillPrompt, shellCommandText } from '../dangerousCommandGuard';
import {
  DEFAULT_COMMAND_GUARD_CONFIG,
  classifyClaudeBuiltinCommandGuardTool,
  formatCommandGuardDenyReason,
  resolveActiveCommandGuard,
  type ActiveCommandGuardPolicy,
} from '../../../src/shared/commandGuard';
import type { HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { delegationActivity } from '../../../src/shared/subagentActivity';
import { claudeSubagentAssets, isolationKey, SUBAGENT_INSTRUCTIONS, type SubagentAssets } from '../subagentIsolation';
import type { SubagentActivity } from '../../../src/shared/types';
import { addPromptAttachmentContext } from '../../../src/shared/a2ui';
import type { AgentModelCatalog } from '../../../src/shared/agentProtocol';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentEvent,
  ChatMode,
  ChatStepItem,
  PermissionPrompt,
  QuestionItem,
  SessionMetrics,
  ToolCallItem,
  ToolDeltaSummary,
  TurnHistoryItem,
} from '../../../src/shared/types';
import {
  type AgentModelOption,
  type AgentSendPromptRequest,
  safeTruncateUtf16,
  stripAnsi,
} from '../../../src/shared/agentProtocol';
import { FALLBACK_CLAUDE_MODELS, type ClaudePluginConfig } from '../../../src/plugins/agent-claude/types';
import { advanceClaudeBlock, claudeTextBlock, claudeTurnId, ClaudeResponse } from '../../../src/shared/claudeResponse';
import { TextDeltaCoalescer } from '../agent-core/textDeltaCoalescer';
import { loadCachedAdapterModels, saveCachedAdapterModels } from '../shared/modelCache';
import {
  buildClaudeSpawnEnv,
  buildClaudeSubagentSettings,
  detectClaudeCliVersion,
  hasManagedMcpJson,
  loadClaudeAgentSdk,
  readClaudeRawSettings,
  readClaudeUserSettings,
  resolveClaudeBinary,
  suppressClaudeShadowedWarning,
} from './env';
import { claudeEffortLevel, claudeEnvironmentEffort, claudePickerFromSettings, normalizeClaudeSdkModels } from './models';
import type { ClaudeQuotaService } from './quota';

const ADAPTER_ID = 'agent-claude';
const CLAUDE_AUTH_RE = /not logged in|please run.*login|authentication|unauthenticated|unauthorized|invalid api key|oauth.*expired|login required/i;
const CLAUDE_AUTH_METHODS = [
  { id: 'claudeai', label: 'Claude 계정으로 CLI 로그인', description: '브라우저에서 Anthropic 구독 계정 로그인' },
  { id: 'console', label: 'Anthropic Console 로그인', description: 'API 사용량 과금 계정' },
];

function mapChatModeToClaudePermissionMode(mode: ChatMode): string {
  switch (mode) {
    case 'turbo':
      return 'default';
    case 'auto':
      return 'auto';
    case 'accept-edits':
      return 'acceptEdits';
    case 'plan':
      return 'plan';
    case 'strict':
    default:
      return 'default';
  }
}

function inferToolKind(name: string): string {
  const n = name.toLowerCase();
  if (n === 'bash' || n.includes('shell') || n.includes('command')) return 'execute';
  if (n === 'read' || n === 'glob' || n.includes('view')) return 'read';
  if (n === 'edit' || n === 'multiedit' || n === 'write' || n === 'notebookedit') return 'edit';
  if (n === 'grep' || n === 'websearch' || n === 'webfetch' || n.includes('search')) return 'search';
  return 'other';
}

function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name;
  const o = input as Record<string, unknown>;
  const cand =
    o.command ??
    o.file_path ??
    o.path ??
    o.pattern ??
    o.query ??
    o.url ??
    o.description ??
    o.prompt ??
    '';
  const s = String(cand).replace(/\s+/g, ' ').trim();
  if (!s) return name;
  if (s.includes('/') && !s.includes(' ')) return path.basename(s);
  return safeTruncateUtf16(s, 72);
}

function formatStructuredToolResult(toolUseResult: unknown, content: unknown): string {
  if (toolUseResult && typeof toolUseResult === 'object') {
    const r = toolUseResult as Record<string, unknown>;
    if (typeof r.stdout === 'string' || typeof r.stderr === 'string') {
      const out = [r.stdout, r.stderr].filter((x) => typeof x === 'string' && x.trim()).join('\n');
      if (out) return out;
    }
    if (Array.isArray(r.structuredPatch) && r.structuredPatch.length > 0) {
      const lines: string[] = [];
      for (const hunk of r.structuredPatch as Array<Record<string, unknown>>) {
        if (typeof hunk.oldStart === 'number' && typeof hunk.newStart === 'number') {
          lines.push(`@@ -${hunk.oldStart},${hunk.oldLines ?? 0} +${hunk.newStart},${hunk.newLines ?? 0} @@`);
        }
        if (Array.isArray(hunk.lines)) {
          for (const l of hunk.lines) lines.push(String(l));
        }
      }
      if (lines.length > 0) return lines.join('\n');
    }
  }
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string' ? (c as Record<string, unknown>).text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function inferContextWindow(model: string, reported?: Map<string, number>): number {
  if (reported && reported.has(model)) return reported.get(model)!;
  const m = model.toLowerCase();
  if (
    m.includes('[1m]') ||
    m.includes('1m') ||
    m.includes('fable') ||
    m.includes('opus-5') ||
    m.includes('sonnet-5') ||
    m.includes('opus-4-8') ||
    m.includes('opus-4-7') ||
    m.includes('opus-4-6') ||
    m.includes('sonnet-4-6')
  ) {
    return 1_000_000;
  }
  return 200_000;
}

/** Async push queue feeding `AsyncIterable<SDKUserMessage>` for persistent multi-turn Claude sessions. */
class AsyncMessageQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      w({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

interface PendingPermission {
  resolve: (optionId: string | null) => void;
}

interface PendingQuestion {
  resolve: (answers: Record<string, string | string[]> | null) => void;
}

interface ClaudeWorkerSession {
  readonly gen: number;
  readonly tabSessionId: string;
  readonly cwd: string;
  readonly configKey: string;
  readonly modelsScope: string;
  sessionId: string;
  hasCommittedTurn: boolean;
  openedPermissionMode: string;
  currentPermissionMode: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryRuntime: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputQueue: AsyncMessageQueue<any>;
  abortController: AbortController;
  inTurn: boolean;
  currentTurnId: string;
  emittedAnyAssistantText: boolean;
  providerTurnId?: string;
  responses: Map<string, ClaudeResponse>;
  seenFrames: Set<string>;
  emittedToolIds: Set<string>;
  streamResponse?: ClaudeResponse;
  blockOffsets: Map<number, number>;
  noticeTexts: Set<string>;
  streamUsage: {
    inputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    requestedAt: number;
  } | null;
  reportedContextWindows: Map<string, number>;
  model: string;
  effort: string;
  invocations: number;
  sessionCumulative: number;
  totalInputForCache: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  lastMeasuredContext: number;
  pendingToolNames: string[];
  toolDeltaMap: Map<string, { count: number; deltaTokens: number }>;
  recentTurns: TurnHistoryItem[];
  turnStartedAt: number;
  subagents: Map<string, SubagentActivity>;
  activeBashTails: Map<string, { timer: ReturnType<typeof setInterval>; offset: number; toolId: string }>;
  closed: boolean;
}

/**
 * Clean Pure-TS L2 harness bridge for Claude Code via `@anthropic-ai/claude-agent-sdk`.
 * Ported directly from t3code `ClaudeAdapterV2` + `ClaudeTurnTokenUsage` + `ClaudeTaskOutputTail`
 * with ZERO Effect-TS and ZERO T3 telemetry/cloud calls.
 */
export class ClaudePluginBridge {
  private readonly getConfig: () => Readonly<ClaudePluginConfig>;
  private readonly quota: ClaudeQuotaService;
  private readonly emit: (ev: AgentEvent) => void;
  private readonly onModelsUpdated?: (models: AgentModelOption[]) => void;
  private readonly workers = new Map<string, ClaudeWorkerSession>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly textCoalescer: TextDeltaCoalescer;
  private readonly thinkingCoalescer: TextDeltaCoalescer;
  private nextGen = 1;
  private cachedVersion: string | null = null;
  private cachedModels: { items: AgentModelOption[]; fetchedAt: number; source: 'live' | 'disk' } | null = null;
  private modelsScope = '';
  private lastFailedModelsProbeAt = 0;
  private inflightModelsProbe: { scope: string; promise: Promise<AgentModelOption[]> } | null = null;
  private activeLoginProc: ChildProcess | null = null;
  private activeLoginPromise: Promise<{ ok: boolean; error?: string }> | null = null;

  constructor(opts: {
    getConfig: () => Readonly<ClaudePluginConfig>;
    quota: ClaudeQuotaService;
    emit: (ev: AgentEvent) => void;
    onModelsUpdated?: (models: AgentModelOption[]) => void;
  }) {
    this.getConfig = opts.getConfig;
    this.quota = opts.quota;
    this.emit = opts.emit;
    this.onModelsUpdated = opts.onModelsUpdated;

    this.textCoalescer = new TextDeltaCoalescer({
      flushIntervalMs: 50,
      onFlush: ({ turnId, itemId, delta, endOffset }) => {
        const separator = turnId.lastIndexOf('::');
        const tabSessionId = turnId.slice(0, separator);
        if (tabSessionId && delta) {
          this.emit({ type: 'text_delta', adapterId: ADAPTER_ID, tabSessionId,
            providerTurnId: claudeTurnId(turnId.slice(separator + 2)), blockId: itemId, endOffset, delta });
        }
      },
    });
    this.thinkingCoalescer = new TextDeltaCoalescer({
      flushIntervalMs: 50,
      onFlush: ({ turnId, itemId, delta, endOffset }) => {
        const separator = turnId.lastIndexOf('::');
        const tabSessionId = turnId.slice(0, separator);
        if (tabSessionId && delta) {
          this.emit({ type: 'thinking_delta', adapterId: ADAPTER_ID, tabSessionId,
            providerTurnId: claudeTurnId(turnId.slice(separator + 2)), blockId: itemId, endOffset, delta });
        }
      },
    });
  }

  private syncModelsScope(): string {
    const cfg = this.getConfig();
    const scope = this.modelScopeFor(cfg.configDir, cfg.cliPath);
    if (scope !== this.modelsScope) {
      this.modelsScope = scope;
      this.cachedVersion = null;
      this.lastFailedModelsProbeAt = 0;
      const persisted = loadCachedAdapterModels(scope);
      this.cachedModels = persisted ? { items: persisted.models, fetchedAt: Date.parse(persisted.savedAt) || 0, source: 'disk' } : null;
    }
    return scope;
  }

  private modelScopeFor(configDir: string, cliPath: string): string {
    const settings = readClaudeUserSettings(configDir);
    return ADAPTER_ID + ':' + crypto.createHash('sha256')
      .update(JSON.stringify([configDir || '', cliPath || '', settings.env?.ANTHROPIC_BASE_URL || '',
        process.env.CLAUDE_CONFIG_DIR || '', process.env.ANTHROPIC_BASE_URL || '',
        settings.modelPicker, settings.modelOverrides, settings.model, settings.env?.ANTHROPIC_MODEL, process.env.ANTHROPIC_MODEL]))
      .digest('hex');
  }

  detectVersion(): string {
    this.syncModelsScope();
    if (this.cachedVersion !== null) return this.cachedVersion;
    this.cachedVersion = detectClaudeCliVersion(this.getConfig().cliPath);
    return this.cachedVersion;
  }

  private emitAuthRequired(tabSessionId: string): void {
    this.emit({
      type: 'auth_required',
      adapterId: ADAPTER_ID,
      tabSessionId,
      title: 'Claude Code CLI 로그인 필요',
      mode: 'acp',
      message:
        '로컬 Claude Code CLI 로그인이 필요합니다. 아래 버튼을 누르면 브라우저에서 공식 `claude auth login`을 완료할 수 있습니다.',
      methods: CLAUDE_AUTH_METHODS,
    });
  }

  async startCliLogin(methodId = 'claudeai'): Promise<{ ok: boolean; error?: string }> {
    if (this.activeLoginPromise) return this.activeLoginPromise;

    const cfg = this.getConfig();
    const bin = resolveClaudeBinary(cfg.cliPath);
    const args = ['auth', 'login', ...(methodId === 'console' ? ['--console'] : ['--claudeai'])];

    this.activeLoginPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false;
      let errBuf = '';
      const finish = (res: { ok: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeLoginProc = null;
        this.activeLoginPromise = null;
        resolve(res);
      };

      let proc: ChildProcess;
      try {
        proc = spawn(bin, args, {
          cwd: os.homedir(),
          env: buildClaudeSpawnEnv({ configDir: cfg.configDir }),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({
          ok: false,
          error:
            err instanceof Error && /ENOENT/i.test(err.message)
              ? 'Claude Code CLI(`claude`)가 설치되어 있지 않습니다. `npm install -g @anthropic-ai/claude-code`로 설치해 주세요.'
              : err instanceof Error
                ? err.message
                : 'claude auth login 실행에 실패했습니다.',
        });
        return;
      }

      this.activeLoginProc = proc;
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish({ ok: false, error: '로그인 대기 시간이 초과되었습니다 (3분). 다시 시도해 주세요.' });
      }, 180_000);

      proc.stderr?.on('data', (chunk: Buffer) => {
        errBuf = (errBuf + chunk.toString('utf8')).slice(-2048);
      });
      proc.on('error', (err) => {
        const msg = /ENOENT/i.test(err.message)
          ? 'Claude Code CLI(`claude`)가 설치되어 있지 않습니다. `npm install -g @anthropic-ai/claude-code`로 설치해 주세요.'
          : err.message;
        finish({ ok: false, error: msg });
      });
      proc.on('close', (code) => {
        if (code === 0) {
          this.cachedVersion = null;
          this.cachedModels = null;
          for (const sid of [...this.workers.keys()]) this.closeWorker(sid);
          void this.quota.fetchLiveQuota(true);
          this.emit({ type: 'auth_cleared', adapterId: ADAPTER_ID, tabSessionId: '' });
          finish({ ok: true });
        } else {
          const cleanErr = stripAnsi(errBuf).trim().split('\n').slice(-2).join(' ');
          finish({ ok: false, error: cleanErr || `Claude CLI 로그인이 완료되지 않았습니다 (code ${code ?? 1}).` });
        }
      });
    });

    return this.activeLoginPromise;
  }

  cancelCliLogin(): boolean {
    if (!this.activeLoginProc) return false;
    try {
      this.activeLoginProc.kill('SIGTERM');
    } catch {
      // ignore
    }
    return true;
  }

  applyDiscoveredModels(models: AgentModelOption[]): void {
    if (!Array.isArray(models) || models.length === 0) return;
    const scope = this.syncModelsScope();
    this.lastFailedModelsProbeAt = 0;
    this.cachedModels = { items: models, fetchedAt: Date.now(), source: 'live' };
    saveCachedAdapterModels(scope, models);
    try {
      const cfg = this.getConfig();
      this.onModelsUpdated?.(claudePickerFromSettings(cfg.configDir, models, cfg.defaultEffort, cfg.defaultModel));
    } catch {
      // isolate listener error
    }
  }

  async listModels(force = false): Promise<AgentModelOption[]> {
    return (await this.listModelCatalog(force)).models;
  }

  async listModelCatalog(force = false): Promise<AgentModelCatalog> {
    const cfg = this.getConfig();
    const replaceBuiltIns = readClaudeUserSettings(cfg.configDir).modelPicker?.replaceBuiltInOptions === true;
    const scope = this.syncModelsScope();
    const catalog = await this.listSdkModels(force, scope);
    if (this.syncModelsScope() !== scope) return this.listModelCatalog(force);
    const models = claudePickerFromSettings(cfg.configDir, catalog.models, cfg.defaultEffort, cfg.defaultModel,
      catalog.source !== 'fallback');
    if (replaceBuiltIns) return { ...catalog, models, source: 'settings' };
    const native = new Set(catalog.models.map(({ value }) => value));
    return { ...catalog, models, configuredCount: models.filter(({ value }) => !native.has(value)).length };
  }

  private async listSdkModels(force: boolean, scope: string): Promise<AgentModelCatalog> {
    const cached = (lookupFailed?: boolean): AgentModelCatalog => this.cachedModels
      ? { models: this.cachedModels.items, source: 'cache', lookupFailed,
          observedAt: this.cachedModels.fetchedAt ? new Date(this.cachedModels.fetchedAt).toISOString() : null }
      : { models: FALLBACK_CLAUDE_MODELS, source: 'fallback', lookupFailed, observedAt: null };
    const live = (models: AgentModelOption[]): AgentModelCatalog =>
      ({ models, source: 'live', observedAt: new Date(this.cachedModels!.fetchedAt).toISOString() });
    if (
      !force &&
      this.cachedModels?.source === 'live' &&
      Date.now() - this.cachedModels.fetchedAt < 300_000
    ) {
      return cached();
    }

    if (!force) {
      // 1. Reuse already-running quota SDK probe if in flight (zero extra CLI spawn)
      const inflightQuotaModels = this.quota.getInflightModelsPromise();
      if (inflightQuotaModels) {
        try {
          const discovered = await inflightQuotaModels;
          if (discovered.length > 0 && this.syncModelsScope() === scope) {
            this.applyDiscoveredModels(discovered);
            return live(discovered);
          }
        } catch {
          // fall through
        }
      }

      // 2. Reuse any active live worker session via `supportedModels()` (instant, zero spawn)
      for (const w of this.workers.values()) {
        if (w.closed || w.modelsScope !== scope || typeof w.queryRuntime?.supportedModels !== 'function') continue;
        try {
          const raw = await Promise.race([
            w.queryRuntime.supportedModels(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000)),
          ]);
          const normalized = normalizeClaudeSdkModels(raw);
          if (normalized.length > 0 && this.syncModelsScope() === scope) {
            this.applyDiscoveredModels(normalized);
            return live(normalized);
          }
        } catch {
          // try next worker or probe
        }
      }
    }

    // 3. Dedicated zero-API-call SDK init probe (deduplicated)
    if (!force && this.lastFailedModelsProbeAt && Date.now() - this.lastFailedModelsProbeAt < 30_000) return cached(true);
    if (this.inflightModelsProbe?.scope !== scope) {
      const promise = this.runSdkModelsProbe().finally(() => {
        if (this.inflightModelsProbe?.promise === promise) this.inflightModelsProbe = null;
      });
      this.inflightModelsProbe = { scope, promise };
    }

    const probed = await this.inflightModelsProbe.promise;
    if (probed.length > 0 && this.syncModelsScope() === scope) {
      this.applyDiscoveredModels(probed);
      return live(probed);
    }

    if (this.syncModelsScope() === scope) this.lastFailedModelsProbeAt = Date.now();
    return cached(true);
  }

  private async runSdkModelsProbe(): Promise<AgentModelOption[]> {
    suppressClaudeShadowedWarning();
    const cfg = this.getConfig();
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 18_000);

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
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q: any = null;
    try {
      const sdk = await loadClaudeAgentSdk();
      q = sdk.query({
        prompt: idlePrompt(),
        options: {
          cwd: os.homedir(),
          pathToClaudeCodeExecutable: resolveClaudeBinary(cfg.cliPath),
          env: buildClaudeSpawnEnv({ configDir: cfg.configDir, isProbe: true }),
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
      return normalizeClaudeSdkModels(rawModels);
    } catch {
      return [];
    } finally {
      clearTimeout(timeout);
      abortController.abort();
      try {
        q?.close?.();
      } catch {
        // ignore close errors
      }
    }
  }

  respondPermission(_tabSessionId: string, requestId: string, optionId: string | null): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return false;
    this.pendingPermissions.delete(requestId);
    pending.resolve(optionId);
    return true;
  }

  respondQuestion(_tabSessionId: string, requestId: string, answers: Record<string, string | string[]> | null): boolean {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) return false;
    this.pendingQuestions.delete(requestId);
    pending.resolve(answers);
    return true;
  }

  async cancelTurn(tabSessionId: string): Promise<void> {
    const w = this.workers.get(tabSessionId);
    if (!w || w.closed) return;
    this.clearWorkerBashTails(w);
    this.textCoalescer.flushTurn(w.currentTurnId);
    this.thinkingCoalescer.flushTurn(w.currentTurnId);
    try {
      await Promise.race([
        w.queryRuntime?.interrupt?.(),
        new Promise((r) => setTimeout(r, 4000)),
      ]);
    } catch {
      this.closeWorker(tabSessionId);
    }
  }

  async sendPrompt(req: AgentSendPromptRequest): Promise<{ ok: boolean; error?: string; authRequired?: boolean }> {
    suppressClaudeShadowedWarning();
    const cfg = this.getConfig();
    const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : os.homedir();
    const effectiveModel = req.model && req.model !== 'default' ? req.model : cfg.defaultModel || 'default';
    this.syncModelsScope();
    const selectedModel = req.model || 'default';
    const metadata = claudePickerFromSettings(cfg.configDir, this.cachedModels?.items ?? FALLBACK_CLAUDE_MODELS,
      cfg.defaultEffort, cfg.defaultModel, this.cachedModels !== null);
    const selected = metadata.find((m) => m.value === selectedModel)
      ?? metadata.find((m) => m.resolvedModel === effectiveModel);
    const explicitEffort = claudeEffortLevel(req.effort);
    if (req.effort && req.effort !== 'default' && !explicitEffort) {
      return { ok: false, error: 'Claude 하네스가 모르는 추론 강도야.' };
    }
    if (explicitEffort && selected && selected.effortAvailability !== 'locked' &&
        (selected.effortAvailability === 'unsupported' ||
         (selected.supportedEfforts && !selected.supportedEfforts.includes(explicitEffort)))) {
      return { ok: false, error: '이 Claude 모델에 지원되는 추론 강도를 다시 선택해 줘.' };
    }
    const configuredEffort = claudeEffortLevel(cfg.defaultEffort);
    const useConfigured = configuredEffort && selected?.effortAvailability !== 'unsupported' &&
      (!selected?.supportedEfforts || selected.supportedEfforts.includes(configuredEffort));
    const effectiveEffort = claudeEnvironmentEffort(readClaudeUserSettings(cfg.configDir))
      ? 'default' : (explicitEffort ?? (useConfigured ? configuredEffort : 'default'));
    const effectiveMode: ChatMode = req.mode || cfg.localPermission || 'auto';
    const permMode = req.readOnlyGuard ? 'default' : mapChatModeToClaudePermissionMode(effectiveMode);
    const requestedSessionId = req.externalSessionId ?? req.agyConversationId ?? null;

    // Config key that determines whether an existing live worker can be reused
    const configKey = JSON.stringify({
      cwd,
      addDirs: req.addDirs || [],
      permMode,
      effectiveMode,
      guard: isolationKey([req.readOnlyGuard, req.commandGuard, req.crewMcps, req.crewSkills,
        req.systemPromptAppend, req.crewMcpBridgePath, req.crewMcpUrl, req.crewMcpToken]),
      configDir: cfg.configDir || '',
      cliPath: cfg.cliPath || '',
      ...(req.isSubagent === true ? {
        subagent: isolationKey([req.allowedMcps, req.allowedSkills, req.allowedPlugins, req.systemPromptAppend]),
      } : {}),
    });

    let worker = this.workers.get(req.tabSessionId);
    const sessionMatches =
      !requestedSessionId || !worker || worker.sessionId === requestedSessionId;
    const canReuse =
      worker &&
      !worker.closed &&
      worker.configKey === configKey &&
      sessionMatches;

    if (canReuse && worker) {
      // Live model/effort/plan-mode recovery without respawning process!
      try {
        if (worker.currentPermissionMode === 'plan' && worker.openedPermissionMode !== 'plan') {
          await worker.queryRuntime?.setPermissionMode?.(worker.openedPermissionMode).catch(async () => {
            await worker!.queryRuntime?.setPermissionMode?.('default').catch(() => {});
          });
          worker.currentPermissionMode = worker.openedPermissionMode;
        }
        const modelChanged = effectiveModel !== worker.model;
        if (modelChanged) {
          if (typeof worker.queryRuntime?.setModel !== 'function') throw new Error('setModel unavailable');
          await worker.queryRuntime.setModel(effectiveModel === 'default' ? undefined : effectiveModel);
          worker.model = effectiveModel;
        }
        if (modelChanged || effectiveEffort !== worker.effort) {
          if (typeof worker.queryRuntime?.applyFlagSettings !== 'function') throw new Error('applyFlagSettings unavailable');
          await worker.queryRuntime.applyFlagSettings({ effortLevel: effectiveEffort === 'default' ? null : effectiveEffort });
          worker.effort = effectiveEffort;
        }
      } catch {
        // fallback to fresh worker if live mutation fails
        this.closeWorker(req.tabSessionId);
        worker = undefined;
      }
    } else if (worker) {
      this.closeWorker(req.tabSessionId);
      worker = undefined;
    }

    if (!worker) {
      const opened = await this.openWorker({
        tabSessionId: req.tabSessionId,
        cwd,
        addDirs: req.addDirs || [],
        model: effectiveModel,
        effort: effectiveEffort,
        permMode,
        resumeSessionId: requestedSessionId,
        configKey,
        systemPromptAppend: req.systemPromptAppend,
        isSubagent: req.isSubagent,
        allowedMcps: req.allowedMcps,
        allowedSkills: req.allowedSkills,
        allowedPlugins: req.allowedPlugins,
        readOnlyGuard: req.readOnlyGuard,
        turbo: effectiveMode === 'turbo',
        commandGuard: req.commandGuard,
        crewMcps: req.crewMcps,
        crewSkills: req.crewSkills,
        crewMcpUrl: req.crewMcpUrl,
        crewMcpToken: req.crewMcpToken,
        crewMcpBridgePath: req.crewMcpBridgePath,
      });
      if (!opened.ok) {
        if (CLAUDE_AUTH_RE.test(opened.error)) {
          this.emitAuthRequired(req.tabSessionId);
          return { ok: false, authRequired: true, error: 'Claude Code CLI 로그인이 필요합니다.' };
        }
        const friendly = /ENOENT|spawn .*claude/i.test(opened.error)
          ? 'Claude Code CLI(`claude`)가 설치되어 있지 않습니다. 터미널에서 `npm install -g @anthropic-ai/claude-code` 후 `claude auth login`을 실행해 주세요.'
          : opened.error;
        return { ok: false, error: friendly };
      }
      worker = opened.worker;
    }

    // Prepare turn state (always fresh UUID per turn to avoid CLI dedup-skipping)
    const turnUuid = crypto.randomUUID();
    worker.inTurn = true;
    worker.turnStartedAt = Date.now();
    worker.pendingToolNames = [];
    worker.currentTurnId = `${req.tabSessionId}::${turnUuid}`;
    worker.emittedAnyAssistantText = false;
    worker.providerTurnId = claudeTurnId(turnUuid)!;
    worker.responses.clear();
    worker.seenFrames.clear();
    worker.streamResponse = undefined;
    worker.emittedToolIds.clear();
    worker.blockOffsets.clear();
    worker.noticeTexts.clear();

    const finalText = this.formatPrompt(req);
    // Construct SDKUserMessage content blocks (skill slash commands at start of final text block)
    const contentBlocks: Array<Record<string, unknown>> = [{ type: 'text', text: finalText }];
    this.emit({ type: 'turn_start', adapterId: ADAPTER_ID, tabSessionId: req.tabSessionId, providerTurnId: worker.providerTurnId });
    worker.inputQueue.push({
      type: 'user',
      uuid: turnUuid,
      session_id: worker.sessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: contentBlocks,
      },
    });

    return { ok: true };
  }

  private formatPrompt(req: AgentSendPromptRequest): string {
    if (req.images && req.images.length > 0) {
      const refs = req.images.map((img) => `[첨부 파일: ${img}]`).join('\n');
      return addPromptAttachmentContext(req.prompt, refs);
    }
    return req.prompt;
  }

  private async openWorker(opts: SubagentAssets & Pick<AgentSendPromptRequest, 'commandGuard' | 'crewMcps' | 'crewSkills'> & {
    turbo?: boolean;
    tabSessionId: string;
    cwd: string;
    addDirs: string[];
    model: string;
    effort: string;
    permMode: string;
    resumeSessionId: string | null;
    configKey: string;
    systemPromptAppend?: string;
    isSubagent?: boolean;
    readOnlyGuard?: boolean;
    crewMcpUrl?: string;
    crewMcpToken?: string;
    crewMcpBridgePath?: string;
  }): Promise<{ ok: true; worker: ClaudeWorkerSession } | { ok: false; error: string }> {
    const cfg = this.getConfig();
    const gen = this.nextGen++;
    const sessionId = opts.resumeSessionId || crypto.randomUUID();
    const isResume = Boolean(opts.resumeSessionId);
    const inputQueue = new AsyncMessageQueue<Record<string, unknown>>();
    const abortController = new AbortController();

    const worker: ClaudeWorkerSession = {
      gen,
      tabSessionId: opts.tabSessionId,
      cwd: opts.cwd,
      configKey: opts.configKey,
      modelsScope: this.modelScopeFor(cfg.configDir, cfg.cliPath),
      sessionId,
      hasCommittedTurn: isResume,
      openedPermissionMode: opts.permMode,
      currentPermissionMode: opts.permMode,
      queryRuntime: null,
      inputQueue,
      abortController,
      inTurn: false,
      currentTurnId: `${opts.tabSessionId}::init`,
      emittedAnyAssistantText: false,
      responses: new Map(),
      seenFrames: new Set(),
      emittedToolIds: new Set(),
      blockOffsets: new Map(),
      noticeTexts: new Set(),
      streamUsage: null,
      reportedContextWindows: new Map(),
      model: opts.model,
      effort: opts.effort,
      invocations: 0,
      sessionCumulative: 0,
      totalInputForCache: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheRead: 0,
      totalCacheWrite: 0,
      lastMeasuredContext: 0,
      pendingToolNames: [],
      toolDeltaMap: new Map(),
      recentTurns: [],
      turnStartedAt: 0,
      subagents: new Map(),
      activeBashTails: new Map(),
      closed: false,
    };

    try {
      const sdk = await loadClaudeAgentSdk();
      const stderrLines: string[] = [];

      const validAddDirs = [
        opts.cwd,
        ...opts.addDirs.filter((d) => d && fs.existsSync(d)),
      ];

      let disallowedTools: string[] = [];
      const rawSettings = readClaudeRawSettings(cfg.configDir) as { permissions?: { deny?: unknown } };
      if (Array.isArray(rawSettings?.permissions?.deny)) {
        disallowedTools = rawSettings.permissions.deny
          .filter((entry): entry is string => typeof entry === 'string' && /^[A-Za-z][A-Za-z0-9_:-]*$/.test(entry.trim()))
          .map((entry) => entry.trim());
      }

      // Always block Claude's built-in subagent tools so all delegation routes through BDDevCrew workflow agents
      const activeCommandGuard: ActiveCommandGuardPolicy =
        opts.commandGuard ?? resolveActiveCommandGuard(DEFAULT_COMMAND_GUARD_CONFIG, opts.readOnlyGuard ? 'read' : 'readWrite');
      const mergedDisallowed = new Set<string>([
        ...disallowedTools,
        'Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage',
      ]);
      const effectiveDisallowed = [...mergedDisallowed];
      const crewMcp = !opts.isSubagent && opts.crewMcpBridgePath && opts.crewMcpUrl && opts.crewMcpToken
        ? {
            crew_orchestrator: {
              command: process.execPath,
              args: [opts.crewMcpBridgePath],
              env: { ELECTRON_RUN_AS_NODE: '1', CREW_MCP_URL: opts.crewMcpUrl, CREW_MCP_TOKEN: opts.crewMcpToken },
            },
          }
        : undefined;
      const activeCrewMcps = (opts.crewMcps ?? []).filter(({ name }) => name.trim().toLowerCase() !== 'crew_orchestrator');
      const mcpPrompt = activeCrewMcps.length ? [
        '# 사용 가능한 크루 MCP',
        ...activeCrewMcps.map(({ name, description }) =>
          '- ' + [name, description].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim()),
      ].join('\n') : undefined;
      const crewServers = Object.fromEntries(activeCrewMcps
        .map(({ name, transport, command, args, env, url, headers }) => [
          name, transport === 'stdio' ? { type: transport, command, args, env } : { type: transport, url, headers },
        ]));
      const append = [opts.systemPromptAppend, mcpPrompt, crewSkillPrompt(opts.crewSkills)].filter(Boolean).join('\n\n');
      const isShell = (tool: string) => /^(?:bash|powershell)$/i.test(tool);
      const blocked = (tool: string) => effectiveDisallowed.some((entry) => entry.toLowerCase() === tool.toLowerCase());
      const blockedByCommandGuard = (tool: string) => {
        const builtin = classifyClaudeBuiltinCommandGuardTool(tool);
        return builtin !== null && !activeCommandGuard.allowedTools[builtin];
      };
      const guardDenyReason = formatCommandGuardDenyReason('BDDevCrew command guard', activeCommandGuard.denyMessage);
      const canUseDenyReason = formatCommandGuardDenyReason('Blocked by BDDevCrew tool policy.', activeCommandGuard.denyMessage);
      const guardHook: HookCallback = async (input) => {
        if (input.hook_event_name !== 'PreToolUse') return {};
        const args = (input.tool_input ?? {}) as Record<string, unknown>;
        const cmd = shellCommandText(args.command);
        let decision: 'allow' | 'deny' | 'ask' | undefined;
        let reason = 'BDDevCrew command guard';
        if (blocked(input.tool_name)) {
          decision = 'deny';
        } else if (blockedByCommandGuard(input.tool_name)) {
          decision = 'deny';
          reason = guardDenyReason;
        } else if ((opts.turbo || opts.readOnlyGuard) && isShell(input.tool_name) && (!cmd || checkDangerousCommand(cmd))) {
          decision = 'ask';
        } else if (opts.readOnlyGuard && !['ExitPlanMode', 'AskUserQuestion'].includes(input.tool_name)) {
          decision = 'allow';
        }
        return decision ? { hookSpecificOutput: {
          hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason,
        } } : {};
      };
      const skillShellHook: HookCallback = async (input, _, { signal }) => {
        if (input.hook_event_name !== 'PreSkillShellCommand') return {};
        const { tool_name, tool_input, tool_use_id } = input;
        const hitGuard = blockedByCommandGuard(tool_name);
        let denied = blocked(tool_name) || hitGuard;
        if (!denied && opts.turbo && !opts.readOnlyGuard &&
          (!tool_input.command || checkDangerousCommand(tool_input.command))) {
          const result = await this.handleCanUseTool(worker, tool_name, tool_input, {
            signal, toolUseID: tool_use_id, suppressAlwaysAllowRule: true,
          });
          denied = result.behavior !== 'allow';
        }
        return denied ? { hookSpecificOutput: {
          hookEventName: 'PreSkillShellCommand', permissionDecision: 'deny', permissionDecisionReason: hitGuard ? guardDenyReason : 'BDDevCrew command guard',
        } } : {};
      };
      const env = buildClaudeSpawnEnv({
        configDir: cfg.configDir,
        isResume,
        model: opts.model,
        effort: opts.effort,
      });
      if (activeCrewMcps.length) env.ENABLE_TOOL_SEARCH = 'false';
      const isolated = opts.isSubagent === true
        ? claudeSubagentAssets(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), opts, opts.cwd)
        : undefined;
      if (isolated) env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const queryOptions: Record<string, any> = {
        cwd: opts.cwd,
        additionalDirectories: validAddDirs,
        pathToClaudeCodeExecutable: resolveClaudeBinary(cfg.cliPath),
        env,
        includePartialMessages: true,
        thinking: { type: 'adaptive', display: 'summarized' },
        systemPrompt: isolated
          ? [SUBAGENT_INSTRUCTIONS, append, ...isolated.skills].filter(Boolean).join('\n\n')
          : append
          ? { type: 'preset', preset: 'claude_code', append }
          : { type: 'preset', preset: 'claude_code' },
        tools: { type: 'preset', preset: 'claude_code' },
        ...(effectiveDisallowed.length > 0 ? { disallowedTools: effectiveDisallowed } : {}),
        ...(isolated
          ? {
              settingSources: [],
              strictMcpConfig: true,
              mcpServers: { ...isolated.mcpServers, ...crewServers },
              plugins: isolated.plugins,
              skills: isolated.nativeSkills,
            }
          : crewMcp || Object.keys(crewServers).length ? { mcpServers: { ...crewServers, ...crewMcp } } : {}),
        permissionMode: opts.permMode,
        hooks: { PreToolUse: [{ hooks: [guardHook] }], PreSkillShellCommand: [{ hooks: [skillShellHook] }] },
        ...(isResume ? { resume: sessionId } : { sessionId }),
        ...(opts.model && opts.model !== 'default' ? { model: opts.model } : {}),
        ...(opts.effort && opts.effort !== 'default' ? { effort: opts.effort } : {}),
        settings: isolated
          ? buildClaudeSubagentSettings(cfg.configDir, { model: opts.model, effort: opts.effort })
          : { showThinkingSummaries: true },
        abortController,
        stderr: (chunk: string) => {
          stderrLines.push(chunk);
          if (stderrLines.length > 40) stderrLines.shift();
        },
        canUseTool: async (
          toolName: string,
          toolInput: Record<string, unknown>,
          callbackOptions: {
            signal: AbortSignal;
            toolUseID: string;
            title?: string;
            description?: string;
            decisionReason?: string;
            suggestions?: Array<Record<string, unknown>>;
            matchedAskRule?: unknown;
            suppressAlwaysAllowRule?: boolean;
          }
        ) => {
          const toolUseID = callbackOptions.toolUseID;
          if (blocked(toolName)) {
            return { behavior: 'deny', message: 'Blocked by BDDevCrew tool policy.', toolUseID };
          }
          if (blockedByCommandGuard(toolName)) {
            return { behavior: 'deny', message: canUseDenyReason, toolUseID };
          }
          const command = shellCommandText(toolInput.command);
          const dangerous = isShell(toolName) && (!command || checkDangerousCommand(command));
          if (!worker.closed && worker.inTurn && !dangerous &&
            !['ExitPlanMode', 'AskUserQuestion'].includes(toolName) && (opts.readOnlyGuard || opts.turbo)) {
            return { behavior: 'allow', updatedInput: toolInput, toolUseID };
          }
          return this.handleCanUseTool(worker, toolName, toolInput, {
            ...callbackOptions, suppressAlwaysAllowRule: dangerous || callbackOptions.suppressAlwaysAllowRule,
          });
        },
      };

      const q = sdk.query({ prompt: inputQueue, options: queryOptions });
      worker.queryRuntime = q;
      this.workers.set(opts.tabSessionId, worker);

      // Consume stream in background loop (never call raw generator.return())
      void this.consumeWorkerStream(worker, q, stderrLines);

      // Wait for initializationResult (up to 30s) and harvest live models list
      const init = (await Promise.race([
        q.initializationResult?.(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Claude Code 초기화 시간 초과(30s)')), 30_000)),
      ])) as { models?: unknown } | undefined;
      if (init?.models) {
        const discovered = normalizeClaudeSdkModels(init.models);
        if (discovered.length > 0) {
          this.applyDiscoveredModels(discovered);
        }
      }

      return { ok: true, worker };
    } catch (err) {
      worker.closed = true;
      inputQueue.close();
      abortController.abort();
      if (this.workers.get(opts.tabSessionId) === worker) {
        this.workers.delete(opts.tabSessionId);
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleCanUseTool(
    worker: ClaudeWorkerSession,
    toolName: string,
    toolInput: Record<string, unknown>,
    callbackOptions: {
      signal: AbortSignal;
      toolUseID: string;
      title?: string;
      description?: string;
      decisionReason?: string;
      suggestions?: Array<Record<string, unknown>>;
      matchedAskRule?: unknown;
      suppressAlwaysAllowRule?: boolean;
    }
  ): Promise<Record<string, unknown>> {
    const toolUseID = callbackOptions.toolUseID;
    if (worker.closed || !worker.inTurn) {
      return { behavior: 'deny', message: '세션이 종료되었거나 활성 턴이 없습니다.', toolUseID };
    }

    // 1. ExitPlanMode -> capture proposed plan & always deny so user can review first (t3code pattern)
    if (toolName === 'ExitPlanMode') {
      const planText = typeof toolInput.plan === 'string' ? toolInput.plan : '';
      if (planText.trim()) {
        this.emit({
          type: 'plan_proposed',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          plan: planText,
        });
      }
      worker.currentPermissionMode = 'plan';
      return {
        behavior: 'deny',
        message:
          'The client captured your proposed plan. Stop here and wait for the user feedback or implementation request in a later turn.',
        toolUseID,
      };
    }

    // 2. AskUserQuestion -> interactive multi-choice question card
    if (toolName === 'AskUserQuestion') {
      const rawQuestions = Array.isArray(toolInput.questions)
        ? (toolInput.questions as Array<Record<string, unknown>>)
        : [];
      const questions: QuestionItem[] = rawQuestions.map((q, idx) => ({
        id: String(q.question || `q-${idx}`),
        header: String(q.header || `질문 ${idx + 1}`),
        question: String(q.question || ''),
        multiSelect: Boolean(q.multiSelect),
        options: Array.isArray(q.options)
          ? (q.options as Array<Record<string, unknown>>).map((o) => ({
              label: String(o.label || ''),
              description: typeof o.description === 'string' ? o.description : undefined,
            }))
          : undefined,
      }));

      const requestId = `claude-q-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
      this.emit({
        type: 'question_request',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        request: { requestId, questions },
      });

      const answers = await this.awaitWithAbort(
        (resolve) => {
          this.pendingQuestions.set(requestId, { resolve });
        },
        () => {
          this.pendingQuestions.delete(requestId);
          this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, requestId });
        },
        callbackOptions.signal
      );

      this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, requestId });
      if (!answers) {
        return { behavior: 'deny', message: '사용자가 질문을 취소했습니다.', toolUseID };
      }
      const flatAnswers: Record<string, string> = {};
      for (const [k, v] of Object.entries(answers)) {
        flatAnswers[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      }
      return {
        behavior: 'allow',
        updatedInput: { questions: toolInput.questions, answers: flatAnswers },
        toolUseID,
      };
    }

    const cleanReason = callbackOptions.decisionReason ? stripAnsi(callbackOptions.decisionReason) : '';

    // 4. Interactive permission prompt card (reuses BDDevCrew PermissionPrompt UI)
    const requestId = `claude-perm-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
    const primaryLabel =
      (typeof toolInput.command === 'string' && toolInput.command.trim()) ||
      callbackOptions.title ||
      callbackOptions.description ||
      cleanReason ||
      summarizeToolInput(toolName, toolInput);

    const options: PermissionPrompt['options'] = [
      { optionId: 'accept', name: '허용', kind: 'allow_once' },
      ...(callbackOptions.suppressAlwaysAllowRule
        ? []
        : [{ optionId: 'acceptForSession', name: '이 세션에서 항상 허용', kind: 'allow_always' }]),
      { optionId: 'decline', name: '거절', kind: 'reject_once' },
      { optionId: 'cancel', name: '거절 후 중단', kind: 'reject_always' },
    ];

    let rawInput: string | undefined;
    try {
      rawInput = safeTruncateUtf16(JSON.stringify(toolInput, null, 2), 1200);
    } catch {
      rawInput = undefined;
    }

    this.emit({
      type: 'permission_request',
      adapterId: ADAPTER_ID,
      tabSessionId: worker.tabSessionId,
      request: {
        requestId,
        toolName,
        title: callbackOptions.title || toolName,
        argsSummary: safeTruncateUtf16(primaryLabel, 180),
        rawInput,
        options,
      },
    });

    const chosen = await this.awaitWithAbort<string | null>(
      (resolve) => {
        this.pendingPermissions.set(requestId, { resolve });
      },
      () => {
        this.pendingPermissions.delete(requestId);
        this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, requestId });
      },
      callbackOptions.signal
    );

    this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, requestId });

    if (chosen === 'accept') {
      return {
        behavior: 'allow',
        updatedInput: toolInput,
        toolUseID,
        decisionClassification: 'user_temporary',
      };
    }

    if (chosen === 'acceptForSession' && !callbackOptions.suppressAlwaysAllowRule) {
      const updatedPermissions =
        Array.isArray(callbackOptions.suggestions) && callbackOptions.suggestions.length > 0
          ? callbackOptions.suggestions.map((s) => ({ ...s, destination: 'session' }))
          : [{ type: 'addRules', rules: [{ toolName }], behavior: 'allow', destination: 'session' }];
      return {
        behavior: 'allow',
        updatedInput: toolInput,
        toolUseID,
        decisionClassification: 'user_permanent',
        updatedPermissions,
      };
    }

    return {
      behavior: 'deny',
      message: chosen === 'cancel' ? '사용자가 도구 실행을 중단했습니다.' : '사용자가 도구 실행을 거절했습니다.',
      toolUseID,
      decisionClassification: 'user_reject',
      ...(chosen === 'cancel' || chosen === null ? { interrupt: true } : {}),
    };
  }

  private awaitWithAbort<T>(
    register: (resolve: (val: T | null) => void) => void,
    cleanup: () => void,
    signal: AbortSignal
  ): Promise<T | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<T | null>((resolve) => {
      let settled = false;
      const done = (val: T | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onAbort = () => {
        cleanup();
        done(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      register((val) => done(val));
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async consumeWorkerStream(worker: ClaudeWorkerSession, q: any, stderrLines: string[]): Promise<void> {
    try {
      for await (const msg of q) {
        if (worker.closed || this.workers.get(worker.tabSessionId) !== worker) break;
        this.handleSdkMessage(worker, msg as Record<string, unknown>);
      }
    } catch (err) {
      if (!worker.closed && this.workers.get(worker.tabSessionId) === worker && worker.inTurn) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const tail = stderrLines.join('').trim();
        const combined = `${rawErr}\n${tail}`;
        if (CLAUDE_AUTH_RE.test(combined)) {
          this.finishTurn(worker, 1);
          this.emitAuthRequired(worker.tabSessionId);
        } else {
          const isNoSession = tail.includes('No conversation found with session ID');
          const friendly = isNoSession
            ? '이전 Claude 세션을 찾을 수 없어 새 세션으로 시작해야 합니다.'
            : rawErr || tail.slice(-300) || 'Claude Code 프로세스가 종료되었습니다.';
          this.finishTurn(worker, 1, friendly);
        }
      }
    } finally {
      this.clearWorkerBashTails(worker);
      worker.closed = true;
      worker.inputQueue.close();
      if (this.workers.get(worker.tabSessionId) === worker) {
        this.workers.delete(worker.tabSessionId);
      }
      if (worker.inTurn) {
        this.finishTurn(worker, 0);
      }
    }
  }

  private handleSdkMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>): void {
    const type = String(msg.type || '');
    const isSubagent = msg.parent_tool_use_id != null;

    if (type === 'system') {
      this.handleSystemMessage(worker, msg);
      return;
    }

    if (type === 'rate_limit_event') {
      const info = msg.rate_limit_info;
      if (info && typeof info === 'object') {
        if (worker.modelsScope === this.syncModelsScope()) this.quota.applyStreamRateLimitEvent(info as Record<string, unknown>);
      }
      return;
    }

    if (type === 'conversation_reset') {
      worker.streamUsage = null;
      this.emit({
        type: 'usage_delta',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        used: 0,
        size: inferContextWindow(worker.model, worker.reportedContextWindows),
      });
      return;
    }

    if (worker.inTurn && (type === 'stream_event' || type === 'assistant') && typeof msg.uuid === 'string') {
      const frame = type + ':' + msg.uuid;
      if (worker.seenFrames.has(frame)) return;
      worker.seenFrames.add(frame);
    }

    if (type === 'stream_event' && !isSubagent && worker.inTurn) {
      this.handleStreamEvent(worker, msg.event as Record<string, unknown> | undefined);
      return;
    }

    if (type === 'assistant') {
      this.handleAssistantMessage(worker, msg, isSubagent);
      return;
    }

    if (type === 'user') {
      this.handleUserMessage(worker, msg);
      return;
    }

    if (type === 'result') {
      this.handleResultMessage(worker, msg);
    }
  }

  private handleSystemMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>): void {
    const subtype = String(msg.subtype || '');
    if (subtype === 'init') {
      const sid = typeof msg.session_id === 'string' && msg.session_id ? msg.session_id : worker.sessionId;
      worker.sessionId = sid;
      if (typeof msg.permissionMode === 'string') {
        worker.currentPermissionMode = msg.permissionMode;
      }
      const model = typeof msg.model === 'string' && msg.model ? msg.model : undefined;
      if (model) worker.model = model;
      this.emit({
        type: 'session_init',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        agyConversationId: sid,
        model,
      });
      return;
    }

    if (subtype === 'status') {
      const status = msg.status;
      if (typeof msg.permissionMode === 'string') {
        worker.currentPermissionMode = msg.permissionMode;
      }
      if (status === 'compacting') {
        this.emit({
          type: 'focus_update', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined,
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          focus: '컨텍스트 자동 압축 중…',
        });
      }
      return;
    }

    if (subtype === 'compact_boundary') {
      worker.streamUsage = null;
      const meta = msg.compact_metadata as Record<string, unknown> | undefined;
      const postTokens = typeof meta?.post_tokens === 'number' ? meta.post_tokens : 0;
      if (postTokens > 0) {
        this.emit({
          type: 'usage_delta',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          used: postTokens,
          size: inferContextWindow(worker.model, worker.reportedContextWindows),
        });
      }
      this.emit({
        type: 'notice',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        level: 'info',
        text: '컨텍스트가 압축되었습니다.',
      });
      return;
    }

    if (subtype === 'task_progress' || subtype === 'task_notification') {
      const id = String(msg.task_id || '');
      const previous = worker.subagents.get(id);
      if (previous && !(subtype === 'task_progress' && previous.status !== 'running')) {
        const status = subtype === 'task_progress' ? 'running' : msg.status === 'completed' ? 'done' : msg.status === 'failed' ? 'error' : 'stopped';
        const activity = typeof msg.summary === 'string' ? msg.summary : typeof msg.last_tool_name === 'string' ? msg.last_tool_name : previous.activity;
        const agent: SubagentActivity = { ...previous, status, activity: activity?.slice(0, 500), updatedAt: Date.now() };
        worker.subagents.set(id, agent);
        if (agent.toolUseId) worker.subagents.set(agent.toolUseId, agent);
        this.emit({ type: 'subagent_update', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined, adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, agent });
      }
      if (subtype === 'task_progress') return;
    }

    if (subtype === 'task_started') {
      const taskType = String(msg.task_type || '');
      const taskId = String(msg.task_id || '');
      const toolUseId = typeof msg.tool_use_id === 'string' ? msg.tool_use_id : '';
      const desc = typeof msg.description === 'string' ? msg.description : '';
      if ((taskType === 'local_agent' || taskType === 'remote_agent') && taskId && msg.ambient !== true) {
        const previous = toolUseId ? worker.subagents.get(toolUseId) : undefined;
        const agent: SubagentActivity = { id: previous?.id || taskId, toolUseId: toolUseId || undefined,
          name: typeof msg.subagent_type === 'string' ? msg.subagent_type.slice(0, 100) : previous?.name || '서브에이전트',
          description: desc.slice(0, 240) || previous?.description || '서브에이전트 작업',
          status: 'running', activity: '작업 실행 중', startedAt: previous?.startedAt || Date.now(), updatedAt: Date.now() };
        worker.subagents.set(taskId, agent);
        if (toolUseId) worker.subagents.set(toolUseId, agent);
        this.emit({ type: 'subagent_update', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined, adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, agent });
      }
      if (taskType === 'local_bash' && msg.is_backgrounded !== true && taskId && toolUseId) {
        this.startBashOutputTail(worker, taskId, toolUseId);
      } else if (desc) {
        this.emit({
          type: 'focus_update', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined,
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          focus: `서브에이전트 작업 중: ${safeTruncateUtf16(desc, 48)}`,
        });
      }
      return;
    }

    if (subtype === 'task_notification') {
      const taskId = String(msg.task_id || '');
      const tail = worker.activeBashTails.get(taskId);
      if (tail) {
        clearInterval(tail.timer);
        worker.activeBashTails.delete(taskId);
      }
      return;
    }

    if (subtype === 'api_retry') {
      const attempt = Number(msg.attempt || 1);
      const max = Number(msg.max_retries || 3);
      this.emit({
        type: 'focus_update', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined,
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        focus: `API 일시 오류 재시도 중 (${attempt}/${max})…`,
      });
      return;
    }

    if (subtype === 'session_title_changed' && typeof msg.title === 'string' && msg.title.trim()) {
      this.emit({
        type: 'session_title',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        title: msg.title.trim(),
      });
      return;
    }

    if (subtype === 'informational' || subtype === 'model_refusal_fallback') {
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (content) worker.noticeTexts.add(content);
      const level = String(msg.level || 'info');
      if (content && level !== 'info' && !(level === 'notice' && content.startsWith('Stop says: ') && msg.prevent_continuation !== true)) {
        this.emit({
          type: 'notice',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          level: level === 'error' ? 'error' : 'warn',
          text: content,
        });
      }
    }
  }

  /**
   * Ported from t3code `ClaudeTaskOutputTail.ts`: macOS Claude CLI writes live Bash output
   * under `/tmp/claude-<uid>/<project>/<sessionId>/tasks/<taskId>.output` (ignoring launchd TMPDIR).
   */
  private startBashOutputTail(worker: ClaudeWorkerSession, taskId: string, toolId: string): void {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const baseTmp = process.env.CLAUDE_CODE_TMPDIR || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
    const projSlug = worker.cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const outPath = path.join(baseTmp, `claude-${uid}`, projSlug, worker.sessionId, 'tasks', `${taskId}.output`);

    const entry = {
      offset: 0,
      toolId,
      timer: setInterval(() => {
        try {
          if (!fs.existsSync(outPath)) return;
          const st = fs.statSync(outPath);
          if (st.size <= entry.offset) return;
          const toRead = Math.min(st.size - entry.offset, 32_768);
          const buf = Buffer.alloc(toRead);
          const fd = fs.openSync(outPath, 'r');
          fs.readSync(fd, buf, 0, toRead, entry.offset);
          fs.closeSync(fd);
          entry.offset += toRead;
          const chunk = buf.toString('utf8');
          if (chunk) {
            this.emit({
              type: 'tool_delta',
              adapterId: ADAPTER_ID,
              tabSessionId: worker.tabSessionId,
              toolId: entry.toolId,
              delta: chunk,
            });
          }
        } catch {
          // ignore transient file read errors
        }
      }, 250),
    };
    worker.activeBashTails.set(taskId, entry);
  }

  private clearWorkerBashTails(worker: ClaudeWorkerSession): void {
    for (const tail of worker.activeBashTails.values()) {
      clearInterval(tail.timer);
    }
    worker.activeBashTails.clear();
  }

  private handleStreamEvent(worker: ClaudeWorkerSession, ev?: Record<string, unknown>): void {
    if (!ev) return;
    const evType = String(ev.type || '');

    if (evType === 'message_start') {
      const m = ev.message as Record<string, unknown> | undefined;
      const id = typeof m?.id === 'string' ? m.id : '';
      worker.streamResponse = this.response(worker, id || undefined);
      worker.blockOffsets.clear();
      const u = m?.usage as Record<string, unknown> | undefined;
      if (u) {
        const inp = Number(u.input_tokens || 0);
        const cw = Number(u.cache_creation_input_tokens || 0);
        const cr = Number(u.cache_read_input_tokens || 0);
        const out = Number(u.output_tokens || 0);
        const newCtx = inp + cw + cr;
        if (worker.pendingToolNames.length > 0) {
          const delta = worker.lastMeasuredContext > 0 ? Math.max(0, newCtx - worker.lastMeasuredContext) : 0;
          const perTool = Math.round(delta / worker.pendingToolNames.length);
          for (const tName of worker.pendingToolNames) {
            const cur = worker.toolDeltaMap.get(tName) || { count: 0, deltaTokens: 0 };
            cur.count += 1;
            cur.deltaTokens += perTool;
            worker.toolDeltaMap.set(tName, cur);
          }
          worker.pendingToolNames = [];
        }
        if (newCtx > 0) worker.lastMeasuredContext = newCtx;
        worker.streamUsage = {
          inputTokens: inp,
          cacheCreationTokens: cw,
          cacheReadTokens: cr,
          outputTokens: out,
          requestedAt: Date.now(),
        };
        this.emitContextUsage(worker);
      }
      return;
    }

    if (evType === 'message_delta') {
      const u = ev.usage as Record<string, unknown> | undefined;
      if (u && worker.streamUsage) {
        if (typeof u.input_tokens === 'number') worker.streamUsage.inputTokens = u.input_tokens;
        if (typeof u.cache_creation_input_tokens === 'number') {
          worker.streamUsage.cacheCreationTokens = u.cache_creation_input_tokens;
        }
        if (typeof u.cache_read_input_tokens === 'number') {
          worker.streamUsage.cacheReadTokens = u.cache_read_input_tokens;
        }
        if (typeof u.output_tokens === 'number') worker.streamUsage.outputTokens = u.output_tokens;
        this.emitContextUsage(worker);
      }
      return;
    }

    if (evType === 'message_stop') {
      this.closeResponseBlocks(worker, worker.streamResponse);
      // Keep the response map for late final envelopes, not the active stream.
      worker.streamResponse = undefined;
      worker.blockOffsets.clear();
      return;
    }
    if (evType !== 'content_block_start' && evType !== 'content_block_delta' && evType !== 'content_block_stop') return;
    const index = typeof ev.index === 'number' ? ev.index : 0;
    const response = worker.streamResponse ??= this.response(worker);
    if (evType === 'content_block_start') {
      const block = ev.content_block as Record<string, unknown> | undefined;
      if (!block) return;
      const slot = response.stream(index, block.type);
      const value = claudeTextBlock(block);
      worker.blockOffsets.set(index, value?.text.length ?? 0);
      if (value && slot.kind === value.kind) this.emitBlock(worker, value.kind, slot, value.text, 0);
      response.reconcileStream(slot);
    } else if (evType === 'content_block_delta') {
      const delta = ev.delta as Record<string, unknown> | undefined;
      const kind = delta?.type === 'text_delta' ? 'text' : delta?.type === 'thinking_delta' ? 'thinking' : undefined;
      if (!kind || typeof delta?.[kind] !== 'string') return;
      const slot = response.stream(index, kind);
      if (slot.kind !== kind) return;
      const text = delta[kind];
      const offset = worker.blockOffsets.get(index) ?? 0;
      worker.blockOffsets.set(index, offset + text.length);
      this.emitBlock(worker, kind, slot, text, offset);
      response.reconcileStream(slot);
    } else if (evType === 'content_block_stop') {
      this.closeResponseBlocks(worker, response, index);
      const slot = response.get(index);
      if (slot?.kind === 'text') this.textCoalescer.complete(worker.currentTurnId, slot.id);
      if (slot?.kind === 'thinking') this.thinkingCoalescer.complete(worker.currentTurnId, slot.id);
    }
  }

  private closeResponseBlocks(worker: ClaudeWorkerSession, response?: ClaudeResponse, index?: number): void {
    for (const { slot, kind, text } of response?.close(index) ?? []) {
      this.emitBlock(worker, kind, slot, text, 0, true);
    }
  }

  private response(worker: ClaudeWorkerSession, id?: string): ClaudeResponse {
    const key = id || '<unidentified>';
    let response = worker.responses.get(key);
    if (!response) worker.responses.set(key, response = new ClaudeResponse(key));
    return response;
  }

  private emitBlock(worker: ClaudeWorkerSession, kind: 'text' | 'thinking', slot: { id: string; text: string },
    text: string, offset: number, completed = false): void {
    const delta = advanceClaudeBlock(slot, text, offset);
    if (kind === 'text' && delta) worker.emittedAnyAssistantText = true;
    const coalescer = kind === 'text' ? this.textCoalescer : this.thinkingCoalescer;
    if (completed) coalescer.complete(worker.currentTurnId, slot.id, delta, slot.text.length);
    else if (delta) coalescer.append(worker.currentTurnId, slot.id, delta, slot.text.length);
  }

  private handleAssistantMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>, isSubagent: boolean): void {
    const inner = msg.message as Record<string, unknown> | undefined;
    if (!inner) return;
    const model = typeof inner.model === 'string' ? inner.model : '';
    // Skip `<synthetic>` CLI placeholder messages for model/usage tracking
    if (model && model !== '<synthetic>' && !isSubagent) {
      worker.model = model;
    }

    const content = Array.isArray(inner.content) ? (inner.content as Array<Record<string, unknown>>) : [];
    const response = !isSubagent && worker.inTurn && model !== '<synthetic>'
      ? (typeof inner.id === 'string' && inner.id ? this.response(worker, inner.id)
        : worker.streamResponse ?? this.response(worker, typeof msg.uuid === 'string' ? msg.uuid : undefined)) : undefined;
    const slots = response?.confirm(content);

    content.forEach((b, idx) => {
      const value = claudeTextBlock(b);
      const slot = slots?.[idx];
      if (value && slot) {
        this.emitBlock(worker, value.kind, slot, value.text, 0, true);
      } else if (b.type === 'tool_use') {
        const toolId = String(b.id || `tc-${Date.now()}-${idx}`);
        const name = String(b.name || 'tool');
        const input = b.input;

        // TodoWrite -> steps_update checklist
        if (name === 'TodoWrite' && !isSubagent && input && typeof input === 'object') {
          const todos = (input as Record<string, unknown>).todos;
          if (Array.isArray(todos)) {
            const steps: ChatStepItem[] = todos.map((t) => {
              const obj = t as Record<string, unknown>;
              const st = String(obj.status || 'pending');
              return {
                title: String(obj.content || obj.title || ''),
                status: st === 'completed' ? 'done' : st === 'in_progress' ? 'in_progress' : 'pending',
              };
            });
            this.emit({
              type: 'steps_update', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined,
              adapterId: ADAPTER_ID,
              tabSessionId: worker.tabSessionId,
              steps,
            });
          }
          return;
        }

        if (!worker.emittedToolIds.has(toolId)) {
          worker.emittedToolIds.add(toolId);
          const agent = delegationActivity(toolId, name, input);
          if (agent) {
            worker.subagents.set(toolId, agent);
            this.emit({ type: 'subagent_update', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined, adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, agent });
          }
          worker.pendingToolNames.push(isSubagent ? `sub:${name}` : name);
          this.textCoalescer.flushTurn(worker.currentTurnId);
          this.thinkingCoalescer.flushTurn(worker.currentTurnId);
          const item: ToolCallItem = {
            id: toolId,
            name: isSubagent ? `sub:${name}` : name,
            kind: inferToolKind(name),
            argsSummary: summarizeToolInput(name, input),
            parentToolUseId: typeof msg.parent_tool_use_id === 'string' ? msg.parent_tool_use_id : undefined,
            status: 'running',
            startedAt: Date.now(),
          };
          this.emit({
            type: 'tool_use', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined,
            adapterId: ADAPTER_ID,
            tabSessionId: worker.tabSessionId,
            tool: item,
          });
        }
      }
    });
  }

  private handleUserMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>): void {
    const inner = msg.message as Record<string, unknown> | undefined;
    const content = Array.isArray(inner?.content) ? (inner.content as Array<Record<string, unknown>>) : [];
    const results = content.filter((b) => b.type === 'tool_result' && typeof b.tool_use_id === 'string');

    for (const r of results) {
      const toolId = String(r.tool_use_id);
      const output = formatStructuredToolResult(results.length === 1 ? msg.tool_use_result : undefined, r.content);
      const previous = worker.subagents.get(toolId);
      if (previous) {
        const result = results.length === 1 ? msg.tool_use_result : undefined;
        const reported = result && typeof result === 'object' && 'status' in result ? result.status : undefined;
        const status = r.is_error === true ? 'error' : reported === 'completed' ? 'done' : previous.status;
        const agent: SubagentActivity = { ...previous, status, updatedAt: Date.now(),
          activity: r.is_error === true ? '실행 요청 실패' : reported === 'completed' ? '작업 완료' : '호출 응답 수신. 작업 상태는 후속 이벤트로 확인합니다.' };
        worker.subagents.set(toolId, agent);
        this.emit({ type: 'subagent_update', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined, adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, agent });
      }
      this.emit({
        type: 'tool_result', providerTurnId: worker.inTurn ? worker.providerTurnId : undefined,
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        toolId,
        output: safeTruncateUtf16(output, 1200),
        isError: r.is_error === true,
      });
    }
  }

  private handleResultMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>): void {
    // Ignore background task-notification lifecycle empty results (t3code gotcha)
    const origin = msg.origin as Record<string, unknown> | undefined;
    if (origin?.kind === 'task-notification' && Number(msg.num_turns || 0) === 0 && msg.is_error !== true) {
      return;
    }

    worker.hasCommittedTurn = true;
    this.closeResponseBlocks(worker, worker.streamResponse);
    this.textCoalescer.flushTurn(worker.currentTurnId);
    this.thinkingCoalescer.flushTurn(worker.currentTurnId);
    this.clearWorkerBashTails(worker);

    // Harvest dynamic context windows from result.modelUsage
    const modelUsage = msg.modelUsage as Record<string, Record<string, unknown>> | undefined;
    if (modelUsage && typeof modelUsage === 'object') {
      for (const [mName, mData] of Object.entries(modelUsage)) {
        if (typeof mData?.contextWindow === 'number' && mData.contextWindow > 0) {
          worker.reportedContextWindows.set(mName, mData.contextWindow);
        }
      }
    }

    const usage = msg.usage as Record<string, unknown> | undefined;
    if (usage) {
      const inp = Number(usage.input_tokens || 0);
      const cw = Number(usage.cache_creation_input_tokens || 0);
      const cr = Number(usage.cache_read_input_tokens || 0);
      const out = Number(usage.output_tokens || 0);
      worker.invocations += Number(msg.num_turns || 1);
      worker.sessionCumulative += inp + cw + out;
      worker.totalInputForCache += inp + cw;
      worker.totalInputTokens += inp;
      worker.totalOutputTokens += out;
      worker.totalCacheRead += cr;
      worker.totalCacheWrite += cw;
      const prevCtx = worker.lastMeasuredContext;
      const latestCtx = worker.streamUsage
        ? worker.streamUsage.inputTokens +
          worker.streamUsage.cacheCreationTokens +
          worker.streamUsage.cacheReadTokens +
          worker.streamUsage.outputTokens
        : inp + cw + cr + out;
      if (worker.pendingToolNames.length > 0) {
        const delta = prevCtx > 0 ? Math.max(0, latestCtx - prevCtx) : 0;
        const perTool = Math.round(delta / worker.pendingToolNames.length);
        for (const tName of worker.pendingToolNames) {
          const cur = worker.toolDeltaMap.get(tName) || { count: 0, deltaTokens: 0 };
          cur.count += 1;
          cur.deltaTokens += perTool;
          worker.toolDeltaMap.set(tName, cur);
        }
        worker.pendingToolNames = [];
      }
      if (latestCtx > 0) worker.lastMeasuredContext = latestCtx;

      const ctxWin = inferContextWindow(worker.model, worker.reportedContextWindows);
      const denom = inp + cw + cr;
      const hitPct = denom > 0 ? Number(((cr / denom) * 100).toFixed(1)) : 0;
      const overallDenom = worker.totalInputForCache + worker.totalCacheRead;
      const elapsedSec = worker.turnStartedAt > 0 ? (Date.now() - worker.turnStartedAt) / 1000 : 0;
      const tokPerSec = out > 0 && elapsedSec >= 0.2 ? Number((out / elapsedSec).toFixed(1)) : null;

      const compacted = prevCtx > 20_000 && latestCtx > 0 && latestCtx < prevCtx * 0.65;
      const cacheMiss = worker.invocations > 1 && latestCtx > 5000 && hitPct < 20;
      worker.recentTurns = [
        {
          invocation: worker.invocations,
          contextAtCall: latestCtx,
          cacheHitPct: hitPct,
          outputTokens: out,
          tokPerSec,
          compacted,
          cacheMiss,
        },
        ...worker.recentTurns,
      ].slice(0, 20);

      const totalToolDelta = Array.from(worker.toolDeltaMap.values()).reduce((sum, x) => sum + x.deltaTokens, 0);
      const toolDeltas: ToolDeltaSummary[] = Array.from(worker.toolDeltaMap.entries())
        .map(([name, v]) => ({
          name,
          count: v.count,
          deltaTokens: v.deltaTokens,
          sharePct: totalToolDelta > 0 ? Math.round((v.deltaTokens / totalToolDelta) * 100) : 0,
        }))
        .sort((a, b) => b.deltaTokens - a.deltaTokens || b.count - a.count);

      const qSnap = this.quota.getCachedSnapshot();
      const metrics: SessionMetrics = {
        conversationId: worker.sessionId,
        model: worker.model || 'claude',
        invocations: worker.invocations,
        currentContext: latestCtx,
        contextWindow: ctxWin,
        usedPct: ctxWin > 0 ? Number(((latestCtx / ctxWin) * 100).toFixed(1)) : 0,
        lastCacheRead: cr,
        lastInputTokens: inp + cw,
        lastCacheHitPct: hitPct,
        lastCallAt: Date.now(),
        lastTurnTokens: inp + cw + out,
        lastTurnCalls: Number(msg.num_turns || 1),
        lastTurnOutput: out,
        tokPerSec,
        sessionCumulative: worker.sessionCumulative,
        overallCacheHitPct: overallDenom > 0 ? Number(((worker.totalCacheRead / overallDenom) * 100).toFixed(1)) : 0,
        totalInputTokens: worker.totalInputTokens,
        totalOutputTokens: worker.totalOutputTokens,
        totalCacheRead: worker.totalCacheRead,
        totalCacheWrite: worker.totalCacheWrite,
        lastCacheWrite: cw,
        toolDeltas,
        recentTurns: worker.recentTurns,
        quotaBuckets: qSnap.buckets,
        quotaUpdatedAt: qSnap.updatedAt,
      };
      this.emit({ type: 'metrics', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, metrics });
    }

    const isError = msg.is_error === true || (typeof msg.subtype === 'string' && msg.subtype !== 'success');
    const resultText = typeof msg.result === 'string' ? msg.result.trim() : '';
    const errors = Array.isArray(msg.errors)
      ? (msg.errors as unknown[]).map(String).filter((e) => !e.startsWith('[ede_diagnostic]'))
      : [];

    if (!isError && !worker.emittedAnyAssistantText && resultText && !worker.noticeTexts.has(resultText)) {
      worker.emittedAnyAssistantText = true;
      this.emit({ type: 'text_delta', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, providerTurnId: worker.providerTurnId,
        blockId: 'claude-result:text', endOffset: resultText.length, delta: resultText });
    }

    const errText = isError
      ? errors.join('\n') || resultText || `Claude 종료 (${String(msg.subtype || msg.terminal_reason || 'error')})`
      : undefined;

    this.finishTurn(worker, isError ? 1 : 0, errText);
  }

  private emitContextUsage(worker: ClaudeWorkerSession): void {
    const u = worker.streamUsage;
    if (!u) return;
    const totalInput = u.inputTokens + u.cacheCreationTokens + u.cacheReadTokens;
    if (totalInput <= 0) return;
    const used = totalInput + u.outputTokens;
    const size = inferContextWindow(worker.model, worker.reportedContextWindows);
    this.emit({ type: 'usage_delta', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, used, size });
  }

  private finishTurn(worker: ClaudeWorkerSession, exitCode: number, error?: string): void {
    if (!worker.inTurn) return;
    this.closeResponseBlocks(worker, worker.streamResponse);
    this.textCoalescer.flushTurn(worker.currentTurnId);
    this.thinkingCoalescer.flushTurn(worker.currentTurnId);
    worker.inTurn = false;
    this.emit({
      type: 'done',
      providerTurnId: worker.inTurn ? worker.providerTurnId : undefined,
      adapterId: ADAPTER_ID,
      tabSessionId: worker.tabSessionId,
      exitCode,
      error,
    });
  }

  closeWorker(tabSessionId: string): void {
    const w = this.workers.get(tabSessionId);
    if (!w) return;
    w.closed = true;
    this.workers.delete(tabSessionId);
    this.clearWorkerBashTails(w);
    w.inputQueue.close();
    w.abortController.abort();
    try {
      w.queryRuntime?.close?.();
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.cancelCliLogin();
    for (const sid of [...this.workers.keys()]) {
      this.closeWorker(sid);
    }
    for (const p of this.pendingPermissions.values()) p.resolve(null);
    this.pendingPermissions.clear();
    for (const q of this.pendingQuestions.values()) q.resolve(null);
    this.pendingQuestions.clear();
    this.textCoalescer.dispose();
    this.thinkingCoalescer.dispose();
  }
}
