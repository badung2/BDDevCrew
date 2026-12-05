import { addClaudeRange, claudeBlockRanges, claudeRangeFields, isClaudeTurnId } from '../../shared/claudeResponse';
import { mergeClaudeReply, mergeRemoteHistory, sanitizeChatHistory } from './remoteHistory';
import { findActiveA2uiMessage } from './a2ui/activeMessage';
import { formatA2uiActionPrompt, prepareA2uiPrompt, type A2uiAction } from '../../shared/a2ui';
import { evaluateContextEfficiency, type ContextEfficiencyResult } from '../../shared/contextEfficiency';
import { builtinSlashCommandsForAdapter } from './modelCatalog';
import { CREW_NEUTRAL_TITLE, extractStandaloneCrewTitle, prependCrewTitleDirective, readLeadingCrewTitle } from '../../shared/crewTitle';
import { useWorkflowStore } from '../workflow/workflowStore';
import { create } from 'zustand';
import { serverProjectIdForHost } from '../../shared/projectProtocol';
import {
  agentRpc,
  type AgentModelOption,
  type AgentModelCatalog,
  type ClientAgentAdapterDescriptor,
} from '../../shared/agentProtocol';
import type {
  AccountQuotaSnapshot,
  AgentEvent,
  AuthPrompt,
  ChatBlock,
  ChatMessage,
  ChatMode,
  ChatStepItem,
  PermissionPrompt,
  QuestionPrompt,
  SessionMetrics,
} from '../../shared/types';
import { FALLBACK_AGY_MODELS } from '../agent-agy/types';
import { FALLBACK_CLAUDE_MODELS } from '../agent-claude/types';
import { FALLBACK_CODEX_MODELS } from '../agent-codex/types';

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function assistantEventIndex(list: ChatMessage[], providerTurnId?: string): number {
  if (!providerTurnId) return list.length - 1;
  const index = list.findIndex((m) => m.role === 'assistant' && m.providerTurnId === providerTurnId);
  return index < 0 ? list.length : index;
}

function completedReplyIndex(list: ChatMessage[], turnId: string | undefined, endedAt: number): number {
  const ownPrompt = list.findIndex((m) => m.role === 'user' && m.providerTurnId === turnId);
  const later = list.findIndex((m, i) => i > ownPrompt && (m.streaming || m.createdAt > endedAt));
  if (later < 0) return list.length;
  return later - 1 > ownPrompt && list[later - 1]?.role === 'user' &&
    list[later - 1].providerTurnId === list[later].providerTurnId ? later - 1 : later;
}

function claudeBlockKey(id: string): ['claude', string, number] | undefined {
  if (!id.startsWith('["claude",')) return undefined;
  try {
    const key = JSON.parse(id);
    if (typeof key[1] === 'string' && Number.isSafeInteger(key[2])) return key;
  } catch { /* legacy or malformed ID */ }
}

function closeOpenThinkingBlocks(blocks: ChatBlock[], now: number): ChatBlock[] {
  let changed = false;
  const next = blocks.map((b) => {
    if (b.type === 'thinking' && !b.endedAt) {
      changed = true;
      return { ...b, endedAt: now };
    }
    return b;
  });
  return changed ? next : blocks;
}

const DEFAULT_FALLBACK_MODELS_BY_ADAPTER: Record<string, AgentModelOption[]> = {
  'agent-agy': FALLBACK_AGY_MODELS,
  'agent-claude': FALLBACK_CLAUDE_MODELS,
  'agent-codex': FALLBACK_CODEX_MODELS,
};

export interface QueuedPromptItem {
  id: string;
  prompt: string;
  images?: string[];
  a2uiEnabled?: boolean;
}

export interface ChatTabState extends Record<string, unknown> {
  sessionId: string;
  adapterId: string;
  externalSessionId: string | null;
  agyConversationId: string | null;
  cwd: string;
  addDirs?: string[];
  projectLabel?: string;
  projectOwnerKey?: string;
  model: string;
  effort: string;
  mode: ChatMode;
  source?: 'cli' | 'app' | 'new';
  initialPrompt?: string;
  crewTitleManaged?: true;
}

export interface ChatRuntimeBridgeCallbacks {
  invokeRpc: <TRes = unknown>(method: string, payload?: unknown) => Promise<TRes>;
  getPendingMessageMode: () => 'queue' | 'immediate';
  getA2uiEnabled: () => boolean;
  updateTabStateBySession: (tabSessionId: string, patch: Partial<ChatTabState>) => void;
  updateTabTitleBySession: (tabSessionId: string, title: string) => void;
  findTabBySessionId: (tabSessionId: string) => { groupId: string; tabId: string; state: ChatTabState } | null;
}

interface A2uiActionOrigin {
  sessionId: string;
  messageId: string;
  adapterId: string;
  externalSessionId: string;
  hostId?: string;
}

export interface SentChatRequest {
  hostId: string;
  adapterId: string;
  cwd: string;
  projectOwnerKey?: string;
  at: number;
}

export interface ChatSessionStoreState {
  messagesBySession: Record<string, ChatMessage[]>;
  sentRequestsBySession: Record<string, SentChatRequest>;
  metricsBySession: Record<string, SessionMetrics>;
  runningSessions: Record<string, boolean>;
  queuedPromptsBySession: Record<string, QueuedPromptItem[]>;
  pendingContextAdviceBySession: Record<string, { text: string; attachments: string[]; delivery?: 'queue' | 'immediate'; fromQueue?: boolean; a2uiEnabled?: boolean; result: ContextEfficiencyResult }>;
  assetTokensBySession: Record<string, number>;
  authPrompts: Record<string, AuthPrompt>;
  permissionPrompts: Record<string, PermissionPrompt>;
  questionPrompts: Record<string, QuestionPrompt>;
  noticesBySession: Record<string, Array<{ id: string; level: 'info' | 'warn' | 'error'; text: string }>>;
  errorsBySession: Record<string, string>;
  /** Legacy mirror of `accountQuotaByAdapter['agent-agy']` for backward compat */
  accountQuota: AccountQuotaSnapshot | null;
  accountQuotaByAdapter: Record<string, AccountQuotaSnapshot>;
  loadingQuota: boolean;
  loadingQuotaByAdapter: Record<string, boolean>;
  adapterAvailable: boolean;
  availableAdapters: ClientAgentAdapterDescriptor[];
  /** Legacy mirror of `availableModelsByAdapter['agent-agy']` */
  availableModels: AgentModelOption[];
  availableModelsByAdapter: Record<string, AgentModelOption[]>;
  modelCatalogByAdapter: Record<string, AgentModelCatalog>;
  availableCommands: Array<{ name: string; description: string }>;
  callbacks: ChatRuntimeBridgeCallbacks | null;

  setCallbacks: (cbs: ChatRuntimeBridgeCallbacks | null) => void;
  setAdapterAvailable: (available: boolean) => void;
  setAvailableAdapters: (adapters: ClientAgentAdapterDescriptor[]) => void;
  setAccountQuota: (snap: AccountQuotaSnapshot, adapterId?: string) => void;
  setAvailableModels: (models: AgentModelOption[], adapterId?: string) => void;
  refreshAccountQuota: (force?: boolean, adapterId?: string) => Promise<void>;
  refreshAllAccountQuotas: (force?: boolean) => Promise<void>;
  invalidateAdapterCatalog: (adapterId: string) => void;
  refreshModels: (force?: boolean, adapterId?: string) => Promise<void>;

