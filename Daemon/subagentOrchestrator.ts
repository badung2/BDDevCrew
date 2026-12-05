import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { AGENT_BUS } from '../src/shared/agentProtocol';
import type { AgentAdapterHostService, AgentLoadedSession, AgentSendPromptRequest } from '../src/shared/agentProtocol';
import { resolveActiveCommandGuard, type ActiveCommandGuardPolicy } from '../src/shared/commandGuard';
import type { AgentEvent, ChatMessage, ChatMode, PermissionPrompt, QuestionPrompt, ToolCallItem } from '../src/shared/types';
import {
  SUBAGENT_BUS,
  SUBAGENT_RPC,
  isActiveSubagentStatus,
  resolveOrchestrationLimit,
  type SubagentRunRecord,
  type WorkflowAgent,
} from '../src/shared/workflowProtocol';
import type { CrewMcpSessionContext, CrewMcpToolHandler } from './crewMcpServer';
import { KeyedEventBatcher } from './eventBatcher';
import type { Handler, Publish } from './runtime';
import { applyTranscriptWindow } from './transcriptWindow';
import { composeSubagentPrompt } from './workflowSeeds';
import { REUSED_TASK_HEADER, defaultReuseModeForAgent, pickReusableSubagentRun } from './subagentReusePolicy';
import type { StoredSubagentRun, WorkflowStore } from './workflows';
import { createWorktree, inspectWorktree, mergeWorktree, removeWorktree, resolveGitRepoRoot, type WorktreeInfo } from './worktreeManager';

const execGit = promisify(execFile);
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const xmlAttribute = (value: string) => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

const ENV_CONCURRENCY_CAP = Number(process.env.BDDEVCREW_MAX_SUBAGENTS);
const STALL_TIMEOUT_MS = Math.max(60_000, Number(process.env.BDDEVCREW_SUBAGENT_STALL_MS || 5 * 60_000) || 5 * 60_000);
const WATCHDOG_INTERVAL_MS = 30_000;
const RUN_NOT_SETTLED = '실행 또는 취소가 아직 완료되지 않았습니다';

interface LiveRun {
  record: StoredSubagentRun;
  useSharedCwd?: boolean;
  barrierGroup?: string;
  preparingNotification?: boolean;
  lastProgressAt: number;
  currentText: string;
  lastCompletedText?: string;
  currentThinking: string;
  pendingOrigin: 'lead' | 'user-direct';
  pendingUserInstruction?: string;
  pendingQueue: Array<{ message: string; origin: 'lead' | 'user-direct'; barrierGroup?: string }>;
  pendingApproval: PermissionPrompt | null;
  pendingQuestion: QuestionPrompt | null;
  lastPolicyFingerprint?: string;
  liveMessages: ChatMessage[];
}

interface LeadContext {
  parentSessionId: string;
  projectId: string;
  projectInstructions?: string;
  workflowId: string;
  orchestrationMode: string;
  tabSessionId: string;
  adapterId: string;
  conversationId?: string;
  cwd: string;
  model: string;
  effort: string;
  mode: ChatMode;
  inTurn: boolean;
  pendingNotifications: Array<{ envelope: string; group?: string }>;
}

const DEFAULT_REPORT_CHARS = 1_500;
const EXPANDED_REPORT_CHARS = 4_000;
const MAX_STORED_RESULT_CHARS = 64_000;
export const MAX_NOTIFICATION_BATCH_CHARS = 12_000;

export function parseCompletionReport(text: string) {
  const trimmed = text.trim();
  const marker = /^<expand-report\/>[^\S\r\n]*(?:\r?\n|$)/;
  const expanded = marker.test(trimmed);
  return { summary: trimmed.replace(marker, '').trimStart(), limit: expanded ? EXPANDED_REPORT_CHARS : DEFAULT_REPORT_CHARS };
}

export function renderCompletionResult(summary: string, limit: number, sid: string): string {
  return summary.length <= limit
    ? `<result>${summary}</result>`
    : `<result truncated="true" total_chars="${summary.length}">${summary.slice(0, limit)}\n... [필요 시 agent_manage(action: "read", task_id: "${sid}")로 전문 조회]</result>`;
}

type LeadTurn = Omit<LeadContext, 'inTurn' | 'pendingNotifications'>;

export interface OrchestratorDeps {
  store: WorkflowStore;
  getProjectInstructions?: (id: string) => string | undefined;
  resolveCrewPlugins?: (agent: Pick<WorkflowAgent, 'allowedCrewMcps' | 'allowedCrewSkills'>) =>
    Pick<AgentSendPromptRequest, 'crewMcps' | 'crewSkills'>;
  publish: Publish;
  getAdapter: (adapterId: string) => AgentAdapterHostService | undefined;
  sendToLead: (lead: LeadTurn & { prompt: string }) => Promise<void | ((targetTab?: string) => void)>;
}

// Keep the original tab for adapter lifecycle and inventory accounting. Only the
// public events are projected to the same tab that received the notification.
export function createLeadNotificationRoutes() {
  type Route = { buffered: Array<() => void> | null; targetTab?: string };
  const routes = new Map<string, Route>();
  const keyFor = (adapter: string, tab: string) => JSON.stringify([adapter, tab]);
  return {
    begin(adapter: string, tab: string) {
      const key = keyFor(adapter, tab);
      const route: Route = { buffered: [] };
      routes.set(key, route);
      return {
        accept(targetTab?: string) {
          if (routes.get(key) !== route) return;
          const events = route.buffered ?? [];
          route.buffered = null;
          route.targetTab = targetTab;
          for (const emit of events) emit();
        },
        reject() { if (routes.get(key) === route) routes.delete(key); },
      };
    },
    isPending(adapter: string, tab: string) {
      return Boolean(routes.get(keyFor(adapter, tab))?.buffered);
    },
    buffer(adapter: string, tab: string, emit: () => void) {
      const buffered = routes.get(keyFor(adapter, tab))?.buffered;
      if (!buffered) return false;
      buffered.push(emit);
      return true;
    },
    publish(publish: Publish): Publish {
      return (topic, payload, connectionId) => {
        const event = payload && typeof payload === 'object' ? payload as AgentEvent : undefined;
        const tab = event && 'tabSessionId' in event ? event.tabSessionId : undefined;
        const adapter = event?.adapterId;
        const key = tab && adapter && (topic === AGENT_BUS.EVENT || topic === `${adapter}:event`) ? keyFor(adapter, tab) : undefined;
        const route = key ? routes.get(key) : undefined;
        if (route?.buffered === null) {
          if (topic === AGENT_BUS.EVENT && event?.type === 'done') routes.delete(key!);
          if (!route.targetTab) return; // All tabs closed before acceptance.
          payload = { ...event, tabSessionId: route.targetTab };
        }
        publish(topic, payload, connectionId);
      };
    },
    clear() { routes.clear(); },
  };
}

