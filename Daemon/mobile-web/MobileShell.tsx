import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Check,
  Command,
  FileCode2,
  Files,
  FolderKanban,
  GitBranch,
  Globe,
  LogOut,
  MessageSquarePlus,
  MoreHorizontal,
  PanelLeft,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Settings,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { GlobalContextMenu } from '../../src/components/ContextMenu';
import {
  BUILTIN_PLUGIN_IDS,
  CORE_EMPTY_PANE_TYPE,
  CoreEmptyPane,
  DormantPanePlaceholder,
  PluginMountBoundary,
  SlotOutlet,
  bootstrapClientKernel,
  useCommandRegistry,
  useIntrospectionStore,
  useLayoutStore,
  useSlotRegistry,
  type BuiltinPluginPackage,
  type PaneTabRecord,
} from '../../src/kernel/client';
import { AGENT_CLIENT_PLUGINS } from '../../src/plugins/agent-group';
import { SHELL_CLIENT_PLUGINS } from '../../src/plugins/shell-group';
import { VISUAL_CLIENT_PLUGINS } from '../../src/plugins/visual-group';
import { useChatSessionStore, type ChatTabState } from '../../src/plugins/pane-chat/chatStore';
import { PROJECT_FILES_PANE } from '../../src/plugins/pane-project-files';
import { SessionCliIcon } from '../../src/plugins/sidebar-workspace/SessionCliIcon';
import { useContextMenuStore } from '../../src/store/contextMenuStore';
import { workspaceTabTitle } from '../../src/workspaceTitle';
import type { MobileBridgeHandle, MobileConnectionSnapshot } from './webDeskKernel';

export const ALL_MOBILE_PLUGINS: readonly BuiltinPluginPackage[] = [
  ...AGENT_CLIENT_PLUGINS,
  ...SHELL_CLIENT_PLUGINS,
  ...VISUAL_CLIENT_PLUGINS,
];

type SheetKind = 'none' | 'more' | 'new-tab' | 'tab-actions';

let bootedBridge: MobileBridgeHandle | null = null;
let bootPromise: Promise<{ dispose: () => Promise<void> }> | null = null;

function ensureMobileKernelBooted(handle: MobileBridgeHandle): Promise<{ dispose: () => Promise<void> }> {
  if (bootedBridge !== handle) {
    bootedBridge = handle;
    bootPromise = bootstrapClientKernel({
      builtins: ALL_MOBILE_PLUGINS,
      hooks: {
        showContextMenu: (x, y, items) => {
          useContextMenuStore.getState().showMenu(x, y, items);
        },
        closeContextMenu: () => {
          useContextMenuStore.getState().closeMenu();
        },
      },
    });
  }
  return bootPromise!;
}

function PaneTabIcon({ tab }: { tab: PaneTabRecord }) {
  if (tab.paneType === 'chat') {
    const adapterId = String((tab.state as ChatTabState)?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY);
    return <SessionCliIcon adapterId={adapterId} />;
  }
  const props = { size: 15, className: 'shrink-0' };
  switch (tab.paneType) {
    case 'terminal':
      return <Terminal {...props} />;
    case PROJECT_FILES_PANE:
      return <Files {...props} />;
    case 'diff':
      return <GitBranch {...props} />;
    case 'artifact':
      return <FileCode2 {...props} />;
    case 'token-band':
      return <Activity {...props} />;
    case 'webview':
      return <Globe {...props} />;
    default:
      return <FolderKanban {...props} />;
  }
}

function connectionSubtitle(conn: MobileConnectionSnapshot): string {
  switch (conn.state) {
    case 'connecting':
      return '데몬 연결 중…';
    case 'reconnecting':
      return '다시 연결 중… 탭하여 재시도';
    case 'offline':
      return '오프라인 · 탭하여 재시도';
    case 'unauthorized':
      return '인증 만료';
    default:
      return '';
  }
}

