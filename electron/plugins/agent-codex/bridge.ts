import { checkDangerousCommand, crewSkillPrompt, shellCommandText } from '../dangerousCommandGuard';
import {
  DEFAULT_COMMAND_GUARD_CONFIG,
  formatCommandGuardDenyReason,
  getBlockedCommandGuardTools,
  resolveActiveCommandGuard,
  type ActiveCommandGuardPolicy,
} from '../../../src/shared/commandGuard';
import { delegationActivity } from '../../../src/shared/subagentActivity';
import { allowsSubagentAsset, asRecord, isolationKey, SUBAGENT_INSTRUCTIONS, subagentSkillInstructions } from '../subagentIsolation';
import { hasA2uiPromptPrefix } from '../../../src/shared/a2ui';
import { canonicalSessionCwd } from '../sessionCwd';
import { readCodexSessionActivity, resolveCodexProfileRollout } from './projectCatalog';
import { readCodexRolloutMetrics } from './rolloutMetrics';
import type { AgentModelCatalog } from '../../../src/shared/agentProtocol';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentEvent,
  ChatBlock,
  ChatMessage,
  ChatMode,
  ChatStepItem,
  PermissionPrompt,
  QuestionItem,
  SessionMetrics,
  SessionSummary,
  ToolCallItem,
  ToolDeltaSummary,
  TurnHistoryItem,
} from '../../../src/shared/types';
import {
  type AgentModelOption,
  type AgentSendPromptRequest,
  safeTruncateUtf16,
} from '../../../src/shared/agentProtocol';
import { FALLBACK_CODEX_MODELS, type CodexPluginConfig } from '../../../src/plugins/agent-codex/types';
import { TextDeltaCoalescer } from '../agent-core/textDeltaCoalescer';
import { AgentMessageStreamGuard } from './agentMessageStreamGuard';
import type { CodexQuotaService } from './quota';
import {
  buildCodexSpawnEnv,
  CodexAppServerClient,
  CodexRpcError,
  detectCodexCliVersion,
  resolveCodexBinary,
  resolveCodexHome,
} from './rpcClient';

const ADAPTER_ID = 'agent-codex';
const CODEX_AUTH_RE = /authentication required|not logged in|please log in|sign in|unauthorized|missing.*token|auth.*expired/i;
const CODEX_AUTH_METHODS = [
  { id: 'codex-login', label: 'ChatGPT · OpenAI 계정으로 Codex CLI 로그인', description: '브라우저에서 공식 `codex login` 완료' },
];

const CODEX_THREAD_CONFIG: Record<string, unknown> = {
  'tools.update_plan.enabled': true,
  mcp_optional_startup_grace_ms: 10_000,
  'features.concurrent_reasoning_summaries': true,
  'features.multi_agent': false,
  'features.collab': false,
};

interface CodexPolicyMapping {
  approvalPolicy: unknown;
  approvalsReviewer: string;
  sandbox: string;
  sandboxPolicy: Record<string, unknown>;
}

function mapChatModeToCodexPolicies(mode: ChatMode, cwd: string, addDirs?: string[]): CodexPolicyMapping {
  const writableRoots = [cwd, ...(addDirs || []).filter((d) => d && fs.existsSync(d))];
  switch (mode) {
    case 'turbo':
      return {
        // Route untrusted commands through the host instead of bypassing approval.
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
      };
    case 'auto':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots },
      };
    case 'accept-edits':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots },
      };
    case 'plan':
    case 'strict':
    default:
      return {
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly' },
      };
  }
}

interface RawFileChange {
  path?: string;
  diff?: string;
  kind?: { type?: string; move_path?: string | null };
}

/**
 * Ported from t3code `CodexAdapterV2.ts:184-210`:
 * For `add` and `delete` fileChanges, Codex sends raw file content rather than unified diff.
 */
function formatFileChangesPreview(changes: RawFileChange[]): string {
  const chunks: string[] = [];
  for (const ch of changes) {
    const filePath = ch.path || 'unknown';
    const kindType = ch.kind?.type || 'update';
    const raw = ch.diff || '';
    if (kindType === 'add' && raw && !raw.startsWith('---') && !raw.startsWith('diff --git')) {
      const lines = raw.split('\n');
      chunks.push(
        `diff --git a/${filePath} b/${filePath}\n--- /dev/null\n+++ b/${filePath}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join('\n')}`
      );
    } else if (kindType === 'delete' && raw && !raw.startsWith('---') && !raw.startsWith('diff --git')) {
      const lines = raw.split('\n');
      chunks.push(
        `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ /dev/null\n@@ -1,${lines.length} +0,0 @@\n${lines.map((l) => `-${l}`).join('\n')}`
      );
    } else {
      chunks.push(raw ? `${filePath} (${kindType})\n${raw}` : `${filePath} (${kindType})`);
    }
  }
  return safeTruncateUtf16(chunks.join('\n\n'), 1500);
}

interface TokenBaseline {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

interface ActiveThreadState {
  isolationKey?: string;
  tabSessionId: string;
  threadId: string;
  cwd: string;
  mode: ChatMode;
  model: string;
  activeTurnId: string | null;
  pendingTurnStart: boolean;
  interrupting: boolean;
  turnCompletedWaiters: Array<() => void>;
  overloadRetries: number;
  emittedFinalTexts: Set<string>;
  messageGuard: AgentMessageStreamGuard;
  activeToolIds: Set<string>;
  fileChangeCache: Map<string, RawFileChange[]>; // itemId -> changes (needed by requestApproval!)
  sessionAllowance: Set<string>;
  readOnlyGuard?: boolean;
  commandGuard?: ActiveCommandGuardPolicy;
  bashBlocked: boolean;
  editBlocked: boolean;
  writeBlocked: boolean;
  crewMcpNames: Set<string>;
  retryPolicies?: Pick<CodexPolicyMapping, 'approvalPolicy' | 'approvalsReviewer' | 'sandboxPolicy'>;
  latestErrorText: string | null;
  tokenBaseline: TokenBaseline | null;
  invocations: number;
  sessionCumulative: number;
  totalInputForCache: number;
  totalOutputTokens: number;
  totalCacheRead: number;
  contextWindow: number;
  lastContextUsed: number;
  pendingToolNames: string[];
  toolDeltaMap: Map<string, { count: number; deltaTokens: number }>;
  recentTurns: TurnHistoryItem[];
  turnStartedAt: number;
}

interface PendingPermission {
  resolve: (optionId: string | null) => void;
}

interface PendingQuestion {
  resolve: (answers: Record<string, string | string[]> | null) => void;
}

/**
 * Clean Pure-TS L2 harness bridge for OpenAI Codex (`codex app-server --stdio`).
 * Ported from t3code `CodexAdapterV2` + `CodexTurnTokenUsage` + `CodexMcpElicitation`
 * with ZERO Effect-TS and ZERO T3 telemetry/cloud calls.
 */
export class CodexPluginBridge {
  private readonly getConfig: () => Readonly<CodexPluginConfig>;
  private readonly emit: (ev: AgentEvent) => void;
  private quota: CodexQuotaService | null = null;

  private client: CodexAppServerClient | null = null;
  private clientConfigKey = '';
  private cachedSummarySetting: string | null = null;
  private cachedDefaultModel: string | null = null;
  private cachedVersion: string | null = null;
  private modelsScope = '';
  private cachedModels: { items: AgentModelOption[]; fetchedAt: number } | null = null;
  private activeLoginProc: ChildProcess | null = null;
  private activeLoginPromise: Promise<{ ok: boolean; error?: string }> | null = null;

  private readonly tabToThread = new Map<string, ActiveThreadState>();
  private readonly threadToTab = new Map<string, string>();
  private readonly closedThreadWaiters = new Map<string, Array<() => void>>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly textCoalescer: TextDeltaCoalescer;
  private readonly thinkingCoalescer: TextDeltaCoalescer;

  constructor(opts: {
    getConfig: () => Readonly<CodexPluginConfig>;
    emit: (ev: AgentEvent) => void;
  }) {
    this.getConfig = opts.getConfig;
    this.emit = opts.emit;

    this.textCoalescer = new TextDeltaCoalescer({
      flushIntervalMs: 50,
      onFlush: ({ turnId, delta }) => {
        const tabSessionId = turnId.split('::')[0];
        if (tabSessionId && delta) {
          this.emit({ type: 'text_delta', adapterId: ADAPTER_ID, tabSessionId, delta });
        }
      },
    });
    this.thinkingCoalescer = new TextDeltaCoalescer({
      flushIntervalMs: 50,
      onFlush: ({ turnId, delta }) => {
        const tabSessionId = turnId.split('::')[0];
        if (tabSessionId && delta) {
          this.emit({ type: 'thinking_delta', adapterId: ADAPTER_ID, tabSessionId, delta });
        }
      },
    });
  }

  attachQuotaService(quota: CodexQuotaService): void {
    this.quota = quota;
  }

