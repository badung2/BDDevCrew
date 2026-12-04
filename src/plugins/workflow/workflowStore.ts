import { create } from 'zustand';
import { getDeskKernelBridge } from '../../kernel/client';
import { agentRpc, type AgentModelCatalog, type AgentModelOption } from '../../shared/agentProtocol';
import {
  DEFAULT_COMMAND_GUARD_CONFIG,
  WORKFLOW_CHANGED,
  WORKFLOW_RPC,
  type OrchestrationMode,
  type ProjectWorkflowPref,
  type WorkflowAgent,
  type CommandGuardConfig,
  type WorkflowAgentPermission,
  type WorkflowPack,
  type WorkflowStateSnapshot,
} from '../../shared/workflowProtocol';

export const HARNESS_OPTIONS = [
  { id: 'agent-agy', label: 'Antigravity (agy)' },
  { id: 'agent-claude', label: 'Claude Code' },
  { id: 'agent-codex', label: 'Codex CLI' },
] as const;

interface WorkflowStoreState {
  workflows: WorkflowPack[];
  agents: WorkflowAgent[];
  prefs: Record<string, ProjectWorkflowPref>;
  commandGuard: CommandGuardConfig;
  modelsByHarness: Record<string, AgentModelOption[]>;
  loading: boolean;
  loadedHostId: string | null;
  error: string | null;
  initialized: boolean;
  ensureLoaded: (force?: boolean) => Promise<void>;
  refreshHarnessModels: (force?: boolean) => Promise<void>;
  savePack: (input: { id?: string; name: string; description?: string; body: string }) => Promise<WorkflowPack>;
  deletePack: (id: string) => Promise<void>;
  resetPack: (id: string) => Promise<void>;
  reorderPacks: (ids: string[]) => Promise<void>;
  saveAgent: (input: {
    id?: string;
    name?: string;
    description?: string;
    instructions?: string;
    permission?: WorkflowAgentPermission;
    harnessId?: string | null;
    model?: string | null;
    effort?: string | null;
    enabled?: boolean;
    allowedMcps?: string[];
    allowedSkills?: string[];
    allowedPlugins?: string[];
    allowedCrewMcps?: string[];
    allowedCrewSkills?: string[];
    allowedCrewConnectors?: string[];
  }) => Promise<WorkflowAgent>;
  toggleAgent: (id: string, enabled: boolean) => Promise<void>;
  deleteAgent: (id: string) => Promise<void>;
  resetAgent: (id: string) => Promise<void>;
  reorderAgents: (ids: string[]) => Promise<void>;
  saveCommandGuard: (input: Partial<CommandGuardConfig>) => Promise<CommandGuardConfig>;
  setProjectPref: (projectId: string, input: { workflowId?: string; orchestrationMode?: OrchestrationMode }) => Promise<ProjectWorkflowPref>;
  getProjectPref: (projectId: string) => ProjectWorkflowPref;
}

function currentHostId(): string {
  return getDeskKernelBridge()?.env.workspaceHostId || 'local';
}

export async function invokeWf<T>(method: string, payload?: Record<string, unknown>): Promise<T> {
  const bridge = getDeskKernelBridge();
  if (!bridge) throw new Error('데몬 브리지가 준비되지 않았어.');
  const hostId = bridge.env.workspaceHostId || 'local';
  return bridge.rpc.invoke<T>(method, { ...(payload || {}), hostId });
}

let busBound = false;

