import { getDeskKernelBridge, useLayoutStore, type DeskClientContext } from '../../kernel/client';
import { AGENT_BUS, agentRpc, type AgentLoadedSession } from '../../shared/agentProtocol';
import type { AgentEvent, ChatStepItem } from '../../shared/types';
import { useChatSessionStore, type ChatTabState } from './chatStore';

type TurnInventory = { tabSessionId: string; adapterId: string; conversationId?: string; providerTurnId?: string; runId?: string; steps?: ChatStepItem[]; focus?: string }[];
const adapters = new Set(['agent-agy', 'agent-claude', 'agent-codex']);

export function startRemoteSessionReconciliation(ctx: Pick<DeskClientContext, 'bus' | 'rpc' | 'scope'>) {
  const env = getDeskKernelBridge()?.env;
  if (!env?.workspaceHostId && !env?.workspaceDaemonOwned) return;
  let disposed = false;
  let epoch = 0;
  let inProgress = false;
  let repeat = false;

  async function sync() {
    if (disposed || useLayoutStore.getState().bootPhase !== 'hydrated') return;
    if (inProgress) { repeat = true; return; }
    inProgress = true;
    const ticket = ++epoch;
    const current = () => !disposed && ticket === epoch;
    try {
      const initial = useChatSessionStore.getState();
      const previousMessages = initial.messagesBySession;
      const completionCursor = initial.claudeCompletionCursor();
      const running = await ctx.rpc.invoke<TurnInventory>('daemon:work.turns', { hostId: env?.workspaceHostId });
      if (!current() || !Array.isArray(running)) return;
      const active = new Map(running.map((turn) => [turn.tabSessionId, turn]));
      const activeByConv = new Map<string, TurnInventory[number]>();
      for (const turn of running) {
        if (turn.conversationId) activeByConv.set(`${turn.adapterId}:${turn.conversationId}`, turn);
      }
      const layout = useLayoutStore.getState();
      const states = Object.values(layout.groups).flatMap((group) => group.tabs)
        .filter((tab) => tab.paneType === 'chat').map((tab) => tab.state as ChatTabState);
      const openSids = new Set(states.map((s) => s.sessionId));
      // Limit host transcript requests while rehydrating many tabs.
      for (let i = 0; i < states.length && current(); i += 4) {
        await Promise.all(states.slice(i, i + 4).map(async (state) => {
          if (!adapters.has(state.adapterId)) return;
          const sid = state.sessionId;
          const knownExternal = state.externalSessionId ?? state.agyConversationId;
          const convTurn = knownExternal ? activeByConv.get(`${state.adapterId}:${knownExternal}`) : undefined;
          const turn = active.get(sid) ?? (convTurn && !openSids.has(convTurn.tabSessionId) ? convTurn : undefined);
          const external = knownExternal ?? turn?.conversationId;
          if (turn?.adapterId === 'agent-claude') {
            const chat = useChatSessionStore.getState();
            const completed = chat.completedClaudeInventoryTurn(turn.tabSessionId, turn.providerTurnId, turn.runId, completionCursor);
            if (completed) {
              chat.bindTurnAlias(turn.tabSessionId, sid, completed, true);
              return; // The done-triggered sync can load history without reviving this turn.
            }
          }
          const original = previousMessages[sid];
          // Do not update on top of a newer event or still-streaming turn.
          const unchanged = () => current() && useChatSessionStore.getState().messagesBySession[sid] === original;
          if (!unchanged()) return;
          const hasPriorHistory = Boolean(original?.some((m) => !m.streaming));
          const liveTurn = turn ? { providerTurnId: turn.providerTurnId, steps: turn.steps, focus: turn.focus } : undefined;
          if (turn) {
            const store = useChatSessionStore.getState();
            if (turn.tabSessionId !== sid) store.bindTurnAlias(turn.tabSessionId, sid, turn.providerTurnId);
            store.reconcileRemoteSession(sid, undefined, undefined, true, liveTurn);
            if (hasPriorHistory || !external) return;
          }
          try {
            const loaded = external ? await ctx.rpc.invoke<AgentLoadedSession>(
              agentRpc(state.adapterId, 'sessions.load'), { conversationId: external }) : undefined;
            if (!current()) return;
            if (turn) {
              const chat = useChatSessionStore.getState();
              const cur = chat.messagesBySession[sid] ?? [];
              if (chat.runningSessions[sid] && !cur.some((m) => !m.streaming) && loaded?.messages?.length) {
                chat.reconcileRemoteSession(sid, loaded.messages, loaded.metrics, true, liveTurn);
                if (external) chat.applyLoadedCrewTitle(sid, state.adapterId, external, loaded?.crewTitle);
              }
              return;
            }
            if (unchanged()) {
              const chat = useChatSessionStore.getState();
              chat.reconcileRemoteSession(sid, loaded?.messages, loaded?.metrics, false);
              if (external) chat.applyLoadedCrewTitle(sid, state.adapterId, external, loaded?.crewTitle);
            }
          } catch {
            // Preserve the local transcript and report inability to confirm status in the workspace layer.
          }
        }));
      }
    } catch {
      // Keep existing work when disconnected; another ready event will reconcile again.
    } finally {
      inProgress = false;
      if (repeat) { repeat = false; void sync(); }
    }
  }

  const tabsFingerprint = (groups: ReturnType<typeof useLayoutStore.getState>['groups']) =>
    JSON.stringify(Object.values(groups).flatMap((group) => group.tabs.filter((tab) => tab.paneType === 'chat')
      .map((tab) => [tab.state.sessionId, tab.state.adapterId, tab.state.externalSessionId])));
  const offBoot = useLayoutStore.subscribe((next, previous) => {
    if (next.bootPhase !== 'hydrated') return;
    if (previous.bootPhase !== 'hydrated' ||
      (next.groups !== previous.groups && tabsFingerprint(next.groups) !== tabsFingerprint(previous.groups))) void sync();
  });
  const offGap = ctx.bus.subscribe('daemon:replay-gap', () => { void sync(); });
  const offConnected = ctx.bus.subscribe('daemon:reconnected', () => { void sync(); });
  const agyRetries = new Set<ReturnType<typeof setTimeout>>();
  const offDone = ctx.bus.subscribe<AgentEvent>(AGENT_BUS.EVENT, ({ payload }) => {
    if (payload?.type !== 'done') return;
    queueMicrotask(() => { void sync(); });
    if (payload.adapterId === 'agent-agy' && payload.providerTurnId && !payload.error) {
      // The ACP promise can end before the provider publishes the last JSONL steps.
      for (const delay of [250, 1500, 4000]) {
        const timer = setTimeout(() => { agyRetries.delete(timer); void sync(); }, delay);
        agyRetries.add(timer);
      }
    }
  });
  ctx.scope.onDispose(() => {
    disposed = true;
    epoch++;
    for (const timer of agyRetries) clearTimeout(timer);
    agyRetries.clear();
    offBoot();
    void offGap();
    void offConnected();
    void offDone();
  }, 'pane-chat:remote-reconciliation');
}