  private emitAuthRequired(tabSessionId: string): void {
    this.emit({
      type: 'auth_required',
      adapterId: ADAPTER_ID,
      tabSessionId,
      title: 'Codex CLI 로그인 필요',
      mode: 'acp',
      message:
        '로컬 Codex CLI 로그인이 필요합니다. 아래 버튼을 누르면 브라우저에서 공식 `codex login`을 바로 완료할 수 있습니다.',
      methods: CODEX_AUTH_METHODS,
    });
  }

  async startCliLogin(): Promise<{ ok: boolean; error?: string }> {
    if (this.activeLoginPromise) return this.activeLoginPromise;

    const cfg = this.getConfig();
    const bin = resolveCodexBinary(cfg.cliPath);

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
        proc = spawn(bin, ['login'], {
          cwd: os.homedir(),
          env: buildCodexSpawnEnv({ codexHome: cfg.codexHome }),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({
          ok: false,
          error:
            err instanceof Error && /ENOENT/i.test(err.message)
              ? 'Codex CLI(`codex`)가 설치되어 있지 않습니다. `npm install -g @openai/codex` 또는 ChatGPT 앱 설치 후 다시 시도해 주세요.'
              : err instanceof Error
                ? err.message
                : 'codex login 실행에 실패했습니다.',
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
          ? 'Codex CLI(`codex`)가 설치되어 있지 않습니다. `npm install -g @openai/codex` 또는 ChatGPT 앱 설치 후 다시 시도해 주세요.'
          : err.message;
        finish({ ok: false, error: msg });
      });
      proc.on('close', (code) => {
        if (code === 0) {
          this.cachedVersion = null;
          this.cachedModels = null;
          this.client?.dispose();
          this.client = null;
          void this.quota?.fetchLiveQuota(true);
          this.emit({ type: 'auth_cleared', adapterId: ADAPTER_ID, tabSessionId: '' });
          finish({ ok: true });
        } else {
          const cleanErr = errBuf.trim().split('\n').slice(-2).join(' ');
          finish({ ok: false, error: cleanErr || `Codex CLI 로그인이 완료되지 않았습니다 (code ${code ?? 1}).` });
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

  getClient(): CodexAppServerClient {
    const cfg = this.getConfig();
    const key = `${cfg.cliPath || ''}\0${cfg.codexHome || ''}`;
    if (this.client && this.clientConfigKey === key) {
      return this.client;
    }
    this.client?.dispose();
    this.clientConfigKey = key;
    this.cachedSummarySetting = null;
    this.cachedDefaultModel = null;
    this.client = new CodexAppServerClient({
      cliPath: cfg.cliPath || undefined,
      codexHome: cfg.codexHome || undefined,
      onNotification: (method, params) => {
        const active = this.getConfig();
        if (key === `${active.cliPath || ''}\0${active.codexHome || ''}`) this.handleNotification(method, params);
      },
      onServerRequest: (method, params, reqId, signal) =>
        this.handleServerRequest(method, params, reqId, signal),
      onUnexpectedClose: (reason) => {
        for (const state of this.tabToThread.values()) {
          if (state.activeTurnId || state.pendingTurnStart) {
            state.activeTurnId = null;
            state.pendingTurnStart = false;
            state.interrupting = false;
            this.flushTurnCompletedWaiters(state);
            this.emit({
              type: 'done',
              adapterId: ADAPTER_ID,
              tabSessionId: state.tabSessionId,
              exitCode: 1,
              error: reason,
            });
          }
        }
      },
    });
    return this.client;
  }

  private syncModelsScope(): string {
    const cfg = this.getConfig();
    const scope = JSON.stringify([resolveCodexHome(cfg.codexHome), cfg.cliPath || '']);
    if (scope !== this.modelsScope) {
      this.modelsScope = scope;
      this.cachedVersion = null;
      this.cachedModels = null;
    }
    return scope;
  }

  detectVersion(): string {
    this.syncModelsScope();
    if (this.cachedVersion !== null) return this.cachedVersion;
    const cfg = this.getConfig();
    this.cachedVersion = detectCodexCliVersion(cfg.cliPath, cfg.codexHome);
    return this.cachedVersion;
  }

  async listModels(force = false): Promise<AgentModelOption[]> {
    return (await this.listModelCatalog(force)).models;
  }

  async listModelCatalog(force = false): Promise<AgentModelCatalog> {
    const scope = this.syncModelsScope();
    const cached = (lookupFailed?: boolean): AgentModelCatalog => this.cachedModels
      ? { models: this.cachedModels.items, source: 'cache', lookupFailed,
          observedAt: new Date(this.cachedModels.fetchedAt).toISOString() }
      : { models: FALLBACK_CODEX_MODELS, source: 'fallback', lookupFailed, observedAt: null };
    if (!force && this.cachedModels && Date.now() - this.cachedModels.fetchedAt < 300_000) {
      return cached();
    }
    try {
      const client = this.getClient();
      await client.ensureStarted();
      const collected: AgentModelOption[] = [{ value: 'default', label: '기본 모델 (Codex)' }];
      const seen = new Set<string>(['default']);
      let cursor: string | undefined;

      for (let page = 0; page < 4; page++) {
        const resp = (await client.request(
          'model/list',
          cursor ? { cursor } : {},
          10_000
        )) as {
          data?: Array<{
            id?: string;
            slug?: string;
            displayName?: string;
            name?: string;
            description?: string;
            hidden?: boolean;
            isDefault?: boolean;
            supportedReasoningEfforts?: Array<string | { effort?: string; reasoningEffort?: string }>;
            defaultReasoningEffort?: string;
          }>;
          nextCursor?: string | null;
        };

        for (const m of resp?.data || []) {
          if (m.hidden === true) continue;
          const val = String(m.slug || m.id || '').trim();
          if (!val || seen.has(val)) continue;
          seen.add(val);
          const efforts = Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts
                .map((e) => (typeof e === 'string' ? e : String(e?.reasoningEffort || e?.effort || '')))
                .filter(Boolean)
            : undefined;
          const displayLabel = String(m.displayName || m.name || val);
          if (m.isDefault) {
            collected[0] = {
              value: 'default',
              label: `기본 모델 (${displayLabel})`,
              resolvedModel: val,
              badge: { label: '추천', tone: 'new' },
              supportedEfforts: efforts && efforts.length > 0 ? efforts : undefined,
              defaultEffort: m.defaultReasoningEffort || undefined,
            };
          }
          collected.push({
            value: val,
            label: displayLabel,
            description: m.description || undefined,
            supportedEfforts: efforts && efforts.length > 0 ? efforts : undefined,
            defaultEffort: m.defaultReasoningEffort || undefined,
          });
        }
        if (!resp?.nextCursor) break;
        cursor = resp.nextCursor;
      }

      if (this.syncModelsScope() !== scope) return this.listModelCatalog(force);
      if (collected.length > 1) {
        const fetchedAt = Date.now();
        this.cachedModels = { items: collected, fetchedAt };
        return { models: collected, source: 'live', observedAt: new Date(fetchedAt).toISOString() };
      }
    } catch {
      // Fall back to the last successful server-side list or the CLI disk cache.
    }
    if (this.syncModelsScope() !== scope) return this.listModelCatalog(force);
    if (this.cachedModels) return cached(true);
    const fromCache = this.readModelsCacheFallback();
    return fromCache ?? cached(true);
  }

  private readModelsCacheFallback(): AgentModelCatalog | null {
    const out: AgentModelOption[] = [{ value: 'default', label: '기본 모델 (Codex)' }];
    try {
      const cachePath = path.join(resolveCodexHome(this.getConfig().codexHome), 'models_cache.json');
      if (!fs.existsSync(cachePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
        models?: Array<{
          slug?: string;
          display_name?: string;
          visibility?: string;
          default_reasoning_level?: string;
          supported_reasoning_levels?: Array<string | { effort?: string; reasoningEffort?: string }>;
        }>;
      };
      const seen = new Set<string>(['default']);
      for (const m of parsed?.models || []) {
        if (m.visibility === 'hide') continue;
        const slug = String(m.slug || '').trim();
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((e) => (typeof e === 'string' ? e : String(e?.reasoningEffort || e?.effort || '')))
              .filter(Boolean)
          : undefined;
        out.push({
          value: slug,
          label: String(m.display_name || slug),
          supportedEfforts: efforts && efforts.length > 0 ? efforts : undefined,
          defaultEffort: m.default_reasoning_level || undefined,
        });
      }
      return out.length > 1 ? { models: out, source: 'cache', lookupFailed: true,
        observedAt: fs.statSync(cachePath).mtime.toISOString() } : null;
    } catch {
      return null;
    }
  }

  async listSessions(limit = 30): Promise<SessionSummary[]> {
    try {
      const client = this.getClient();
      await client.ensureStarted();
      const resp = (await client.request(
        'thread/list',
        { limit: Math.min(limit, 60), sortKey: 'updated_at', sortDirection: 'desc' },
        10_000
      )) as {
        data?: Array<{
          id?: string;
          name?: string | null;
          preview?: string | null;
          cwd?: string | null;
          path?: string | null;
          updatedAt?: number | string | null;
          model?: string | null;
        }>;
      };
      const items: SessionSummary[] = [];
      for (const t of resp?.data || []) {
        if (!t.id) continue;
        const rawUpdated = t.updatedAt;
        const ts =
          typeof rawUpdated === 'number'
            ? rawUpdated > 1e12
              ? rawUpdated
              : rawUpdated * 1000
            : typeof rawUpdated === 'string'
              ? Date.parse(rawUpdated)
              : 0;
        const cwd = canonicalSessionCwd(t.cwd || undefined) || '';
        const title = (t.name || t.preview || t.id.slice(0, 8)).replace(/\s+/g, ' ').trim();
        items.push({
          adapterId: ADAPTER_ID,
          conversationId: t.id,
          source: 'cli',
          title: safeTruncateUtf16(title, 48),
          projectId: cwd || 'codex',
          projectLabel: cwd ? path.basename(cwd).normalize('NFC') : 'Codex',
          cwd: cwd || undefined,
          updatedAt: Number.isNaN(ts) ? 0 : ts,
          currentContext: 0,
          model: t.model || 'codex',
          ...readCodexSessionActivity(t.path || undefined),
        });
      }
      return items;
    } catch {
      return [];
    }
  }

  async loadSession(threadId: string, indexedPath?: string): Promise<{ messages: ChatMessage[]; metrics: SessionMetrics | null }> {
    try {
      const client = this.getClient();
      await client.ensureStarted();
      const resp = (await client.request(
        'thread/read',
        { threadId, includeTurns: true },
        15_000
      )) as {
        thread?: {
          id?: string;
          model?: string;
          path?: string | null;
          turns?: Array<{
            id?: string;
            status?: string;
            startedAt?: number;
            completedAt?: number | null;
            items?: Array<Record<string, unknown>>;
          }>;
        };
      };
      const messages: ChatMessage[] = [];
      for (const turn of resp?.thread?.turns || []) {
        const ts = typeof turn.startedAt === 'number' ? (turn.startedAt > 1e12 ? turn.startedAt : turn.startedAt * 1000) : Date.now();
        const completedAt = typeof turn.completedAt === 'number'
          ? (turn.completedAt > 1e12 ? turn.completedAt : turn.completedAt * 1000) : ts;
        const blocks: ChatBlock[] = [];
        const tools: ToolCallItem[] = [];
        let assistantText = '';
        let thinkingText = '';
        let lastTextInSegment: string | null = null;

        for (const item of turn.items || []) {
          const iType = String(item.type || '');
          if (iType === 'userMessage') {
            const content = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : [];
            const txt = content
              .map((c) => (typeof c.text === 'string' ? c.text : ''))
              .filter(Boolean)
              .join('\n')
              .trim();
            if (txt) {
              messages.push({
                id: String(item.id || `u-${messages.length}`),
                role: 'user',
                text: txt,
                createdAt: ts,
              });
            }
          } else if (iType === 'agentMessage' && typeof item.text === 'string' && item.text) {
            if (lastTextInSegment === item.text) continue;
            lastTextInSegment = item.text;
            assistantText = assistantText ? `${assistantText}\n\n${item.text}` : item.text;
            blocks.push({ id: String(item.id || `tx-${blocks.length}`), type: 'text', text: item.text });
          } else if (iType === 'reasoning') {
            const sum = Array.isArray(item.summary) ? item.summary.join('\n') : '';
            const cont = Array.isArray(item.content) ? item.content.join('\n') : '';
            const txt = (sum || cont).trim();
            if (txt) {
              thinkingText += txt;
              blocks.push({ id: String(item.id || `th-${blocks.length}`), type: 'thinking', text: txt, startedAt: ts, endedAt: ts });
            }
          } else if (iType === 'commandExecution' || iType === 'fileChange' || iType === 'mcpToolCall' || iType === 'dynamicToolCall' || iType === 'webSearch') {
            lastTextInSegment = null;
            const tc = this.buildToolCallItem(item, 'done');
            tools.push(tc);
            blocks.push({ id: `tb-${tc.id}`, type: 'tool', tool: tc });
          }
        }

        if (blocks.length > 0) {
          const isInProgress = turn.status === 'inProgress';
          messages.push({
            id: String(turn.id || `a-${messages.length}`),
            providerTurnId: turn.id,
            role: 'assistant',
            text: assistantText,
            thinking: thinkingText || undefined,
            tools: tools.length > 0 ? tools : undefined,
            blocks,
            createdAt: ts,
            ...(isInProgress ? { streaming: true } : { endedAt: completedAt }),
          });
        }
      }
      const rollout = resolveCodexProfileRollout(
        resolveCodexHome(this.getConfig().codexHome), indexedPath ?? resp.thread?.path ?? undefined,
      );
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant' && m.text.trim());
      const lastText = [...(lastAssistant?.blocks || [])].reverse().find((b) => b.type === 'text');
      if (rollout && lastAssistant && lastText?.type === 'text') {
        const { latestAssistantResponseAt } = readCodexSessionActivity(rollout, lastText.text);
        if (latestAssistantResponseAt !== undefined) {
          lastAssistant.createdAt = Math.min(lastAssistant.createdAt, latestAssistantResponseAt);
          lastAssistant.endedAt = latestAssistantResponseAt;
        }
      }
      const restored = await readCodexRolloutMetrics(rollout);
      const qSnap = restored ? this.quota?.getCachedSnapshot() : undefined;
      const metrics: SessionMetrics | null = restored ? {
        ...restored,
        conversationId: threadId,
        model: resp.thread?.model || 'codex',
        quotaBuckets: qSnap?.buckets ?? [],
        quotaUpdatedAt: qSnap?.updatedAt ?? null,
      } : null;
      return { messages: messages.slice(-80), metrics };
    } catch {
      return { messages: [], metrics: null };
    }
  }

  respondPermission(_tabSessionId: string, requestId: string, optionId: string | null): boolean {
    const p = this.pendingPermissions.get(requestId);
    if (!p) return false;
    this.pendingPermissions.delete(requestId);
    p.resolve(optionId);
    return true;
  }

  respondQuestion(_tabSessionId: string, requestId: string, answers: Record<string, string | string[]> | null): boolean {
    const q = this.pendingQuestions.get(requestId);
    if (!q) return false;
    this.pendingQuestions.delete(requestId);
    q.resolve(answers);
    return true;
  }

  private flushTurnCompletedWaiters(state: ActiveThreadState): void {
    if (!state.turnCompletedWaiters.length) return;
    const waiters = state.turnCompletedWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  async cancelTurn(tabSessionId: string): Promise<void> {
    const state = this.tabToThread.get(tabSessionId);
    if (!state || (!state.activeTurnId && !state.pendingTurnStart)) return;
    state.interrupting = true;
    const activeId = state.activeTurnId;
    const turnKey = `${tabSessionId}::${activeId || 'turn'}`;
    this.textCoalescer.flushTurn(turnKey);
    this.thinkingCoalescer.flushTurn(turnKey);
    const waitForDone = new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        const idx = state.turnCompletedWaiters.indexOf(done);
        if (idx >= 0) state.turnCompletedWaiters.splice(idx, 1);
        resolve();
      }, 3000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      state.turnCompletedWaiters.push(done);
    });
    try {
      const client = this.getClient();
      if (client.isAlive && activeId) {
        await client.request('turn/interrupt', { threadId: state.threadId, turnId: activeId }, 10_000);
      }
    } catch {
      // ignore interrupt errors
    }
    if (state.activeTurnId || state.pendingTurnStart) {
      await waitForDone;
    }
    if (state.activeTurnId || state.pendingTurnStart) {
      state.activeTurnId = null;
      state.pendingTurnStart = false;
      state.interrupting = false;
      state.messageGuard.reset();
      this.flushTurnCompletedWaiters(state);
    }
  }

  async sendPrompt(req: AgentSendPromptRequest): Promise<{ ok: boolean; error?: string; authRequired?: boolean }> {
    const cfg = this.getConfig();
    const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : os.homedir();
    const effectiveModel = req.model && req.model !== 'default' ? req.model : cfg.defaultModel || 'default';
    const effectiveEffort = req.effort && req.effort !== 'default' ? req.effort : cfg.defaultEffort || 'xhigh';
    const effectiveMode: ChatMode = req.mode || cfg.localPermission || 'auto';
    const policies = mapChatModeToCodexPolicies(effectiveMode, cwd, req.addDirs);
    const activeCommandGuard = req.commandGuard ?? resolveActiveCommandGuard(DEFAULT_COMMAND_GUARD_CONFIG, req.readOnlyGuard ? 'read' : 'readWrite');
    const blockedGuardTools = getBlockedCommandGuardTools(activeCommandGuard);
    const bashBlocked = !activeCommandGuard.allowedTools.Bash;
    const editBlocked = !activeCommandGuard.allowedTools.Edit;
    const writeBlocked = !activeCommandGuard.allowedTools.Write;
    const webSearchBlocked = !activeCommandGuard.allowedTools.WebSearch;
    if (bashBlocked || editBlocked || writeBlocked) {
      policies.approvalPolicy = 'on-request';
      policies.approvalsReviewer = 'user';
    }
    if (editBlocked && writeBlocked) {
      policies.sandbox = 'read-only';
      policies.sandboxPolicy = { type: 'readOnly' };
      policies.approvalsReviewer = 'user';
    }
    const autoApproveCrewMcps = effectiveMode === 'turbo' || Boolean(req.readOnlyGuard);
    const activeCrewMcps = (req.crewMcps ?? []).filter(({ name }) => name.trim().toLowerCase() !== 'crew_orchestrator');
    const mcpPrompt = activeCrewMcps.length ? [
      '# 사용 가능한 크루 MCP',
      ...activeCrewMcps.map(({ name, description }) =>
        '- ' + [name, description].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim()),
    ].join('\n') : undefined;
    const crewInstructions = [
      mcpPrompt,
      crewSkillPrompt(req.crewSkills),
      blockedGuardTools.length
        ? `Forbidden built-in tools (do not call or substitute for these): ${blockedGuardTools.join(', ')}.${activeCommandGuard.denyMessage.trim() ? ' ' + activeCommandGuard.denyMessage.trim() : ''}`
        : undefined,
    ];

    try {
      const client = this.getClient();
      await client.ensureStarted();

      // Read reasoning summary & default model once (never hardcode "detailed" — Bedrock rejects it)
      if (this.cachedSummarySetting === null) {
        try {
          const conf = (await client.request('config/read', { includeLayers: false }, 10_000)) as {
            config?: { model_reasoning_summary?: string; model?: string };
          };
          this.cachedSummarySetting = conf?.config?.model_reasoning_summary || 'auto';
          if (conf?.config?.model) {
            this.cachedDefaultModel = conf.config.model;
          }
        } catch {
          this.cachedSummarySetting = 'auto';
        }
      }

      const requestedThreadId = req.externalSessionId ?? req.agyConversationId ?? null;
      let state = this.tabToThread.get(req.tabSessionId);
      const subagentKey = isolationKey([req.isSubagent, req.allowedMcps, req.allowedSkills, req.allowedPlugins,
        req.systemPromptAppend, req.readOnlyGuard, activeCommandGuard, req.crewMcps, req.crewSkills, autoApproveCrewMcps,
        req.crewMcpBridgePath, req.crewMcpUrl, req.crewMcpToken, cwd]);
      const isolationChanged = state && state.isolationKey !== subagentKey;
      const modeChanged = Boolean(state && state.mode !== effectiveMode);
      if ((isolationChanged || modeChanged) && state && (state.activeTurnId || state.pendingTurnStart)) {
        return { ok: false, error: 'Cannot change permission mode or subagent isolation while a Codex turn is active.' };
      }

      // Steer active turn if user sent message while already running
      if (state && state.activeTurnId && !state.interrupting) {
        const input = this.buildUserInput(req);
        await client.request(
          'turn/steer',
          { threadId: state.threadId, expectedTurnId: state.activeTurnId, input },
          30_000
        );
        return { ok: true };
      }

      // Start or resume thread
      if (!state || isolationChanged || (requestedThreadId && state.threadId !== requestedThreadId)) {
        const isolated = req.isSubagent
          ? await this.codexSubagentConfig(client, cwd, req)
          : undefined;
        const orchestratorMcp = !req.isSubagent && req.crewMcpBridgePath && req.crewMcpUrl && req.crewMcpToken
          ? { crew_orchestrator: {
              enabled: true,
              command: process.execPath,
              args: [req.crewMcpBridgePath],
              env: { ELECTRON_RUN_AS_NODE: '1', CREW_MCP_URL: req.crewMcpUrl, CREW_MCP_TOKEN: req.crewMcpToken },
            } }
          : undefined;
        const crewServers = Object.fromEntries(activeCrewMcps
          .map(({ name, transport, command, args, env, url, headers }) => [
            name, {
              enabled: true,
              startup_readiness: 'connection',
              omit_tools_from: ['deferred'],
              ...(autoApproveCrewMcps ? { default_tools_approval_mode: 'approve' } : {}),
              ...(transport === 'stdio' ? { command, args, env } : { url, http_headers: headers }),
            },
          ]));
        const mcpServers = { ...asRecord(isolated?.config.mcp_servers), ...crewServers, ...orchestratorMcp };
        const threadConfig: Record<string, unknown> = {
          ...CODEX_THREAD_CONFIG,
          ...isolated?.config,
          ...(bashBlocked ? { 'features.shell_tool': false, 'features.unified_exec': false } : {}),
          ...(webSearchBlocked ? { web_search: 'disabled' } : {}),
          ...(activeCrewMcps.length ? { 'features.mcp_lazy_stdio_startup': false } : {}),
          ...(Object.keys(mcpServers).length ? { mcp_servers: mcpServers } : {}),
        };
        if (req.crewSkills?.length) {
          const discovered = asRecord(isolated?.config.skills).config;
          const paths = new Map<string, { path: string; enabled: boolean }>(
            Array.isArray(discovered) ? discovered.map((entry) => [entry.path, entry]) : [],
          );
          for (const skill of req.crewSkills) paths.set(skill.path, { path: skill.path, enabled: true });
          threadConfig.skills = { config: [...paths.values()] };
        }
        const developerInstructions = [isolated?.instructions ?? req.systemPromptAppend, ...crewInstructions]
          .filter(Boolean).join('\n\n');
        const threadParams: Record<string, unknown> = {
          cwd,
          config: threadConfig,
          approvalPolicy: policies.approvalPolicy,
          approvalsReviewer: policies.approvalsReviewer,
          sandbox: policies.sandbox,
          ...(isolated ? { baseInstructions: SUBAGENT_INSTRUCTIONS } : {}),
          ...(developerInstructions ? { developerInstructions } : {}),
          ...(effectiveModel && effectiveModel !== 'default' ? { model: effectiveModel } : {}),
        };

        let threadId: string;
        let resolvedModel = effectiveModel;
        const runThreadRequest = async <T,>(request: () => Promise<T>): Promise<T> => {
          try {
            return await request();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (!threadParams.baseInstructions || !/base_?instructions/i.test(message) ||
              !/unknown|unexpected|unsupported|unrecognized|not supported|invalid (?:field|param)/i.test(message)) {
              throw error;
            }
            delete threadParams.baseInstructions;
            return request();
          }
        };
        if (requestedThreadId) {
          if (isolationChanged && state?.threadId === requestedThreadId) {
            // An already-loaded thread can keep its original configuration on resume.
            await client.request('thread/unsubscribe', { threadId: requestedThreadId }, 10_000);
          }
          const resumed = await runThreadRequest(() => this.resumeThreadWithRecovery(client, requestedThreadId, threadParams));
          threadId = resumed.threadId;
          if (resumed.model && effectiveModel === 'default') resolvedModel = resumed.model;
        } else {
          const started = await runThreadRequest(() => client.request<{
            thread?: { id?: string };
            model?: string;
          }>('thread/start', threadParams, 60_000));
          if (!started?.thread?.id) {
            throw new Error('codex thread/start 응답에 thread.id가 없습니다.');
          }
          threadId = started.thread.id;
          if (started.model && effectiveModel === 'default') resolvedModel = started.model;
        }

        state = {
          isolationKey: subagentKey,
          tabSessionId: req.tabSessionId,
          threadId,
          cwd,
          mode: effectiveMode,
          readOnlyGuard: req.readOnlyGuard,
          commandGuard: activeCommandGuard,
          bashBlocked,
          editBlocked,
          writeBlocked,
          crewMcpNames: new Set(activeCrewMcps.map((m) => m.name)),
          model: resolvedModel,
          activeTurnId: null,
          pendingTurnStart: false,
          interrupting: false,
          turnCompletedWaiters: [],
          overloadRetries: 0,
          emittedFinalTexts: new Set(),
          messageGuard: new AgentMessageStreamGuard(),
          activeToolIds: new Set(),
          fileChangeCache: new Map(),
          sessionAllowance: new Set(),
          latestErrorText: null,
          tokenBaseline: null,
          invocations: 0,
          sessionCumulative: 0,
          totalInputForCache: 0,
          totalOutputTokens: 0,
          totalCacheRead: 0,
          contextWindow: 400_000,
          lastContextUsed: 0,
          pendingToolNames: [],
          toolDeltaMap: new Map(),
          recentTurns: [],
          turnStartedAt: 0,
        };
        this.tabToThread.set(req.tabSessionId, state);
        this.threadToTab.set(threadId, req.tabSessionId);

        this.emit({
          type: 'session_init',
          adapterId: ADAPTER_ID,
          tabSessionId: req.tabSessionId,
          agyConversationId: threadId,
          model: resolvedModel !== 'default' ? resolvedModel : undefined,
        });
      } else {
        if (state.mode !== effectiveMode) {
          state.sessionAllowance.clear();
          state.mode = effectiveMode;
        }
        if (effectiveModel !== 'default') state.model = effectiveModel;
      }

      // Register pendingTurnStart BEFORE turn/start RPC to eliminate turn/started arrival race!
      state.pendingTurnStart = true;
      state.retryPolicies = {
        approvalPolicy: policies.approvalPolicy,
        approvalsReviewer: policies.approvalsReviewer,
        sandboxPolicy: policies.sandboxPolicy,
      };
      state.turnStartedAt = Date.now();
      state.pendingToolNames = [];
      state.interrupting = false;
      state.overloadRetries = 0;
      state.emittedFinalTexts.clear();
      state.messageGuard.reset();
      state.activeToolIds.clear();
      state.latestErrorText = null;

      const input = this.buildUserInput(req);
      const turnModel =
        effectiveModel && effectiveModel !== 'default'
          ? effectiveModel
          : state.model && state.model !== 'default'
            ? state.model
            : this.cachedDefaultModel || undefined;
      const turnParams: Record<string, unknown> = {
        threadId: state.threadId,
        input,
        cwd,
        approvalPolicy: policies.approvalPolicy,
        approvalsReviewer: policies.approvalsReviewer,
        sandboxPolicy: policies.sandboxPolicy,
        summary: this.cachedSummarySetting || 'auto',
        ...(turnModel ? { model: turnModel } : {}),
        ...(effectiveEffort && effectiveEffort !== 'default' ? { effort: effectiveEffort } : {}),
        // Always explicitly set collaborationMode when model is resolved so plan mode doesn't leak into subsequent turns
        ...(turnModel
          ? {
              collaborationMode: {
                mode: effectiveMode === 'plan' ? 'plan' : 'default',
                settings: {
                  model: turnModel,
                  ...(effectiveEffort && effectiveEffort !== 'default'
                    ? { reasoning_effort: effectiveEffort }
                    : {}),
                },
              },
            }
          : {}),
      };

      const turnRes = (await client.request('turn/start', turnParams, 120_000)) as {
        turn?: { id?: string };
      };
      if (turnRes?.turn?.id && !state.activeTurnId) {
        state.activeTurnId = turnRes.turn.id;
      }
      return { ok: true };
    } catch (err) {
      const msg = this.formatFriendlyCodexError(err);
      const st = this.tabToThread.get(req.tabSessionId);
      if (st) st.pendingTurnStart = false;
      if (CODEX_AUTH_RE.test(msg)) {
        this.emitAuthRequired(req.tabSessionId);
        return { ok: false, authRequired: true, error: 'Codex CLI 로그인이 필요합니다.' };
      }
      if (/ENOENT|spawn .*codex/i.test(msg)) {
        return {
          ok: false,
          error:
            'Codex CLI(`codex`)가 설치되어 있지 않습니다. 터미널에서 `npm install -g @openai/codex` 후 `codex login`을 실행해 주세요.',
        };
      }
      return { ok: false, error: msg };
    }
  }

  private async codexSubagentConfig(client: CodexAppServerClient, cwd: string, req: AgentSendPromptRequest) {
    // Use the app server's TOML parser and layer resolution, including CODEX_HOME and project overrides.
    const [read, list] = await Promise.all([
      client.request<{ config: Record<string, unknown> }>('config/read', { cwd, includeLayers: false }, 10_000),
      client.request<{ data: Array<{ skills: Array<{ name: string; path: string; enabled: boolean }> }> }>(
        'skills/list', { cwds: [cwd], forceReload: true }, 30_000,
      ),
    ]);
    const config: Record<string, unknown> = { project_doc_max_bytes: 0 };
    for (const [section, kind, allowed] of [
      ['mcp_servers', 'mcp', req.allowedMcps],
      ['plugins', 'plugin', req.allowedPlugins],
    ] as const) {
      const disabled = Object.keys(asRecord(read.config[section]))
        .filter((name) => !allowsSubagentAsset(kind, name, allowed))
        .map((name) => [name, { enabled: false }]);
      if (disabled.length) config[section] = Object.fromEntries(disabled);
    }
    const skills = list.data.flatMap((entry) => entry.skills);
    config.skills = { config: skills.map((skill) => ({
      path: skill.path,
      enabled: skill.enabled && allowsSubagentAsset('skill', skill.name, req.allowedSkills),
    })) };
    const instructions = [req.systemPromptAppend, ...subagentSkillInstructions(
      skills.filter((skill) => allowsSubagentAsset('skill', skill.name, req.allowedSkills))
        .map((skill) => ({ name: skill.name, dir: path.dirname(skill.path) })),
      req.allowedSkills,
    )].filter(Boolean).join('\n\n');
    return { config, instructions };
  }

  private async resumeThreadWithRecovery(
    client: CodexAppServerClient,
    threadId: string,
    baseParams: Record<string, unknown>
  ): Promise<{ threadId: string; model?: string }> {
    const callResume = () =>
      client.request<{ thread?: { id?: string }; model?: string }>(
        'thread/resume',
        { ...baseParams, threadId, excludeTurns: true },
        60_000
      );

    try {
      const res = await callResume();
      return { threadId: res?.thread?.id || threadId, model: res?.model };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Auto-recover archived thread (`session <id> is archived` / `codex unarchive`)
      if (msg.includes('is archived') || msg.includes('codex unarchive')) {
        await client.request('thread/unarchive', { threadId }, 15_000);
        const res = await callResume();
        return { threadId: res?.thread?.id || threadId, model: res?.model };
      }
      // Auto-recover closing thread (`thread <id> is closing`)
      if (msg.includes('is closing')) {
        await this.waitForThreadClosed(threadId, 5000);
        const res = await callResume();
        return { threadId: res?.thread?.id || threadId, model: res?.model };
      }
      throw err;
    }
  }

  private waitForThreadClosed(threadId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      const list = this.closedThreadWaiters.get(threadId) || [];
      list.push(() => {
        clearTimeout(timer);
        resolve();
      });
      this.closedThreadWaiters.set(threadId, list);
    });
  }

  private buildUserInput(req: AgentSendPromptRequest): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    if (req.images && req.images.length > 0) {
      for (const imgPath of req.images) {
        if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(imgPath)) {
          out.push({ type: 'localImage', path: imgPath });
        } else {
          out.push({ type: 'text', text: `[첨부 파일: ${imgPath}]` });
        }
      }
    }
    const text = { type: 'text', text: req.prompt };
    if (hasA2uiPromptPrefix(req.prompt)) out.unshift(text);
    else out.push(text);
    return out;
  }

  private formatFriendlyCodexError(err: unknown): string {
    if (err instanceof CodexRpcError && err.code === -32600 && err.message.includes('already has an active writer')) {
      return '이 Codex 스레드는 다른 클라이언트(Codex 앱/CLI/IDE)가 이미 사용 중입니다. 해당 창을 닫거나 새 채팅을 시작하세요.';
    }
    return err instanceof Error ? err.message : String(err);
  }

  private getStateByThread(threadId: unknown): ActiveThreadState | null {
    if (typeof threadId !== 'string' || !threadId) return null;
    const tabId = this.threadToTab.get(threadId);
    if (!tabId) return null;
    return this.tabToThread.get(tabId) || null;
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'account/rateLimits/updated') {
      const rl = params.rateLimits as Record<string, unknown> | undefined;
      if (rl) this.quota?.applySparseUpdate(rl);
      return;
    }

    if (method === 'thread/closed') {
      const tid = typeof params.threadId === 'string' ? params.threadId : '';
      const waiters = this.closedThreadWaiters.get(tid);
      if (waiters) {
        this.closedThreadWaiters.delete(tid);
        for (const w of waiters) w();
      }
      return;
    }

    const state = this.getStateByThread(params.threadId);
    if (!state) return;
    const turnId = String(params.turnId || state.activeTurnId || 'turn');
    const turnKey = `${state.tabSessionId}::${turnId}`;

    if (method === 'turn/started') {
      const turn = params.turn as Record<string, unknown> | undefined;
      const nextTurnId = typeof turn?.id === 'string' && turn.id ? turn.id : null;
      if (nextTurnId && state.activeTurnId !== nextTurnId) {
        this.textCoalescer.flushTurn(`${state.tabSessionId}::turn`);
        this.thinkingCoalescer.flushTurn(`${state.tabSessionId}::turn`);
        state.activeTurnId = nextTurnId;
      }
      state.pendingTurnStart = false;
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const itemId = String(params.itemId || 'msg');
      const safeDelta = state.messageGuard.onDelta(itemId, delta);
      if (safeDelta) this.textCoalescer.append(turnKey, itemId, safeDelta);
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const idx = params.summaryIndex ?? params.contentIndex ?? 0;
      const itemId = `${String(params.itemId || 'r')}:${method.includes('summary') ? 's' : 'c'}:${String(idx)}`;
      if (delta) this.thinkingCoalescer.append(turnKey, itemId, delta);
      return;
    }

    if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const itemId = String(params.itemId || '');
      if (delta && itemId) {
        this.emit({
          type: 'tool_delta',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          toolId: itemId,
          delta,
        });
      }
      return;
    }

