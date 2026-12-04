import { agyTurnId } from '../../../src/shared/agyTurnKey';
import { checkDangerousCommand, crewSkillPrompt, shellCommandText } from '../dangerousCommandGuard';
import {
  DEFAULT_COMMAND_GUARD_CONFIG,
  classifyAgyBuiltinCommandGuardTool,
  formatCommandGuardPromptNote,
  getBlockedCommandGuardTools,
  isMcpToolName,
  mapCommandGuardBlockedToolsToAgyDisabled,
  resolveActiveCommandGuard,
  type ActiveCommandGuardPolicy,
} from '../../../src/shared/commandGuard';
import type { AgentSendPromptRequest } from '../../../src/shared/agentProtocol';
import { delegationActivity } from '../../../src/shared/subagentActivity';
import { addPromptAttachmentContext, hasA2uiPromptPrefix } from '../../../src/shared/a2ui';
import type { AgentModelCatalog } from '../../../src/shared/agentProtocol';
import { ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgyEvent,
  ChatMode,
  ChatStepItem,
  PermissionOption,
  SessionMetrics,
} from '../../../src/shared/types';
import {
  FALLBACK_AGY_MODELS,
  type AgyModelOption,
  type AgyPluginConfig,
  type AgySendPromptRequest,
} from '../../../src/plugins/agent-agy/types';
import { AgyQuotaService, buildAgySpawnEnv, resolveAgyBinary } from './quota';
import { prepareAgySubagentConfig, type SubagentAssets } from '../subagentIsolation';
import {
  analyzeSingleSession,
  countAgyTranscriptTurns,
  readTailMetrics,
  registerOwnSession,
  resolveTranscriptPath,
  watchSingleSession,
} from './transcript';

const CLI_ONLY_SLASH_RE = /^\/(usage|help|changelog)\b/i;
const VERIFICATION_REQUIRED_RE = /^Verification Required(?:[.!]?(?:$|\s)|:)/i;
const VERIFICATION_REQUIRED_ERROR = 'Antigravity에서 계정 검증을 완료한 뒤 다시 보내세요.';
const ACP_FAILED_STOPS = new Set(['refusal', 'max_tokens', 'max_turn_requests', 'cancelled']);
const AUTH_REQUIRED_RE = /authentication required|not logged in|please sign in|unauthenticated/i;

const DEFAULT_ACP_AUTH_METHODS: Array<{ id: string; label: string; description?: string }> = [
  {
    id: 'oauth-personal',
    label: 'Google 계정으로 CLI 로그인',
    description: '브라우저에서 로그인하면 로컬 agy CLI 세션이 자동 갱신됩니다',
  },
  {
    id: 'oauth-business',
    label: 'Gemini Enterprise 로그인',
    description: '기업·조직 계정으로 로그인',
  },
];

function isAuthRequiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return AUTH_REQUIRED_RE.test(msg);
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const MAX_INLINE_IMAGE_BYTES = 15 * 1024 * 1024;

function summarizeToolArgs(name: string, title?: string, input?: unknown): string {
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
  if (o && typeof o.toolSummary === 'string' && o.toolSummary.trim()) {
    return o.toolSummary.trim();
  }
  if (title && title.trim() && title.trim() !== name) {
    const t = title.replace(/\s+/g, ' ').trim();
    return t.length > 72 ? t.slice(0, 72) + '…' : t;
  }
  if (!o) return '';
  const cand =
    o.Path ??
    o.path ??
    o.AbsolutePath ??
    o.TargetFile ??
    o.DirectoryPath ??
    o.SearchPath ??
    o.CommandLine ??
    o.command ??
    o.Query ??
    o.query ??
    o.Url ??
    o.url ??
    o.file_path ??
    '';
  const s = String(cand).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.includes('/') && !s.includes(' ')) return path.basename(s);
  return s.length > 64 ? s.slice(0, 64) + '…' : s;
}

function formatToolOutput(rawOutput: unknown, content?: unknown): string {
  if (typeof rawOutput === 'string') return rawOutput.slice(0, 1200);
  if (rawOutput && typeof rawOutput === 'object') {
    const r = rawOutput as Record<string, unknown>;
    if (typeof r.output === 'string') return r.output.slice(0, 1200);
    if (typeof r.content === 'string') return r.content.slice(0, 1200);
    if (typeof r.stdout === 'string') return r.stdout.slice(0, 1200);
    if (typeof r.error === 'string') return r.error.slice(0, 1200);
    try {
      return JSON.stringify(rawOutput, null, 2).slice(0, 1200);
    } catch {
      return '';
    }
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === 'content' && rec.content && typeof rec.content === 'object') {
        const inner = rec.content as Record<string, unknown>;
        if (typeof inner.text === 'string') parts.push(inner.text);
      } else if (typeof rec.text === 'string') {
        parts.push(rec.text);
      }
    }
    return parts.join('\n').slice(0, 1200);
  }
  return '';
}

function parseStepsPayload(args: unknown): ChatStepItem[] | null {
  if (!args || typeof args !== 'object') return null;
  let rawSteps: unknown = (args as Record<string, unknown>).steps;
  if (typeof rawSteps === 'string') {
    try { rawSteps = JSON.parse(rawSteps); } catch { return null; }
  }
  if (!Array.isArray(rawSteps)) return null;
  const out: ChatStepItem[] = [];
  for (const s of rawSteps) {
    if (!s || typeof s !== 'object') continue;
    const rec = s as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const st = typeof rec.status === 'string' ? rec.status : 'pending';
    if (!title) continue;
    const status: ChatStepItem['status'] =
      st === 'in_progress' || st === 'done' || st === 'skipped' || st === 'failed' ? st : 'pending';
    out.push({ title, status });
  }
  return out.length > 0 ? out : null;
}

function resolveModelWithEffort(
  reqModel: string,
  reqEffort: string,
  cfg: Readonly<AgyPluginConfig>
): string {
  const effectiveModel = reqModel && reqModel !== 'default' ? reqModel : cfg.defaultModel || '';
  if (!effectiveModel || effectiveModel === 'default') return '';

  const modelHasEmbeddedTier = /-(low|medium|high|xhigh|max)$/i.test(effectiveModel);
  const effectiveEffort =
    reqEffort && reqEffort !== 'default'
      ? reqEffort
      : modelHasEmbeddedTier
        ? 'default'
        : cfg.defaultEffort || 'default';

  if (effectiveEffort && effectiveEffort !== 'default') {
    const base = effectiveModel.replace(/-(low|medium|high|xhigh|max)$/i, '');
    return `${base}-${effectiveEffort}`;
  }
  return effectiveModel;
}

function mapChatModeToAcpMode(mode: ChatMode): string {
  switch (mode) {
    case 'turbo':
      return 'default';
    case 'auto':
      return 'auto';
    case 'accept-edits':
      return 'accept-edits';
    case 'plan':
      return 'plan';
    case 'strict':
      return 'default';
    default:
      return 'auto';
  }
}

type DaemonMode = 'default' | 'sandbox';
type DaemonKey = DaemonMode | `${DaemonMode}:subagent:${string}`;

interface PendingRpc {
  resolve: (res: unknown) => void;
  reject: (err: Error) => void;
}

interface AcpDaemon {
  key: DaemonKey;
  proc: ChildProcess;
  assetRevision: number;
  lineBuf: string;
  stderrBuf: string;
  nextId: number;
  pending: Map<number, PendingRpc>;
  initPromise: Promise<void>;
  closed: boolean;
  stale: boolean;
}

