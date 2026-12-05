import { startRemoteSessionReconciliation } from './remoteSessionReconciliation';
import React from 'react';
import { LoaderCircle, MessageSquare, Shield } from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  useLayoutStore,
  usePluginConfigStore,
  type ClientPluginModule,
  type DeskClientContext,
  type PaneComponentProps,
  type PaneTabRecord,
  type SplitDir,
} from '../../kernel/client';
import {
  AGENT_BUS,
  agentRpc,
  type AgentLoadedSession,
  type AgentQuotaBusPayload,
  type ClientAgentAdapterDescriptor,
} from '../../shared/agentProtocol';
import type { AgentEvent, ChatMode, SessionSummary } from '../../shared/types';
import { projectSessionKey } from '../../shared/projectProtocol';
import { sessionHasUnread, useSessionReadState, useWindowForeground } from '../../shared/sessionReadState';
import { ChatPaneView } from './ChatPaneView';
import { canValidateModelDefaults, rememberModel, resolveNewChatModel } from './modelDefaults';
import { useChatSessionStore, type ChatTabState } from './chatStore';
import { PANE_CHAT_MANIFEST, type PaneChatConfig } from './manifest';
import { CommandGuardSettingsPanel } from '../workflow/CommandGuardSettingsPanel';

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function getDefaultCwd(ctx: DeskClientContext<PaneChatConfig>): string {
  if (window.deskKernel?.env.workspaceHostId) return window.deskKernel.env.homeDir || '/';
  const configured = ctx.config.get().defaultCwd;
  if (configured) return configured;
  return window.deskKernel?.env.homeDir || '/';
}

function getAdapterDefaults(adapterId: string): {
  defaultModel?: string;
  defaultEffort?: string;
  localPermission?: ChatMode;
} {
  return (usePluginConfigStore.getState().configsByPlugin[adapterId] || {}) as {
    defaultModel?: string;
    defaultEffort?: string;
    localPermission?: ChatMode;
  };
}

function normalizeChatState(raw: Record<string, unknown>, ctx: DeskClientContext<PaneChatConfig>): ChatTabState {
  const adapterId =
    typeof raw.adapterId === 'string' && raw.adapterId ? raw.adapterId : BUILTIN_PLUGIN_IDS.AGENT_AGY;
  const adapterCfg = getAdapterDefaults(adapterId);
  const modeRaw = (raw.mode as ChatMode | undefined) || adapterCfg.localPermission || 'turbo';
  const validModes: readonly ChatMode[] = ['turbo', 'auto', 'accept-edits', 'plan', 'strict'];
  const mode: ChatMode = validModes.includes(modeRaw) ? modeRaw : 'turbo';
  const externalSessionId =
    typeof raw.externalSessionId === 'string'
      ? raw.externalSessionId
      : typeof raw.agyConversationId === 'string'
        ? raw.agyConversationId
        : null;
  const initialPrompt =
    typeof raw.initialPrompt === 'string'
      ? raw.initialPrompt
      : typeof raw.prefillPrompt === 'string'
        ? raw.prefillPrompt
        : typeof raw.prompt === 'string'
          ? raw.prompt
          : undefined;
  const addDirs = Array.isArray(raw.addDirs)
    ? raw.addDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
    : undefined;

  const model = typeof raw.model === 'string' && raw.model ? raw.model : adapterCfg.defaultModel || 'default';
  const modelHasEmbeddedTier = adapterId !== BUILTIN_PLUGIN_IDS.AGENT_CLAUDE && /-(low|medium|high|xhigh|max)$/i.test(model);
  const effort = typeof raw.effort === 'string' && raw.effort
    ? raw.effort
    : modelHasEmbeddedTier || adapterId === BUILTIN_PLUGIN_IDS.AGENT_CLAUDE
      ? 'default' : adapterCfg.defaultEffort || 'default';

  return {
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : uid('sess'),
    adapterId,
    externalSessionId,
    agyConversationId: externalSessionId,
    cwd: typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : getDefaultCwd(ctx),
    addDirs: addDirs && addDirs.length > 0 ? addDirs : undefined,
    projectLabel: typeof raw.projectLabel === 'string' ? raw.projectLabel : undefined,
    projectOwnerKey: typeof raw.projectOwnerKey === 'string' ? raw.projectOwnerKey : undefined,
    model,
    effort,
    mode,
    source: raw.source === 'cli' || raw.source === 'app' || raw.source === 'new' ? raw.source : 'new',
    initialPrompt,
    ...(raw.pendingModelDefaults === true ? { pendingModelDefaults: true } : {}),
    ...(raw.crewTitleManaged === true ? { crewTitleManaged: true as const } : {}),
  };
}