    if (method === 'turn/plan/updated') {
      const plan = Array.isArray(params.plan) ? (params.plan as Array<Record<string, unknown>>) : [];
      const steps: ChatStepItem[] = plan.map((p) => {
        const st = String(p.status || 'pending');
        return {
          title: String(p.step || ''),
          status: st === 'completed' ? 'done' : st === 'inProgress' ? 'in_progress' : 'pending',
        };
      });
      if (steps.length > 0) {
        this.emit({ type: 'steps_update', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, steps });
      }
      return;
    }

    if (method === 'item/fileChange/patchUpdated') {
      const itemId = String(params.itemId || '');
      if (itemId && Array.isArray(params.changes)) {
        state.fileChangeCache.set(itemId, params.changes as RawFileChange[]);
      }
      return;
    }

    if (method === 'item/started') {
      const item = params.item as Record<string, unknown> | undefined;
      if (!item) return;
      const iType = String(item.type || '');
      const itemId = String(item.id || `item-${Date.now()}`);

      if (iType === 'collabAgentToolCall') {
        this.emitCollabAgents(state.tabSessionId, item);
      }
      if (iType === 'dynamicToolCall') {
        const agent = delegationActivity(itemId, String(item.tool || ''), item.arguments);
        if (agent) this.emit({ type: 'subagent_update', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, agent });
      }

      if (iType === 'fileChange' && Array.isArray(item.changes)) {
        state.fileChangeCache.set(itemId, item.changes as RawFileChange[]);
      }

      if (
        iType === 'commandExecution' ||
        iType === 'fileChange' ||
        iType === 'mcpToolCall' ||
        iType === 'dynamicToolCall' ||
        iType === 'webSearch'
      ) {
        const heldText = state.messageGuard.onToolBoundary();
        if (heldText) this.textCoalescer.append(turnKey, '__boundary__', heldText);
        this.textCoalescer.flushTurn(turnKey);
        this.thinkingCoalescer.flushTurn(turnKey);
        state.activeToolIds.add(itemId);
        this.emit({
          type: 'tool_use',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          tool: this.buildToolCallItem(item, 'running'),
        });
      } else if (iType === 'contextCompaction') {
        this.emit({
          type: 'focus_update',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          focus: '컨텍스트 자동 압축 중…',
        });
      }
      return;
    }