  hydrateSession: (tabSessionId: string, messages: ChatMessage[], metrics?: SessionMetrics | null) => void;
  claudeCompletionCursor: () => number;
  completedClaudeInventoryTurn: (remoteSid: string, providerTurnId: string | undefined, runId: string | undefined, after: number) => string | undefined;
  bindTurnAlias: (remoteTabSessionId: string, localTabSessionId: string, providerTurnId?: string, completedOnly?: boolean) => void;
  reconcileRemoteSession: (tabSessionId: string, messages: ChatMessage[] | undefined, metrics: SessionMetrics | null | undefined, running: boolean, liveTurn?: { providerTurnId?: string; steps?: ChatStepItem[]; focus?: string }) => void;
  setSessionMetrics: (tabSessionId: string, metrics: SessionMetrics) => void;
  applyLoadedCrewTitle: (tabSessionId: string, adapterId: string, conversationId: string, title: string | null | undefined) => void;
  sendPrompt: (
    groupId: string,
    tabId: string,
    state: ChatTabState,
    prompt: string,
    images?: string[],
    delivery?: 'queue' | 'immediate',
    a2uiOptIn?: boolean
  ) => Promise<void>;
  sendA2uiAction: (origin: A2uiActionOrigin, action: A2uiAction) => Promise<void>;
  removeQueuedPrompt: (tabSessionId: string, queueId: string) => void;
  updateQueuedPrompt: (tabSessionId: string, queueId: string, nextPrompt: string) => void;
  sendQueuedNow: (groupId: string, tabId: string, state: ChatTabState, queueId: string) => Promise<void>;
  clearQueuedPrompts: (tabSessionId: string) => void;
  setPendingContextAdvice: (tabSessionId: string, advice: { text: string; attachments: string[]; delivery?: 'queue' | 'immediate'; fromQueue?: boolean; a2uiEnabled?: boolean; result: ContextEfficiencyResult } | null) => void;
  setSessionAssetTokens: (tabSessionId: string, tokens: number) => void;
  cancelTurn: (tabSessionId: string, adapterIdOverride?: string) => Promise<void>;
  submitAuthCode: (tabSessionId: string, code: string) => Promise<void>;
  startCliLogin: (tabSessionId: string, methodId?: string) => Promise<{ ok: boolean; error?: string }>;
  cancelCliLogin: (tabSessionId: string) => Promise<void>;
  dismissAuthPrompt: (tabSessionId: string) => void;
  respondPermission: (tabSessionId: string, requestId: string, optionId: string | null) => Promise<void>;
  respondQuestion: (
    tabSessionId: string,
    requestId: string,
    answers: Record<string, string | string[]> | null
  ) => Promise<void>;
  dismissNotice: (tabSessionId: string, noticeId: string) => void;
  handleAgyEvent: (ev: AgentEvent) => void;
  handleAgentEvent: (ev: AgentEvent) => void;
  cleanupSession: (tabSessionId: string) => void;
}

function resolveAdapterForSession(
  cbs: ChatRuntimeBridgeCallbacks | null,
  tabSessionId: string,
  override?: string
): string {
  if (override) return override;
  const tab = cbs?.findTabBySessionId(tabSessionId);
  return tab?.state?.adapterId || 'agent-agy';
}

/**
 * Multi-adapter session & streaming store owned by `pane-chat`.
 * Dynamically routes RPCs to `agent-agy`, `agent-claude`, or `agent-codex` via `adapterId`.
 */
const catalogRequests = new Map<string, number>();
const remoteToLocalTurn = new Map<string, string>();
const localToRemoteTurn = new Map<string, string>();
// ponytail: bounded recent Claude completions, not a durable turn ledger.
let claudeCompletionCursor = 0;
const completedClaudeTurns = new Map<string, { sid: string; remoteSid: string; endedAt: number; runId?: string; cursor: number }>();

function upsertSingleStepsBlock(blocks: ChatMessage['blocks'], steps: ChatStepItem[]): ChatBlock[] {
  const filtered: ChatBlock[] = (blocks || []).filter((b) => b.type !== 'steps');
  filtered.push({ id: uid('st'), type: 'steps', items: steps });
  return filtered;
}