export const MobileShell: React.FC<{
  handle: MobileBridgeHandle;
  onSignOut: () => Promise<void>;
}> = ({ handle, onSignOut }) => {
  const [conn, setConn] = useState<MobileConnectionSnapshot>(() => handle.getConnection());
  const [leftOpen, setLeftOpen] = useState(false);
  const [rightOpen, setRightOpen] = useState(false);
  const [sheet, setSheet] = useState<SheetKind>('none');
  const [signingOut, setSigningOut] = useState(false);
  const [renaming, setRenaming] = useState<{ groupId: string; tabId: string; title: string } | null>(null);

  const bootPhase = useLayoutStore((s) => s.bootPhase);
  const groups = useLayoutStore((s) => s.groups);
  const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);
  const setActiveTab = useLayoutStore((s) => s.setActiveTab);
  const closeTab = useLayoutStore((s) => s.closeTab);
  const addTabToGroup = useLayoutStore((s) => s.addTabToGroup);
  const convertTab = useLayoutStore((s) => s.convertTab);
  const moveTabToGroup = useLayoutStore((s) => s.moveTabToGroup);
  const togglePinTab = useLayoutStore((s) => s.togglePinTab);
  const renameTab = useLayoutStore((s) => s.renameTab);
  const updateTabState = useLayoutStore((s) => s.updateTabState);
  const updateTabMeta = useLayoutStore((s) => s.updateTabMeta);

  const paneTypesMap = useSlotRegistry((s) => s.paneTypes);
  const toasts = useIntrospectionStore((s) => s.toasts);
  const dismissToast = useIntrospectionStore((s) => s.dismissToast);
  const pushToast = useIntrospectionStore((s) => s.pushToast);
  const chatPluginCfg = useIntrospectionStore(
    (s) => s.snapshot?.plugins.find((p) => p.id === BUILTIN_PLUGIN_IDS.PANE_CHAT)?.currentConfig
  );
  const mobileA2uiEnabled = Boolean(chatPluginCfg?.a2uiEnabled);
  const mobileTranslateThinking = Boolean(chatPluginCfg?.translateThinking);
  const toggleMobileChatCfg = (key: 'a2uiEnabled' | 'translateThinking') => {
    const nextVal = !(key === 'a2uiEnabled' ? mobileA2uiEnabled : mobileTranslateThinking);
    void handle.bridge.introspection.sendCommand({
      type: 'plugin:update-config',
      pluginId: BUILTIN_PLUGIN_IDS.PANE_CHAT,
      patch: { [key]: nextVal },
    });
  };

  const runningSessions = useChatSessionStore((s) => s.runningSessions);
  const permissionPrompts = useChatSessionStore((s) => s.permissionPrompts);
  const questionPrompts = useChatSessionStore((s) => s.questionPrompts);

  // Sync visualViewport height so soft keyboard never hides composer or header
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      document.documentElement.style.setProperty('--vvh', `${Math.round(vv.height)}px`);
    };
    sync();
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    return () => {
      vv.removeEventListener('resize', sync);
      vv.removeEventListener('scroll', sync);
    };
  }, []);

  // Subscribe to daemon WS connection state
  useEffect(() => handle.subscribeConnection(setConn), [handle]);

  // Boot the exact PC client kernel & all built-in plugins
  useEffect(() => {
    void ensureMobileKernelBooted(handle);

    const offSidebarCmd = useCommandRegistry.getState().register({
      id: 'kernel:toggle-sidebar',
      title: '프로젝트 서랍 열기/닫기',
      pluginId: 'kernel',
      shortcut: 'Mod+B',
      run: () => setLeftOpen((v) => !v),
    });
    const offCloseTabCmd = useCommandRegistry.getState().register({
      id: 'kernel:close-active-tab',
      title: '현재 탭 닫기',
      pluginId: 'kernel',
      shortcut: 'Mod+W',
      run: () => {
        const s = useLayoutStore.getState();
        const grp = s.groups[s.focusedGroupId] || Object.values(s.groups)[0];
        if (grp?.activeTabId) void s.closeTab(grp.id, grp.activeTabId);
      },
    });
    return () => {
      void offSidebarCmd();
      void offCloseTabCmd();
    };
  }, [handle]);

  // Collapse any accidental split groups into a single mobile tab group (no split-screen on mobile)
  useEffect(() => {
    const groupIds = Object.keys(groups);
    if (groupIds.length <= 1) return;
    const primaryId = groups['grp-main'] ? 'grp-main' : groupIds[0];
    const focused = groups[focusedGroupId];
    const desiredActiveId = focused && focused.id !== primaryId ? focused.activeTabId : undefined;
    for (const gid of groupIds) {
      if (gid === primaryId) continue;
      const extra = groups[gid];
      if (!extra) continue;
      for (const tab of [...extra.tabs]) {
        moveTabToGroup(gid, tab.id, primaryId);
      }
    }
    if (desiredActiveId) {
      setActiveTab(primaryId, desiredActiveId);
    }
  }, [groups, focusedGroupId, moveTabToGroup, setActiveTab]);

  const primaryGroup = groups[focusedGroupId] || groups['grp-main'] || Object.values(groups)[0];
  const tabs = primaryGroup?.tabs ?? [];
  const activeTab = tabs.find((t) => t.id === primaryGroup?.activeTabId) || tabs[0];

  // Auto-close left project drawer on mobile when user picks a session/file
  const prevSelectionSig = useRef<string>('');
  const selectionSig = activeTab
    ? `${activeTab.id}:${activeTab.paneType}:${String((activeTab.state as ChatTabState)?.externalSessionId || '')}:${String((activeTab.state as ChatTabState)?.sessionId || '')}`
    : '';
  useEffect(() => {
    if (prevSelectionSig.current && prevSelectionSig.current !== selectionSig && leftOpen) {
      setLeftOpen(false);
    }
    prevSelectionSig.current = selectionSig;
  }, [selectionSig, leftOpen]);

  // If the first boot opens on the PC Launcher pane, keep it clean or let user pick any project/tool
  const activeProjectContext = useMemo(() => {
    if (!activeTab) return { cwd: handle.bridge.env.homeDir, projectOwnerKey: undefined, projectLabel: undefined };
    const st = activeTab.state as Record<string, unknown>;
    return {
      cwd: typeof st.cwd === 'string' && st.cwd ? st.cwd : handle.bridge.env.homeDir,
      projectOwnerKey: typeof st.projectOwnerKey === 'string' ? st.projectOwnerKey : undefined,
      projectLabel: typeof st.projectLabel === 'string' ? st.projectLabel : typeof st.projectName === 'string' ? st.projectName : undefined,
    };
  }, [activeTab, handle.bridge.env.homeDir]);

  // Count other tabs waiting on user approval/question (Orca orange badge on boxed tab counter)
  const otherTabsNeedYou = useMemo(() => {
    let count = 0;
    for (const tab of tabs) {
      if (tab.id === activeTab?.id || tab.paneType !== 'chat') continue;
      const sid = (tab.state as ChatTabState)?.sessionId;
      if (sid && (permissionPrompts[sid] || questionPrompts[sid])) {
        count += 1;
      }
    }
    return count;
  }, [tabs, activeTab?.id, permissionPrompts, questionPrompts]);

  const openNewPane = (paneType: string, init?: Record<string, unknown>) => {
    if (!primaryGroup) return;
    setSheet('none');
    setRightOpen(false);
    setLeftOpen(false);
    const contextInit =
      paneType === PROJECT_FILES_PANE
        ? { cwd: activeProjectContext.cwd, projectOwnerKey: activeProjectContext.projectOwnerKey, ...init }
        : { cwd: activeProjectContext.cwd, projectOwnerKey: activeProjectContext.projectOwnerKey, projectLabel: activeProjectContext.projectLabel, ...init };
    if (activeTab?.paneType === 'launcher' || activeTab?.paneType === CORE_EMPTY_PANE_TYPE) {
      convertTab(primaryGroup.id, activeTab.id, paneType, contextInit);
    } else {
      addTabToGroup(primaryGroup.id, paneType, contextInit);
    }
  };

  const openSettings = () => {
    setSheet('none');
    setLeftOpen(false);
    setRightOpen(false);
    void useCommandRegistry.getState().execute('settings:open');
  };

  const openPalette = () => {
    setSheet('none');
    setLeftOpen(false);
    setRightOpen(false);
    void useCommandRegistry.getState().execute('palette:open');
  };

  const refreshStaticCache = async () => {
    setSheet('none');
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(
          keys.filter((k) => /^bddevcrew-mobile-static-v\d+$/.test(k)).map((k) => caches.delete(k))
        );
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.update().catch(() => {})));
      }
      location.reload();
    } catch {
      location.reload();
    }
  };

  const handleLogout = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await onSignOut();
    } finally {
      setSigningOut(false);
    }
  };

  const closeOverlays = () => {
    setLeftOpen(false);
    setRightOpen(false);
    setSheet('none');
    setRenaming(null);
  };

  const connIssue = conn.state !== 'connected';
  const titleText = activeTab ? workspaceTabTitle(activeTab) : 'BDDevCrew';
  const subtitleText = connIssue
    ? connectionSubtitle(conn)
    : activeProjectContext.projectLabel ||
      (activeProjectContext.cwd && activeProjectContext.cwd !== '/'
        ? activeProjectContext.cwd.split(/[\\/]/).filter(Boolean).pop() || location.host
        : location.host);

  return (
    <div className="orca-shell">
      {/* Backdrop for mobile drawers */}
      <div
        className={`orca-backdrop ${leftOpen || rightOpen ? 'open' : ''}`}
        onClick={() => {
          setLeftOpen(false);
          setRightOpen(false);
        }}
        aria-hidden={!leftOpen && !rightOpen}
      />

      {/* Left Project & Session Drawer (Full PC SidebarWorkspaceView) */}
      <aside
        className={`orca-drawer orca-drawer-left ${leftOpen ? 'open' : ''}`}
        aria-label="프로젝트 및 대화 목록"
      >
        <div className="orca-drawer-header">
          <div className="flex items-center gap-2.5 min-w-0">
            <img src="/mobile/icon-192.png" alt="" width={26} height={26} className="rounded-lg shrink-0" />
            <div className="min-w-0">
              <div className="text-[15px] font-bold tracking-tight leading-tight truncate">BDDevCrew</div>
              <div className="text-[11px] truncate" style={{ color: 'var(--orca-text-muted)' }}>
                {location.host} · v{conn.serverVersion}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-0.5 shrink-0">
            <button
              type="button"
              className="orca-nav-btn"
              title="새 채팅"
              aria-label="새 채팅"
              onClick={() => openNewPane('chat')}
            >
              <MessageSquarePlus size={18} />
            </button>
            <button
              type="button"
              className="orca-nav-btn orca-drawer-left-only-mobile"
              title="서랍 닫기"
              aria-label="서랍 닫기"
              onClick={() => setLeftOpen(false)}
            >
              <X size={19} />
            </button>
          </div>
        </div>

        <div className="px-2.5 pt-2 pb-1 space-y-0.5 shrink-0 border-b" style={{ borderColor: 'var(--border)' }}>
          <SlotOutlet slotId="sidebar.section" zone="top" />
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto scroll-thin px-2.5 py-2.5 flex flex-col">
          <SlotOutlet slotId="sidebar.section" zone="body" />
        </div>

        <div className="orca-drawer-footer">
          <button
            type="button"
            onClick={openSettings}
            className="inline-flex items-center gap-2 px-3 py-2 rounded-xl text-[13px] font-medium cursor-pointer"
            style={{ background: 'var(--orca-bg-raised)', color: 'var(--orca-text-primary)' }}
          >
            <Settings size={15} />
            <span>설정</span>
          </button>
          <button
            type="button"
            onClick={() => (connIssue ? handle.reconnectNow() : pushToast('데몬에 정상 연결되어 있어.', 'info'))}
            className="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-xl text-[12px] cursor-pointer"
            style={{ color: 'var(--orca-text-secondary)' }}
          >
            <span className={`orca-status-dot ${conn.state}`} />
            <span>{conn.state === 'connected' ? '연결됨' : '재연결'}</span>
          </button>
        </div>
      </aside>

      {/* Main Single-Pane Workspace Column */}
      <div className="orca-main">
        {/* Single 52px Orca Navigation Header */}
        <header className={`orca-navbar-wrap ${activeTab?.paneType === 'chat' ? 'on-chat' : ''}`}>
          <div className="orca-navbar">
            <div className="orca-navbar-side">
              <button
                type="button"
                className="orca-nav-btn orca-drawer-left-only-mobile"
                aria-label="프로젝트 목록 열기"
                onClick={() => {
                  setRightOpen(false);
                  setLeftOpen(true);
                }}
              >
                <PanelLeft size={20} strokeWidth={1.9} />
                {connIssue && <span className="orca-nav-dot" />}
              </button>
            </div>

            <button
              type="button"
              className="orca-title-btn"
              onClick={() => {
                if (connIssue) handle.reconnectNow();
                else if (activeTab) setSheet('tab-actions');
              }}
              aria-label={titleText}
            >
              <div className="orca-title-row">
                {activeTab && <PaneTabIcon tab={activeTab} />}
                <span className="orca-title-text">{titleText}</span>
              </div>
              <div className="orca-subtitle-row">
                {connIssue && <span className={`orca-status-dot ${conn.state}`} />}
                <span className="orca-subtitle-text">{subtitleText}</span>
              </div>
            </button>

            <div className="orca-navbar-side">
              <button
                type="button"
                className="orca-nav-btn"
                aria-label="더보기 메뉴"
                onClick={() => setSheet('more')}
              >
                <MoreHorizontal size={20} strokeWidth={2} />
              </button>
              <button
                type="button"
                className={`orca-nav-btn ${rightOpen ? 'is-active' : ''}`}
                aria-label={`열린 탭 ${tabs.length}개`}
                onClick={() => {
                  setLeftOpen(false);
                  setRightOpen((v) => !v);
                }}
              >
                <span className="orca-tab-count-box">{tabs.length > 99 ? '99+' : tabs.length}</span>
                {otherTabsNeedYou > 0 && (
                  <span className="orca-nav-badge">{otherTabsNeedYou > 9 ? '9+' : otherTabsNeedYou}</span>
                )}
              </button>
            </div>
          </div>
          {(conn.state === 'connecting' || conn.state === 'reconnecting') && <div className="orca-refresh-line" />}
        </header>

        {/* Active Single Pane Stage (No Split Screen) */}
        <main className="orca-pane-stage">
          {bootPhase !== 'hydrated' || !primaryGroup ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6">
              <img src="/mobile/icon-192.png" alt="" width={40} height={40} className="rounded-xl opacity-90" />
              <div className="text-[14px] font-medium" style={{ color: 'var(--orca-text-secondary)' }}>
                작업공간 불러오는 중…
              </div>
            </div>
          ) : (
            tabs.map((tab) => {
              const isActive = tab.id === activeTab?.id;
              const paneDef = paneTypesMap[tab.paneType];
              const isKeepAlive = paneDef?.keepAlive === 'group';
              if (!isActive && !isKeepAlive) return null;

              if (tab.paneType === CORE_EMPTY_PANE_TYPE) {
                return (
                  <CoreEmptyPane
                    key={tab.id}
                    onSelectPaneType={(pt) => convertTab(primaryGroup.id, tab.id, pt)}
                  />
                );
              }
              if (!paneDef) {
                return (
                  <DormantPanePlaceholder
                    key={tab.id}
                    groupId={primaryGroup.id}
                    tab={tab}
                    onCloseTab={() => void closeTab(primaryGroup.id, tab.id)}
                  />
                );
              }

              const PaneComp = paneDef.Component;
              return (
                <PluginMountBoundary
                  key={tab.id}
                  mountId={`pane.type:${primaryGroup.id}:${tab.id}`}
                  slotId="pane.type"
                  pluginId={paneDef.ownerPluginId || tab.ownerPluginId}
                  contributionId={`pane:${paneDef.type}`}
                  groupId={primaryGroup.id}
                  tabId={tab.id}
                  depth={1}
                  hiddenPreserved={isKeepAlive && !isActive}
                >
                  <PaneComp
                    groupId={primaryGroup.id}
                    tab={tab}
                    active={isActive}
                    updateState={(patch) => updateTabState(primaryGroup.id, tab.id, patch)}
                    updateTabMeta={(patch) => updateTabMeta(primaryGroup.id, tab.id, patch)}
                  />
                </PluginMountBoundary>
              );
            })
          )}
        </main>
      </div>

      {/* Right Session Sidebar (Exact Orca MobileSessionSidebar Layout) */}
      <aside
        className={`orca-drawer orca-drawer-right ${rightOpen ? 'open' : ''}`}
        aria-label="작업 탭 및 도구"
      >
        <div className="flex-1 min-h-0 overflow-y-auto scroll-thin px-3 pt-4 pb-24">
          <div className="px-2 pb-4 flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[22px] font-bold tracking-tight leading-snug truncate">
                {activeProjectContext.projectLabel || '작업공간'}
              </div>
              <div className="text-[12.5px] truncate mt-0.5" style={{ color: 'var(--orca-text-secondary)' }}>
                {activeProjectContext.cwd}
              </div>
            </div>
            <button
              type="button"
              className="orca-nav-btn shrink-0"
              aria-label="탭 서랍 닫기"
              onClick={() => setRightOpen(false)}
            >
              <X size={19} />
            </button>
          </div>

          {/* Orca Places Section */}
          <div className="space-y-0.5 mb-5">
            <div className="px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wide" style={{ color: 'var(--orca-text-muted)' }}>
              도구
            </div>
            {[
              { label: '프로젝트 파일', icon: Files, onClick: () => openNewPane(PROJECT_FILES_PANE) },
              { label: 'Git Diff', icon: GitBranch, onClick: () => openNewPane('diff') },
              { label: '터미널', icon: Terminal, onClick: () => openNewPane('terminal') },
              { label: '토큰 · 쿼터 HUD', icon: Activity, onClick: () => openNewPane('token-band') },
              { label: '설정', icon: Settings, onClick: openSettings },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.label}
                  type="button"
                  onClick={item.onClick}
                  className="w-full h-11 px-3 rounded-xl flex items-center gap-3 text-[14px] font-medium cursor-pointer transition-colors hover:bg-[var(--orca-bg-raised)]"
                  style={{ color: 'var(--orca-text-primary)' }}
                >
                  <Icon size={17} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          {/* Orca Open Tabs List */}
          <div className="space-y-0.5">
            <div className="px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wide flex items-center justify-between" style={{ color: 'var(--orca-text-muted)' }}>
              <span>열린 탭 ({tabs.length})</span>
            </div>
            {tabs.map((tab) => {
              const isCurrent = tab.id === activeTab?.id;
              const sid = tab.paneType === 'chat' ? (tab.state as ChatTabState)?.sessionId : undefined;
              const isRunning = Boolean(sid && runningSessions[sid]);
              const needsYou = Boolean(sid && (permissionPrompts[sid] || questionPrompts[sid]));
              return (
                <div
                  key={tab.id}
                  onClick={() => {
                    if (primaryGroup) setActiveTab(primaryGroup.id, tab.id);
                    setRightOpen(false);
                  }}
                  className="w-full min-h-[44px] px-2.5 py-2 rounded-xl flex items-center gap-2.5 cursor-pointer transition-colors"
                  style={{
                    background: isCurrent ? 'var(--orca-bg-raised)' : 'transparent',
                    color: isCurrent ? 'var(--orca-text-primary)' : 'var(--orca-text-secondary)',
                  }}
                >
                  <PaneTabIcon tab={tab} />
                  <div className="flex-1 min-w-0">
                    <div className="text-[13.5px] font-medium truncate flex items-center gap-1.5">
                      {tab.pinned && <Pin size={11} className="shrink-0 opacity-70" />}
                      <span className="truncate">{workspaceTabTitle(tab)}</span>
                    </div>
                    {(needsYou || isRunning) && (
                      <div className="text-[11px] mt-0.5 flex items-center gap-1.5">
                        {needsYou ? (
                          <span style={{ color: 'var(--orca-agent-question)' }}>승인/응답 필요</span>
                        ) : (
                          <span style={{ color: 'var(--orca-status-green)' }}>작업 중…</span>
                        )}
                      </div>
                    )}
                  </div>
                  {!tab.pinned && tabs.length > 1 && (
                    <button
                      type="button"
                      aria-label={`${workspaceTabTitle(tab)} 탭 닫기`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (primaryGroup) void closeTab(primaryGroup.id, tab.id);
                      }}
                      className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0 opacity-70 hover:opacity-100"
                      style={{ color: 'var(--orca-text-muted)' }}
                    >
                      <X size={15} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Orca Floating "+ 새 탭" Pill */}
        <button
          type="button"
          className="orca-fab-pill"
          onClick={() => {
            setRightOpen(false);
            setSheet('new-tab');
          }}
        >
          <Plus size={18} strokeWidth={2.4} />
          <span>새 탭</span>
        </button>
      </aside>

      {/* Bottom Sheet: More Actions (⋯) */}
      {sheet === 'more' && (
        <div className="orca-sheet-overlay" onClick={() => setSheet('none')}>
          <div className="orca-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="orca-sheet-handle" />
            <div className="px-4 pb-2 flex items-center justify-between">
              <h2 className="text-[16px] font-bold">작업 · 메뉴</h2>
              <button type="button" className="orca-nav-btn" onClick={() => setSheet('none')} aria-label="닫기">
                <X size={18} />
              </button>
            </div>
            <div className="px-4 space-y-3 overflow-y-auto scroll-thin">
              <div className="orca-sheet-group">
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('chat')}>
                  <MessageSquarePlus size={18} style={{ color: 'var(--orca-accent)' }} />
                  <span>새 채팅</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane(PROJECT_FILES_PANE)}>
                  <Files size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>프로젝트 파일 탐색기</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('terminal')}>
                  <Terminal size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>터미널 (PowerShell)</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('diff')}>
                  <GitBranch size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>Git Diff</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('artifact')}>
                  <FileCode2 size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>아티팩트 뷰어</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('token-band')}>
                  <Activity size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>토큰 · 쿼터 HUD</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('webview')}>
                  <Globe size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>원격 미리보기 (localhost)</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('plugin-studio')}>
                  <FolderKanban size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>플러그인 스튜디오</span>
                </button>
              </div>

              <div className="orca-sheet-group">
                <button
                  type="button"
                  role="switch"
                  aria-checked={mobileA2uiEnabled}
                  className="orca-sheet-row justify-between"
                  onClick={() => toggleMobileChatCfg('a2uiEnabled')}
                >
                  <span>A2UI 응답 안내 보내기</span>
                  <span
                    className="text-[11px] font-semibold px-2 py-0.5 rounded-full"
                    style={{
                      background: mobileA2uiEnabled ? 'color-mix(in srgb, var(--accent) 18%, transparent)' : 'var(--surface)',
                      color: mobileA2uiEnabled ? 'var(--accent)' : 'var(--muted)',
                    }}
                  >
                    {mobileA2uiEnabled ? '켜짐' : '꺼짐'}
                  </span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-checked={mobileTranslateThinking}
                  className="orca-sheet-row justify-between"
                  onClick={() => toggleMobileChatCfg('translateThinking')}
                >
                  <span>추론 과정 한국어 번역</span>
                  <span
                    className="text-[11px] font-semibold px-2 py-0.5 rounded-full"
                    style={{
                      background: mobileTranslateThinking ? 'color-mix(in srgb, var(--accent) 18%, transparent)' : 'var(--surface)',
                      color: mobileTranslateThinking ? 'var(--accent)' : 'var(--muted)',
                    }}
                  >
                    {mobileTranslateThinking ? '켜짐' : '꺼짐'}
                  </span>
                </button>
              </div>

              <div className="orca-sheet-group">
                <button type="button" className="orca-sheet-row" onClick={openPalette}>
                  <Command size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>명령 팔레트</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={openSettings}>
                  <Settings size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>설정 · 서버 · 하네스 관리</span>
                </button>
                <button
                  type="button"
                  className="orca-sheet-row"
                  onClick={() => {
                    setSheet('none');
                    handle.reconnectNow();
                  }}
                >
                  <RefreshCw size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>데몬 다시 연결</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => void refreshStaticCache()}>
                  <RotateCcw size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>캐시 초기화 및 최신 화면 받기</span>
                </button>
              </div>

              <div className="orca-sheet-group">
                <button type="button" className="orca-sheet-row danger" disabled={signingOut} onClick={() => void handleLogout()}>
                  <LogOut size={18} />
                  <span>{signingOut ? '연결 해제 중…' : '이 기기 연결 해제 (로그아웃)'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Bottom Sheet: New Tab */}
      {sheet === 'new-tab' && (
        <div className="orca-sheet-overlay" onClick={() => setSheet('none')}>
          <div className="orca-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="orca-sheet-handle" />
            <div className="px-4 pb-2 flex items-center justify-between">
              <h2 className="text-[16px] font-bold">새 탭 열기</h2>
              <button type="button" className="orca-nav-btn" onClick={() => setSheet('none')} aria-label="닫기">
                <X size={18} />
              </button>
            </div>
            <div className="px-4 space-y-3 overflow-y-auto scroll-thin">
              <div className="orca-sheet-group">
                <button
                  type="button"
                  className="orca-sheet-row"
                  onClick={() => openNewPane('chat', { adapterId: BUILTIN_PLUGIN_IDS.AGENT_CLAUDE })}
                >
                  <SessionCliIcon adapterId={BUILTIN_PLUGIN_IDS.AGENT_CLAUDE} />
                  <span>Claude Code 새 채팅</span>
                </button>
                <button
                  type="button"
                  className="orca-sheet-row"
                  onClick={() => openNewPane('chat', { adapterId: BUILTIN_PLUGIN_IDS.AGENT_CODEX })}
                >
                  <SessionCliIcon adapterId={BUILTIN_PLUGIN_IDS.AGENT_CODEX} />
                  <span>OpenAI Codex 새 채팅</span>
                </button>
                <button
                  type="button"
                  className="orca-sheet-row"
                  onClick={() => openNewPane('chat', { adapterId: BUILTIN_PLUGIN_IDS.AGENT_AGY })}
                >
                  <SessionCliIcon adapterId={BUILTIN_PLUGIN_IDS.AGENT_AGY} />
                  <span>Antigravity 새 채팅</span>
                </button>
              </div>
              <div className="orca-sheet-group">
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane(PROJECT_FILES_PANE)}>
                  <Files size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>프로젝트 파일</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('terminal')}>
                  <Terminal size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>터미널</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('diff')}>
                  <GitBranch size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>Git Diff</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('artifact')}>
                  <FileCode2 size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>아티팩트</span>
                </button>
                <button type="button" className="orca-sheet-row" onClick={() => openNewPane('token-band')}>
                  <Activity size={18} style={{ color: 'var(--orca-text-secondary)' }} />
                  <span>토큰 · 쿼터 HUD</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Bottom Sheet: Active Tab Actions */}
      {sheet === 'tab-actions' && activeTab && primaryGroup && (
        <div className="orca-sheet-overlay" onClick={closeOverlays}>
          <div className="orca-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="orca-sheet-handle" />
            <div className="px-4 pb-2 flex items-center justify-between">
              <h2 className="text-[15.5px] font-bold truncate">{workspaceTabTitle(activeTab)}</h2>
              <button type="button" className="orca-nav-btn" onClick={closeOverlays} aria-label="닫기">
                <X size={18} />
              </button>
            </div>
            <div className="px-4 space-y-3">
              {renaming ? (
                <form
                  className="flex items-center gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (renaming.title.trim()) {
                      renameTab(renaming.groupId, renaming.tabId, renaming.title.trim());
                    }
                    closeOverlays();
                  }}
                >
                  <input
                    autoFocus
                    className="orca-pair-input flex-1"
                    style={{ fontFamily: 'inherit', paddingRight: 14 }}
                    value={renaming.title}
                    onChange={(e) => setRenaming({ ...renaming, title: e.target.value })}
                  />
                  <button
                    type="submit"
                    className="h-12 px-4 rounded-2xl font-semibold text-sm shrink-0"
                    style={{ background: 'var(--orca-accent)', color: '#fff' }}
                  >
                    <Check size={18} />
                  </button>
                </form>
              ) : (
                <div className="orca-sheet-group">
                  <button
                    type="button"
                    className="orca-sheet-row"
                    onClick={() => setRenaming({ groupId: primaryGroup.id, tabId: activeTab.id, title: activeTab.title })}
                  >
                    <span>탭 이름 바꾸기</span>
                  </button>
                  <button
                    type="button"
                    className="orca-sheet-row"
                    onClick={() => {
                      togglePinTab(primaryGroup.id, activeTab.id);
                      closeOverlays();
                    }}
                  >
                    {activeTab.pinned ? <PinOff size={18} /> : <Pin size={18} />}
                    <span>{activeTab.pinned ? '탭 고정 해제' : '탭 고정'}</span>
                  </button>
                  <button
                    type="button"
                    className="orca-sheet-row danger"
                    onClick={() => {
                      void closeTab(primaryGroup.id, activeTab.id);
                      closeOverlays();
                    }}
                  >
                    <Trash2 size={18} />
                    <span>현재 탭 닫기</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* All PC Overlays (Dynamic Settings Modal, Command Palette, X-Ray, etc.) */}
      <SlotOutlet slotId="overlay.layer" />

      {/* Global Context Menu */}
      <GlobalContextMenu />

      {/* Orca-styled Toasts */}
      {toasts.length > 0 && (
        <div
          className="fixed left-1/2 -translate-x-1/2 z-[70] flex flex-col gap-2 w-[calc(100%-32px)] max-w-[380px] pointer-events-none"
          style={{ bottom: 'calc(76px + env(safe-area-inset-bottom, 0px))' }}
        >
          {toasts.map((t) => (
            <div
              key={t.id}
              onClick={() => dismissToast(t.id)}
              className="pointer-events-auto px-3.5 py-2.5 rounded-2xl border text-[13px] shadow-lg cursor-pointer flex items-center gap-2"
              style={{
                background: 'var(--orca-sheet-group)',
                borderColor:
                  t.level === 'error'
                    ? 'var(--orca-status-red)'
                    : t.level === 'warn'
                      ? 'var(--orca-status-amber)'
                      : 'var(--orca-border-strong)',
                color: 'var(--orca-text-primary)',
              }}
            >
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{
                  background:
                    t.level === 'error'
                      ? 'var(--orca-status-red)'
                      : t.level === 'warn'
                        ? 'var(--orca-status-amber)'
                        : 'var(--orca-accent)',
                }}
              />
              <span className="truncate">{t.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