    if (method === 'item/completed') {
      const item = params.item as Record<string, unknown> | undefined;
      if (!item) return;
      const iType = String(item.type || '');
      const itemId = String(item.id || '');

      if (iType === 'collabAgentToolCall') this.emitCollabAgents(state.tabSessionId, item);

      if (iType === 'agentMessage') {
        const finalText = typeof item.text === 'string' ? item.text : undefined;
        const trailing = state.messageGuard.onCompleted(itemId, finalText);
        this.textCoalescer.complete(turnKey, itemId, trailing);
        return;
      }

      if (iType === 'plan' && typeof item.text === 'string' && item.text.trim()) {
        this.emit({
          type: 'plan_proposed',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          plan: item.text,
        });
        return;
      }

      if (
        iType === 'commandExecution' ||
        iType === 'fileChange' ||
        iType === 'mcpToolCall' ||
        iType === 'dynamicToolCall' ||
        iType === 'webSearch'
      ) {
        state.activeToolIds.delete(itemId);
        const toolLabel =
          iType === 'commandExecution'
            ? 'Bash'
            : iType === 'fileChange'
              ? 'Edit'
              : iType === 'webSearch'
                ? 'WebSearch'
                : String(item.tool || item.name || iType);
        state.pendingToolNames.push(toolLabel);
        const status = String(item.status || 'completed');
        const isError = status === 'failed' || status === 'declined' || Boolean(item.error);
        let output = '';
        if (iType === 'commandExecution') {
          const exitCode = typeof item.exitCode === 'number' ? `[exit ${item.exitCode}]\n` : '';
          output = `${exitCode}${String(item.aggregatedOutput || '')}`.trim();
        } else if (iType === 'fileChange') {
          const chs = Array.isArray(item.changes)
            ? (item.changes as RawFileChange[])
            : state.fileChangeCache.get(itemId) || [];
          output = formatFileChangesPreview(chs);
        } else if (iType === 'mcpToolCall') {
          const res = item.result as Record<string, unknown> | undefined;
          const err = item.error as Record<string, unknown> | undefined;
          output = err?.message
            ? String(err.message)
            : typeof res?.content === 'string'
              ? res.content
              : res
                ? JSON.stringify(res).slice(0, 800)
                : '';
        } else if (iType === 'webSearch') {
          output = String(item.query || '');
        }
        this.emit({
          type: 'tool_result',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          toolId: itemId,
          output: safeTruncateUtf16(output, 1500),
          isError,
        });
      }
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      this.handleTokenUsageUpdate(state, params);
      return;
    }