export const useWorkflowStore = create<WorkflowStoreState>((set, get) => ({
  workflows: [],
  agents: [],
  prefs: {},
  commandGuard: DEFAULT_COMMAND_GUARD_CONFIG,
  modelsByHarness: {},
  loading: false,
  loadedHostId: null,
  error: null,
  initialized: false,

  ensureLoaded: async (force = false) => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    if (!busBound) {
      busBound = true;
      bridge.bus.subscribe(WORKFLOW_CHANGED, ({ payload }) => {
        const s = payload as WorkflowStateSnapshot | undefined;
        if (s && Array.isArray(s.workflows) && Array.isArray(s.agents)) {
          set({
            workflows: s.workflows,
            agents: s.agents,
            prefs: s.prefs || {},
            commandGuard: s.commandGuard ?? DEFAULT_COMMAND_GUARD_CONFIG,
            initialized: true,
            loadedHostId: currentHostId(),
            error: null,
          });
        }
      });
      bridge.bus.subscribe('daemon:reconnected', () => {
        void get().ensureLoaded(true);
      });
    }
    const hostId = currentHostId();
    if (!force && get().initialized && get().loadedHostId === hostId) return;
    set({ loading: true, error: null });
    try {
      const snap = await invokeWf<WorkflowStateSnapshot>(WORKFLOW_RPC.STATE_GET);
      set({
        workflows: snap.workflows || [],
        agents: snap.agents || [],
        prefs: snap.prefs || {},
        commandGuard: snap.commandGuard ?? DEFAULT_COMMAND_GUARD_CONFIG,
        loading: false,
        initialized: true,
        loadedHostId: hostId,
        error: null,
      });
    } catch (err) {
      set({ loading: false, error: err instanceof Error ? err.message : '워크플로우 정보를 불러오지 못했습니다.' });
    }
  },

  refreshHarnessModels: async (force = false) => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    const next: Record<string, AgentModelOption[]> = { ...get().modelsByHarness };
    await Promise.all(
      HARNESS_OPTIONS.map(async ({ id }) => {
        if (!force && next[id]?.length) return;
        try {
          const cat = await bridge.rpc.invoke<AgentModelCatalog | AgentModelOption[]>(agentRpc(id, 'models.catalog'), { force });
          if (Array.isArray(cat)) next[id] = cat;
          else if (cat && Array.isArray(cat.models)) next[id] = cat.models;
        } catch {
          try {
            const list = await bridge.rpc.invoke<AgentModelOption[]>(agentRpc(id, 'models.list'), { force });
            if (Array.isArray(list)) next[id] = list;
          } catch {
            // Adapter may be disabled on this daemon
          }
        }
      })
    );
    set({ modelsByHarness: next });
  },

  savePack: async (input) => {
    const saved = await invokeWf<WorkflowPack>(WORKFLOW_RPC.PACK_SAVE, input);
    await get().ensureLoaded(true);
    return saved;
  },
  deletePack: async (id) => {
    await invokeWf(WORKFLOW_RPC.PACK_DELETE, { id });
    await get().ensureLoaded(true);
  },
  resetPack: async (id) => {
    await invokeWf(WORKFLOW_RPC.PACK_RESET, { id });
    await get().ensureLoaded(true);
  },
  reorderPacks: async (ids) => {
    await invokeWf(WORKFLOW_RPC.PACK_REORDER, { ids });
    await get().ensureLoaded(true);
  },
  saveAgent: async (input) => {
    const saved = await invokeWf<WorkflowAgent>(WORKFLOW_RPC.AGENT_SAVE, input);
    await get().ensureLoaded(true);
    return saved;
  },
  toggleAgent: async (id, enabled) => {
    await invokeWf(WORKFLOW_RPC.AGENT_TOGGLE, { id, enabled });
    await get().ensureLoaded(true);
  },
  deleteAgent: async (id) => {
    if (get().agents.some((agent) => agent.id === id && agent.kind === 'lead')) {
      throw new Error('리드 에이전트는 삭제할 수 없습니다.');
    }
    await invokeWf(WORKFLOW_RPC.AGENT_DELETE, { id });
    await get().ensureLoaded(true);
  },
  resetAgent: async (id) => {
    await invokeWf(WORKFLOW_RPC.AGENT_RESET, { id });
    await get().ensureLoaded(true);
  },
  reorderAgents: async (ids) => {
    await invokeWf(WORKFLOW_RPC.AGENT_REORDER, { ids });
    await get().ensureLoaded(true);
  },
  saveCommandGuard: async (input) => {
    const saved = await invokeWf<CommandGuardConfig>(WORKFLOW_RPC.COMMAND_GUARD_SAVE, input as Record<string, unknown>);
    set({ commandGuard: saved });
    return saved;
  },
  setProjectPref: async (projectId, input) => {
    const key = projectId.trim() || 'default';
    const saved = await invokeWf<ProjectWorkflowPref>(WORKFLOW_RPC.PROJECT_PREF_SET, { projectId: key, ...input });
    set((prev) => ({ prefs: { ...prev.prefs, [key]: saved } }));
    return saved;
  },
  getProjectPref: (projectId) => {
    const key = projectId.trim() || 'default';
    const hit = get().prefs[key];
    if (hit) return hit;
    return { projectId: key, workflowId: 'default', orchestrationMode: 'balanced', updatedAt: 0 };
  },
}));
