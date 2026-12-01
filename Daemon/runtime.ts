import os from 'node:os';
import { applyTranscriptWindow, createTranscriptLoadCache } from './transcriptWindow';
import { createWorkflowStore, registerWorkflowRpc } from './workflows';
import { composeLeadWorkflowPrompt } from './workflowSeeds';
import { createCrewMcpServer } from './crewMcpServer';
import { createSubagentOrchestrator } from './subagentOrchestrator';
import type { AgentEvent, ChatMode } from '../src/shared/types';
import { KernelConfigStore } from '../electron/kernel/configStore';
import { agentAgyHostPlugin } from '../electron/plugins/agent-agy/host';
import { agentClaudeHostPlugin } from '../electron/plugins/agent-claude/host';
import { agentCodexHostPlugin } from '../electron/plugins/agent-codex/host';
import { translateThinkingToKorean } from '../electron/services/translateThinking';
import { AGENT_AGY_MANIFEST } from '../src/plugins/agent-agy/manifest';
import { AGENT_CLAUDE_MANIFEST } from '../src/plugins/agent-claude/manifest';
import { AGENT_CODEX_MANIFEST } from '../src/plugins/agent-codex/manifest';
import type { DeskHostContext, Disposer, HostPluginModule } from '../src/kernel/shared/types';
import { agentConfig, isAgentSetting, agentManifests } from './agentSettings';
import { registerProjects, validateWorkspaceRequest } from './projects';
import { registerWorkspaceViews } from './workspaceViews';
import { createManagement, runningVersion } from './management';
import { registerFiles } from './chatFiles';
import { registerFileExplorer } from './fileExplorer';
import { localIpcCaller, type RuntimeCaller } from './runtimeCaller';
import { accountField, serverAccountProfiles } from './agentAccounts';
import type { AgentAdapterHostService, AgentRuntimeInfo } from '../src/shared/agentProtocol';
import type { IPty } from 'node-pty';
import { installRemoteWorkspace } from './remoteWorkspace';
import { requireServerPath, requireServerProjectPath } from './projects';
import { createTurnInventory } from './turnInventory';
import { getCrewTitle, recordCrewTitle } from './sessionTitles';
import { hideCrewTitleInHistory } from '../src/shared/crewTitle';
import type { AgentLoadedSession } from '../src/shared/agentProtocol';
import { availableShells, selectShell, listListeningPorts, serverPreview } from './hostTools';

export type Publish = (topic: string, payload: unknown, targetConnectionId?: string) => void;
export type Handler = (p: any, caller: RuntimeCaller) => unknown;