    if (method === 'error') {
      const errObj = params.error as Record<string, unknown> | undefined;
      const errMsg = typeof errObj?.message === 'string' ? errObj.message : 'Codex 오류';
      if (params.willRetry === true) {
        this.textCoalescer.flushTurn(turnKey);
        state.messageGuard.onRetryError();
        this.emit({
          type: 'focus_update',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          focus: `재시도 중: ${safeTruncateUtf16(errMsg, 60)}`,
        });
      } else {
        state.latestErrorText = errMsg;
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn as Record<string, unknown> | undefined;
      const status = String(turn?.status || 'completed');
      const errObj = turn?.error as Record<string, unknown> | undefined;
      const codexErrInfo = errObj?.codexErrorInfo;

      // Auto-retry serverOverloaded with exponential backoff (t3code resilience)
      if (status === 'failed' && codexErrInfo === 'serverOverloaded' && state.overloadRetries < 3) {
        state.overloadRetries += 1;
        const delayMs = Math.min(30_000, 2000 * 2 ** (state.overloadRetries - 1));
        this.emit({
          type: 'focus_update',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          focus: `서버 과부하 재시도 대기 (${state.overloadRetries}/3)…`,
        });
        // Never await inside notification loop -> fire-and-forget timer
        setTimeout(() => {
          const client = this.getClient();
          if (!client.isAlive) return;
          if (this.tabToThread.get(state.tabSessionId) !== state) return;
          void client.request('turn/start', {
            threadId: state.threadId, input: [], ...state.retryPolicies,
          }, 120_000).catch(() => {});
        }, delayMs);
        return;
      }

      const heldOnComplete = state.messageGuard.flushPending();
      if (heldOnComplete) this.textCoalescer.append(turnKey, '__turn_end__', heldOnComplete);
      this.textCoalescer.flushTurn(turnKey);
      this.thinkingCoalescer.flushTurn(turnKey);

      // Force-close any running tool items omitted by Codex on interrupted/failed turns (t3code gotcha)
      if (status !== 'completed') {
        for (const tid of state.activeToolIds) {
          this.emit({
            type: 'tool_result',
            adapterId: ADAPTER_ID,
            tabSessionId: state.tabSessionId,
            toolId: tid,
            output: status === 'interrupted' ? '중단됨' : '실패로 종료됨',
            isError: status === 'failed',
          });
        }
      }
      state.activeToolIds.clear();
      state.messageGuard.reset();
      state.activeTurnId = null;
      state.pendingTurnStart = false;
      this.flushTurnCompletedWaiters(state);

      const isFailed = status === 'failed';
      const errText = isFailed
        ? (typeof errObj?.message === 'string' && errObj.message) || state.latestErrorText || 'Codex 턴 실행 실패'
        : undefined;

      // Refresh quota asynchronously on completion or rate limit (never await in notification loop!)
      void this.quota?.fetchLiveQuota(false);

      this.emit({
        type: 'done',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        providerTurnId: typeof turn?.id === 'string' ? turn.id : undefined,
        exitCode: isFailed ? 1 : 0,
        error: state.interrupting ? undefined : errText,
      });
      state.interrupting = false;
    }
  }

