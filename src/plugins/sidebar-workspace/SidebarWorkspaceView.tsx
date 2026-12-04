import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Folder,
  Files,
  FolderOpen,
  FolderPlus,
  Clock,
  Eye,
  EyeOff,
  Loader2,
  MessageSquare,
  Pencil,
  Plus,
  RefreshCw,
  Rows2,
  Trash2,
} from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  useLayoutStore,
  type DeskClientContext,
  type SplitDir,
} from '../../kernel/client';
import {
  AGENT_BUS,
  agentRpc,
  type ClientAgentAdapterDescriptor,
} from '../../shared/agentProtocol';
import type { AgentEvent, SessionSummary } from '../../shared/types';
import { fmtAgo } from '../../utils/formatKo';
import { AGY_BUS } from '../agent-agy/types';
import { useChatSessionStore, type ChatTabState } from '../pane-chat/chatStore';
import type { SidebarWorkspaceConfig } from './manifest';
import { createPortal } from 'react-dom';
import { RemoteDirectoryPicker } from '../../remote/RemoteDirectoryPicker';
import {
  PROJECT_RPC,
  PROJECTS_CHANGED,
  projectOwnerKey,
  projectSessionKey,
  type SessionVisibilityMap,
  type ProjectEntry,
} from '../../shared/projectProtocol';
import { groupProjectSessions, projectForSession, projectSessionHistory, sessionActivityAt, sessionCompletedAt } from './projectSessions';
import { sessionHasUnread, useSessionReadState, useWindowForeground } from '../../shared/sessionReadState';
import { mainWorkspaceGroupId } from '../../kernel/client/layoutStore';
import { PROJECT_FILES_PANE } from '../pane-project-files';
import { SessionCliIcon } from './SessionCliIcon';

type SidebarProject = ProjectEntry & { instructions?: string };

const EMPTY_SESSIONS: SessionSummary[] = [];

function adapterLabel(adapterId: string): string {
  if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_CLAUDE) return 'Claude Code';
  if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_CODEX) return 'Codex';
  if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_AGY) return 'Antigravity';
  return adapterId;
}

export interface SidebarWorkspaceViewProps {
  ctx: DeskClientContext<SidebarWorkspaceConfig>;
}