export const useChatSessionStore = create<ChatSessionStoreState>((set, get) => ({
  messagesBySession: {},
  sentRequestsBySession: {},
  metricsBySession: {},
  runningSessions: {},
  queuedPromptsBySession: {},
  pendingContextAdviceBySession: {},
  assetTokensBySession: {},
  authPrompts: {},
  permissionPrompts: {},
  questionPrompts: {},
  noticesBySession: {},
  errorsBySession: {},
  accountQuota: null,
  accountQuotaByAdapter: {},
  loadingQuota: false,
  loadingQuotaByAdapter: {},
  adapterAvailable: true,
  availableAdapters: [],
  availableModels: FALLBACK_AGY_MODELS,
  availableModelsByAdapter: { ...DEFAULT_FALLBACK_MODELS_BY_ADAPTER },
  modelCatalogByAdapter: {},
  availableCommands: [],
  callbacks: null,

  setCallbacks: (callbacks) => set({ callbacks }),
  setAdapterAvailable: (adapterAvailable) => set({ adapterAvailable }),

  setAvailableAdapters: (adapters) =>
    set((prev) => {
      const nextModels = { ...prev.availableModelsByAdapter };
      for (const a of adapters) {
        if (!nextModels[a.id] && a.fallbackModels?.length) {
          nextModels[a.id] = [...a.fallbackModels];
        }
      }
      return {
        availableAdapters: adapters,
        adapterAvailable: adapters.length > 0,
        availableModelsByAdapter: nextModels,
      };
    }),

  setAccountQuota: (snap, adapterId) => {
    const id = adapterId || snap?.adapterId || 'agent-agy';
    if (!snap) return;
    set((prev) => {
      const hasBuckets = snap.buckets.length > 0;
      const existing = prev.accountQuotaByAdapter[id];
      if (!hasBuckets && existing && existing.sourceLabel === snap.sourceLabel && existing.buckets.length > 0) {
        // Preserve existing buckets while recording latest error if any
        if (!snap.error) return prev;
        return {
          accountQuotaByAdapter: {
            ...prev.accountQuotaByAdapter,
            [id]: { ...existing, error: snap.error },
          },
        };
      }
      return {
        accountQuotaByAdapter: { ...prev.accountQuotaByAdapter, [id]: { ...snap, adapterId: id } },
        ...(id === 'agent-agy' && hasBuckets ? { accountQuota: snap } : {}),
      };
    });
  },

  refreshAccountQuota: async (force = false, adapterId = 'agent-agy') => {
    const cbs = get().callbacks;
    if (!cbs) return;
    set((prev) => {
      const next = { ...prev.loadingQuotaByAdapter, [adapterId]: true };
      return { loadingQuotaByAdapter: next, loadingQuota: true };
    });
    try {
      const snap = await cbs.invokeRpc<AccountQuotaSnapshot>(agentRpc(adapterId, 'quota.get'), { force });
      if (snap) {
        get().setAccountQuota(snap, adapterId);
      }
    } catch (err) {
      const existing = get().accountQuotaByAdapter[adapterId];
      if (!existing || existing.buckets.length === 0) {
        get().setAccountQuota(
          {
            adapterId,
            buckets: [],
            updatedAt: null,
            error: err instanceof Error ? err.message : String(err),
          },
          adapterId
        );
      }
    } finally {
      set((prev) => {
        const next = { ...prev.loadingQuotaByAdapter, [adapterId]: false };
        return {
          loadingQuotaByAdapter: next,
          loadingQuota: Object.values(next).some(Boolean),
        };
      });
    }
  },

  refreshAllAccountQuotas: async (force = false) => {
    const adapters = get().availableAdapters;
    const ids =
      adapters.length > 0 ? adapters.map((a) => a.id) : ['agent-agy', 'agent-claude', 'agent-codex'];
    await Promise.allSettled(ids.map((id) => get().refreshAccountQuota(force, id)));
  },

  setAvailableModels: (models, adapterId = 'agent-agy') => {
    if (!Array.isArray(models) || models.length === 0) return;
    set((prev) => ({
      availableModelsByAdapter: { ...prev.availableModelsByAdapter, [adapterId]: models },
      ...(adapterId === 'agent-agy' ? { availableModels: models } : {}),
    }));
  },

  invalidateAdapterCatalog: (adapterId) => {
    catalogRequests.set(adapterId, (catalogRequests.get(adapterId) ?? 0) + 1);
    set((prev) => {
      const { [adapterId]: _catalog, ...catalogs } = prev.modelCatalogByAdapter;
      const { [adapterId]: _quota, ...quotas } = prev.accountQuotaByAdapter;
      const models = DEFAULT_FALLBACK_MODELS_BY_ADAPTER[adapterId] ?? [];
      return { modelCatalogByAdapter: catalogs, accountQuotaByAdapter: quotas,
        availableModelsByAdapter: { ...prev.availableModelsByAdapter, [adapterId]: models },
        ...(adapterId === 'agent-agy' ? { availableModels: models, accountQuota: null } : {}) };
    });
  },

  refreshModels: async (force = false, adapterId = 'agent-agy') => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const request = (catalogRequests.get(adapterId) ?? 0) + 1;
    catalogRequests.set(adapterId, request);
    let catalog: AgentModelCatalog;
    try {
      catalog = await cbs.invokeRpc<AgentModelCatalog>(agentRpc(adapterId, 'models.catalog'), { force });
      if (!Array.isArray(catalog?.models) ||
          !['live', 'cache', 'settings', 'fallback', 'failed'].includes(catalog.source)) {
        throw new Error('Invalid model catalog');
      }
    } catch {
      const prior = get().modelCatalogByAdapter[adapterId];
      catalog = { models: prior?.models ?? DEFAULT_FALLBACK_MODELS_BY_ADAPTER[adapterId] ?? [],
        source: 'failed', observedAt: prior?.observedAt ?? null, lookupFailed: true };
    }
    if (get().callbacks !== cbs || catalogRequests.get(adapterId) !== request) return;
    set((prev) => ({
      modelCatalogByAdapter: { ...prev.modelCatalogByAdapter, [adapterId]: catalog },
      availableModelsByAdapter: { ...prev.availableModelsByAdapter, [adapterId]: catalog.models },
      ...(adapterId === 'agent-agy' ? { availableModels: catalog.models } : {}),
    }));
  },

  hydrateSession: (tabSessionId, messages, metrics) => {
    set((prev) => ({
      messagesBySession: prev.messagesBySession[tabSessionId]?.length
        ? prev.messagesBySession
        : { ...prev.messagesBySession, [tabSessionId]: sanitizeChatHistory(messages) },
      metricsBySession: metrics
        ? { ...prev.metricsBySession, [tabSessionId]: metrics }
        : prev.metricsBySession,
    }));
  },

  claudeCompletionCursor: () => claudeCompletionCursor,

  completedClaudeInventoryTurn: (remoteSid, providerTurnId, runId, after) => {
    if (providerTurnId) return completedClaudeTurns.get(providerTurnId)?.remoteSid === remoteSid ? providerTurnId : undefined;
    // Legacy daemons have no run ID. Only consider the first completion
    // observed during this request, not earlier completions for the same SID.
    for (const [id, completion] of completedClaudeTurns) {
      if (completion.remoteSid === remoteSid && (runId ? completion.runId === runId : completion.cursor > after)) return id;
    }
  },

  bindTurnAlias: (remoteTabSessionId, localTabSessionId, providerTurnId, completedOnly) => {
    if (!remoteTabSessionId || !localTabSessionId || remoteTabSessionId === localTabSessionId) return;
    const completion = providerTurnId && completedClaudeTurns.get(providerTurnId);
    if (completion && completion.remoteSid === remoteTabSessionId) {
      if (completion.sid !== remoteTabSessionId) return;
      completion.sid = localTabSessionId;
      // A stale snapshot identifies this turn only, not the remote tab's next turn.
      set((prev) => {
        const remote = prev.messagesBySession[remoteTabSessionId] ?? [];
        const reply = remote.find((m) => m.role === 'assistant' && m.providerTurnId === providerTurnId);
        if (!reply) return prev;
        const local = [...(prev.messagesBySession[localTabSessionId] ?? [])];
        const index = assistantEventIndex(local, providerTurnId);
        if (local[index]) local[index] = mergeClaudeReply(local[index], reply, false);
        else local.splice(completedReplyIndex(local, providerTurnId, completion.endedAt), 0, reply);
        return { messagesBySession: { ...prev.messagesBySession, [localTabSessionId]: local,
          [remoteTabSessionId]: remote.filter((m) => m !== reply) } };
      });
      return;
    }
    if (completedOnly) return;
    const prevLocal = remoteToLocalTurn.get(remoteTabSessionId);
    if (prevLocal && prevLocal !== localTabSessionId) localToRemoteTurn.delete(prevLocal);
    remoteToLocalTurn.set(remoteTabSessionId, localTabSessionId);
    const prevRemote = localToRemoteTurn.get(localTabSessionId);
    if (prevRemote && prevRemote !== remoteTabSessionId) remoteToLocalTurn.delete(prevRemote);
    localToRemoteTurn.set(localTabSessionId, remoteTabSessionId);
    if (!isClaudeTurnId(providerTurnId)) return;
    set((prev) => {
      const remote = prev.messagesBySession[remoteTabSessionId] ?? [];
      const reply = remote.find((m) => m.role === 'assistant' && m.providerTurnId === providerTurnId);
      if (!reply) return prev;
      const local = [...(prev.messagesBySession[localTabSessionId] ?? [])];
      const index = assistantEventIndex(local, providerTurnId);
      local[index] = index < local.length ? mergeClaudeReply(local[index], reply, true) : reply;
      const remaining = remote.filter((m) => m !== reply);
      return {
        messagesBySession: { ...prev.messagesBySession, [localTabSessionId]: local, [remoteTabSessionId]: remaining },
        runningSessions: { ...prev.runningSessions, [remoteTabSessionId]: remaining.some((m) => m.streaming),
          [localTabSessionId]: Boolean(prev.runningSessions[localTabSessionId] || reply.streaming) },
      };
    });
  },

  reconcileRemoteSession: (tabSessionId, messages, metrics, running, liveTurn) => {
    const completed = liveTurn?.providerTurnId && completedClaudeTurns.get(liveTurn.providerTurnId);
    if (running && completed && completed.sid === tabSessionId) return; // stale inventory, newer done already arrived
    if (!running) {
      const remoteId = localToRemoteTurn.get(tabSessionId);
      if (remoteId) { localToRemoteTurn.delete(tabSessionId); remoteToLocalTurn.delete(remoteId); }
    }
    set((prev) => {
      const rawLocal = prev.messagesBySession[tabSessionId] ?? [];
      let local = rawLocal;
      let carriedSteps: ChatStepItem[] | undefined;
      let carriedFocus: string | undefined;
      if (Array.isArray(messages) && running && rawLocal.length > 0) {
        const tail = rawLocal[rawLocal.length - 1];
        const isSyntheticShell = tail.role === 'assistant' && !tail.providerTurnId && tail.streaming && !tail.text && !tail.thinking && !(tail.tools && tail.tools.length > 0);
        if (isSyntheticShell) {
          const stBlock = tail.blocks?.slice().reverse().find((b) => b.type === 'steps' && b.items.length > 0);
          if (stBlock && stBlock.type === 'steps') carriedSteps = stBlock.items;
          if (tail.focus) carriedFocus = tail.focus;
          local = rawLocal.slice(0, -1);
        }
      }
      const merged = Array.isArray(messages) ? mergeRemoteHistory(local, messages, running) : [...local];
      let nextList: ChatMessage[];
      if (running) {
        nextList = [...merged];
        const liveSteps = (liveTurn?.steps && liveTurn.steps.length > 0 ? liveTurn.steps : undefined) ?? carriedSteps;
        const liveFocus = liveTurn?.focus ?? carriedFocus;
        const providerTurnId = liveTurn?.providerTurnId;
        const index = assistantEventIndex(nextList, providerTurnId);
        const last = nextList[index];
        const canResumeAssistant = last?.role === 'assistant' && (providerTurnId || last.streaming || last.endedAt == null);
        if (last && canResumeAssistant) {
          const blocks = liveSteps ? upsertSingleStepsBlock(last.blocks, liveSteps) : last.blocks;
          nextList[index] = {
            ...last,
            streaming: true,
            endedAt: undefined,
            ...(blocks ? { blocks } : {}),
            ...(liveFocus ? { focus: liveFocus } : {}),
          };
        } else if (liveSteps || liveFocus || isClaudeTurnId(providerTurnId)) {
          nextList.push({
            id: uid('a'),
            role: 'assistant',
            text: '',
            tools: [],
            providerTurnId,
            blocks: liveSteps ? [{ id: uid('st'), type: 'steps', items: liveSteps }] : [],
            ...(liveFocus ? { focus: liveFocus } : {}),
            createdAt: Date.now(),
            streaming: true,
          });
        }
      } else {
        nextList = merged.map((message) =>
          message.streaming ? { ...message, streaming: false, endedAt: message.endedAt ?? Date.now() } : message);
      }
      const authPrompts = { ...prev.authPrompts };
      const permissionPrompts = { ...prev.permissionPrompts };
      const questionPrompts = { ...prev.questionPrompts };
      if (!running && prev.runningSessions[tabSessionId]) {
        delete authPrompts[tabSessionId];
        delete permissionPrompts[tabSessionId];
        delete questionPrompts[tabSessionId];
      }
      return {
        messagesBySession: { ...prev.messagesBySession, [tabSessionId]: nextList },
        runningSessions: { ...prev.runningSessions, [tabSessionId]: running },
        metricsBySession: metrics ? { ...prev.metricsBySession, [tabSessionId]: metrics } : prev.metricsBySession,
        authPrompts, permissionPrompts, questionPrompts,
      };
    });
  },

  setSessionMetrics: (tabSessionId, metrics) => {
    set((prev) => ({
      metricsBySession: { ...prev.metricsBySession, [tabSessionId]: metrics },
    }));
  },

  applyLoadedCrewTitle: (sid, adapterId, conversationId, title) => {
    if (title === undefined) return;
    const cbs = get().callbacks;
    const state = cbs?.findTabBySessionId(sid)?.state;
    if (!cbs || !state || state.adapterId !== adapterId ||
        (state.externalSessionId ?? state.agyConversationId) !== conversationId) return;
    cbs.updateTabStateBySession(sid, { crewTitleManaged: true });
    cbs.updateTabTitleBySession(sid, title ?? CREW_NEUTRAL_TITLE);
  },

  sendA2uiAction: async (origin, action) => {
    const current = get();
    const sid = origin.sessionId;
    if (current.runningSessions[sid] || current.authPrompts[sid] ||
        current.permissionPrompts[sid] || current.questionPrompts[sid] ||
        window.deskKernel?.env.workspaceHostId !== origin.hostId) return;
    const tab = current.callbacks?.findTabBySessionId(sid);
    const active = findActiveA2uiMessage(current.messagesBySession[sid] ?? []);
    if (!tab || tab.state.adapterId !== origin.adapterId ||
        (tab.state.externalSessionId ?? tab.state.agyConversationId) !== origin.externalSessionId ||
        !active || active.message.id !== origin.messageId) return;
    // Use the normal prompt path and permissions, never a model-specified destination or RPC.
    const prompt = formatA2uiActionPrompt(action);
    await current.sendPrompt(tab.groupId, tab.tabId, tab.state, prompt);
  },

  sendPrompt: async (groupId, tabId, state, prompt, images, delivery, a2uiOptIn) => {
    const trimmed = prompt.trim();
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!trimmed && !hasImages) return;
    const cbs = get().callbacks;
    if (!cbs) return;

    const sid = state.sessionId;
    const adapterId = state.adapterId || 'agent-agy';
    // Queue/retry keeps the original admission decision and still honors a later opt-out.
    const allowedA2ui = cbs.getA2uiEnabled() === true && a2uiOptIn !== false;

    if (get().runningSessions[sid]) {
      const mode = delivery || cbs.getPendingMessageMode();
      if (mode === 'queue') {
        set((prev) => ({
          queuedPromptsBySession: {
            ...prev.queuedPromptsBySession,
            [sid]: [...(prev.queuedPromptsBySession[sid] || []), { id: uid('q'), prompt: trimmed, images, a2uiEnabled: allowedA2ui }],
          },
        }));
        return;
      }
      await get().cancelTurn(sid, adapterId);
    }

    const isFirst = (get().messagesBySession[sid]?.length || 0) === 0;
    const requestCrewTitle = isFirst && state.source === 'new' && !state.externalSessionId &&
      !state.agyConversationId && Boolean(trimmed) && !trimmed.startsWith('/');
    const modelPrompt = requestCrewTitle ? prependCrewTitleDirective(trimmed) : trimmed;
    const outbound = prepareA2uiPrompt(modelPrompt, allowedA2ui && cbs.getA2uiEnabled() === true);
    const now = Date.now();
    const userMsg: ChatMessage = {
      id: uid('u'),
      role: 'user',
      text: trimmed,
      images: images && images.length > 0 ? images : undefined,
      createdAt: now,
      taskNotification: false,
    };
    const assistantMsg: ChatMessage = {
      id: uid('a'),
      role: 'assistant',
      text: '',
      tools: [],
      blocks: [],
      createdAt: now,
      streaming: true,
    };

    const workspaceHostId = window.deskKernel?.env.workspaceHostId;
    const sentRequest: SentChatRequest = {
      hostId: workspaceHostId ?? 'local', adapterId, cwd: state.cwd,
      projectOwnerKey: state.projectOwnerKey, at: now,
    };
    const previousSentRequest = get().sentRequestsBySession[sid];
    const restoreSentRequest = (requests: Record<string, SentChatRequest>) => {
      if (requests[sid] !== sentRequest) return requests;
      const next = { ...requests };
      if (previousSentRequest) next[sid] = previousSentRequest;
      else delete next[sid];
      return next;
    };

    if (requestCrewTitle) cbs.updateTabStateBySession(sid, { crewTitleManaged: true });

    set((prev) => ({
      messagesBySession: {
        ...prev.messagesBySession,
        [sid]: [...(prev.messagesBySession[sid] || []), userMsg, assistantMsg],
      },
      sentRequestsBySession: { ...prev.sentRequestsBySession, [sid]: sentRequest },
      runningSessions: { ...prev.runningSessions, [sid]: true },
      errorsBySession: { ...prev.errorsBySession, [sid]: '' },
    }));

    try {
      const convId = state.externalSessionId ?? state.agyConversationId ?? null;
      const projectId = state.projectOwnerKey
        ? serverProjectIdForHost(state.projectOwnerKey, workspaceHostId)
        : undefined;
      const res = await cbs.invokeRpc<{ ok: boolean; error?: string; authRequired?: boolean }>(
        agentRpc(adapterId, 'prompt.send'),
        {
          tabSessionId: sid,
          agyConversationId: convId,
          externalSessionId: convId,
          prompt: outbound.prompt,
          ...(requestCrewTitle ? { requestCrewTitle: true } : {}),
          cwd: state.cwd,
          ...(projectId ? { projectId } : {}),
          addDirs: state.addDirs,
          model: state.model,
          effort: state.effort,
          mode: state.mode,
          images,
          ...(() => {
            const pref = useWorkflowStore.getState().getProjectPref(state.projectOwnerKey || state.cwd || 'default');
            return { workflowId: pref.workflowId, orchestrationMode: pref.orchestrationMode };
          })(),
        }
      );

      if (res && !res.ok) {
        set((prev) => {
          const existingAuth = prev.authPrompts[sid];
          const isAuthFlow = Boolean(res.authRequired || existingAuth);
          const list = isAuthFlow
            ? (prev.messagesBySession[sid] || []).filter((m) => m.id !== assistantMsg.id)
            : (prev.messagesBySession[sid] || []).map((m) =>
                m.streaming ? { ...m, streaming: false, endedAt: Date.now() } : m
              );
          const nextAuthPrompts = isAuthFlow
            ? {
                ...prev.authPrompts,
                [sid]: {
                  ...existingAuth,
                  mode: existingAuth?.mode || ('acp' as const),
                  message:
                    existingAuth?.message ||
                    '로컬 agy CLI 로그인이 풀렸습니다. 아래 버튼으로 바로 다시 로그인할 수 있습니다.',
                  pendingRetry: {
                    groupId,
                    tabId,
                    prompt: trimmed,
                    images,
                    userMessageId: userMsg.id,
                    a2uiEnabled: outbound.a2uiEnabled,
                  },
                },
              }
            : prev.authPrompts;
          return {
            messagesBySession: { ...prev.messagesBySession, [sid]: list },
            sentRequestsBySession: restoreSentRequest(prev.sentRequestsBySession),
            runningSessions: { ...prev.runningSessions, [sid]: false },
            authPrompts: nextAuthPrompts,
            errorsBySession: isAuthFlow
              ? { ...prev.errorsBySession, [sid]: '' }
              : { ...prev.errorsBySession, [sid]: res.error || '실행 실패' },
          };
        });
      }
    } catch (err) {
      set((prev) => {
        const list = (prev.messagesBySession[sid] || []).map((m) =>
          m.streaming ? { ...m, streaming: false, endedAt: Date.now() } : m
        );
        return {
          messagesBySession: { ...prev.messagesBySession, [sid]: list },
          sentRequestsBySession: restoreSentRequest(prev.sentRequestsBySession),
          runningSessions: { ...prev.runningSessions, [sid]: false },
          errorsBySession: {
            ...prev.errorsBySession,
            [sid]: err instanceof Error ? err.message : `에이전트 어댑터(${adapterId})가 비활성화되어 있습니다.`,
          },
        };
      });
    }
  },

  removeQueuedPrompt: (tabSessionId, queueId) => {
    set((prev) => {
      const cur = prev.queuedPromptsBySession[tabSessionId] || [];
      const next = cur.filter((q) => q.id !== queueId);
      return {
        queuedPromptsBySession: {
          ...prev.queuedPromptsBySession,
          [tabSessionId]: next,
        },
      };
    });
  },

  updateQueuedPrompt: (tabSessionId, queueId, nextPrompt) => {
    const trimmed = nextPrompt.trim();
    if (!trimmed) {
      get().removeQueuedPrompt(tabSessionId, queueId);
      return;
    }
    set((prev) => {
      const cur = prev.queuedPromptsBySession[tabSessionId] || [];
      return {
        queuedPromptsBySession: {
          ...prev.queuedPromptsBySession,
          [tabSessionId]: cur.map((q) => (q.id === queueId ? { ...q, prompt: trimmed } : q)),
        },
      };
    });
  },

  sendQueuedNow: async (groupId, tabId, state, queueId) => {
    const sid = state.sessionId;
    const item = (get().queuedPromptsBySession[sid] || []).find((q) => q.id === queueId);
    if (!item) return;
    get().removeQueuedPrompt(sid, queueId);
    await get().sendPrompt(groupId, tabId, state, item.prompt, item.images, 'immediate', item.a2uiEnabled === true);
  },

  setSessionAssetTokens: (tabSessionId, tokens) => {
    set((prev) => prev.assetTokensBySession[tabSessionId] === tokens ? prev : { assetTokensBySession: { ...prev.assetTokensBySession, [tabSessionId]: tokens } });
  },

  setPendingContextAdvice: (tabSessionId, advice) => {
    set((prev) => {
      const next = { ...prev.pendingContextAdviceBySession };
      if (advice) next[tabSessionId] = advice;
      else delete next[tabSessionId];
      return { pendingContextAdviceBySession: next };
    });
  },

  clearQueuedPrompts: (tabSessionId) => {
    set((prev) => {
      const next = { ...prev.queuedPromptsBySession };
      delete next[tabSessionId];
      return { queuedPromptsBySession: next };
    });
  },

  cancelTurn: async (tabSessionId, adapterIdOverride) => {
    const cbs = get().callbacks;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId, adapterIdOverride);
    if (cbs) {
      try {
        const targetId = localToRemoteTurn.get(tabSessionId) || tabSessionId;
        await cbs.invokeRpc(agentRpc(adapterId, 'prompt.cancel'), { tabSessionId: targetId });
      } catch {
        // ignore if adapter disabled
      }
    }
    const now = Date.now();
    set((prev) => {
      const msgs = (prev.messagesBySession[tabSessionId] || []).map((m) =>
        m.streaming
          ? {
              ...m,
              streaming: false,
              focus: undefined,
              endedAt: now,
              blocks: m.blocks ? closeOpenThinkingBlocks(m.blocks, now) : m.blocks,
            }
          : m
      );
      const nextPerms = { ...prev.permissionPrompts };
      delete nextPerms[tabSessionId];
      const nextQs = { ...prev.questionPrompts };
      delete nextQs[tabSessionId];
      return {
        messagesBySession: { ...prev.messagesBySession, [tabSessionId]: msgs },
        runningSessions: { ...prev.runningSessions, [tabSessionId]: false },
        permissionPrompts: nextPerms,
        questionPrompts: nextQs,
      };
    });
  },

  submitAuthCode: async (tabSessionId, code) => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);
    try {
      const ok = await cbs.invokeRpc<boolean>(agentRpc(adapterId, 'auth.submitCode'), { tabSessionId, code });
      if (ok) {
        set((prev) => {
          const next = { ...prev.authPrompts };
          delete next[tabSessionId];
          return { authPrompts: next };
        });
      }
    } catch {
      // ignore
    }
  },

  startCliLogin: async (tabSessionId, methodId = 'oauth-personal') => {
    const cbs = get().callbacks;
    if (!cbs) return { ok: false, error: '초기화되지 않았습니다.' };
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);

    set((prev) => {
      const cur = prev.authPrompts[tabSessionId];
      if (!cur) return prev;
      return {
        authPrompts: {
          ...prev.authPrompts,
          [tabSessionId]: { ...cur, loggingIn: true, error: undefined },
        },
        errorsBySession: { ...prev.errorsBySession, [tabSessionId]: '' },
      };
    });

    try {
      const res = await cbs.invokeRpc<{ ok: boolean; error?: string }>(
        agentRpc(adapterId, 'auth.login'),
        { tabSessionId, methodId }
      );
      if (res?.ok) {
        const retry = get().authPrompts[tabSessionId]?.pendingRetry;
        set((prev) => {
          const nextAuth = { ...prev.authPrompts };
          for (const sid of Object.keys(nextAuth)) {
            if (resolveAdapterForSession(cbs, sid) === adapterId) {
              delete nextAuth[sid];
            }
          }
          const nextErrors = { ...prev.errorsBySession };
          nextErrors[tabSessionId] = '';
          const nextMsgs = { ...prev.messagesBySession };
          if (retry?.userMessageId && nextMsgs[tabSessionId]) {
            nextMsgs[tabSessionId] = nextMsgs[tabSessionId].filter((m) => m.id !== retry.userMessageId);
          }
          return {
            authPrompts: nextAuth,
            errorsBySession: nextErrors,
            messagesBySession: nextMsgs,
          };
        });

        void get().refreshModels(true, adapterId);
        void get().refreshAccountQuota(true, adapterId);

        if (retry) {
          const target = cbs.findTabBySessionId(tabSessionId);
          if (target) {
            void get().sendPrompt(
              target.groupId,
              target.tabId,
              target.state,
              retry.prompt,
              retry.images,
              undefined,
              retry.a2uiEnabled === true
            );
          }
        } else {
          set((prev) => ({
            noticesBySession: {
              ...prev.noticesBySession,
              [tabSessionId]: [
                ...(prev.noticesBySession[tabSessionId] || []).slice(-3),
                { id: uid('n'), level: 'info', text: 'agy CLI 로그인이 완료되었습니다.' },
              ],
            },
          }));
        }
        return { ok: true };
      }

      const errMsg = res?.error || 'agy CLI 로그인에 실패했습니다.';
      set((prev) => {
        const cur = prev.authPrompts[tabSessionId];
        if (!cur) return prev;
        return {
          authPrompts: {
            ...prev.authPrompts,
            [tabSessionId]: { ...cur, loggingIn: false, error: errMsg },
          },
        };
      });
      return { ok: false, error: errMsg };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'agy CLI 로그인 요청에 실패했습니다.';
      set((prev) => {
        const cur = prev.authPrompts[tabSessionId];
        if (!cur) return prev;
        return {
          authPrompts: {
            ...prev.authPrompts,
            [tabSessionId]: { ...cur, loggingIn: false, error: errMsg },
          },
        };
      });
      return { ok: false, error: errMsg };
    }
  },

  cancelCliLogin: async (tabSessionId) => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);
    try {
      await cbs.invokeRpc(agentRpc(adapterId, 'auth.cancel'), { tabSessionId });
    } catch {
      // ignore
    }
    set((prev) => {
      const cur = prev.authPrompts[tabSessionId];
      if (!cur) return prev;
      return {
        authPrompts: {
          ...prev.authPrompts,
          [tabSessionId]: { ...cur, loggingIn: false },
        },
      };
    });
  },

  dismissAuthPrompt: (tabSessionId) => {
    set((prev) => {
      if (!prev.authPrompts[tabSessionId]) return prev;
      const next = { ...prev.authPrompts };
      delete next[tabSessionId];
      return { authPrompts: next };
    });
  },

  respondPermission: async (tabSessionId, requestId, optionId) => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);
    set((prev) => {
      const next = { ...prev.permissionPrompts };
      if (next[tabSessionId]?.requestId === requestId) {
        delete next[tabSessionId];
      }
      return { permissionPrompts: next };
    });
    try {
      await cbs.invokeRpc<boolean>(agentRpc(adapterId, 'permission.respond'), {
        tabSessionId: localToRemoteTurn.get(tabSessionId) || tabSessionId,
        requestId,
        optionId,
      });
    } catch {
      // ignore
    }
  },

  respondQuestion: async (tabSessionId, requestId, answers) => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);
    set((prev) => {
      const next = { ...prev.questionPrompts };
      if (next[tabSessionId]?.requestId === requestId) {
        delete next[tabSessionId];
      }
      return { questionPrompts: next };
    });
    try {
      await cbs.invokeRpc<boolean>(agentRpc(adapterId, 'question.respond'), {
        tabSessionId: localToRemoteTurn.get(tabSessionId) || tabSessionId,
        requestId,
        answers,
      });
    } catch {
      // ignore
    }
  },

  dismissNotice: (tabSessionId, noticeId) => {
    set((prev) => ({
      noticesBySession: {
        ...prev.noticesBySession,
        [tabSessionId]: (prev.noticesBySession[tabSessionId] || []).filter((n) => n.id !== noticeId),
      },
    }));
  },

  handleAgyEvent: (ev) => get().handleAgentEvent(ev),

  handleAgentEvent: (ev) => {
    if (ev.type === 'commands_update') {
      if (ev.commands.length > 0) {
        set({ availableCommands: ev.commands });
      }
      return;
    }

    const cbs = get().callbacks;

    if (ev.type === 'auth_cleared') {
      const targetSid = ev.tabSessionId;
      set((prev) => {
        if (targetSid) {
          if (!prev.authPrompts[targetSid]) return prev;
          const next = { ...prev.authPrompts };
          delete next[targetSid];
          return { authPrompts: next };
        }
        const evAdapter = ev.adapterId;
        if (!evAdapter) return { authPrompts: {} };
        const next = { ...prev.authPrompts };
        for (const k of Object.keys(next)) {
          if (resolveAdapterForSession(cbs, k) === evAdapter) {
            delete next[k];
          }
        }
        return { authPrompts: next };
      });
      return;
    }

    const turnId = 'providerTurnId' in ev ? ev.providerTurnId : undefined;
    const completion = turnId ? completedClaudeTurns.get(turnId) : undefined;
    const completedTurn = completion && (completion.sid === ev.tabSessionId || completion.remoteSid === ev.tabSessionId)
      ? completion : undefined;
    const sid = completedTurn?.sid ?? remoteToLocalTurn.get(ev.tabSessionId) ?? ev.tabSessionId;
    if (completedTurn && (ev.type === 'focus_update' || ev.type === 'steps_update')) return;

    if (ev.type === 'task_notification') {
      set((prev) => {
        const messages = prev.messagesBySession[sid] ?? [];
        if (messages.some((message) => message.id === ev.id)) return prev;
        const incoming = sanitizeChatHistory([{ id: ev.id, role: 'user', text: ev.text, createdAt: ev.createdAt, taskNotification: true }]);
        if (!incoming.length) return prev;
        return { messagesBySession: { ...prev.messagesBySession, [sid]: [...messages, ...incoming] } };
      });
      return;
    }

    if (ev.type === 'turn_start') {
      if (completedTurn) return;
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] ?? [])];
        const tail = list.at(-1);
        if (isClaudeTurnId(ev.providerTurnId) && list.some((m) => m.providerTurnId === ev.providerTurnId)) return prev;
        if (tail?.role === 'assistant' && tail.streaming && !tail.providerTurnId) {
          list[list.length - 1] = { ...tail, providerTurnId: ev.providerTurnId };
        }
        const userIndex = tail?.role === 'user' ? list.length - 1 : list.length - 2;
        if (list[userIndex]?.role === 'user' && (tail?.role === 'user' || (tail?.streaming && !tail.providerTurnId)) && !list[userIndex].providerTurnId) {
          list[userIndex] = { ...list[userIndex], providerTurnId: ev.providerTurnId };
        }
        if (assistantEventIndex(list, ev.providerTurnId) === list.length) {
          list.push({ id: uid('a'), role: 'assistant', text: '', providerTurnId: ev.providerTurnId, createdAt: Date.now(), streaming: true });
        }
        return {
          messagesBySession: { ...prev.messagesBySession, [sid]: list },
          runningSessions: { ...prev.runningSessions, [sid]: true },
        };
      });
      return;
    }

    if (ev.type === 'subagent_update') {
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        let index = -1;
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].subagents?.some((a) => a.id === ev.agent.id)) { index = i; break; }
        }
        if (index < 0 && ev.providerTurnId) index = list.findIndex((m) => m.role === 'assistant' && m.providerTurnId === ev.providerTurnId);
        if (index < 0 && !ev.providerTurnId && list.at(-1)?.role === 'assistant') index = list.length - 1;
        if (index < 0) {
          list.push({ id: uid('a'), role: 'assistant', text: '', providerTurnId: ev.providerTurnId, streaming: ev.providerTurnId ? true : undefined, createdAt: ev.agent.updatedAt });
          index = list.length - 1;
        }
        const message = list[index];
        const agents = [...(message.subagents || [])];
        const found = agents.findIndex((a) => a.id === ev.agent.id);
        if (found >= 0) {
          if (agents[found].updatedAt > ev.agent.updatedAt) return prev;
          agents[found] = { ...agents[found], ...ev.agent };
        } else agents.push(ev.agent);
        list[index] = { ...message, subagents: agents.slice(-100) };
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'session_init') {
      cbs?.updateTabStateBySession(sid, {
        ...(ev.adapterId ? { adapterId: ev.adapterId } : {}),
        externalSessionId: ev.agyConversationId,
        agyConversationId: ev.agyConversationId,
        ...(ev.model ? { model: ev.model } : {}),
        source: 'cli',
      });
      return;
    }

    if (ev.type === 'session_title') {
      const state = cbs?.findTabBySessionId(sid)?.state;
      if (!state || (ev.adapterId && state.adapterId !== ev.adapterId)) return;
      if (ev.crewGenerated || !state.crewTitleManaged) cbs?.updateTabTitleBySession(sid, ev.title);
      return;
    }

    if (ev.type === 'auth_required') {
      set((prev) => ({
        authPrompts: {
          ...prev.authPrompts,
          [sid]: {
            ...prev.authPrompts[sid],
            title: ev.title,
            url: ev.url,
            message: ev.message,
            mode: ev.mode || (ev.url ? 'code' : 'acp'),
            methods: ev.methods,
            loggingIn: false,
            error: undefined,
          },
        },
      }));
      return;
    }

    if (ev.type === 'permission_request') {
      set((prev) => ({
        permissionPrompts: {
          ...prev.permissionPrompts,
          [sid]: ev.request,
        },
      }));
      return;
    }

    if (ev.type === 'permission_cleared') {
      set((prev) => {
        if (!prev.permissionPrompts[sid]) return prev;
        if (ev.requestId && prev.permissionPrompts[sid].requestId !== ev.requestId) return prev;
        const next = { ...prev.permissionPrompts };
        delete next[sid];
        return { permissionPrompts: next };
      });
      return;
    }

    if (ev.type === 'question_request') {
      set((prev) => ({
        questionPrompts: {
          ...prev.questionPrompts,
          [sid]: ev.request,
        },
      }));
      return;
    }

    if (ev.type === 'question_cleared') {
      set((prev) => {
        if (!prev.questionPrompts[sid]) return prev;
        if (ev.requestId && prev.questionPrompts[sid].requestId !== ev.requestId) return prev;
        const next = { ...prev.questionPrompts };
        delete next[sid];
        return { questionPrompts: next };
      });
      return;
    }

    if (ev.type === 'notice') {
      set((prev) => ({
        noticesBySession: {
          ...prev.noticesBySession,
          [sid]: [...(prev.noticesBySession[sid] || []).slice(-3), { id: uid('nt'), level: ev.level, text: ev.text }],
        },
      }));
      return;
    }

    if (ev.type === 'metrics') {
      set((prev) => ({
        metricsBySession: { ...prev.metricsBySession, [sid]: ev.metrics },
      }));
      return;
    }

    if (ev.type === 'usage_delta') {
      set((prev) => {
        const cur = prev.metricsBySession[sid];
        const win = ev.size > 0 ? ev.size : cur?.contextWindow || 200_000;
        const usedPct = win > 0 ? Number(((ev.used / win) * 100).toFixed(1)) : 0;
        if (!cur) {
          return {
            metricsBySession: {
              ...prev.metricsBySession,
              [sid]: {
                conversationId: sid,
                model: '',
                invocations: 1,
                currentContext: ev.used,
                contextWindow: win,
                usedPct,
                lastCacheRead: 0,
                lastInputTokens: ev.used,
                lastCacheHitPct: 0,
                lastCallAt: Date.now(),
                lastTurnTokens: ev.used,
                lastTurnCalls: 1,
                lastTurnOutput: 0,
                tokPerSec: null,
                sessionCumulative: ev.used,
                overallCacheHitPct: 0,
                toolDeltas: [],
                recentTurns: [],
                quotaBuckets: [],
                quotaUpdatedAt: null,
              },
            },
          };
        }
        return {
          metricsBySession: {
            ...prev.metricsBySession,
            [sid]: { ...cur, currentContext: ev.used, contextWindow: win, usedPct },
          },
        };
      });
      return;
    }

    if (ev.type === 'focus_update') {
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const index = assistantEventIndex(list, ev.providerTurnId);
        let last = list[index];
        if (!last || last.role !== 'assistant') {
          last = {
            id: uid('a'),
            role: 'assistant',
            providerTurnId: ev.providerTurnId,
            text: '',
            tools: [],
            blocks: [],
            focus: ev.focus,
            createdAt: Date.now(),
            streaming: true,
          };
          list[ev.providerTurnId ? index : list.length] = last;
        } else {
          list[index] = { ...last, focus: ev.focus, streaming: true, ...(ev.providerTurnId ? { endedAt: undefined } : {}) };
        }
        return {
          messagesBySession: { ...prev.messagesBySession, [sid]: list },
          runningSessions: prev.runningSessions[sid] ? prev.runningSessions : { ...prev.runningSessions, [sid]: true },
        };
      });
      return;
    }

    if (ev.type === 'steps_update') {
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const index = assistantEventIndex(list, ev.providerTurnId);
        let last = list[index];
        if (!last || last.role !== 'assistant') {
          last = {
            id: uid('a'),
            role: 'assistant',
            providerTurnId: ev.providerTurnId,
            text: '',
            tools: [],
            blocks: [{ id: uid('st'), type: 'steps', items: ev.steps }],
            createdAt: Date.now(),
            streaming: true,
          };
          list[ev.providerTurnId ? index : list.length] = last;
        } else {
          const blocks = upsertSingleStepsBlock(last.blocks, ev.steps);
          list[index] = { ...last, blocks, streaming: true, ...(ev.providerTurnId ? { endedAt: undefined } : {}) };
        }
        return {
          messagesBySession: { ...prev.messagesBySession, [sid]: list },
          runningSessions: prev.runningSessions[sid] ? prev.runningSessions : { ...prev.runningSessions, [sid]: true },
        };
      });
      return;
    }

    if (ev.type === 'plan_proposed') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        let last = list[list.length - 1];
        if (!last || last.role !== 'assistant') {
          last = {
            id: uid('a'),
            role: 'assistant',
            text: '',
            tools: [],
            blocks: [{ id: uid('pl'), type: 'plan', text: ev.plan }],
            createdAt: now,
            streaming: true,
          };
          list.push(last);
        } else {
          const blocks = closeOpenThinkingBlocks([...(last.blocks || [])], now);
          blocks.push({ id: uid('pl'), type: 'plan', text: ev.plan });
          list[list.length - 1] = { ...last, blocks };
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if ((ev.type === 'text_delta' || ev.type === 'thinking_delta') && isClaudeTurnId(ev.providerTurnId) &&
        ((ev.blockId && ev.endOffset !== undefined) || completedTurn)) {
      const kind = ev.type === 'text_delta' ? 'text' : 'thinking';
      const blockId = ev.blockId ?? 'claude-result:' + kind;
      const endOffset = ev.endOffset ?? ev.delta.length;
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] ?? [])];
        const index = assistantEventIndex(list, ev.providerTurnId);
        const existing = list[index];
        const message = existing ?? { id: uid('a'), role: 'assistant' as const, text: '',
          createdAt: completedTurn?.endedAt ?? now, providerTurnId: ev.providerTurnId };
        let blocks = [...(message.blocks ?? [])];
        const blockIndex = blocks.findIndex((b) => b.id === blockId);
        const block = blocks[blockIndex];
        if (block && block.type !== kind) return prev;
        const start = endOffset - ev.delta.length;
        if (!Number.isSafeInteger(endOffset) || start < 0) return prev;
        const prior = claudeBlockRanges(block);
        const ranges = addClaudeRange(prior, { start, text: ev.delta });
        if (ranges === prior) return prev;
        const endedAt = completedTurn?.endedAt ?? (!message.streaming ? message.endedAt : undefined);
        if (kind === 'text' && endOffset > (block?.sourceEndOffset ?? 0)) blocks = closeOpenThinkingBlocks(blocks, now);
        const value = { id: blockId, ...claudeRangeFields(ranges) };
        const next: ChatBlock = kind === 'text' ? { ...value, type: 'text' } :
          { ...value, type: 'thinking', startedAt: block?.type === 'thinking' ? block.startedAt : message.createdAt,
            endedAt: (block?.type === 'thinking' ? block.endedAt : undefined) ?? endedAt ?? (blocks.some((b) => b.type === 'text') ? now : undefined) };
        if (blockIndex === -1) {
          // Replay can deliver a later block first. Order siblings by native index.
          const key = claudeBlockKey(blockId);
          const later = key && blocks.findIndex((b) => {
            const peer = claudeBlockKey(b.id);
            return peer && peer[1] === key[1] && peer[2] > key[2];
          });
          blocks.splice(later !== undefined && later >= 0 ? later : blocks.length, 0, next);
        } else blocks[blockIndex] = next;
        const updated = { ...message, blocks, streaming: endedAt === undefined, endedAt,
          text: blocks.flatMap((b) => b.type === 'text' ? [b.text] : []).join('\n\n'),
          thinking: blocks.flatMap((b) => b.type === 'thinking' ? [b.text] : []).join('') || undefined };
        if (!existing && completedTurn) {
          list.splice(completedReplyIndex(list, ev.providerTurnId, completedTurn.endedAt), 0, updated);
        } else list[index] = updated;
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list },
          runningSessions: endedAt !== undefined ? prev.runningSessions : { ...prev.runningSessions, [sid]: true } };
      });
      return;
    }

    if (ev.type === 'thinking_delta') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const index = assistantEventIndex(list, ev.providerTurnId);
        let last = list[index];
        if (!last || last.role !== 'assistant' || (!ev.providerTurnId && !last.streaming && last.endedAt != null)) {
          last = {
            id: uid('a'),
            role: 'assistant',
            providerTurnId: ev.providerTurnId,
            text: '',
            thinking: ev.delta,
            tools: [],
            blocks: [{ id: uid('th'), type: 'thinking', text: ev.delta, startedAt: now }],
            createdAt: now,
            streaming: true,
          };
          list[ev.providerTurnId ? index : list.length] = last;
        } else {
          const blocks = [...(last.blocks || [])];
          const tail = blocks[blocks.length - 1];
          if (tail && tail.type === 'thinking' && !tail.endedAt) {
            blocks[blocks.length - 1] = { ...tail, text: tail.text + ev.delta };
          } else {
            blocks.push({ id: uid('th'), type: 'thinking', text: ev.delta, startedAt: now });
          }
          list[index] = {
            ...last,
            thinking: (last.thinking || '') + ev.delta,
            blocks,
            streaming: true,
            ...(ev.providerTurnId ? { endedAt: undefined } : {}),
          };
        }
        return {
          messagesBySession: { ...prev.messagesBySession, [sid]: list },
          runningSessions: prev.runningSessions[sid] ? prev.runningSessions : { ...prev.runningSessions, [sid]: true },
        };
      });
      return;
    }

    if (ev.type === 'text_delta') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const index = assistantEventIndex(list, ev.providerTurnId);
        let last = list[index];
        if (!last || last.role !== 'assistant' || (!ev.providerTurnId && !last.streaming && last.endedAt != null)) {
          last = {
            id: uid('a'),
            role: 'assistant',
            providerTurnId: ev.providerTurnId,
            text: ev.delta,
            tools: [],
            blocks: [{ id: uid('tx'), type: 'text', text: ev.delta }],
            createdAt: now,
            streaming: true,
          };
          list[ev.providerTurnId ? index : list.length] = last;
        } else {
          const blocks = closeOpenThinkingBlocks([...(last.blocks || [])], now);
          const tail = blocks[blocks.length - 1];
          let nextFullText = last.text;
          if (tail && tail.type === 'text') {
            blocks[blocks.length - 1] = { ...tail, text: tail.text + ev.delta };
            nextFullText = last.text + ev.delta;
          } else {
            blocks.push({ id: uid('tx'), type: 'text', text: ev.delta });
            nextFullText = last.text ? `${last.text}\n\n${ev.delta}` : ev.delta;
          }
          list[index] = {
            ...last,
            text: nextFullText,
            blocks,
            streaming: true,
            ...(ev.providerTurnId ? { endedAt: undefined } : {}),
          };
        }
        // Defensive client-side strip for first turn if a <title>...</title> tag still slipped through
        const tabState = cbs?.findTabBySessionId(sid)?.state;
        if (tabState?.crewTitleManaged && list.length <= 2) {
          const cur = list[index];
          if (cur && cur.role === 'assistant' && cur.text.includes('</title>')) {
            const lead = readLeadingCrewTitle(cur.text, true);
            const hit = lead.kind === 'title' ? lead : extractStandaloneCrewTitle(cur.text);
            if (hit) {
              cbs?.updateTabTitleBySession(sid, hit.title);
              const cleanedText = cur.text.slice(0, hit.start) + cur.text.slice(hit.end);
              const cleanedBlocks = (cur.blocks || []).flatMap((b) => {
                if (b.type !== 'text' || !b.text.includes('</title>')) return [b];
                const bl = readLeadingCrewTitle(b.text, true);
                const bh = bl.kind === 'title' ? bl : extractStandaloneCrewTitle(b.text);
                if (!bh) return [b];
                const nextB = b.text.slice(0, bh.start) + b.text.slice(bh.end);
                return nextB ? [{ ...b, text: nextB }] : [];
              });
              list[index] = { ...cur, text: cleanedText, blocks: cleanedBlocks };
            }
          }
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'tool_use') {
      const now = Date.now();
      const tool = completedTurn && ev.tool.status === 'running'
        ? { ...ev.tool, status: 'done' as const, endedAt: completedTurn.endedAt } : ev.tool;
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const index = assistantEventIndex(list, ev.providerTurnId);
        let last = list[index];
        if (!last || last.role !== 'assistant' || (!ev.providerTurnId && !last.streaming && last.endedAt != null)) {
          last = {
            id: uid('a'),
            role: 'assistant',
            providerTurnId: ev.providerTurnId,
            text: '',
            tools: [tool],
            blocks: [{ id: `tb-${ev.tool.id}`, type: 'tool', tool }],
            createdAt: now,
            streaming: !completedTurn,
            endedAt: completedTurn?.endedAt,
          };
          if (completedTurn) list.splice(completedReplyIndex(list, ev.providerTurnId, completedTurn.endedAt), 0, last);
          else list[ev.providerTurnId ? index : list.length] = last;
        } else {
          const blocks = closeOpenThinkingBlocks([...(last.blocks || [])], now);
          if (!ev.providerTurnId || !blocks.some((b) => b.type === 'tool' && b.tool.id === ev.tool.id)) {
            blocks.push({ id: `tb-${ev.tool.id}`, type: 'tool', tool });
          }
          const tools = last.tools || [];
          list[index] = {
            ...last,
            ...(ev.providerTurnId && !completedTurn ? { streaming: true, endedAt: undefined } : {}),
            tools: ev.providerTurnId && tools.some((t) => t.id === ev.tool.id) ? tools : [...tools, tool],
            blocks,
          };
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'tool_delta') {
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const last = list[list.length - 1];
        if (!last || last.role !== 'assistant') return prev;
        const append = (cur?: string) => ((cur || '') + ev.delta).slice(-2400);
        const tools = (last.tools || []).map((t) =>
          t.id === ev.toolId ? { ...t, outputPreview: append(t.outputPreview) } : t
        );
        const blocks = (last.blocks || []).map((b) =>
          b.type === 'tool' && b.tool.id === ev.toolId
            ? { ...b, tool: { ...b.tool, outputPreview: append(b.tool.outputPreview) } }
            : b
        );
        list[list.length - 1] = { ...last, tools, blocks };
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'tool_result') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const index = assistantEventIndex(list, ev.providerTurnId);
        const last = list[index];
        if (!last || last.role !== 'assistant') return prev;
        const nextStatus: 'done' | 'error' = ev.isError ? 'error' : 'done';
        const tools = (last.tools || []).map((t) =>
          t.id === ev.toolId || (!ev.toolId && t.status === 'running')
            ? { ...t, outputPreview: ev.output || t.outputPreview, status: nextStatus, endedAt: now }
            : t
        );
        const blocks = (last.blocks || []).map((b) =>
          b.type === 'tool' && (b.tool.id === ev.toolId || (!ev.toolId && b.tool.status === 'running'))
            ? { ...b, tool: { ...b.tool, outputPreview: ev.output || b.tool.outputPreview, status: nextStatus, endedAt: now } }
            : b
        );
        list[index] = { ...last, tools, blocks };
        if (ev.isError) {
          for (let i = 0; i < list.length; i++) {
            if (list[i].subagents?.some((a) => a.toolUseId === ev.toolId)) {
              list[i] = { ...list[i], subagents: list[i].subagents?.map((a) => a.toolUseId === ev.toolId
                ? { ...a, status: 'error' as const, activity: '실행 요청 실패', updatedAt: now } : a) };
            }
          }
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'done') {
      if (completedTurn) return;
      const now = Date.now();
      if (turnId && isClaudeTurnId(turnId)) {
        completedClaudeTurns.set(turnId, { sid, remoteSid: ev.tabSessionId, endedAt: now, runId: ev.runId, cursor: ++claudeCompletionCursor });
        if (completedClaudeTurns.size > 512) completedClaudeTurns.delete(completedClaudeTurns.keys().next().value!);
      }
      const anotherClaudeTurnRunning = isClaudeTurnId(turnId) && (get().messagesBySession[sid] ?? [])
        .some((m) => m.role === 'assistant' && m.streaming && isClaudeTurnId(m.providerTurnId) && m.providerTurnId !== turnId);
      if (!anotherClaudeTurnRunning && remoteToLocalTurn.has(ev.tabSessionId)) {
        remoteToLocalTurn.delete(ev.tabSessionId);
        localToRemoteTurn.delete(sid);
      }
      const queued = get().queuedPromptsBySession[sid] || [];
      const nextQueuedItem = queued[0];
      const target = !anotherClaudeTurnRunning && nextQueuedItem && !ev.error ? cbs?.findTabBySessionId(sid) : undefined;

      set((prev) => {
        const list = (prev.messagesBySession[sid] || []).map((m) =>
          m.streaming && (!ev.providerTurnId || !m.providerTurnId || m.providerTurnId === ev.providerTurnId)
            ? {
                ...m,
                streaming: false,
                ...(ev.providerTurnId && m.role === 'assistant' ? { providerTurnId: ev.providerTurnId } : {}),
                focus: undefined,
                endedAt: now,
                tools: m.tools?.map((t) =>
                  t.status === 'running' ? { ...t, status: 'done' as const, endedAt: now } : t
                ),
                blocks: m.blocks
                  ? closeOpenThinkingBlocks(m.blocks, now).map((b) =>
                      b.type === 'tool' && b.tool.status === 'running'
                        ? { ...b, tool: { ...b.tool, status: 'done' as const, endedAt: now } }
                        : b
                    )
                  : m.blocks,
              }
            : m
        ).map((m) => ev.unrecordedTurn && ev.providerTurnId && m.providerTurnId === ev.providerTurnId
          ? { ...m, providerTurnId: undefined } : m);
        if (anotherClaudeTurnRunning) return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
        const nextAuth = { ...prev.authPrompts };
        delete nextAuth[sid];
        const nextPerms = { ...prev.permissionPrompts };
        delete nextPerms[sid];
        const nextQs = { ...prev.questionPrompts };
        delete nextQs[sid];
        return {
          messagesBySession: { ...prev.messagesBySession, [sid]: list },
          runningSessions: { ...prev.runningSessions, [sid]: false },
          queuedPromptsBySession: { ...prev.queuedPromptsBySession, [sid]: target ? queued.slice(1) : queued },
          authPrompts: nextAuth,
          permissionPrompts: nextPerms,
          questionPrompts: nextQs,
          errorsBySession: ev.error ? { ...prev.errorsBySession, [sid]: ev.error } : prev.errorsBySession,
        };
      });

      if (nextQueuedItem && target) {
        const latestState = get();
        const latestMetrics = latestState.metricsBySession[sid];
        const latestMessages = latestState.messagesBySession[sid] ?? [];
        const adapterId = target.state.adapterId || 'agent-agy';
        const supportsCompact = builtinSlashCommandsForAdapter(adapterId).some((c) => c.command === '/compact');
        const adviceResult = !nextQueuedItem.prompt.trim().startsWith('/')
          ? evaluateContextEfficiency({
              adapterId,
              currentContext: latestMetrics?.currentContext ?? 0,
              assetTokens: latestState.assetTokensBySession[sid],
              lastCallAt: latestMetrics?.lastCallAt,
              promptText: nextQueuedItem.prompt,
              messageCount: latestMessages.length,
              supportsCompact,
            })
          : null;
        if (adviceResult?.shouldWarn) {
          get().setPendingContextAdvice(sid, {
            text: nextQueuedItem.prompt,
            attachments: [...(nextQueuedItem.images ?? [])],
            fromQueue: true,
            a2uiEnabled: nextQueuedItem.a2uiEnabled === true,
            result: adviceResult,
          });
        } else {
          setTimeout(() => {
            void get().sendPrompt(target.groupId, target.tabId, target.state, nextQueuedItem.prompt,
              nextQueuedItem.images, undefined, nextQueuedItem.a2uiEnabled === true);
          }, 80);
        }
      }
    }
  },

  cleanupSession: (tabSessionId) => {
    for (const [id, turn] of completedClaudeTurns) {
      if (turn.sid === tabSessionId || turn.remoteSid === tabSessionId) completedClaudeTurns.delete(id);
    }
    const remote = localToRemoteTurn.get(tabSessionId);
    if (remote && remoteToLocalTurn.get(remote) === tabSessionId) remoteToLocalTurn.delete(remote);
    localToRemoteTurn.delete(tabSessionId);
    set((prev) => {
      const messagesBySession = { ...prev.messagesBySession };
      const sentRequestsBySession = { ...prev.sentRequestsBySession };
      const metricsBySession = { ...prev.metricsBySession };
      const runningSessions = { ...prev.runningSessions };
      const queuedPromptsBySession = { ...prev.queuedPromptsBySession };
      const pendingContextAdviceBySession = { ...prev.pendingContextAdviceBySession };
      const assetTokensBySession = { ...prev.assetTokensBySession };
      const authPrompts = { ...prev.authPrompts };
      const permissionPrompts = { ...prev.permissionPrompts };
      const questionPrompts = { ...prev.questionPrompts };
      const noticesBySession = { ...prev.noticesBySession };
      const errorsBySession = { ...prev.errorsBySession };
      delete messagesBySession[tabSessionId];
      delete sentRequestsBySession[tabSessionId];
      delete metricsBySession[tabSessionId];
      delete runningSessions[tabSessionId];
      delete queuedPromptsBySession[tabSessionId];
      delete pendingContextAdviceBySession[tabSessionId];
      delete assetTokensBySession[tabSessionId];
      delete authPrompts[tabSessionId];
      delete permissionPrompts[tabSessionId];
      delete questionPrompts[tabSessionId];
      delete noticesBySession[tabSessionId];
      delete errorsBySession[tabSessionId];
      return {
        messagesBySession,
        sentRequestsBySession,
        metricsBySession,
        runningSessions,
        queuedPromptsBySession,
        pendingContextAdviceBySession,
        assetTokensBySession,
        authPrompts,
        permissionPrompts,
        questionPrompts,
        noticesBySession,
        errorsBySession,
      };
    });
  },
}));