  private handleTokenUsageUpdate(state: ActiveThreadState, params: Record<string, unknown>): void {
    const tu = params.tokenUsage as Record<string, unknown> | undefined;
    if (!tu) return;
    const total = tu.total as Record<string, unknown> | undefined;
    const last = tu.last as Record<string, unknown> | undefined;
    const win = typeof tu.modelContextWindow === 'number' && tu.modelContextWindow > 0 ? tu.modelContextWindow : state.contextWindow;
    state.contextWindow = win;

    const lastTotal = Number(last?.totalTokens || 0);
    const curTotal: TokenBaseline = {
      inputTokens: Number(total?.inputTokens || 0),
      cachedInputTokens: Number(total?.cachedInputTokens || 0),
      outputTokens: Number(total?.outputTokens || 0),
      totalTokens: Number(total?.totalTokens || 0),
    };

    // Guard against stale late updates for inactive turns: only update baseline
    if (params.turnId && state.activeTurnId && String(params.turnId) !== state.activeTurnId) {
      state.tokenBaseline = curTotal;
      return;
    }

    const prev = state.tokenBaseline;
    if (
      prev &&
      curTotal.inputTokens === prev.inputTokens &&
      curTotal.cachedInputTokens === prev.cachedInputTokens &&
      curTotal.outputTokens === prev.outputTokens
    ) {
      return;
    }
    const deltaInput =
      prev && curTotal.inputTokens >= prev.inputTokens
        ? curTotal.inputTokens - prev.inputTokens
        : Number(last?.inputTokens || 0);
    const deltaCached =
      prev && curTotal.cachedInputTokens >= prev.cachedInputTokens
        ? curTotal.cachedInputTokens - prev.cachedInputTokens
        : Number(last?.cachedInputTokens || 0);
    const deltaOutput =
      prev && curTotal.outputTokens >= prev.outputTokens
        ? curTotal.outputTokens - prev.outputTokens
        : Number(last?.outputTokens || 0);
    state.tokenBaseline = curTotal;

    const prevCtx = state.lastContextUsed;
    // Codex reports cachedInputTokens INSIDE inputTokens! (t3code CodexTurnTokenUsage invariant)
    const clampedCached = Math.min(deltaInput, deltaCached);
    const uncachedInput = Math.max(0, deltaInput - clampedCached);
    state.invocations += 1;
    state.sessionCumulative += uncachedInput + deltaOutput;
    state.totalInputForCache += uncachedInput;
    state.totalOutputTokens += deltaOutput;
    state.totalCacheRead += clampedCached;
    if (lastTotal > 0) state.lastContextUsed = lastTotal;

    const used = state.lastContextUsed;
    if (state.pendingToolNames.length > 0) {
      const delta = prevCtx > 0 ? Math.max(0, used - prevCtx) : Math.max(0, uncachedInput);
      const perTool = Math.round(delta / state.pendingToolNames.length);
      for (const tName of state.pendingToolNames) {
        const cur = state.toolDeltaMap.get(tName) || { count: 0, deltaTokens: 0 };
        cur.count += 1;
        cur.deltaTokens += perTool;
        state.toolDeltaMap.set(tName, cur);
      }
      state.pendingToolNames = [];
    }

    const hitPct = deltaInput > 0 ? Number(((clampedCached / deltaInput) * 100).toFixed(1)) : 0;
    const overallDenom = state.totalInputForCache + state.totalCacheRead;
    const elapsedSec = state.turnStartedAt > 0 ? (Date.now() - state.turnStartedAt) / 1000 : 0;
    const tokPerSec = deltaOutput > 0 && elapsedSec >= 0.2 ? Number((deltaOutput / elapsedSec).toFixed(1)) : null;
    const compacted = prevCtx > 20_000 && used > 0 && used < prevCtx * 0.65;
    const cacheMiss = state.invocations > 1 && used > 5000 && hitPct < 20;
    state.recentTurns = [
      {
        invocation: state.invocations,
        contextAtCall: used,
        cacheHitPct: hitPct,
        outputTokens: deltaOutput,
        tokPerSec,
        compacted,
        cacheMiss,
      },
      ...state.recentTurns,
    ].slice(0, 20);
    state.turnStartedAt = Date.now();

    const totalToolDelta = Array.from(state.toolDeltaMap.values()).reduce((sum, x) => sum + x.deltaTokens, 0);
    const toolDeltas: ToolDeltaSummary[] = Array.from(state.toolDeltaMap.entries())
      .map(([name, v]) => ({
        name,
        count: v.count,
        deltaTokens: v.deltaTokens,
        sharePct: totalToolDelta > 0 ? Math.round((v.deltaTokens / totalToolDelta) * 100) : 0,
      }))
      .sort((a, b) => b.deltaTokens - a.deltaTokens || b.count - a.count);

    const qSnap = this.quota?.getCachedSnapshot() || { buckets: [], updatedAt: null };

    const metrics: SessionMetrics = {
      conversationId: state.threadId,
      model: state.model || 'codex',
      invocations: state.invocations,
      currentContext: used,
      contextWindow: win,
      usedPct: win > 0 ? Number(((used / win) * 100).toFixed(1)) : 0,
      lastCacheRead: clampedCached,
      lastInputTokens: uncachedInput,
      lastCacheHitPct: hitPct,
      lastCallAt: Date.now(),
      lastTurnTokens: uncachedInput + deltaOutput,
      lastTurnCalls: 1,
      lastTurnOutput: deltaOutput,
      tokPerSec,
      sessionCumulative: state.sessionCumulative,
      overallCacheHitPct: overallDenom > 0 ? Number(((state.totalCacheRead / overallDenom) * 100).toFixed(1)) : 0,
      totalInputTokens: state.totalInputForCache,
      totalOutputTokens: state.totalOutputTokens,
      totalCacheRead: state.totalCacheRead,
      totalCacheWrite: 0,
      lastCacheWrite: 0,
      toolDeltas,
      recentTurns: state.recentTurns,
      quotaBuckets: qSnap.buckets,
      quotaUpdatedAt: qSnap.updatedAt,
    };
    this.emit({ type: 'metrics', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, metrics });
  }

