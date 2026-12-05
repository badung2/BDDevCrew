import os from 'node:os';

const userErrors = {
  HARNESS_DISABLED: '하네스가 비활성화되어 있습니다.',
  METHOD_NOT_REGISTERED: 'Unsupported daemon method',
  BOT_HOME_UNAVAILABLE: 'Bot is missing or disabled',
  BOT_HOME_HARNESS_MISMATCH: 'Bot is assigned to another harness',
  BOT_HOME_ACTIVE: 'Cancel the active bot turn before starting a new session',
} as const;

export class DaemonUserError extends Error {
  constructor(readonly code: keyof typeof userErrors) {
    super(userErrors[code]);
    this.name = 'DaemonUserError';
  }
}
import { randomUUID } from 'node:crypto';
import { composeBotSystemPrompt, createBotStore, registerBotRpc } from './bots';
import { createBotScheduler, type BotScheduler } from './botScheduler';
import { BOT_BUS, botIdFromHomeSession } from '../src/shared/botProtocol';
import { applyTranscriptWindow, createTranscriptLoadCache } from './transcriptWindow';
import { createWorkflowStore, registerWorkflowRpc } from './workflows';
import { createCrewPluginStore, registerCrewPluginRpc, resolveCrewPluginsForAgent, resolveCrewPluginsForLead } from './crewPlugins';
import { composeLeadWorkflowPrompt } from './workflowSeeds';
import { resolveActiveCommandGuard } from '../src/shared/commandGuard';
import { createCrewMcpServer } from './crewMcpServer';
import { createLeadNotificationRoutes, createSubagentOrchestrator } from './subagentOrchestrator';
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