interface TabSessionBinding {
  tabSessionId: string;
  daemonKey: DaemonKey;
  sessionId: string;
  cwd: string;
  addDirsKey: string;
  guardKey: string;
  readOnlyGuard?: boolean;
  commandGuard?: ActiveCommandGuardPolicy;
  disabledTools: string[];
  model: string;
  mode: ChatMode;
  acpMode: string;
  inTurn: boolean;
  turnToken: number;
  providerTurnId?: string;
  activePromptPromise: Promise<void> | null;
  verificationCandidate?: string;
  cancelledByUser: boolean;
  hasActiveWatcher: boolean;
  emittedToolIds: Set<string>;
  delegationCalls: Map<string, NonNullable<ReturnType<typeof delegationActivity>>>;
}

interface PendingPermission {
  requestId: string;
  rpcId: number | string;
  daemon: AcpDaemon;
  tabSessionId: string;
  sessionId: string;
  optionIds: Set<string>;
}

/**
 * Official Antigravity ACP (`agy acp --stdio`) persistent bridge.
 *
 * Mirrors vanilla Antigravity Hub architecture:
 * - One persistent ACP daemon shared across tabs (zero cold-start on follow-ups or model/mode switches)
 * - Live streaming `agent_thought_chunk`, `agent_message_chunk`, `tool_call`/`tool_call_update`
 * - Native `update_focus`, `update_steps`, `session_info_update` (AI auto-title), `available_commands_update`
 * - Interactive `session/request_permission` approvals (auto-approved in turbo mode, inline cards in other modes)
 * - Native multimodal `{ type: 'image', mimeType, data }` content blocks
 * - Clean `session/cancel` without killing the session or causing `[Notice] server restart`
 */
export class AgyPluginBridge {
  private daemons = new Map<DaemonKey, AcpDaemon>();
  private tabBindings = new Map<string, TabSessionBinding>();
  private sessionToTab = new Map<string, string>();
  private nextTurnOrdinal = new Map<string, number>();
  private pendingPermissions = new Map<string, PendingPermission>();
  private oneShotProcs = new Map<string, ChildProcess>();
  private sessionWatchers = new Map<string, () => void>();
  private readonly getConfig: () => Readonly<AgyPluginConfig>;
  private readonly quota: AgyQuotaService;
  private readonly emit: (ev: AgyEvent) => void;
  private assetRevision = 0;
  private cachedVersion: string | null = null;
  private cachedModels: { items: AgyModelOption[]; fetchedAt: number } | null = null;
  private cachedCommands: Array<{ name: string; description: string }> = [];
  private activeAuthLogin: {
    promise: Promise<{ ok: boolean; error?: string }>;
    cancel: () => void;
  } | null = null;
  private disposed = false;

  constructor(opts: {
    getConfig: () => Readonly<AgyPluginConfig>;
    quota: AgyQuotaService;
    emit: (ev: AgyEvent) => void;
  }) {
    this.getConfig = opts.getConfig;
    this.quota = opts.quota;
    this.emit = opts.emit;
  }

  /** Pre-warm the default ACP daemon silently so the first prompt has near-zero startup lag */
  warmup(): void {
    if (this.disposed) return;
    void this.ensureDaemon('default').catch(() => {
      // ignore if agy CLI is unavailable or not yet authenticated
    });
  }

  /** Bumping assetRevision marks active ACP daemons stale so idle ones reload new plugins/MCP */
  bumpAssetRevision(): void {
    this.assetRevision += 1;
    for (const daemon of this.daemons.values()) {
      daemon.stale = true;
      const hasBusyTab = Array.from(this.tabBindings.values()).some(
        (b) => b.daemonKey === daemon.key && b.inTurn
      );
      if (!hasBusyTab) {
        this.shutdownDaemon(daemon.key);
      }
    }
  }

  detectVersion(): string {
    if (this.cachedVersion !== null) return this.cachedVersion;
    try {
      this.cachedVersion = execFileSync(resolveAgyBinary(), ['--version'], {
        encoding: 'utf8',
        timeout: 2000,
        env: buildAgySpawnEnv(),
      }).trim();
    } catch {
      this.cachedVersion = '미설치';
    }
    return this.cachedVersion;
  }

  async listModels(force = false): Promise<AgyModelOption[]> {
    return (await this.listModelCatalog(force)).models;
  }