  private emitCollabAgents(tabSessionId: string, item: Record<string, unknown>): void {
    const states = item.agentsStates;
    if (!states || typeof states !== 'object') return;
    for (const [id, raw] of Object.entries(states)) {
      if (!raw || typeof raw !== 'object' || !('status' in raw)) continue;
      const reported = raw.status;
      const status = reported === 'completed' ? 'done' : reported === 'errored' ? 'error' :
        reported === 'shutdown' ? 'stopped' : reported === 'running' || reported === 'pendingInit' ? 'running' : 'unknown';
      const activity = 'message' in raw && typeof raw.message === 'string' ? raw.message.slice(0, 500) : undefined;
      this.emit({ type: 'subagent_update', adapterId: ADAPTER_ID, tabSessionId, agent: {
        id, name: 'Codex 서브에이전트', description: '위임 작업', status, activity, updatedAt: Date.now(),
      } });
    }
  }

  private buildToolCallItem(item: Record<string, unknown>, status: 'running' | 'done' | 'error'): ToolCallItem {
    const iType = String(item.type || 'tool');
    const id = String(item.id || `tc-${Date.now()}`);
    if (iType === 'commandExecution') {
      return {
        id,
        name: 'Bash',
        kind: 'execute',
        argsSummary: safeTruncateUtf16(String(item.command || '명령 실행'), 80),
        status,
        startedAt: Date.now(),
      };
    }
    if (iType === 'fileChange') {
      const chs = Array.isArray(item.changes) ? (item.changes as RawFileChange[]) : [];
      const summary = chs.map((c) => path.basename(String(c.path || 'file'))).join(', ') || '파일 편집';
      return {
        id,
        name: 'Edit',
        kind: 'edit',
        argsSummary: safeTruncateUtf16(summary, 80),
        status,
        startedAt: Date.now(),
      };
    }
    if (iType === 'mcpToolCall') {
      return {
        id,
        name: `${String(item.server || 'mcp')}:${String(item.tool || 'call')}`,
        kind: 'other',
        argsSummary: safeTruncateUtf16(JSON.stringify(item.arguments || {}), 72),
        status,
        startedAt: Date.now(),
      };
    }
    if (iType === 'webSearch') {
      return {
        id,
        name: 'WebSearch',
        kind: 'search',
        argsSummary: safeTruncateUtf16(String(item.query || ''), 72),
        status,
        startedAt: Date.now(),
      };
    }
    return {
      id,
      name: String(item.tool || iType),
      kind: 'other',
      argsSummary: safeTruncateUtf16(JSON.stringify(item.arguments || {}), 72),
      status,
      startedAt: Date.now(),
    };
  }