export async function createRuntime(publish: Publish) {
  const methods = new Map<string, Handler>();
  const disposers: Disposer[] = [];
  const connectionDisposers: Array<(id: string) => void> = [];
  const fileOperations = registerFiles((method, handler) => methods.set(method, handler));
  disposers.push(() => fileOperations.dispose());
  connectionDisposers.push((id) => fileOperations.closeCaller(id));
  const config = new KernelConfigStore();
  const management = createManagement();
  disposers.push(config.startExternalWatcher());
  const projectHistoryProviders = new Map<string, AgentAdapterHostService>();
  const workflowStore = createWorkflowStore();
  workflowStore.markInterruptedRunsOnBoot();
  registerWorkflowRpc((method, handler) => methods.set(method, handler), publish, workflowStore);
  disposers.push(() => workflowStore.close());
  let deleteSubagentParent: ((parentId: string) => void) | undefined;
  const projects = registerProjects((method, handler) => methods.set(method, handler), {
    seed: () => config.getPluginConfig('sidebar-workspace').projectFolders, publish,
    isExcludedSession: (adapterId, conversationId) => {
      try {
        const excluded = workflowStore.listSubagentExternalIds();
        return excluded.has(`${adapterId}:${conversationId}`) || excluded.has(conversationId);
      } catch { return false; }
    },
    onSessionRemoved: (_adapterId, conversationId) => {
      try { deleteSubagentParent?.(conversationId); } catch { /* ignore */ }
    },
    sessionSources: () => agentManifests.flatMap(({ id, defaultEnabled }) => {
      const provider = projectHistoryProviders.get(id);
      if (!provider?.listProjectSessions || !config.isPluginEnabled(id, defaultEnabled)) return [];
      const scope = accountField(id)
        ? serverAccountProfiles(id, config.getPluginConfig(id)).find((profile) => profile.active)?.id ?? ''
        : 'default';
      return [{ adapterId: id, scope, scan: (roots: readonly string[]) => provider.listProjectSessions!(roots) }];
    }),
  });
  disposers.push(projects.close);
  const turns = createTurnInventory(publish, recordCrewTitle, (adapterId, conversationId, cwd, requestedAt, completed) => {
    try {
      const transcriptPath = projects.sessionPath(adapterId, conversationId) ?? projectHistoryProviders.get(adapterId)?.resolveSessionPath?.(conversationId) ?? undefined;
      projects.record(adapterId, {
        adapterId, conversationId, cwd, transcriptPath, title: getCrewTitle(adapterId, conversationId) ?? '새 채팅',
        projectId: '', projectLabel: '', source: 'cli', updatedAt: Date.now(), latestUserRequestAt: requestedAt,
        latestAssistantResponseAt: completed ? Date.now() : undefined, currentContext: 0, model: '',
      });
    } catch (error) { console.warn('프로젝트 세션 색인 갱신 실패', error instanceof Error ? error.name : 'Error'); }
  });
  methods.set('daemon:work.turns', turns.list);
  registerFileExplorer((method, handler) => methods.set(method, handler));
  const orchestrator = createSubagentOrchestrator({
    store: workflowStore,
    publish,
    getAdapter: (adapterId) => projectHistoryProviders.get(adapterId),
    sendToLead: async (lead) => {
      const sendHandler = methods.get(`${lead.adapterId}:prompt.send`);
      if (!sendHandler) return;
      await Promise.resolve(sendHandler({
        tabSessionId: lead.tabSessionId,
        externalSessionId: lead.conversationId || null,
        agyConversationId: lead.conversationId || null,
        prompt: lead.prompt,
        cwd: lead.cwd,
        model: lead.model,
        effort: lead.effort,
        mode: lead.mode,
      }, localIpcCaller));
    },
  });
  deleteSubagentParent = (parentId) => orchestrator.deleteRunsForParent(parentId);
  orchestrator.registerRpc((method, handler) => methods.set(method, handler));
  const crewMcp = createCrewMcpServer(orchestrator.mcpHandler);
  await crewMcp.start().catch(() => undefined);
  disposers.push(() => { orchestrator.dispose(); crewMcp.close(); });
  const transcriptCache = createTranscriptLoadCache();
  disposers.push(() => transcriptCache.clear());
  const workspaceViews = registerWorkspaceViews(methods, publish);
  disposers.push(() => workspaceViews.dispose());
  connectionDisposers.push((id) => workspaceViews.closeCaller(id));

  for (const [manifest, plugin] of [
    [AGENT_AGY_MANIFEST, agentAgyHostPlugin],
    [AGENT_CLAUDE_MANIFEST, agentClaudeHostPlugin],
    [AGENT_CODEX_MANIFEST, agentCodexHostPlugin],
  ] as const) {
    const id = manifest.id;
    config.registerPluginSchema(id, manifest.configSchema);
    const get = () => config.getPluginConfig(id);
    const allow = (name: string, fn: Handler) => {
      methods.set(name, (p, caller) => {
        if (!config.isPluginEnabled(id, manifest.defaultEnabled)) throw new Error('하네스가 비활성화되어 있어.');
        if (name === id + ':prompt.send') {
          if (!p?.isSubagent && typeof p?.tabSessionId === 'string') {
            const prefKey = String(p?.projectId || p?.cwd || 'default');
            const pref = workflowStore.getProjectPref(prefKey);
            const wfId = typeof p?.workflowId === 'string' && p.workflowId ? p.workflowId : pref.workflowId;
            const orchMode = typeof p?.orchestrationMode === 'string' && p.orchestrationMode ? p.orchestrationMode : pref.orchestrationMode;
            const allAgents = workflowStore.listAgents();
            const availableSubagents = allAgents.filter((a) => a.kind === 'subagent' && a.enabled && a.harnessId && a.model);
            const exploreAgent = allAgents.find((a) => a.id === 'explore');
            const exploreAvailable = Boolean(exploreAgent?.enabled && exploreAgent.harnessId && exploreAgent.model);
            const systemPromptAppend = composeLeadWorkflowPrompt({
              workflow: workflowStore.getWorkflow(wfId) || workflowStore.getWorkflow('default'),
              leadAgent: allAgents.find((a) => a.kind === 'lead') || null,
              orchestrationMode: orchMode,
              availableSubagents,
              exploreAvailable,
            });
            const mcpCred = crewMcp.getPort() > 0
              ? crewMcp.issueSessionToken({
                  parentSessionId: p.tabSessionId,
                  parentAdapterId: id,
                  cwd: typeof p.cwd === 'string' ? p.cwd : process.cwd(),
                  projectId: typeof p.projectId === 'string' ? p.projectId : undefined,
                  permissionMode: (typeof p.mode === 'string' ? p.mode : 'accept-edits') as ChatMode,
                  exploreAvailable,
                })
              : null;
            orchestrator.registerLeadTurn({
              tabSessionId: p.tabSessionId,
              adapterId: id,
              conversationId: typeof p.externalSessionId === 'string' ? p.externalSessionId : (typeof p.agyConversationId === 'string' ? p.agyConversationId : undefined),
              cwd: typeof p.cwd === 'string' ? p.cwd : process.cwd(),
              model: typeof p.model === 'string' ? p.model : 'default',
              effort: typeof p.effort === 'string' ? p.effort : 'default',
              mode: (typeof p.mode === 'string' ? p.mode : 'accept-edits') as ChatMode,
            });
            const enriched = {
              ...p,
              systemPromptAppend,
              ...(mcpCred ? { crewMcpUrl: mcpCred.url, crewMcpToken: mcpCred.token, crewMcpBridgePath: mcpCred.bridgePath } : {}),
            };
            return turns.invoke(fn, id, enriched, caller);
          }
          return turns.invoke(fn, id, p, caller);
        }
        if (name === id + ':sessions.load' && typeof p?.conversationId === 'string') {
          let indexedPath: string | undefined;
          try { indexedPath = projects.sessionPath(id, p.conversationId); } catch { /* Native loading still works without the index. */ }
          const cacheKey = `${id}:${p.conversationId}`;
          const limit = typeof p?.limit === 'number' ? p.limit : undefined;
          const beforeIndex = typeof p?.beforeIndex === 'number' ? p.beforeIndex : undefined;
          return transcriptCache.load(cacheKey, indexedPath, async () => {
            const result = await Promise.resolve(fn({ ...p, indexedPath }, caller));
            const title = getCrewTitle(id, p.conversationId);
            const loaded = result as AgentLoadedSession | undefined;
            if (!loaded || !Array.isArray(loaded.messages)) return result as AgentLoadedSession;
            const messages = title === undefined ? loaded.messages : hideCrewTitleInHistory(loaded.messages, title);
            return title === undefined && messages === loaded.messages ? loaded : { ...loaded, ...(title === undefined ? {} : { crewTitle: title }), messages };
          }).then((loaded) => (loaded && Array.isArray(loaded.messages) ? applyTranscriptWindow(loaded, { limit, beforeIndex }) : loaded));
        }
        return fn(p, caller);
      });
      return () => { methods.delete(name); };
    };
    const ctx = {
      pluginId: id, manifest,
      config: { get, getKey: (key: string) => get()[key] },
      bus: { publish: (topic: string, payload: unknown) => {
        if (topic === 'agent:event' && payload && typeof payload === 'object' && orchestrator.handleAdapterEvent(payload as AgentEvent)) {
          return;
        }
        if (topic !== 'agent-agy:assets.updated' || !management.isChanging()) turns.emit(topic, payload);
      } },
      rpc: { handle: allow, onNotify: allow },
      scope: { onDispose: (fn: Disposer) => { disposers.push(fn); return () => {}; } },
      services: { provide: (service: string, value: AgentAdapterHostService) => {
        if (service === 'agent-adapter' && value.id === id) projectHistoryProviders.set(id, value);
        return () => { if (projectHistoryProviders.get(id) === value) projectHistoryProviders.delete(id); };
      } },
      host: { appVersion: runningVersion, onWindowFocus: () => () => {}, registerRuntimeAssetProvider: management.register },
    } as unknown as DeskHostContext;
    await (plugin as HostPluginModule).activate(ctx);
  }

  methods.set('daemon:agent-settings', () => Object.fromEntries(agentManifests.map(({ id }) =>
    [id, agentConfig(id, config.getPluginConfig(id))])));
  const readAgentState = () => Object.fromEntries(agentManifests.map(({ id, defaultEnabled }) => [id, {
    enabled: config.isPluginEnabled(id, defaultEnabled),
    config: agentConfig(id, config.getPluginConfig(id)),
  }]));
  let previousAgentState = readAgentState();
  disposers.push(config.onDocumentChange(() => {
    const next = readAgentState();
    const changedIds = Object.keys(next).filter((id) => JSON.stringify(next[id]) !== JSON.stringify(previousAgentState[id]));
    if (!changedIds.length) return;
    previousAgentState = next;
    publish('agent:state.changed', { changedIds });
  }));
  methods.set('daemon:agent-state', readAgentState);
  methods.set('daemon:agent-state.enable', async ({ pluginId, enabled }) => {
    if (!isAgentSetting(pluginId) || typeof enabled !== 'boolean') throw new Error('잘못된 하네스 활성 설정이야.');
    await config.setPluginEnabled(pluginId, enabled);
    return readAgentState();
  });
  methods.set('daemon:agent-accounts', async ({ pluginId }) => {
    if (!isAgentSetting(pluginId)) throw new Error('알 수 없는 하네스야.');
    const profiles = serverAccountProfiles(pluginId, config.getPluginConfig(pluginId));
    const handler = methods.get(pluginId + ':runtime.info');
    let info: (AgentRuntimeInfo & { agyCliVersion?: string }) | undefined;
    try { info = await handler?.(undefined, localIpcCaller) as typeof info; } catch { /* disabled */ }
    return { profiles: profiles.map(({ root: _root, ...item }) => item),
      supported: Boolean(accountField(pluginId)), email: info?.email || null, planTier: info?.planTier || null,
      installed: info ? (info.agyCliVersion ?? info.cliVersion) !== '미설치' : null };
  });
  methods.set('daemon:agent-accounts.select', async ({ pluginId, profileId }) => {
    const field = accountField(pluginId);
    if (!field || typeof profileId !== 'string') throw new Error('이 하네스는 서버 계정 전환을 지원하지 않아.');
    const item = serverAccountProfiles(pluginId, config.getPluginConfig(pluginId)).find(({ id }) => id === profileId);
    if (!item) throw new Error('서버에 등록되지 않은 계정 프로필이야.');
    if (!item.active) await config.updatePluginConfig(pluginId, { [field]: item.root });
    return readAgentState();
  });
  methods.set('daemon:agent-settings.update', async ({ pluginId, patch }) => {
    if (!isAgentSetting(pluginId) || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('이 설정은 데몬에서 변경할 수 없어.');
    }
    if (accountField(pluginId) && Object.hasOwn(patch, accountField(pluginId)!)) {
      throw new Error('계정은 서버에 등록한 프로필 목록에서 선택해 줘.');
    }
    const validated = agentConfig(pluginId, patch);
    if (Object.keys(validated).length !== Object.keys(patch || {}).length) {
      throw new Error('하네스 설정 값이 올바르지 않아.');
    }
    return agentConfig(pluginId, await config.updatePluginConfig(pluginId, validated));
  });

  installRemoteWorkspace(methods, publish);
  const shells = new Map<string, { pty: IPty; replay: string; offset: number; cwd: string; shellId: string }>();
  const terminalList = () => [...shells].map(([terminalId, { cwd, shellId }]) => ({ terminalId, cwd, shellId }));
  const inventoryChanged = () => publish('terminal:inventory', {});
  methods.set('pane-terminal:list', terminalList);
  methods.set('pane-terminal:shells', () => availableShells().map(({ id, label }) => ({ id, label })));
  methods.set('pane-terminal:ports', listListeningPorts);
  methods.set('pane-webview:server-preview', (p) => serverPreview(p?.url));
  methods.set('pane-chat:translateThinking', (p) =>
    translateThinkingToKorean(typeof p?.text === 'string' ? p.text : '')
  );
  const size = (v: unknown, fallback: number) => typeof v === 'number' && Number.isFinite(v)
    ? Math.max(2, Math.min(500, Math.floor(v))) : fallback;
  methods.set('pane-terminal:create', ({ terminalId, cwd, cols, rows, shellId, attachOnly, projectId }) => {
    if (typeof terminalId !== 'string' || !terminalId || terminalId.length > 128) throw new Error('Invalid terminal id');
    const existing = shells.get(terminalId);
    if (existing) return { ok: true, replay: existing.replay, offset: existing.offset, shellId: existing.shellId };
    if (attachOnly === true) return { ok: false, missing: true };
    if (shells.size >= 16) throw new Error('Too many terminals');
    if (process.platform !== 'win32') throw new Error('이 터미널 데몬은 Windows용이야.');
    const shell = selectShell(shellId);
    const directory = projectId === undefined
      ? requireServerPath(cwd || os.homedir(), 'directory')
      : requireServerProjectPath(projectId, cwd, 'directory');
    const pty = (require('node-pty') as typeof import('node-pty')).spawn(shell.executable, shell.args, {
      cwd: directory, name: 'xterm-256color', cols: size(cols, 80), rows: size(rows, 24),
      env: process.env,
    });
    const entry = { pty, replay: '', offset: 0, cwd: directory, shellId: shell.id };
    shells.set(terminalId, entry);
    pty.onData((data) => {
      if (shells.get(terminalId) !== entry) return;
      entry.replay = (entry.replay + data).slice(-128_000);
      entry.offset += data.length;
      publish('terminal:event', { terminalId, type: 'data', data, offset: entry.offset });
    });
    pty.onExit(({ exitCode }) => {
      if (shells.get(terminalId) !== entry) return;
      shells.delete(terminalId);
      publish('terminal:event', { terminalId, type: 'exit', exitCode });
      inventoryChanged();
    });
    inventoryChanged();
    return { ok: true, offset: 0, shellId: shell.id };
  });
  methods.set('pane-terminal:write', ({ terminalId, data }) => {
    if (typeof data !== 'string' || data.length > 65536) throw new Error('Invalid terminal input');
    shells.get(terminalId)?.pty.write(data);
  });
  methods.set('pane-terminal:resize', ({ terminalId, cols, rows }) => {
    shells.get(terminalId)?.pty.resize(size(cols, 80), size(rows, 24));
  });
  methods.set('pane-terminal:kill', ({ terminalId }) => {
    const entry = shells.get(terminalId);
    if (!entry) return false;
    shells.delete(terminalId);
    entry.pty.kill();
    publish('terminal:event', { terminalId, type: 'exit', exitCode: 0 });
    inventoryChanged();
    return true;
  });
  methods.set('daemon:management.get', management.get);
  methods.set('daemon:management.agy-plugin-set', management.setAgyPluginEnabled);
  methods.set('daemon:status', () => ({ pid: process.pid, protocol: 1, agentSettings: true, agentState: true, management: true, projectSessions: true, platform: process.platform, home: os.homedir() }));

  return {
    closeCaller(id: string) {
      for (const close of connectionDisposers) { try { close(id); } catch {} }
    },
    async invoke(method: string, payload: unknown, caller: RuntimeCaller = localIpcCaller) {
      const handler = methods.get(method);
      if (!handler) throw new Error('Unsupported daemon method');
      return handler(caller.trustedLocal ? payload : validateWorkspaceRequest(method, payload), caller);
    },
    async dispose() {
      for (const entry of shells.values()) { try { entry.pty.kill(); } catch {} }
      shells.clear();
      for (const close of disposers.reverse()) { try { await close(); } catch {} }
    },
  };
}
