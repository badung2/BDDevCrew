import crypto from 'node:crypto';
import { AGENT_BUS } from '../src/shared/agentProtocol';
import type { AgentAdapterHostService, AgentLoadedSession, AgentSendPromptRequest } from '../src/shared/agentProtocol';
import { resolveActiveCommandGuard, type ActiveCommandGuardPolicy } from '../src/shared/commandGuard';
import type { AgentEvent, ChatMessage, ChatMode, PermissionPrompt, QuestionPrompt, ToolCallItem } from '../src/shared/types';
import {
  SUBAGENT_BUS,
  SUBAGENT_RPC,
  isActiveSubagentStatus,
  type SubagentRunRecord,
  type WorkflowAgent,
} from '../src/shared/workflowProtocol';
import type { CrewMcpSessionContext, CrewMcpToolHandler } from './crewMcpServer';
import { KeyedEventBatcher } from './eventBatcher';
import type { Handler, Publish } from './runtime';
import { applyTranscriptWindow } from './transcriptWindow';
import { composeSubagentPrompt } from './workflowSeeds';
import { REUSED_TASK_HEADER, defaultReuseModeForAgent, pickReusableSubagentRun } from './subagentReusePolicy';
import type { WorkflowStore } from './workflows';

const MAX_CONCURRENT = Math.max(1, Math.min(12, Number(process.env.BDDEVCREW_MAX_SUBAGENTS || 4) || 4));
const STALL_TIMEOUT_MS = Math.max(60_000, Number(process.env.BDDEVCREW_SUBAGENT_STALL_MS || 5 * 60_000) || 5 * 60_000);
const WATCHDOG_INTERVAL_MS = 30_000;

interface LiveRun {
  record: SubagentRunRecord;
  lastProgressAt: number;
  currentText: string;
  currentThinking: string;
  pendingOrigin: 'lead' | 'user-direct';
  pendingUserInstruction?: string;
  pendingQueue: Array<{ message: string; origin: 'lead' | 'user-direct' }>;
  pendingApproval: PermissionPrompt | null;
  pendingQuestion: QuestionPrompt | null;
  lastPolicyFingerprint?: string;
  liveMessages: ChatMessage[];
}

interface LeadContext {
  parentSessionId: string;
  projectId: string;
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
  pendingNotifications: string[];
}

type LeadTurn = Omit<LeadContext, 'inTurn' | 'pendingNotifications'>;

