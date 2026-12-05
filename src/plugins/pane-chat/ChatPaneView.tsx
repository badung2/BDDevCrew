import { ChatSearchBar } from './ChatSearchBar';
import { TurnScrollRail } from './TurnScrollRail';
import { ContextDetailModal } from './ContextDetailModal';
import { ContextEfficiencyBanner } from './ContextEfficiencyBanner';
import { evaluateContextEfficiency, type ContextEfficiencyResult } from '../../shared/contextEfficiency';
import { buildContextBreakdown } from './contextBreakdown';
import { ContextGaugePopover, contextColor, contextPct } from './ContextGaugePopover';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowRight,
  AtSign,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  Copy,
  FileText,
  Files,
  Folder,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  MessageSquare,
  Minimize2,
  Paperclip,
  Pencil,
  Plus,
  Rows2,
  Shield,
  Sparkles,
  SquareSlash,
  Terminal,
  Trash2,
} from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  getDeskKernelBridge,
  PANE_WIDGET_ANCHORS,
  SlotOutlet,
  useCommandRegistry,
  useIntrospectionStore,
  useLayoutStore,
  useSlotRegistry,
  type ContextMenuItemDescriptor,
  type DeskClientContext,
  type PaneComponentProps,
  type RuntimeAssetsProjection,
  type RuntimeContextAsset,
} from '../../kernel/client';
import type { ChatMessage, ChatMode, SessionMetrics } from '../../shared/types';
import { CREW_PLUGIN_RPC, type CrewPluginStateSnapshot } from '../../shared/crewPluginProtocol';
import { agentRpc, type AgentLoadedSession } from '../../shared/agentProtocol';
import { fmtKo } from '../../utils/formatKo';
import { AssistantTurnView, StepsChecklistView, UserMessageBubble } from './AssistantTurnView';
import { SubagentPanel } from './SubagentPanel';
import { PinnedA2uiDock } from './a2ui/Answer';
import { extractMessageA2uiSurfaces, getAssistantA2uiText, type ActiveA2uiMessage } from './a2ui/activeMessage';
import { ChatPaneActiveContext, ComposerAttachmentStrip } from './AttachmentThumbnail';
import { ModelPickerPopover } from './ModelPickerPopover';
import { canValidateModelDefaults, rememberModel, resolveNewChatModel } from './modelDefaults';
import { WorkflowRulePicker } from './WorkflowRulePicker';
import { SUBAGENT_ACTIVITY_PANE, useSubagentStore } from '../pane-subagent-activity/subagentStore';
import { QuestionPromptCard } from './QuestionPromptCard';
import { PermissionPromptCard } from './PermissionPromptCard';
import { useChatSessionStore, type ChatTabState, type QueuedPromptItem } from './chatStore';
import type { PaneChatConfig } from './manifest';
import {
  builtinSlashCommandsForAdapter,
  formatModelDisplayLabel,
  groupModelsIntoFamilies,
  type SlashCommandItem,
} from './modelCatalog';

import {
  CHAT_REMOTE_FILES, MAX_CHAT_ATTACHMENTS, MAX_CHAT_UPLOAD_BYTES, type MentionFileEntry,
} from '../../shared/chatRemoteFiles';
import { RemoteDirectoryPicker } from '../../remote/RemoteDirectoryPicker';
import { PROJECT_RPC, projectOwnerKey, type ProjectEntry } from '../../shared/projectProtocol';
import { PROJECT_FILES_PANE } from '../pane-project-files';
import { uploadChatFile } from './remoteUploads';
import { getUserTurnEntry, isTaskNotificationMessage } from './remoteHistory';

const INITIAL_MESSAGE_COUNT = 40;
const MESSAGE_PAGE_SIZE = 30;
const transcriptPositions = new Map<string, { startId: string; top: number; stick: boolean; anchorCount: number }>();
const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_QUEUE: QueuedPromptItem[] = [];

const EFFORT_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'xHigh',
  max: 'Max',
  ultra: 'Ultra',
};

const MODE_OPTIONS: Array<{ value: ChatMode; label: string; desc: string }> = [
  { value: 'turbo', label: '터보', desc: '모든 도구 자동 실행' },
  { value: 'auto', label: '자동', desc: '안전 기준 자동 승인' },
  { value: 'accept-edits', label: '편집 허용', desc: '파일 편집 자동 허용' },
  { value: 'plan', label: '계획', desc: '읽기·계획 전용' },
  { value: 'strict', label: '엄격', desc: '샌드박스 제한 실행' },
];

function hasExternalFilePayload(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types || []);
  if (types.includes('Files')) return true;
  if (dt.items && Array.from(dt.items).some((it) => it.kind === 'file')) return true;
  return false;
}

function parseFileUriList(raw: string): string[] {
  const out: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.toLowerCase().startsWith('file://')) {
      try {
        const u = new URL(trimmed);
        const decoded = decodeURIComponent(u.pathname);
        if (decoded) out.push(decoded);
      } catch {
        // ignore invalid URI
      }
    }
  }
  return out;
}

function readFileAsDataUrl(file: File): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(file);
  });
}

export interface ChatPaneViewProps extends PaneComponentProps<ChatTabState> {
  ctx: DeskClientContext<PaneChatConfig>;
}