const completionNotification = Symbol('completionNotification');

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
  const botStore = createBotStore();
  disposers.push(() => botStore.close());
  let botScheduler: BotScheduler | undefined;
  const publishBotState = () => publish(BOT_BUS.CHANGED, botStore.getStateSnapshot());
  const leadTurnSettings = new Map<string, { workflowId: string; orchestrationMode: string }>();
  type BotHomeBinding = {
    botId: string; tabSessionId: string; adapterId: string; bridgeTabId: string; startedAt: number; active: boolean;
  };
  const botHomes = new Map<string, BotHomeBinding>();
  const bridgeBotHomes = new Map<string, BotHomeBinding>();
  const crewPluginStore = createCrewPluginStore();
  registerCrewPluginRpc((method, handler) => methods.set(method, handler), crewPluginStore);
  disposers.push(() => crewPluginStore.close());
  const workflowStore = createWorkflowStore();
  workflowStore.markInterruptedRunsOnBoot();
  registerWorkflowRpc((method, handler) => methods.set(method, handler), publish, workflowStore);
  disposers.push(() => workflowStore.close());
  let deleteSubagentParent: ((adapterId: string, conversationId: string) => void) | undefined;
  const projects = registerProjects((method, handler) => methods.set(method, handler), {
    seed: () => config.getPluginConfig('sidebar-workspace').projectFolders, publish,
    isExcludedSession: (adapterId, conversationId) => {
      try {
        const excluded = workflowStore.listSubagentExternalIds();
        return excluded.has(`${adapterId}:${conversationId}`) || excluded.has(conversationId);
      } catch { return false; }
    },
    onSessionRemoved: (adapterId, conversationId) => {
      try { deleteSubagentParent?.(adapterId, conversationId); } catch { /* ignore */ }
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
  const notificationRoutes = createLeadNotificationRoutes();
  disposers.push(() => notificationRoutes.clear());
  const turns = createTurnInventory(notificationRoutes.publish(publish), recordCrewTitle, (adapterId, conversationId, cwd, requestedAt, completed) => {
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
    getProjectInstructions: projects.getInstructions,
    publish,
    getAdapter: (adapterId) => projectHistoryProviders.get(adapterId),
    resolveCrewPlugins: (agent) => resolveCrewPluginsForAgent(agent, crewPluginStore),
    sendToLead: async (lead) => {
      const sendHandler = methods.get(`${lead.adapterId}:prompt.send`);
      if (!sendHandler) throw new Error('리드 하네스에 연결할 수 없습니다.');
      const route = notificationRoutes.begin(lead.adapterId, lead.tabSessionId);
      try {
        const result = await Promise.resolve(sendHandler({
          tabSessionId: lead.tabSessionId,
          externalSessionId: lead.conversationId || null,
          agyConversationId: lead.conversationId || null,
          prompt: lead.prompt,
          cwd: lead.cwd,
          model: lead.model,
          effort: lead.effort,
          mode: lead.mode,
          projectId: lead.projectId,
          workflowId: lead.workflowId,
          orchestrationMode: lead.orchestrationMode,
          [completionNotification]: true,
        }, localIpcCaller));
        if ((result as { ok?: boolean } | undefined)?.ok !== true) throw new Error('리드 완료 알림을 전달하지 못했습니다.');
        return route.accept;
      } catch (error) {
        route.reject();
        throw error;
      }
    },
  });
  deleteSubagentParent = (adapterId, conversationId) => {
    const parent = workflowStore.getLeadParent(adapterId, conversationId) ?? conversationId;
    orchestrator.deleteRunsForParent(parent);
    leadTurnSettings.delete(parent);
    crewMcp.revokeSession(parent);
  };
  orchestrator.registerRpc((method, handler) => methods.set(method, handler));
  const crewMcp = createCrewMcpServer(orchestrator.mcpHandler);
  await crewMcp.start().catch(() => undefined);
  disposers.push(() => { orchestrator.dispose(); crewMcp.close(); });
  const transcriptCache = createTranscriptLoadCache();
  disposers.push(() => transcriptCache.clear());
  const workspaceMethods: Parameters<typeof registerWorkspaceViews>[0] = new Map();
  const workspaceViews = registerWorkspaceViews(workspaceMethods, publish);
  for (const [name, handler] of workspaceMethods) methods.set(name, handler);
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
        if (!config.isPluginEnabled(id, manifest.defaultEnabled)) throw new DaemonUserError('HARNESS_DISABLED');
        if (name === id + ':prompt.send') {
          // Adapter RPCs are lead turns; subagents dispatch through getAdapter above.
          p = { ...p, isSubagent: false, ...resolveCrewPluginsForLead(crewPluginStore) };
          const botId = typeof p?.tabSessionId === 'string' ? botIdFromHomeSession(p.tabSessionId) : null;
          if (typeof p.tabSessionId === 'string') {
            const tabSessionId: string = p.tabSessionId;
            if (!p[completionNotification] && notificationRoutes.isPending(id, tabSessionId)) {
              return { ok: false, error: '완료 알림이 전달되는 중입니다.' };
            }
            let send = fn;
            let botPrompt = '';
            if (botId) {
              const bot = botStore.getBot(botId);
              if (!bot?.enabled || bot.homeSessionId !== tabSessionId) throw new DaemonUserError('BOT_HOME_UNAVAILABLE');
              if (bot.harnessId && bot.harnessId !== id) throw new DaemonUserError('BOT_HOME_HARNESS_MISMATCH');
              const now = Date.now();
              const binding = botHomes.get(tabSessionId);
              const cleared = !binding?.active && botStore.checkAndAutoClear(botId, now);
              const homeAdapterId = botStore.getHomeAdapterId(botId);
              const externalSessionId = cleared || (homeAdapterId && homeAdapterId !== id) ? null : bot.homeExternalSessionId;
              const rotate = !binding || binding.adapterId !== id || cleared
                || (!externalSessionId && (!binding.active || bot.lastActiveAt === null));
              if (binding?.active && rotate) throw new DaemonUserError('BOT_HOME_ACTIVE');
              // Null provider IDs alone do not invalidate a resident worker/thread.
              // Rotate only the internal binding; keep chat RPCs and events on the same public tab ID.
              const home = rotate ? {
                botId, tabSessionId, adapterId: id, bridgeTabId: `bot-home-bridge-${randomUUID()}`,
                startedAt: now, active: false,
              } : binding;
              if (rotate && binding && !externalSessionId) orchestrator.detachLeadTab(tabSessionId, binding.adapterId);
              p = { ...p, isSubagent: false, externalSessionId, agyConversationId: externalSessionId };
              botPrompt = composeBotSystemPrompt(bot, false);
              send = async (request, source) => {
                if (rotate) {
                  if (binding) bridgeBotHomes.delete(binding.bridgeTabId);
                  botHomes.set(tabSessionId, home);
                  bridgeBotHomes.set(home.bridgeTabId, home);
                }
                const startedAt = Math.max(now, (bot.lastActiveAt ?? 0) + 1);
                const alreadyActive = home.active;
                home.startedAt = startedAt;
                home.active = true;
                botStore.recordHomeActivity(botId, id, startedAt);
                try {
                  const result = await fn({ ...request, tabSessionId: home.bridgeTabId }, source);
                  if ((result as { ok?: boolean } | undefined)?.ok !== true && home.startedAt === startedAt) home.active = alreadyActive;
                  return result;
                } catch (error) {
                  if (home.startedAt === startedAt) home.active = alreadyActive;
                  throw error;
                } finally {
                  publishBotState();
                }
              };
            }
            const prefKey = String(p?.projectId || p?.cwd || 'default');
            const pref = workflowStore.getProjectPref(prefKey);
            const conversationId = [p.externalSessionId, p.agyConversationId].find((value) => typeof value === 'string' && value) as string | undefined;
            const parent = orchestrator.bindLeadTab(tabSessionId, id, conversationId, true);
            const wfId = typeof p?.workflowId === 'string' && p.workflowId ? p.workflowId : pref.workflowId;
            const orchMode = typeof p?.orchestrationMode === 'string' && p.orchestrationMode ? p.orchestrationMode : pref.orchestrationMode;
            const allAgents = workflowStore.listAgents();
            const availableSubagents = allAgents.filter((a) => a.kind === 'subagent' && a.enabled && a.harnessId && a.model);
            const exploreAgent = allAgents.find((a) => a.id === 'explore');
            const exploreAvailable = Boolean(exploreAgent?.enabled && exploreAgent.harnessId && exploreAgent.model);
            const workflow = workflowStore.getWorkflow(wfId) || workflowStore.getWorkflow('default');
            const projectInstructions = typeof p.projectId === 'string' ? projects.getInstructions(p.projectId) : undefined;
            const systemPromptAppend = [composeLeadWorkflowPrompt({
              workflow,
              leadAgent: allAgents.find((a) => a.kind === 'lead') || null,
              orchestrationMode: orchMode,
              concurrency: workflowStore.getOrchestrationConcurrency(),
              availableSubagents,
              exploreAvailable,
            }), botPrompt, projectInstructions?.trim() ? `[프로젝트 지침]\n${projectInstructions}` : undefined].filter(Boolean).join('\n\n');
            const nextSettings = { workflowId: wfId, orchestrationMode: orchMode };
            const previous = leadTurnSettings.get(parent);
            const changed = !p[completionNotification] && previous && (previous.workflowId !== wfId || previous.orchestrationMode !== orchMode);
            const mcpContext = {
              parentSessionId: parent,
              parentAdapterId: id,
              cwd: typeof p.cwd === 'string' ? p.cwd : process.cwd(),
              projectId: prefKey,
              permissionMode: (typeof p.mode === 'string' ? p.mode : 'accept-edits') as ChatMode,
              exploreAvailable,
            };
            const mcpCred = crewMcp.getPort() > 0 ? crewMcp.issueSessionToken(mcpContext) : null;
            const settleLeadTurn = orchestrator.registerLeadTurn({
              tabSessionId: p.tabSessionId,
              adapterId: id,
              conversationId,
              parentSessionId: parent,
              projectId: prefKey,
              projectInstructions,
              ...nextSettings,
              cwd: typeof p.cwd === 'string' ? p.cwd : process.cwd(),
              model: typeof p.model === 'string' ? p.model : 'default',
              effort: typeof p.effort === 'string' ? p.effort : 'default',
              mode: (typeof p.mode === 'string' ? p.mode : 'accept-edits') as ChatMode,
            });
            const leadGuardScope = p.mode === 'plan' ? 'read' : 'readWrite';
            const commandGuard = resolveActiveCommandGuard(workflowStore.getCommandGuard(), leadGuardScope);
            const enriched = {
              ...p,
              ...(id === AGENT_AGY_MANIFEST.id && conversationId ? { agyConversationId: conversationId } : {}),
              commandGuard,
              systemPromptAppend,
              ...(changed && typeof p.prompt === 'string' ? {
                prompt: '[작업 규칙 · 위임 모드 변경 알림]\n이전 턴의 작업 규칙과 위임 모드는 무시하고, 지금 턴부터 아래 새로운 지침으로 완전히 덮어써서 작업하세요.\n\n'
                  + systemPromptAppend + '\n\n---\n\n' + p.prompt,
              } : {}),
              ...(mcpCred ? { crewMcpUrl: mcpCred.url, crewMcpToken: mcpCred.token, crewMcpBridgePath: mcpCred.bridgePath } : {}),
            };
            return Promise.resolve(turns.invoke(send, id, enriched, caller)).then((result) => {
              const accepted = (result as { ok?: boolean } | undefined)?.ok === true;
              settleLeadTurn(accepted);
              if (accepted) leadTurnSettings.set(parent, nextSettings);
              return result;
            }, (error) => {
              settleLeadTurn(false);
              throw error;
            });
          }
          return turns.invoke(fn, id, p, caller);
        }
        if (name === id + ':sessions.load' && typeof p?.conversationId === 'string') {
          let indexedPath: string | undefined;
          try { indexedPath = projects.sessionPath(id, p.conversationId); } catch { /* Native loading still works without the index. */ }
          const cacheKey = `${id}:${p.conversationId}`;
          const limit = typeof p?.limit === 'number' ? p.limit : undefined;
          const beforeIndex = typeof p?.beforeIndex === 'number' ? p.beforeIndex : undefined;
          const load = async () => {
            const result = await Promise.resolve(fn({ ...p, indexedPath }, caller));
            const title = getCrewTitle(id, p.conversationId);
            const loaded = result as AgentLoadedSession | undefined;
            if (!loaded || !Array.isArray(loaded.messages)) return result as AgentLoadedSession;
            const messages = title === undefined ? loaded.messages : hideCrewTitleInHistory(loaded.messages, title);
            return title === undefined && messages === loaded.messages ? loaded : { ...loaded, ...(title === undefined ? {} : { crewTitle: title }), messages };
          };
          // AGY combines JSONL with the native SQLite tail. Neither input's stat
          // alone can validate the cache (including on the first load after done).
          const loaded = id === 'agent-agy'
            ? new Promise<void>((resolve) => setImmediate(resolve)).then(load)
            : transcriptCache.load(cacheKey, indexedPath, load);
          return loaded.then((result) => (result && Array.isArray(result.messages) ? applyTranscriptWindow(result, { limit, beforeIndex }) : result));
        }
        if (typeof p?.tabSessionId === 'string') {
          if (name === id + ':sessions.unwatch') orchestrator.detachLeadTab(p.tabSessionId, id);
          if (name === id + ':sessions.watch' && typeof p.conversationId === 'string' && p.conversationId) {
            orchestrator.bindLeadTab(p.tabSessionId, id, p.conversationId);
          }
        }
        const home = typeof p?.tabSessionId === 'string' ? botHomes.get(p.tabSessionId) : undefined;
        return fn(home?.adapterId === id ? { ...p, tabSessionId: home.bridgeTabId } : p, caller);
      });
      return () => { methods.delete(name); };
    };
    const ctx = {
      pluginId: id, manifest,
      config: { get, getKey: (key: string) => get()[key] },
      bus: { publish: (topic: string, payload: unknown) => {
        if ((topic === 'agent:event' || topic === `${id}:event`) && payload && typeof payload === 'object') {
          let event = payload as AgentEvent;
          if (!event.adapterId && 'tabSessionId' in event) {
            event = { ...event, adapterId: id };
            payload = event;
          }
          if ('tabSessionId' in event && event.tabSessionId?.startsWith('botrun-')) {
            if (topic === 'agent:event') botScheduler?.handleAdapterEvent(event);
            return;
          }
          if ('tabSessionId' in event && event.tabSessionId?.startsWith('bot-home-bridge-')) {
            const home = bridgeBotHomes.get(event.tabSessionId);
            if (!home || home.adapterId !== id) return;
            if (topic === 'agent:event' && home.active) {
              if (event.type === 'session_init' && botStore.recordHomeSession(home.botId, event.agyConversationId, home.startedAt)) {
                publishBotState();
              } else if (event.type === 'done') {
                home.active = false;
                if (botStore.recordHomeCompletion(home.botId, home.startedAt, Date.now())) publishBotState();
              }
            }
            event = { ...event, tabSessionId: home.tabSessionId };
            payload = event;
          }
          // Both the adapter-specific and shared completion events need the same guard.
          if (event.type === 'done') payload = event = orchestrator.annotateDone(event);
          // Commit the accepted notification before replaying early reply events.
          if ('tabSessionId' in event && event.tabSessionId
            && event.type !== 'auth_required' && event.type !== 'auth_cleared'
            && notificationRoutes.buffer(id, event.tabSessionId, () => {
              if (topic !== 'agent:event' || !orchestrator.handleAdapterEvent(event)) turns.emit(topic, event);
            })) return;
          if (topic === 'agent:event' && orchestrator.handleAdapterEvent(event)) return;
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

  botScheduler = createBotScheduler({
    store: botStore, publish,
    getCommandGuard: () => workflowStore.getCommandGuard(),
    getAdapter: (harnessId) => {
      const manifest = harnessId ? agentManifests.find(({ id }) => id === harnessId)
        : agentManifests.find(({ id, defaultEnabled }) => projectHistoryProviders.has(id) && config.isPluginEnabled(id, defaultEnabled));
      return manifest && config.isPluginEnabled(manifest.id, manifest.defaultEnabled)
        ? projectHistoryProviders.get(manifest.id) : undefined;
    },
    resolveCwd: (cwd) => requireServerPath(cwd || os.homedir(), 'directory'),
  });
  const scheduler = botScheduler;
  disposers.push(() => scheduler.dispose());
  registerBotRpc((method, handler) => methods.set(method, handler), publish, botStore, scheduler);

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
    if (!field || typeof profileId !== 'string') throw new Error('이 하네스는 서버 계정 전환을 지원하지 않습니다.');
    const item = serverAccountProfiles(pluginId, config.getPluginConfig(pluginId)).find(({ id }) => id === profileId);
    if (!item) throw new Error('서버에 등록되지 않은 계정 프로필이야.');
    if (!item.active) await config.updatePluginConfig(pluginId, { [field]: item.root });
    return readAgentState();
  });
  methods.set('daemon:agent-settings.update', async ({ pluginId, patch }) => {
    if (!isAgentSetting(pluginId) || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('이 설정은 데몬에서 변경할 수 없습니다.');
    }
    if (accountField(pluginId) && Object.hasOwn(patch, accountField(pluginId)!)) {
      throw new Error('계정은 서버에 등록한 프로필 목록에서 선택해 주세요.');
    }
    const validated = agentConfig(pluginId, patch);
    if (Object.keys(validated).length !== Object.keys(patch || {}).length) {
      throw new Error('하네스 설정 값이 올바르지 않습니다.');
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
    hasMethod: (method: string) => methods.has(method),
    closeCaller(id: string) {
      for (const close of connectionDisposers) { try { close(id); } catch {} }
    },
    async invoke(method: string, payload: unknown, caller: RuntimeCaller = localIpcCaller, onExecute?: () => void) {
      const handler = methods.get(method);
      if (!handler) throw new DaemonUserError('METHOD_NOT_REGISTERED');
      const params = caller.trustedLocal ? payload : validateWorkspaceRequest(method, payload);
      onExecute?.();
      return handler(params, caller);
    },
    async dispose() {
      for (const entry of shells.values()) { try { entry.pty.kill(); } catch {} }
      shells.clear();
      for (const close of disposers.reverse()) { try { await close(); } catch {} }
    },
  };
}