export const paneChatClientPlugin: ClientPluginModule<PaneChatConfig> = {
  activate(ctx: DeskClientContext<PaneChatConfig>) {
    const store = useChatSessionStore.getState();

    store.setCallbacks({
      invokeRpc: (method, payload) => {
        // This boundary sees actual sends, including queued prompts and auth retries.
        const adapter = useChatSessionStore.getState().availableAdapters.find(a => method === agentRpc(a.id, 'prompt.send'));
        if (adapter && payload && typeof payload === 'object' && 'model' in payload && 'effort' in payload &&
            typeof payload.model === 'string' && typeof payload.effort === 'string') {
          rememberModel(adapter.id, { model: payload.model, effort: payload.effort });
        }
        return ctx.rpc.invoke(method, payload);
      },
      getPendingMessageMode: () => ctx.config.get().pendingMessageMode || 'queue',
      getA2uiEnabled: () => ctx.config.get().a2uiEnabled === true,
      updateTabStateBySession: (tabSessionId, patch) => {
        const s = useLayoutStore.getState();
        for (const grp of Object.values(s.groups)) {
          const t = grp.tabs.find((x) => x.paneType === 'chat' && (x.state as ChatTabState)?.sessionId === tabSessionId);
          if (t) {
            s.updateTabState(grp.id, t.id, patch);
            break;
          }
        }
      },
      updateTabTitleBySession: (tabSessionId, title) => {
        const s = useLayoutStore.getState();
        for (const grp of Object.values(s.groups)) {
          const t = grp.tabs.find((x) => x.paneType === 'chat' && (x.state as ChatTabState)?.sessionId === tabSessionId);
          if (t) {
            const clean = title.trim();
            if (clean) {
              const shortTitle = clean.length > 32 ? clean.slice(0, 32) + '…' : clean;
              s.updateTabMeta(grp.id, t.id, { title: shortTitle });
            }
            break;
          }
        }
      },
      findTabBySessionId: (tabSessionId) => {
        const s = useLayoutStore.getState();
        for (const grp of Object.values(s.groups)) {
          const t = grp.tabs.find((x) => x.paneType === 'chat' && (x.state as ChatTabState)?.sessionId === tabSessionId);
          if (t) {
            return { groupId: grp.id, tabId: t.id, state: t.state as ChatTabState };
          }
        }
        return null;
      },
    });
    ctx.scope.onDispose(() => {
      useChatSessionStore.getState().setCallbacks(null);
    }, 'pane-chat:store-callbacks');

    startRemoteSessionReconciliation(ctx);

    // Reactively sync all active agent-adapter plugins (`agent-agy`, `agent-claude`, `agent-codex`, ...)
    const syncAdapters = () => {
      const list = ctx.services
        .getAll<ClientAgentAdapterDescriptor>('agent-adapter')
        .map((e) => e.impl)
        .filter((d): d is ClientAgentAdapterDescriptor => Boolean(d && d.id));
      const order: Record<string, number> = {
        'agent-agy': 1,
        'agent-claude': 2,
        'agent-codex': 3,
      };
      list.sort((a, b) => (order[a.id] ?? 99) - (order[b.id] ?? 99));
      useChatSessionStore.getState().setAvailableAdapters(list);
      return list;
    };

    syncAdapters();
    ctx.services.whenAvailable<ClientAgentAdapterDescriptor>('agent-adapter', (desc) => {
      syncAdapters();
      if (desc?.id) {
        void useChatSessionStore.getState().refreshAccountQuota(false, desc.id);
        void useChatSessionStore.getState().refreshModels(false, desc.id);
      }
      return () => {
        syncAdapters();
      };
    });

    // Unified cross-adapter Event Bus subscription (`agent:event` + `agent:quota.updated`)
    ctx.bus.subscribe<AgentEvent>(AGENT_BUS.EVENT, (env) => {
      if (env.payload) {
        useChatSessionStore.getState().handleAgentEvent(env.payload);
      }
    });
    ctx.bus.subscribe<AgentQuotaBusPayload>(AGENT_BUS.QUOTA_UPDATED, (env) => {
      if (env.payload?.snapshot) {
        useChatSessionStore.getState().setAccountQuota(env.payload.snapshot, env.payload.adapterId);
      }
    });
    ctx.bus.subscribe<{ changedIds?: string[] }>('agent:state.changed', (env) => {
      const store = useChatSessionStore.getState();
      for (const adapter of store.availableAdapters) {
        if (env.payload?.changedIds && !env.payload.changedIds.includes(adapter.id)) continue;
        store.invalidateAdapterCatalog(adapter.id);
        void store.refreshModels(false, adapter.id);
        void store.refreshAccountQuota(true, adapter.id);
      }
    });

    // Provide lightweight telemetry service for decoupled widgets (`hud-token-bar`, etc.)
    ctx.services.provide('chat:telemetry', {
      useChatSessionStore,
      refreshQuota: (force?: boolean, adapterId?: string) =>
        useChatSessionStore.getState().refreshAccountQuota(force, adapterId),
      sendPromptToTab: (groupId: string, tabId: string, state: ChatTabState, prompt: string) =>
        useChatSessionStore.getState().sendPrompt(groupId, tabId, state, prompt),
    });

    const BoundChatPane: React.FC<PaneComponentProps<ChatTabState>> = (props) => (
      <ChatPaneView {...props} ctx={ctx} />
    );

    const ChatTabBadge: React.FC<{ tab: PaneTabRecord<ChatTabState>; active: boolean }> = ({ tab, active }) => {
      const { sessionId, adapterId, externalSessionId, agyConversationId } = tab.state;
      const running = useChatSessionStore((s) => Boolean(s.runningSessions[sessionId]));
      const lastReply = useChatSessionStore((s) => {
        const messages = s.messagesBySession[sessionId];
        for (let index = (messages?.length ?? 0) - 1; index >= 0; index--) {
          if (messages[index].role === 'assistant') return messages[index];
        }
      });
      const pending = running || lastReply?.streaming === true;
      const responseAt = !pending && lastReply ? lastReply.endedAt ?? lastReply.createdAt : undefined;
      const key = projectSessionKey(adapterId, externalSessionId ?? agyConversationId ?? sessionId);
      const { state, markRead } = useSessionReadState(window.deskKernel?.env.workspaceHostId ?? 'local');
      const foreground = useWindowForeground();
      const visible = active && foreground;
      React.useEffect(() => {
        if (visible) markRead(key, responseAt);
      }, [visible, key, responseAt, markRead]);
      const unread = !visible && sessionHasUnread(responseAt, state.baseline, state.read[key]);
      const label = pending ? '응답 생성 중' : unread ? '읽지 않은 완료 응답' : responseAt ? '읽은 완료 응답' : '대기 중';
      return (
        <span className="grid size-3 shrink-0 place-items-center" role="img" aria-label={label} title={label}>
          {pending ? (
            <LoaderCircle size={12} className="motion-safe:animate-spin" style={{ color: 'var(--accent-fg)' }} aria-hidden />
          ) : (
            <span className="size-2 rounded-full" style={{ background: unread ? 'var(--danger)' : 'var(--muted)' }} />
          )}
        </span>
      );
    };

    ctx.panes.registerType<ChatTabState>({
      type: 'chat',
      label: '새 채팅 (반중력·Claude·Codex)',
      description: '반중력 · Claude Code · Codex 멀티 엔진 대화',
      icon: MessageSquare,
      accentColor: '#3b82f6',
      shortcut: '⌘N',
      keepAlive: 'group',
      showInLauncher: true,
      showInOmnibox: true,
      order: 10,
      createDefaultState: (init) => {
        const state = normalizeChatState(init?.projectLabel ? (init || {}) : { ...init, projectOwnerKey: undefined }, ctx);
        if (!init?.model && !init?.effort && !init?.sessionId && !state.externalSessionId && state.source === 'new') {
          const chat = useChatSessionStore.getState();
          const canValidate = canValidateModelDefaults(chat.modelCatalogByAdapter[state.adapterId]);
          const selection = resolveNewChatModel(state.adapterId, chat.availableModelsByAdapter[state.adapterId] ?? [], state, canValidate);
          Object.assign(state, selection ?? { model: 'default', effort: 'default' }, {
            pendingModelDefaults: !selection || !canValidate,
          });
        }
        const title = typeof init?.title === 'string' && init.title ? init.title : '새 채팅';
        return { title, state };
      },
      duplicateState: (src) => {
        const s = src.state;
        const next = normalizeChatState(
          {
            cwd: s.cwd,
            projectLabel: s.projectLabel,
            projectOwnerKey: s.projectOwnerKey,
            addDirs: s.addDirs,
            model: s.model,
            effort: s.effort,
            mode: s.mode,
            adapterId: s.adapterId,
          },
          ctx
        );
        return { title: '새 채팅', state: next };
      },
      migrateState: (raw) => normalizeChatState(raw, ctx),
      matchOmnibox: (query) => {
        const q = query.trim().toLowerCase();
        if (q === 'claude' || q === '클로드') {
          return { score: 110, label: '새 채팅 (Claude Code)', init: { adapterId: 'agent-claude' } };
        }
        if (q === 'codex' || q === 'gpt' || q === 'openai') {
          return { score: 110, label: '새 채팅 (Codex CLI)', init: { adapterId: 'agent-codex' } };
        }
        if (q === 'chat' || q === '채팅' || q === 'agy' || q === '반중력') {
          return { score: 100, label: '새 채팅 (반중력)', init: { adapterId: 'agent-agy' } };
        }
        return null;
      },
      beforeClose: async (tab) => {
        const sid = tab.state?.sessionId;
        if (!sid) return true;
        const isBusy = Boolean(useChatSessionStore.getState().runningSessions[sid]);
        if (isBusy && ctx.config.get().confirmCloseRunning !== false) {
          return ctx.ui.confirm('응답을 생성 중인 채팅입니다. 중단하고 닫으시겠습니까?');
        }
        return true;
      },
      onTabDispose: async (tab) => {
        const sid = tab.state?.sessionId;
        if (!sid) return;
        const adapterId = tab.state?.adapterId || 'agent-agy';
        try {
          await ctx.rpc.invoke(agentRpc(adapterId, 'sessions.unwatch'), { tabSessionId: sid });
          await ctx.rpc.invoke(agentRpc(adapterId, 'prompt.cancel'), { tabSessionId: sid });
        } catch {
          // ignore if adapter disabled
        }
        useChatSessionStore.getState().cleanupSession(sid);
      },
      TabLeadingBadge: ChatTabBadge,
      Component: BoundChatPane,
    });

    ctx.commands.register({
      id: 'pane-chat:new-chat',
      title: '새 채팅 탭',
      shortcut: 'Mod+N',
      run: (args) => {
        const init = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
        ctx.workspace.openTab('chat', init);
      },
    });

    ctx.commands.register({
      id: 'pane-chat:new-claude-chat',
      title: '새 Claude Code 채팅 탭',
      run: (args) => {
        const init = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
        ctx.workspace.openTab('chat', { ...init, adapterId: BUILTIN_PLUGIN_IDS.AGENT_CLAUDE });
      },
    });

    ctx.commands.register({
      id: 'pane-chat:new-codex-chat',
      title: '새 Codex 채팅 탭',
      run: (args) => {
        const init = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
        ctx.workspace.openTab('chat', { ...init, adapterId: BUILTIN_PLUGIN_IDS.AGENT_CODEX });
      },
    });

    ctx.commands.register({
      id: 'pane-chat:send-prompt',
      title: '채팅 프롬프트 전송',
      run: async (args) => {
        const req = args as { groupId?: string; tabId?: string; prompt?: string } | undefined;
        if (!req?.prompt) return;
        const focused =
          req.groupId && req.tabId
            ? { groupId: req.groupId, tab: useLayoutStore.getState().groups[req.groupId]?.tabs.find((t) => t.id === req.tabId) }
            : ctx.workspace.getFocusedTab();
        if (!focused?.tab || focused.tab.paneType !== 'chat') return;
        await useChatSessionStore
          .getState()
          .sendPrompt(focused.groupId, focused.tab.id, focused.tab.state as ChatTabState, req.prompt);
      },
    });

    ctx.commands.register({
      id: 'pane-chat:open-session',
      title: '기존 대화 세션 열기',
      run: async (args) => {
        const req = args as { summary: SessionSummary; projectOwnerKey?: string; split?: boolean | SplitDir; targetGroupId?: string } | undefined;
        if (!req?.summary) return;
        const { summary, split = false, targetGroupId } = req;
        const adapterId = summary.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;

        const layout = useLayoutStore.getState();
        for (const grp of Object.values(layout.groups)) {
          const existing = grp.tabs.find(
            (t) =>
              t.paneType === 'chat' &&
              ((t.state as ChatTabState).adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY) === adapterId &&
              ((t.state as ChatTabState).externalSessionId === summary.conversationId ||
                (t.state as ChatTabState).agyConversationId === summary.conversationId)
          );
          if (existing) {
            layout.setActiveTab(grp.id, existing.id);
            return;
          }
        }

        const init: Record<string, unknown> = {
          title: summary.title,
          adapterId,
          externalSessionId: summary.conversationId,
          agyConversationId: summary.conversationId,
          ...(summary.cwd ? { cwd: summary.cwd } : {}),
          projectLabel: summary.projectLabel || undefined,
          projectOwnerKey: req.projectOwnerKey,
          model: summary.model || 'default',
          source: summary.source,
        };

        let openedTabId: string | null = null;
        if (split) {
          const baseGroupId = targetGroupId || layout.focusedGroupId;
          const dir: SplitDir = split === 'v' ? 'v' : 'h';
          openedTabId = layout.splitGroup(baseGroupId, dir, 'chat', init);
        } else {
          let firstLeaf = layout.layout;
          while (firstLeaf.type === 'split') firstLeaf = firstLeaf.a;
          const baseGroupId = targetGroupId || (layout.groups['grp-main'] ? 'grp-main' : firstLeaf.groupId);
          const targetGrp = layout.groups[baseGroupId] || Object.values(layout.groups)[0];
          const curActive = targetGrp?.tabs.find((t) => t.id === targetGrp.activeTabId);
          if (curActive && (curActive.paneType === 'launcher' || curActive.paneType === 'core:empty')) {
            layout.convertTab(targetGrp.id, curActive.id, 'chat', init);
            const updatedGrp = useLayoutStore.getState().groups[targetGrp.id];
            openedTabId = updatedGrp?.activeTabId || null;
          } else if (targetGrp) {
            openedTabId = layout.addTabToGroup(targetGrp.id, 'chat', init);
          }
        }

        if (openedTabId) {
          const nextState = useLayoutStore.getState();
          let sessionId: string | null = null;
          for (const grp of Object.values(nextState.groups)) {
            const tab = grp.tabs.find((t) => t.id === openedTabId);
            if (tab) {
              sessionId = (tab.state as ChatTabState).sessionId;
              break;
            }
          }
          if (sessionId) {
            try {
              const loaded = await ctx.rpc.invoke<AgentLoadedSession>(agentRpc(adapterId, 'sessions.load'), {
                conversationId: summary.conversationId,
              });
              if (loaded) {
                const chat = useChatSessionStore.getState();
                chat.hydrateSession(sessionId, loaded.messages, loaded.metrics);
                chat.applyLoadedCrewTitle(sessionId, adapterId, summary.conversationId, loaded.crewTitle);
              }
            } catch {
              // ignore
            }
          }
        }
      },
    });

    ctx.slots.register('settings.section', {
      id: 'pane-chat-settings',
      group: '일반 · 입력',
      title: '채팅 · 입력',
      description: '메시지 전송 방식, 대기열, 캐시 보호 경고, 트랜스크립트 단계 및 컬럼 너비를 구성합니다.',
      icon: MessageSquare,
      order: 10,
      schema: PANE_CHAT_MANIFEST.configSchema,
    });

    ctx.slots.register('settings.section', {
      id: 'command-guard-settings',
      group: '에이전트 · 모델',
      title: '커맨드 가드',
      description: '권한 정책(읽기 · 읽기/쓰기)별 내장 툴 허용 여부와 차단 시 출력 문구를 관리합니다.',
      icon: Shield,
      order: 26,
      Component: CommandGuardSettingsPanel,
      searchEntries: [
        {
          id: 'command-guard:policy',
          title: '커맨드 가드 · 내장 툴 권한 정책',
          description: '읽기 / 읽기·쓰기 내장 툴 허용 여부 및 차단(deny) 안내 문구',
          keywords: '커맨드 가드 command guard 내장 툴 권한 정책 읽기 쓰기 deny 차단 문구 bash edit write read glob grep webfetch websearch',
        },
      ],
    });
  },
};
