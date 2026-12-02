import { create } from 'zustand';
import { getDeskKernelBridge, useLayoutStore } from '../../kernel/client';
import type { AgentLoadedSession } from '../../shared/agentProtocol';
import type { ChatMessage, PermissionPrompt, QuestionPrompt, ToolCallItem } from '../../shared/types';
import {
  SUBAGENT_BUS,
  SUBAGENT_RPC,
  isActiveSubagentStatus,
  type SubagentRunRecord,
} from '../../shared/workflowProtocol';

export const SUBAGENT_ACTIVITY_PANE = 'subagent-activity';

interface SubagentStoreState {
  runsById: Record<string, SubagentRunRecord>;
  transcriptsByRunId: Record<string, ChatMessage[]>;
  liveStreamByRunId: Record<string, { text: string; thinking: string; tools: ToolCallItem[]; stage?: string }>;
  loadingTranscript: Record<string, boolean>;
  selectedRunId: string | null;
  ensureSubscribed: () => void;
  refreshRuns: (parentSessionId?: string) => Promise<void>;
  selectRun: (runId: string | null) => void;
  loadTranscript: (runId: string, limit?: number) => Promise<void>;
  sendUserDirect: (runId: string, message: string, interrupt?: boolean) => Promise<{ ok: boolean; mode: string; error?: string }>;
  cancelRun: (runId: string) => Promise<void>;
  resolvePermission: (runId: string, requestId: string, optionId: string | null) => Promise<void>;
  resolveQuestion: (runId: string, requestId: string, answers: Record<string, string | string[]> | null) => Promise<void>;
  openActivityPane: (parentSessionId: string, selectRunId?: string) => void;
}

async function invokeSub<T>(method: string, payload?: Record<string, unknown>): Promise<T> {
  const bridge = getDeskKernelBridge();
  if (!bridge) throw new Error('데몬 연결이 준비되지 않았어.');
  const hostId = bridge.env.workspaceHostId || 'local';
  return bridge.rpc.invoke<T>(method, { ...(payload || {}), hostId });
}

let subscribed = false;
const autoOpenedParents = new Set<string>();