export const ChatPaneView: React.FC<ChatPaneViewProps> = ({ groupId, tab, active, updateState, ctx }) => {
  const activeRef = useRef(active);
  activeRef.current = active;
  const state = tab.state;
  const hostId = getDeskKernelBridge()?.env.workspaceHostId;
  const sessionId = state.sessionId;
  const adapterId = state.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
  const externalSessionId = state.externalSessionId ?? state.agyConversationId ?? null;

  const cfg = ctx.config.useConfig();
  const messages = useChatSessionStore((s) => s.messagesBySession[sessionId]) ?? EMPTY_MESSAGES;
  const queuedPrompts = useChatSessionStore((s) => s.queuedPromptsBySession[sessionId]) ?? EMPTY_QUEUE;
  const metrics = useChatSessionStore((s) => s.metricsBySession[sessionId]);
  const isRunning = useChatSessionStore((s) => Boolean(s.runningSessions[sessionId]));
  const [subagentsConnected, setSubagentsConnected] = useState(true);
  useEffect(() => {
    const offDisconnected = ctx.bus.subscribe('daemon:disconnected', () => setSubagentsConnected(false));
    const offConnected = ctx.bus.subscribe('daemon:reconnected', () => setSubagentsConnected(true));
    return () => { void offDisconnected(); void offConnected(); };
  }, [ctx.bus]);
  const authPrompt = useChatSessionStore((s) => s.authPrompts[sessionId]);
  const permissionPrompt = useChatSessionStore((s) => s.permissionPrompts[sessionId]);
  const questionPrompt = useChatSessionStore((s) => s.questionPrompts[sessionId]);
  const notices = useChatSessionStore((s) => s.noticesBySession[sessionId]);
  const errorText = useChatSessionStore((s) => s.errorsBySession[sessionId]);
  const availableAdapters = useChatSessionStore((s) => s.availableAdapters);
  const currentAdapter = availableAdapters.find((a) => a.id === adapterId) || null;
  const adapterAvailable = Boolean(currentAdapter);
  const availableModels = useChatSessionStore(
    (s) => s.availableModelsByAdapter[adapterId] ?? s.availableModels
  );
  const modelCatalog = useChatSessionStore((s) => s.modelCatalogByAdapter[adapterId]);
  useEffect(() => {
    if (state.pendingModelDefaults !== true || !canValidateModelDefaults(modelCatalog) || isRunning) return;
    const selection = resolveNewChatModel(adapterId, modelCatalog.models, { ...state, hasMessages: messages.length > 0 });
    if (selection) updateState({ ...selection, pendingModelDefaults: false });
  }, [adapterId, isRunning, messages.length, modelCatalog, state, updateState]);
  const availableCommands = useChatSessionStore((s) => s.availableCommands);
  const refreshModels = useChatSessionStore((s) => s.refreshModels);
  const sendPrompt = useChatSessionStore((s) => s.sendPrompt);
  const removeQueuedPrompt = useChatSessionStore((s) => s.removeQueuedPrompt);
  const updateQueuedPrompt = useChatSessionStore((s) => s.updateQueuedPrompt);
  const sendQueuedNow = useChatSessionStore((s) => s.sendQueuedNow);
  const cancelTurn = useChatSessionStore((s) => s.cancelTurn);
  const submitAuthCode = useChatSessionStore((s) => s.submitAuthCode);
  const startCliLogin = useChatSessionStore((s) => s.startCliLogin);
  const cancelCliLogin = useChatSessionStore((s) => s.cancelCliLogin);
  const dismissAuthPrompt = useChatSessionStore((s) => s.dismissAuthPrompt);
  const respondPermission = useChatSessionStore((s) => s.respondPermission);
  const respondQuestion = useChatSessionStore((s) => s.respondQuestion);
  const dismissNotice = useChatSessionStore((s) => s.dismissNotice);
  const hydrateSession = useChatSessionStore((s) => s.hydrateSession);
  const setSessionMetrics = useChatSessionStore((s) => s.setSessionMetrics);

  const groups = useLayoutStore((s) => s.groups);
  const splitGroup = useLayoutStore((s) => s.splitGroup);
  const addTabToGroup = useLayoutStore((s) => s.addTabToGroup);
  const closeSplitPane = useLayoutStore((s) => s.closeSplitPane);
  const registeredPaneTypes = useSlotRegistry((s) => s.paneTypes);
  const contextMenuContribs = useSlotRegistry((s) => s.bySlot['context-menu.item']);
  const runtimeAssets = useIntrospectionStore(
    (s) => s.snapshot?.runtimeAssetsByAdapter?.[adapterId]?.assets
  );

  const draftStorageKey = `bddevcrew:chat-draft:v1:${sessionId}`;
  const [input, setInput] = useState(() => {
    if (state.initialPrompt) return state.initialPrompt;
    try {
      return localStorage.getItem(`bddevcrew:chat-draft:v1:${sessionId}`) || '';
    } catch {
      return '';
    }
  });
  const draftRef = useRef({ key: draftStorageKey, value: input });
  const flushDraft = useCallback((key: string, value: string) => {
    try {
      if (value) localStorage.setItem(key, value);
      else localStorage.removeItem(key);
    } catch { /* ignore storage quota */ }
  }, []);
  useLayoutEffect(() => () => {
    const draft = draftRef.current;
    if (draft.key === draftStorageKey) flushDraft(draft.key, draft.value);
  }, [draftStorageKey, flushDraft]);
  useLayoutEffect(() => {
    if (draftRef.current.key !== draftStorageKey) {
      let value = '';
      try { value = localStorage.getItem(draftStorageKey) || ''; } catch { /* ignore storage errors */ }
      draftRef.current = { key: draftStorageKey, value };
      setInput(value);
      return;
    }
    draftRef.current = { key: draftStorageKey, value: input };
    const timer = window.setTimeout(() => flushDraft(draftStorageKey, input), 300);
    return () => window.clearTimeout(timer);
  }, [draftStorageKey, input, flushDraft]);
  const [authCode, setAuthCode] = useState('');
  const [attachedImages, setAttachedImages] = useState<string[]>([]);
  const [remotePicker, setRemotePicker] = useState<'dir' | 'file' | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [fileStatus, setFileStatus] = useState('');
  const uploadRef = useRef<AbortController | null>(null);
  const uploadInput = useRef<HTMLInputElement | null>(null);
  const stagedUploads = useRef(new Map<string, string>());
  useEffect(() => () => {
    uploadRef.current?.abort();
    for (const id of stagedUploads.current.values()) {
      void ctx.rpc.invoke(CHAT_REMOTE_FILES.discard, { hostId, id }).catch(() => {});
    }
    stagedUploads.current.clear();
  }, [ctx.rpc, hostId, sessionId]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [contextGaugeOpen, setContextGaugeOpen] = useState(false);
  const [contextDetailOpen, setContextDetailOpen] = useState(false);
  const [contextAssets, setContextAssets] = useState<RuntimeContextAsset[] | null>(null);
  const contextCategories = useMemo(() => buildContextBreakdown(metrics, messages, contextAssets ?? runtimeAssets ?? []), [metrics, messages, contextAssets, runtimeAssets]);
  useEffect(() => {
    if ((!active && !contextGaugeOpen && !contextDetailOpen) || !adapterAvailable) return;
    let cancelled = false;
    void ctx.rpc.invoke<RuntimeAssetsProjection>(agentRpc(adapterId, 'assets.scan'), { cwd: state.cwd }).then(projection => { if (!cancelled && Array.isArray(projection?.assets)) setContextAssets(projection.assets); }).catch(() => {});
    return () => { cancelled = true; };
  }, [active, contextGaugeOpen || contextDetailOpen, adapterAvailable, adapterId, state.cwd, ctx.rpc]);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [isFileDragOver, setIsFileDragOver] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState(false);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionItems, setMentionItems] = useState<MentionFileEntry[]>([]);
  const [crewPlugins, setCrewPlugins] = useState<CrewPluginStateSnapshot>({ mcps: [], skills: [], connectors: [] });
  const crewRequestRef = useRef(0);
  const refreshCrewPlugins = useCallback(() => {
    const request = ++crewRequestRef.current;
    void ctx.rpc.invoke<CrewPluginStateSnapshot>(CREW_PLUGIN_RPC.STATE_GET, { hostId: hostId || 'local' })
      .then((snapshot) => { if (request === crewRequestRef.current) setCrewPlugins(snapshot); })
      .catch(() => {});
  }, [ctx.rpc, hostId]);
  useEffect(() => {
    refreshCrewPlugins();
    return () => { crewRequestRef.current++; };
  }, [refreshCrewPlugins, sessionId]);
  const [queueCardCollapsed, setQueueCardCollapsed] = useState(false);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');
  const pendingContextAdvice = useChatSessionStore((s) => s.pendingContextAdviceBySession[sessionId] ?? null);
  const setPendingContextAdviceStore = useChatSessionStore((s) => s.setPendingContextAdvice);
  const setSessionAssetTokens = useChatSessionStore((s) => s.setSessionAssetTokens);
  const activeAssetTokens = useMemo(
    () => (contextAssets ?? runtimeAssets ?? []).filter((a) => a.enabled).reduce((sum, a) => sum + Math.max(0, a.promptTokens || 0), 0),
    [contextAssets, runtimeAssets],
  );
  useEffect(() => {
    setSessionAssetTokens(sessionId, activeAssetTokens);
  }, [sessionId, activeAssetTokens, setSessionAssetTokens]);

  const setPendingContextAdvice = useCallback(
    (advice: { text: string; attachments: string[]; delivery?: 'queue' | 'immediate'; fromQueue?: boolean; a2uiEnabled?: boolean; result: ContextEfficiencyResult } | null) => {
      setPendingContextAdviceStore(sessionId, advice);
    },
    [sessionId, setPendingContextAdviceStore]
  );
  useEffect(() => { setPendingContextAdvice(null); }, [sessionId, active]);
  const [pendingSwitch, setPendingSwitch] = useState<{ patch: Partial<ChatTabState>; label: string } | null>(null);
  const [unpinnedStepsMsgId, setUnpinnedStepsMsgId] = useState<string | null>(null);
  const [a2uiPin, setA2uiPin] = useState<{ sessionId: string; messageId: string; pinned: boolean }>();

  const pinnedSteps = useMemo(() => {
    const last = messages.at(-1);
    if (!last || last.role !== 'assistant' || (!last.streaming && !isRunning) || unpinnedStepsMsgId === last.id) return null;
    const block = last.blocks?.slice().reverse().find((b) => b.type === 'steps' && b.items.length > 0);
    if (!block || block.type !== 'steps') return null;
    return { messageId: last.id, items: block.items };
  }, [messages, isRunning, unpinnedStepsMsgId]);

  const a2uiHistory = useMemo(() => {
    let active: ActiveA2uiMessage | null = null;
    const before: Array<string | undefined> = [];
    for (const message of messages) {
      if (message.role === 'user') {
        before.push(active ? getAssistantA2uiText(active.message) : undefined);
        if (!isTaskNotificationMessage(message)) active = null;
      } else {
        before.push(undefined);
        if (message.streaming) active = null;
        else {
          const surfaces = extractMessageA2uiSurfaces(message);
          if (surfaces.length) active = { message, surfaces };
        }
      }
    }
    return { before, active };
  }, [messages]);
  const activeA2ui = isRunning ? null : a2uiHistory.active;

  const pinnedA2ui = useMemo(() => {
    if (!activeA2ui) return null;
    const target = activeA2ui.message;
    const manual = a2uiPin?.sessionId === sessionId && a2uiPin.messageId === target.id ? a2uiPin.pinned : undefined;
    if (!(manual ?? (cfg.a2uiAutoPin !== false))) return null;
    return { messageId: target.id, surfaces: activeA2ui.surfaces };
  }, [activeA2ui, a2uiPin, sessionId, cfg.a2uiAutoPin]);

  const [messageWindow, setMessageWindow] = useState<{ sessionId: string; startId: string } | null>(null);
  const savedPosition = transcriptPositions.get(sessionId);
  const windowStartId = messageWindow?.sessionId === sessionId ? messageWindow.startId : savedPosition?.startId;
  const windowIndex = windowStartId ? messages.findIndex((message) => message.id === windowStartId) : -1;
  const [searchSession, setSearchSession] = useState<string | null>(null);
  const searchHasQuery = searchSession === sessionId;
  const historyStart = windowIndex >= 0 ? windowIndex : Math.max(0, messages.length - INITIAL_MESSAGE_COUNT);
  const visibleStart = searchHasQuery ? 0 : historyStart;
  const pendingPrependRef = useRef<{ sessionId: string; height: number; top: number; anchor: HTMLElement | null; anchorTop: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const transcriptContentRef = useRef<HTMLDivElement | null>(null);
  const turnSpacerRef = useRef<HTMLDivElement>(null);
  const turnJumpActiveRef = useRef(false);
  const resetTurnSpacer = useCallback(() => {
    turnJumpActiveRef.current = false;
    if (turnSpacerRef.current) turnSpacerRef.current.style.height = '0px';
  }, []);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const bottomRafRef = useRef<number | null>(null);
  const pendingTurnRef = useRef<{ sessionId: string; id: string } | null>(null);
  const jumpSettleRef = useRef<{ rafId: number | null; timerId: number | null; observer: ResizeObserver | null } | null>(null);
  const suppressScrollUntilRef = useRef(0);
  const [selectedTurn, setSelectedTurn] = useState<{ sessionId: string; id: string } | null>(null);
  const cancelJumpSettle = useCallback(() => {
    const settle = jumpSettleRef.current;
    if (!settle) return;
    if (settle.rafId !== null) cancelAnimationFrame(settle.rafId);
    if (settle.timerId !== null) window.clearTimeout(settle.timerId);
    settle.observer?.disconnect();
    jumpSettleRef.current = null;
  }, []);
  const clearTurnSelection = useCallback(() => {
    turnJumpActiveRef.current = false;
    cancelJumpSettle();
    suppressScrollUntilRef.current = 0;
    setSelectedTurn(null);
  }, [cancelJumpSettle]);
  const userTurns = useMemo(
    () => messages.flatMap((message) => {
      const entry = getUserTurnEntry(message);
      return entry ? [entry] : [];
    }),
    [messages],
  );
  const lastScrollTopRef = useRef(0);
  const scrollAnchorMsgCountRef = useRef(0);
  const [scrollAway, setScrollAway] = useState<{ active: boolean; newMessages: number; belowLines: number }>({ active: false, newMessages: 0, belowLines: 0 });
  const initialBottomSettledRef = useRef(false);
  const currentWindowStartRef = useRef('');
  if (messageWindow?.sessionId === sessionId || !currentWindowStartRef.current) currentWindowStartRef.current = messages[historyStart]?.id ?? '';
  const restoredSessionRef = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const dragDepthRef = useRef(0);
  const isComposingRef = useRef(false);
  const compositionDataRef = useRef('');
  const postSubmitGuardUntilRef = useRef(0);

  // Consume one-shot initialPrompt (e.g. from X-Ray "Ask Agent") so it does not repeat on reload
  useEffect(() => {
    if (state.initialPrompt) {
      setInput(state.initialPrompt);
      updateState({ initialPrompt: undefined });
      if (active) textareaRef.current?.focus();
    }
  }, [state.initialPrompt, updateState]);

  // Listen for `chat:prefill-prompt` from Plugin Studio / UI X-Ray "이 플러그인 수정 에이전트에 묻기"
  useEffect(() => {
    const unsub = ctx.bus.subscribe<{
      groupId?: string | null;
      tabId?: string | null;
      cwd?: string;
      prompt?: string;
    }>('chat:prefill-prompt', (env) => {
      const p = env.payload;
      if (!p?.prompt) return;
      if (p.tabId && p.tabId !== tab.id) return;
      if (!p.tabId && p.groupId && p.groupId !== groupId) return;
      setInput(p.prompt);
      if (p.cwd) updateState({ cwd: p.cwd });
      requestAnimationFrame(() => textareaRef.current?.focus());
    });
    return () => {
      void unsub();
    };
  }, [ctx.bus, groupId, tab.id, updateState]);

  const cancelBottomAlignment = useCallback(() => {
    if (bottomRafRef.current !== null) {
      cancelAnimationFrame(bottomRafRef.current);
      bottomRafRef.current = null;
    }
  }, []);

  const scheduleBottomAlignment = useCallback(() => {
    if (!stickToBottomRef.current || bottomRafRef.current !== null) return;
    bottomRafRef.current = requestAnimationFrame(() => {
      bottomRafRef.current = null;
      const el = scrollRef.current;
      if (!el || !stickToBottomRef.current || !el.clientHeight) return;
      const bottom = Math.max(0, el.scrollHeight - (turnSpacerRef.current?.offsetHeight ?? 0) - el.clientHeight);
      // A touch or scrollbar drag can move the viewport before its scroll event.
      if (el.scrollTop < lastScrollTopRef.current - 0.5 && el.scrollTop < bottom - 1) return;
      if (Math.abs(el.scrollTop - bottom) > 0.5) el.scrollTop = bottom;
      lastScrollTopRef.current = el.scrollTop;
    });
  }, []);

  const updateScrollAway = useCallback((msgCount: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const dist = Math.max(0, el.scrollHeight - (turnSpacerRef.current?.offsetHeight ?? 0) - el.scrollTop - el.clientHeight);
    if (dist < 48) {
      setScrollAway((prev) => (prev.active ? { active: false, newMessages: 0, belowLines: 0 } : prev));
      return;
    }
    const belowLines = Math.max(1, Math.round(dist / 22));
    const newMessages = Math.max(0, msgCount - scrollAnchorMsgCountRef.current);
    setScrollAway((prev) =>
      prev.active && prev.newMessages === newMessages && prev.belowLines === belowLines
        ? prev
        : { active: true, newMessages, belowLines }
    );
  }, []);

  useLayoutEffect(() => {
    setSelectedTurn(null);
    const saved = transcriptPositions.get(sessionId);
    const el = scrollRef.current;
    pendingPrependRef.current = null;
    pendingTurnRef.current = null;
    resetTurnSpacer();
    cancelJumpSettle();
    suppressScrollUntilRef.current = 0;
    lastScrollTopRef.current = el?.scrollTop ?? 0;
    currentWindowStartRef.current = messages[historyStart]?.id ?? '';
    cancelBottomAlignment();
    restoredSessionRef.current = saved && messages.length > 0 ? sessionId : null;
    stickToBottomRef.current = saved?.stick ?? true;
    initialBottomSettledRef.current = Boolean(restoredSessionRef.current);
    scrollAnchorMsgCountRef.current = saved?.anchorCount ?? 0;
    if (el && restoredSessionRef.current && saved) {
      if (saved.stick) scheduleBottomAlignment();
      else el.scrollTop = saved.top;
      lastScrollTopRef.current = el.scrollTop;
      if (!saved.stick) updateScrollAway(messages.length);
    }
    return () => {
      const current = scrollRef.current;
      if (current && currentWindowStartRef.current) {
        transcriptPositions.set(sessionId, {
          startId: currentWindowStartRef.current, top: current.scrollTop,
          stick: stickToBottomRef.current, anchorCount: scrollAnchorMsgCountRef.current,
        });
      }
    };
  // The cleanup deliberately captures the session while reading the latest scroll refs.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  // Keep the first visible message stable as new messages arrive or history is reconciled.
  useLayoutEffect(() => {
    if (!searchHasQuery && messages[visibleStart] && (messageWindow?.sessionId !== sessionId || windowIndex < 0)) {
      setMessageWindow({ sessionId, startId: messages[visibleStart].id });
    }
    const pending = pendingPrependRef.current;
    if (pending) {
      pendingPrependRef.current = null;
      const el = scrollRef.current;
      if (el && pending.sessionId === sessionId) {
        const anchor = pending.anchor;
        if (anchor && el.contains(anchor)) {
          el.scrollTop += anchor.getBoundingClientRect().top - pending.anchorTop;
        } else {
          el.scrollTop = pending.top + el.scrollHeight - pending.height;
        }
        lastScrollTopRef.current = el.scrollTop;
      }
    }
  }, [sessionId, messages, visibleStart, messageWindow, windowIndex, searchHasQuery]);

  const loadEarlierMessages = useCallback(() => {
    const el = scrollRef.current;
    if (!el || visibleStart <= 0 || pendingPrependRef.current) return;
    cancelBottomAlignment();
    cancelJumpSettle();
    suppressScrollUntilRef.current = 0;
    if (stickToBottomRef.current) scrollAnchorMsgCountRef.current = messages.length;
    stickToBottomRef.current = false;
    const anchor = el.querySelector<HTMLElement>('[data-msg-anchor-id]');
    pendingPrependRef.current = {
      sessionId, height: el.scrollHeight, top: el.scrollTop,
      anchor, anchorTop: anchor?.getBoundingClientRect().top ?? 0,
    };
    setMessageWindow({ sessionId, startId: messages[Math.max(0, visibleStart - MESSAGE_PAGE_SIZE)].id });
  }, [cancelBottomAlignment, cancelJumpSettle, messages, sessionId, visibleStart]);

  const alignTurnToTop = useCallback((id: string): boolean => {
    const el = scrollRef.current;
    const anchor = el?.querySelector<HTMLElement>(`[data-msg-anchor-id="${CSS.escape(id)}"]`);
    if (!el || !anchor) return false;
    const delta = anchor.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    const nextTop = Math.max(0, el.scrollTop + delta);
    const spacer = turnSpacerRef.current;
    if (spacer) {
      // The spacer starts at the real end of the transcript, even when it is shorter than the viewport.
      const contentEnd = spacer.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      spacer.style.height = `${Math.max(0, Math.ceil(nextTop + el.clientHeight - contentEnd))}px`;
    }
    if (Math.abs(el.scrollTop - nextTop) > 0.5) {
      el.scrollTop = nextTop;
    }
    lastScrollTopRef.current = el.scrollTop;
    updateScrollAway(messages.length);
    return true;
  }, [messages.length, updateScrollAway]);

  const scrollToTurn = useCallback((id: string) => {
    cancelJumpSettle();
    suppressScrollUntilRef.current = performance.now() + 350;
    if (!alignTurnToTop(id)) return;
    turnJumpActiveRef.current = true;
    const settle: { rafId: number | null; timerId: number | null; observer: ResizeObserver | null } = {
      rafId: null,
      timerId: null,
      observer: null,
    };
    jumpSettleRef.current = settle;
    let framesLeft = 2;
    const step = () => {
      if (jumpSettleRef.current !== settle) return;
      settle.rafId = null;
      alignTurnToTop(id);
      if (--framesLeft > 0) {
        settle.rafId = requestAnimationFrame(step);
      }
    };
    settle.rafId = requestAnimationFrame(step);
    const content = transcriptContentRef.current;
    if (content && typeof ResizeObserver !== 'undefined') {
      settle.observer = new ResizeObserver(() => {
        if (jumpSettleRef.current !== settle) return;
        suppressScrollUntilRef.current = Math.max(suppressScrollUntilRef.current, performance.now() + 120);
        alignTurnToTop(id);
      });
      settle.observer.observe(content);
      if (scrollRef.current) settle.observer.observe(scrollRef.current);
    }
    settle.timerId = window.setTimeout(() => {
      if (jumpSettleRef.current === settle) cancelJumpSettle();
    }, 350);
  }, [alignTurnToTop, cancelJumpSettle]);

  const jumpToTurn = useCallback((id: string) => {
    const index = messages.findIndex((message) => message.id === id);
    if (index < 0) return;
    setSelectedTurn({ sessionId, id });
    cancelBottomAlignment();
    cancelJumpSettle();
    if (stickToBottomRef.current) scrollAnchorMsgCountRef.current = messages.length;
    stickToBottomRef.current = false;
    pendingPrependRef.current = null;
    if (index >= visibleStart) {
      pendingTurnRef.current = null;
      scrollToTurn(id);
    } else {
      pendingTurnRef.current = { sessionId, id };
      setMessageWindow({ sessionId, startId: id });
    }
  }, [cancelBottomAlignment, cancelJumpSettle, messages, scrollToTurn, sessionId, visibleStart]);

  useLayoutEffect(() => {
    const pending = pendingTurnRef.current;
    if (pending?.sessionId !== sessionId) return;
    pendingTurnRef.current = null;
    scrollToTurn(pending.id);
  }, [sessionId, visibleStart, scrollToTurn]);

  const resumeBottomFollowing = useCallback((el: HTMLDivElement) => {
    clearTurnSelection();
    resetTurnSpacer();
    lastScrollTopRef.current = el.scrollTop;
    stickToBottomRef.current = true;
    scrollAnchorMsgCountRef.current = messages.length;
    scheduleBottomAlignment();
  }, [clearTurnSelection, messages.length, resetTurnSpacer, scheduleBottomAlignment]);

  const handleTranscriptScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !el.clientHeight) return;
    const curTop = el.scrollTop;
    if (performance.now() < suppressScrollUntilRef.current) {
      lastScrollTopRef.current = curTop;
      updateScrollAway(messages.length);
      return;
    }
    const spacer = turnSpacerRef.current;
    const spacerHeight = spacer?.offsetHeight ?? 0;
    const realBottom = Math.max(0, el.scrollHeight - spacerHeight - el.clientHeight);
    const dist = realBottom - curTop;
    const moved = curTop - lastScrollTopRef.current;
    if (moved > 0.5 && dist < 48) {
      resumeBottomFollowing(el);
      updateScrollAway(messages.length);
      return;
    }
    // Reclaim only padding the reader has already scrolled past; never clamp their position.
    if (spacer && spacerHeight && !turnJumpActiveRef.current) {
      const needed = curTop <= realBottom ? 0 : Math.max(0, Math.ceil(curTop + el.clientHeight - (el.scrollHeight - spacerHeight)));
      if (needed < spacerHeight) spacer.style.height = `${needed}px`;
    }
    lastScrollTopRef.current = curTop;
    if (moved < -0.5 && dist > 1) {
      if (stickToBottomRef.current) scrollAnchorMsgCountRef.current = messages.length;
      stickToBottomRef.current = false;
      cancelBottomAlignment();
      if (curTop < 120) loadEarlierMessages();
    }
    updateScrollAway(messages.length);
  }, [cancelBottomAlignment, loadEarlierMessages, messages.length, resumeBottomFollowing, updateScrollAway]);

  const handleTranscriptUserScrollIntent = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (e.deltaY && !e.ctrlKey) {
      // A short turn can already be at the padded scroll limit, so no scroll event fires.
      if (e.deltaY > 0 && el?.clientHeight && !stickToBottomRef.current &&
          el.scrollHeight - el.clientHeight - el.scrollTop <= 1) {
        resumeBottomFollowing(el);
        updateScrollAway(messages.length);
        return;
      }
      clearTurnSelection();
    }
    if (e.deltaY < 0) {
      if (!el || el.scrollHeight <= el.clientHeight + 2) return;
      if (stickToBottomRef.current) {
        scrollAnchorMsgCountRef.current = messages.length;
      }
      stickToBottomRef.current = false;
      cancelBottomAlignment();
      updateScrollAway(messages.length);
      if (el.scrollTop < 120) loadEarlierMessages();
    }
  }, [cancelBottomAlignment, clearTurnSelection, loadEarlierMessages, messages.length, resumeBottomFollowing, updateScrollAway]);

  useEffect(() => () => {
    cancelBottomAlignment();
    cancelJumpSettle();
  }, [cancelBottomAlignment, cancelJumpSettle]);

  useEffect(() => {
    if (!restoredSessionRef.current) setScrollAway({ active: false, newMessages: 0, belowLines: 0 });
  }, [sessionId]);

  const subagentRunsById = useSubagentStore((s) => s.runsById);
  const ensureSubagentSub = useSubagentStore((s) => s.ensureSubscribed);
  const refreshSubagentRuns = useSubagentStore((s) => s.refreshRuns);
  const openSubagentPane = useSubagentStore((s) => s.openActivityPane);
  const resolveSubagentPerm = useSubagentStore((s) => s.resolvePermission);
  const resolveSubagentQ = useSubagentStore((s) => s.resolveQuestion);
  useEffect(() => { ensureSubagentSub(); void refreshSubagentRuns(sessionId); }, [ensureSubagentSub, refreshSubagentRuns, sessionId]);
  const sessionSubagentRuns = useMemo(() => Object.values(subagentRunsById).filter((r) => r.parentSessionId === sessionId), [subagentRunsById, sessionId]);
  const activeSubagentCount = useMemo(() => sessionSubagentRuns.filter((r) => r.status === 'starting' || r.status === 'running' || r.status === 'waiting_approval').length, [sessionSubagentRuns]);
  const pendingSubagentAttention = useMemo(() => sessionSubagentRuns.filter((r) => r.pendingApproval || r.pendingQuestion), [sessionSubagentRuns]);
  const lastMessage = messages[messages.length - 1];
  const prevMsgCountRef = useRef(0);
  useEffect(() => {
    const prevCount = prevMsgCountRef.current;
    const nextCount = messages.length;
    prevMsgCountRef.current = nextCount;
    const isInitialHydration = !initialBottomSettledRef.current && nextCount > 0;
    const isBulkLoad = prevCount === 0 && nextCount > 1 && restoredSessionRef.current !== sessionId;
    if (nextCount > prevCount && lastMessage && getUserTurnEntry(lastMessage) !== null && restoredSessionRef.current !== sessionId) {
      clearTurnSelection();
      resetTurnSpacer();
      stickToBottomRef.current = true;
      scrollAnchorMsgCountRef.current = nextCount;
      setScrollAway((prev) => (prev.active ? { active: false, newMessages: 0, belowLines: 0 } : prev));
    }
    if (restoredSessionRef.current === sessionId) {
      restoredSessionRef.current = null;
      if (!stickToBottomRef.current) updateScrollAway(nextCount);
      return;
    }
    if (isInitialHydration || isBulkLoad) {
      initialBottomSettledRef.current = true;
      stickToBottomRef.current = true;
      scheduleBottomAlignment();
      return;
    }
    if (stickToBottomRef.current) {
      scheduleBottomAlignment();
    } else {
      updateScrollAway(nextCount);
    }
  }, [
    messages.length,
    queuedPrompts.length,
    lastMessage?.text,
    lastMessage?.thinking,
    lastMessage?.blocks?.length,
    lastMessage?.focus,
    permissionPrompt?.requestId,
    pinnedA2ui?.messageId,
    pinnedSteps?.messageId,
    clearTurnSelection,
    resetTurnSpacer,
    scheduleBottomAlignment,
    updateScrollAway,
  ]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(scheduleBottomAlignment);
    for (const element of [transcriptContentRef.current, scrollRef.current, footerRef.current]) {
      if (element) observer.observe(element);
    }
    return () => observer.disconnect();
  }, [scheduleBottomAlignment]);

  const mobileComposer = hostId === 'mobile-remote';

  useLayoutEffect(() => {
    // Older browsers measure before paint; Chromium sizes the field natively.
    if (CSS.supports('field-sizing', 'content')) return;
    const ta = textareaRef.current;
    if (!ta) return;
    const top = ta.scrollTop;
    ta.style.height = '0px';
    ta.style.height = `${Math.min(mobileComposer ? 180 : 160, Math.max(mobileComposer ? 44 : 24, ta.scrollHeight))}px`;
    ta.scrollTop = top;
  }, [input, mobileComposer]);

  useEffect(() => {
    setSlashDismissed(false);
    setSlashIndex(0);
    setMentionDismissed(false);
    setMentionIndex(0);
  }, [input]);

  useEffect(() => {
    if (!active && plusMenuOpen) {
      setPlusMenuOpen(false);
      return;
    }
    if (!plusMenuOpen) return;
    const onClick = () => {
      setPlusMenuOpen(false);
    };
    window.addEventListener('click', onClick);
    return () => window.removeEventListener('click', onClick);
  }, [active, plusMenuOpen]);

  // Hydrate & fs.watch with proper cleanup (`unwatchSession`) + race guard (mandatory fix b)
  useEffect(() => {
    if (!externalSessionId || !adapterAvailable) return;
    let cancelled = false;

    const existingMsgs = useChatSessionStore.getState().messagesBySession[sessionId];
    const existingMetrics = useChatSessionStore.getState().metricsBySession[sessionId];
    const syncTranscript = () => {
      const store = useChatSessionStore.getState();
      const existing = store.messagesBySession[sessionId] ?? [];
      const hasPriorHistory = existing.some((m) => !m.streaming);
      if (store.runningSessions[sessionId] && hasPriorHistory) return;
      void ctx.rpc
        .invoke<AgentLoadedSession>(agentRpc(adapterId, 'sessions.load'), { conversationId: externalSessionId })
        .then((loaded) => {
          if (cancelled || !loaded) return;
          const currentStore = useChatSessionStore.getState();
          const isRunningNow = Boolean(currentStore.runningSessions[sessionId]);
          const currentMsgs = currentStore.messagesBySession[sessionId] ?? [];
          if (isRunningNow && currentMsgs.some((m) => !m.streaming)) return;
          if (!currentMsgs.length && !isRunningNow) {
            hydrateSession(sessionId, loaded.messages, loaded.metrics);
          } else {
            currentStore.reconcileRemoteSession(sessionId, loaded.messages, loaded.metrics, isRunningNow);
          }
          currentStore.applyLoadedCrewTitle(sessionId, adapterId, externalSessionId, loaded.crewTitle);
        })
        .catch(() => {});
    };
    syncTranscript();
    const onVisible = () => {
      if (!document.hidden && activeRef.current) syncTranscript();
    };
    document.addEventListener('visibilitychange', onVisible);

    void ctx.rpc
      .invoke<SessionMetrics | null>(agentRpc(adapterId, 'sessions.watch'), {
        tabSessionId: sessionId,
        conversationId: externalSessionId,
      })
      .then((watched) => {
        if (cancelled || !watched) return;
        setSessionMetrics(sessionId, watched);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      void ctx.rpc.invoke(agentRpc(adapterId, 'sessions.unwatch'), { tabSessionId: sessionId }).catch(() => {});
    };
  }, [adapterAvailable, adapterId, ctx.rpc, externalSessionId, hydrateSession, sessionId, setSessionMetrics]);

  const modelFamilies = useMemo(() => groupModelsIntoFamilies(availableModels, adapterId), [availableModels, adapterId]);

  const [scannedRuntimeAssets, setScannedRuntimeAssets] = useState<RuntimeContextAsset[] | null>(null);
  const lastAssetsScanRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  useEffect(() => {
    setScannedRuntimeAssets(null);
    lastAssetsScanRef.current = { key: '', at: 0 };
  }, [adapterId, state.cwd]);
  const effectiveRuntimeAssets = scannedRuntimeAssets ?? runtimeAssets;

  const allSlashItems = useMemo<Array<SlashCommandItem & { crew?: boolean }>>(() => {
    const builtinList = builtinSlashCommandsForAdapter(adapterId);
    const items: Array<SlashCommandItem & { crew?: boolean }> = [...builtinList];
    for (const skill of crewPlugins.skills) {
      if (skill.enabled === true) items.push({ command: `/${skill.name}`, description: skill.description || '크루 스킬', category: '스킬', crew: true });
    }
    const seen = new Set(items.map((i) => i.command.toLowerCase()));
    const builtinSet = new Set(builtinList.map((i) => i.command.toLowerCase()));

    // Merge live official commands/skills announced by `agy acp` (Antigravity only)
    if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_AGY) {
      for (const acpCmd of availableCommands) {
        const cmd = acpCmd.name.startsWith('/') ? acpCmd.name : `/${acpCmd.name}`;
        const key = cmd.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          command: cmd,
          description: acpCmd.description || 'agy 명령어 · 스킬',
          category: builtinSet.has(key) ? '내장 명령' : '스킬',
        });
      }
    }

    const harnessSkillLabel =
      adapterId === BUILTIN_PLUGIN_IDS.AGENT_CLAUDE
        ? '설치된 Claude 스킬'
        : adapterId === BUILTIN_PLUGIN_IDS.AGENT_CODEX
          ? '설치된 Codex 스킬'
          : '설치된 agy 스킬';

    if (Array.isArray(effectiveRuntimeAssets)) {
      for (const asset of effectiveRuntimeAssets) {
        if (asset.kind !== 'skill' || !asset.enabled) continue;
        const cmd = `/${asset.name}`;
        if (seen.has(cmd.toLowerCase())) continue;
        seen.add(cmd.toLowerCase());
        items.push({
          command: cmd,
          description: asset.description || harnessSkillLabel,
          category: '스킬',
        });
      }
    }
    return items;
  }, [adapterId, availableCommands, effectiveRuntimeAssets, crewPlugins.skills]);

  const slashMatch = useMemo(() => {
    if (slashDismissed) return null;
    const m = input.match(/^\/([^\s\n]*)$/);
    return m ? m[1].toLowerCase() : null;
  }, [input, slashDismissed]);

  const filteredSlashItems = useMemo(() => {
    if (slashMatch === null) return [];
    if (!slashMatch) return allSlashItems;
    return allSlashItems.filter(
      (item) =>
        item.command.toLowerCase().includes(slashMatch) ||
        item.description.toLowerCase().includes(slashMatch)
    );
  }, [allSlashItems, slashMatch]);

  const slashMenuOpen = slashMatch !== null && filteredSlashItems.length > 0;

  // `@` workspace file/folder mention detection & live listing
  const mentionMatch = useMemo(() => {
    if (mentionDismissed || slashMenuOpen) return null;
    const m = input.match(/(?:^|\s)@([^\s\n]*)$/);
    return m ? m[1] : null;
  }, [input, mentionDismissed, slashMenuOpen]);

  const slashActive = slashMatch !== null;
  const mentionActive = mentionMatch !== null;
  useEffect(() => { if (slashActive || mentionActive) refreshCrewPlugins(); }, [slashActive, mentionActive, refreshCrewPlugins]);
  useEffect(() => {
    if (!slashActive || !adapterAvailable) return;
    const scanKey = `${adapterId}::${state.cwd || ''}`;
    const now = Date.now();
    if (lastAssetsScanRef.current.key === scanKey && now - lastAssetsScanRef.current.at < 3000) return;
    lastAssetsScanRef.current = { key: scanKey, at: now };
    let cancelled = false;
    void ctx.rpc
      .invoke<RuntimeAssetsProjection>(agentRpc(adapterId, 'assets.scan'), { cwd: state.cwd })
      .then((proj) => {
        if (!cancelled && proj && Array.isArray(proj.assets)) {
          setScannedRuntimeAssets(proj.assets);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [adapterAvailable, adapterId, ctx.rpc, slashActive, state.cwd]);

  const crewMentionItems = useMemo(() => {
    if (mentionMatch === null) return [];
    const query = mentionMatch.toLowerCase();
    return [
      ...crewPlugins.mcps.filter((item) => item.enabled === true).map((item) => ({ ...item, kind: 'MCP' as const })),
      ...crewPlugins.skills.filter((item) => item.enabled === true).map((item) => ({ ...item, kind: '스킬' as const })),
      ...crewPlugins.connectors.filter((item) => item.enabled === true && item.status === 'connected').map((item) => ({ ...item, kind: '커넥터' as const })),
    ].filter((item) => item.name.toLowerCase().includes(query) || (item.description || '').toLowerCase().includes(query));
  }, [crewPlugins, mentionMatch]);
  const combinedMentionItems = useMemo(() => [
    ...crewMentionItems.map((item) => ({ type: 'crew' as const, item })),
    ...mentionItems.map((item) => ({ type: 'file' as const, item })),
  ], [crewMentionItems, mentionItems]);

  useEffect(() => {
    if (mentionMatch === null) {
      setMentionItems([]);
      return;
    }
    let cancelled = false;
    setMentionItems([]);
    const timer = setTimeout(() => {
      void ctx.rpc
        .invoke<MentionFileEntry[]>(hostId ? CHAT_REMOTE_FILES.search : 'pane-chat:listFiles', {
          ...(hostId ? { hostId } : {}),
          cwd: state.cwd,
          query: mentionMatch,
          limit: 16,
        })
        .then((res) => {
          if (!cancelled && Array.isArray(res)) {
            setMentionItems(res);
            setMentionIndex(0);
          }
        })
        .catch(() => {
          if (!cancelled) setMentionItems([]);
        });
    }, hostId ? 150 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [ctx.rpc, hostId, mentionMatch, state.cwd]);

  const addAttachments = (paths: string[]) => {
    if (hostId && paths.some((file) => !attachedImages.includes(file)) && attachedImages.length >= MAX_CHAT_ATTACHMENTS) {
      setFileStatus('한 번에 12개까지만 첨부할 수 있습니다.');
      return;
    }
    setAttachedImages((prev) => {
      const next = Array.from(new Set([...prev, ...paths]));
      return hostId ? next.slice(0, MAX_CHAT_ATTACHMENTS) : next;
    });
  };

  const uploadRemote = async (files: Array<{ blob: Blob; name: string }>) => {
    if (!hostId || files.length === 0) return;
    if (uploadRef.current) {
      setFileStatus('진행 중인 업로드가 끝난 뒤 다시 첨부해 주세요.');
      return;
    }
    const controller = new AbortController();
    const free = Math.max(0, MAX_CHAT_ATTACHMENTS - attachedImages.length);
    uploadRef.current = controller;
    setUploadBusy(true);
    setFileStatus('');
    let failed = files.length - Math.min(free, files.length);
    try {
      for (const file of files.slice(0, free)) {
        if (controller.signal.aborted) return;
        try {
          const uploaded = await uploadChatFile(hostId, (method, payload) =>
            ctx.rpc.invoke(method, payload), file.blob, file.name, controller.signal);
          if (controller.signal.aborted) {
            void ctx.rpc.invoke(CHAT_REMOTE_FILES.discard, { hostId, id: uploaded.id }).catch(() => {});
          } else {
            stagedUploads.current.set(uploaded.path, uploaded.id);
            addAttachments([uploaded.path]);
          }
        } catch {
          failed++;
        }
      }
      if (!controller.signal.aborted && failed) {
        setFileStatus(`첨부 ${failed}개를 올리지 못했습니다. 파일당 20 MiB, 채팅당 12개 제한과 서버 연결을 확인해 주세요.`);
      }
    } finally {
      if (uploadRef.current === controller) {
        uploadRef.current = null;
        setUploadBusy(false);
      }
    }
  };

  const mentionMenuOpen = !uploadBusy && mentionMatch !== null && combinedMentionItems.length > 0;

  const selectMention = (entry: (typeof combinedMentionItems)[number]) => {
    if (entry.type === 'crew') {
      setInput(input.replace(/@([^\s\n]*)$/, `@${entry.item.name} `));
      setMentionDismissed(true);
      requestAnimationFrame(() => textareaRef.current?.focus());
      return;
    }
    selectMentionItem(entry.item);
  };

  const selectMentionItem = (entry: MentionFileEntry) => {
    const nextInput = input.replace(/@([^\s\n]*)$/, `@${entry.relPath} `);
    setInput(nextInput);
    setMentionDismissed(true);
    if (!entry.isDir) {
      addAttachments([entry.fullPath]);
    } else if (entry.fullPath !== state.cwd) {
      const nextDirs = Array.from(new Set([...(state.addDirs || []), entry.fullPath]));
      if (!hostId || nextDirs.length <= 12) updateState({ addDirs: nextDirs });
      else setFileStatus('추가 폴더는 최대 12개야.');
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerMentionFromMenu = () => {
    setPlusMenuOpen(false);
    setMentionDismissed(false);
    setInput((prev) => {
      if (/(?:^|\s)@$/.test(prev)) return prev;
      return prev && !/\s$/.test(prev) ? `${prev} @` : `${prev}@`;
    });
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerSlashFromMenu = () => {
    setPlusMenuOpen(false);
    setSlashDismissed(false);
    setInput((prev) => (prev.startsWith('/') ? prev : '/'));
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const triggerBrowserFromMenu = () => {
    setPlusMenuOpen(false);
    if (registeredPaneTypes['webview']) {
      splitGroup(groupId, 'h', 'webview');
    } else {
      setInput('/browser ');
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  const selectSlashItem = (item: SlashCommandItem) => {
    setInput(`${item.command} `);
    setSlashDismissed(true);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  // Independent `warnOnCacheReset` — works even when `hud-token-bar` plugin is OFF (mandatory fix c)
  const requestSwitchModel = (modelValue: string, effort?: string) => {
    setModelMenuOpen(false);
    const nextEffort = effort ?? 'default';
    const curEffort = state.effort || 'default';
    if (modelValue === state.model && nextEffort === curEffort) return;
    const selection = { model: modelValue, effort: nextEffort };
    const patch = { ...selection, pendingModelDefaults: false };
    const ctxTokens = metrics?.currentContext ?? 0;
    const modelChanged = modelValue !== state.model;
    if (cfg.warnOnCacheReset !== false && modelChanged && ctxTokens > 5000) {
      const baseLabel = formatModelDisplayLabel(
        modelValue,
        availableModels,
        currentAdapter?.shortLabel ||
          (adapterId === 'agent-claude' ? 'Claude' : adapterId === 'agent-codex' ? 'Codex' : 'agy')
      );
      const label =
        nextEffort !== 'default'
          ? `${baseLabel} · ${EFFORT_LABELS[nextEffort] || nextEffort}`
          : baseLabel;
      setPendingSwitch({ patch, label });
    } else {
      updateState(patch);
      rememberModel(adapterId, selection);
    }
  };

  const handleRefreshModels = async () => {
    setRefreshingModels(true);
    try {
      await refreshModels(true, adapterId);
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleSwitchAdapter = (nextAdapterId: string) => {
    if (nextAdapterId === adapterId || externalSessionId || messages.length || isRunning ||
        (state.source && state.source !== 'new')) return;
    const chat = useChatSessionStore.getState();
    const canValidate = canValidateModelDefaults(chat.modelCatalogByAdapter[nextAdapterId]);
    const selection = resolveNewChatModel(nextAdapterId, chat.availableModelsByAdapter[nextAdapterId] ?? [], state, canValidate);
    updateState({
      adapterId: nextAdapterId,
      ...(selection ?? { model: 'default', effort: 'default' }),
      pendingModelDefaults: !selection || !canValidate,
      externalSessionId: null,
      agyConversationId: null,
      crewTitleManaged: undefined,
    });
    void refreshModels(false, nextAdapterId);
  };

  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [projects, setProjects] = useState<ProjectEntry[] | null>(null);
  const [projectError, setProjectError] = useState('');
  const [projectBusy, setProjectBusy] = useState(false);
  const projectPickerRef = useRef<HTMLDivElement>(null);
  const catalogHostId = hostId || 'local';
  useEffect(() => {
    if (!projectPickerOpen) return;
    let alive = true;
    setProjects(null);
    void ctx.rpc.invoke<ProjectEntry[]>(PROJECT_RPC.list, { hostId: catalogHostId }).then((list) => {
      if (alive && getDeskKernelBridge()?.env.workspaceHostId === hostId) setProjects(list);
    }).catch((error: unknown) => { if (alive) setProjectError(error instanceof Error ? error.message : '프로젝트 목록을 불러오지 못했습니다'); });
    const dismiss = (event: MouseEvent) => { if (!projectPickerRef.current?.contains(event.target as Node)) setProjectPickerOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setProjectPickerOpen(false); };
    window.addEventListener('mousedown', dismiss);
    window.addEventListener('keydown', escape);
    return () => { alive = false; window.removeEventListener('mousedown', dismiss); window.removeEventListener('keydown', escape); };
  }, [projectPickerOpen, catalogHostId, ctx.rpc, hostId]);
  const handlePickCwd = () => { setPlusMenuOpen(false); setProjectPickerOpen(true); };
  const selectProject = async (project: ProjectEntry) => {
    setProjectBusy(true);
    setProjectError('');
    try {
      const verified = await ctx.rpc.invoke<{ path: string }>(PROJECT_RPC.verify, { hostId: catalogHostId, path: project.path, projectId: project.id });
      if (getDeskKernelBridge()?.env.workspaceHostId !== hostId) return;
      updateState({ cwd: verified.path, projectLabel: project.name, projectOwnerKey: projectOwnerKey(catalogHostId, project.id) });
      setProjectPickerOpen(false);
      requestAnimationFrame(() => textareaRef.current?.focus());
    } catch (error) { setProjectError(error instanceof Error ? error.message : '프로젝트를 확인하지 못했습니다'); }
    finally { setProjectBusy(false); }
  };

  const handlePickFiles = async () => {
    setPlusMenuOpen(false);
    if (hostId) { setRemotePicker('file'); return; }
    try {
      const files = await ctx.rpc.invoke<string[]>('pane-chat:pickFiles');
      if (Array.isArray(files) && files.length > 0) {
        setAttachedImages((prev) => Array.from(new Set([...prev, ...files])));
      }
    } catch {
      // ignore
    }
  };

  const handleAddExtraDir = async () => {
    setPlusMenuOpen(false);
    if (hostId) { setRemotePicker('dir'); return; }
    try {
      const dir = await ctx.rpc.invoke<string | null>('pane-chat:pickDirectory');
      if (dir && dir !== state.cwd) {
        const next = Array.from(new Set([...(state.addDirs || []), dir]));
        updateState({ addDirs: next });
      }
    } catch {
      // ignore
    }
  };

  const handleRemoveAddDir = (dir: string) => {
    const next = (state.addDirs || []).filter((d) => d !== dir);
    updateState({ addDirs: next.length > 0 ? next : undefined });
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imageItems = items.filter((it) => it.kind === 'file' && it.type.startsWith('image/'));
    if (imageItems.length === 0) return;

    const hasPlainText = items.some((it) => it.kind === 'string' && it.type === 'text/plain');
    if (!hasPlainText) e.preventDefault();

    if (hostId) {
      void uploadRemote(imageItems.flatMap((item) => {
        const blob = item.getAsFile();
        const ext = item.type.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'png';
        return blob ? [{ blob, name: 'clipboard.' + ext }] : [];
      }));
      return;
    }


    for (const item of imageItems) {
      const file = item.getAsFile();
      if (!file) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl) return;
        void ctx.rpc
          .invoke<string | null>('pane-chat:saveClipboardImage', {
            dataUrl,
            ext: file.type.split('/')[1] || 'png',
          })
          .then((savedPath) => {
            if (savedPath) {
              setAttachedImages((prev) => Array.from(new Set([...prev, savedPath])));
            }
          })
          .catch(() => {});
      };
      reader.readAsDataURL(file);
    }
  };

  const openExternalSafe = async (url: string) => {
    const linkCmd = useCommandRegistry.getState().commands['link:open'];
    if (linkCmd) {
      await ctx.commands.execute('link:open', { url });
      return;
    }
    try {
      await ctx.rpc.invoke('pane-chat:openExternal', { url });
    } catch {
      // ignore
    }
  };

  const continuePendingContextAdvice = useCallback(() => {
    if (!pendingContextAdvice) return;
    const pending = pendingContextAdvice;
    if (!pending.fromQueue && uploadRef.current) return;
    const liveText = pending.fromQueue ? pending.text : (textareaRef.current?.value ?? input).trim();
    const liveAttachments = pending.fromQueue ? [...pending.attachments] : [...attachedImages];
    setPendingContextAdvice(null);
    if (!liveText && liveAttachments.length === 0) return;
    if (!pending.fromQueue) {
      draftRef.current = { key: draftStorageKey, value: '' };
      flushDraft(draftStorageKey, '');
      postSubmitGuardUntilRef.current = Date.now() + 80;
      isComposingRef.current = false;
      compositionDataRef.current = '';
      setInput('');
      if (textareaRef.current) textareaRef.current.value = '';
      for (const file of liveAttachments) stagedUploads.current.delete(file);
      setAttachedImages([]);
    }
    void sendPrompt(groupId, tab.id, state, liveText, liveAttachments, pending.delivery, pending.a2uiEnabled);
  }, [pendingContextAdvice, input, attachedImages, setPendingContextAdvice, sendPrompt, groupId, tab.id, state]);

  useEffect(() => {
    if (!active || !pendingContextAdvice) return;
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setPendingContextAdvice(null);
        return;
      }
      if (e.key !== 'Enter' || e.shiftKey || e.altKey) return;
      const wantCmd = cfg.sendKey === 'cmd-enter';
      const matchesSendKey = wantCmd ? (e.metaKey || e.ctrlKey) : (!e.ctrlKey && !e.metaKey);
      if (!matchesSendKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'BUTTON' || tag === 'SELECT' || tag === 'A' || target?.isContentEditable) {
        return;
      }
      e.preventDefault();
      continuePendingContextAdvice();
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [active, pendingContextAdvice, cfg.sendKey, continuePendingContextAdvice, setPendingContextAdvice]);

  const handleSubmit = async (e?: React.FormEvent, delivery?: 'queue' | 'immediate') => {
    e?.preventDefault();
    const ta = textareaRef.current;
    const raw = ta?.value ?? input;
    const text = raw.trim();
    if (!(state.projectOwnerKey || state.projectLabel) && !state.externalSessionId && !state.agyConversationId) {
      setProjectError('먼저 프로젝트를 설정해 주세요');
      setProjectPickerOpen(true);
      return;
    }
    if (pendingContextAdvice?.fromQueue) {
      continuePendingContextAdvice();
      return;
    }
    if (uploadRef.current || (!text && attachedImages.length === 0)) return;

    if (!pendingContextAdvice && !isRunning && !text.startsWith('/')) {
      const supportsCompact = builtinSlashCommandsForAdapter(adapterId).some((c) => c.command === '/compact');
      const result = evaluateContextEfficiency({
        adapterId,
        currentContext: metrics?.currentContext ?? 0,
        assetTokens: activeAssetTokens,
        lastCallAt: metrics?.lastCallAt,
        promptText: text,
        messageCount: messages.length,
        supportsCompact,
      });
      if (result.shouldWarn) {
        setPendingContextAdvice({ text, attachments: [...attachedImages], delivery, result });
        return;
      }
    }
    setPendingContextAdvice(null);
    draftRef.current = { key: draftStorageKey, value: '' };
    flushDraft(draftStorageKey, '');

    // Force macOS Korean IME to terminate any in-flight composition cleanly so no ghost syllable leaks back
    postSubmitGuardUntilRef.current = Date.now() + 80;
    if (isComposingRef.current && ta) {
      isComposingRef.current = false;
      compositionDataRef.current = '';
      ta.blur();
      ta.value = '';
      setInput('');
      requestAnimationFrame(() => {
        if (textareaRef.current) {
          textareaRef.current.value = '';
          textareaRef.current.focus();
        }
      });
    } else {
      setInput('');
      if (ta) ta.value = '';
    }

    const imgs = [...attachedImages];
    for (const file of imgs) stagedUploads.current.delete(file);
    setAttachedImages([]);
    await sendPrompt(groupId, tab.id, state, text, imgs, delivery);
  };

  const handleMarkdownClick = (e: React.MouseEvent) => {
    const anchor = (e.target as HTMLElement | null)?.closest('a');
    if (!anchor) return;
    const href = anchor.getAttribute('href');
    if (href && /^https?:\/\//i.test(href)) {
      e.preventDefault();
      void openExternalSafe(href);
    }
  };

  const handleDragEnter = (e: React.DragEvent) => {
    if (useLayoutStore.getState().draggedTab) return;
    if (!hasExternalFilePayload(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsFileDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (useLayoutStore.getState().draggedTab) return;
    if (!hasExternalFilePayload(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!isFileDragOver) setIsFileDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (useLayoutStore.getState().draggedTab) return;
    if (!hasExternalFilePayload(e.dataTransfer)) return;
    const related = e.relatedTarget as Node | null;
    if (!related || !e.currentTarget.contains(related)) {
      dragDepthRef.current = 0;
      setIsFileDragOver(false);
      return;
    }
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsFileDragOver(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    if (useLayoutStore.getState().draggedTab) return;
    const rawUriList = e.dataTransfer.getData('text/uri-list') || '';
    const rawHtml = hostId ? e.dataTransfer.getData('text/html') : '';
    const hasFileUriFallback = parseFileUriList(rawUriList).length > 0 || /data:image\//i.test(rawUriList) ||
      Boolean(hostId && /data:image\/[a-z0-9+.-]+;base64,/i.test(rawHtml));
    if (!hasExternalFilePayload(e.dataTransfer) && !hasFileUriFallback) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsFileDragOver(false);

    const bridge = getDeskKernelBridge();
    const droppedFiles = Array.from(e.dataTransfer.files || []);
    if (hostId) {
      const droppedDirs = new Set(Array.from(e.dataTransfer.items || [])
        .filter((item) => item.kind === 'file')
        .map((item) => item.webkitGetAsEntry?.())
        .filter((entry) => entry?.isDirectory)
        .map((entry) => entry?.name));
      const files = droppedFiles.filter((file) => !droppedDirs.has(file.name))
        .map((blob) => ({ blob, name: blob.name }));
      if (droppedFiles.length === 0) {
        const imageUri = /data:image\/([a-z0-9+.-]+);base64,([A-Za-z0-9+/=]+)/i;
        const match = rawUriList.match(imageUri) || rawHtml.match(imageUri);
        if (match && match[2].length <= 4 * Math.ceil(MAX_CHAT_UPLOAD_BYTES / 3)) {
          try {
            const decoded = atob(match[2]);
            const data = Uint8Array.from(decoded, (c) => c.charCodeAt(0));
            if (data.length <= MAX_CHAT_UPLOAD_BYTES) {
              const name = 'dragged.' + match[1].replace(/[^a-z0-9]/gi, '');
              files.push({ blob: new File([data], name), name });
            }
          } catch { /* invalid inline image */ }
        }
      }
      if (files.length) await uploadRemote(files);
      else setFileStatus('로컬 폴더나 파일 링크는 전송하지 않습니다. 파일을 직접 놓거나 서버 폴더를 선택해 주세요.');
      return;
    }

    const localPaths: string[] = [];
    const memoryImages: File[] = [];

    for (const file of droppedFiles) {
      const electronPath = bridge?.files?.getPathForFile?.(file) || '';
      const legacyPath = (file as File & { path?: string }).path || '';
      const resolved = electronPath || legacyPath;
      if (resolved) {
        localPaths.push(resolved);
      } else if (file.type.startsWith('image/')) {
        memoryImages.push(file);
      }
    }

    // Fallback: parse `file://` or `data:image/` URIs when dragged from browsers or apps without File list
    const inlineDataUrls: Array<{ dataUrl: string; ext: string }> = [];
    if (localPaths.length === 0 && memoryImages.length === 0) {
      const uriList = e.dataTransfer.getData('text/uri-list') || '';
      for (const p of parseFileUriList(uriList)) {
        localPaths.push(p);
      }
      const dataUriMatch = uriList.match(/data:image\/([a-z0-9+.-]+);base64,[A-Za-z0-9+/=]+/i);
      if (dataUriMatch) {
        inlineDataUrls.push({ dataUrl: dataUriMatch[0], ext: dataUriMatch[1].split('+')[0] || 'png' });
      } else {
        const html = e.dataTransfer.getData('text/html') || '';
        const htmlDataMatch = html.match(/src=["'](data:image\/([a-z0-9+.-]+);base64,[^"']+)["']/i);
        if (htmlDataMatch) {
          inlineDataUrls.push({ dataUrl: htmlDataMatch[1], ext: htmlDataMatch[2].split('+')[0] || 'png' });
        }
      }
    }

    const nextFilePaths: string[] = [];
    const nextDirPaths: string[] = [];

    if (localPaths.length > 0) {
      try {
        const inspected = await ctx.rpc.invoke<
          Array<{ path: string; exists: boolean; isDir: boolean; isImage: boolean; name: string }>
        >('pane-chat:inspectPaths', { paths: Array.from(new Set(localPaths)) });
        if (Array.isArray(inspected)) {
          for (const item of inspected) {
            if (!item.exists) continue;
            if (item.isDir) {
              if (item.path !== state.cwd) nextDirPaths.push(item.path);
            } else {
              nextFilePaths.push(item.path);
            }
          }
        }
      } catch {
        nextFilePaths.push(...localPaths);
      }
    }

    for (const file of memoryImages) {
      const dataUrl = await readFileAsDataUrl(file);
      if (!dataUrl || !dataUrl.startsWith('data:image/')) continue;
      try {
        const saved = await ctx.rpc.invoke<string | null>('pane-chat:saveClipboardImage', {
          dataUrl,
          ext: file.type.split('/')[1]?.split('+')[0] || 'png',
        });
        if (saved) nextFilePaths.push(saved);
      } catch {
        // ignore save error
      }
    }

    for (const inlineImg of inlineDataUrls) {
      try {
        const saved = await ctx.rpc.invoke<string | null>('pane-chat:saveClipboardImage', inlineImg);
        if (saved) nextFilePaths.push(saved);
      } catch {
        // ignore save error
      }
    }

    if (nextFilePaths.length > 0) {
      setAttachedImages((prev) => Array.from(new Set([...prev, ...nextFilePaths])));
    }
    if (nextDirPaths.length > 0) {
      const mergedDirs = Array.from(new Set([...(state.addDirs || []), ...nextDirPaths]));
      updateState({ addDirs: mergedDirs });
    }
    if (nextFilePaths.length > 0 || nextDirPaths.length > 0) {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
  };

  const colMaxWidthClass =
    cfg.chatWidth === 'wide' ? 'max-w-none' : cfg.chatWidth === 'medium' ? 'max-w-[900px]' : 'max-w-[740px]';

  const currentModelLabel = formatModelDisplayLabel(
    state.model,
    availableModels,
    currentAdapter?.shortLabel || (adapterId === 'agent-claude' ? 'Claude' : adapterId === 'agent-codex' ? 'Codex' : 'agy')
  );
  const modelHasEmbeddedTier = Boolean(
    adapterId !== 'agent-claude' && state.model && state.model !== 'default' && /-(low|medium|high|xhigh|max)$/i.test(state.model)
  );
  const currentModelOption = availableModels.find((model) => model.value === state.model)
    ?? availableModels.find((model) => model.resolvedModel === state.model);
  const selectedEffort = adapterId === 'agent-claude' &&
    (currentModelOption?.effortAvailability === 'locked' || !state.effort || state.effort === 'default')
    ? currentModelOption?.defaultEffort : state.effort === 'default' ? undefined : state.effort;
  const currentEffortSuffix = !modelHasEmbeddedTier && selectedEffort
    ? ` · ${currentModelOption?.effortAvailability === 'unknown' ? '설정: ' : ''}${selectedEffort === 'auto' ? '자동' : EFFORT_LABELS[selectedEffort] || selectedEffort}` : '';
  const currentModeLabel = MODE_OPTIONS.find((m) => m.value === state.mode)?.label || '터보';
  const totalGroups = Object.keys(groups).length;

  const handlePaneContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const sel = window.getSelection()?.toString() || '';
    const extraItems: ContextMenuItemDescriptor[] = [];
    for (const entry of contextMenuContribs || []) {
      const c = entry.contribution as {
        target?: string;
        resolve?: (arg: { groupId?: string; tab?: typeof tab }) => ContextMenuItemDescriptor[];
      };
      if (c.target === 'pane-body' && typeof c.resolve === 'function') {
        try {
          extraItems.push(...c.resolve({ groupId, tab }));
        } catch {
          // isolate plugin menu error
        }
      }
    }

    const items: ContextMenuItemDescriptor[] = [
      ...(sel
        ? [
            {
              type: 'item' as const,
              label: '선택 텍스트 복사',
              icon: <Copy size={13} />,
              shortcut: '⌘C',
              onSelect: () => void navigator.clipboard.writeText(sel),
            },
            { type: 'separator' as const },
          ]
        : []),
      {
        type: 'item',
        label: '오른쪽으로 분할 (새 창 선택)',
        icon: <Columns2 size={13} />,
        shortcut: '⌘D',
        onSelect: () => splitGroup(groupId, 'h', registeredPaneTypes['launcher'] ? 'launcher' : 'chat'),
      },
      {
        type: 'item',
        label: '아래로 분할 (새 창 선택)',
        icon: <Rows2 size={13} />,
        shortcut: '⌘⇧D',
        onSelect: () => splitGroup(groupId, 'v', registeredPaneTypes['launcher'] ? 'launcher' : 'chat'),
      },
      ...(registeredPaneTypes['terminal'] || registeredPaneTypes['webview'] || registeredPaneTypes[PROJECT_FILES_PANE] || registeredPaneTypes[SUBAGENT_ACTIVITY_PANE]
        ? [
            { type: 'separator' as const },
            ...(registeredPaneTypes['terminal']
              ? [
                  {
                    type: 'item' as const,
                    label: '옆에 터미널 열기',
                    icon: <Terminal size={13} />,
                    onSelect: () => splitGroup(groupId, 'h', 'terminal', { cwd: state.cwd, projectOwnerKey: state.projectOwnerKey }),
                  },
                ]
              : []),
            ...(registeredPaneTypes['webview']
              ? [
                  {
                    type: 'item' as const,
                    label: '옆에 웹사이트 열기',
                    icon: <Globe size={13} />,
                    onSelect: () => splitGroup(groupId, 'h', 'webview'),
                  },
                ]
              : []),
            ...(registeredPaneTypes[PROJECT_FILES_PANE]
              ? [{
                  type: 'item' as const,
                  label: '옆에 파일 탐색기 열기',
                  icon: <Files size={13} />,
                  onSelect: () => splitGroup(groupId, 'h', PROJECT_FILES_PANE, { cwd: state.cwd, projectOwnerKey: state.projectOwnerKey }),
                }]
              : []),
            ...(registeredPaneTypes[SUBAGENT_ACTIVITY_PANE]
              ? [{
                  type: 'item' as const,
                  label: '옆에 서브에이전트 모니터 열기',
                  icon: <Bot size={13} />,
                  onSelect: () => splitGroup(groupId, 'h', SUBAGENT_ACTIVITY_PANE, { parentSessionId: sessionId }),
                }]
              : []),
          ]
        : []),
      { type: 'separator' },
      {
        type: 'item',
        label: '이 창에 새 채팅 탭 추가',
        icon: <MessageSquare size={13} />,
        shortcut: '⌘N',
        onSelect: () => addTabToGroup(groupId, 'chat', { cwd: state.cwd }),
      },
      {
        type: 'item',
        label: '/compact 컨텍스트 압축',
        icon: <Minimize2 size={13} />,
        disabled: isRunning || messages.length === 0 || !adapterAvailable,
        onSelect: () => void sendPrompt(groupId, tab.id, state, '/compact'),
      },
      ...(extraItems.length > 0 ? [{ type: 'separator' as const }, ...extraItems] : []),
      ...(totalGroups > 1
        ? [
            { type: 'separator' as const },
            {
              type: 'item' as const,
              label: '이 분할 창 닫기',
              icon: <Trash2 size={13} />,
              danger: true,
              onSelect: () => void closeSplitPane(groupId),
            },
          ]
        : []),
    ];

    ctx.ui.showContextMenu(e.clientX, e.clientY, items);
  };

  useEffect(() => {
    if (!active) {
      setContextDetailOpen(false);
      setContextGaugeOpen(false);
      setModelMenuOpen(false);
      setRemotePicker(null);
      return;
    }
    if (stickToBottomRef.current) {
      scheduleBottomAlignment();
    }
  }, [active, scheduleBottomAlignment]);

  const projectAndWorkflow = (<>
                <div className="relative shrink-0 crew-composer-project" ref={projectPickerRef}>
                  <button type="button" onClick={handlePickCwd} aria-expanded={projectPickerOpen} aria-haspopup="dialog"
                    className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg hover:bg-[var(--surface)] cursor-pointer text-[11.5px] max-w-[130px]"
                    style={{ color: 'var(--muted)' }} title={state.projectLabel ? state.cwd : '프로젝트 미지정'}>
                    <FolderOpen size={12} aria-hidden />
                    <span className="truncate">{state.projectLabel || '미지정'}</span>
                  </button>
                  {active && projectPickerOpen && <div role="dialog" aria-label="프로젝트 선택" className="absolute bottom-full left-0 mb-2 z-50 w-72 max-w-[75vw] rounded-xl border p-2 shadow-xl" style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--fg)' }}>
                    <div className="px-2 py-1 text-xs font-semibold">프로젝트 선택</div>
                    {projectError && <p role="alert" className="px-2 py-1 text-xs" style={{ color: 'var(--danger)' }}>{projectError}</p>}
                    {!projects ? <p className="px-2 py-2 text-xs">불러오는 중...</p> : projects.length === 0 ? <p className="px-2 py-2 text-xs">등록된 프로젝트가 없습니다</p> : <div className="max-h-60 overflow-y-auto">{projects.map(project => <button key={project.id} type="button" disabled={projectBusy} onClick={() => void selectProject(project)} className="w-full text-left px-2 py-2 rounded-lg hover:bg-[var(--surface)] disabled:opacity-50">
                      <span className="block text-sm truncate">{project.name}</span><span className="block text-xs truncate" style={{ color: 'var(--muted)' }}>{project.path}</span>
                    </button>)}</div>}
                  </div>}
                </div>
    <div className={mobileComposer ? 'crew-composer-workflow' : 'contents'}>
      <WorkflowRulePicker projectKey={state.projectOwnerKey || state.cwd || 'default'} />
    </div>
  </>);
  const contextRing = (
                <div className="relative crew-composer-ring">
                  <button type="button" className="p-1 rounded-full hover:bg-[var(--surface)] cursor-pointer flex items-center justify-center" aria-haspopup="dialog" aria-expanded={contextGaugeOpen}
                    title={metrics && metrics.currentContext > 0 ? `컨텍스트 ${contextPct(metrics)}% (${fmtKo(metrics.currentContext)} / ${fmtKo(metrics.contextWindow)})` : '컨텍스트 미측정'}
                    aria-label={metrics && metrics.currentContext > 0 ? `컨텍스트 ${contextPct(metrics)}% (${fmtKo(metrics.currentContext)} / ${fmtKo(metrics.contextWindow)})` : '컨텍스트 미측정'}
                    onClick={(e) => { e.stopPropagation(); setPlusMenuOpen(false); setModelMenuOpen(false); setContextGaugeOpen((v) => !v); }}>
                    <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="8" fill="none" stroke="var(--muted)" strokeOpacity="0.35" strokeWidth="2" />{metrics && metrics.currentContext > 0 && <circle cx="10" cy="10" r="8" fill="none" stroke={contextColor(contextPct(metrics))} strokeWidth="2" strokeLinecap="round" strokeDasharray={`${Math.min(100, contextPct(metrics)) * 50.265 / 100} 50.265`} transform="rotate(-90 10 10)" />}</svg>
                  </button>
                  {active && contextGaugeOpen && <ContextGaugePopover metrics={metrics} adapterId={adapterId} categories={contextCategories} compactDisabled={isRunning || !adapterAvailable || messages.length === 0} onClose={() => setContextGaugeOpen(false)} onDetail={() => { setContextGaugeOpen(false); setContextDetailOpen(true); }} onCompact={() => { if (isRunning || !adapterAvailable || messages.length === 0) return; setContextGaugeOpen(false); void sendPrompt(groupId, tab.id, state, '/compact'); }} />}
                  {active && contextDetailOpen && <ContextDetailModal metrics={metrics} categories={contextCategories} onClose={() => setContextDetailOpen(false)} execute={(id, args) => ctx.commands.execute(id, args)} />}
                </div>
  );

  const prepareSearchScroll = () => {
    cancelBottomAlignment();
    cancelJumpSettle();
    if (stickToBottomRef.current) scrollAnchorMsgCountRef.current = messages.length;
    stickToBottomRef.current = false;
    suppressScrollUntilRef.current = performance.now() + 500;
  };

  const activeA2uiMessageId = activeA2ui?.message.id;
  const handleA2uiPin = useCallback(() => {
    if (activeA2uiMessageId) setA2uiPin({ sessionId, messageId: activeA2uiMessageId, pinned: true });
  }, [sessionId, activeA2uiMessageId]);
  const handleA2uiAction = useCallback<NonNullable<React.ComponentProps<typeof AssistantTurnView>['onA2uiAction']>>((action) => {
    if (activeA2uiMessageId && externalSessionId) void useChatSessionStore.getState().sendA2uiAction({
      sessionId, messageId: activeA2uiMessageId, adapterId, externalSessionId, hostId,
    }, action);
  }, [sessionId, activeA2uiMessageId, adapterId, externalSessionId, hostId]);
  const messageList = useMemo(() => messages.slice(visibleStart).map((m, visibleIndex) => {
              const idx = visibleStart + visibleIndex;
              if (m.role === 'user') {
                const prevAssistantText = a2uiHistory.before[idx];
                const isUserTurn = getUserTurnEntry(m) !== null;
                return <div key={m.id} data-msg-anchor-id={m.id} data-chat-user-turn={isUserTurn ? '' : undefined}><UserMessageBubble message={m} previousAssistantText={prevAssistantText} /></div>;
              }
              return (
                <div key={sessionId + ":" + m.id} data-msg-anchor-id={m.id}>
                <AssistantTurnView
                  message={m}
                  showSearchableWork={searchHasQuery}
                  isSessionRunning={isRunning && m.id === messages.at(-1)?.id}
                  transcriptView={cfg.transcriptView || 'normal'}
                  expandThinkingByDefault={typeof cfg.expandThinkingByDefault === 'boolean' ? cfg.expandThinkingByDefault : undefined}
                  expandToolsByDefault={typeof cfg.expandToolsByDefault === 'boolean' ? cfg.expandToolsByDefault : undefined}
                  translateThinking={Boolean(cfg.translateThinking)}
                  hideInlineSteps={pinnedSteps?.messageId === m.id}
                  hideInlineA2ui={pinnedA2ui?.messageId === m.id}
                  onA2uiPin={!isRunning && m.id === activeA2uiMessageId
                    ? handleA2uiPin : undefined}
                  cwd={state.cwd}
                  groupId={groupId}
                  onA2uiAction={m.id === activeA2uiMessageId && externalSessionId && adapterAvailable && !isRunning && !authPrompt && !permissionPrompt && !questionPrompt
                    ? handleA2uiAction
                    : undefined}
                />
                </div>
              );
            }), [
    messages, visibleStart, a2uiHistory, sessionId, searchHasQuery, isRunning,
    cfg.transcriptView, cfg.expandThinkingByDefault, cfg.expandToolsByDefault, cfg.translateThinking,
    pinnedSteps?.messageId, pinnedA2ui?.messageId, activeA2uiMessageId, handleA2uiPin,
    state.cwd, groupId, externalSessionId, adapterAvailable, authPrompt, permissionPrompt, questionPrompt, handleA2uiAction,
  ]);

  return (
    <ChatPaneActiveContext.Provider value={active}>
    <div
      className={
        active
          ? 'relative z-[1] flex-1 min-h-0 flex flex-col @container'
          : 'pointer-events-none invisible absolute inset-0 flex flex-col @container'
      }
      aria-hidden={!active}
      style={{ background: 'var(--bg)' }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={(e) => void handleDrop(e)}
      onContextMenu={handlePaneContextMenu}
    >
      {hostId && (
        <input ref={uploadInput} type="file" multiple hidden onChange={(e) => {
          const files = Array.from(e.currentTarget.files || []);
          e.currentTarget.value = '';
          void uploadRemote(files.map((blob) => ({ blob, name: blob.name })));
        }} />
      )}
      {active && hostId && remotePicker && (
        <RemoteDirectoryPicker hostId={hostId} invoke={(m, p) => ctx.rpc.invoke(m, p)}
          initialPath={state.cwd || undefined} kind={remotePicker === 'file' ? 'file' : 'directory'}
          title={remotePicker === 'dir' ? '서버에 있는 추가 폴더' : '서버에 있는 첨부 파일'}
          onCancel={() => setRemotePicker(null)}
          onChoose={(picked) => {
            if (remotePicker === 'file') addAttachments([picked]);
            if (remotePicker === 'dir' && picked !== state.cwd) {
              const dirs = new Set([...(state.addDirs || []), picked]);
              if (dirs.size <= 12) updateState({ addDirs: [...dirs] });
              else setFileStatus('추가 폴더는 최대 12개야.');
            }
            setRemotePicker(null);
            requestAnimationFrame(() => textareaRef.current?.focus());
          }} />
      )}
      {isFileDragOver && (
        <div
          className="pointer-events-none absolute inset-2 z-40 rounded-2xl border-2 border-dashed flex items-center justify-center transition-all"
          style={{
            borderColor: 'var(--accent)',
            background: 'color-mix(in srgb, var(--accent) 8%, transparent)',
          }}
        >
          <div
            className="inline-flex items-center gap-2 px-4 py-2 rounded-full text-[13px] font-medium"
            style={{
              background: 'var(--card)',
              color: 'var(--fg)',
              border: '1px solid color-mix(in srgb, var(--accent) 45%, var(--border))',
              boxShadow: 'var(--shadow-popover)',
            }}
          >
            <ImageIcon size={15} style={{ color: 'var(--accent-fg)' }} />
            <span>이미지 · 파일을 여기에 놓아 첨부</span>
          </div>
        </div>
      )}

      <ChatSearchBar key={sessionId} active={active} groupId={groupId}
        transcriptRef={transcriptContentRef} onQueryActive={(hasQuery) => setSearchSession(hasQuery ? sessionId : null)}
        onNavigate={prepareSearchScroll} onClose={() => textareaRef.current?.focus()} />
      {/* 턴 레일은 메시지 스크롤 영역의 형제이며, 이 래퍼의 세로 중앙에 고정한다. */}
      <div className={`chat-transcript-layout relative${userTurns.length >= 2 ? ' pl-8' : ''}`}>
      <div
        ref={scrollRef}
        data-crew-transcript={sessionId}
        onClick={handleMarkdownClick}
        onScroll={handleTranscriptScroll}
        onWheel={handleTranscriptUserScrollIntent}
        style={{ overflowAnchor: 'none' }}
        className="flex-1 min-w-0 min-h-0 overflow-y-auto overflow-x-hidden scroll-thin"
      >
        <div ref={transcriptContentRef} className={`${colMaxWidthClass} mx-auto w-full px-6 py-6 space-y-6 min-w-0`}>
          {!adapterAvailable && (
            <div
              className="rounded-2xl border px-4 py-3 flex items-center justify-between gap-3 text-xs"
              style={{
                borderColor: 'color-mix(in srgb, var(--warn) 40%, transparent)',
                background: 'color-mix(in srgb, var(--warn) 8%, var(--card))',
                color: 'var(--fg)',
              }}
            >
              <div>
                <div className="font-semibold">에이전트 어댑터({adapterId})가 비활성화되어 있습니다.</div>
                <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
                  플러그인을 다시 켜면 즉시 대화를 이어갈 수 있습니다.
                </div>
              </div>
              <button
                type="button"
                onClick={() =>
                  void useIntrospectionStore.getState().sendCommand({
                    type: 'plugin:toggle',
                    pluginId: adapterId,
                    enabled: true,
                  })
                }
                className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer shrink-0"
                style={{ background: 'var(--accent)', color: '#fff' }}
              >
                {adapterId} 켜기
              </button>
            </div>
          )}

          {visibleStart > 0 && (
            <div className="flex justify-center">
              <button type="button" onClick={loadEarlierMessages}
                className="rounded-full border px-4 py-2 text-xs cursor-pointer hover:opacity-80"
                style={{ borderColor: 'var(--border)', color: 'var(--muted)', background: 'var(--card)' }}>
                이전 메시지 더 보기 ({visibleStart}개 남음)
              </button>
            </div>
          )}
          {messages.length === 0 ? (
            <div className="pt-16 pb-8 flex flex-col items-center text-center gap-3">
              <div className="text-[20px] font-semibold tracking-tight" style={{ color: 'var(--fg)' }}>
                무엇을 작업할까요?
              </div>
              {availableAdapters.length > 1 && (
                <div
                  className="inline-flex items-center gap-1 p-1 rounded-xl border"
                  style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
                >
                  {availableAdapters.map((a) => {
                    const active = a.id === adapterId;
                    return (
                      <button
                        key={a.id}
                        type="button"
                        disabled={Boolean(externalSessionId || isRunning || (state.source && state.source !== 'new'))}
                        onClick={() => handleSwitchAdapter(a.id)}
                        className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg text-[12px] cursor-pointer transition-all"
                        style={{
                          background: active ? 'var(--card)' : 'transparent',
                          color: active ? 'var(--fg)' : 'var(--muted)',
                          fontWeight: active ? 600 : 450,
                          boxShadow: active ? 'var(--shadow-sm)' : undefined,
                        }}
                      >
                        <span
                          className="w-2 h-2 rounded-full shrink-0"
                          style={{ background: a.accentColor }}
                        />
                        <span>{a.shortLabel}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="text-[13px] max-w-md leading-relaxed" style={{ color: 'var(--muted)' }}>
                {adapterId === 'agent-claude'
                  ? 'Anthropic 공식 Claude Agent SDK 상주 세션으로 연결됩니다 (로컬 훅·CLAUDE.md 유지 · 텔레메트리 0%).'
                  : adapterId === 'agent-codex'
                    ? 'OpenAI Codex app-server(JSONL) 상주 세션으로 연결됩니다 (양방향 승인·질문·5시간/주간 한도 · 텔레메트리 0%).'
                    : '각 채팅은 공식 agy acp 상주 세션으로 연결됩니다. 상단 분할 버튼으로 Claude·Codex·웹뷰·터미널을 옆에 띄워둘 수 있습니다.'}
              </div>
            </div>
          ) : (
            messageList
          )}

          {errorText && (
            <div
              className="rounded-2xl border px-4 py-3 text-xs whitespace-pre-wrap"
              style={{
                borderColor: 'color-mix(in srgb, var(--danger) 35%, transparent)',
                color: 'var(--danger)',
                background: 'color-mix(in srgb, var(--danger) 6%, var(--card))',
              }}
            >
              {errorText}
            </div>
          )}
        </div>
        <div ref={turnSpacerRef} aria-hidden="true" />
      </div>
        {userTurns.length >= 2 && (
          <TurnScrollRail key={sessionId} turns={userTurns} scrollRef={scrollRef}
            contentRef={transcriptContentRef} spacerRef={turnSpacerRef} visibleStart={visibleStart} onJump={jumpToTurn}
            selectedId={selectedTurn?.sessionId === sessionId ? selectedTurn.id : null}
            onClearSelection={clearTurnSelection} />
        )}

      {scrollAway.active && (
        <div className="pointer-events-none absolute inset-x-2 bottom-3 z-20 flex justify-center">
          <button
            type="button"
            onClick={() => {
              clearTurnSelection();
              resetTurnSpacer();
              stickToBottomRef.current = true;
              scrollAnchorMsgCountRef.current = messages.length;
              setScrollAway({ active: false, newMessages: 0, belowLines: 0 });
              scheduleBottomAlignment();
            }}
            className="pointer-events-auto inline-flex items-center gap-1.5 px-3 py-1 rounded-full border text-[11.5px] font-medium cursor-pointer shadow-sm transition-colors bg-[var(--card)] text-[var(--fg)] hover:bg-[var(--surface)]"
            style={{
              borderColor: scrollAway.newMessages > 0 || isRunning ? 'color-mix(in srgb, var(--accent) 45%, var(--border))' : 'var(--border)',
            }}
            title="클릭하여 채팅 맨 아래로 이동"
          >
            <ArrowDown size={13} className="shrink-0" />
            <span>
              {scrollAway.newMessages > 0
                ? `새 메시지 ${scrollAway.newMessages}개 · 약 ${scrollAway.belowLines}줄 아래`
                : isRunning
                  ? `응답 진행 중 · 약 ${scrollAway.belowLines}줄 아래`
                  : `맨 아래로 · 약 ${scrollAway.belowLines}줄 아래`}
            </span>
          </button>
        </div>
      )}
      </div>

      {/* 하단 플로팅 영역: 배너 + 동적 위젯 슬롯(chat:above-composer) + 대기 중인 메시지 카드 + 컴포저 */}
      <div ref={footerRef} className="shrink-0 w-full">
        <div className={`${colMaxWidthClass} mx-auto w-full px-5 pb-4 pt-1 space-y-2.5 crew-composer-dock`}>
          {pinnedSteps && (
            <StepsChecklistView
              items={pinnedSteps.items}
              pinned
              isTurnStreaming={isRunning}
              onUnpin={() => setUnpinnedStepsMsgId(pinnedSteps.messageId)}
            />
          )}
          {pinnedA2ui && (
            <PinnedA2uiDock
              groupId={groupId}
              surfaces={pinnedA2ui.surfaces}
              onUnpin={() => setA2uiPin({ sessionId, messageId: pinnedA2ui.messageId, pinned: false })}
              onAction={externalSessionId && adapterAvailable && !isRunning && !authPrompt && !permissionPrompt && !questionPrompt
                ? (action) => void useChatSessionStore.getState().sendA2uiAction({
                  sessionId, messageId: pinnedA2ui.messageId, adapterId, externalSessionId, hostId,
                }, action)
                : undefined}
            />
          )}
          {pendingSwitch && (
            <div
              className="rounded-xl border px-3.5 py-2 flex items-center justify-between gap-2 text-xs"
              style={{
                background: 'color-mix(in srgb, var(--warn) 10%, var(--card))',
                borderColor: 'color-mix(in srgb, var(--warn) 40%, transparent)',
              }}
            >
              <div className="flex items-center gap-2 min-w-0">
                <AlertTriangle size={14} style={{ color: 'var(--warn)' }} className="shrink-0" />
                <span className="truncate">
                  모델을 <strong>{pendingSwitch.label}</strong>(으)로 바꾸면 이 대화 캐시(
                  <strong>{fmtKo(metrics?.currentContext)}</strong>)가 다음 전송 때 0%로 초기화됩니다.
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    updateState(pendingSwitch.patch);
                    const { model, effort } = pendingSwitch.patch;
                    if (model && effort) rememberModel(adapterId, { model, effort });
                    setPendingSwitch(null);
                  }}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer"
                  style={{ background: 'var(--warn-fill, var(--warn))', color: '#fff' }}
                >
                  변경
                </button>
                <button
                  type="button"
                  onClick={() => setPendingSwitch(null)}
                  className="px-2 py-1 rounded-lg text-[11px] cursor-pointer hover:bg-[var(--surface)]"
                  style={{ color: 'var(--muted)' }}
                >
                  취소
                </button>
              </div>
            </div>
          )}

          {notices && notices.length > 0 && (
            <div className="space-y-1.5">
              {notices.map((n) => (
                <div
                  key={n.id}
                  className="rounded-xl border px-3.5 py-2 flex items-center justify-between gap-2 text-xs"
                  style={{
                    background:
                      n.level === 'warn'
                        ? 'color-mix(in srgb, var(--warn) 10%, var(--card))'
                        : 'var(--surface)',
                    borderColor:
                      n.level === 'warn'
                        ? 'color-mix(in srgb, var(--warn) 38%, transparent)'
                        : 'var(--border)',
                    color: 'var(--fg-soft)',
                  }}
                >
                  <span className="truncate">{n.text}</span>
                  <button
                    type="button"
                    onClick={() => dismissNotice(sessionId, n.id)}
                    className="text-[11px] px-1.5 py-0.5 rounded hover:bg-[var(--card)] cursor-pointer shrink-0"
                    style={{ color: 'var(--muted)' }}
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
          )}

          {questionPrompt && (
            <QuestionPromptCard
              prompt={questionPrompt}
              onSubmit={(answers) => void respondQuestion(sessionId, questionPrompt.requestId, answers)}
              onCancel={() => void respondQuestion(sessionId, questionPrompt.requestId, null)}
            />
          )}

          {permissionPrompt && <PermissionPromptCard prompt={permissionPrompt}
            onRespond={(option) => void respondPermission(sessionId, permissionPrompt.requestId, option)} />}

          {/* 서브에이전트 승인·질문 버블링 도킹 (데스크톱 전용; 모바일은 상단 활동바 모달 팝업으로 처리) */}
          {hostId !== 'mobile-remote' && pendingSubagentAttention.map((sub) => (
            <div key={sub.id} className="space-y-1">
              <div className="flex items-center justify-between px-1 text-[11px]">
                <span className="font-medium" style={{ color: 'var(--warn)' }}>
                  서브에이전트 승인 요청 · {sub.agentName} ({sub.tag})
                </span>
                <button
                  type="button"
                  onClick={() => openSubagentPane(sessionId, sub.id)}
                  className="underline cursor-pointer"
                  style={{ color: 'var(--accent-fg)' }}
                >
                  활동창에서 보기
                </button>
              </div>
              {sub.pendingApproval && (
                <PermissionPromptCard
                  prompt={sub.pendingApproval}
                  onRespond={(opt) => void resolveSubagentPerm(sub.id, sub.pendingApproval!.requestId, opt)}
                />
              )}
              {sub.pendingQuestion && (
                <QuestionPromptCard
                  prompt={sub.pendingQuestion}
                  onSubmit={(ans) => void resolveSubagentQ(sub.id, sub.pendingQuestion!.requestId, ans)}
                  onCancel={() => void resolveSubagentQ(sub.id, sub.pendingQuestion!.requestId, null)}
                />
              )}
            </div>
          ))}

          {authPrompt && (
            <div
              className="rounded-2xl border px-4 py-3 text-xs space-y-2.5"
              style={{
                background: 'var(--card)',
                borderColor: 'color-mix(in srgb, var(--accent) 45%, transparent)',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <KeyRound size={14} className="shrink-0 mt-0.5" style={{ color: 'var(--accent-fg)' }} />
                  <div className="min-w-0">
                    <div className="font-semibold" style={{ color: 'var(--fg)' }}>
                      {authPrompt.title || `${currentAdapter?.displayName || 'CLI'} 로그인 필요`}
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed" style={{ color: 'var(--fg-soft)' }}>
                      {authPrompt.message}
                    </div>
                  </div>
                </div>
                {!authPrompt.loggingIn && (
                  <button
                    type="button"
                    onClick={() => dismissAuthPrompt(sessionId)}
                    className="text-[11px] px-1.5 py-0.5 rounded hover:bg-[var(--surface)] cursor-pointer shrink-0"
                    style={{ color: 'var(--muted)' }}
                    title="닫기"
                    aria-label="로그인 안내 닫기"
                  >
                    ✕
                  </button>
                )}
              </div>

              {authPrompt.error && (
                <div
                  className="rounded-lg px-2.5 py-1.5 text-[11px]"
                  style={{
                    background: 'color-mix(in srgb, var(--danger) 8%, var(--surface))',
                    color: 'var(--danger)',
                  }}
                >
                  {authPrompt.error}
                </div>
              )}

              {authPrompt.mode === 'code' && authPrompt.url ? (
                <>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void openExternalSafe(authPrompt.url!)}
                      className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer shrink-0"
                      style={{ background: 'var(--accent)', color: '#fff' }}
                    >
                      Google 로그인 열기
                    </button>
                  </div>
                  <form
                    className="flex items-center gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (authCode.trim()) {
                        void submitAuthCode(sessionId, authCode);
                        setAuthCode('');
                      }
                    }}
                  >
                    <input
                      type="text"
                      value={authCode}
                      onChange={(e) => setAuthCode(e.target.value)}
                      placeholder="인증 코드를 붙여넣고 Enter..."
                      className="flex-1 px-3 py-1.5 rounded-lg border text-xs outline-none"
                      style={{ background: 'var(--bg)', borderColor: 'var(--border-strong)', color: 'var(--fg)' }}
                    />
                    <button
                      type="submit"
                      className="px-3 py-1.5 rounded-lg text-[11px] font-medium cursor-pointer"
                      style={{ background: 'var(--fg)', color: 'var(--bg)' }}
                    >
                      확인
                    </button>
                  </form>
                </>
              ) : (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  {authPrompt.loggingIn ? (
                    <>
                      <div
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-medium"
                        style={{
                          background: 'color-mix(in srgb, var(--accent) 12%, var(--surface))',
                          color: 'var(--accent-fg)',
                        }}
                      >
                        <Loader2 size={12} className="animate-spin" />
                        <span>브라우저에서 로그인 완료 대기 중...</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void cancelCliLogin(sessionId)}
                        className="px-2.5 py-1.5 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                        style={{ color: 'var(--muted)' }}
                      >
                        취소
                      </button>
                    </>
                  ) : (
                    <>
                      {(authPrompt.methods && authPrompt.methods.length > 0
                        ? authPrompt.methods
                        : [{ id: 'oauth-personal', label: 'CLI 로그인' }]
                      ).map((m, idx) => (
                        <button
                          key={m.id}
                          type="button"
                          onClick={() => void startCliLogin(sessionId, m.id)}
                          className={
                            idx === 0
                              ? 'px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer transition-opacity hover:opacity-90'
                              : 'px-2.5 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-active)]'
                          }
                          style={
                            idx === 0
                              ? { background: 'var(--accent)', color: '#fff' }
                              : { background: 'var(--surface)', color: 'var(--fg-soft)' }
                          }
                          title={m.description}
                        >
                          {m.label}
                        </button>
                      ))}
                      {registeredPaneTypes['terminal'] && (
                        <button
                          type="button"
                          onClick={() => splitGroup(groupId, 'h', 'terminal', { cwd: state.cwd, projectOwnerKey: state.projectOwnerKey })}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                          style={{ color: 'var(--muted)' }}
                          title="옆에 터미널을 열어 CLI로 직접 로그인"
                        >
                          <Terminal size={12} />
                          <span>터미널 열기</span>
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {active && pendingContextAdvice && <ContextEfficiencyBanner result={pendingContextAdvice.result} sendKey={cfg.sendKey}
            onClose={() => setPendingContextAdvice(null)}
            onCompact={() => {
              if (!pendingContextAdvice.result.supportsCompact) return;
              setPendingContextAdvice(null);
              void sendPrompt(groupId, tab.id, state, '/compact');
            }}
            onContinue={continuePendingContextAdvice}
            onNewSession={() => {
              const pending = pendingContextAdvice;
              if (!pending.fromQueue && uploadRef.current) return;
              const liveText = pending.fromQueue ? pending.text : (textareaRef.current?.value ?? input).trim();
              const liveAttachments = pending.fromQueue ? [...pending.attachments] : [...attachedImages];
              setPendingContextAdvice(null);
              if (!liveText && liveAttachments.length === 0) return;
              const init = { cwd: state.cwd, addDirs: state.addDirs, projectLabel: state.projectLabel, projectOwnerKey: state.projectOwnerKey, adapterId, mode: state.mode };
              const newTabId = addTabToGroup(groupId, 'chat', init);
              if (!newTabId) return;
              const newTab = useLayoutStore.getState().groups[groupId]?.tabs.find(t => t.id === newTabId);
              if (!newTab) return;
              if (!pending.fromQueue) {
                draftRef.current = { key: draftStorageKey, value: '' };
                flushDraft(draftStorageKey, '');
                postSubmitGuardUntilRef.current = Date.now() + 80;
                isComposingRef.current = false;
                compositionDataRef.current = '';
                setInput('');
                if (textareaRef.current) textareaRef.current.value = '';
                for (const file of liveAttachments) stagedUploads.current.delete(file);
                setAttachedImages([]);
              }
              void sendPrompt(groupId, newTabId, newTab.state as ChatTabState, liveText, liveAttachments, undefined, pending.a2uiEnabled);
            }} />}
          {/* 동적 플러그인 슬롯: chat:above-composer (hud-token-bar 등) */}
          {!mobileComposer && (
            <SlotOutlet
              slotId="pane.widget"
              targetPaneType="chat"
              anchor={PANE_WIDGET_ANCHORS.CHAT_ABOVE_COMPOSER}
              groupId={groupId}
              tab={tab}
            />
          )}

          {/* 순정 Antigravity 스타일 `대기 중인 메시지` 카드 */}
          {queuedPrompts.length > 0 && (
            <div
              className="rounded-[20px] border px-4 py-3 transition-all"
              style={{
                background: 'var(--card)',
                borderColor: 'var(--border-strong)',
                boxShadow: 'var(--shadow-sm)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-[13px] font-semibold shrink-0" style={{ color: 'var(--fg)' }}>
                    대기 중인 메시지
                  </span>
                  <span
                    className="inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-semibold tabular-nums shrink-0"
                    style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                  >
                    {queuedPrompts.length}
                  </span>
                  <span className="text-[12px] truncate" style={{ color: 'var(--muted)' }}>
                    에이전트 작업이 끝난 후 전송됨
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setQueueCardCollapsed((v) => !v)}
                  className="p-1 rounded-lg hover:bg-[var(--surface)] cursor-pointer shrink-0"
                  style={{ color: 'var(--muted)' }}
                  title={queueCardCollapsed ? '대기 메시지 펼치기' : '대기 메시지 접기'}
                  aria-label="대기 중인 메시지 접기/펼치기"
                >
                  {queueCardCollapsed ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                </button>
              </div>

              {!queueCardCollapsed && (
                <div className="mt-2.5 space-y-1.5">
                  {queuedPrompts.map((q) => (
                    <div
                      key={q.id}
                      className="flex items-center justify-between gap-2 py-1 rounded-xl"
                    >
                      {editingQueueId === q.id ? (
                        <input
                          type="text"
                          autoFocus
                          value={editingQueueText}
                          onChange={(e) => setEditingQueueText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                              e.preventDefault();
                              updateQueuedPrompt(sessionId, q.id, editingQueueText);
                              setEditingQueueId(null);
                            } else if (e.key === 'Escape') {
                              e.preventDefault();
                              setEditingQueueId(null);
                            }
                          }}
                          onBlur={() => {
                            updateQueuedPrompt(sessionId, q.id, editingQueueText);
                            setEditingQueueId(null);
                          }}
                          className="flex-1 min-w-0 px-2.5 py-1 rounded-lg border text-[13px] outline-none"
                          style={{
                            background: 'var(--bg)',
                            borderColor: 'var(--accent)',
                            color: 'var(--fg)',
                          }}
                        />
                      ) : (
                        <div className="min-w-0 flex-1 text-[13.5px] truncate" style={{ color: 'var(--fg)' }}>
                          {q.prompt}
                        </div>
                      )}

                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => void sendQueuedNow(groupId, tab.id, state, q.id)}
                          className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors"
                          style={{ color: 'var(--muted)' }}
                          title="지금 바로 전송"
                          aria-label="지금 바로 전송"
                        >
                          <ArrowRight size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingQueueId(q.id);
                            setEditingQueueText(q.prompt);
                          }}
                          className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors"
                          style={{ color: 'var(--muted)' }}
                          title="대기 메시지 편집"
                          aria-label="대기 메시지 편집"
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeQueuedPrompt(sessionId, q.id)}
                          className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors"
                          style={{ color: 'var(--muted)' }}
                          title="대기 메시지 삭제"
                          aria-label="대기 메시지 삭제"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 플로팅 컴포저 카드 */}
          <form
            data-drag-over={isFileDragOver || undefined}
            onSubmit={(e) => void handleSubmit(e)}
            className="relative rounded-[22px] border px-4 pt-3 pb-2.5 transition-all crew-composer-card"
            style={{
              background: 'var(--card)',
              borderColor: isFileDragOver ? 'var(--accent)' : 'var(--border-strong)',
              boxShadow: isFileDragOver
                ? '0 0 0 2px color-mix(in srgb, var(--accent) 22%, transparent), var(--shadow-composer)'
                : 'var(--shadow-composer)',
            }}
          >
            <SubagentPanel key={sessionId} messages={messages} connected={subagentsConnected} />
            {/* `@` 워크스페이스 파일·폴더 멘션 자동완성 팝오버 */}
            {mentionMenuOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl border p-1.5 z-50 max-h-64 overflow-y-auto scroll-thin"
                style={{
                  background: 'var(--card)',
                  borderColor: 'var(--border)',
                  boxShadow: 'var(--shadow-popover)',
                }}
              >
                <div
                  className="px-2.5 py-1 flex items-center justify-between text-[10.5px] font-semibold"
                  style={{ color: 'var(--muted)' }}
                >
                  <span>@ 파일 · 폴더 멘션 ({state.cwd.split(/[\\/]/).pop() || '/'})</span>
                  <span>↑↓ 선택 · Tab/Enter 삽입 · Esc 닫기</span>
                </div>
                {combinedMentionItems.slice(0, 12).map((result, idx) => {
                  const selected = idx === Math.min(mentionIndex, Math.min(combinedMentionItems.length, 12) - 1);
                  if (result.type === 'crew') return (
                    <button key={`crew-${result.item.kind}-${result.item.id}`} type="button" onMouseEnter={() => setMentionIndex(idx)} onClick={() => selectMention(result)}
                      className="w-full text-left px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-3 text-xs cursor-pointer transition-colors"
                      style={{ background: selected ? 'var(--surface-active)' : undefined, color: 'var(--fg)' }}>
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono font-medium shrink-0">@{result.item.name}</span>
                        <span className="truncate text-[11.5px]" style={{ color: 'var(--muted)' }}>{result.item.description || '크루 플러그인'}</span>
                      </div>
                      <span className="text-[10px] px-1.5 py-0.5 rounded-md shrink-0" style={{ background: 'var(--surface)', color: 'var(--accent-fg)' }}>크루 · {result.item.kind}</span>
                    </button>
                  );
                  const entry = result.item;
                  return (
                    <button
                      key={entry.fullPath}
                      type="button"
                      onMouseEnter={() => setMentionIndex(idx)}
                      onClick={() => selectMention(result)}
                      className="w-full text-left px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-3 text-xs cursor-pointer transition-colors"
                      style={{
                        background: selected ? 'var(--surface-active)' : undefined,
                        color: 'var(--fg)',
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {entry.isDir ? (
                          <Folder size={13} className="shrink-0" style={{ color: 'var(--accent-fg)' }} />
                        ) : (
                          <FileText size={13} className="shrink-0" style={{ color: 'var(--muted)' }} />
                        )}
                        <span className="font-mono text-[12px] truncate">{entry.relPath}</span>
                      </div>
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-md shrink-0"
                        style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                      >
                        {entry.isDir ? '폴더' : '파일'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* 슬래시 명령어 · 설치된 스킬 자동완성 팝오버 */}
            {slashMenuOpen && (
              <div
                onClick={(e) => e.stopPropagation()}
                className="absolute bottom-full left-0 right-0 mb-2 rounded-2xl border p-1.5 z-50 max-h-64 overflow-y-auto scroll-thin"
                style={{
                  background: 'var(--card)',
                  borderColor: 'var(--border)',
                  boxShadow: 'var(--shadow-popover)',
                }}
              >
                <div
                  className="px-2.5 py-1 flex items-center justify-between text-[10.5px] font-semibold"
                  style={{ color: 'var(--muted)' }}
                >
                  <span>슬래시 명령어 · 스킬</span>
                  <span>↑↓ 선택 · Tab/Enter 입력 · Esc 닫기</span>
                </div>
                {filteredSlashItems.slice(0, 12).map((item, idx) => {
                  const selected = idx === Math.min(slashIndex, Math.min(filteredSlashItems.length, 12) - 1);
                  return (
                    <button
                      key={`${item.crew ? 'crew-' : ''}${item.command}`}
                      type="button"
                      onMouseEnter={() => setSlashIndex(idx)}
                      onClick={() => selectSlashItem(item)}
                      className="w-full text-left px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-3 text-xs cursor-pointer transition-colors"
                      style={{
                        background: selected ? 'var(--surface-active)' : undefined,
                        color: 'var(--fg)',
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {item.category === '스킬' && (
                          <Sparkles size={12} className="shrink-0" style={{ color: 'var(--accent-fg)' }} />
                        )}
                        <span className="font-mono font-medium shrink-0">{item.command}</span>
                        <span className="truncate text-[11.5px]" style={{ color: 'var(--muted)' }}>
                          {item.description}
                        </span>
                      </div>
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-md shrink-0"
                        style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                      >
                        {item.crew ? '크루' : item.category}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}

            {(fileStatus || uploadBusy) && (
              <div role="status" className="px-3 py-1 text-xs" style={{ color: 'var(--muted)' }}>
                {uploadBusy ? (
                  <>선택한 서버에 첨부 전송 중…{' '}
                    <button type="button" className="underline cursor-pointer" onClick={() => uploadRef.current?.abort()}>취소</button>
                  </>
                ) : fileStatus}
              </div>
            )}
            <ComposerAttachmentStrip
              attachedFiles={attachedImages}
              addDirs={state.addDirs}
              onRemoveFile={(img) => {
                const id = stagedUploads.current.get(img);
                if (id) {
                  stagedUploads.current.delete(img);
                  void ctx.rpc.invoke(CHAT_REMOTE_FILES.discard, { hostId, id }).catch(() => {});
                }
                setAttachedImages((prev) => prev.filter((x) => x !== img));
              }}
              onRemoveAddDir={handleRemoveAddDir}
            />

            <textarea
              ref={textareaRef}
              rows={1}
              spellCheck={false}
              value={input}
              onCompositionStart={(e) => {
                isComposingRef.current = true;
                compositionDataRef.current = e.data || '';
              }}
              onCompositionUpdate={(e) => {
                compositionDataRef.current = e.data || '';
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                compositionDataRef.current = '';
                if (Date.now() < postSubmitGuardUntilRef.current) {
                  setInput('');
                  if (textareaRef.current) textareaRef.current.value = '';
                  return;
                }
                setInput(e.currentTarget.value);
              }}
              onChange={(e) => {
                if (Date.now() < postSubmitGuardUntilRef.current) {
                  setInput('');
                  if (textareaRef.current) textareaRef.current.value = '';
                  return;
                }
                setInput(e.target.value);
              }}
              onPaste={handlePaste}
              onKeyDown={(e) => {
                // Ctrl+C cancels an active turn when nothing is selected (matches vanilla Antigravity)
                if (
                  isRunning &&
                  e.ctrlKey &&
                  !e.metaKey &&
                  !e.altKey &&
                  e.key.toLowerCase() === 'c' &&
                  !window.getSelection()?.toString()
                ) {
                  e.preventDefault();
                  void cancelTurn(sessionId);
                  return;
                }

                const composing =
                  e.nativeEvent.isComposing || e.keyCode === 229 || isComposingRef.current;
                const isEnterKey = e.key === 'Enter' || e.code === 'Enter';
                const currentVal = e.currentTarget.value;
                // Korean 2-beolsik has no candidate popup: allow single-Enter submission while Hangul composes
                const isHangulComposing =
                  composing &&
                  /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7A3]/.test(
                    compositionDataRef.current || currentVal.slice(-1)
                  );

                if (mentionMenuOpen && !composing) {
                  const visibleCount = Math.min(combinedMentionItems.length, 12);
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setMentionIndex((i) => (i + 1) % visibleCount);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setMentionIndex((i) => (i - 1 + visibleCount) % visibleCount);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setMentionDismissed(true);
                    return;
                  }
                  if (e.key === 'Tab' || (isEnterKey && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
                    const target = combinedMentionItems[Math.min(mentionIndex, visibleCount - 1)];
                    if (target) {
                      e.preventDefault();
                      selectMention(target);
                      return;
                    }
                  }
                }
                if (slashMenuOpen && !composing) {
                  const visibleCount = Math.min(filteredSlashItems.length, 12);
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSlashIndex((i) => (i + 1) % visibleCount);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSlashIndex((i) => (i - 1 + visibleCount) % visibleCount);
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setSlashDismissed(true);
                    return;
                  }
                  if (e.key === 'Tab' || (isEnterKey && !e.shiftKey && !e.metaKey && !e.ctrlKey)) {
                    const target = filteredSlashItems[Math.min(slashIndex, visibleCount - 1)];
                    if (target && currentVal.trim().toLowerCase() !== target.command.toLowerCase()) {
                      e.preventDefault();
                      selectSlashItem(target);
                      return;
                    }
                  }
                }
                if (isEnterKey && (!composing || (isHangulComposing && !pendingContextAdvice))) {
                  const wantCmd = cfg.sendKey === 'cmd-enter';
                  const isAltImmediate = isRunning && e.altKey && !e.shiftKey && !e.metaKey && !e.ctrlKey;
                  const isNormalSend =
                    (wantCmd && (e.metaKey || e.ctrlKey)) || (!wantCmd && !e.shiftKey && !e.altKey);
                  if (isAltImmediate || isNormalSend) {
                    e.preventDefault();
                    void handleSubmit(undefined, isAltImmediate ? 'immediate' : undefined);
                  }
                }
              }}
              placeholder={
                hostId !== 'mobile-remote' && cfg.sendKey === 'cmd-enter'
                  ? '무엇이든 물어보세요, @로 멘션, /로 작업 실행 · Cmd+Enter 전송'
                  : '무엇이든 물어보세요, @로 멘션, /로 작업 실행'
              }
              className="chat-composer-textarea w-full bg-transparent outline-none resize-none text-[14px] leading-relaxed scroll-thin"
              style={{ color: 'var(--fg)' }}
            />

            {/* 컴포저 내부 하단 컨트롤 바 */}
            <div className="mt-2 flex items-center justify-between gap-1.5 text-[12.5px] min-w-0 crew-composer-controls">
              <div className="flex items-center gap-1 min-w-0 flex-1 relative crew-composer-leading">
                {/* + 컨텍스트 추가 메뉴 (순정 Antigravity 동일 구성) */}
                <div className="relative shrink-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setModelMenuOpen(false);
                      setContextGaugeOpen(false);
                      setPlusMenuOpen((v) => !v);
                    }}
                    className="p-1.5 rounded-full hover:bg-[var(--surface)] cursor-pointer transition-colors shrink-0"
                    style={{ color: 'var(--muted)' }}
                    title="컨텍스트 추가"
                    aria-label="컨텍스트 추가"
                  >
                    <Plus size={16} />
                  </button>

                  {plusMenuOpen && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute bottom-full left-0 mb-2 w-52 rounded-2xl border p-1.5 z-50 space-y-0.5"
                      style={{
                        background: 'var(--card)',
                        borderColor: 'var(--border)',
                        boxShadow: 'var(--shadow-popover)',
                      }}
                    >
                      <div className="px-2.5 py-1 text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                        컨텍스트 추가
                      </div>
                      <button
                        type="button"
                        onClick={() => void handlePickFiles()} disabled={uploadBusy}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <Paperclip size={15} style={{ color: 'var(--muted)' }} />
                        <span>{hostId ? '서버 파일' : '파일'}</span>
                      </button>
                      {hostId && (
                        <button type="button" disabled={uploadBusy}
                          onClick={() => { setPlusMenuOpen(false); uploadInput.current?.click(); }}
                          className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                          style={{ color: 'var(--fg)' }}>
                          <Paperclip size={15} style={{ color: 'var(--muted)' }} />
                          <span>내 PC 파일 업로드</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleAddExtraDir()}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <Folder size={15} style={{ color: 'var(--muted)' }} />
                        <span>폴더</span>
                      </button>
                      <button
                        type="button"
                        onClick={triggerMentionFromMenu}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <AtSign size={15} style={{ color: 'var(--muted)' }} />
                        <span>멘션</span>
                      </button>
                      <button
                        type="button"
                        onClick={triggerSlashFromMenu}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <SquareSlash size={15} style={{ color: 'var(--muted)' }} />
                        <span>작업</span>
                      </button>
                      <button
                        type="button"
                        onClick={triggerBrowserFromMenu}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)] flex items-center gap-2.5"
                        style={{ color: 'var(--fg)' }}
                      >
                        <Globe size={15} style={{ color: 'var(--muted)' }} />
                        <span>브라우저</span>
                      </button>
                      <div className="border-t my-1" style={{ borderColor: 'var(--border)' }} />
                      <button
                        type="button"
                        onClick={() => void handlePickCwd()}
                        className="w-full text-left px-2.5 py-1.5 rounded-xl text-[12.5px] cursor-pointer hover:bg-[var(--surface)] flex items-center justify-between gap-2"
                        style={{ color: 'var(--fg)' }}
                      >
                        <span className="inline-flex items-center gap-2.5">
                          <FolderOpen size={14} style={{ color: 'var(--muted)' }} />
                          <span>작업 폴더 변경</span>
                        </span>
                        <span className="text-[11px] font-mono truncate max-w-[70px]" style={{ color: 'var(--accent-fg)' }}>
                          {state.cwd.split(/[\\/]/).pop() || '/'}
                        </span>
                      </button>
                    </div>
                  )}
                </div>

                {/* 계층형 모델 선택 팝오버 (Antigravity / Claude / Codex 모델 선택 + 사용량 보기) */}
                <div className="relative min-w-0">
                  <button
                    ref={modelBtnRef}
                    type="button"
                    aria-haspopup="dialog"
                    aria-expanded={modelMenuOpen}
                    title={`모델: ${currentModelLabel}${currentEffortSuffix} · 실행 권한: ${currentModeLabel}`}
                    aria-label={`모델 및 권한 선택: ${currentModelLabel}${currentEffortSuffix} (${currentModeLabel})`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setPlusMenuOpen(false);
                      setContextGaugeOpen(false);
                      setModelMenuOpen((prev) => {
                        const next = !prev;
                        if (next) {
                          void refreshModels(false, adapterId);
                        }
                        return next;
                      });
                    }}
                    className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors text-[12.5px] font-medium max-w-full min-w-0 crew-composer-model"
                    style={{ color: 'var(--fg-soft)' }}
                  >
                    <span className="truncate min-w-0">
                      {currentModelLabel}
                      {currentEffortSuffix}
                    </span>
                    <ChevronDown size={13} className="shrink-0" style={{ color: 'var(--muted)' }} />
                  </button>

                  <ModelPickerPopover
                    key={adapterId}
                    open={active && modelMenuOpen}
                    anchorRef={modelBtnRef}
                    onClose={() => setModelMenuOpen(false)}
                    availableModelsCount={availableModels.length}
                    catalog={modelCatalog}
                    modelFamilies={modelFamilies}
                    currentModel={state.model}
                    currentEffort={state.effort}
                    refreshingModels={refreshingModels}
                    onRefreshModels={() => void handleRefreshModels()}
                    onSelectModel={requestSwitchModel}
                    modeOptions={MODE_OPTIONS}
                    currentMode={state.mode}
                    onSelectMode={(nextMode) => updateState({ mode: nextMode as ChatMode })}
                    onOpenUsage={() => {
                      setModelMenuOpen(false);
                      if (ctx.panes.getType('token-band')) {
                        void ctx.commands.execute('hud-token-bar:open-global', { splitIfMissing: true });
                      } else {
                        void ctx.commands.execute('settings:open', `${adapterId}-settings`);
                      }
                    }}
                  />
                </div>

                {!mobileComposer && projectAndWorkflow}
                {mobileComposer && contextRing}
                {hostId !== 'mobile-remote' && sessionSubagentRuns.length > 0 && (
                  <button
                    type="button"
                    onClick={() => openSubagentPane(sessionId)}
                    className="inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border text-[11px] font-medium cursor-pointer hover:bg-[var(--surface)] shrink-0"
                    style={{
                      borderColor: pendingSubagentAttention.length > 0
                        ? 'color-mix(in srgb, var(--warn) 55%, transparent)'
                        : activeSubagentCount > 0
                          ? 'color-mix(in srgb, var(--accent) 45%, transparent)'
                          : 'var(--border)',
                      color: pendingSubagentAttention.length > 0 ? 'var(--warn)' : 'var(--fg-soft)',
                    }}
                    title={activeSubagentCount > 0
                      ? `실행 중 ${activeSubagentCount}개 / 전체 ${sessionSubagentRuns.length}개 · 서브에이전트 모니터 열기`
                      : `총 ${sessionSubagentRuns.length}개 사용 · 서브에이전트 모니터 열기`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full shrink-0 ${activeSubagentCount > 0 && pendingSubagentAttention.length === 0 ? 'animate-pulse' : ''}`}
                      style={{
                        background: pendingSubagentAttention.length > 0
                          ? 'var(--warn)'
                          : activeSubagentCount > 0
                            ? 'var(--ok)'
                            : 'var(--muted)',
                      }}
                    />
                    <span>Agents {activeSubagentCount > 0 ? activeSubagentCount : sessionSubagentRuns.length}</span>
                  </button>
                )}

                {/* 동적 플러그인 슬롯: chat:composer-badge (런타임 자산 배지, 외부 로컬 타이머 배지 등) */}
                <div className="hidden @[480px]:flex items-center gap-1 shrink-0">
                  <SlotOutlet
                    slotId="pane.widget"
                    targetPaneType="chat"
                    anchor={PANE_WIDGET_ANCHORS.CHAT_COMPOSER_BADGE}
                    groupId={groupId}
                    tab={tab}
                    compactError={true}
                  />
                </div>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {!mobileComposer && contextRing}
                {isRunning && !input.trim() && attachedImages.length === 0 ? (
                  <button
                    type="button"
                    onClick={() => void cancelTurn(sessionId)}
                    className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition-opacity hover:opacity-85"
                    style={{ background: 'var(--surface)' }}
                    title="응답 중지 (⌃C)"
                    aria-label="응답 중지 (⌃C)"
                  >
                    <span className="w-2.5 h-2.5 rounded-[2px]" style={{ background: '#ef4444' }} />
                  </button>
                ) : (
                  <button
                    type="submit"
                    disabled={uploadBusy || (!input.trim() && attachedImages.length === 0) || !adapterAvailable}
                    className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition-all disabled:opacity-35 hover:opacity-90"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                    title={isRunning ? '대기열에 추가 (Enter · ⌥Enter 즉시 전송)' : '전송 (Enter)'}
                    aria-label={isRunning ? '대기열에 추가' : '전송'}
                  >
                    {mobileComposer ? <ArrowUp size={16} strokeWidth={1.75} /> : <ArrowRight size={15} strokeWidth={2.2} />}
                  </button>
                )}
              </div>
            </div>
          </form>

          {mobileComposer && (
            <div className="crew-composer-meta">
              <div className="crew-composer-usage">
                {metrics?.tokPerSec != null && <span>{Math.round(metrics.tokPerSec)} tok/s</span>}
                {metrics?.tokPerSec != null && metrics.lastCacheHitPct != null && <span aria-hidden>·</span>}
                {metrics?.lastCacheHitPct != null && <span>캐시 히트 {Math.round(metrics.lastCacheHitPct)}%</span>}
              </div>
              {projectAndWorkflow}
            </div>
          )}

          {/* 동적 플러그인 슬롯: chat:footer */}
          <SlotOutlet
            slotId="pane.widget"
            targetPaneType="chat"
            anchor={PANE_WIDGET_ANCHORS.CHAT_FOOTER}
            groupId={groupId}
            tab={tab}
          />
        </div>
      </div>
    </div>
    </ChatPaneActiveContext.Provider>
  );
};