  listModelCatalog(force = false): Promise<AgentModelCatalog> {
    const cached = (lookupFailed?: boolean): AgentModelCatalog => this.cachedModels
      ? { models: this.cachedModels.items, source: 'cache', lookupFailed,
          observedAt: new Date(this.cachedModels.fetchedAt).toISOString() }
      : { models: FALLBACK_AGY_MODELS, source: 'fallback', lookupFailed, observedAt: null };
    if (!force && this.cachedModels && Date.now() - this.cachedModels.fetchedAt < 300_000) {
      return Promise.resolve(cached());
    }
    return new Promise((resolve) => {
      execFile(
        resolveAgyBinary(),
        ['models'],
        { cwd: os.homedir(), timeout: 12_000, maxBuffer: 256 * 1024, env: buildAgySpawnEnv() },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(cached(true));
            return;
          }
          const parsed: AgyModelOption[] = [];
          const seen = new Set<string>();
          const clean = stdout.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '\n');
          for (const rawLine of clean.split('\n')) {
            const line = rawLine.trim();
            if (!line || line.includes('Fetching available models')) continue;
            const m = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
            if (m) {
              const value = m[1].trim();
              const label = m[2].trim();
              if (!seen.has(value)) {
                seen.add(value);
                parsed.push({ value, label });
              }
            }
          }
          if (!parsed.length) {
            resolve(cached(true));
            return;
          }
          const fetchedAt = Date.now();
          this.cachedModels = { items: parsed, fetchedAt };
          resolve({ models: parsed, source: 'live', observedAt: new Date(fetchedAt).toISOString() });
        }
      );
    });
  }

  watchSession(tabSessionId: string, conversationId: string): SessionMetrics | null {
    this.unwatchSession(tabSessionId);
    const initial = analyzeSingleSession(conversationId, this.quota.getCachedSnapshot());
    const stop = watchSingleSession(
      conversationId,
      () => this.quota.getCachedSnapshot(),
      (metrics) => {
        this.emit({ type: 'metrics', tabSessionId, metrics });
      }
    );
    this.sessionWatchers.set(tabSessionId, stop);
    return initial;
  }

  unwatchSession(tabSessionId: string): void {
    const prev = this.sessionWatchers.get(tabSessionId);
    if (prev) {
      prev();
      this.sessionWatchers.delete(tabSessionId);
    }
  }

  cancelTurn(tabSessionId: string): void {
    if (this.killOneShot(tabSessionId)) {
      this.emit({ type: 'done', tabSessionId, exitCode: 0 });
    }
    this.cancelPendingPermissionsForTab(tabSessionId);

    const binding = this.tabBindings.get(tabSessionId);
    if (!binding || !binding.inTurn) return;
    binding.cancelledByUser = true;

    const daemon = this.daemons.get(binding.daemonKey);
    if (daemon && !daemon.closed) {
      this.sendNotification(daemon, 'session/cancel', { sessionId: binding.sessionId });
    }
  }

  submitAuthCode(tabSessionId: string, code: string): boolean {
    const oneShot = this.oneShotProcs.get(tabSessionId);
    if (oneShot && !oneShot.killed && oneShot.stdin?.writable) {
      oneShot.stdin.write(code.trim() + '\n');
      return true;
    }
    return false;
  }

  private emitAuthRequired(tabSessionId: string): void {
    this.emit({
      type: 'auth_required',
      tabSessionId,
      title: 'agy CLI 로그인 필요',
      mode: 'acp',
      message:
        '로컬 agy CLI 로그인이 풀렸습니다. 아래 버튼을 누르면 브라우저에서 공식 agy CLI 로그인을 바로 완료할 수 있습니다.',
      methods: DEFAULT_ACP_AUTH_METHODS,
    });
  }

  /**
   * Triggers the official `agy acp` native loopback CLI sign-in (`authenticate` JSON-RPC).
   * Opens the user's browser, listens on `http://localhost:<port>/auth/callback`, persists credentials
   * directly into the local `agy` CLI store, and refreshes models + quota on completion.
   */
  async startCliLogin(methodId = 'oauth-personal'): Promise<{ ok: boolean; error?: string }> {
    if (this.activeAuthLogin) {
      return this.activeAuthLogin.promise;
    }

    const chosenMethod = methodId?.trim() || 'oauth-personal';
    let cancelled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      this.shutdownDaemon('default');
    };

    const promise = (async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        const daemon = await this.ensureDaemon('default');
        if (cancelled) return { ok: false, error: '로그인이 취소되었습니다.' };

        await new Promise<void>((resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            cancel();
            reject(new Error('로그인 대기 시간이 초과되었습니다 (3분). 다시 시도해 주세요.'));
          }, 180_000);

          this.sendRequest(daemon, 'authenticate', { methodId: chosenMethod })
            .then(() => {
              if (timeoutHandle) {
                clearTimeout(timeoutHandle);
                timeoutHandle = null;
              }
              resolve();
            })
            .catch((err) => {
              if (timeoutHandle) {
                clearTimeout(timeoutHandle);
                timeoutHandle = null;
              }
              reject(err);
            });
        });

        if (cancelled) return { ok: false, error: '로그인이 취소되었습니다.' };

        // Reset any secondary sandbox daemon so it picks up the fresh CLI credentials
        this.shutdownDaemon('sandbox');
        this.cachedModels = null;
        void this.listModels(true);
        void this.quota.fetchLiveQuota(true);
        this.emit({ type: 'auth_cleared', tabSessionId: '' });
        return { ok: true };
      } catch (err) {
        if (cancelled) return { ok: false, error: '로그인이 취소되었습니다.' };
        const raw = err instanceof Error ? err.message : String(err);
        if (/cancel/i.test(raw)) {
          return { ok: false, error: '로그인이 취소되었습니다.' };
        }
        return { ok: false, error: raw || 'agy CLI 로그인에 실패했습니다.' };
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        this.activeAuthLogin = null;
      }
    })();

    this.activeAuthLogin = { promise, cancel };
    return promise;
  }

  cancelCliLogin(): boolean {
    if (!this.activeAuthLogin) return false;
    this.activeAuthLogin.cancel();
    return true;
  }

  respondPermission(tabSessionId: string, requestId: string, optionId: string | null): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || pending.tabSessionId !== tabSessionId) return false;
    this.pendingPermissions.delete(requestId);

    if (!pending.daemon.closed) {
      const result = optionId && pending.optionIds.has(optionId)
        ? { outcome: { outcome: 'selected', optionId } }
        : { outcome: { outcome: 'cancelled' } };
      this.sendJsonRpcResponse(pending.daemon, pending.rpcId, result);
    }
    this.emit({ type: 'permission_cleared', tabSessionId, requestId });
    return true;
  }

  async sendPrompt(req: AgySendPromptRequest & SubagentAssets & Pick<AgentSendPromptRequest, 'commandGuard' | 'crewMcps' | 'crewSkills'>): Promise<{ ok: boolean; error?: string; authRequired?: boolean }> {
    this.killOneShot(req.tabSessionId);

    const trimmed = req.prompt.trim();
    const hasAttachments = Array.isArray(req.images) && req.images.length > 0;
    if (!trimmed && !hasAttachments) return { ok: false, error: '빈 메시지입니다.' };

    // CLI-only meta commands (`/usage`, `/help`, `/changelog`)
    if (req.isSubagent !== true && CLI_ONLY_SLASH_RE.test(trimmed)) {
      return this.sendOneShotCommand(req);
    }

    const cfg = this.getConfig();
    const effectiveMode: ChatMode = req.mode || cfg.localPermission || 'turbo';
    const daemonMode: DaemonMode = effectiveMode === 'strict' || req.readOnlyGuard ? 'sandbox' : 'default';
    const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : os.homedir();
    const addDirs = Array.isArray(req.addDirs)
      ? Array.from(new Set(req.addDirs.filter((d) => d && d !== cwd && fs.existsSync(d))))
      : [];
    const addDirsKey = addDirs.join('|');
    const desiredModel = resolveModelWithEffort(req.model, req.effort, cfg);
    const activeCommandGuard = req.commandGuard ?? resolveActiveCommandGuard(DEFAULT_COMMAND_GUARD_CONFIG, req.readOnlyGuard ? 'read' : 'readWrite');
    const blockedGuardTools = getBlockedCommandGuardTools(activeCommandGuard);
    const hasGuardBlocks = blockedGuardTools.length > 0;
    const desiredAcpMode = mapChatModeToAcpMode(req.readOnlyGuard || hasGuardBlocks ? 'strict' : effectiveMode);

    let daemon: AcpDaemon;
    let daemonKey: DaemonKey = daemonMode;
    try {
      const configDir = req.isSubagent === true ? prepareAgySubagentConfig(req) : undefined;
      if (configDir) daemonKey = `${daemonMode}:subagent:${path.basename(configDir)}`;
      // If daemon was marked stale by Layer 2 asset toggle and idle, respawn fresh
      const existingDaemon = this.daemons.get(daemonKey);
      if (existingDaemon?.stale) {
        const hasBusyTab = Array.from(this.tabBindings.values()).some(
          (b) => b.daemonKey === daemonKey && b.inTurn
        );
        if (!hasBusyTab) this.shutdownDaemon(daemonKey);
      }
      daemon = await this.ensureDaemon(daemonKey, configDir);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const disabledTools = [...new Set([
      'invoke_subagent', 'define_subagent', 'manage_subagents', 'send_message', 'run_workflow', 'swarm',
      ...mapCommandGuardBlockedToolsToAgyDisabled(activeCommandGuard),
    ])];
    const crewMcpToken = req.crewMcpToken;
    const guardKey = JSON.stringify([req.readOnlyGuard, activeCommandGuard, disabledTools, req.systemPromptAppend, req.crewMcps, req.crewSkills, req.crewMcpBridgePath, req.crewMcpUrl, crewMcpToken]);
    let binding = this.tabBindings.get(req.tabSessionId);
    if (binding?.inTurn && binding.guardKey !== guardKey) {
      return { ok: false, error: 'Cannot change tool policy while an Antigravity turn is active.' };
    }
    const canReuseBinding = Boolean(
      binding &&
        binding.daemonKey === daemonKey &&
        binding.sessionId &&
        (!req.agyConversationId || binding.sessionId === req.agyConversationId) &&
        binding.cwd === cwd &&
        binding.addDirsKey === addDirsKey && binding.guardKey === guardKey
    );

    let newConversation = false;
    if (!canReuseBinding || !binding) {
      const previousTab = req.agyConversationId ? this.sessionToTab.get(req.agyConversationId) : undefined;
      const previousBinding = previousTab ? this.tabBindings.get(previousTab) : undefined;
      if (previousBinding?.inTurn || previousBinding?.activePromptPromise) return { ok: false, error: '이 Antigravity 대화에서 응답이 진행 중입니다.' };
      let sessionId: string | null = null;
      let resumedModels: AgyModelOption[] | null = null;
      const orchestratorMcp = !req.isSubagent && req.crewMcpBridgePath && req.crewMcpUrl && crewMcpToken
        ? [{
            name: 'crew_orchestrator',
            command: process.execPath,
            args: [req.crewMcpBridgePath],
            env: [
              { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
              { name: 'CREW_MCP_URL', value: req.crewMcpUrl },
              { name: 'CREW_MCP_TOKEN', value: crewMcpToken },
            ],
          }]
        : [];
      const activeCrewMcps = (req.crewMcps ?? []).filter(({ name }) => !/^crew_orchestrator(?:$|[_-])/.test(name.trim().toLowerCase()));
      const mcpPrompt = activeCrewMcps.length ? [
        '# 사용 가능한 크루 MCP',
        ...activeCrewMcps.map(({ name, description }) =>
          '- ' + [name, description].filter(Boolean).join(': ').replace(/\s+/g, ' ').trim()),
      ].join('\n') : undefined;
      const mcpServers = [
        ...orchestratorMcp,
        ...activeCrewMcps
          .map(({ name, transport, command, args, env, url, headers }) =>
            transport === 'stdio'
              ? { name, command, args: args ?? [], env: Object.entries(env ?? {}).map(([name, value]) => ({ name, value })) }
              : { name, type: transport, url, headers: Object.entries(headers ?? {}).map(([name, value]) => ({ name, value })) }),
      ];
      const append = [req.systemPromptAppend, mcpPrompt, crewSkillPrompt(req.crewSkills), formatCommandGuardPromptNote(activeCommandGuard)].filter(Boolean).join('\n\n');
      const agyMeta: Record<string, unknown> = {
        disabledTools,
        ...(append ? { systemPrompt: { append } } : {}),
        ...(mcpServers.length > 0 ? { eagerMcpServers: mcpServers.map(({ name }) => name) } : {}),
      };

      if (req.agyConversationId) {
        try {
          let res: Record<string, unknown>;
          try {
            res = (await this.sendRequest(daemon, 'session/resume', {
              sessionId: req.agyConversationId,
              cwd,
              ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
              mcpServers,
              _meta: { antigravity: agyMeta },
            })) as Record<string, unknown>;
          } catch (metaErr) {
            if (isAuthRequiredError(metaErr) || req.readOnlyGuard || hasGuardBlocks || mcpServers.length || req.crewSkills?.length) throw metaErr;
            res = (await this.sendRequest(daemon, 'session/resume', {
              sessionId: req.agyConversationId,
              cwd,
              ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
              mcpServers: [],
            })) as Record<string, unknown>;
          }
          if (typeof res?.sessionId === 'string' && res.sessionId !== req.agyConversationId) {
            return { ok: false, error: 'Antigravity가 다른 대화 ID를 반환했습니다. 새 대화를 만들지 않았습니다.' };
          }
          sessionId = req.agyConversationId;
          resumedModels = this.extractAvailableModels(res);
        } catch (err) {
          if (isAuthRequiredError(err)) {
            this.emitAuthRequired(req.tabSessionId);
            return {
              ok: false,
              authRequired: true,
              error: 'agy CLI 로그인이 필요합니다.',
            };
          }
          return { ok: false, error: '기존 Antigravity 대화를 이어 열 수 없습니다. 새 대화를 만들지 않았습니다.' };
        }
      }

      if (!sessionId) {
        try {
          let res: Record<string, unknown>;
          try {
            res = (await this.sendRequest(daemon, 'session/new', {
              cwd,
              ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
              mcpServers,
              _meta: { antigravity: agyMeta },
            })) as Record<string, unknown>;
          } catch (metaErr) {
            if (isAuthRequiredError(metaErr) || req.readOnlyGuard || hasGuardBlocks || mcpServers.length || req.crewSkills?.length) throw metaErr;
            // Graceful fallback for older agy CLI versions that reject _meta or mcpServers shape
            res = (await this.sendRequest(daemon, 'session/new', {
              cwd,
              ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
              mcpServers: [],
            })) as Record<string, unknown>;
          }
          sessionId = typeof res?.sessionId === 'string' ? res.sessionId : '';
          newConversation = true;
          resumedModels = this.extractAvailableModels(res);
        } catch (err) {
          if (isAuthRequiredError(err)) {
            this.emitAuthRequired(req.tabSessionId);
            return {
              ok: false,
              authRequired: true,
              error: 'agy CLI 로그인이 필요합니다.',
            };
          }
          const rawMsg = err instanceof Error ? err.message : 'ACP 세션 생성에 실패했습니다.';
          return {
            ok: false,
            error: rawMsg,
          };
        }
      }

      if (!sessionId) {
        return { ok: false, error: 'ACP 세션 ID를 받지 못했습니다.' };
      }

      if (resumedModels && resumedModels.length > 0) {
        this.cachedModels = { items: resumedModels, fetchedAt: Date.now() };
      }

      const oldTab = this.sessionToTab.get(sessionId);
      const incumbent = oldTab ? this.tabBindings.get(oldTab) : undefined;
      if (incumbent?.inTurn || incumbent?.activePromptPromise) return { ok: false, error: '이 Antigravity 대화에서 응답이 진행 중입니다.' };
      if (binding && this.sessionToTab.get(binding.sessionId) === req.tabSessionId) this.sessionToTab.delete(binding.sessionId);
      if (oldTab && oldTab !== req.tabSessionId) {
        this.tabBindings.delete(oldTab);
        this.cancelPendingPermissionsForTab(oldTab);
      }
      binding = {
        tabSessionId: req.tabSessionId,
        daemonKey,
        sessionId,
        cwd,
        addDirsKey,
        guardKey,
        readOnlyGuard: req.readOnlyGuard,
        commandGuard: activeCommandGuard,
        disabledTools,
        model: '',
        mode: effectiveMode,
        acpMode: '',
        inTurn: false,
        turnToken: 0,
        activePromptPromise: null,
        cancelledByUser: false,
        hasActiveWatcher: false,
        emittedToolIds: new Set<string>(),
          delegationCalls: new Map(),
      };

      this.tabBindings.set(req.tabSessionId, binding);
      this.sessionToTab.set(sessionId, req.tabSessionId);

      registerOwnSession({
        conversationId: sessionId,
        title: req.agyConversationId ? undefined : trimmed.replace(/\s+/g, ' ').slice(0, 40),
        cwd,
      });

      this.emit({
        type: 'session_init',
        tabSessionId: req.tabSessionId,
        agyConversationId: sessionId,
      });
      this.ensureWatcher(binding);

      if (this.cachedCommands.length > 0) {
        this.emit({ type: 'commands_update', commands: this.cachedCommands });
      }
    }

    // ACP updates are scoped to the session, not the prompt. Never overlap two prompts.
    if (binding.activePromptPromise) {
      if (!binding.cancelledByUser) {
        binding.cancelledByUser = true;
        this.sendNotification(daemon, 'session/cancel', { sessionId: binding.sessionId });
      }
      await Promise.race([
        binding.activePromptPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    }

    if (binding.activePromptPromise || binding.inTurn) return { ok: false, error: '이 Antigravity 대화에서 응답이 진행 중입니다.' };
    binding.providerTurnId = undefined;
    const myTurnToken = binding.turnToken + 1;
    binding.turnToken = myTurnToken;
    binding.mode = effectiveMode;
    binding.inTurn = true;
    binding.cancelledByUser = false;
    binding.verificationCandidate = '';
    binding.emittedToolIds.clear();

    // Live model switch with ZERO worker restart
    if (desiredModel && binding.model !== desiredModel) {
      try {
        await this.sendRequest(daemon, 'session/set_model', {
          sessionId: binding.sessionId,
          modelId: desiredModel,
        });
        binding.model = desiredModel;
      } catch {
        // Non-fatal: continue with server default if model alias unsupported
      }
    }

    // Live mode switch with ZERO worker restart
    if (binding.acpMode !== desiredAcpMode) {
      try {
        await this.sendRequest(daemon, 'session/set_mode', {
          sessionId: binding.sessionId,
          modeId: desiredAcpMode,
        });
        binding.acpMode = desiredAcpMode;
      } catch {
        if (daemon.closed || effectiveMode === 'turbo' || req.readOnlyGuard || hasGuardBlocks) {
          binding.inTurn = false;
          return { ok: false, error: 'Antigravity could not enable host-mediated approval.' };
        }
      }
    }

    if (daemon.closed || !binding.inTurn) return { ok: false, error: 'Antigravity ACP 연결이 종료되었습니다.' };

    const contentBlocks = this.buildPromptBlocks(trimmed, req.images);
    // Reserve the next input boundary even if the preceding prompt is not on disk yet.
    const ordinal = newConversation ? 0 : Math.max(
      countAgyTranscriptTurns(binding.sessionId), this.nextTurnOrdinal.get(binding.sessionId) ?? 0,
    );
    this.nextTurnOrdinal.set(binding.sessionId, ordinal + 1);
    const providerTurnId = agyTurnId(ordinal);
    binding.providerTurnId = providerTurnId;
    this.emit({ type: 'turn_start', tabSessionId: binding.tabSessionId, providerTurnId });

    // Fire `session/prompt` asynchronously — return `{ ok: true }` right away so UI streams live!
    const activeBinding = binding;
    const requestedAt = Math.floor(Date.now() / 1000) * 1000;
    const releaseUnrecordedTurn = () => {
      if (activeBinding.turnToken !== myTurnToken || activeBinding.inTurn ||
          this.nextTurnOrdinal.get(activeBinding.sessionId) !== ordinal + 1) return false;
      const recorded = countAgyTranscriptTurns(activeBinding.sessionId);
      if (recorded > ordinal) return false;
      this.nextTurnOrdinal.set(activeBinding.sessionId, recorded);
      return true;
    };
    const promptPromise = this.sendRequest(daemon, 'session/prompt', {
      sessionId: activeBinding.sessionId,
      prompt: contentBlocks,
    })
      .then((res) => {
        if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;
        activeBinding.inTurn = false;
        this.cancelPendingPermissionsForTab(activeBinding.tabSessionId);

        const rec = res && typeof res === 'object' ? (res as Record<string, unknown>) : {};
        const stopReason = typeof rec.stopReason === 'string' ? rec.stopReason : '';

        registerOwnSession({ conversationId: activeBinding.sessionId, cwd: activeBinding.cwd });
        this.ensureWatcher(activeBinding);
        const metrics = analyzeSingleSession(
          activeBinding.sessionId,
          this.quota.getCachedSnapshot()
        );
        if (metrics) {
          this.emit({ type: 'metrics', tabSessionId: activeBinding.tabSessionId, metrics });
        }

        const isCancelled = activeBinding.cancelledByUser;
        const verificationText = VERIFICATION_REQUIRED_RE.test(activeBinding.verificationCandidate?.trimStart() ?? '');
        const transcriptPath = !isCancelled && verificationText ? resolveTranscriptPath(activeBinding.sessionId) : null;
        const transcript = transcriptPath ? readTailMetrics(transcriptPath) : undefined;
        const requestAt = transcript?.latestUserRequestAt ?? 0;
        const verificationRequired = verificationText && (stopReason === 'refusal' ||
          (requestAt >= requestedAt && (transcript?.latestAssistantResponseAt ?? 0) < requestAt));
        const error = isCancelled ? undefined : verificationRequired ? VERIFICATION_REQUIRED_ERROR
          : ACP_FAILED_STOPS.has(stopReason) ? 'Antigravity가 응답을 완료하지 못했습니다.' : undefined;
        const safeStop = stopReason === 'end_turn' || ACP_FAILED_STOPS.has(stopReason)
          ? stopReason : stopReason ? 'other' : 'missing';
        console.info('[agent-agy] ACP prompt result', { stopReason: safeStop, outcome: isCancelled ? 'cancelled' : verificationRequired ? 'verification_required' : error ? 'failed' : 'completed' });
        const unrecordedTurn = (error || isCancelled || ACP_FAILED_STOPS.has(stopReason)) && releaseUnrecordedTurn();
        this.emit({ type: 'done', tabSessionId: activeBinding.tabSessionId, providerTurnId,
          ...(unrecordedTurn ? { unrecordedTurn: true } : {}), exitCode: error ? 1 : 0, error });
      })
      .catch((err) => {
        if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;
        activeBinding.inTurn = false;
        this.cancelPendingPermissionsForTab(activeBinding.tabSessionId);

        const msg = err instanceof Error ? err.message : String(err);
        const isCancelled = activeBinding.cancelledByUser;
        const verificationRequired = !isCancelled && VERIFICATION_REQUIRED_RE.test(msg.trim());
        const needsAuth = !isCancelled && !verificationRequired && isAuthRequiredError(msg);
        const code = err && typeof err === 'object' && 'code' in err && Number.isSafeInteger(err.code) ? err.code : undefined;
        console.info('[agent-agy] ACP prompt error', { code, outcome: isCancelled ? 'cancelled' : verificationRequired ? 'verification_required' : needsAuth ? 'auth_required' : 'failed' });

        const metrics = analyzeSingleSession(
          activeBinding.sessionId,
          this.quota.getCachedSnapshot()
        );
        if (metrics) {
          this.emit({ type: 'metrics', tabSessionId: activeBinding.tabSessionId, metrics });
        }

        this.emit({
          type: 'done',
          tabSessionId: activeBinding.tabSessionId,
          providerTurnId,
          ...(releaseUnrecordedTurn() ? { unrecordedTurn: true } : {}),
          exitCode: isCancelled ? 0 : 1,
          error: isCancelled ? undefined : verificationRequired ? VERIFICATION_REQUIRED_ERROR : needsAuth ? 'Antigravity에 로그인한 뒤 다시 보내세요.' : msg || 'Antigravity가 응답을 완료하지 못했습니다.',
        });
        if (needsAuth) {
          this.emitAuthRequired(activeBinding.tabSessionId);
        }
      })
      .finally(() => {
        if (activeBinding.turnToken === myTurnToken) {
          activeBinding.activePromptPromise = null;
        }
      });

    activeBinding.activePromptPromise = promptPromise;
    return { ok: true };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelCliLogin();
    for (const id of [...this.oneShotProcs.keys()]) {
      this.killOneShot(id);
    }
    for (const key of [...this.daemons.keys()]) {
      this.shutdownDaemon(key);
    }
    for (const id of [...this.sessionWatchers.keys()]) {
      this.unwatchSession(id);
    }
    this.tabBindings.clear();
    this.sessionToTab.clear();
    this.nextTurnOrdinal.clear();
    this.pendingPermissions.clear();
  }

  // ---------------------------------------------------------------------------
  // Persistent ACP Daemon Lifecycle & JSON-RPC Transport
  // ---------------------------------------------------------------------------

  private async ensureDaemon(key: DaemonKey, configDir?: string): Promise<AcpDaemon> {
    const existing = this.daemons.get(key);
    if (existing && !existing.closed && !existing.proc.killed) {
      await existing.initPromise;
      return existing;
    }

    const agyBin = resolveAgyBinary();
    const args = ['acp', '--stdio'];
    if (key === 'sandbox' || key.startsWith('sandbox:')) {
      args.push('--sandbox');
    }
    if (configDir) args.push('--gemini-dir', configDir, '--include-default-customizations=false');

    const proc = spawn(agyBin, args, {
      cwd: os.homedir(),
      env: buildAgySpawnEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    proc.stdin?.on('error', () => {
      // ignore EPIPE on shutdown
    });

    let resolveInit!: () => void;
    let rejectInit!: (err: Error) => void;
    const initPromise = new Promise<void>((res, rej) => {
      resolveInit = res;
      rejectInit = rej;
    });

    const daemon: AcpDaemon = {
      key,
      proc,
      assetRevision: this.assetRevision,
      lineBuf: '',
      stderrBuf: '',
      nextId: 1,
      pending: new Map(),
      initPromise,
      closed: false,
      stale: false,
    };

    this.daemons.set(key, daemon);

    proc.stdout?.on('data', (buf: Buffer) => {
      daemon.lineBuf += buf.toString('utf8');
      let nl = daemon.lineBuf.indexOf('\n');
      while (nl !== -1) {
        const line = daemon.lineBuf.slice(0, nl).trim();
        daemon.lineBuf = daemon.lineBuf.slice(nl + 1);
        if (line && line.startsWith('{')) {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            this.handleAcpMessage(daemon, msg);
          } catch {
            // ignore non-JSON log line
          }
        }
        nl = daemon.lineBuf.indexOf('\n');
      }
    });

    proc.stderr?.on('data', (buf: Buffer) => {
      const chunk = buf.toString('utf8');
      daemon.stderrBuf = (daemon.stderrBuf + chunk).slice(-8192);
      const urlMatch = chunk.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth[^\s]+/);
      if (urlMatch) {
        for (const binding of this.tabBindings.values()) {
          if (binding.daemonKey === key && binding.inTurn) {
            this.emit({
              type: 'auth_required',
              tabSessionId: binding.tabSessionId,
              url: urlMatch[0],
              message: 'agy CLI Google 로그인이 필요합니다. 브라우저에서 인증 후 코드를 붙여넣으세요.',
            });
          }
        }
      }
    });

    const handleClose = (reason: string) => {
      if (daemon.closed) return;
      daemon.closed = true;
      if (this.daemons.get(key) === daemon) {
        this.daemons.delete(key);
      }

      const err = new Error(reason);
      rejectInit(err);
      for (const p of daemon.pending.values()) {
        p.reject(err);
      }
      daemon.pending.clear();

      // Clear bindings associated with this dead daemon
      for (const [tabId, binding] of [...this.tabBindings.entries()]) {
        if (binding.daemonKey !== key) continue;
        this.cancelPendingPermissionsForTab(tabId);
        if (binding.inTurn) {
          binding.inTurn = false;
          this.emit({
            type: 'done',
            tabSessionId: tabId,
            providerTurnId: binding.providerTurnId,
            exitCode: 1,
            error: binding.cancelledByUser ? undefined : reason,
          });
        }
        this.sessionToTab.delete(binding.sessionId);
        this.tabBindings.delete(tabId);
      }
    };

    proc.on('error', (err) => {
      handleClose(err instanceof Error ? err.message : String(err));
    });
    proc.on('close', (code) => {
      const tail = daemon.stderrBuf
        .trim()
        .split('\n')
        .filter((l) => l.trim() && !l.trim().startsWith('warning:'))
        .slice(-3)
        .join('\n');
      handleClose(tail || `agy acp 종료됨 (code ${code ?? 0})`);
    });

    // Perform JSON-RPC `initialize` handshake
    void this.sendRequest(daemon, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'BDDevCrew', version: '0.1.0' },
    })
      .then(() => resolveInit())
      .catch((err) => {
        const e = err instanceof Error ? err : new Error(String(err));
        rejectInit(e);
        this.shutdownDaemon(key);
      });

    await initPromise;
    return daemon;
  }

  private shutdownDaemon(key: DaemonKey): void {
    const daemon = this.daemons.get(key);
    if (!daemon) return;
    this.daemons.delete(key);
    daemon.closed = true;
    try {
      if (!daemon.proc.killed) daemon.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    for (const [tabId, binding] of [...this.tabBindings.entries()]) {
      if (binding.daemonKey !== key) continue;
      this.sessionToTab.delete(binding.sessionId);
      this.tabBindings.delete(tabId);
    }
  }

  private sendRequest(
    daemon: AcpDaemon,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (daemon.closed || !daemon.proc.stdin?.writable) {
      return Promise.reject(new Error('agy acp 프로세스가 연결되어 있지 않습니다.'));
    }
    const id = daemon.nextId++;
    return new Promise((resolve, reject) => {
      daemon.pending.set(id, { resolve, reject });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      try {
        daemon.proc.stdin!.write(payload);
      } catch (err) {
        daemon.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(
    daemon: AcpDaemon,
    method: string,
    params: Record<string, unknown>
  ): void {
    if (daemon.closed || !daemon.proc.stdin?.writable) return;
    try {
      daemon.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      // ignore
    }
  }

  private sendJsonRpcResponse(daemon: AcpDaemon, id: number | string, result: unknown): void {
    if (daemon.closed || !daemon.proc.stdin?.writable) return;
    try {
      daemon.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    } catch {
      // ignore
    }
  }

  private sendJsonRpcError(
    daemon: AcpDaemon,
    id: number | string,
    code: number,
    message: string
  ): void {
    if (daemon.closed || !daemon.proc.stdin?.writable) return;
    try {
      daemon.proc.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n'
      );
    } catch {
      // ignore
    }
  }

  private handleAcpMessage(daemon: AcpDaemon, msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : '';

    // 1. JSON-RPC Response to our request
    if (hasId && !method) {
      const idNum = Number(msg.id);
      const pending = daemon.pending.get(idNum);
      if (!pending) return;
      daemon.pending.delete(idNum);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        const errMsg =
          typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj);
        pending.reject(Object.assign(new Error(errMsg), { code: Number.isSafeInteger(errObj.code) ? errObj.code : undefined }));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server -> Client Request (e.g., `session/request_permission`)
    if (hasId && method) {
      if (method === 'session/request_permission') {
        this.handlePermissionRequest(
          daemon,
          msg.id as number | string,
          (msg.params || {}) as Record<string, unknown>
        );
        return;
      }
      this.sendJsonRpcError(daemon, msg.id as number | string, -32601, `Unsupported method: ${method}`);
      return;
    }

    // 3. Server Notification (`session/update`)
    if (method === 'session/update') {
      const params = (msg.params || {}) as Record<string, unknown>;
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      const update =
        params.update && typeof params.update === 'object'
          ? (params.update as Record<string, unknown>)
          : null;
      if (update) {
        this.handleSessionUpdate(sessionId, update);
      }
    }
  }

  private handlePermissionRequest(
    daemon: AcpDaemon,
    rpcId: number | string,
    params: Record<string, unknown>
  ): void {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const tabSessionId = this.sessionToTab.get(sessionId);
    const binding = tabSessionId ? this.tabBindings.get(tabSessionId) : undefined;

    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options: PermissionOption[] = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .map((o) => ({
        optionId: String(o.optionId || ''),
        name: String(o.name || o.optionId || '허용'),
        kind: typeof o.kind === 'string' ? o.kind : undefined,
      }))
      .filter((o) => Boolean(o.optionId));

    const tc =
      params.toolCall && typeof params.toolCall === 'object'
        ? (params.toolCall as Record<string, unknown>)
        : {};
    const toolName = String(tc.name || 'tool');
    const title = String(tc.title || toolName);
    const rawInputObj = tc.rawInput ?? tc.args;
    const input = rawInputObj && typeof rawInputObj === 'object' ? rawInputObj as Record<string, unknown> : {};
    const kind = String(tc.kind ?? '').toLowerCase();
    const tool = toolName.toLowerCase();
    const isMcp = isMcpToolName(toolName);
    const builtinGuardTool = classifyAgyBuiltinCommandGuardTool(toolName, kind, input);
    const blockedByGuard = Boolean(builtinGuardTool && binding?.commandGuard && !binding.commandGuard.allowedTools[builtinGuardTool]);
    const shell = !isMcp && builtinGuardTool === 'Bash';
    const command = shell ? shellCommandText(input.command ?? input.cmd ?? rawInputObj) : '';
    const dangerous = shell && (!command || checkDangerousCommand(command));
    const blocked = !isMcp && Boolean(binding?.disabledTools.some((name) => {
      const normalized = name.toLowerCase();
      return normalized === tool || (normalized === 'bash' && shell);
    }));
    const deny = !binding?.inTurn || blocked || blockedByGuard;
    const allow = binding && !deny && !dangerous && (binding.readOnlyGuard || binding.mode === 'turbo');
    if (deny || allow) {
      const option = deny
        ? options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always')
        : options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow');
      this.sendJsonRpcResponse(daemon, rpcId, {
        outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
      });
      return;
    }
    if (!binding) return;
    const argsSummary = summarizeToolArgs(toolName, title, rawInputObj);
    let rawInput: string | undefined;
    if (rawInputObj && typeof rawInputObj === 'object') {
      try {
        rawInput = JSON.stringify(rawInputObj, null, 2).slice(0, 1200);
      } catch {
        rawInput = undefined;
      }
    }

    const requestId = `perm-${rpcId}-${Date.now().toString(36)}`;
    const offeredOptions = dangerous ? options.filter((option) => option.kind !== 'allow_always') : options;
    this.pendingPermissions.set(requestId, {
      requestId,
      rpcId,
      daemon,
      tabSessionId: binding.tabSessionId,
      sessionId,
      optionIds: new Set(offeredOptions.map((option) => option.optionId)),
    });

    this.emit({
      type: 'permission_request',
      tabSessionId: binding.tabSessionId,
      request: {
        requestId,
        toolName,
        title,
        argsSummary,
        rawInput,
        options: offeredOptions,
      },
    });
  }

  private handleSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    const updateType = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

    // Available slash commands & active skills apply globally to all chat panes
    if (updateType === 'available_commands_update') {
      const rawCmds = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      const parsed = rawCmds
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c) => ({
          name: String(c.name || '').trim(),
          description: String(c.description || '').trim(),
        }))
        .filter((c) => Boolean(c.name));
      if (parsed.length > 0) {
        this.cachedCommands = parsed;
        this.emit({ type: 'commands_update', commands: parsed });
      }
      return;
    }

    const tabSessionId = this.sessionToTab.get(sessionId);
    if (!tabSessionId) return;
    const binding = this.tabBindings.get(tabSessionId);
    if (!binding) return;

    if (updateType === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      if (title) {
        registerOwnSession({ conversationId: sessionId, title, cwd: binding.cwd });
        this.emit({ type: 'session_title', tabSessionId, title });
      }
      return;
    }

    if (updateType === 'usage_update') {
      const used = Number(update.used || 0);
      const size = Number(update.size || 0);
      if (used > 0 || size > 0) {
        this.emit({ type: 'usage_delta', tabSessionId, used, size });
      }
      return;
    }

    if ((binding.cancelledByUser || !binding.inTurn) &&
        !(updateType === 'tool_call_update' && binding.delegationCalls.has(String(update.toolCallId)))) return;

    const emitTurn = (ev: Exclude<Extract<AgyEvent, { providerTurnId?: string }>, { type: 'turn_start' }>) =>
      this.emit({ ...ev, providerTurnId: binding.inTurn ? binding.providerTurnId : undefined });

    if (updateType === 'agent_thought_chunk') {
      const content =
        update.content && typeof update.content === 'object'
          ? (update.content as Record<string, unknown>)
          : null;
      const text = typeof content?.text === 'string' ? content.text : '';
      if (text) {
        emitTurn({ type: 'thinking_delta', tabSessionId, delta: text });
      }
      return;
    }

    if (updateType === 'agent_message_chunk') {
      const content =
        update.content && typeof update.content === 'object'
          ? (update.content as Record<string, unknown>)
          : null;
      const text = typeof content?.text === 'string' ? content.text : '';
      if (text) {
        if (binding.verificationCandidate !== undefined) {
          const candidate = binding.verificationCandidate + text;
          binding.verificationCandidate = candidate.trimStart().slice(0, 64);
        }
        emitTurn({ type: 'text_delta', tabSessionId, delta: text });
        return;
      }
      if (content?.type === 'image') {
        binding.verificationCandidate = undefined;
        const uri = typeof content.uri === 'string' ? content.uri.trim() : '';
        const data = typeof content.data === 'string' ? content.data.trim() : '';
        const mimeType = typeof content.mimeType === 'string' ? content.mimeType.trim() : '';
        if (uri) {
          emitTurn({ type: 'text_delta', tabSessionId, delta: `\n\n![image](${uri})\n\n` });
        } else if (data && /^image\/(png|jpeg|jpg|webp|gif|avif|bmp)$/i.test(mimeType)) {
          emitTurn({ type: 'text_delta', tabSessionId, delta: `\n\n![image](data:${mimeType};base64,${data})\n\n` });
        }
      }
      return;
    }

    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      const toolId = String(update.toolCallId || `tool-${Date.now()}`);
      const toolName = String(update.name || 'tool');
      const title = typeof update.title === 'string' ? update.title : undefined;
      const kind = typeof update.kind === 'string' ? update.kind : undefined;
      const status = typeof update.status === 'string' ? update.status : '';
      const rawArgs = update.args ?? update.rawInput;

      // Special native Antigravity meta-tools: live focus & step checklist!
      if (toolName === 'update_focus') {
        const focusText =
          rawArgs && typeof rawArgs === 'object'
            ? String((rawArgs as Record<string, unknown>).focus || '').trim()
            : '';
        if (focusText) {
          emitTurn({ type: 'focus_update', tabSessionId, focus: focusText });
        }
        return;
      }

      if (toolName === 'update_steps') {
        const steps = parseStepsPayload(rawArgs);
        if (steps) {
          emitTurn({ type: 'steps_update', tabSessionId, steps });
        }
        return;
      }

      if (!binding.emittedToolIds.has(toolId)) {
        binding.emittedToolIds.add(toolId);
        const agent = delegationActivity(toolId, toolName, rawArgs);
        if (agent) {
          binding.delegationCalls.set(toolId, agent);
          emitTurn({ type: 'subagent_update', tabSessionId, agent: { ...agent, status: 'running', activity: '위임 호출 진행 중' } });
        }
        emitTurn({
          type: 'tool_use',
          tabSessionId,
          tool: {
            id: toolId,
            name: toolName,
            title,
            kind,
            argsSummary: summarizeToolArgs(toolName, title, rawArgs),
            status: 'running',
            startedAt: Date.now(),
          },
        });
      }

      if (status === 'completed' || status === 'failed') {
        const agent = binding.delegationCalls.get(toolId);
        binding.delegationCalls.delete(toolId);
        if (agent) emitTurn({ type: 'subagent_update', tabSessionId, agent: { ...agent, updatedAt: Date.now(),
          status: status === 'failed' ? 'error' : 'unknown',
          activity: status === 'failed' ? '위임 호출 실패' : '호출 종료. 에이전트 종료 상태는 미제공',
        } });
      }

      if (status === 'completed' || status === 'failed' || update.rawOutput !== undefined) {
        const outStr = formatToolOutput(update.rawOutput, update.content);
        emitTurn({
          type: 'tool_result',
          tabSessionId,
          toolId,
          output: outStr,
          isError: status === 'failed',
        });

        this.ensureWatcher(binding);
        const metrics = analyzeSingleSession(sessionId, this.quota.getCachedSnapshot());
        if (metrics) {
          this.emit({ type: 'metrics', tabSessionId, metrics });
        }
      }
    }
  }

  private extractAvailableModels(res: Record<string, unknown>): AgyModelOption[] | null {
    const modelsObj =
      res?.models && typeof res.models === 'object'
        ? (res.models as Record<string, unknown>)
        : null;
    const raw = Array.isArray(modelsObj?.availableModels) ? modelsObj!.availableModels : null;
    if (!raw || raw.length === 0) return null;
    const out: AgyModelOption[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const value = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
      const label = typeof rec.name === 'string' ? rec.name.trim() : value;
      if (value && !seen.has(value)) {
        seen.add(value);
        out.push({ value, label });
      }
    }
    return out.length > 0 ? out : null;
  }

  private buildPromptBlocks(
    prompt: string,
    attachments?: string[]
  ): Array<Record<string, unknown>> {
    const blocks: Array<Record<string, unknown>> = [];
    const nonImageRefs: string[] = [];

    for (const filePath of attachments || []) {
      if (!filePath) continue;
      const ext = path.extname(filePath).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT[ext];
      if (mimeType) {
        try {
          const stat = fs.statSync(filePath);
          if (stat.isFile() && stat.size > 0 && stat.size <= MAX_INLINE_IMAGE_BYTES) {
            const b64 = fs.readFileSync(filePath).toString('base64');
            blocks.push({ type: 'image', mimeType, data: b64 });
            continue;
          }
        } catch {
          // fall back to path reference
        }
      }
      nonImageRefs.push(`[첨부 파일: ${filePath}]`);
    }

    const finalText = addPromptAttachmentContext(prompt, nonImageRefs.join('\n'));
    if (finalText || blocks.length === 0) {
      const text = { type: 'text', text: finalText || '첨부된 이미지를 확인해 주세요.' };
      if (hasA2uiPromptPrefix(prompt)) blocks.unshift(text);
      else blocks.push(text);
    }
    return blocks;
  }

  private cancelPendingPermissionsForTab(tabSessionId: string): void {
    let clearedAny = false;
    for (const [reqId, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.tabSessionId !== tabSessionId) continue;
      this.pendingPermissions.delete(reqId);
      clearedAny = true;
      if (!pending.daemon.closed) {
        this.sendJsonRpcResponse(pending.daemon, pending.rpcId, {
          outcome: { outcome: 'cancelled' },
        });
      }
    }
    if (clearedAny) {
      this.emit({ type: 'permission_cleared', tabSessionId });
    }
  }

  private ensureWatcher(binding: TabSessionBinding): void {
    if (binding.hasActiveWatcher) return;
    if (resolveTranscriptPath(binding.sessionId)) {
      const initial = this.watchSession(binding.tabSessionId, binding.sessionId);
      binding.hasActiveWatcher = true;
      if (initial) {
        this.emit({ type: 'metrics', tabSessionId: binding.tabSessionId, metrics: initial });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // One-Shot Fallback (CLI-only meta commands: /usage, /help, /changelog)
  // ---------------------------------------------------------------------------

  private killOneShot(tabSessionId: string): boolean {
    const proc = this.oneShotProcs.get(tabSessionId);
    if (proc) {
      this.oneShotProcs.delete(tabSessionId);
      if (!proc.killed) {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
    }
    return Boolean(proc);
  }

  private sendOneShotCommand(req: AgySendPromptRequest): { ok: boolean; error?: string } {
    this.killOneShot(req.tabSessionId);
    const agyBin = resolveAgyBinary();
    const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : os.homedir();
    const args = ['--output-format', 'stream-json'];
    if (req.agyConversationId) {
      args.push('--conversation', req.agyConversationId);
    }
    args.push(`-p=${req.prompt.trim()}`);

    let child: ChildProcess;
    try {
      child = spawn(agyBin, args, {
        cwd,
        env: buildAgySpawnEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    this.oneShotProcs.set(req.tabSessionId, child);
    let lineBuf = '';
    let stderrBuf = '';
    let emittedAnyText = false;
    let resultError: string | null = null;
    let finished = false;

    const handleLine = (line: string) => {
      if (!line.startsWith('{')) return;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const stepObj =
          obj.step_update && typeof obj.step_update === 'object'
            ? (obj.step_update as Record<string, unknown>)
            : undefined;
        const resultObj =
          obj.result && typeof obj.result === 'object'
            ? (obj.result as Record<string, unknown>)
            : undefined;
        if (
          obj.event === 'step_update' &&
          typeof stepObj?.text_delta === 'string' &&
          stepObj.text_delta
        ) {
          emittedAnyText = true;
          this.emit({ type: 'text_delta', tabSessionId: req.tabSessionId, delta: stepObj.text_delta });
        } else if (obj.event === 'result' && resultObj) {
          if (typeof resultObj.status === 'string' && resultObj.status !== 'SUCCESS') {
            resultError =
              (typeof resultObj.error === 'string' && resultObj.error) ||
              `agy exited with status ${resultObj.status}`;
          }
          if (!emittedAnyText && typeof resultObj.response === 'string' && resultObj.response) {
            emittedAnyText = true;
            this.emit({ type: 'text_delta', tabSessionId: req.tabSessionId, delta: resultObj.response });
          }
        } else if (!obj.event && typeof obj.response === 'string' && obj.response && !emittedAnyText) {
          emittedAnyText = true;
          this.emit({ type: 'text_delta', tabSessionId: req.tabSessionId, delta: obj.response });
        }
      } catch {
        // ignore non-JSON line
      }
    };

    const finish = (code: number, spawnErr?: string) => {
      if (finished) return;
      finished = true;
      if (this.oneShotProcs.get(req.tabSessionId) !== child) return;
      if (lineBuf.trim()) handleLine(lineBuf.trim());
      this.oneShotProcs.delete(req.tabSessionId);
      const errText =
        spawnErr ||
        resultError ||
        (code !== 0
          ? stderrBuf
              .trim()
              .split('\n')
              .filter((l) => l.trim() && !l.trim().startsWith('warning:'))
              .slice(-4)
              .join('\n') || `agy exited with code ${code}`
          : undefined);
      this.emit({
        type: 'done',
        tabSessionId: req.tabSessionId,
        exitCode: code,
        error: errText,
      });
    };

    child.stdout?.on('data', (buf: Buffer) => {
      if (this.oneShotProcs.get(req.tabSessionId) !== child) return;
      lineBuf += buf.toString('utf8');
      let nl = lineBuf.indexOf('\n');
      while (nl !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (line) handleLine(line);
        nl = lineBuf.indexOf('\n');
      }
    });

    child.stderr?.on('data', (buf: Buffer) => {
      stderrBuf += buf.toString('utf8');
    });

    child.on('error', (err) => finish(1, err instanceof Error ? err.message : String(err)));
    child.on('close', (code) => finish(code ?? 0));
    return { ok: true };
  }
}