export const useSubagentStore = create<SubagentStoreState>((set, get) => ({
  runsById: {},
  transcriptsByRunId: {},
  liveStreamByRunId: {},
  loadingTranscript: {},
  selectedRunId: null,

  openActivityPane: (parentSessionId, selectRunId) => {
    const bridge = getDeskKernelBridge();
    const isMobile =
      bridge?.env.workspaceHostId === 'mobile-remote' ||
      (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 760px)').matches);
    if (isMobile) return;
    if (selectRunId) {
      set({ selectedRunId: selectRunId });
      void get().loadTranscript(selectRunId);
    }
    const layout = useLayoutStore.getState();
    for (const [gid, grp] of Object.entries(layout.groups)) {
      const existing = grp.tabs.find((t) => t.paneType === SUBAGENT_ACTIVITY_PANE);
      if (existing) {
        layout.updateTabState(gid, existing.id, { parentSessionId });
        layout.setActiveTab(gid, existing.id);
        return;
      }
    }
    // Find group owning the Lead chat tab (or focused group) and split right with 30% width (ratio 0.7)
    let targetGroupId = layout.focusedGroupId;
    for (const [gid, grp] of Object.entries(layout.groups)) {
      if (grp.tabs.some((t) => t.paneType === 'chat' && t.state?.sessionId === parentSessionId)) {
        targetGroupId = gid;
        break;
      }
    }
    if (targetGroupId) {
      if (!selectRunId) set({ selectedRunId: null });
      layout.splitGroup(targetGroupId, 'h', SUBAGENT_ACTIVITY_PANE, { parentSessionId }, 'after', 0.7);
    }
  },

  ensureSubscribed: () => {
    if (subscribed) return;
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    subscribed = true;
    const isMobileHost = bridge.env.workspaceHostId === 'mobile-remote';
    bridge.bus.subscribe(SUBAGENT_BUS.DELTA, ({ payload }) => {
      const runs = (payload as { runs?: SubagentRunRecord[] } | undefined)?.runs;
      if (!Array.isArray(runs) || runs.length === 0) return;
      set((prev) => {
        const next = { ...prev.runsById };
        for (const r of runs) next[r.id] = r;
        return { runsById: next };
      });
      if (!isMobileHost) {
        for (const r of runs) {
          if (isActiveSubagentStatus(r.status) && !autoOpenedParents.has(r.parentSessionId)) {
            autoOpenedParents.add(r.parentSessionId);
            get().openActivityPane(r.parentSessionId);
          }
          if (!isActiveSubagentStatus(r.status) && get().selectedRunId === r.id) {
            void get().loadTranscript(r.id);
          }
        }
      }
    });
    bridge.bus.subscribe(SUBAGENT_BUS.STREAM, ({ payload }) => {
      const chunks = (payload as { chunks?: Array<{ runId: string; textDelta?: string; thinkingDelta?: string; stage?: string; reset?: boolean; tools?: ToolCallItem[] }> } | undefined)?.chunks;
      if (!Array.isArray(chunks) || chunks.length === 0) return;
      if (isMobileHost) return; // Mobile UI intentionally does not display subagent chat content
      set((prev) => {
        const next = { ...prev.liveStreamByRunId };
        for (const c of chunks) {
          const cur = c.reset ? { text: '', thinking: '', tools: [], stage: c.stage } : (next[c.runId] || { text: '', thinking: '', tools: [] });
          next[c.runId] = {
            text: cur.text + (c.textDelta || ''),
            thinking: cur.thinking + (c.thinkingDelta || ''),
            tools: [...new Map([...cur.tools, ...(c.tools || [])].map((tool) => [tool.id, tool])).values()],
            stage: c.stage || cur.stage,
          };
        }
        return { liveStreamByRunId: next };
      });
    });
    bridge.bus.subscribe(SUBAGENT_BUS.APPROVAL, ({ payload }) => {
      const ev = payload as { runId?: string; pendingApproval?: PermissionPrompt | null; pendingQuestion?: QuestionPrompt | null } | undefined;
      if (!ev?.runId) return;
      let missing = false;
      set((prev) => {
        const cur = prev.runsById[ev.runId!];
        if (!cur) {
          missing = true;
          return prev;
        }
        const hasPending = Boolean(ev.pendingApproval || ev.pendingQuestion);
        return {
          runsById: {
            ...prev.runsById,
            [ev.runId!]: {
              ...cur,
              status: hasPending ? 'waiting_approval' : (cur.status === 'waiting_approval' ? 'running' : cur.status),
              pendingApproval: ev.pendingApproval ?? null,
              pendingQuestion: ev.pendingQuestion ?? null,
            },
          },
        };
      });
      if (missing) void get().refreshRuns();
    });
    bridge.bus.subscribe('daemon:reconnected', () => {
      void get().refreshRuns();
    });
  },

  refreshRuns: async (parentSessionId) => {
    try {
      const list = await invokeSub<SubagentRunRecord[]>(SUBAGENT_RPC.LIST, parentSessionId ? { parentSessionId } : {});
      if (!Array.isArray(list)) return;
      set((prev) => {
        const next: Record<string, SubagentRunRecord> = {};
        if (parentSessionId) {
          for (const [id, r] of Object.entries(prev.runsById)) {
            if (r.parentSessionId !== parentSessionId) next[id] = r;
          }
        }
        for (const r of list) next[r.id] = r;
        return { runsById: next };
      });
    } catch {
      // ignore if daemon unavailable
    }
  },

  selectRun: (runId) => {
    set({ selectedRunId: runId });
    if (runId) void get().loadTranscript(runId);
  },

  loadTranscript: async (runId, limit = 80) => {
    set((prev) => ({ loadingTranscript: { ...prev.loadingTranscript, [runId]: true } }));
    try {
      const loaded = await invokeSub<AgentLoadedSession>(SUBAGENT_RPC.LOAD_TRANSCRIPT, { runId, limit });
      set((prev) => ({
        transcriptsByRunId: { ...prev.transcriptsByRunId, [runId]: loaded?.messages || [] },
        loadingTranscript: { ...prev.loadingTranscript, [runId]: false },
      }));
    } catch {
      set((prev) => ({ loadingTranscript: { ...prev.loadingTranscript, [runId]: false } }));
    }
  },

  sendUserDirect: async (runId, message, interrupt = false) => {
    const res = await invokeSub<{ ok: boolean; mode: string; error?: string }>(SUBAGENT_RPC.SEND_USER_DIRECT, { runId, message, interrupt });
    if (res?.ok) {
      set((prev) => ({
        transcriptsByRunId: {
          ...prev.transcriptsByRunId,
          [runId]: [...(prev.transcriptsByRunId[runId] || []), { id: `ud-${Date.now()}`, role: 'user', text: message, createdAt: Date.now() }],
        },
      }));
    }
    return res;
  },

  cancelRun: async (runId) => {
    await invokeSub(SUBAGENT_RPC.CANCEL, { runId });
  },

  resolvePermission: async (runId, requestId, optionId) => {
    await invokeSub(SUBAGENT_RPC.RESOLVE_PERMISSION, { runId, requestId, optionId });
  },

  resolveQuestion: async (runId, requestId, answers) => {
    await invokeSub(SUBAGENT_RPC.RESOLVE_QUESTION, { runId, requestId, answers });
  },
}));