export interface OrchestratorDeps {
  store: WorkflowStore;
  resolveCrewPlugins?: (agent: Pick<WorkflowAgent, 'allowedCrewMcps' | 'allowedCrewSkills'>) =>
    Pick<AgentSendPromptRequest, 'crewMcps' | 'crewSkills'>;
  publish: Publish;
  getAdapter: (adapterId: string) => AgentAdapterHostService | undefined;
  sendToLead: (lead: LeadTurn & { prompt: string }) => Promise<void | ((targetTab?: string) => void)>;
  revokeLeadToken: (parentSessionId: string) => void;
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
    tabs.set(tab, { adapterId, parent, conversationId: external, watched: !forTurn || Boolean(reusable && previous.watched) });
    if (owner !== tab && (forTurn || !owner || !leads.get(parent)?.inTurn)) {
      if (owner) deps.revokeLeadToken(parent);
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
    deps.revokeLeadToken(parent);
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

  function queueLeadNotification(parentSessionId: string, envelope: string): void {
    const lead = leads.get(parentSessionId);
    if (!lead) return;
    lead.pendingNotifications.push(envelope);
    if (!lead.inTurn) {
      void flushLeadNotifications(parentSessionId);
    }
  }

  async function flushLeadNotifications(parentSessionId: string): Promise<void> {
    const lead = leads.get(parentSessionId);
    if (!lead || owners.get(parentSessionId) !== lead.tabSessionId || lead.inTurn
      || notificationSends.has(parentSessionId) || lead.pendingNotifications.length === 0) return;
    const batchSize = lead.pendingNotifications.length;
    const combined = lead.pendingNotifications.slice(0, batchSize).join('\n\n');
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
    lead.pendingNotifications.splice(0, batchSize);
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

  function activeCount(): number {
    let n = 0;
    for (const live of liveRuns.values()) {
      if (isActiveSubagentStatus(live.record.status)) n++;
    }
    return n;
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

  async function dispatchSubagentTurn(live: LiveRun, prompt: string, origin: 'lead' | 'user-direct', userInstruction?: string): Promise<void> {
    const adapter = deps.getAdapter(live.record.harnessId);
    if (!adapter) {
      live.record.status = 'failed';
      live.record.stage = 'adapter-unavailable';
      live.record.failureReason = '하네스가 비활성화되었거나 연결되지 않았습니다.';
      live.record.endedAt = Date.now();
      persistAndPublish(live, true);
      return;
    }
    const agentDef = deps.store.getAgent(live.record.agentId);
    const systemPromptAppend = agentDef ? composeSubagentPrompt(agentDef) : undefined;
    const parentLead = leads.get(live.record.parentSessionId);
    const baseLeadMode = parentLead?.mode ?? fallbackLeadModeAfterRestart(live.record.permissionMode);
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
      cwd: live.record.cwd,
      model: live.record.model,
      effort: live.record.effort || 'default',
      mode: live.record.permissionMode,
      isSubagent: true,
      readOnlyGuard,
      commandGuard,
      allowedMcps: agentDef?.allowedMcps ?? [],
      allowedSkills: agentDef?.allowedSkills ?? [],
      allowedPlugins: agentDef?.allowedPlugins ?? [],
      ...crewPromptOptions(agentDef),
      systemPromptAppend,
    };
    const res = await Promise.resolve(adapter.sendPrompt(req));
    if (res && !res.ok) {
      live.record.status = 'failed';
      live.record.stage = 'error';
      live.record.failureReason = res.error || '서브에이전트 실행 시작 실패';
      live.record.endedAt = Date.now();
      persistAndPublish(live, true);
      const envelope = [
        '<task-notification>',
        `<task-id>${live.record.id}</task-id>`,
        `<tag>${live.record.tag}</tag>`,
        `<agent>${live.record.agentId}</agent>`,
        '<status>failed</status>',
        `<summary>${live.record.failureReason}</summary>`,
        '</task-notification>',
      ].join('\n');
      queueLeadNotification(live.record.parentSessionId, envelope);
    }
  }

  async function spawnOrSend(ctx: CrewMcpSessionContext, args: Record<string, unknown>, isSend: boolean): Promise<string> {
    const rawPrompt = String(args.prompt || args.message || '').trim();
    const extraCtx = typeof args.context === 'string' && args.context.trim() ? `\n\n[추가 문맥]\n${args.context.trim()}` : '';
    const fullPrompt = rawPrompt + extraCtx;
    if (!fullPrompt) return '오류: prompt 또는 message 내용이 필요합니다.';

    const requestedTag = typeof args.tag === 'string' ? args.tag.trim().slice(0, 64) : '';
    const requestedId = typeof args.sessionId === 'string' ? args.sessionId.trim() : (typeof args.task_id === 'string' ? args.task_id.trim() : '');

    let existingLive: LiveRun | undefined;
    if (requestedId) existingLive = liveRuns.get(requestedId);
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
      const existingAgentDef = deps.store.getAgent(existingLive.record.agentId);
      const prevMode = existingLive.record.permissionMode;
      const refreshedPerm = resolveEffectiveMode(ctx.permissionMode, existingAgentDef?.permission ?? 'inherit');
      const refreshedCommandGuard = resolveCommandGuard(refreshedPerm.readOnlyGuard);
      const nextFp = policyFingerprint(refreshedPerm.mode, refreshedPerm.readOnlyGuard, existingAgentDef, refreshedCommandGuard);
      const policyChanged = Boolean(existingLive.lastPolicyFingerprint && existingLive.lastPolicyFingerprint !== nextFp);
      if (isActiveSubagentStatus(existingLive.record.status)) {
        if (permissionRank(refreshedPerm.mode) < permissionRank(prevMode) || policyChanged) {
          await cancelRun(existingLive.record.id);
          existingLive.record.permissionMode = refreshedPerm.mode;
          void dispatchSubagentTurn(existingLive, fullPrompt, 'lead');
          return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'restarted' });
        }
        const adapter = deps.getAdapter(existingLive.record.harnessId);
        if (adapter?.capabilities.steering && refreshedPerm.mode === prevMode) {
          const agentDef = existingAgentDef;
          const steerRes = await Promise.resolve(adapter.sendPrompt({
            tabSessionId: existingLive.record.id,
            externalSessionId: existingLive.record.externalSessionId || null,
            agyConversationId: existingLive.record.externalSessionId || null,
            prompt: fullPrompt,
            cwd: existingLive.record.cwd,
            model: existingLive.record.model,
            effort: existingLive.record.effort || 'default',
            mode: refreshedPerm.mode,
            isSubagent: true,
            readOnlyGuard: refreshedPerm.readOnlyGuard,
            commandGuard: refreshedCommandGuard,
            systemPromptAppend: agentDef ? composeSubagentPrompt(agentDef) : undefined,
            allowedMcps: agentDef?.allowedMcps,
            allowedSkills: agentDef?.allowedSkills,
            allowedPlugins: agentDef?.allowedPlugins,
            ...crewPromptOptions(agentDef),
          }));
          if (!steerRes || steerRes.ok) {
            existingLive.record.permissionMode = refreshedPerm.mode;
            return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'steered' });
          }
          if (!isActiveSubagentStatus(existingLive.record.status)) {
            existingLive.record.permissionMode = refreshedPerm.mode;
            void dispatchSubagentTurn(existingLive, fullPrompt, 'lead');
            return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'resumed' });
          }
        }
        existingLive.pendingQueue.push({ message: fullPrompt, origin: 'lead' });
        return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'queued', queueDepth: existingLive.pendingQueue.length });
      }
      existingLive.record.permissionMode = refreshedPerm.mode;
      void dispatchSubagentTurn(existingLive, fullPrompt, 'lead');
      return JSON.stringify({ ok: true, task_id: existingLive.record.id, tag: existingLive.record.tag, status: 'resumed' });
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
    if (activeCount() >= MAX_CONCURRENT) {
      return `오류: 동시 실행 가능한 서브에이전트 상한(${MAX_CONCURRENT}개)에 도달했습니다. 진행 중인 작업이 끝난 뒤 다시 요청하세요.`;
    }

    const now = Date.now();
    const effectiveCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : ctx.cwd;
    const effectiveEffort = agentDef.effort || 'default';
    const { mode } = resolveEffectiveMode(ctx.permissionMode, agentDef.permission);

    // Self-adaptive session reuse: only when caller did not request a distinct explicit tag
    // (preserves explicit tag -> send() contract while auto-reusing untagged/explore runs).
    const reuseDecision = !requestedTag
      ? pickReusableSubagentRun(
          listRuns(ctx.parentSessionId),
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
      reusableLive.record.briefSummary = rawPrompt.slice(0, 260);
      reusableLive.record.reuseCount = (reusableLive.record.reuseCount || 0) + 1;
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
    });
  }

  const mcpHandler: CrewMcpToolHandler = {
    async handleAgentTool(ctx, args) {
      const action = String(args.type || '').trim();
      if (action === 'spawn') return spawnOrSend(ctx, args, false);
      if (action === 'send') return spawnOrSend(ctx, args, true);
      if (action === 'list') {
        const rows = listRuns(ctx.parentSessionId).map((r) => ({
          task_id: r.id, tag: r.tag, agent: r.agentId, harness: r.harnessId, model: r.model, effort: r.effort, status: r.status, stage: r.stage, elapsedSec: Math.round(((r.endedAt || Date.now()) - r.startedAt) / 1000),
        }));
        return JSON.stringify({ workers: rows });
      }
      const targetId = String(args.task_id || args.sessionId || '').trim();
      const targetTag = String(args.tag || '').trim();
      const target = listRuns(ctx.parentSessionId).find((r) => (targetId && r.id === targetId) || (targetTag && r.tag === targetTag));
      if (action === 'status') {
        if (!target) return JSON.stringify({ workers: listRuns(ctx.parentSessionId).map((r) => ({ task_id: r.id, tag: r.tag, status: r.status, stage: r.stage })) });
        return JSON.stringify({ task_id: target.id, tag: target.tag, agent: target.agentId, status: target.status, stage: target.stage, failureReason: target.failureReason, elapsedSec: Math.round(((target.endedAt || Date.now()) - target.startedAt) / 1000) });
      }
      if (action === 'read') {
        if (!target) return '대상을 찾지 못했습니다.';
        const live = liveRuns.get(target.id);
        return live?.currentText || target.resultSummary || '(출력 결과 없음)';
      }
      if (action === 'cancel' || action === 'close') {
        if (!target) return '대상을 찾지 못했습니다.';
        if (action === 'cancel') await cancelRun(target.id);
        else {
          const live = liveRuns.get(target.id);
          if (live && !isActiveSubagentStatus(live.record.status)) {
            live.record.status = 'done';
            persistAndPublish(live, true);
          }
        }
        return JSON.stringify({ ok: true, task_id: target.id, tag: target.tag, action });
      }
      if (action === 'cleanup') {
        let cleaned = 0;
        for (const [id, live] of liveRuns) {
          if (live.record.parentSessionId === ctx.parentSessionId && !isActiveSubagentStatus(live.record.status)) {
            liveRuns.delete(id);
            cleaned++;
          }
        }
        return JSON.stringify({ ok: true, cleaned });
      }
      return `지원하지 않는 액션: ${action}`;
    },
    async handleExploreTool(ctx, args) {
      const query = String(args.query || '').trim();
      if (!query) return '오류: 탐색 질의(query)를 입력해 주세요.';
      return spawnOrSend(ctx, { type: 'spawn', agent: 'explore', prompt: query, cwd: args.cwd }, false);
    },
  };

  function listRuns(parentSessionId?: string): SubagentRunRecord[] {
    const persisted = deps.store.listSubagentRuns(parentSessionId);
    return persisted.map((r) => {
      const live = liveRuns.get(r.id);
      return live ? { ...live.record, pendingApproval: live.pendingApproval, pendingQuestion: live.pendingQuestion } : r;
    });
  }

  async function cancelRun(runId: string): Promise<{ ok: boolean }> {
    const live = liveRuns.get(runId);
    if (!live) return { ok: false };
    live.pendingQueue.length = 0;
    live.pendingApproval = null;
    live.pendingQuestion = null;
    const adapter = deps.getAdapter(live.record.harnessId);
    if (adapter) {
      try { await Promise.resolve(adapter.cancelTurn(runId)); } catch { /* ignore */ }
    }
    live.record.status = 'cancelled';
    live.record.stage = 'cancelled';
    live.record.endedAt = Date.now();
    persistAndPublish(live, true);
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
        await cancelRun(runId);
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
          cwd: live.record.cwd,
          model: live.record.model,
          effort: live.record.effort || 'default',
          mode: directPerm.mode,
          isSubagent: true,
          readOnlyGuard: directPerm.readOnlyGuard,
          commandGuard: directCommandGuard,
          systemPromptAppend: agentDef ? composeSubagentPrompt(agentDef) : undefined,
          allowedMcps: agentDef?.allowedMcps,
          allowedSkills: agentDef?.allowedSkills,
          allowedPlugins: agentDef?.allowedPlugins,
          ...crewPromptOptions(agentDef),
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
        await cancelRun(runId);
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
    // Track Lead lifecycle passively without consuming Lead events
    if (!liveRuns.has(sid)) {
      if (ev.type === 'session_init' && typeof ev.agyConversationId === 'string') {
        updateLeadConversation(sid, ev.agyConversationId);
      } else if (ev.type === 'done') {
        onLeadDone(sid);
      }
      return false;
    }
    const live = liveRuns.get(sid)!;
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
      const wasCancelled = live.record.status === 'cancelled';
      live.record.status = wasCancelled ? 'cancelled' : ev.error ? 'failed' : 'done';
      if (live.record.status === 'done') {
        live.record.turnCount = (live.record.turnCount || 0) + 1;
        if (!live.record.lastCallAt) live.record.lastCallAt = Date.now();
      }
      live.record.stage = live.record.status;
      if (ev.error) live.record.failureReason = ev.error;
      live.record.endedAt = Date.now();
      const summary = live.currentText.trim() || ev.error || '(완료)';
      live.record.resultSummary = summary.slice(0, 4000);
      persistAndPublish(live, true);
      publishApproval({ runId: sid, parentSessionId: live.record.parentSessionId, pendingApproval: null, pendingQuestion: null });

      // Build async <task-notification> for Lead (special user-direct attribution when user intervened!)
      const isUserDirect = live.pendingOrigin === 'user-direct';
      const envelope = isUserDirect
        ? [
            '<task-notification origin="user-direct">',
            `<task-id>${live.record.id}</task-id>`,
            `<tag>${live.record.tag}</tag>`,
            `<agent>${live.record.agentId}</agent>`,
            `<status>${live.record.status}</status>`,
            `<user-instruction>${(live.pendingUserInstruction || '').slice(0, 600)}</user-instruction>`,
            '<note>사용자가 이 서브에이전트에게 직접 추가 지시를 내려 반영 완료했습니다. 이는 사용자의 명시적 추가 요구사항이므로, 이후 판단과 Reviewer 검수 브리프의 정당한 기준(User Criteria)에 반드시 포함하세요.</note>',
            `<result>${summary.slice(0, 3000)}</result>`,
            '</task-notification>',
          ].join('\n')
        : [
            '<task-notification>',
            `<task-id>${live.record.id}</task-id>`,
            `<tag>${live.record.tag}</tag>`,
            `<agent>${live.record.agentId}</agent>`,
            `<status>${live.record.status}</status>`,
            `<result>${summary.slice(0, 3000)}</result>`,
            '</task-notification>',
          ].join('\n');
      queueLeadNotification(live.record.parentSessionId, envelope);

      // Drain queued follow-up for non-steering harnesses (Claude/Agy)
      if (live.pendingQueue.length > 0 && !wasCancelled) {
        const next = live.pendingQueue.shift()!;
        void dispatchSubagentTurn(live, next.message, next.origin, next.origin === 'user-direct' ? next.message : undefined);
      }
      return true;
    }
    return true;
  }

  // Progress watchdog timer for stalled unattended subagent runs
  const watchdog = setInterval(() => {
    const now = Date.now();
    for (const [id, live] of liveRuns) {
      if (live.record.status === 'running' && now - live.lastProgressAt > STALL_TIMEOUT_MS) {
        live.record.failureReason = 'stalled';
        live.record.status = 'failed';
        live.record.stage = 'stalled';
        live.record.endedAt = now;
        const adapter = deps.getAdapter(live.record.harnessId);
        try { void adapter?.cancelTurn(id); } catch { /* ignore */ }
        persistAndPublish(live, true);
        queueLeadNotification(live.record.parentSessionId, [
          '<task-notification>',
          `<task-id>${id}</task-id>`,
          `<tag>${live.record.tag}</tag>`,
          `<agent>${live.record.agentId}</agent>`,
          '<status>failed</status>',
          '<summary>stalled: 장시간 진행 응답이 없어 워치독이 서브에이전트 턴을 중단했습니다.</summary>',
          '</task-notification>',
        ].join('\n'));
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
      }
    }
    if (owners.delete(parentSessionId)) deps.revokeLeadToken(parentSessionId);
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
    leads.clear();
    tabs.clear();
    owners.clear();
    departingTurns.clear();
    notificationSends.clear();
  }

  return {
    mcpHandler,
    registerLeadTurn,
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
