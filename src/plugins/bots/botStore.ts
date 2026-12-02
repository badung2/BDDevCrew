import { create } from 'zustand';
import { getDeskKernelBridge, useIntrospectionStore, useLayoutStore } from '../../kernel/client';
import { useChatSessionStore } from '../pane-chat/chatStore';
import { agentRpc, type AgentModelCatalog, type AgentModelOption } from '../../shared/agentProtocol';
import { BOT_BUS, BOT_RPC, botHomeSessionId, type BotRecord, type BotSaveInput, type BotSchedule, type BotScheduleRun, type BotScheduleSaveInput, type BotStateSnapshot } from '../../shared/botProtocol';
import { HARNESS_OPTIONS } from '../workflow/workflowStore';

export const effortLabel = (value: string) => ({ low: 'Low', medium: 'Medium', high: 'High', xhigh: 'xHigh', max: 'Max', ultra: 'Ultra' }[value.toLowerCase()] || value);
async function invoke<T>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
  const bridge = getDeskKernelBridge();
  if (!bridge) throw new Error('브리지가 준비되지 않았습니다.');
  return bridge.rpc.invoke<T>(method, { ...payload, hostId: bridge.env.workspaceHostId || 'local' });
}
interface State {
  bots: BotRecord[]; schedules: BotSchedule[]; modelsByHarness: Record<string, AgentModelOption[]>; historyByScheduleId: Record<string, BotScheduleRun[]>;
  loading: boolean; error: string | null; initialized: boolean;
  ensureLoaded: (force?: boolean) => Promise<void>; refreshHarnessModels: (force?: boolean) => Promise<void>;
  saveBot: (input: BotSaveInput) => Promise<void>; deleteBot: (id: string) => Promise<void>; toggleBot: (id: string, enabled: boolean) => Promise<void>; resetHome: (id: string) => Promise<void>;
  saveSchedule: (input: BotScheduleSaveInput) => Promise<void>; deleteSchedule: (id: string) => Promise<void>; toggleSchedule: (id: string, enabled: boolean) => Promise<void>; runNow: (id: string) => Promise<void>; loadHistory: (id: string) => Promise<void>;
}
export function clearBotHomeSession(botId: string): void {
  const sessionId = botHomeSessionId(botId);
  const layout = useLayoutStore.getState();
  for (const group of Object.values(layout.groups)) {
    for (const tab of group.tabs) {
      if (tab.paneType === 'chat' && (tab.state as { sessionId?: string }).sessionId === sessionId) {
        layout.updateTabState(group.id, tab.id, { externalSessionId: null, agyConversationId: null });
      }
    }
  }
  useChatSessionStore.getState().cleanupSession(sessionId);
}

let bound = false;
export const useBotStore = create<State>((set, get) => {
  const mutate = async (method: string, payload: Record<string, unknown>) => { await invoke(method, payload); await get().ensureLoaded(true); };
  return {
    bots: [], schedules: [], modelsByHarness: {}, historyByScheduleId: {}, loading: false, error: null, initialized: false,
    ensureLoaded: async (force = false) => {
      const bridge = getDeskKernelBridge(); if (!bridge) return;
      if (!bound) { bound = true; bridge.bus.subscribe(BOT_BUS.CHANGED, ({ payload }) => { const snap = payload as BotStateSnapshot | undefined; if (snap && Array.isArray(snap.bots) && Array.isArray(snap.schedules)) set({ bots: snap.bots, schedules: snap.schedules, initialized: true, error: null }); else void get().ensureLoaded(true); }); bridge.bus.subscribe(BOT_BUS.SCHEDULE_NOTIFIED, ({ payload }) => {
        const event = payload as { schedule?: BotSchedule | null; run?: BotScheduleRun } | undefined;
        const schedule = event?.schedule;
        if (schedule?.notifyChannels?.includes('app')) {
          const summary = event?.run?.summary?.trim();
          const message = `${schedule.name}${summary ? `: ${summary}` : ' ??? ???????.'}`;
          useIntrospectionStore.getState().pushToast(message, event?.run?.status === 'error' ? 'error' : event?.run?.status === 'alert' ? 'warn' : 'info');
        }
        void get().ensureLoaded(true);
      }); bridge.bus.subscribe('daemon:reconnected', () => { void get().ensureLoaded(true); }); }
      if (!force && get().initialized) return;
      set({ loading: true, error: null });
      try { const snap = await invoke<BotStateSnapshot>(BOT_RPC.STATE); set({ bots: snap.bots || [], schedules: snap.schedules || [], initialized: true, loading: false }); }
      catch (e) { set({ loading: false, error: e instanceof Error ? e.message : '봇 정보를 불러오지 못했습니다.' }); }
    },
    refreshHarnessModels: async (force = false) => {
      const bridge = getDeskKernelBridge(); if (!bridge) return;
      const next = { ...get().modelsByHarness };
      await Promise.all(HARNESS_OPTIONS.map(async ({ id }) => { if (!force && next[id]?.length) return; try { const cat = await bridge.rpc.invoke<AgentModelCatalog | AgentModelOption[]>(agentRpc(id, 'models.catalog'), { force }); if (Array.isArray(cat)) next[id] = cat; else if (cat && Array.isArray(cat.models)) next[id] = cat.models; } catch { try { const list = await bridge.rpc.invoke<AgentModelOption[]>(agentRpc(id, 'models.list'), { force }); if (Array.isArray(list)) next[id] = list; } catch { /* adapter unavailable */ } } })); set({ modelsByHarness: next });
    },
    saveBot: (input) => mutate(BOT_RPC.SAVE, { ...input }), deleteBot: (id) => mutate(BOT_RPC.DELETE, { id }), toggleBot: (id, enabled) => mutate(BOT_RPC.TOGGLE, { id, enabled }), resetHome: async (id) => { await invoke(BOT_RPC.RESET_HOME, { id }); clearBotHomeSession(id); await get().ensureLoaded(true); },
    saveSchedule: (input) => mutate(BOT_RPC.SCHEDULE_SAVE, { ...input }), deleteSchedule: (id) => mutate(BOT_RPC.SCHEDULE_DELETE, { id }), toggleSchedule: (id, enabled) => mutate(BOT_RPC.SCHEDULE_TOGGLE, { id, enabled }), runNow: (id) => mutate(BOT_RPC.SCHEDULE_RUN_NOW, { id }),
    loadHistory: async (id) => { const runs = await invoke<BotScheduleRun[]>(BOT_RPC.SCHEDULE_HISTORY, { id }); set((s) => ({ historyByScheduleId: { ...s.historyByScheduleId, [id]: runs || [] } })); },
  };
});