  private async handleServerRequest(
    method: string,
    params: Record<string, unknown>,
    reqId: string | number,
    signal: AbortSignal
  ): Promise<unknown> {
    const state = this.getStateByThread(params.threadId || params.conversationId);

    // 1. MCP Elicitation: route empty-schema MCP tool approval prompts to BDDevCrew permission cards;
    // scope auto/session approval strictly to identified (server, tool) pairs without blocking MCP in read-only mode.
    if (method === 'mcpServer/elicitation/request') {
      const elicMode = String(params.mode || '');
      const serverName = String(params.serverName || 'mcp');
      const message = typeof params.message === 'string' ? params.message.trim() : '';
      const rawSchema = params.requestedSchema as { properties?: Record<string, unknown> } | undefined;
      const propKeys =
        rawSchema && typeof rawSchema === 'object' && rawSchema.properties && typeof rawSchema.properties === 'object'
          ? Object.keys(rawSchema.properties)
          : [];
      if (
        !state ||
        elicMode === 'url' ||
        propKeys.length > 0
      ) {
        return { action: 'cancel', content: null, _meta: null };
      }
      const meta = params._meta && typeof params._meta === 'object' ? (params._meta as Record<string, unknown>) : undefined;
      const approvalKind = typeof meta?.codex_approval_kind === 'string' ? meta.codex_approval_kind : '';
      const toolDetail =
        typeof meta?.tool_name === 'string'
          ? meta.tool_name.trim()
          : typeof meta?.toolName === 'string'
            ? meta.toolName.trim()
            : '';
      const identifiedTool = Boolean(toolDetail && (approvalKind === 'mcp_tool_call' || !approvalKind));
      const allowKey = identifiedTool ? `mcp:${serverName}:${toolDetail}` : null;
      if (
        allowKey &&
        ((((state.mode === 'turbo' || state.readOnlyGuard) && state.crewMcpNames.has(serverName) && approvalKind === 'mcp_tool_call')) ||
          state.sessionAllowance.has(allowKey))
      ) {
        return { action: 'accept', content: {}, _meta: null };
      }
      const requestId = `codex-mcp-${String(reqId)}`;
      const toolName = toolDetail ? `MCP: ${serverName}/${toolDetail}` : `MCP: ${serverName}`;
      const summary = message || (toolDetail ? `${serverName}/${toolDetail} 실행 승인` : `${serverName} MCP 도구 실행 승인`);
      const prompt: PermissionPrompt = {
        requestId,
        toolName,
        title: `${toolName} 승인 요청`,
        argsSummary: safeTruncateUtf16(summary, 180),
        rawInput: meta ? safeTruncateUtf16(JSON.stringify(meta, null, 2), 1200) : undefined,
        options: [
          { optionId: 'accept', name: '허용', kind: 'allow_once' },
          ...(allowKey ? [{ optionId: 'acceptForSession', name: '이 세션에서 이 도구 항상 허용', kind: 'allow_always' as const }] : []),
          { optionId: 'decline', name: '거절', kind: 'reject_once' },
          { optionId: 'cancel', name: '거절 후 중단', kind: 'reject_always' },
        ],
      };
      this.emit({
        type: 'permission_request',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        request: prompt,
      });
      const chosen = await this.awaitWithAbort<string>(
        (resolve) => this.pendingPermissions.set(requestId, { resolve }),
        () => {
          this.pendingPermissions.delete(requestId);
          this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });
        },
        signal
      );
      this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });
      if (chosen === 'acceptForSession' && allowKey) {
        state.sessionAllowance.add(allowKey);
        return { action: 'accept', content: {}, _meta: null };
      }
      if (chosen === 'accept') {
        return { action: 'accept', content: {}, _meta: null };
      }
      if (chosen === 'decline') {
        return { action: 'decline', content: null, _meta: null };
      }
      return { action: 'cancel', content: null, _meta: null };
    }

    // 2. Interactive User Input Questions (`item/tool/requestUserInput`)
    if (method === 'item/tool/requestUserInput' && state) {
      const rawQs = Array.isArray(params.questions) ? (params.questions as Array<Record<string, unknown>>) : [];
      const questions: QuestionItem[] = rawQs.map((q, idx) => ({
        id: String(q.id || `q-${idx}`),
        header: String(q.header || `질문 ${idx + 1}`),
        question: String(q.question || ''),
        isSecret: Boolean(q.isSecret),
        options: Array.isArray(q.options)
          ? (q.options as Array<Record<string, unknown>>).map((o) => ({
              label: String(o.label || ''),
              description: typeof o.description === 'string' ? o.description : undefined,
            }))
          : undefined,
      }));
      const requestId = `codex-q-${String(reqId)}`;
      this.emit({
        type: 'question_request',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        request: { requestId, questions },
      });

      const answers = await this.awaitWithAbort<Record<string, string | string[]>>(
        (resolve) => this.pendingQuestions.set(requestId, { resolve }),
        () => {
          this.pendingQuestions.delete(requestId);
          this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });
        },
        signal
      );
      this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });

      const formatted: Record<string, { answers: string[] }> = {};
      if (answers) {
        for (const [k, v] of Object.entries(answers)) {
          formatted[k] = { answers: Array.isArray(v) ? v : [String(v)] };
        }
      }
      return { answers: formatted };
    }

    // 3. Command / FileChange / Permissions Approval Requests
    if (
      (method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' ||
        method === 'item/permissions/requestApproval' ||
        method === 'execCommandApproval' ||
        method === 'applyPatchApproval')
    ) {
      const commandRequest = method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval';
      const fileChangeRequest = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval';
      const permissionRequest = method === 'item/permissions/requestApproval';
      const legacy = method === 'execCommandApproval' || method === 'applyPatchApproval';
      const cmd = shellCommandText(params.command);
      const dangerous = commandRequest && (!cmd || checkDangerousCommand(cmd) ||
        (params.kind != null && params.kind !== 'command'));
      const network = Boolean(params.networkApprovalContext);
      const isFileChangeBlocked = (s: ActiveThreadState, reqParams: Record<string, unknown>): boolean => {
        if (s.editBlocked && s.writeBlocked) return true;
        if (!s.editBlocked && !s.writeBlocked) return false;
        const changes = s.fileChangeCache.get(String(reqParams.itemId || '')) || [];
        if (changes.length === 0) return true;
        return changes.some((c) => {
          const k = String(c.kind?.type || '').toLowerCase();
          const isWrite = k === 'add' || k === 'create' || k === 'delete';
          return isWrite ? Boolean(s.writeBlocked) : Boolean(s.editBlocked);
        });
      };
      const prohibited = !state ||
        (commandRequest && Boolean(state.bashBlocked)) ||
        (fileChangeRequest && isFileChangeBlocked(state, params)) ||
        (permissionRequest && Boolean(state.editBlocked && state.writeBlocked));
      if (prohibited) {
        if (permissionRequest) return { permissions: {}, scope: 'turn' };
        return legacy ? { decision: { denied: { rejection: formatCommandGuardDenyReason('Blocked by BDDevCrew tool policy.', state?.commandGuard?.denyMessage) } } }
          : { decision: 'decline' };
      }
      if (!state) return { decision: 'decline' };
      if (!dangerous && !network && (state.readOnlyGuard || state.mode === 'turbo')) {
        if (permissionRequest) return { permissions: params.permissions || {}, scope: 'turn' };
        return { decision: legacy ? 'approved' : 'accept' };
      }

      const allowKey = commandRequest ? 'command' : 'file';
      if (!dangerous && !network && state.sessionAllowance.has(allowKey)) {
        if (permissionRequest) return { permissions: params.permissions || {}, scope: 'session' };
        return { decision: legacy ? 'approved_for_session' : 'acceptForSession' };
      }

      const requestId = `codex-perm-${String(reqId)}`;
      let toolName = 'Codex';
      let summary = '';
      let rawInput: string | undefined;

      if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
        toolName = 'Bash';
        summary = cmd || String(params.reason || '명령 실행 승인');
        rawInput = safeTruncateUtf16(
          [cmd ? `$ ${cmd}` : '', params.cwd ? `cwd: ${String(params.cwd)}` : '', params.reason ? `사유: ${String(params.reason)}` : '']
            .filter(Boolean)
            .join('\n'),
          1200
        );
      } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
        toolName = 'Edit';
        const cachedChanges = state.fileChangeCache.get(String(params.itemId || '')) || [];
        const fileList = cachedChanges.map((c) => c.path).filter(Boolean).join(', ');
        summary = fileList || String(params.grantRoot || params.reason || '파일 변경 승인');
        rawInput = cachedChanges.length > 0 ? formatFileChangesPreview(cachedChanges) : undefined;
      } else {
        toolName = 'Permissions';
        summary = String(params.reason || '추가 권한 요청');
        rawInput = safeTruncateUtf16(JSON.stringify(params.permissions || {}, null, 2), 1200);
      }

      const prompt: PermissionPrompt = {
        requestId,
        toolName,
        title: `${toolName} 승인 요청`,
        argsSummary: safeTruncateUtf16(summary, 180),
        rawInput,
        options: [
          { optionId: 'accept', name: '허용', kind: 'allow_once' },
          ...(!dangerous && !network ? [{ optionId: 'acceptForSession', name: '이 세션에서 항상 허용', kind: 'allow_always' }] : []),
          { optionId: 'decline', name: '거절', kind: 'reject_once' },
          { optionId: 'cancel', name: '거절 후 중단', kind: 'reject_always' },
        ],
      };

      this.emit({
        type: 'permission_request',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        request: prompt,
      });

      const chosen = await this.awaitWithAbort<string>(
        (resolve) => this.pendingPermissions.set(requestId, { resolve }),
        () => {
          this.pendingPermissions.delete(requestId);
          this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });
        },
        signal
      );
      this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });

      const decision = chosen === 'acceptForSession' && (dangerous || network) ? 'decline' : chosen;
      if (decision === 'acceptForSession') {
        state.sessionAllowance.add(allowKey);
      }

      if (method === 'item/permissions/requestApproval') {
        if (decision === 'accept') return { permissions: params.permissions || {}, scope: 'turn' };
        if (decision === 'acceptForSession') return { permissions: params.permissions || {}, scope: 'session' };
        return { permissions: {}, scope: 'turn' };
      }

      if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        if (decision === 'accept') return { decision: 'approved' };
        if (decision === 'acceptForSession') return { decision: 'approved_for_session' };
        if (decision === 'decline') return { decision: { denied: { rejection: 'User declined the request.' } } };
        return { decision: 'abort' };
      }

      if (decision === 'accept' || decision === 'acceptForSession' || decision === 'decline' || decision === 'cancel') {
        return { decision };
      }
      return { decision: 'cancel' };
    }

    return {};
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

  dispose(): void {
    this.cancelCliLogin();
    for (const p of this.pendingPermissions.values()) p.resolve(null);
    this.pendingPermissions.clear();
    for (const q of this.pendingQuestions.values()) q.resolve(null);
    this.pendingQuestions.clear();
    this.tabToThread.clear();
    this.threadToTab.clear();
    this.client?.dispose();
    this.client = null;
    this.textCoalescer.dispose();
    this.thinkingCoalescer.dispose();
  }
}