export const SidebarWorkspaceView: React.FC<SidebarWorkspaceViewProps> = ({ ctx }) => {
  const cfg = ctx.config.useConfig();
  const hostId = window.deskKernel?.env.workspaceHostId;
  const catalogHostId = hostId ?? 'local';
  const { state: readState, markRead: markSessionRead, markManyRead } = useSessionReadState(catalogHostId);
  const foreground = useWindowForeground();
  const [serverProjects, setServerProjects] = useState<SidebarProject[]>([]);
  const [visibility, setVisibility] = useState<SessionVisibilityMap>({});
  const [confirmDelete, setConfirmDelete] = useState<SessionSummary | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [dragTarget, setDragTarget] = useState<{ id: string; placement: 'before' | 'after' } | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [catalogBusy, setCatalogBusy] = useState(false);
  const [picker, setPicker] = useState<{ path?: string; browseOnly?: boolean } | null>(null);
  const [rename, setRename] = useState<{ id: string; name: string } | null>(null);
  const [instructionsDraft, setInstructionsDraft] = useState<{ id: string; instructions: string } | null>(null);
  const catalogEpoch = React.useRef(0);
  const callProjects = useCallback(async (method: string, fields: Record<string, unknown> = {}) => {
    const epoch = ++catalogEpoch.current;
    setCatalogBusy(true);
    setCatalogError('');
    try {
      const payload = { ...fields, hostId: catalogHostId };
      if (method === PROJECT_RPC.sessionVisibility) {
        const next = await ctx.rpc.invoke<SessionVisibilityMap>(method, payload);
        // A replay/reload after this mutation may supersede the response.
        if (epoch === catalogEpoch.current) setVisibility(next);
      } else if (method === PROJECT_RPC.list) {
        const [projects, next] = await Promise.all([
          ctx.rpc.invoke<SidebarProject[]>(method, payload),
          ctx.rpc.invoke<SessionVisibilityMap>(PROJECT_RPC.sessionVisibility, { hostId: catalogHostId }),
        ]);
        if (epoch === catalogEpoch.current) { setServerProjects(projects); setVisibility(next); }
      } else {
        const result = await ctx.rpc.invoke<SidebarProject[]>(method, payload);
        if (epoch === catalogEpoch.current) setServerProjects(result);
      }
      return true;
    } catch (error) {
      if (epoch === catalogEpoch.current) setCatalogError((error as Error).message);
      return false;
    } finally {
      if (epoch === catalogEpoch.current) setCatalogBusy(false);
    }
  }, [ctx.rpc, catalogHostId]);
  useEffect(() => {
    setServerProjects([]);
    setVisibility({});
    setInstructionsDraft(null);
    const reload = () => { void callProjects(PROJECT_RPC.list); };
    reload();
    const off = ctx.bus.subscribe(PROJECTS_CHANGED, reload);
    const offGap = ctx.bus.subscribe('daemon:replay-gap', reload);
    const offReconnect = ctx.bus.subscribe('daemon:reconnected', reload);
    return () => { catalogEpoch.current++; void off(); void offGap(); void offReconnect(); };
  }, [catalogHostId, ctx.bus, callProjects]);
  const sessionLimit = typeof cfg.sessionLimit === 'number' ? cfg.sessionLimit : 40;

  const groups = useLayoutStore((s) => s.groups);
  const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);

  const collapsedStorageKey = `bddevcrew:project-collapsed:v1:${catalogHostId}`;
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(collapsedStorageKey) || 'null');
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
    } catch { /* fallback to server default */ }
    return {};
  });
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(collapsedStorageKey) || 'null');
      setCollapsedMap(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {});
    } catch {
      setCollapsedMap({});
    }
  }, [collapsedStorageKey]);
  useEffect(() => {
    try { localStorage.setItem(collapsedStorageKey, JSON.stringify(collapsedMap)); } catch { /* ignore */ }
  }, [collapsedStorageKey, collapsedMap]);

  const localVisStorageKey = `bddevcrew:session-visibility:v1:${catalogHostId}`;
  const [localVisibility, setLocalVisibility] = useState<SessionVisibilityMap>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(localVisStorageKey) || 'null');
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
    } catch { /* ignore */ }
    return {};
  });
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(localVisStorageKey) || 'null');
      setLocalVisibility(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {});
    } catch { setLocalVisibility({}); }
  }, [localVisStorageKey]);
  useEffect(() => {
    try { localStorage.setItem(localVisStorageKey, JSON.stringify(localVisibility)); } catch { /* ignore */ }
  }, [localVisStorageKey, localVisibility]);

  const localOrderStorageKey = `bddevcrew:project-order:v1:${catalogHostId}`;
  const [localProjectOrder, setLocalProjectOrder] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(localOrderStorageKey) || 'null');
      if (Array.isArray(saved)) return saved.filter((x): x is string => typeof x === 'string');
    } catch { /* ignore */ }
    return [];
  });
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(localOrderStorageKey) || 'null');
      setLocalProjectOrder(Array.isArray(saved) ? saved.filter((x): x is string => typeof x === 'string') : []);
    } catch { setLocalProjectOrder([]); }
  }, [localOrderStorageKey]);
  useEffect(() => {
    try { localStorage.setItem(localOrderStorageKey, JSON.stringify(localProjectOrder)); } catch { /* ignore */ }
  }, [localOrderStorageKey, localProjectOrder]);

  const effectiveVisibility = useMemo<SessionVisibilityMap>(
    () => ({ ...visibility, ...localVisibility }),
    [visibility, localVisibility]
  );

  const orderedServerProjects = useMemo(() => {
    if (!localProjectOrder.length) return serverProjects;
    const rank = new Map(localProjectOrder.map((id, i) => [id, i]));
    return [...serverProjects].sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id)! : Number.MAX_SAFE_INTEGER;
      const rb = rank.has(b.id) ? rank.get(b.id)! : Number.MAX_SAFE_INTEGER;
      return ra - rb;
    });
  }, [serverProjects, localProjectOrder]);

  const reorderLocalProject = (sourceId: string, targetId: string, placement: 'before' | 'after') => {
    const ids = orderedServerProjects.map((p) => p.id).filter((id) => id !== sourceId);
    const idx = ids.indexOf(targetId);
    if (idx < 0) return;
    ids.splice(placement === 'before' ? idx : idx + 1, 0, sourceId);
    setLocalProjectOrder(ids);
  };

  const [recentCollapsed, setRecentCollapsed] = useState(false);
  const [remoteRunningKeys, setRemoteRunningKeys] = useState<string[]>([]);
  const [, setClockTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setClockTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const [recent, setRecent] = useState<{ hostId: string; rows: SessionSummary[] }>({ hostId: catalogHostId, rows: [] });
  const recentSessions = recent.hostId === catalogHostId ? recent.rows : EMPTY_SESSIONS;
  const sentRequests = useChatSessionStore((s) => s.sentRequestsBySession);
  const runningSessions = useChatSessionStore((s) => s.runningSessions);
  const messagesBySession = useChatSessionStore((s) => s.messagesBySession);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const [legacySessions, setLegacySessions] = useState(false);
  const sessionRefreshEpoch = React.useRef(0);

  const refreshActiveTurns = useCallback(async () => {
    try {
      const turns = await ctx.rpc.invoke<Array<{ tabSessionId: string; adapterId: string; conversationId?: string }>>(
        'daemon:work.turns',
        hostId ? { hostId } : {}
      );
      if (Array.isArray(turns)) {
        const keys = turns
          .filter((t) => t && typeof t.conversationId === 'string' && t.conversationId)
          .map((t) => projectSessionKey(t.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY, t.conversationId!));
        setRemoteRunningKeys(keys);
      }
    } catch {
      // Optional on older/local-only daemons
    }
  }, [ctx.rpc, hostId]);

  const refreshSessions = useCallback(async () => {
    const epoch = ++sessionRefreshEpoch.current;
    setLoadingSessions(true);
    setSessionError('');
    try {
      let rows: SessionSummary[];
      try {
        rows = await ctx.rpc.invoke<SessionSummary[]>(PROJECT_RPC.sessions, { hostId: catalogHostId, limit: sessionLimit });
        if (!Array.isArray(rows)) throw new Error('세션 목록 응답이 올바르지 않습니다.');
        if (epoch !== sessionRefreshEpoch.current) return;
        setLegacySessions(false);
        setRecent({ hostId: catalogHostId, rows });
      } catch (error) {
        // Old remote daemons redact unsupported-method errors. Check their protocol capability before falling back.
        const message = (error as Error).message
          ?.replace(/^(?:Error: )?Error invoking remote method '[^']+': /, '').replace(/^Error: /, '');
        const unsupported = message === 'Unsupported daemon method' ||
          message === `[KernelRpcRouter] Unknown RPC method: ${PROJECT_RPC.sessions}`;
        if (!unsupported && message !== '서버에서 요청을 처리하지 못했습니다. 데몬 오류 로그를 확인해 주세요.') throw error;
        const status = await ctx.rpc.invoke<{ protocol?: number; projectSessions?: boolean }>('daemon:status');
        if (status?.protocol !== 1 || status.projectSessions !== undefined) throw error;
        if (epoch !== sessionRefreshEpoch.current) return;
        setLegacySessions(true);
        const adapters = ctx.services.getAll<ClientAgentAdapterDescriptor>('agent-adapter')
          .map((entry) => entry.impl).filter((entry) => entry?.id && entry.capabilities?.sessionHistory);
        const adapterIds = adapters.length > 0 ? adapters.map((entry) => entry.id) : [BUILTIN_PLUGIN_IDS.AGENT_AGY];
        const results = await Promise.allSettled(adapterIds.map(async (adapterId) => ({
          adapterId,
          rows: await ctx.rpc.invoke<SessionSummary[]>(agentRpc(adapterId, 'sessions.list'), { limit: Math.max(60, sessionLimit) }),
        })));
        if (epoch !== sessionRefreshEpoch.current) return;
        const ready = results.flatMap((result) => result.status === 'fulfilled' && Array.isArray(result.value.rows) ? [result.value] : []);
        const loaded = new Set(ready.map((entry) => entry.adapterId));
        setRecent((previous) => ({
          hostId: catalogHostId,
          rows: [...(previous.hostId === catalogHostId ? previous.rows.filter((row) => !loaded.has(row.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY)) : []),
            ...ready.flatMap((entry) => entry.rows.map((row) => ({ ...row, adapterId: entry.adapterId })))],
        }));
      }
    } catch (error) {
      if (epoch === sessionRefreshEpoch.current) setSessionError((error as Error).message || '세션을 불러오지 못했습니다.');
    } finally {
      if (epoch === sessionRefreshEpoch.current) setLoadingSessions(false);
    }
  }, [catalogHostId, ctx.rpc, ctx.services, sessionLimit]);

  useEffect(() => {
    void refreshSessions();
    void refreshActiveTurns();
    const unsubAgent = ctx.bus.subscribe<AgentEvent>(AGENT_BUS.EVENT, (env) => {
      if (env.payload?.type === 'done') {
        void refreshSessions();
        void refreshActiveTurns();
      } else if (env.payload?.type === 'session_title') {
        void refreshSessions();
      } else if (env.payload?.type === 'session_init') {
        void refreshActiveTurns();
      }
    });
    const unsubAgy = ctx.bus.subscribe<AgentEvent>(AGY_BUS.EVENT, (env) => {
      if (env.payload?.type === 'done') {
        void refreshSessions();
        void refreshActiveTurns();
      } else if (env.payload?.type === 'session_title') {
        void refreshSessions();
      } else if (env.payload?.type === 'session_init') {
        void refreshActiveTurns();
      }
    });
    const unsubServices = ctx.services.whenAvailable<ClientAgentAdapterDescriptor>(
      'agent-adapter',
      () => {
        void refreshSessions();
        return () => {
          void refreshSessions();
        };
      }
    );
    const onFocus = () => { void refreshSessions(); void refreshActiveTurns(); };
    window.addEventListener('focus', onFocus);
    const refreshTimer = window.setInterval(() => { if (!document.hidden && document.hasFocus()) onFocus(); }, 20_000);
    const offReconnect = ctx.bus.subscribe('daemon:reconnected', onFocus);
    const offGap = ctx.bus.subscribe('daemon:replay-gap', onFocus);
    const offProjects = ctx.bus.subscribe(PROJECTS_CHANGED, onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(refreshTimer);
      void offReconnect();
      void offGap();
      void offProjects();
      void unsubAgent();
      void unsubAgy();
      unsubServices();
      sessionRefreshEpoch.current++;
    };
  }, [ctx.bus, ctx.services, refreshSessions, refreshActiveTurns]);

  const focusedGroup = groups[focusedGroupId];
  const activeTab = focusedGroup?.tabs.find((t) => t.id === focusedGroup.activeTabId);
  const activeChatState = activeTab?.paneType === 'chat' ? (activeTab.state as ChatTabState) : null;
  const activeConvId = activeChatState?.externalSessionId ?? activeChatState?.agyConversationId ?? null;
  const activeAdapterId = activeChatState?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;

  const { runningSessionKeys, liveCompletedAtByKey } = useMemo(() => {
    const running = new Set<string>(remoteRunningKeys);
    const completed = new Map<string, number>();
    const tabs = Object.values(groups).flatMap((group) => group.tabs);
    for (const tab of tabs) {
      if (tab.paneType !== 'chat') continue;
      const st = tab.state as ChatTabState;
      const convId = st.externalSessionId ?? st.agyConversationId;
      if (!convId) continue;
      const adapterId = st.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
      const key = projectSessionKey(adapterId, convId);
      const msgs = messagesBySession[st.sessionId];
      const lastAssistant = msgs ? [...msgs].reverse().find((m) => m.role === 'assistant') : undefined;
      if (runningSessions[st.sessionId] || lastAssistant?.streaming) {
        running.add(key);
      } else if (lastAssistant) {
        const ts = lastAssistant.endedAt ?? lastAssistant.createdAt;
        if (ts > (completed.get(key) ?? 0)) completed.set(key, ts);
      }
    }
    return { runningSessionKeys: running, liveCompletedAtByKey: completed };
  }, [remoteRunningKeys, groups, runningSessions, messagesBySession]);

  const { projectSessions, recentActiveSessions, sessionResponseAtByKey, projectHistory } = useMemo(() => {
    const tabs = Object.values(groups).flatMap((group) => group.tabs);
    const history = projectSessionHistory(serverProjects, recentSessions, tabs, sentRequests, catalogHostId);
    const grouped = groupProjectSessions(serverProjects, history, effectiveVisibility, sessionLimit);

    const seen = new Set<string>();
    const responseAtByKey = new Map<string, number>();
    const candidates: SessionSummary[] = [];
    for (const sess of [...history].sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a))) {
      const key = projectSessionKey(sess.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY, sess.conversationId);
      if (sess.latestAssistantResponseAt && sess.latestAssistantResponseAt > (responseAtByKey.get(key) ?? 0)) {
        responseAtByKey.set(key, sess.latestAssistantResponseAt);
      }
      if (seen.has(key) || effectiveVisibility[key] === 'removed' || effectiveVisibility[key] === 'hidden') continue;
      seen.add(key);
      candidates.push(sess);
    }
    return { projectSessions: grouped, recentActiveSessions: candidates.slice(0, 5), sessionResponseAtByKey: responseAtByKey, projectHistory: history };
  }, [serverProjects, recentSessions, groups, sentRequests, catalogHostId, effectiveVisibility, sessionLimit]);

  const markProjectRead = (projectId: string) => {
    const now = Date.now();
    markManyRead(projectHistory.flatMap((session) => {
      if (projectForSession(serverProjects, session)?.id !== projectId) return [];
      const key = projectSessionKey(session.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY, session.conversationId);
      return [[key, Math.max(now, sessionResponseAtByKey.get(key) ?? 0, liveCompletedAtByKey.get(key) ?? 0)] as const];
    }), { id: projectId, at: now });
  };

  useEffect(() => {
    if (!foreground) return;
    for (const group of Object.values(groups)) {
      const tab = group.tabs.find((t) => t.id === group.activeTabId);
      if (tab?.paneType !== 'chat') continue;
      const st = tab.state as ChatTabState;
      const convId = st.externalSessionId ?? st.agyConversationId;
      if (!convId) continue;
      const key = projectSessionKey(st.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY, convId);
      if (runningSessionKeys.has(key)) continue;
      const responseAt = Math.max(sessionResponseAtByKey.get(key) ?? 0, liveCompletedAtByKey.get(key) ?? 0) || undefined;
      markSessionRead(key, responseAt);
    }
  }, [foreground, groups, runningSessionKeys, sessionResponseAtByKey, liveCompletedAtByKey, markSessionRead]);

  const handleAddProjectFolder = async () => {
    if (hostId) { setPicker({}); return; }
    try {
      const dir = await ctx.rpc.invoke<string | null>('sidebar-workspace:pickDirectory');
      if (dir) await callProjects(PROJECT_RPC.create, { path: dir });
    } catch (error) {
      ctx.ui.toast((error as Error).message, 'error');
    }
  };

  const setSessionVisibility = (session: SessionSummary, next: 'visible' | 'hidden' | 'removed') => {
    const key = projectSessionKey(session.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY, session.conversationId);
    if (next === 'hidden' || next === 'visible') {
      setLocalVisibility((prev) => {
        const updated = { ...prev };
        if (next === 'visible') delete updated[key];
        else updated[key] = 'hidden';
        return updated;
      });
      return Promise.resolve(true);
    }
    return callProjects(PROJECT_RPC.sessionVisibility, {
      adapterId: session.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY, conversationId: session.conversationId,
      visibility: next,
    });
  };

  const openSession = (summary: SessionSummary, split: boolean | SplitDir = false) => {
    const key = projectSessionKey(summary.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY, summary.conversationId);
    if (!runningSessionKeys.has(key)) {
      const responseAt = Math.max(
        summary.latestAssistantResponseAt ?? 0,
        sessionResponseAtByKey.get(key) ?? 0,
        liveCompletedAtByKey.get(key) ?? 0,
      ) || undefined;
      markSessionRead(key, responseAt);
    }
    const project = projectForSession(serverProjects, summary);
    void ctx.commands.execute('pane-chat:open-session', {
      summary: project ? { ...summary, projectLabel: project.name } : summary,
      projectOwnerKey: hostId && project ? projectOwnerKey(hostId, project.id) : undefined,
      split,
    });
  };

  const renderSessionRow = (sess: SessionSummary, keyPrefix = 'proj') => {
    const sessAdapter = sess.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const isSelected = activeConvId === sess.conversationId && activeAdapterId === sessAdapter;
    const sessionKey = projectSessionKey(sessAdapter, sess.conversationId);
    const isRunning = runningSessionKeys.has(sessionKey);
    const projectId = projectForSession(serverProjects, sess)?.id;
    const unread = !isRunning && sessionHasUnread(
      sess.latestAssistantResponseAt, readState.baseline, readState.read[sessionKey],
      projectId === undefined ? undefined : readState.projectReadAllAt[projectId],
    );
    const label = adapterLabel(sessAdapter);
    const hidden = effectiveVisibility[projectSessionKey(sessAdapter, sess.conversationId)] === 'hidden';
    const completedAt = Math.max(liveCompletedAtByKey.get(sessionKey) ?? 0, sessionCompletedAt(sess));
    return (
      <div
        key={`${keyPrefix}:${sessAdapter}:${sess.conversationId}`}
        onClick={() => openSession(sess, false)}
        onContextMenu={(e) => {
          e.preventDefault();
          ctx.ui.showContextMenu(e.clientX, e.clientY, [
            {
              type: 'item',
              label: '현재 창에서 열기',
              icon: <MessageSquare size={13} />,
              onSelect: () => openSession(sess, false),
            },
            {
              type: 'item',
              label: '오른쪽 분할로 열기',
              icon: <Columns2 size={13} />,
              onSelect: () => openSession(sess, 'h'),
            },
            {
              type: 'item',
              label: '아래 분할로 열기',
              icon: <Rows2 size={13} />,
              onSelect: () => openSession(sess, 'v'),
            },
            { type: 'separator' },
            {
              type: 'item',
              label: '대화 제목 복사',
              icon: <Copy size={13} />,
              onSelect: () => void navigator.clipboard.writeText(sess.title),
            },
            {
              type: 'item',
              label: '세션 ID 복사',
              icon: <Copy size={13} />,
              onSelect: () => void navigator.clipboard.writeText(sess.conversationId),
            },
            { type: 'separator' },
            {
              type: 'item',
              label: hidden ? '세션 숨기기 해제' : '세션 숨기기',
              icon: hidden ? <Eye size={13} /> : <EyeOff size={13} />,
              onSelect: () => void setSessionVisibility(sess, hidden ? 'visible' : 'hidden'),
            },
            {
              type: 'item',
              label: '크루 목록에서 삭제',
              icon: <Trash2 size={13} />,
              danger: true,
              onSelect: () => setConfirmDelete(sess),
            },
          ]);
        }}
        className="group flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
        style={{
          background: isSelected ? 'var(--surface-active)' : undefined,
          color: isSelected ? 'var(--fg)' : 'var(--fg-soft)',
        }}
        title={`[${label}] ${sess.title}`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="w-1.5 h-1.5 shrink-0 relative">
            {unread && <span data-session-unread="true" role="img" aria-label="읽지 않은 응답" title="읽지 않은 응답"
              className="absolute inset-0 rounded-full" style={{ background: 'var(--danger)' }} />}
          </span>
          <SessionCliIcon adapterId={sessAdapter} />
          <span className={`truncate text-[13px] ${isSelected ? 'font-medium' : ''}`}>{sess.title}</span>
          {hidden && <EyeOff aria-label="숨긴 세션" size={12} className="shrink-0" />}
        </div>

        <div className="flex items-center shrink-0">
          {isRunning ? (
            <span
              className="inline-flex items-center group-hover:hidden"
              style={{ color: 'var(--accent-fg)' }}
              title="턴 실행 중"
              aria-label="턴 실행 중"
            >
              <Loader2 size={12} className="animate-spin" />
            </span>
          ) : (
            <span className="text-[11px] num group-hover:hidden" style={{ color: 'var(--muted)' }}
              title="마지막 응답 완료 시각">
              {completedAt > 0 ? fmtAgo(completedAt) : '시각 없음'}
            </span>
          )}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              openSession(sess, 'h');
            }}
            className="hidden group-hover:inline-flex p-0.5 rounded hover:bg-[var(--card)] cursor-pointer"
            style={{ color: 'var(--muted)' }}
            title="옆 창으로 분할 열기"
          >
            <Columns2 size={13} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {/* + 새 대화 화이트 필 버튼 */}
      <div className="px-1">
        <button
          type="button"
          onClick={() => ctx.workspace.openTab('chat')}
          className="w-full flex items-center gap-2 px-3 py-2 rounded-xl border text-[13px] font-medium cursor-pointer transition-colors hover:opacity-90"
          style={{
            background: 'var(--card)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-sm)',
            color: 'var(--fg)',
          }}
        >
          <Plus size={15} strokeWidth={2} />
          <span>새 대화</span>
        </button>
      </div>

      {/* 최근 활동 세션 (실행 중 우선 + 최근 사용 5개) */}
      {recentActiveSessions.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setRecentCollapsed((v) => !v)}
            aria-expanded={!recentCollapsed}
            className="w-full px-2 pt-1 pb-1 flex items-center justify-between text-[11.5px] cursor-pointer rounded hover:bg-[var(--surface-active)]"
            style={{ color: 'var(--muted)' }}
          >
            <span className="inline-flex items-center gap-1 font-medium">
              {recentCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              <Clock size={11} />
              <span>최근 활동 세션</span>
            </span>
            <span className="text-[10.5px] opacity-75">{recentActiveSessions.length}</span>
          </button>
          {!recentCollapsed && (
            <div className="space-y-0.5 mt-0.5">
              {recentActiveSessions.map((sess) => renderSessionRow(sess, 'recent'))}
            </div>
          )}
        </div>
      )}

      {/* 프로젝트 폴더 섹션 (기존 설정 6번 탭에서 사이드바로 승격!) */}
      <div>
        <div
          className="px-2 pt-1 pb-1 flex items-center justify-between text-[11.5px]"
          style={{ color: 'var(--muted)' }}
        >
          <span className="font-medium">{hostId ? '서버 프로젝트' : '프로젝트'}</span>
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => void handleAddProjectFolder()}
              className="p-1 rounded hover:bg-[var(--surface-active)] cursor-pointer"
              title="프로젝트 폴더 추가"
            >
              <FolderPlus size={12} />
            </button>
            <button
              type="button"
              onClick={() => { void refreshSessions(); void callProjects(PROJECT_RPC.list); void refreshActiveTurns(); }}
              className="p-1 rounded hover:bg-[var(--surface-active)] cursor-pointer"
              title="새로고침"
            >
              <RefreshCw size={11} className={loadingSessions || catalogBusy ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        {(catalogError || sessionError) && <p role="alert" className="px-2 py-1 text-xs text-red-500">{catalogError || sessionError}</p>}
        {legacySessions && <p role="status" className="px-2 py-1 text-xs" style={{ color: 'var(--muted)' }}>서버를 업데이트하면 프로젝트의 전체 기록을 볼 수 있습니다.</p>}
        {catalogBusy && !serverProjects.length && <p className="px-2 py-1 text-xs">서버 프로젝트 불러오는 중…</p>}
        {serverProjects.length === 0 ? (
          <button
            type="button"
            onClick={() => void handleAddProjectFolder()}
            className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12px] cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
            style={{ color: 'var(--muted)' }}
          >
            <FolderPlus size={13} />
            <span>프로젝트 폴더 추가...</span>
          </button>
        ) : (
          <div className="space-y-1">
            {orderedServerProjects.map((pg) => {
              const targetCwd = pg.path;
              const openProjectFiles = () => {
                ctx.workspace.openTab(PROJECT_FILES_PANE, { projectId: pg.id, projectName: pg.name, hostId }, { split: 'h' });
              };
              const key = projectOwnerKey(catalogHostId, pg.id);
              const items = projectSessions.get(pg.id) || [];
              const openNewChatInProject = async (split?: SplitDir) => {
                let cwd = targetCwd;
                try {
                  cwd = (await ctx.rpc.invoke<{ path: string }>(PROJECT_RPC.verify, {
                    hostId: catalogHostId, path: cwd, projectId: pg.id,
                  })).path;
                } catch (error) { ctx.ui.toast((error as Error).message, 'error'); return; }
                const init = { cwd, projectLabel: pg.name, projectOwnerKey: hostId ? key : undefined };
                ctx.workspace.openTab('chat', init, split ? { split } : { groupId: mainWorkspaceGroupId(useLayoutStore.getState()) });
              };
              return (
                <div key={key} className="space-y-0.5">
                  <div
                    draggable
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', pg.id);
                      setDragging(pg.id);
                    }}
                    onDragEnd={() => { setDragging(null); setDragTarget(null); }}
                    onDragOver={(event) => {
                      if (!dragging || dragging === pg.id) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = 'move';
                      const rect = event.currentTarget.getBoundingClientRect();
                      const placement = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                      if (dragTarget?.id !== pg.id || dragTarget.placement !== placement) {
                        setDragTarget({ id: pg.id, placement });
                      }
                    }}
                    onDragLeave={(event) => {
                      if (dragTarget?.id === pg.id &&
                        !(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) {
                        setDragTarget(null);
                      }
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      if (dragging && dragging !== pg.id) {
                        const rect = event.currentTarget.getBoundingClientRect();
                        const placement = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
                        reorderLocalProject(dragging, pg.id, placement);
                      }
                      setDragging(null);
                      setDragTarget(null);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      ctx.ui.showContextMenu(e.clientX, e.clientY, [
                        {
                          type: 'item',
                          label: `${pg.name}에서 새 대화`,
                          icon: <MessageSquare size={13} />,
                          onSelect: () => openNewChatInProject(),
                        },
                        {
                          type: 'item',
                          label: '오른쪽 분할로 새 대화',
                          icon: <Columns2 size={13} />,
                          onSelect: () => openNewChatInProject('h'),
                        },
                        ...(targetCwd
                          ? [
                              {
                                type: 'item' as const,
                                label: hostId ? '서버 폴더 탐색' : '파일 탐색기에서 열기',
                                icon: <FolderOpen size={13} />,
                                onSelect: () => {
                                  if (hostId) setPicker({ path: targetCwd, browseOnly: true });
                                  else void ctx.rpc.invoke('sidebar-workspace:showInFolder', { targetPath: targetCwd });
                                },
                              },
                            ]
                          : []),
                        { type: 'separator' },
                        { type: 'item', label: '프로젝트 이름 바꾸기', icon: <Pencil size={13} />,
                          onSelect: () => setRename({ id: pg.id, name: pg.name }) },
                        { type: 'item', label: '모두 읽음', icon: <CheckCheck size={13} />,
                          onSelect: () => markProjectRead(pg.id) },
                        { type: 'item', label: '프로젝트 지침 설정', icon: <Pencil size={13} />,
                          onSelect: () => { setCatalogError(''); setInstructionsDraft({ id: pg.id, instructions: pg.instructions ?? '' }); } },
                        { type: 'item', label: '프로젝트 파일 탐색기', icon: <Files size={13} />, onSelect: openProjectFiles },
                        { type: 'item', label: pg.showHidden ? '숨긴 세션 표시 끄기' : '숨긴 세션 표시', icon: <Eye size={13} />,
                          onSelect: () => void callProjects(PROJECT_RPC.update, { id: pg.id, showHidden: !pg.showHidden }) },
                        { type: 'item', label: '프로젝트 목록에서 제거', icon: <Trash2 size={13} />, danger: true,
                          onSelect: () => void callProjects(PROJECT_RPC.remove, { id: pg.id }) },
                      ]);
                    }}
                    className="group flex items-center justify-between gap-1 px-2.5 py-1 text-[12.5px] font-medium rounded-lg hover:bg-[var(--surface-active)] cursor-grab active:cursor-grabbing"
                    style={{
                      color: 'var(--fg-soft)',
                      opacity: dragging === pg.id ? 0.55 : undefined,
                      boxShadow: dragTarget?.id === pg.id
                        ? `inset 0 ${dragTarget.placement === 'before' ? '2px' : '-2px'} 0 var(--accent)`
                        : undefined,
                    }}
                  >
                    <button type="button" aria-expanded={!(pg.id in collapsedMap ? collapsedMap[pg.id] : Boolean(pg.collapsed))} title={targetCwd}
                      className="flex flex-1 min-w-0 items-center gap-1.5 text-left cursor-pointer"
                      onClick={() => {
                        const cur = pg.id in collapsedMap ? collapsedMap[pg.id] : Boolean(pg.collapsed);
                        setCollapsedMap((prev) => ({ ...prev, [pg.id]: !cur }));
                      }}>
                      {(pg.id in collapsedMap ? collapsedMap[pg.id] : Boolean(pg.collapsed)) ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                      <Folder size={13} style={{ color: 'var(--muted)' }} className="shrink-0" />
                      <span className="truncate">{pg.name}</span>
                    </button>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <button type="button" onClick={openProjectFiles} title={`${pg.name} 파일 탐색기`}
                        aria-label={`${pg.name} 파일 탐색기`}
                        className="p-0.5 rounded opacity-60 hover:bg-[var(--card)] hover:opacity-100 cursor-pointer"
                        style={{ color: 'var(--muted)' }}><Files size={13} /></button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openNewChatInProject();
                        }}
                        className="p-0.5 rounded opacity-60 group-hover:opacity-100 hover:bg-[var(--card)] cursor-pointer transition-opacity"
                        style={{ color: 'var(--muted)' }}
                        title={`${pg.name}에서 새 대화`}
                        aria-label={`${pg.name}에서 새 대화`}
                      >
                        <Plus size={13} />
                      </button>
                    </div>
                  </div>
                  {!(pg.id in collapsedMap ? collapsedMap[pg.id] : Boolean(pg.collapsed)) && items.length > 0 && (() => {
                    const isExpanded = Boolean(expandedProjects[pg.id]);
                    const visibleItems = isExpanded ? items : items.slice(0, 5);
                    const hiddenCount = items.length - 5;
                    return (
                      <div className="pl-4 space-y-0.5">
                        {visibleItems.map((sess) => renderSessionRow(sess, pg.id))}
                        {hiddenCount > 0 && (
                          <button
                            type="button"
                            onClick={() => setExpandedProjects((prev) => ({ ...prev, [pg.id]: !isExpanded }))}
                            className="w-full text-left px-2.5 py-1 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface-active)] transition-colors"
                            style={{ color: 'var(--muted)' }}
                          >
                            {isExpanded ? '접기' : `더보기 (${hiddenCount}개 더)`}
                          </button>
                        )}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {hostId && picker && (
        <RemoteDirectoryPicker hostId={hostId} invoke={ctx.rpc.invoke} initialPath={picker.path}
          title={picker.browseOnly ? '서버 프로젝트 폴더' : '서버 프로젝트 등록'}
          onCancel={() => setPicker(null)}
          onChoose={(path) => {
            setPicker(null);
            if (!picker.browseOnly) void callProjects(PROJECT_RPC.create, { path });
          }} />
      )}

      {instructionsDraft && createPortal(
        <div className="fixed inset-0 z-[200] grid place-items-center bg-black/45 p-4"
          onClick={() => { if (!catalogBusy) setInstructionsDraft(null); }}>
          <form role="dialog" aria-modal="true" aria-label="프로젝트 지침 설정"
            className="w-full max-w-lg space-y-3 rounded-xl border p-4"
            style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); if (!catalogBusy) setInstructionsDraft(null); } }}
            onSubmit={(e) => {
              e.preventDefault();
              if (!catalogBusy) void callProjects(PROJECT_RPC.update, instructionsDraft).then((ok) => {
                if (ok) setInstructionsDraft((draft) => draft === instructionsDraft ? null : draft);
              });
            }}>
            <label className="block text-sm">프로젝트 지침 (Markdown)
              <textarea autoFocus rows={10} value={instructionsDraft.instructions} readOnly={catalogBusy}
                onChange={(e) => setInstructionsDraft({ ...instructionsDraft, instructions: e.target.value })}
                className="mt-1 block w-full rounded border px-2 py-1.5 text-xs"
                style={{ borderColor: 'var(--border)' }} />
            </label>
            {catalogError && <p role="alert" className="text-xs text-red-500">{catalogError}</p>}
            <div className="flex justify-end gap-2 text-xs">
              <button type="button" disabled={catalogBusy} className="cursor-pointer rounded px-3 py-1.5"
                onClick={() => setInstructionsDraft(null)}>취소</button>
              <button type="submit" disabled={catalogBusy} className="cursor-pointer rounded px-3 py-1.5 disabled:opacity-50"
                style={{ background: 'var(--surface-active)' }}>저장</button>
            </div>
          </form>
        </div>, document.body,
      )}

      {rename && createPortal(
        <div className="fixed inset-0 z-[200] grid place-items-center bg-black/45 p-4"
          onClick={() => setRename(null)}>
          <form role="dialog" aria-modal="true" aria-label="프로젝트 이름 바꾸기"
            className="w-full max-w-sm space-y-3 rounded-xl border p-4"
            style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setRename(null); } }}
            onSubmit={(e) => {
              e.preventDefault();
              void callProjects(PROJECT_RPC.update, rename).then((ok) => { if (ok) setRename(null); });
            }}>
            <label className="block text-sm">프로젝트 이름
              <input autoFocus maxLength={120} value={rename.name}
                onChange={(e) => setRename({ id: rename.id, name: e.target.value })}
                className="mt-1 block w-full rounded border px-2 py-1.5 text-xs"
                style={{ borderColor: 'var(--border)' }} />
            </label>
            {catalogError && <p role="alert" className="text-xs text-red-500">{catalogError}</p>}
            <div className="flex justify-end gap-2 text-xs">
              <button type="button" className="cursor-pointer rounded px-3 py-1.5" onClick={() => setRename(null)}>취소</button>
              <button type="submit" className="cursor-pointer rounded px-3 py-1.5 disabled:opacity-50"
                style={{ background: 'var(--surface-active)' }} disabled={!rename.name.trim() || catalogBusy}>저장</button>
            </div>
          </form>
        </div>, document.body,
      )}

      {confirmDelete && createPortal(
        <div className="fixed inset-0 z-[200] grid place-items-center bg-black/45 p-4" onClick={() => setConfirmDelete(null)}>
          <section role="alertdialog" aria-modal="true" aria-label="크루 목록에서 삭제"
            className="w-full max-w-sm space-y-3 rounded-xl border p-4"
            style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => { if (event.key === 'Escape') setConfirmDelete(null); }}>
            <h2 className="text-sm font-semibold">크루 목록에서 삭제</h2>
            <p className="text-xs break-words">‘{confirmDelete.title}’ 세션은 숨긴 세션에도 표시되지 않습니다. 원본 하네스 대화는 지우지 않습니다.</p>
            {catalogError && <p role="alert" className="text-xs text-red-500">{catalogError}</p>}
            <div className="flex justify-end gap-2 text-xs">
              <button autoFocus type="button" className="cursor-pointer rounded px-3 py-1.5"
                onClick={() => setConfirmDelete(null)}>취소</button>
              <button type="button" disabled={catalogBusy} className="cursor-pointer rounded px-3 py-1.5 text-red-500"
                onClick={() => void setSessionVisibility(confirmDelete, 'removed').then((ok) => { if (ok) setConfirmDelete(null); })}>
                목록에서 삭제
              </button>
            </div>
          </section>
        </div>, document.body,
      )}
    </div>
  );
};
