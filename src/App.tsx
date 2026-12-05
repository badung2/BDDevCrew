import React, { useEffect, useRef, useState } from 'react';
import { Bot, Clock, Gauge, Layers3, Puzzle, MessageSquare, MoreHorizontal, Settings, ShieldAlert } from 'lucide-react';
import { RailPinIcon } from './mixdog/RailPinIcon';
import { BotsPane } from './plugins/bots/BotsPane';
import { SchedulesPane } from './plugins/schedules/SchedulesPane';
import { WorkflowsPane } from './plugins/workflow/WorkflowsPane';
import { PluginsPane } from './plugins/sidebar-plugins/PluginsPane';
import './mixdog/shell.css';
import { useDesktopSidebarResize } from './plugins/sidebar-workspace/useDesktopSidebarResize';
import './plugins/sidebar-workspace/desktop-sidebar-resize.css';
import { GlobalContextMenu } from './components/ContextMenu';
import { SplitTree } from './components/SplitTree';
import {
  bootstrapClientKernel,
  getDeskKernelBridge,
  SlotOutlet,
  useCommandRegistry,
  useIntrospectionStore,
  useLayoutStore,
  useSlotRegistry,
  type BuiltinPluginPackage,
} from './kernel/client';
import { AGENT_CLIENT_PLUGINS } from './plugins/agent-group';
import { SHELL_CLIENT_PLUGINS } from './plugins/shell-group';
import { VISUAL_CLIENT_PLUGINS } from './plugins/visual-group';
import { useContextMenuStore } from './store/contextMenuStore';
import { version as packageVersion } from '../package.json';

declare const __BUILD_MINUTE_KST__: string;