export function createSubagentOrchestrator(deps: OrchestratorDeps) {
  const crewPromptOptions = (agent: WorkflowAgent | undefined) => agent ? {
    ...deps.resolveCrewPlugins?.(agent),
  } : {};
  const resolveCommandGuard = (readOnlyGuard: boolean): ActiveCommandGuardPolicy =>
    resolveActiveCommandGuard(deps.store.getCommandGuard(), readOnlyGuard ? 'read' : 'readWrite');
  const liveRuns = new Map<string, LiveRun>();
  const worktrees = new Map<string, WorktreeInfo>();
  // Reserve a run across async Git calls so a resume, cleanup or merge cannot race them.
  const worktreeBusy = new Set<string>();
  const cancellingRuns = new Map<string, Promise<void>>();
  const unconfirmedCancelRunIds = new Set<string>();
  const isCancellationPending = (id: string) => cancellingRuns.has(id) || unconfirmedCancelRunIds.has(id);
  const worktreeDiffs = new Map<string, Promise<unknown>>();
  const leads = new Map<string, LeadContext>();
  const tabs = new Map<string, { adapterId: string; parent: string; conversationId?: string; watched: boolean }>();
  const owners = new Map<string, string>();
  const departingTurns = new Map<string, string>(); // canonical parent -> detached tab still finishing a turn
  const notificationSends = new Set<string>();
  const visibleParent = (parent: string) => owners.get(parent) ?? parent;
  const presentRun = (run: SubagentRunRecord, tab = visibleParent(run.parentSessionId)) => ({
    ...run, parentSessionId: tab,
    parentConversationId: tabs.get(tab)?.parent === run.parentSessionId ? tabs.get(tab)?.conversationId : undefined,
  });
  const publishApproval = (event: { runId: string; parentSessionId: string; pendingApproval: PermissionPrompt | null; pendingQuestion: QuestionPrompt | null }) =>
    deps.publish(SUBAGENT_BUS.APPROVAL, { ...event, parentSessionId: visibleParent(event.parentSessionId) });
  const deltaBatcher = new KeyedEventBatcher<SubagentRunRecord>(
    35,
    (_prev, next) => next,
    (records) => deps.publish(SUBAGENT_BUS.DELTA, { runs: records.map((run) => presentRun(run)) })
  );
  const streamBatcher = new KeyedEventBatcher<{ runId: string; parentSessionId: string; textDelta?: string; thinkingDelta?: string; stage?: string; reset?: boolean; tools?: ToolCallItem[] }>(
    35,
    (prev, next) => ({
      runId: next.runId,
      parentSessionId: next.parentSessionId,
      textDelta: (next.reset ? '' : (prev.textDelta || '')) + (next.textDelta || ''),
      thinkingDelta: (next.reset ? '' : (prev.thinkingDelta || '')) + (next.thinkingDelta || ''),
      tools: [...new Map([...(next.reset ? [] : (prev.tools || [])), ...(next.tools || [])].map((tool) => [tool.id, tool])).values()],
      stage: next.stage || prev.stage,
      reset: prev.reset || next.reset,
    }),
    (chunks) => deps.publish(SUBAGENT_BUS.STREAM, { chunks: chunks.map((chunk) => ({ ...chunk, parentSessionId: visibleParent(chunk.parentSessionId) })) })
  );

  function persistAndPublish(live: LiveRun, immediate = false): void {
    live.record.updatedAt = Date.now();
    deps.store.upsertSubagentRun(live.record);
    const enriched: SubagentRunRecord = {
      ...live.record,
      pendingApproval: live.pendingApproval,
      pendingQuestion: live.pendingQuestion,
    };
    deltaBatcher.enqueue(live.record.id, enriched, immediate);
  }

  function bindLeadTab(tab: string, adapterId: string, conversationId?: string, forTurn = false): string {
    const previous = tabs.get(tab);
    const reusable = previous?.adapterId === adapterId && (!conversationId || !previous.conversationId || conversationId === previous.conversationId);
    const external = conversationId || (reusable ? previous.conversationId : undefined);
    const known = external ? deps.store.getLeadParent(adapterId, external) : undefined;
    const candidate = reusable ? previous.parent
      : deps.store.isBoundLeadParent(tab) || previous ? `crew:${crypto.randomUUID()}` : tab;
    const parent = known ?? (external ? deps.store.bindLeadParent(adapterId, external, candidate) : candidate);
    const owner = owners.get(parent);
    if (previous && previous.parent !== parent && owners.get(previous.parent) === tab && leads.get(previous.parent)?.inTurn) {
      if (forTurn) throw new Error('현재 대화의 응답이 끝난 뒤 새 대화를 열어 주세요.');
      return previous.parent;
    }
    if (forTurn && (departingTurns.has(parent) || [...departingTurns.values()].includes(tab) || (owner && owner !== tab && leads.get(parent)?.inTurn))) {
      throw new Error('다른 탭에서 이 대화의 응답을 기다리고 있습니다.');
    }
    // An explicitly resumed legacy tab may still own rows from before the mapping existed.
    if (known && !previous && tab !== parent && !deps.store.isBoundLeadParent(tab)) {
      deps.store.moveUnboundLeadRuns(adapterId, tab, parent);
      for (const live of liveRuns.values()) {
        if (live.record.parentAdapterId === adapterId && live.record.parentSessionId === tab) live.record.parentSessionId = parent;
      }
    }
    if (previous && previous.parent !== parent) detachLeadTab(tab, previous.adapterId);
    if (!external && !reusable) deps.store.resetLeadPrompt(parent);
    tabs.set(tab, { adapterId, parent, conversationId: external, watched: !forTurn || Boolean(reusable && previous.watched) });
    if (owner !== tab && (forTurn || !owner || !leads.get(parent)?.inTurn)) {
      owners.set(parent, tab);
      const lead = leads.get(parent);
      if (!forTurn && lead) {
        lead.tabSessionId = tab;
        lead.conversationId = external || lead.conversationId;
      }
    }
    if (!forTurn) {
      const runs = listRuns(parent);
      if (runs.length) deps.publish(SUBAGENT_BUS.DELTA, { runs: runs.map((run) => presentRun(run, tab)) });
      if (owners.get(parent) === tab) queueMicrotask(() => void flushLeadNotifications(parent));
    }
    return parent;
  }

  function detachLeadTab(tab: string, adapterId: string): void {
    const binding = tabs.get(tab);
    if (!binding || binding.adapterId !== adapterId) return;
    tabs.delete(tab);
    if (owners.get(binding.parent) !== tab) return;
    const parent = binding.parent;
    owners.delete(parent);
    const lead = leads.get(parent);
    if (lead?.inTurn && !departingTurns.has(parent)) departingTurns.set(parent, tab);

    // Choose the latest surviving watcher, without waiting for it to send again.
    const successor = [...tabs.entries()].reverse().find(([, candidate]) =>
      candidate.watched && candidate.adapterId === adapterId && candidate.parent === parent && candidate.conversationId === binding.conversationId);
    if (!successor) return;
    const [nextTab, nextBinding] = successor;
    owners.set(parent, nextTab);
    if (lead) {
      lead.tabSessionId = nextTab;
      lead.conversationId = nextBinding.conversationId || lead.conversationId;
    }
    const runs = listRuns(parent);
    if (runs.length) deps.publish(SUBAGENT_BUS.DELTA, { runs: runs.map((run) => presentRun(run)) });
    queueMicrotask(() => void flushLeadNotifications(parent));
  }

  function registerLeadTurn(info: LeadTurn): (accepted: boolean) => void {
    const prev = leads.get(info.parentSessionId);
    const registeredTab = info.tabSessionId;
    const current = {
      ...info,
      conversationId: info.conversationId || prev?.conversationId || tabs.get(info.tabSessionId)?.conversationId,
      inTurn: true,
      pendingNotifications: prev?.pendingNotifications || [],
    };
    leads.set(info.parentSessionId, current);
    return (accepted) => {
      if (accepted || leads.get(info.parentSessionId) !== current) return;
      if (!prev?.inTurn && departingTurns.get(info.parentSessionId) === registeredTab) departingTurns.delete(info.parentSessionId);
      if (prev) {
        prev.tabSessionId = owners.get(info.parentSessionId) ?? prev.tabSessionId;
        leads.set(info.parentSessionId, prev);
      } else leads.delete(info.parentSessionId);
    };
  }

  function updateLeadConversation(tabSessionId: string, conversationId: string): void {
    const binding = tabs.get(tabSessionId);
    if (!binding || owners.get(binding.parent) !== tabSessionId || !conversationId) return;
    const lead = leads.get(binding.parent);
    if (!lead || lead.tabSessionId !== tabSessionId || (binding.conversationId && binding.conversationId !== conversationId)) return;
    const parent = deps.store.bindLeadParent(lead.adapterId, conversationId, binding.parent);
    if (parent !== binding.parent) return;
    binding.conversationId = conversationId;
    lead.conversationId = conversationId;
    const runs = listRuns(parent);
    if (runs.length) deps.publish(SUBAGENT_BUS.DELTA, { runs: runs.map((run) => presentRun(run)) });
  }

    function assignGroup(live: LiveRun, group: string | undefined): void {
      const previous = live.barrierGroup;
      live.barrierGroup = group;
      if (previous !== group) releaseBarrier(live.record.parentSessionId, previous);
    }

  function releaseBarrier(parentSessionId: string, group: string | undefined, force = false): void {
    if (!group || (!force && [...liveRuns.values()].some((live) =>
      live.record.parentSessionId === parentSessionId && (
        (live.barrierGroup === group && (isActiveSubagentStatus(live.record.status) || live.preparingNotification))
        || live.pendingQueue.some((item) => ('barrierGroup' in item ? item.barrierGroup : live.barrierGroup) === group)
      )))) return;
    for (const item of leads.get(parentSessionId)?.pendingNotifications ?? []) {
      if (item.group === group) item.group = undefined;
    }
    void flushLeadNotifications(parentSessionId);
  }

  function queueLeadNotification(parentSessionId: string, envelope: string, group?: string, urgent = false): void {
    const lead = leads.get(parentSessionId);
    if (!lead) return;
    lead.pendingNotifications.push({ envelope, group });
    if (group) releaseBarrier(parentSessionId, group, urgent);
    else void flushLeadNotifications(parentSessionId);
  }

  async function flushLeadNotifications(parentSessionId: string): Promise<void> {
    const lead = leads.get(parentSessionId);
    if (!lead || owners.get(parentSessionId) !== lead.tabSessionId || lead.inTurn
      || notificationSends.has(parentSessionId) || lead.pendingNotifications.length === 0) return;
    const batch = new Set<LeadContext['pendingNotifications'][number]>();
    let combined = '';
    for (const item of lead.pendingNotifications) {
      if (item.group) continue;
      const envelope = item.envelope.length <= MAX_NOTIFICATION_BATCH_CHARS ? item.envelope
        : item.envelope.split('\n').slice(0, 5).join('\n').slice(0, MAX_NOTIFICATION_BATCH_CHARS - 200)
          + '\n<result truncated="true">알림 상한 초과: 위 작업 ID로 agent_manage(action: "read") 조회</result>\n</task-notification>';
      const next = combined ? combined + '\n\n' + envelope : envelope;
      if (next.length > MAX_NOTIFICATION_BATCH_CHARS) break;
      batch.add(item);
      combined = next;
    }
    if (!batch.size) return;
    const sentTab = lead.tabSessionId;
    const createdAt = Date.now();
    notificationSends.add(parentSessionId);
    lead.inTurn = true;
    let releaseEvents: void | ((targetTab?: string) => void);
    try {
      releaseEvents = await deps.sendToLead({
        tabSessionId: lead.tabSessionId,
        adapterId: lead.adapterId,
        conversationId: lead.conversationId,
        parentSessionId: lead.parentSessionId,
        projectId: lead.projectId,
        workflowId: lead.workflowId,
        orchestrationMode: lead.orchestrationMode,
        cwd: lead.cwd,
        model: lead.model,
        effort: lead.effort,
        mode: lead.mode,
        prompt: combined,
      });
    } catch {
      // Nothing was removed or shown. Retry on a later completion, watch, or lead turn.
      lead.inTurn = false;
      if (departingTurns.get(parentSessionId) === sentTab) departingTurns.delete(parentSessionId);
      notificationSends.delete(parentSessionId);
      const owner = owners.get(parentSessionId);
      if (owner && owner !== sentTab) queueMicrotask(() => void flushLeadNotifications(parentSessionId));
      return;
    }
    notificationSends.delete(parentSessionId);
    for (let i = lead.pendingNotifications.length - 1; i >= 0; i--) {
      if (batch.has(lead.pendingNotifications[i])) lead.pendingNotifications.splice(i, 1);
    }
    const visibleTab = owners.get(parentSessionId);
    try {
      if (visibleTab) deps.publish(AGENT_BUS.EVENT, {
        type: 'task_notification',
        adapterId: lead.adapterId,
        tabSessionId: visibleTab,
        id: `task-notification-${crypto.randomUUID()}`,
        text: combined,
        createdAt,
      } satisfies AgentEvent);
    } finally {
      releaseEvents?.(visibleTab);
    }
  }

  function onLeadDone(tabSessionId: string): void {
    const departed = [...departingTurns.entries()].find(([, tab]) => tab === tabSessionId)?.[0];
    const parent = departed ?? tabs.get(tabSessionId)?.parent;
    if (!parent || (!departed && owners.get(parent) !== tabSessionId)) return;
    if (departed) departingTurns.delete(departed);
    const lead = leads.get(parent);
    if (!lead || (!departed && lead.tabSessionId !== tabSessionId)) return;
    lead.inTurn = false;
    if (lead.pendingNotifications.length > 0) {
      setTimeout(() => void flushLeadNotifications(parent), 80);
    }
  }

  function hasActiveSubagents(parentSessionId: string): boolean {
    return [...liveRuns.values()].some(({ record }) => record.parentSessionId === parentSessionId && isActiveSubagentStatus(record.status));
  }

  function annotateDone(event: Extract<AgentEvent, { type: 'done' }>): typeof event {
    const tab = tabs.get(event.tabSessionId);
    const departed = [...departingTurns].find(([parent, id]) =>
      id === event.tabSessionId && leads.get(parent)?.adapterId === event.adapterId)?.[0];
    const parent = departed ?? (tab?.adapterId === event.adapterId ? tab?.parent : undefined);
    return parent && hasActiveSubagents(parent) ? { ...event, hasActiveSubagents: true } : event;
  }

  function activeCount(): number {
    let n = 0;
    for (const live of liveRuns.values()) {
      if (isActiveSubagentStatus(live.record.status)) n++;
    }
    return n;
  }

  function concurrencyError(parentSessionId: string): string | undefined {
    const limits = deps.store.getOrchestrationConcurrency();
    const orchestrationMode = leads.get(parentSessionId)?.orchestrationMode ?? 'balanced';
    const limit = resolveOrchestrationLimit(orchestrationMode, limits, ENV_CONCURRENCY_CAP);
    if (limit === 0) return '오류: 솔로 모드에서는 서브에이전트를 실행할 수 없습니다.';
    if (activeCount() >= limit) {
      return `오류: 동시 실행 가능한 서브에이전트 상한(${limit}개)에 도달했습니다. 진행 중인 작업이 끝난 뒤 다시 요청하세요.`;
    }
  }

  function worktreeFields(run: StoredSubagentRun) {
    return { worktreePath: run.worktreePath ?? null, worktreeBranch: run.worktreeBranch ?? null, worktreeMerged: run.worktreeMerged === true };
  }

  function spawnIsolation(live: LiveRun, shared = live.useSharedCwd) {
    const run = live.record;
    return !shared && run.worktreePath && run.worktreeBranch
      ? { isolation: 'worktree', worktreePath: run.worktreePath, worktreeBranch: run.worktreeBranch }
      : { isolation: 'shared' };
  }

  function executionCwd(live: LiveRun, readOnly: boolean): string {
    const run = live.record;
    if (readOnly || live.useSharedCwd || !run.worktreePath) return run.cwd;
    const info = worktrees.get(run.id);
    if (info) {
      const relative = path.relative(info.repoRoot, path.resolve(run.cwd));
      const directory = path.resolve(info.worktreePath, relative);
      const within = path.relative(info.worktreePath, directory);
      if (!path.isAbsolute(within) && within !== '..' && !within.startsWith('..' + path.sep) &&
          fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() && !path.relative(directory, fs.realpathSync(directory))) return directory;
    }
    return run.worktreePath;
  }

  async function resolveWorktree(run: StoredSubagentRun): Promise<WorktreeInfo> {
    if (!run.worktreePath || !run.worktreeBranch) throw new Error('할당된 워크트리가 없습니다.');
    const cached = worktrees.get(run.id);
    if (!fs.lstatSync(run.worktreePath, { throwIfNoEntry: false })?.isDirectory()) throw new Error('워크트리 디렉터리를 찾을 수 없습니다.');
    if (cached?.worktreePath === run.worktreePath && cached.branch === run.worktreeBranch) return cached;
    if (!/^crew\/[a-zA-Z0-9_-]+-[a-f0-9]{10}$/.test(run.worktreeBranch)) throw new Error('유효한 관리 워크트리 브랜치가 아닙니다.');
    const repoRoot = await resolveGitRepoRoot(run.cwd);
    if (!repoRoot) throw new Error('원본 Git 저장소를 찾을 수 없습니다.');
    const git = async (cwd: string, args: string[]) => (await execGit('git', args, { cwd, windowsHide: true })).stdout.trim();
    const ref = 'refs/heads/' + run.worktreeBranch;
    // Ensure the recorded path is this repository's registered worktree, not another checkout.
    const listing = await git(repoRoot, ['worktree', 'list', '--porcelain', '-z']);
    const registered = listing.split('\0\0').some(entry => {
      const [first, ...fields] = entry.split('\0');
      return first.startsWith('worktree ') && path.resolve(first.slice(9)) === path.resolve(run.worktreePath!) && fields.includes('branch ' + ref);
    });
    if (!registered || await resolveGitRepoRoot(run.worktreePath) !== fs.realpathSync(run.worktreePath)) {
      throw new Error('등록된 워크트리 경로를 확인할 수 없습니다.');
    }
    const baseCommit = await git(repoRoot, ['merge-base', 'HEAD', ref]);
    const info = { repoRoot, worktreePath: run.worktreePath, branch: run.worktreeBranch, baseCommit, nodeModulesLinked: false };
    worktrees.set(run.id, info);
    return info;
  }

  function requiresSharedCwd(agentId: string, isolation: unknown, readOnly: boolean): boolean {
    return readOnly || isolation === 'shared' ||
      (isolation !== 'worktree' && (agentId === 'releaser' || agentId === 'integrator'));
  }

  function wantsWorktree(ctx: CrewMcpSessionContext, run: StoredSubagentRun, isolation: unknown): boolean {
    if (isolation === 'worktree') return true;
    const mode = leads.get(ctx.parentSessionId)?.orchestrationMode;
    return mode === 'swarm' || mode === 'conductor' || [...liveRuns.values()].some(({ record: other }) =>
      other.id !== run.id && other.permissionMode !== 'plan' && isActiveSubagentStatus(other.status));
  }

  async function prepareSpawnWorktree(ctx: CrewMcpSessionContext, live: LiveRun, isolation: unknown, readOnly: boolean): Promise<string | undefined> {
    const run = live.record;
    live.useSharedCwd = requiresSharedCwd(run.agentId, isolation, readOnly);
    if (live.useSharedCwd) return;
    if (run.worktreePath) {
      if (run.worktreeMerged) throw new Error('병합된 워크트리를 cleanup한 후 다시 실행하세요.');
      await resolveWorktree(run);
      return;
    }
    if (!wantsWorktree(ctx, run, isolation)) return;
    const repoRoot = await resolveGitRepoRoot(run.cwd);
    if (!repoRoot) return 'Git 저장소를 찾을 수 없어 공유 작업 폴더를 사용합니다.';
    const info = await createWorktree(repoRoot, run.tag);
    worktrees.set(run.id, info);
    run.worktreePath = info.worktreePath;
    run.worktreeBranch = info.branch;
    run.worktreeMerged = false;
  }

  async function removeRunWorktree(run: StoredSubagentRun, info: Pick<WorktreeInfo, 'repoRoot' | 'worktreePath' | 'branch'>) {
    const result = await removeWorktree(info);
    if (result.ok) {
      run.worktreePath = null;
      run.worktreeBranch = null;
      worktrees.delete(run.id);
      const live = liveRuns.get(run.id);
      if (live?.record === run) persistAndPublish(live, true);
      else if (deps.store.getSubagentRun(run.id)) deps.store.upsertSubagentRun(run);
    }
    return result;
  }

  function notifyWorktreeCompletion(live: LiveRun, envelope: string, continueTurn?: () => void, urgent = false, alreadyNotified = false): void {
    const run = live.record;
    const group = live.barrierGroup;
    if (urgent && !alreadyNotified) queueLeadNotification(run.parentSessionId, envelope, group, true);
    live.preparingNotification = Boolean(group) && !urgent;
    const notify = (text: string) => {
      live.preparingNotification = false;
      if (!urgent) queueLeadNotification(run.parentSessionId, text, group);
    };
    const pendingDiff = worktreeDiffs.get(run.id);
    if (pendingDiff) {
      const finish = () => {
        if (liveRuns.get(run.id) === live) notifyWorktreeCompletion(live, envelope, continueTurn, urgent, urgent);
      };
      void pendingDiff.then(finish, finish);
      return;
    }
    if (!run.worktreePath || !run.worktreeBranch || live.useSharedCwd || run.permissionMode === 'plan' || worktreeBusy.has(run.id) || isCancellationPending(run.id)) {
      notify(envelope);
      continueTurn?.();
      return;
    }
    const branch = xmlAttribute(run.worktreeBranch);
    const location = xmlAttribute(run.worktreePath);
    worktreeBusy.add(run.id);
    void (async () => {
      let detail: string;
      try {
        const info = await resolveWorktree(run);
        const diff = await inspectWorktree(info);
        if (!diff.ok) throw new Error(diff.error || '워크트리 검사 실패');
        if (!diff.changedFiles.length && !continueTurn) {
          const removed = await removeRunWorktree(run, info);
          if (!removed.ok) throw new Error(removed.error || '워크트리 정리 실패');
          detail = '<worktree branch="' + branch + '" changed_files="0" cleaned="true" />';
        } else {
          detail = '<worktree branch="' + branch + '" path="' + location + '" changed_files="' + diff.changedFiles.length + '" merged="false" />';
          if (diff.changedFiles.length) detail += "\n<note>`integrator`에게 워크트리 검수를 위임한 뒤 승인되면 `agent_manage(action:'merge')`로 병합·정리하거나, 직접 `agent_manage(action:'diff'/'merge')`를 사용하세요.</note>";
        }
      } catch (error) {
        detail = '<worktree branch="' + branch + '" path="' + location + '" cleaned="false" error="' + xmlAttribute(errorText(error)) + '" />';
      } finally {
        worktreeBusy.delete(run.id);
      }
      if (liveRuns.get(run.id) !== live) return;
      notify(envelope.replace(/<\/task-notification>$/, () => detail + '\n</task-notification>'));
      continueTurn?.();
    })();
  }

  function permissionRank(mode: ChatMode): number {
    switch (mode) {
      case 'plan': return 0;
      case 'strict': return 1;
      case 'accept-edits': return 2;
      case 'auto': return 3;
      case 'turbo': return 4;
      default: return 1;
    }
  }

  function fallbackLeadModeAfterRestart(savedMode: ChatMode): ChatMode {
    return savedMode === 'plan' ? 'plan' : 'strict';
  }

  function resolveEffectiveMode(leadMode: ChatMode, agentPermission: string): { mode: ChatMode; readOnlyGuard: boolean } {
    if (agentPermission === 'read' || leadMode === 'plan') return { mode: 'plan', readOnlyGuard: true };
    return { mode: leadMode, readOnlyGuard: false };
  }

  function policyFingerprint(mode: ChatMode, readOnlyGuard: boolean, agentDef: WorkflowAgent | null | undefined, commandGuard: ActiveCommandGuardPolicy): string {
    return JSON.stringify([
      mode,
      readOnlyGuard,
      agentDef?.permission ?? 'inherit',
      agentDef?.allowedCrewMcps ?? [],
      agentDef?.allowedCrewSkills ?? [],
      agentDef?.allowedMcps ?? [],
      agentDef?.allowedSkills ?? [],
      agentDef?.allowedPlugins ?? [],
      commandGuard,
    ]);
  }

  function subagentSystemPrompt(run: StoredSubagentRun, agent: WorkflowAgent | null): string | undefined {
    const lead = leads.get(run.parentSessionId);
    const instructions = lead ? lead.projectInstructions : run.projectId ? deps.getProjectInstructions?.(run.projectId) : undefined;
    return [agent ? composeSubagentPrompt(agent) : undefined,
      instructions?.trim() ? '[프로젝트 지침]\n' + instructions : undefined].filter(Boolean).join('\n\n') || undefined;
  }

  async function dispatchSubagentTurn(live: LiveRun, prompt: string, origin: 'lead' | 'user-direct', userInstruction?: string): Promise<void> {
    const adapter = deps.getAdapter(live.record.harnessId);
    if (!adapter) {
      failDispatch(live, 'adapter-unavailable', '하네스가 비활성화되었거나 연결되지 않았습니다.');
      return;
    }
    const agentDef = deps.store.getAgent(live.record.agentId);
    const systemPromptAppend = subagentSystemPrompt(live.record, agentDef);
    const parentLead = leads.get(live.record.parentSessionId);
    const leadMode = parentLead?.mode ?? fallbackLeadModeAfterRestart(live.record.permissionMode);
    const baseLeadMode = live.record.permissionMode === 'plan' && origin === 'lead' ? 'plan' : leadMode;
    const effectivePerm = resolveEffectiveMode(baseLeadMode, agentDef?.permission ?? 'inherit');
    live.record.permissionMode = effectivePerm.mode;
    const readOnlyGuard = effectivePerm.readOnlyGuard;
    const commandGuard = resolveCommandGuard(readOnlyGuard);
    live.lastPolicyFingerprint = policyFingerprint(effectivePerm.mode, readOnlyGuard, agentDef, commandGuard);
    live.pendingOrigin = origin;
    live.pendingUserInstruction = userInstruction;
    live.currentText = '';
    live.currentThinking = '';
    live.lastProgressAt = Date.now();
    live.record.status = 'running';
    live.record.stage = 'requesting';
    live.record.turnStartedAt = Date.now();
    live.record.endedAt = null;
    live.record.lastCacheRead = 0;
    live.record.lastCacheWrite = 0;
    live.record.lastCacheHitPct = 0;
    live.liveMessages.push(
      { id: `u-${Date.now()}`, role: 'user', text: prompt, createdAt: Date.now() },
      { id: `a-${Date.now() + 1}`, role: 'assistant', text: '', thinking: '', tools: [], blocks: [], createdAt: Date.now(), streaming: true }
    );
    persistAndPublish(live, true);
    streamBatcher.enqueue(live.record.id, { runId: live.record.id, parentSessionId: live.record.parentSessionId, stage: 'requesting', reset: true }, true);

    const req: AgentSendPromptRequest = {
      tabSessionId: live.record.id,
      externalSessionId: live.record.externalSessionId || null,
      agyConversationId: live.record.externalSessionId || null,
      prompt,
      cwd: executionCwd(live, readOnlyGuard),
      model: live.record.model,
      effort: live.record.effort || 'default',
      mode: live.record.permissionMode,
      isSubagent: true,
      readOnlyGuard,
      commandGuard,
      allowedMcps: agentDef?.allowedMcps ?? [],
      allowedSkills: agentDef?.allowedSkills ?? [],
      allowedPlugins: agentDef?.allowedPlugins ?? [],
      ...crewPromptOptions(agentDef ?? undefined),
      systemPromptAppend,
    };
    const turnStartedAt = live.record.turnStartedAt;
    let error: string | undefined;
    try {
      const res = await Promise.resolve(adapter.sendPrompt(req));
      if (res && !res.ok) error = res.error || '서브에이전트 실행 시작 실패';
    } catch (cause) { error = errorText(cause); }
    if (error && live.record.turnStartedAt === turnStartedAt && isActiveSubagentStatus(live.record.status)) {
      failDispatch(live, 'error', error);
    }
  }

  function failDispatch(live: LiveRun, stage: string, error: string) {
    live.record.status = 'failed';
    live.record.stage = stage;
    live.record.failureReason = error;
    live.record.endedAt = Date.now();
    persistAndPublish(live, true);
    notifyWorktreeCompletion(live, [
        '<task-notification>',
        `<task-id>${live.record.id}</task-id>`,
        `<tag>${live.record.tag}</tag>`,
        `<agent>${live.record.agentId}</agent>`,
        '<status>failed</status>',
        `<summary>${live.record.failureReason}</summary>`,
        '</task-notification>',
    ].join('\n'), undefined, true);
  }

  async function spawnOrSend(ctx: CrewMcpSessionContext, args: Record<string, unknown> & { barrier_group?: unknown }, isSend: boolean): Promise<string> {
    const group = !isSend && typeof args.barrier_group === 'string' ? args.barrier_group.trim() || undefined : undefined;
    const rawPrompt = String(args.prompt || args.message || '').trim();
    const extraCtx = typeof args.context === 'string' && args.context.trim() ? `\n\n[추가 문맥]\n${args.context.trim()}` : '';
    const fullPrompt = rawPrompt + extraCtx;
    if (!fullPrompt) return '오류: prompt 또는 message 내용이 필요합니다.';

    const requestedTag = typeof args.tag === 'string' ? args.tag.trim().slice(0, 64) : '';
    const requestedId = typeof args.sessionId === 'string' ? args.sessionId.trim() : (typeof args.task_id === 'string' ? args.task_id.trim() : '');

    let existingLive: LiveRun | undefined;
    if (requestedId) {
      const candidate = liveRuns.get(requestedId);
      if (candidate?.record.parentSessionId === ctx.parentSessionId) existingLive = candidate;
    }
    if (!existingLive && requestedTag) {
      for (const lr of liveRuns.values()) {
        if (lr.record.parentSessionId === ctx.parentSessionId && lr.record.tag === requestedTag) { existingLive = lr; break; }
      }
    }
    if (!existingLive && (requestedId || requestedTag)) {
      const persisted = requestedId ? deps.store.getSubagentRun(requestedId) : deps.store.findSubagentByTag(ctx.parentSessionId, requestedTag);
      if (persisted && persisted.parentSessionId === ctx.parentSessionId) {
        existingLive = {
          record: persisted,
          lastProgressAt: Date.now(),
          currentText: '',
          currentThinking: '',
          pendingOrigin: 'lead',
          pendingQueue: [],
          pendingApproval: null,
          pendingQuestion: null,
          liveMessages: [],
        };
        liveRuns.set(persisted.id, existingLive);
      }
    }

    if (existingLive) {
      if (isCancellationPending(existingLive.record.id)) return JSON.stringify({ ok: false, error: RUN_NOT_SETTLED });
      if (worktreeBusy.has(existingLive.record.id)) return JSON.stringify({ ok: false, error: '워크트리 작업이 진행 중입니다. 완료 후 다시 시도하세요.' });
      const existingAgentDef = deps.store.getAgent(existingLive.record.agentId);
      const prevMode = existingLive.record.permissionMode;
      const refreshedPerm = resolveEffectiveMode(ctx.permissionMode, existingAgentDef?.permission ?? 'inherit');
      const refreshedCommandGuard = resolveCommandGuard(refreshedPerm.readOnlyGuard);
      const nextFp = policyFingerprint(refreshedPerm.mode, refreshedPerm.readOnlyGuard, existingAgentDef, refreshedCommandGuard);
      const policyChanged = Boolean(existingLive.lastPolicyFingerprint && existingLive.lastPolicyFingerprint !== nextFp);
      const isolation = isSend
        ? existingLive.useSharedCwd ? 'shared' : existingLive.record.worktreePath ? 'worktree' : 'shared'
        : args.isolation;
      const shared = requiresSharedCwd(existingLive.record.agentId, isolation, refreshedPerm.readOnlyGuard);
      const isolationResult = () => spawnIsolation(existingLive!, shared);
      let warning: string | undefined;
      if (isActiveSubagentStatus(existingLive.record.status)) {
        if ((!refreshedPerm.readOnlyGuard && existingLive.record.worktreePath && Boolean(shared) !== Boolean(existingLive.useSharedCwd)) ||
            (!isSend && isolation === 'worktree' && !refreshedPerm.readOnlyGuard && !existingLive.record.worktreePath)) {
          return JSON.stringify({ ok: false, error: '실행 중에는 작업 폴더 격리를 변경할 수 없습니다.' });
        }
        if (permissionRank(refreshedPerm.mode) < permissionRank(prevMode) || policyChanged) {
          if (!(await cancelRun(existingLive.record.id)).ok) return JSON.stringify({ ok: false, error: RUN_NOT_SETTLED });
          const capacityError = concurrencyError(ctx.parentSessionId);
          if (capacityError) return JSON.stringify({ ok: false, error: capacityError });
          existingLive.record.permissionMode = refreshedPerm.mode;
          if (!isSend) assignGroup(existingLive, group);
          void dispatchSubagentTurn(existingLive, fullPrompt, 'lead');
          return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'restarted', ...isolationResult() });
        }
        const adapter = deps.getAdapter(existingLive.record.harnessId);
        if (adapter?.capabilities.steering && refreshedPerm.mode === prevMode) {
          const agentDef = existingAgentDef;
          const steerRes = await Promise.resolve(adapter.sendPrompt({
            tabSessionId: existingLive.record.id,
            externalSessionId: existingLive.record.externalSessionId || null,
            agyConversationId: existingLive.record.externalSessionId || null,
            prompt: fullPrompt,
            cwd: executionCwd(existingLive, refreshedPerm.readOnlyGuard),
            model: existingLive.record.model,
            effort: existingLive.record.effort || 'default',
            mode: refreshedPerm.mode,
            isSubagent: true,
            readOnlyGuard: refreshedPerm.readOnlyGuard,
            commandGuard: refreshedCommandGuard,
            systemPromptAppend: subagentSystemPrompt(existingLive.record, agentDef),
            allowedMcps: agentDef?.allowedMcps,
            allowedSkills: agentDef?.allowedSkills,
            allowedPlugins: agentDef?.allowedPlugins,
            ...crewPromptOptions(agentDef ?? undefined),
          }));
          if (!steerRes || steerRes.ok) {
            existingLive.record.permissionMode = refreshedPerm.mode;
            if (!isSend) assignGroup(existingLive, group);
            return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'steered', ...isolationResult() });
          }
          if (!isActiveSubagentStatus(existingLive.record.status)) {
            const capacityError = concurrencyError(ctx.parentSessionId);
            if (capacityError) return JSON.stringify({ ok: false, error: capacityError });
            existingLive.record.permissionMode = refreshedPerm.mode;
            if (!isSend) assignGroup(existingLive, group);
            void dispatchSubagentTurn(existingLive, fullPrompt, 'lead');
            return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'resumed', ...isolationResult() });
          }
        }
        existingLive.pendingQueue.push({ message: fullPrompt, origin: 'lead', ...(!isSend ? { barrierGroup: group } : {}) });
        return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'queued', queueDepth: existingLive.pendingQueue.length, ...isolationResult() });
      }
      const capacityError = concurrencyError(ctx.parentSessionId);
      if (capacityError) return JSON.stringify({ ok: false, error: capacityError });
      const id = existingLive.record.id;
      worktreeBusy.add(id);
      try {
        if (!isSend || existingLive.record.worktreePath) warning = await prepareSpawnWorktree(ctx, existingLive, isolation, refreshedPerm.readOnlyGuard);
      } catch (error) {
        return JSON.stringify({ ok: false, error: errorText(error) });
      } finally {
        worktreeBusy.delete(id);
      }
      const resumeCapacityError = concurrencyError(ctx.parentSessionId);
      if (resumeCapacityError) return JSON.stringify({ ok: false, error: resumeCapacityError });
      existingLive.record.permissionMode = refreshedPerm.mode;
      if (!isSend) assignGroup(existingLive, group);
      void dispatchSubagentTurn(existingLive, fullPrompt, 'lead');
      return JSON.stringify({ ok: true, task_id: id, tag: existingLive.record.tag, status: 'resumed', ...spawnIsolation(existingLive), warning });
    }

    if (isSend) {
      return `오류: 대상 서브에이전트(${requestedTag || requestedId})를 찾지 못했습니다.`;
    }

    const agentId = String(args.agent || 'worker').trim();
    const agentDef = deps.store.getAgent(agentId);
    if (!agentDef) return `오류: 워크플로우에 '${agentId}' 에이전트가 정의되어 있지 않습니다.`;
    if (!agentDef.enabled || !agentDef.harnessId || !agentDef.model) {
      return `오류: '${agentDef.name}' 에이전트가 비활성화되었거나 하네스/모델이 지정되지 않았습니다. 좌측 워크플로우 메뉴에서 먼저 설정하세요.`;
    }
    const capacityError = concurrencyError(ctx.parentSessionId);
    if (capacityError) return capacityError;

    const now = Date.now();
    const effectiveCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : ctx.cwd;
    const effectiveEffort = agentDef.effort || 'default';
    const { mode, readOnlyGuard } = resolveEffectiveMode(ctx.permissionMode, agentDef.permission);

    // Self-adaptive session reuse: only when caller did not request a distinct explicit tag
    // (preserves explicit tag -> send() contract while auto-reusing untagged/explore runs).
    const reuseDecision = !requestedTag
      ? pickReusableSubagentRun(
          listRuns(ctx.parentSessionId).filter(run => !worktreeBusy.has(run.id) && !isCancellationPending(run.id) && (!run.worktreePath || (!run.worktreeMerged && fs.existsSync(run.worktreePath)))),
          {
            parentSessionId: ctx.parentSessionId,
            agentId: agentDef.id,
            harnessId: agentDef.harnessId,
            cwd: effectiveCwd,
            model: agentDef.model,
            effort: effectiveEffort,
            permissionMode: mode,
            reuseMode: agentDef.sessionReuseMode || defaultReuseModeForAgent(agentDef.id),
          },
          now
        )
      : { selected: null };
    if (reuseDecision.selected) {
      const targetRec = reuseDecision.selected;
      let reusableLive = liveRuns.get(targetRec.id);
      if (!reusableLive) {
        reusableLive = {
          record: { ...targetRec },
          lastProgressAt: now,
          currentText: '',
          currentThinking: '',
          pendingOrigin: 'lead',
          pendingQueue: [],
          pendingApproval: null,
          pendingQuestion: null,
          liveMessages: [],
        };
        liveRuns.set(targetRec.id, reusableLive);
      }
      let warning: string | undefined;
      const id = reusableLive.record.id;
      worktreeBusy.add(id);
      try {
        warning = await prepareSpawnWorktree(ctx, reusableLive, args.isolation, readOnlyGuard);
      } catch (error) {
        return JSON.stringify({ ok: false, error: errorText(error) });
      } finally {
        worktreeBusy.delete(id);
      }
      const reuseCapacityError = concurrencyError(ctx.parentSessionId);
      if (reuseCapacityError) return JSON.stringify({ ok: false, error: reuseCapacityError });
      reusableLive.record.briefSummary = rawPrompt.slice(0, 260);
      reusableLive.record.reuseCount = (reusableLive.record.reuseCount || 0) + 1;
      assignGroup(reusableLive, group);
      void dispatchSubagentTurn(reusableLive, REUSED_TASK_HEADER + fullPrompt, 'lead');
      return JSON.stringify({
        ok: true,
        task_id: reusableLive.record.id,
        tag: reusableLive.record.tag,
        agent: agentDef.id,
        harness: agentDef.harnessId,
        model: agentDef.model,
        effort: effectiveEffort,
        status: 'resumed',
        reused: true,
        reuseCount: reusableLive.record.reuseCount,
        ...spawnIsolation(reusableLive),
        warning,
      });
    }

    const runId = `sub-${crypto.randomUUID().slice(0, 12)}`;
    const tag = requestedTag || `${agentId}-${now.toString(36).slice(-4)}`;
    const record: SubagentRunRecord = {
      id: runId,
      parentSessionId: ctx.parentSessionId,
      parentAdapterId: ctx.parentAdapterId,
      projectId: ctx.projectId || null,
      cwd: effectiveCwd,
      tag,
      agentId: agentDef.id,
      agentName: agentDef.name,
      harnessId: agentDef.harnessId,
      model: agentDef.model,
      effort: agentDef.effort || 'default',
      permissionMode: mode,
      status: 'starting',
      stage: 'starting',
      briefSummary: rawPrompt.slice(0, 260),
      tokenTotal: 0,
      lastContextUsed: 0,
      contextWindow: 0,
      lastUsedPct: 0,
      lastCacheRead: 0,
      lastCacheWrite: 0,
      lastCacheHitPct: 0,
      lastCallAt: null,
      reuseCount: 0,
      turnCount: 0,
      startedAt: now,
      turnStartedAt: now,
      endedAt: null,
      updatedAt: now,
    };
    const live: LiveRun = {
      record,
      barrierGroup: group,
      lastProgressAt: now,
      currentText: '',
      currentThinking: '',
      pendingOrigin: 'lead',
      pendingQueue: [],
      pendingApproval: null,
      pendingQuestion: null,
      liveMessages: [],
    };
    liveRuns.set(runId, live);
    let warning: string | undefined;
    worktreeBusy.add(runId);
    try {
      warning = await prepareSpawnWorktree(ctx, live, args.isolation, readOnlyGuard);
    } catch (error) {
      liveRuns.delete(runId);
      releaseBarrier(ctx.parentSessionId, group);
      return JSON.stringify({ ok: false, error: errorText(error) });
    } finally {
      worktreeBusy.delete(runId);
    }
    persistAndPublish(live, true);
    void dispatchSubagentTurn(live, fullPrompt, 'lead');
    return JSON.stringify({
      ok: true,
      task_id: runId,
      tag,
      agent: agentDef.id,
      harness: agentDef.harnessId,
      model: agentDef.model,
      effort: agentDef.effort || 'default',
      status: 'starting',
      ...spawnIsolation(live),
      warning,
    });
  }

  async function manageWorktree(target: StoredSubagentRun, action: 'diff' | 'merge', cleanup: boolean) {
    const run = liveRuns.get(target.id)?.record ?? target;
    const fail = (error: string) => ({ ...worktreeFields(run), ok: false, conflicts: [], error });
    if (action === 'merge' && (isActiveSubagentStatus(run.status) || isCancellationPending(run.id))) return fail(RUN_NOT_SETTLED);
    if (worktreeBusy.has(run.id)) return fail('워크트리 작업이 진행 중입니다. 완료 후 다시 시도하세요.');
    if (action === 'merge' && run.worktreeMerged && (!cleanup || !run.worktreePath)) {
      return { ...worktreeFields(run), ok: true, alreadyMerged: true, cleaned: !run.worktreePath };
    }
    if (action === 'diff') {
      worktreeBusy.add(run.id);
      const pending = (async () => ({ ...worktreeFields(run), ...await inspectWorktree(await resolveWorktree(run)) }))();
      worktreeDiffs.set(run.id, pending);
      try { return await pending; }
      catch (error) { return { ...fail(errorText(error)), changedFiles: [], stat: '', diff: '', truncated: false }; }
      finally { worktreeDiffs.delete(run.id); worktreeBusy.delete(run.id); }
    }
    worktreeBusy.add(run.id);
    try {
      const info = await resolveWorktree(run);
      const alreadyMerged = run.worktreeMerged === true;
      const result = alreadyMerged ? { ok: true, mergedFiles: [], conflicts: [] } : await mergeWorktree(info);
      if (!result.ok) return { ...worktreeFields(run), ...result };
      run.worktreeMerged = true;
      const live = liveRuns.get(run.id);
      if (live) persistAndPublish(live, true);
      else if (deps.store.getSubagentRun(run.id)) deps.store.upsertSubagentRun(run);
      const removed = cleanup ? await removeRunWorktree(run, info) : undefined;
      return { ...worktreeFields(run), ...result, alreadyMerged, cleaned: removed?.ok ?? false, cleanupError: removed?.error };
    } catch (error) {
      return fail(errorText(error));
    } finally {
      worktreeBusy.delete(run.id);
    }
  }

  async function cleanupRuns(targets: StoredSubagentRun[], force: boolean) {
    let cleaned = 0;
    const warnings: Array<{ task_id: string; worktreePath?: string | null; warning: string }> = [];
    for (const target of targets) {
      const run = liveRuns.get(target.id)?.record ?? deps.store.getSubagentRun(target.id);
      if (!run) continue;
      const warn = (warning: string) => warnings.push({ task_id: run.id, worktreePath: run.worktreePath, warning });
      if (isActiveSubagentStatus(run.status) || isCancellationPending(run.id)) {
        warn(RUN_NOT_SETTLED);
        continue;
      }
      if (worktreeBusy.has(run.id)) {
        warn('워크트리 작업이 진행 중입니다. 완료 후 다시 시도하세요.');
        continue;
      }
      if (run.worktreePath && run.worktreeBranch) {
        worktreeBusy.add(run.id);
        try {
          if (!run.worktreeMerged && !force) {
            const diff = await inspectWorktree(await resolveWorktree(run));
            if (!diff.ok) throw new Error(diff.error || '워크트리 검사 실패');
            if (diff.changedFiles.length) {
              warn('미병합 변경이 있어 워크트리를 보존했습니다. diff/merge를 사용하거나 폐기하려면 force: true로 다시 요청하세요.');
              continue;
            }
          }
          const repoRoot = worktrees.get(run.id)?.repoRoot ?? await resolveGitRepoRoot(run.cwd);
          if (!repoRoot) throw new Error('원본 Git 저장소를 찾을 수 없습니다.');
          const removed = await removeRunWorktree(run, { repoRoot, worktreePath: run.worktreePath, branch: run.worktreeBranch });
          if (!removed.ok) throw new Error(removed.error || '워크트리 정리 실패');
          cleaned++;
        } catch (error) {
          warn(errorText(error));
          continue;
        } finally {
          worktreeBusy.delete(run.id);
        }
        liveRuns.delete(run.id);
      } else if (liveRuns.delete(run.id)) {
        cleaned++;
      }
    }
    return { ok: true, cleaned, warnings };
  }

  const mcpHandler: CrewMcpToolHandler = {
    async handleAgentTool(ctx, args) {
      const action = String(args.type || '').trim();
      if (action === 'spawn') return spawnOrSend(ctx, args, false);
      if (action === 'send') return spawnOrSend(ctx, args, true);
      if (action === 'list') {
        const rows = listRuns(ctx.parentSessionId).map((r) => ({
          task_id: r.id, tag: r.tag, agent: r.agentId, harness: r.harnessId, model: r.model, effort: r.effort, status: r.status, stage: r.stage, ...worktreeFields(r), elapsedSec: Math.round(((r.endedAt || Date.now()) - r.startedAt) / 1000),
        }));
        return JSON.stringify({ workers: rows });
      }
      const targetId = String(args.task_id || args.sessionId || '').trim();
      const targetTag = String(args.tag || '').trim();
      const target = listRuns(ctx.parentSessionId).find((r) => (targetId && r.id === targetId) || (targetTag && r.tag === targetTag));
      if (action === 'status') {
        if (!target) return JSON.stringify({ workers: listRuns(ctx.parentSessionId).map((r) => ({ task_id: r.id, tag: r.tag, status: r.status, stage: r.stage, ...worktreeFields(r) })) });
        return JSON.stringify({ task_id: target.id, tag: target.tag, agent: target.agentId, status: target.status, stage: target.stage, failureReason: target.failureReason, ...worktreeFields(target), elapsedSec: Math.round(((target.endedAt || Date.now()) - target.startedAt) / 1000) });
      }
      if (action === 'read') {
        if (!target) return '대상을 찾지 못했습니다.';
        const live = liveRuns.get(target.id);
        const text = isActiveSubagentStatus(target.status)
          ? live?.currentText || live?.lastCompletedText
          : live?.lastCompletedText || live?.currentText;
        return text || target.resultSummary || '(출력 결과 없음)';
      }
      if (action === 'cancel' || action === 'close') {
        if (!target) return '대상을 찾지 못했습니다.';
        if (action === 'cancel' || (liveRuns.get(target.id)?.barrierGroup && isActiveSubagentStatus(target.status))) {
          const result = await cancelRun(target.id);
          if (!result.ok) return JSON.stringify({ ok: false, error: result.error ?? RUN_NOT_SETTLED });
        }
        if (action === 'close') {
          const live = liveRuns.get(target.id);
          if (live && !isActiveSubagentStatus(live.record.status)) {
            live.record.status = 'done';
            persistAndPublish(live, true);
            releaseBarrier(live.record.parentSessionId, live.barrierGroup);
          }
        }
        return JSON.stringify({ ok: true, task_id: target.id, tag: target.tag, action });
      }
      if (action === 'diff' || action === 'merge') {
        if (!target) return JSON.stringify({ ok: false, error: '대상을 찾지 못했습니다.' });
        if (action === 'merge' && ctx.permissionMode === 'plan') return JSON.stringify({ ok: false, error: '계획 모드에서는 병합할 수 없습니다.' });
        return JSON.stringify(await manageWorktree(target, action, args.cleanup !== false));
      }
      if (action === 'cleanup') {
        if ((targetId || targetTag) && !target) return JSON.stringify({ ok: false, error: '대상을 찾지 못했습니다.' });
        if (args.force === true && ctx.permissionMode === 'plan') return JSON.stringify({ ok: false, error: '계획 모드에서는 강제 정리할 수 없습니다.' });
        return JSON.stringify(await cleanupRuns(target ? [target] : listRuns(ctx.parentSessionId), args.force === true));
      }
      return `지원하지 않는 액션: ${action}`;
    },
    async handleExploreTool(ctx, args) {
      const query = String(args.query || '').trim();
      if (!query) return '오류: 탐색 질의(query)를 입력해 주세요.';
      return spawnOrSend(ctx, { type: 'spawn', agent: 'explore', prompt: query, cwd: args.cwd, barrier_group: args.barrier_group }, false);
    },
  };

  function listRuns(parentSessionId?: string): StoredSubagentRun[] {
    const persisted = deps.store.listSubagentRuns(parentSessionId);
    return persisted.map((r) => {
      const live = liveRuns.get(r.id);
      return live ? { ...live.record, pendingApproval: live.pendingApproval, pendingQuestion: live.pendingQuestion } : r;
    });
  }

  function cancelAdapterTurn(live: LiveRun): Promise<void> {
    const { id, harnessId } = live.record;
    const pending = cancellingRuns.get(id);
    if (pending) return pending;
    // Arm both guards before invoking the adapter: it can emit done before settling.
    // On rejection only the in-flight guard clears; done confirms the actual stop.
    unconfirmedCancelRunIds.add(id);
    const cancellation = Promise.resolve()
      .then(async () => {
        const adapter = deps.getAdapter(harnessId);
        if (!adapter) throw new Error('취소할 하네스가 연결되어 있지 않습니다.');
        await adapter.cancelTurn(id);
        unconfirmedCancelRunIds.delete(id);
      })
      .finally(() => { cancellingRuns.delete(id); });
    cancellingRuns.set(id, cancellation);
    return cancellation;
  }

  async function cancelRun(runId: string): Promise<{ ok: boolean; error?: string }> {
    const live = liveRuns.get(runId);
    if (!live) return { ok: false };
    if (worktreeBusy.has(runId)) return { ok: false };
    const queued = live.pendingQueue.splice(0);
    for (const item of queued) releaseBarrier(live.record.parentSessionId, item.barrierGroup);
    live.pendingApproval = null;
    live.pendingQuestion = null;
    try { await cancelAdapterTurn(live); }
    catch (error) { return { ok: false, error: errorText(error) }; }
    if (liveRuns.get(runId) !== live) return { ok: false };
    live.record.status = 'cancelled';
    live.record.stage = 'cancelled';
    live.record.endedAt = Date.now();
    persistAndPublish(live, true);
    releaseBarrier(live.record.parentSessionId, live.barrierGroup);
    publishApproval({ runId, parentSessionId: live.record.parentSessionId, pendingApproval: null, pendingQuestion: null });
    return { ok: true };
  }

  async function sendUserDirect(runId: string, message: string, interrupt = false): Promise<{ ok: boolean; mode: string; error?: string }> {
    const text = String(message || '').trim();
    if (!text) return { ok: false, mode: 'none', error: '전송할 명령을 입력해 주세요.' };
    let live = liveRuns.get(runId);
    if (!live) {
      const persisted = deps.store.getSubagentRun(runId);
      if (!persisted) return { ok: false, mode: 'none', error: '서브에이전트 기록을 찾지 못했습니다.' };
      live = {
        record: persisted,
        lastProgressAt: Date.now(),
        currentText: '',
        currentThinking: '',
        pendingOrigin: 'user-direct',
        pendingQueue: [],
        pendingApproval: null,
        pendingQuestion: null,
        liveMessages: [],
      };
      liveRuns.set(runId, live);
    }
    if (isCancellationPending(runId)) return { ok: false, mode: 'none', error: RUN_NOT_SETTLED };
    if (worktreeBusy.has(runId)) return { ok: false, mode: 'none', error: '워크트리 작업이 진행 중입니다.' };
    if (live.record.worktreePath && !isActiveSubagentStatus(live.record.status)) {
      if (live.record.worktreeMerged) return { ok: false, mode: 'none', error: '병합된 워크트리를 cleanup한 후 다시 실행하세요.' };
      worktreeBusy.add(runId);
      try { await resolveWorktree(live.record); }
      catch (error) { return { ok: false, mode: 'none', error: errorText(error) }; }
      finally { worktreeBusy.delete(runId); }
    }
    const adapter = deps.getAdapter(live.record.harnessId);
    if (!adapter) return { ok: false, mode: 'none', error: '해당 하네스가 비활성화되어 있습니다.' };
    if (isActiveSubagentStatus(live.record.status)) {
      const agentDef = deps.store.getAgent(live.record.agentId);
      const parentLead = leads.get(live.record.parentSessionId);
      const prevMode = live.record.permissionMode;
      const baseLeadMode = parentLead?.mode ?? fallbackLeadModeAfterRestart(prevMode);
      const directPerm = resolveEffectiveMode(baseLeadMode, agentDef?.permission ?? 'inherit');
      const directCommandGuard = resolveCommandGuard(directPerm.readOnlyGuard);
      const directFp = policyFingerprint(directPerm.mode, directPerm.readOnlyGuard, agentDef, directCommandGuard);
      const directPolicyChanged = Boolean(live.lastPolicyFingerprint && live.lastPolicyFingerprint !== directFp);
      if (permissionRank(directPerm.mode) < permissionRank(prevMode) || directPolicyChanged) {
        if (!(await cancelRun(runId)).ok) return { ok: false, mode: 'none', error: RUN_NOT_SETTLED };
        live.record.permissionMode = directPerm.mode;
        void dispatchSubagentTurn(live, text, 'user-direct', text);
        return { ok: true, mode: 'interrupted_resumed' };
      }
      if (adapter.capabilities.steering && !interrupt && directPerm.mode === prevMode) {
        const steerRes = await Promise.resolve(adapter.sendPrompt({
          tabSessionId: runId,
          externalSessionId: live.record.externalSessionId || null,
          agyConversationId: live.record.externalSessionId || null,
          prompt: text,
          cwd: executionCwd(live, directPerm.readOnlyGuard),
          model: live.record.model,
          effort: live.record.effort || 'default',
          mode: directPerm.mode,
          isSubagent: true,
          readOnlyGuard: directPerm.readOnlyGuard,
          commandGuard: directCommandGuard,
          systemPromptAppend: subagentSystemPrompt(live.record, agentDef),
          allowedMcps: agentDef?.allowedMcps,
          allowedSkills: agentDef?.allowedSkills,
          allowedPlugins: agentDef?.allowedPlugins,
          ...crewPromptOptions(agentDef ?? undefined),
        }));
        if (steerRes && !steerRes.ok) {
          if (!isActiveSubagentStatus(live.record.status)) {
            live.record.permissionMode = directPerm.mode;
            void dispatchSubagentTurn(live, text, 'user-direct', text);
            return { ok: true, mode: 'resumed' };
          }
          live.pendingQueue.push({ message: text, origin: 'user-direct' });
          return { ok: true, mode: 'queued' };
        }
        live.pendingOrigin = 'user-direct';
        live.pendingUserInstruction = text;
        live.liveMessages.push({ id: `u-${Date.now()}`, role: 'user', text, createdAt: Date.now() });
        return { ok: true, mode: 'steered' };
      }
      if (interrupt) {
        if (!(await cancelRun(runId)).ok) return { ok: false, mode: 'none', error: RUN_NOT_SETTLED };
        void dispatchSubagentTurn(live, text, 'user-direct', text);
        return { ok: true, mode: 'interrupted_resumed' };
      }
      live.pendingQueue.push({ message: text, origin: 'user-direct' });
      return { ok: true, mode: 'queued' };
    }
    void dispatchSubagentTurn(live, text, 'user-direct', text);
    return { ok: true, mode: 'resumed' };
  }

  async function loadTranscript(runId: string, opts?: { limit?: number; beforeIndex?: number }): Promise<AgentLoadedSession> {
    const live = liveRuns.get(runId);
    const rec = live?.record || deps.store.getSubagentRun(runId);
    if (!rec) return { messages: [], metrics: null };
    if (rec.externalSessionId) {
      const adapter = deps.getAdapter(rec.harnessId);
      if (adapter) {
        try {
          const loaded = await Promise.resolve(adapter.loadSession(rec.externalSessionId, rec.transcriptPath || undefined));
          if (loaded && Array.isArray(loaded.messages) && loaded.messages.length > 0) {
            return applyTranscriptWindow(loaded, opts);
          }
        } catch {
          // Fall back to live in-memory buffer if native transcript hasn't flushed yet
        }
      }
    }
    const msgs = live?.liveMessages || (rec.resultSummary ? [{ id: `res-${rec.id}`, role: 'assistant' as const, text: rec.resultSummary, createdAt: rec.endedAt || rec.updatedAt }] : []);
    return applyTranscriptWindow({ messages: msgs, metrics: null }, opts);
  }

  function resolvePermission(runId: string, requestId: string, optionId: string | null): boolean {
    const live = liveRuns.get(runId);
    if (!live) return false;
    const adapter = deps.getAdapter(live.record.harnessId);
    if (!adapter) return false;
    const ok = adapter.respondPermission(runId, requestId, optionId);
    live.pendingApproval = null;
    if (live.record.status === 'waiting_approval') {
      live.record.status = 'running';
      live.record.stage = 'running';
    }
    live.lastProgressAt = Date.now();
    persistAndPublish(live, true);
    publishApproval({ runId, parentSessionId: live.record.parentSessionId, pendingApproval: null, pendingQuestion: live.pendingQuestion });
    return ok;
  }

  function resolveQuestion(runId: string, requestId: string, answers: Record<string, string | string[]> | null): boolean {
    const live = liveRuns.get(runId);
    if (!live) return false;
    const adapter = deps.getAdapter(live.record.harnessId);
    if (!adapter?.respondQuestion) return false;
    const ok = adapter.respondQuestion(runId, requestId, answers);
    live.pendingQuestion = null;
    if (live.record.status === 'waiting_approval') {
      live.record.status = 'running';
      live.record.stage = 'running';
    }
    live.lastProgressAt = Date.now();
    persistAndPublish(live, true);
    publishApproval({ runId, parentSessionId: live.record.parentSessionId, pendingApproval: live.pendingApproval, pendingQuestion: null });
    return ok;
  }

  /** Intercepts adapter events for subagent runs. Returns true if consumed (must not pollute Lead chat). */
  function handleAdapterEvent(ev: AgentEvent): boolean {
    const sid = 'tabSessionId' in ev ? ev.tabSessionId : undefined;
    if (!sid) return false;
    const live = liveRuns.get(sid);
    if (live && ev.adapterId && ev.adapterId !== live.record.harnessId) return false;
    // The adapter protocol uses done (with optional error) for terminal events.
    const confirmedCancel = ev.type === 'done' && unconfirmedCancelRunIds.delete(sid);
    // Track Lead lifecycle passively without consuming Lead events
    if (!live) {
      if (ev.type === 'session_init' && typeof ev.agyConversationId === 'string') {
        updateLeadConversation(sid, ev.agyConversationId);
      } else if (ev.type === 'done') {
        onLeadDone(sid);
      }
      return false;
    }
    live.lastProgressAt = Date.now();

    if (ev.type === 'session_init' && typeof ev.agyConversationId === 'string') {
      live.record.externalSessionId = ev.agyConversationId;
      const adapter = deps.getAdapter(live.record.harnessId);
      const resolved = adapter?.resolveSessionPath?.(ev.agyConversationId);
      if (resolved) live.record.transcriptPath = resolved;
      persistAndPublish(live, true);
      return true;
    }
    if (ev.type === 'text_delta') {
      live.currentText += ev.delta;
      const tail = live.liveMessages.at(-1);
      if (tail && tail.role === 'assistant') tail.text += ev.delta;
      live.record.stage = 'streaming';
      streamBatcher.enqueue(sid, { runId: sid, parentSessionId: live.record.parentSessionId, textDelta: ev.delta, stage: 'streaming' });
      persistAndPublish(live);
      return true;
    }
    if (ev.type === 'thinking_delta') {
      live.currentThinking += ev.delta;
      const tail = live.liveMessages.at(-1);
      if (tail && tail.role === 'assistant') tail.thinking = (tail.thinking || '') + ev.delta;
      live.record.stage = 'thinking';
      streamBatcher.enqueue(sid, { runId: sid, parentSessionId: live.record.parentSessionId, thinkingDelta: ev.delta, stage: 'thinking' });
      persistAndPublish(live);
      return true;
    }
    if (ev.type === 'tool_use') {
      live.record.stage = `tool:${ev.tool.name}`;
      const tail = live.liveMessages.at(-1);
      if (tail && tail.role === 'assistant') {
        tail.tools = [...new Map([...(tail.tools || []), ev.tool].map((tool) => [tool.id, tool])).values()];
      }
      streamBatcher.enqueue(sid, { runId: sid, parentSessionId: live.record.parentSessionId, stage: live.record.stage, tools: [ev.tool] });
      persistAndPublish(live);
      return true;
    }
    if (ev.type === 'steps_update') {
      const total = ev.steps.length;
      const done = ev.steps.filter((s) => s.status === 'done').length;
      const current = ev.steps.find((s) => s.status === 'in_progress')?.title;
      live.record.todo = { done, total, current };
      persistAndPublish(live);
      return true;
    }
    if (ev.type === 'usage_delta') {
      if (ev.used > live.record.tokenTotal) live.record.tokenTotal = ev.used;
      persistAndPublish(live);
      return true;
    }
    if (ev.type === 'metrics' && ev.metrics) {
      if (ev.metrics.sessionCumulative) {
        live.record.tokenTotal = Math.max(live.record.tokenTotal, ev.metrics.sessionCumulative);
      }
      if (typeof ev.metrics.currentContext === 'number') live.record.lastContextUsed = ev.metrics.currentContext;
      if (typeof ev.metrics.contextWindow === 'number') live.record.contextWindow = ev.metrics.contextWindow;
      if (typeof ev.metrics.usedPct === 'number') live.record.lastUsedPct = ev.metrics.usedPct;
      if (typeof ev.metrics.lastCacheRead === 'number') live.record.lastCacheRead = ev.metrics.lastCacheRead;
      if (typeof ev.metrics.lastCacheWrite === 'number') live.record.lastCacheWrite = ev.metrics.lastCacheWrite;
      if (typeof ev.metrics.lastCacheHitPct === 'number') live.record.lastCacheHitPct = ev.metrics.lastCacheHitPct;
      if (typeof ev.metrics.lastCallAt === 'number') live.record.lastCallAt = ev.metrics.lastCallAt;
      persistAndPublish(live);
      return true;
    }
    if (ev.type === 'permission_request') {
      live.pendingApproval = ev.request;
      live.record.status = 'waiting_approval';
      live.record.stage = `승인 대기: ${ev.request.toolName}`;
      persistAndPublish(live, true);
      publishApproval({ runId: sid, parentSessionId: live.record.parentSessionId, pendingApproval: ev.request, pendingQuestion: live.pendingQuestion });
      return true;
    }
    if (ev.type === 'permission_cleared') {
      live.pendingApproval = null;
      if (live.record.status === 'waiting_approval') { live.record.status = 'running'; live.record.stage = 'running'; }
      persistAndPublish(live, true);
      publishApproval({ runId: sid, parentSessionId: live.record.parentSessionId, pendingApproval: null, pendingQuestion: live.pendingQuestion });
      return true;
    }
    if (ev.type === 'question_request') {
      live.pendingQuestion = ev.request;
      live.record.status = 'waiting_approval';
      live.record.stage = '사용자 답변 대기';
      persistAndPublish(live, true);
      publishApproval({ runId: sid, parentSessionId: live.record.parentSessionId, pendingApproval: live.pendingApproval, pendingQuestion: ev.request });
      return true;
    }
    if (ev.type === 'question_cleared') {
      live.pendingQuestion = null;
      if (live.record.status === 'waiting_approval') { live.record.status = 'running'; live.record.stage = 'running'; }
      persistAndPublish(live, true);
      publishApproval({ runId: sid, parentSessionId: live.record.parentSessionId, pendingApproval: live.pendingApproval, pendingQuestion: null });
      return true;
    }
    if (ev.type === 'done') {
      if ((worktreeBusy.has(sid) || isCancellationPending(sid) || confirmedCancel) && !isActiveSubagentStatus(live.record.status)) return true;
      streamBatcher.flush();
      live.pendingApproval = null;
      live.pendingQuestion = null;
      const tail = live.liveMessages.at(-1);
      if (tail && tail.role === 'assistant') tail.streaming = false;
      if (live.record.externalSessionId && !live.record.transcriptPath) {
        const adapter = deps.getAdapter(live.record.harnessId);
        const resolved = adapter?.resolveSessionPath?.(live.record.externalSessionId);
        if (resolved) live.record.transcriptPath = resolved;
      }
      const wasCancelled = live.record.status === 'cancelled' || confirmedCancel || isCancellationPending(sid);
      live.record.status = wasCancelled ? 'cancelled' : ev.error ? 'failed' : 'done';
      if (live.record.status === 'done') {
        live.record.turnCount = (live.record.turnCount || 0) + 1;
        if (!live.record.lastCallAt) live.record.lastCallAt = Date.now();
      }
      live.record.stage = live.record.status;
      if (ev.error) live.record.failureReason = ev.error;
      live.record.endedAt = Date.now();
      const report = parseCompletionReport(live.currentText || '');
      const summary = report.summary || ev.error || '(완료)';
      live.lastCompletedText = summary;
      live.record.resultSummary = summary.length <= MAX_STORED_RESULT_CHARS ? summary
        : summary.slice(0, MAX_STORED_RESULT_CHARS) + '\n[데몬 저장 상한 초과: 이후 내용 생략]';
      persistAndPublish(live, true);
      publishApproval({ runId: sid, parentSessionId: live.record.parentSessionId, pendingApproval: null, pendingQuestion: null });

      // Build async <task-notification> for Lead (special user-direct attribution when user intervened!)
      const isUserDirect = live.pendingOrigin === 'user-direct';
      const result = renderCompletionResult(summary, report.limit, sid);
      const envelope = isUserDirect
        ? [
            '<task-notification origin="user-direct">',
            `<task-id>${live.record.id}</task-id>`,
            `<tag>${live.record.tag}</tag>`,
            `<agent>${live.record.agentId}</agent>`,
            `<status>${live.record.status}</status>`,
            `<user-instruction>${(live.pendingUserInstruction || '').slice(0, 600)}</user-instruction>`,
            '<note>사용자가 이 서브에이전트에게 직접 추가 지시를 내려 반영 완료했습니다. 이는 사용자의 명시적 추가 요구사항이므로, 이후 판단과 Reviewer 검수 브리프의 정당한 기준(User Criteria)에 반드시 포함하세요.</note>',
            result,
            '</task-notification>',
          ].join('\n')
        : [
            '<task-notification>',
            `<task-id>${live.record.id}</task-id>`,
            `<tag>${live.record.tag}</tag>`,
            `<agent>${live.record.agentId}</agent>`,
            `<status>${live.record.status}</status>`,
            result,
            '</task-notification>',
          ].join('\n');
      // Keep the checkout between queued turns; inspect again and clean after the final turn.
      const next = wasCancelled ? undefined : live.pendingQueue[0];
      if (wasCancelled) {
        const queued = live.pendingQueue.splice(0);
        for (const item of queued) releaseBarrier(live.record.parentSessionId, item.barrierGroup);
      }
      notifyWorktreeCompletion(live, envelope, next && (() => {
        if (live.pendingQueue[0] !== next) return;
        live.pendingQueue.shift();
        if ('barrierGroup' in next) assignGroup(live, next.barrierGroup);
        void dispatchSubagentTurn(live, next.message, next.origin, next.origin === 'user-direct' ? next.message : undefined);
      }), isUserDirect || Boolean(ev.error) || summary.startsWith('Status: blocked'));
      return true;
    }
    return true;
  }

  // Progress watchdog timer for stalled unattended subagent runs
  const watchdog = setInterval(() => {
    const now = Date.now();
    for (const [id, live] of liveRuns) {
      if (live.record.status === 'running' && !isCancellationPending(id) && now - live.lastProgressAt > STALL_TIMEOUT_MS) {
        live.record.failureReason = 'stalled';
        live.record.status = 'failed';
        live.record.stage = 'stalled';
        live.record.endedAt = now;
        void cancelAdapterTurn(live).catch(() => { /* Keep the guard until the adapter reports done. */ });
        persistAndPublish(live, true);
        queueLeadNotification(live.record.parentSessionId, [
          '<task-notification>',
          `<task-id>${id}</task-id>`,
          `<tag>${live.record.tag}</tag>`,
          `<agent>${live.record.agentId}</agent>`,
          '<status>failed</status>',
          '<summary>stalled: 장시간 진행 응답이 없어 워치독이 서브에이전트 턴 취소를 요청했습니다.</summary>',
          '</task-notification>',
        ].join('\n'), live.barrierGroup, true);
      }
    }
  }, WATCHDOG_INTERVAL_MS);
  watchdog.unref?.();

  function registerRpc(register: (method: string, handler: Handler) => void): void {
    register(SUBAGENT_RPC.LIST, (p: any) => {
      const tab = typeof p?.parentSessionId === 'string' && p.parentSessionId ? p.parentSessionId : undefined;
      return listRuns(tab ? tabs.get(tab)?.parent ?? tab : undefined).map((run) => presentRun(run, tab));
    });
    register(SUBAGENT_RPC.LOAD_TRANSCRIPT, (p: any) => loadTranscript(String(p?.runId || ''), { limit: p?.limit, beforeIndex: p?.beforeIndex }));
    register(SUBAGENT_RPC.SEND_USER_DIRECT, (p: any) => sendUserDirect(String(p?.runId || ''), String(p?.message || ''), Boolean(p?.interrupt)));
    register(SUBAGENT_RPC.CANCEL, (p: any) => cancelRun(String(p?.runId || '')));
    register(SUBAGENT_RPC.RESOLVE_PERMISSION, (p: any) => resolvePermission(String(p?.runId || ''), String(p?.requestId || ''), p?.optionId ?? null));
    register(SUBAGENT_RPC.RESOLVE_QUESTION, (p: any) => resolveQuestion(String(p?.runId || ''), String(p?.requestId || ''), p?.answers ?? null));
  }

  function deleteRunsForParent(parentSessionId: string): void {
    for (const [id, live] of liveRuns) {
      if (live.record.parentSessionId === parentSessionId) {
        if (isActiveSubagentStatus(live.record.status)) void cancelRun(id);
        liveRuns.delete(id);
        worktrees.delete(id);
      }
    }
    owners.delete(parentSessionId);
    for (const [tab, binding] of tabs) {
      if (binding.parent === parentSessionId) tabs.delete(tab);
    }
    leads.delete(parentSessionId);
    departingTurns.delete(parentSessionId);
    deps.store.deleteSubagentRunsForParent(parentSessionId);
  }

  function dispose(): void {
    clearInterval(watchdog);
    deltaBatcher.dispose();
    streamBatcher.dispose();
    liveRuns.clear();
    worktrees.clear();
    unconfirmedCancelRunIds.clear();
    leads.clear();
    tabs.clear();
    owners.clear();
    departingTurns.clear();
    notificationSends.clear();
  }

  return {
    mcpHandler,
    registerLeadTurn,
    hasActiveSubagents,
    annotateDone,
    bindLeadTab,
    detachLeadTab,
    handleAdapterEvent,
    registerRpc,
    listRuns,
    sendUserDirect,
    cancelRun,
    deleteRunsForParent,
    dispose,
  };
}

export type SubagentOrchestrator = ReturnType<typeof createSubagentOrchestrator>;