function formatBuildMinuteLocal(raw: string): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}`;
}

const ALL_CLIENT_PLUGINS: readonly BuiltinPluginPackage[] = [
  ...AGENT_CLIENT_PLUGINS,
  ...SHELL_CLIENT_PLUGINS,
  ...VISUAL_CLIENT_PLUGINS,
];

// Guard against React StrictMode double-mount so kernel boots cleanly exactly once per renderer lifetime
let kernelBootPromise: Promise<{ dispose: () => Promise<void> }> | null = null;

function ensureClientKernelBooted(): Promise<{ dispose: () => Promise<void> }> {
  if (!kernelBootPromise) {
    kernelBootPromise = bootstrapClientKernel({
      builtins: ALL_CLIENT_PLUGINS,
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
  return kernelBootPromise;
}

const menuItems = [
  { id: 'sessions', label: '세션', icon: MessageSquare },
  { id: 'bots', label: '봇', icon: Bot },
  { id: 'schedules', label: '스케줄', icon: Clock },
  { id: 'workflows', label: '워크플로우', icon: Layers3 },
  { id: 'plugins', label: '플러그인', icon: Puzzle },
] as const;
type MenuId = (typeof menuItems)[number]['id'];
const pinsKey = 'bddevcrew:mixdog:pins:v1';

function loadPinnedMenus(): MenuId[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(pinsKey) ?? '["sessions"]');
    if (Array.isArray(saved)) return [...new Set(saved.filter((value): value is MenuId => menuItems.some(({ id }) => id === value)))];
  } catch { /* 저장소를 읽을 수 없으면 기본 메뉴를 사용합니다. */ }
  return ['sessions'];
}

export const App: React.FC = () => {
  const bootPhase = useLayoutStore((s) => s.bootPhase);
  const layout = useLayoutStore((s) => s.layout);
  const sidebarEntries = useSlotRegistry((s) => s.bySlot['sidebar.section']);
  const [safeModeDismissed, setSafeModeDismissed] = useState(false);
  const [activeMenu, setActiveMenu] = useState<MenuId>('sessions');
  const sidebarResize = useDesktopSidebarResize();
  const [pinnedMenus, setPinnedMenus] = useState<MenuId[]>(loadPinnedMenus);
  const [menuPickerOpen, setMenuPickerOpen] = useState(false);
  const moreButton = useRef<HTMLButtonElement>(null);
  const menuPicker = useRef<HTMLDivElement>(null);
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
  const selectMenu = (id: MenuId) => {
    const mobile = window.matchMedia('(max-width: 600px)').matches;
    setMobileSessionsOpen(mobile && (activeMenu !== id || !mobileSessionsOpen));
    setActiveMenu(id);
    setMenuPickerOpen(false);
  };
  const togglePin = (id: MenuId) => {
    const next = pinnedMenus.includes(id) ? pinnedMenus.filter((pin) => pin !== id) : [...pinnedMenus, id];
    setPinnedMenus(next);
    try { localStorage.setItem(pinsKey, JSON.stringify(next)); } catch { /* 이번 창에서는 고정을 유지합니다. */ }
  };

  useEffect(() => {
    if (!menuPickerOpen) return;
    menuPicker.current?.querySelector('button')?.focus();
    const closeOnClick = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuPicker.current?.contains(event.target) && !moreButton.current?.contains(event.target)) setMenuPickerOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMenuPickerOpen(false);
      moreButton.current?.focus();
    };
    document.addEventListener('pointerdown', closeOnClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [menuPickerOpen]);

  useEffect(() => {
    void ensureClientKernelBooted();

    const offCloseTabCmd = useCommandRegistry.getState().register({
      id: 'kernel:close-active-tab',
      title: '현재 탭 닫기',
      pluginId: 'kernel',
      shortcut: 'Mod+W',
      run: () => {
        const s = useLayoutStore.getState();
        const grp = s.groups[s.focusedGroupId];
        if (grp?.activeTabId) {
          void s.closeTab(grp.id, grp.activeTabId);
        }
      },
    });

    const onWindowDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };
    const onWindowDrop = (e: DragEvent) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };
    window.addEventListener('dragover', onWindowDragOver);
    window.addEventListener('drop', onWindowDrop);

    return () => {
      void offCloseTabCmd();
      window.removeEventListener('dragover', onWindowDragOver);
      window.removeEventListener('drop', onWindowDrop);
    };
  }, []);

  const bridge = getDeskKernelBridge();
  const isMac = bridge ? bridge.env.platform === 'darwin' : navigator.platform.toLowerCase().includes('mac');
  const isSafeMode = Boolean(bridge?.env.safeMode);

  const hasSidebarSections = (sidebarEntries?.length || 0) > 0;
  const showSidebar = hasSidebarSections;

  return (
    <div
      className="mixdog-app-frame h-screen w-screen flex flex-col overflow-hidden"
      data-platform={bridge?.env.platform}
      style={{ color: 'var(--fg)' }}
    >
      {/* Safe Mode 복구 배너 (외부 로컬 플러그인 로드 중단 시 커널이 자동 제공) */}
      {isSafeMode && !safeModeDismissed && (
        <div
          className="h-8 shrink-0 px-3 border-b flex items-center justify-between gap-2 text-[12px]"
          style={{
            background: 'color-mix(in srgb, var(--warn) 14%, var(--card))',
            borderColor: 'color-mix(in srgb, var(--warn) 40%, var(--border))',
            color: 'var(--fg)',
          }}
        >
          <span className="flex items-center gap-1.5 min-w-0 truncate">
            <ShieldAlert size={13} style={{ color: 'var(--warn)' }} className="shrink-0" />
            <span className="font-semibold">Safe Mode</span>
            <span className="truncate" style={{ color: 'var(--muted)' }}>
              외부 로컬 플러그인이 일시 중지되었습니다. Plugin Studio 또는 설정 파일에서 복구할 수 있습니다.
            </span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void useIntrospectionStore.getState().sendCommand({ type: 'plugin:open-config-file' })}
              className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:bg-[var(--surface)]"
              style={{ borderColor: 'var(--border)', background: 'var(--card)' }}
            >
              설정 파일 열기
            </button>
            <button
              type="button"
              onClick={() => {
                void useIntrospectionStore.getState().sendCommand({ type: 'system:set-safe-mode', enabled: false });
                setSafeModeDismissed(true);
              }}
              className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:bg-[var(--surface)]"
              style={{ borderColor: 'var(--border)', background: 'var(--card)' }}
            >
              안전 모드 해제
            </button>
          </div>
        </div>
      )}

      {/* 앱 외곽 프레임 */}
      <header
        className="app-titlebar shrink-0 flex items-center select-none app-drag"
      >
        <div
          className="h-full w-[320px] flex items-center justify-between px-3 shrink-0"
          style={{ paddingLeft: isMac ? '78px' : '12px' }}
        >
          <div className="flex items-center gap-1 app-no-drag"><SlotOutlet slotId="titlebar.actions" zone="left" compactError /></div>
        </div>

        <div className="flex-1 min-w-0 px-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 text-[13px] min-w-0">
            <SlotOutlet slotId="titlebar.actions" zone="center" compactError />
          </div>
        </div>
      </header>

      {/* 바디: 메뉴 레일, 프로젝트 목록, 분할 트리 */}
      <div className="mixdog-workspace flex-1 min-h-0 flex">
        <nav className="mixdog-activity-rail" aria-label="주 메뉴">
          <div className="workbench-side-icon-bar is-vertical activity-rail-navigation">
            {menuItems.filter(({ id }) => pinnedMenus.includes(id)).map(({ id, label, icon: Icon }) => (
              <button key={id} type="button" data-side-view={id} className={activeMenu === id ? 'active selected' : ''}
                aria-label={label} aria-current={activeMenu === id ? 'page' : undefined} title={label}
                onClick={() => selectMenu(id)}><Icon size={24} aria-hidden="true" /></button>
            ))}
            <button type="button" ref={moreButton} className={menuPickerOpen || !pinnedMenus.includes(activeMenu) ? 'active selected' : ''}
              aria-label="더 보기" title="더 보기" aria-expanded={menuPickerOpen} aria-controls={menuPickerOpen ? 'mixdog-rail-menu' : undefined}
              onClick={() => setMenuPickerOpen((open) => !open)}><MoreHorizontal size={24} aria-hidden="true" /></button>
          </div>
          <button type="button" title="토큰 밴드" aria-label="토큰 밴드" className="mixdog-rail-footer"
            onClick={() => void useCommandRegistry.getState().execute('hud-token-bar:open-global')}><Gauge size={22} aria-hidden="true" /></button>
          <button type="button" title="설정" aria-label="설정"
            onClick={() => void useCommandRegistry.getState().execute('settings:open')}><Settings size={22} aria-hidden="true" /></button>
        </nav>
        {menuPickerOpen && <div ref={menuPicker} id="mixdog-rail-menu" style={{ top: `min(${moreButton.current?.offsetTop ?? 44}px, max(3px, calc(100% - 158px)))` }} className="dock-scm-context-menu" role="group" aria-label="사이드바">
          <div className="dock-scm-context-heading">사이드바</div>
          {menuItems.map(({ id, label, icon: Icon }) => {
            const pinned = pinnedMenus.includes(id);
            return <div className="dock-scm-context-menu-row" key={id}>
              <button type="button" data-action-id={id} className={activeMenu === id ? 'active' : undefined}
                aria-current={activeMenu === id ? 'page' : undefined} onClick={() => { selectMenu(id); moreButton.current?.focus(); }}>
                <Icon size={16} aria-hidden="true" />{label}
              </button>
              <button type="button" className="dock-scm-context-pin" aria-pressed={pinned}
                aria-label={`${label} ${pinned ? '고정 해제' : '고정'}`} title={pinned ? '고정 해제' : '고정'}
                onClick={() => togglePin(id)}><RailPinIcon pinned={pinned} size={14} /></button>
            </div>;
          })}
        </div>}
        {showSidebar && (
          <aside
            className="mixdog-session-panel bdcrew-resizable-sidebar flex flex-col select-none min-h-0"
            id="desktop-sessions-sidebar"
            style={{ '--bdcrew-sidebar-width': `${sidebarResize.width}px` } as React.CSSProperties}
            data-active={activeMenu === 'sessions'}
            data-open={mobileSessionsOpen}
            data-desk-slot="sidebar.section"
          >
            <div className="px-2.5 pt-2.5 pb-1.5 space-y-0.5 shrink-0">
              <SlotOutlet slotId="sidebar.section" zone="top" />
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto scroll-thin px-2 pb-3 flex flex-col">
              <SlotOutlet slotId="sidebar.section" zone="body" />
            </div>
            <div className="mixdog-session-footer p-2 border-t shrink-0 space-y-0.5" style={{ borderColor: 'var(--border)' }}>
              <SlotOutlet slotId="sidebar.section" zone="footer" />
              <button
                type="button"
                className="mixdog-build-version"
                title="GitHub 릴리스 페이지 열기 (https://github.com/badung2/BDDevCrew/releases)"
                onClick={() => {
                  const url = 'https://github.com/badung2/BDDevCrew/releases';
                  if (bridge?.rpc) void bridge.rpc.invoke('kernel:shell:open-external', { url });
                  else window.open(url, '_blank', 'noopener,noreferrer');
                }}
              >
                ver.{bridge?.env.appVersion || packageVersion}-{formatBuildMinuteLocal(__BUILD_MINUTE_KST__)}
              </button>
            </div>
          </aside>
        )}
        {showSidebar && activeMenu === 'sessions' && <div {...sidebarResize.handleProps} />}

        <WorkflowsPane active={activeMenu === 'workflows'} mobileOpen={mobileSessionsOpen} />
        <PluginsPane active={activeMenu === 'plugins'} mobileOpen={mobileSessionsOpen} />
        <BotsPane active={activeMenu === 'bots'} mobileOpen={mobileSessionsOpen} />
        <SchedulesPane active={activeMenu === 'schedules'} mobileOpen={mobileSessionsOpen} />
        <main className="mixdog-workspace-pane flex-1 min-w-0 min-h-0 relative">
          <div className="absolute inset-0 flex">
            {bootPhase === 'hydrated' ? <SplitTree node={layout} /> : <div className="flex-1 flex items-center justify-center text-[12px]" style={{ color: 'var(--muted)' }}>워크스페이스 커널 준비 중...</div>}
          </div>
        </main>
      </div>

      {/* 전역 오버레이 슬롯 (SettingsModal, CommandPalette, UI X-Ray, Toast HUD) */}
      <SlotOutlet slotId="overlay.layer" />
      <GlobalContextMenu />
    </div>
  );
};
