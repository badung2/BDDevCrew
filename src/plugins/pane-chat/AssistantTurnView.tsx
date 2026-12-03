import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Copy,
  FileText,
  FolderOpen,
  Loader2,
  MinusCircle,
  Pencil,
  Search,
  Sparkles,
  Terminal,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import { getDeskKernelBridge } from '../../kernel/client';
import { AssistantAnswer, useSmoothStreamingText } from './a2ui/Answer';
import { findA2uiActionLabel, parseA2uiActionPrompt, type A2uiAction } from '../../shared/a2ui';
import type { ChatBlock, ChatMessage, ChatStepItem, ToolCallItem } from '../../shared/types';
import { fmtAgo } from '../../utils/formatKo';
import { isRenderableLocalImagePath, renderSanitizedMarkdown } from './sanitizeMarkdown';
import { ChatPaneActiveContext, MessageAttachmentGrid } from './AttachmentThumbnail';
import { stripInternalUserPrefixes } from './remoteHistory';
import { isArtifactPreviewablePath, openLocalArtifactInPane, parseLineRange } from '../pane-artifact/openArtifact';

function formatElapsedKo(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem > 0 ? `${min}분 ${rem}초` : `${min}분`;
}

function getToolPresentation(tool: ToolCallItem): {
  Icon: React.FC<{ size?: number; className?: string; style?: React.CSSProperties }>;
  verb: string;
  runningVerb: string;
} {
  const n = (tool.name || '').toLowerCase();
  const k = (tool.kind || '').toLowerCase();
  if (k === 'execute' || n.includes('command') || n.includes('shell') || n.includes('terminal')) {
    return { Icon: Terminal, verb: '실행', runningVerb: '실행 중' };
  }
  if (k === 'read' || n.includes('read') || n.includes('view') || n.includes('list')) {
    return { Icon: FileText, verb: '읽기', runningVerb: '읽는 중' };
  }
  if (k === 'edit' || n.includes('edit') || n.includes('write') || n.includes('replace')) {
    return { Icon: Pencil, verb: '편집', runningVerb: '편집 중' };
  }
  if (k === 'search' || n.includes('search') || n.includes('grep') || n.includes('find')) {
    return { Icon: Search, verb: '검색', runningVerb: '검색 중' };
  }
  return { Icon: Wrench, verb: '도구', runningVerb: '실행 중' };
}

function normalizeMessageBlocks(message: ChatMessage): ChatBlock[] {
  if (message.blocks && message.blocks.length > 0) {
    return message.blocks;
  }
  const out: ChatBlock[] = [];
  if (message.thinking) {
    out.push({
      id: `legacy-th-${message.id}`,
      type: 'thinking',
      text: message.thinking,
      startedAt: message.createdAt,
      endedAt: message.endedAt ?? message.createdAt,
    });
  }
  if (message.tools && message.tools.length > 0) {
    for (const tool of message.tools) {
      out.push({ id: `legacy-tb-${tool.id}`, type: 'tool', tool });
    }
  }
  if (message.text) {
    out.push({ id: `legacy-tx-${message.id}`, type: 'text', text: message.text });
  }
  return out;
}

const thinkingTranslationCache = new Map<string, string>();

// Client-side LIFO queue (1 RPC at a time) so opening a long chat never piles up 20 RPCs
// against DaemonClient's 30s timeout and always translates the newest/retried block first.
type TranslateJob = { run: () => Promise<void> };
const MAX_CLIENT_TRANSLATE = 2;
let activeClientTranslates = 0;
const clientTranslateQueue: TranslateJob[] = [];

function enqueueClientTranslate(fn: () => Promise<void>): () => void {
  let canceled = false;
  const job: TranslateJob = {
    run: async () => {
      if (canceled) return;
      await fn();
    },
  };
  clientTranslateQueue.push(job);
  const pump = () => {
    while (activeClientTranslates < MAX_CLIENT_TRANSLATE && clientTranslateQueue.length > 0) {
      const next = clientTranslateQueue.pop(); // LIFO: newest / manual retry first
      if (!next) break;
      activeClientTranslates++;
      void next.run().finally(() => {
        activeClientTranslates--;
        pump();
      });
    }
  };
  pump();
  return () => {
    canceled = true;
    const idx = clientTranslateQueue.indexOf(job);
    if (idx >= 0) clientTranslateQueue.splice(idx, 1);
  };
}

const ThinkingBlockView: React.FC<{
  block: Extract<ChatBlock, { type: 'thinking' }>;
  isTurnStreaming: boolean;
  defaultOpen?: boolean;
  translateThinking?: boolean;
}> = ({ block, isTurnStreaming, defaultOpen = false, translateThinking = false }) => {
  const isActive = isTurnStreaming && !block.endedAt;
  const [open, setOpen] = useState(defaultOpen);
  const [now, setNow] = useState(() => Date.now());
  const rawText = block.text.trim();
  const [translated, setTranslated] = useState<string | null>(
    () => (rawText ? thinkingTranslationCache.get(rawText) ?? null : null)
  );
  const [translating, setTranslating] = useState(false);
  const [translateFailed, setTranslateFailed] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);
  const [showOriginal, setShowOriginal] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [nearViewport, setNearViewport] = useState(false);

  useEffect(() => {
    setOpen(defaultOpen);
  }, [defaultOpen]);

  useEffect(() => {
    if (!translateThinking || !open || isActive || !rawText || showOriginal) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setNearViewport(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: '160px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [translateThinking, open, isActive, rawText, showOriginal]);

  useEffect(() => {
    if (!isActive) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [isActive]);

  useEffect(() => {
    if (!translateThinking || !open || isActive || !rawText || showOriginal || !nearViewport) {
      setTranslating(false);
      return;
    }
    const cached = thinkingTranslationCache.get(rawText);
    if (cached !== undefined) {
      setTranslated(cached);
      setTranslateFailed(false);
      setTranslating(false);
      return;
    }
    const bridge = getDeskKernelBridge();
    if (!bridge) {
      setTranslating(false);
      return;
    }
    let cancelled = false;
    setTranslating(true);
    setTranslateFailed(false);
    const hostId = bridge.env.workspaceHostId;
    const cancelQueued = enqueueClientTranslate(async () => {
      if (cancelled) return;
      try {
        const res = await bridge.rpc.invoke<{
          ok: boolean;
          translated?: string;
          skipped?: boolean;
          error?: string;
        }>(
          'pane-chat:translateThinking',
          hostId ? { text: rawText, hostId } : { text: rawText }
        );
        if (cancelled) return;
        if (res?.ok && typeof res.translated === 'string') {
          if (thinkingTranslationCache.size >= 300) {
            const oldest = thinkingTranslationCache.keys().next().value;
            if (oldest !== undefined) thinkingTranslationCache.delete(oldest);
          }
          thinkingTranslationCache.set(rawText, res.translated);
          setTranslated(res.translated);
          setTranslateFailed(false);
        } else {
          setTranslateFailed(true);
        }
      } catch {
        if (!cancelled) setTranslateFailed(true);
      } finally {
        if (!cancelled) setTranslating(false);
      }
    });
    return () => {
      cancelled = true;
      cancelQueued();
      setTranslating(false);
    };
  }, [translateThinking, open, isActive, rawText, showOriginal, nearViewport, retrySeq]);

  const durMs = isActive
    ? Math.max(0, now - block.startedAt)
    : block.endedAt && block.endedAt > block.startedAt
      ? block.endedAt - block.startedAt
      : 0;

  const label = isActive
    ? durMs >= 1000
      ? `생각 중… ${formatElapsedKo(durMs)}`
      : '생각 중…'
    : durMs >= 1000
      ? `사고 과정 · ${formatElapsedKo(durMs)}`
      : '사고 과정';

  const hasDifferentTranslation = Boolean(translated && translated !== rawText);
  const rawDisplayText = translateThinking && !showOriginal && translated ? translated : rawText;
  const displayText = useSmoothStreamingText(rawDisplayText, isActive);
  const thinkingScrollRef = useRef<HTMLDivElement | null>(null);
  const displayLines = useMemo(() => (displayText ? displayText.split('\n') : []), [displayText]);
  const translationPhaseKey = showOriginal ? 'orig' : translated ? 'ko' : 'raw';

  useEffect(() => {
    if (!open || !isActive) return;
    const el = thinkingScrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 64) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, isActive, displayText]);

  return (
    <div ref={containerRef} className={isActive ? 'text-[12.5px] md-stream-fade' : 'text-[12.5px]'}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          className="inline-flex items-center gap-1.5 py-0.5 rounded-md cursor-pointer transition-opacity opacity-80 hover:opacity-100 select-none"
          style={{ color: 'var(--muted)' }}
        >
          {isActive ? (
            <Loader2 size={12} className="animate-spin shrink-0" style={{ color: 'var(--accent)' }} />
          ) : (
            <Sparkles size={12} className="shrink-0 opacity-75" />
          )}
          <span className={isActive ? 'font-medium' : undefined}>{label}</span>
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        {open && translateThinking && !isActive && translating && (
          <span className="inline-flex items-center gap-1 text-[11px]" style={{ color: 'var(--muted)' }}>
            <Loader2 size={10} className="animate-spin" />
            <span>번역 중…</span>
          </span>
        )}
        {open && translateThinking && !isActive && !translating && translateFailed && (
          <button
            type="button"
            onClick={() => setRetrySeq((n) => n + 1)}
            className="text-[10.5px] px-1.5 py-[1px] rounded border cursor-pointer opacity-75 hover:opacity-100 transition-opacity select-none"
            style={{
              borderColor: 'var(--border)',
              background: 'var(--surface)',
              color: 'var(--muted)',
            }}
            title="번역 다시 시도"
          >
            번역 재시도
          </button>
        )}
        {open && translateThinking && !isActive && !translating && hasDifferentTranslation && (
          <button
            type="button"
            onClick={() => setShowOriginal((v) => !v)}
            className="text-[10.5px] px-1.5 py-[1px] rounded border cursor-pointer opacity-70 hover:opacity-100 transition-opacity select-none"
            style={{
              borderColor: 'var(--border)',
              background: 'var(--surface)',
              color: 'var(--muted)',
            }}
            title={showOriginal ? '한국어 번역 보기' : '영어 원문 보기'}
          >
            {showOriginal ? '번역' : '원문'}
          </button>
        )}
      </div>
      {open && displayText && (
        <div
          key={translationPhaseKey}
          ref={thinkingScrollRef}
          className={`mt-1.5 pl-3 py-1 border-l-2 whitespace-pre-wrap break-words text-[12px] leading-relaxed max-h-56 overflow-y-auto scroll-thin${isActive ? ' md-stream-fade' : ''}`}
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          {isActive
            ? displayLines.map((line, i) => (
                <div key={i} className="md-stream-fade min-h-[1.2em]">
                  {line || '\u00A0'}
                </div>
              ))
            : displayText}
        </div>
      )}
    </div>
  );
};

const ToolBlockRow: React.FC<{ tool: ToolCallItem; defaultOpen?: boolean }> = ({
  tool,
  defaultOpen = false,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  useEffect(() => {
    setOpen(defaultOpen);
  }, [defaultOpen]);

  const { Icon, verb, runningVerb } = getToolPresentation(tool);
  const running = tool.status === 'running';
  const hasError = tool.status === 'error';
  const rawOutput = tool.outputPreview || '';
  const smoothOutput = useSmoothStreamingText(rawOutput, running);
  const hasOutput = Boolean(rawOutput.trim());
  const summary = tool.argsSummary || tool.title || tool.name;
  const outputScrollRef = useRef<HTMLPreElement | null>(null);
  const outputLines = useMemo(() => (smoothOutput ? smoothOutput.split('\n') : []), [smoothOutput]);

  useEffect(() => {
    if (!open || !running) return;
    const el = outputScrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist < 64) {
      el.scrollTop = el.scrollHeight;
    }
  }, [open, running, smoothOutput]);

  return (
    <div className={running ? 'text-[12.5px] md-stream-fade' : 'text-[12.5px]'}>
      <button
        type="button"
        onClick={() => {
          if (hasOutput) setOpen((v) => !v);
        }}
        className={`w-full text-left flex items-center gap-2 py-0.5 rounded-md transition-colors ${
          hasOutput ? 'cursor-pointer hover:bg-[var(--surface)] px-1.5 -mx-1.5' : 'cursor-default'
        }`}
        style={{ color: hasError ? 'var(--danger)' : 'var(--fg-soft)' }}
      >
        <span className="shrink-0 flex items-center" style={{ color: 'var(--muted)' }}>
          {running ? (
            <Loader2 size={12} className="animate-spin" style={{ color: 'var(--accent)' }} />
          ) : hasError ? (
            <AlertTriangle size={12} style={{ color: 'var(--danger)' }} />
          ) : (
            <Icon size={12} />
          )}
        </span>
        <span className="text-[11.5px] font-medium shrink-0" style={{ color: 'var(--muted)' }}>
          {running ? runningVerb : verb}
        </span>
        <span className="truncate font-mono text-[11.5px] min-w-0 flex-1">{summary}</span>
        {tool.name && summary !== tool.name && (
          <span
            className="text-[10px] font-mono px-1.5 py-[1px] rounded shrink-0 hidden sm:inline"
            style={{ background: 'var(--surface)', color: 'var(--muted)' }}
          >
            {tool.name}
          </span>
        )}
        {hasOutput && (
          <span className="shrink-0" style={{ color: 'var(--muted)' }}>
            {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </span>
        )}
      </button>
      {open && hasOutput && (
        <pre
          ref={outputScrollRef}
          className={`mt-1 ml-4 p-2.5 rounded-xl border text-[11px] font-mono overflow-x-auto max-h-40 whitespace-pre-wrap break-words scroll-thin${running ? ' md-stream-fade' : ''}`}
          style={{
            background: 'var(--sidebar)',
            borderColor: 'var(--border)',
            color: hasError ? 'var(--danger)' : 'var(--muted)',
          }}
        >
          {running
            ? outputLines.map((line, i) => (
                <div key={i} className="md-stream-fade min-h-[1.2em]">
                  {line || '\u00A0'}
                </div>
              ))
            : smoothOutput}
        </pre>
      )}
    </div>
  );
};

export const StepsChecklistView: React.FC<{
  items: ChatStepItem[];
  pinned?: boolean;
  isTurnStreaming?: boolean;
  onUnpin?: () => void;
}> = ({ items, pinned = false, isTurnStreaming = true, onUnpin }) => {
  const doneCount = items.filter((i) => i.status === 'done').length;
  return (
    <div
      className={`rounded-xl border px-3 py-2.5 space-y-1.5${isTurnStreaming ? ' md-stream-fade' : ''}`}
      style={{
        background: 'var(--card)',
        borderColor: pinned ? 'color-mix(in srgb, var(--accent) 36%, var(--border))' : 'var(--border)',
        boxShadow: pinned ? 'var(--shadow-sm)' : undefined,
      }}
    >
      <div className="flex items-center justify-between gap-2 text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
        <div className="flex items-center gap-1.5">
          <span>진행 단계</span>
          {pinned && (
            <span
              className="px-1.5 py-[0.5px] rounded text-[9.5px] font-semibold"
              style={{
                background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                color: 'var(--accent)',
              }}
            >
              고정됨
            </span>
          )}
        </div>
        <div className="flex items-center gap-2">
          <span className="tabular-nums">
            {doneCount} / {items.length} 완료
          </span>
          {pinned && onUnpin && (
            <button
              type="button"
              onClick={onUnpin}
              className="p-0.5 rounded hover:bg-[var(--surface)] cursor-pointer opacity-70 hover:opacity-100 transition-opacity"
              style={{ color: 'var(--muted)' }}
              title="하단 고정 해제 (원래 위치에 표시)"
              aria-label="진행 단계 하단 고정 해제"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>
      <div className="space-y-1">
        {items.map((item, idx) => (
          <div key={`${item.title}-${idx}`} className="flex items-center gap-2 text-[12px]">
            {item.status === 'done' ? (
              <CheckCircle2 size={13} className="shrink-0" style={{ color: '#22c55e' }} />
            ) : item.status === 'in_progress' ? (
              isTurnStreaming ? (
                <Loader2 size={13} className="shrink-0 animate-spin" style={{ color: 'var(--accent)' }} />
              ) : (
                <MinusCircle size={13} className="shrink-0 opacity-65" style={{ color: 'var(--muted)' }} />
              )
            ) : item.status === 'failed' ? (
              <XCircle size={13} className="shrink-0" style={{ color: 'var(--danger)' }} />
            ) : item.status === 'skipped' ? (
              <MinusCircle size={13} className="shrink-0" style={{ color: 'var(--muted)' }} />
            ) : (
              <Circle size={13} className="shrink-0 opacity-45" style={{ color: 'var(--muted)' }} />
            )}
            <span
              className={item.status === 'done' ? 'line-through opacity-65' : undefined}
              style={{ color: item.status === 'in_progress' ? 'var(--fg)' : 'var(--fg-soft)' }}
            >
              {item.title}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

export const InlineImageLightbox: React.FC<{
  src: string;
  alt?: string;
  localPath?: string;
  onClose: () => void;
}> = ({ src, alt, localPath, onClose }) => {
  const paneActive = useContext(ChatPaneActiveContext);
  useEffect(() => {
    if (!paneActive) onClose();
  }, [paneActive, onClose]);

  useEffect(() => {
    if (!paneActive) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [paneActive, onClose]);

  if (!paneActive) return null;

  const fileName = localPath ? localPath.split('/').pop() || localPath : alt || '이미지 미리보기';

  return createPortal(
    <div
      className="fixed inset-0 z-[200] flex items-center justify-center p-6"
      style={{ background: 'rgba(0, 0, 0, 0.76)', backdropFilter: 'blur(4px)' }}
      onClick={onClose}
    >
      <div
        className="relative max-w-[90vw] max-h-[88vh] flex flex-col items-center gap-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          className="absolute -top-3 -right-3 w-7 h-7 rounded-full flex items-center justify-center cursor-pointer transition-transform hover:scale-105"
          style={{
            background: 'var(--card)',
            color: 'var(--fg)',
            border: '1px solid var(--border-strong)',
            boxShadow: 'var(--shadow-popover)',
          }}
          title="닫기 (Esc)"
          aria-label="이미지 미리보기 닫기"
        >
          <X size={14} />
        </button>
        <img
          src={src}
          alt={alt || fileName}
          className="max-w-[88vw] max-h-[78vh] rounded-xl object-contain"
          style={{ background: 'var(--card)', boxShadow: '0 20px 60px rgba(0, 0, 0, 0.45)' }}
        />
        <div
          className="px-3 py-1.5 rounded-full text-[11.5px] flex items-center gap-2.5 max-w-[84vw]"
          style={{ background: 'rgba(18, 20, 24, 0.86)', color: '#f4f4f5' }}
        >
          <span className="truncate font-mono">{fileName}</span>
          {localPath && (
            <button
              type="button"
              onClick={() => {
                void getDeskKernelBridge()?.rpc.invoke('kernel:shell:show-in-finder', { targetPath: localPath });
              }}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] cursor-pointer hover:bg-white/15 shrink-0"
              style={{ color: '#93c5fd' }}
              title={localPath}
            >
              <FolderOpen size={11} />
              <span>Finder</span>
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
};

export interface AssistantTurnViewProps {
  message: ChatMessage;
  transcriptView: 'normal' | 'thinking' | 'detailed';
  expandThinkingByDefault?: boolean;
  expandToolsByDefault?: boolean;
  translateThinking?: boolean;
  hideInlineSteps?: boolean;
  hideInlineA2ui?: boolean;
  isSessionRunning?: boolean;
  cwd?: string;
  groupId?: string;
  onA2uiPin?: () => void;
  onA2uiAction?: (action: A2uiAction) => void;
  browser?: boolean;
}

export const AssistantTurnView: React.FC<AssistantTurnViewProps> = ({
  message,
  transcriptView,
  expandThinkingByDefault,
  expandToolsByDefault,
  translateThinking = false,
  hideInlineSteps = false,
  hideInlineA2ui = false,
  isSessionRunning = false,
  cwd,
  groupId,
  onA2uiPin,
  onA2uiAction,
  browser = false,
}) => {
  const blocks = useMemo(() => normalizeMessageBlocks(message), [message]);
  const defaultThinkingOpen = typeof expandThinkingByDefault === 'boolean'
    ? expandThinkingByDefault
    : transcriptView === 'thinking' || transcriptView === 'detailed';
  const defaultToolsOpen = typeof expandToolsByDefault === 'boolean'
    ? expandToolsByDefault
    : transcriptView === 'detailed';
  const defaultWorkOpen = transcriptView !== 'normal' || defaultThinkingOpen || defaultToolsOpen;
  const [workExpanded, setWorkExpanded] = useState(defaultWorkOpen);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [lightbox, setLightbox] = useState<{ src: string; alt?: string; localPath?: string } | null>(null);

  useEffect(() => {
    setWorkExpanded(defaultWorkOpen);
  }, [defaultWorkOpen]);

  useEffect(() => {
    if (!message.streaming) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [message.streaming]);

  const remoteWorkspace = browser || Boolean(getDeskKernelBridge()?.env.workspaceHostId);
  // The setting controls prompt instructions, not how completed assistant answers are displayed.
  const isStreamingTurn = Boolean(message.streaming || isSessionRunning);
  const canRenderA2ui = message.role === 'assistant' && !isStreamingTurn;

  // Separate trailing final answer text from preceding work steps (just like vanilla Antigravity)
  const { workBlocks, finalTextBlock } = useMemo(() => {
    let lastTextIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.type === 'text' && b.text.trim()) {
        lastTextIdx = i;
        break;
      }
    }
    const hasWorkAfterLastText =
      lastTextIdx >= 0 && blocks.slice(lastTextIdx + 1).some((b) => b.type === 'tool' || b.type === 'thinking');

    if (lastTextIdx >= 0 && !hasWorkAfterLastText) {
      return {
        workBlocks: blocks.slice(0, lastTextIdx),
        finalTextBlock: blocks[lastTextIdx] as Extract<ChatBlock, { type: 'text' }>,
      };
    }
    return {
      workBlocks: blocks,
      finalTextBlock: null,
    };
  }, [blocks]);

  const handleProseClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const img = target.closest('img.md-chat-img') as HTMLImageElement | null;
    if (img) {
      e.preventDefault();
      e.stopPropagation();
      const src = img.getAttribute('src');
      if (src) {
        setLightbox({
          src,
          alt: img.getAttribute('alt') || undefined,
          localPath: img.getAttribute('data-local-path') || undefined,
        });
      }
      return;
    }

    const link = target.closest('a') as HTMLAnchorElement | null;
    if (!link) return;

    const localFile = link.getAttribute('data-local-file');
    if (localFile) {
      e.preventDefault();
      e.stopPropagation();
      if (!remoteWorkspace && isRenderableLocalImagePath(localFile)) {
        setLightbox({
          src: `desk-app://local-media?path=${encodeURIComponent(localFile)}`,
          alt: link.textContent || undefined,
          localPath: localFile,
        });
      } else if (remoteWorkspace || isArtifactPreviewablePath(localFile)) {
        const range = parseLineRange(link.getAttribute('data-local-lines'));
        const opened = openLocalArtifactInPane({
          filePath: localFile,
          sourceGroupId: groupId,
          ...range,
        });
        if (!opened && !remoteWorkspace) {
          void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-path', { targetPath: localFile });
        }
      } else {
        void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-path', { targetPath: localFile });
      }
      return;
    }

    const href = link.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href)) {
      e.preventDefault();
      e.stopPropagation();
      void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-external', { url: href });
    }
  };

  const toolCount = useMemo(
    () => workBlocks.filter((b) => b.type === 'tool').length,
    [workBlocks]
  );
  const hasThinking = useMemo(
    () => workBlocks.some((b) => b.type === 'thinking'),
    [workBlocks]
  );
  const elapsedMs = message.streaming
    ? Math.max(0, now - message.createdAt)
    : message.endedAt && message.endedAt > message.createdAt
      ? message.endedAt - message.createdAt
      : 0;

  if (!message.streaming && workBlocks.length === 0 && !finalTextBlock) {
    return null;
  }

  const workSummaryLabel = (() => {
    const durPart = elapsedMs >= 1000 ? ` · ${formatElapsedKo(elapsedMs)}` : '';
    if (toolCount > 0) {
      return `작업 과정${durPart} · 도구 ${toolCount}개`;
    }
    if (hasThinking) {
      return `사고 과정${durPart}`;
    }
    return `진행 과정${durPart}`;
  })();

  const handleCopy = () => {
    const copyText = finalTextBlock?.text || message.text;
    if (!copyText) return;
    void navigator.clipboard.writeText(copyText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const renderBlockItem = (block: ChatBlock, idx: number, isStreaming: boolean) => {
    if (block.type === 'thinking') {
      return (
        <ThinkingBlockView
          key={block.id || idx}
          block={block}
          isTurnStreaming={isStreaming}
          defaultOpen={defaultThinkingOpen}
          translateThinking={translateThinking}
        />
      );
    }
    if (block.type === 'tool') {
      return (
        <ToolBlockRow
          key={block.id || idx}
          tool={block.tool}
          defaultOpen={defaultToolsOpen}
        />
      );
    }
    if (block.type === 'steps') {
      if (hideInlineSteps) return null;
      return <StepsChecklistView key={block.id || idx} items={block.items} isTurnStreaming={isStreaming} />;
    }
    if (block.type === 'plan') {
      return (
        <div
          key={block.id || idx}
          className={`rounded-xl border px-3.5 py-2.5 space-y-1.5${isStreaming ? ' md-stream-fade' : ''}`}
          style={{
            background: 'color-mix(in srgb, var(--accent) 5%, var(--card))',
            borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--border))',
          }}
        >
          <div className="text-[11px] font-semibold" style={{ color: 'var(--accent)' }}>
            제안된 구현 계획
          </div>
          <div
            className="md-prose text-[12.5px] leading-relaxed"
            onClick={handleProseClick}
            dangerouslySetInnerHTML={{ __html: renderSanitizedMarkdown(block.text, cwd, remoteWorkspace, browser) }}
          />
        </div>
      );
    }
    // Intermediate progress text between tool steps (styled quieter than final response, just like vanilla Antigravity)
    return (
      <div
        key={block.id || idx}
        className="text-[13px] leading-relaxed opacity-85"
        style={{ color: 'var(--fg-soft)' }}
      >
        <AssistantAnswer
          text={block.text}
          canRenderA2ui={canRenderA2ui}
          streaming={isStreamingTurn}
          hideSurfaces={hideInlineA2ui}
          cwd={cwd}
          remote={remoteWorkspace}
          browser={browser}
          onClick={handleProseClick}
          onA2uiAction={onA2uiAction} onPin={onA2uiPin}
        />
      </div>
    );
  };

  return (
    <div className="space-y-2 group/assistant-turn">
      {/* 1. 스트리밍 중: 실시간 작업 타임라인 + 포커스 표시 */}
      {message.streaming ? (
        <div className="space-y-2">
          {workBlocks.length > 0 && (
            <div className="space-y-1.5 pl-0.5">
              {workBlocks.map((b, i) => renderBlockItem(b, i, true))}
            </div>
          )}

          {(!finalTextBlock || message.focus) && (
            <div
              className="inline-flex items-center gap-2 text-[12.5px] select-none md-stream-fade"
              style={{ color: 'var(--muted)' }}
            >
              <Loader2 size={13} className="animate-spin shrink-0" style={{ color: 'var(--accent)' }} />
              <span>{message.focus || (workBlocks.length > 0 ? '작업 진행 중…' : '생각 중…')}</span>
              {elapsedMs >= 1000 && (
                <span className="tabular-nums opacity-75">{formatElapsedKo(elapsedMs)}</span>
              )}
            </div>
          )}
        </div>
      ) : (
        /* 2. 완료된 턴: 순정 Antigravity처럼 작업 과정을 깔끔하게 접고 펼침 */
        workBlocks.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setWorkExpanded((v) => !v)}
              className="inline-flex items-center gap-1.5 py-1 px-2 -ml-2 rounded-lg text-[12.5px] cursor-pointer transition-colors hover:bg-[var(--surface)] select-none"
              style={{ color: 'var(--muted)' }}
            >
              {workExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              <span>{workSummaryLabel}</span>
            </button>
            {workExpanded && (
              <div
                className="mt-1.5 pl-3 border-l-2 space-y-2"
                style={{ borderColor: 'var(--border)' }}
              >
                {workBlocks.map((b, i) => renderBlockItem(b, i, false))}
              </div>
            )}
          </div>
        )
      )}

      {/* 3. 최종 응답 마크다운 */}
      {finalTextBlock && (
        <AssistantAnswer text={finalTextBlock.text} canRenderA2ui={canRenderA2ui} streaming={isStreamingTurn} hideSurfaces={hideInlineA2ui} cwd={cwd}
          remote={remoteWorkspace} browser={browser} onClick={handleProseClick} onA2uiAction={onA2uiAction} onPin={onA2uiPin} />
      )}

      {lightbox && (
        <InlineImageLightbox
          src={lightbox.src}
          alt={lightbox.alt}
          localPath={lightbox.localPath}
          onClose={() => setLightbox(null)}
        />
      )}

      {/* 4. 완료된 응답 하단 액션 바 (복사 · 타임스탬프 · 소요 시간) */}
      {!message.streaming && (finalTextBlock || message.text) && (
        <div
          data-crew-reply-at={message.role === 'assistant' ? message.endedAt ?? message.createdAt : undefined}
          className="pt-0.5 flex items-center gap-2.5 text-[11px] select-none"
          style={{ color: 'var(--muted)' }}
        >
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 px-1.5 py-0.5 -ml-1.5 rounded-md hover:bg-[var(--surface)] cursor-pointer transition-opacity opacity-70 hover:opacity-100"
            title="응답 복사"
          >
            {copied ? <Check size={11} style={{ color: '#22c55e' }} /> : <Copy size={11} />}
            <span>{copied ? '복사됨' : '복사'}</span>
          </button>
          {message.createdAt > 0 && <span>{fmtAgo(message.createdAt)}</span>}
          {elapsedMs >= 1000 && (
            <span className="tabular-nums opacity-75">· {formatElapsedKo(elapsedMs)}</span>
          )}
        </div>
      )}
    </div>
  );
};

export const QueuedUserBubble: React.FC<{
  prompt: string;
  images?: string[];
  onCancel: () => void;
}> = ({ prompt, images, onCancel }) => (
  <div className="flex justify-end items-center gap-1.5 group/queued-msg">
    <button
      type="button"
      onClick={onCancel}
      className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer text-[11px] opacity-55 hover:opacity-100 transition-opacity shrink-0"
      style={{ color: 'var(--muted)' }}
      title="대기 중인 메시지 취소"
      aria-label="대기 중인 메시지 취소"
    >
      ✕
    </button>
    <div
      className="relative max-w-[80%] rounded-[18px] border px-4 py-2.5 leading-relaxed whitespace-pre-wrap break-words overflow-hidden"
      style={{
        fontSize: 'var(--chat-font-size, 14px)',
        background: 'var(--card)',
        borderColor: 'var(--border)',
        color: 'var(--fg)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 animate-pulse"
        style={{ background: 'color-mix(in srgb, var(--fg) 5%, transparent)' }}
      />
      <div className="relative">
        {images && images.length > 0 && (
          <MessageAttachmentGrid images={images} chipBackground="var(--surface)" />
        )}
        {prompt && <div>{prompt}</div>}
        <div className="mt-1 flex items-center gap-1 text-[10.5px]" style={{ color: 'var(--muted)' }}>
          <Loader2 size={9} className="animate-spin" />
          <span>대기 중</span>
        </div>
      </div>
    </div>
  </div>
);

function formatA2uiContextValue(value: unknown): string {
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'boolean') return value ? '예' : '아니오';
  return String(value ?? '');
}

interface ParsedTaskNotification {
  origin?: string;
  taskId: string;
  tag: string;
  agent: string;
  status: string;
  userInstruction?: string;
  summary?: string;
  result?: string;
}

function parseTaskNotifications(text: string): ParsedTaskNotification[] | null {
  if (!text || !text.includes('<task-notification')) return null;
  const blockRe = /<task-notification(?:\s+origin="([^"]*)")?>([\s\S]*?)<\/task-notification>/g;
  const items: ParsedTaskNotification[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;
  const readTag = (body: string, name: string): string | undefined => {
    const m = body.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`));
    return m ? m[1].trim() : undefined;
  };
  while ((match = blockRe.exec(text)) !== null) {
    if (text.slice(cursor, match.index).trim()) return null;
    const body = match[2] || '';
    items.push({
      origin: match[1] || undefined,
      taskId: readTag(body, 'task-id') || '',
      tag: readTag(body, 'tag') || '',
      agent: readTag(body, 'agent') || 'subagent',
      status: readTag(body, 'status') || 'done',
      userInstruction: readTag(body, 'user-instruction'),
      summary: readTag(body, 'summary'),
      result: readTag(body, 'result'),
    });
    cursor = blockRe.lastIndex;
  }
  if (items.length === 0 || text.slice(cursor).trim()) return null;
  return items;
}

const TASK_NOTIF_STATUS_KO: Record<string, { label: string; color: string }> = {
  done: { label: '완료', color: '#22c55e' },
  partial: { label: '부분 완료', color: '#f59e0b' },
  failed: { label: '실패', color: 'var(--danger)' },
  cancelled: { label: '취소', color: 'var(--muted)' },
};

const TaskNotificationItemCard: React.FC<{ item: ParsedTaskNotification }> = ({ item }) => {
  const [expanded, setExpanded] = useState(false);
  const statusKey = item.status.toLowerCase();
  const meta = TASK_NOTIF_STATUS_KO[statusKey] || { label: item.status, color: 'var(--muted)' };
  const hasBody = Boolean(item.result || item.summary || item.userInstruction);
  const renderedResult = useMemo(
    () => (expanded && item.result ? renderSanitizedMarkdown(item.result) : ''),
    [expanded, item.result]
  );
  return (
    <div
      className="rounded-xl border overflow-hidden transition-colors"
      style={{
        background: 'var(--card)',
        borderColor: item.origin === 'user-direct'
          ? 'color-mix(in srgb, var(--accent) 42%, var(--border))'
          : 'var(--border)',
      }}
    >
      <button
        type="button"
        disabled={!hasBody}
        aria-expanded={hasBody ? expanded : undefined}
        onClick={() => hasBody && setExpanded((v) => !v)}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-[12px] cursor-pointer disabled:cursor-default hover:bg-[var(--surface)] transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0">
          {statusKey === 'done' ? (
            <CheckCircle2 size={13} className="shrink-0" style={{ color: meta.color }} />
          ) : statusKey === 'failed' ? (
            <XCircle size={13} className="shrink-0" style={{ color: meta.color }} />
          ) : statusKey === 'cancelled' ? (
            <MinusCircle size={13} className="shrink-0" style={{ color: meta.color }} />
          ) : (
            <AlertTriangle size={13} className="shrink-0" style={{ color: meta.color }} />
          )}
          <span
            className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded text-[10px] font-semibold shrink-0"
            style={{ background: 'var(--surface)', color: 'var(--muted)' }}
          >
            <Bot size={10} />
            <span>{item.agent}</span>
          </span>
          {item.tag && (
            <span className="font-mono text-[11px] truncate" style={{ color: 'var(--fg-soft)' }}>
              {item.tag}
            </span>
          )}
          {item.origin === 'user-direct' && (
            <span
              className="px-1.5 py-[1px] rounded text-[10px] font-semibold shrink-0"
              style={{ background: 'color-mix(in srgb, var(--accent) 16%, transparent)', color: 'var(--accent)' }}
            >
              직접 지시 반영
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="text-[11px] font-medium" style={{ color: meta.color }}>
            {meta.label}
          </span>
          {hasBody && (expanded ? <ChevronDown size={13} style={{ color: 'var(--muted)' }} /> : <ChevronRight size={13} style={{ color: 'var(--muted)' }} />)}
        </div>
      </button>
      {expanded && hasBody && (
        <div className="px-3 pb-2.5 pt-2 border-t space-y-2 text-[12px]" style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
          {item.userInstruction && (
            <div className="rounded-lg border px-2.5 py-1.5 text-[11.5px]" style={{ borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--border))', background: 'var(--card)' }}>
              <div className="text-[10px] font-semibold mb-0.5" style={{ color: 'var(--accent)' }}>사용자 직접 지시</div>
              <div className="whitespace-pre-wrap break-words">{item.userInstruction}</div>
            </div>
          )}
          {item.summary && (
            <div className="whitespace-pre-wrap break-words" style={{ color: 'var(--fg-soft)' }}>{item.summary}</div>
          )}
          {item.result && (
            <div
              className="md-body max-h-96 overflow-y-auto scroll-thin text-[12px] leading-relaxed"
              dangerouslySetInnerHTML={{ __html: renderedResult }}
            />
          )}
        </div>
      )}
    </div>
  );
};

export const UserMessageBubble: React.FC<{
  message: ChatMessage;
  previousAssistantText?: string;
}> = ({ message, previousAssistantText }) => {
  const [copied, setCopied] = useState(false);
  const [showRawAction, setShowRawAction] = useState(false);

  const visibleText = useMemo(() => stripInternalUserPrefixes(message.text), [message.text]);
  const taskNotifications = useMemo(() => parseTaskNotifications(visibleText), [visibleText]);
  const a2uiAction = useMemo(() => parseA2uiActionPrompt(visibleText), [visibleText]);
  const a2uiLabel = useMemo(
    () => (a2uiAction ? findA2uiActionLabel(previousAssistantText, a2uiAction) : null),
    [previousAssistantText, a2uiAction]
  );

  const handleCopy = () => {
    void navigator.clipboard.writeText(visibleText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1400);
  };

  if (visibleText !== message.text && !visibleText.trim() && !message.images?.length) return null;

  if (taskNotifications) {
    return (
      <div className="space-y-1.5 group/user-msg">
        <div className="flex items-center justify-between gap-2 px-1">
          <span className="text-[11px] font-medium" style={{ color: 'var(--muted)' }}>
            서브에이전트 보고 {taskNotifications.length > 1 ? `${taskNotifications.length}건` : ''}
          </span>
          <button
            type="button"
            onClick={handleCopy}
            className="p-1 rounded-md hover:bg-[var(--surface)] cursor-pointer opacity-0 group-hover/user-msg:opacity-80 hover:!opacity-100 transition-opacity shrink-0"
            style={{ color: 'var(--muted)' }}
            title="원본 알림 복사"
          >
            {copied ? <Check size={12} style={{ color: '#22c55e' }} /> : <Copy size={12} />}
          </button>
        </div>
        {taskNotifications.map((item, i) => (
          <TaskNotificationItemCard key={`${item.taskId || item.tag}-${i}`} item={item} />
        ))}
      </div>
    );
  }

  if (a2uiAction) {
    const contextEntries = Object.entries(a2uiAction.action.context);
    const displayLabel = a2uiLabel || a2uiAction.action.name;
    return (
      <div className="flex justify-end items-center gap-1.5 group/user-msg">
        <button
          type="button"
          onClick={handleCopy}
          className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer opacity-0 group-hover/user-msg:opacity-80 hover:!opacity-100 transition-opacity shrink-0"
          style={{ color: 'var(--muted)' }}
          title="원본 액션 복사"
        >
          {copied ? <Check size={12} style={{ color: '#22c55e' }} /> : <Copy size={12} />}
        </button>
        <div
          className="max-w-[80%] rounded-[18px] border px-3.5 py-2.5 leading-relaxed break-words"
          style={{
            fontSize: 'var(--chat-font-size, 14px)',
            background: 'var(--surface)',
            borderColor: 'color-mix(in srgb, var(--accent) 32%, var(--border))',
            color: 'var(--fg)',
            boxShadow: 'var(--shadow-sm)',
          }}
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className="inline-flex items-center px-1.5 py-[1px] rounded text-[10px] font-semibold tracking-wide shrink-0"
                style={{
                  background: 'color-mix(in srgb, var(--accent) 16%, transparent)',
                  color: 'var(--accent)',
                }}
              >
                A2UI
              </span>
              <span className="font-medium truncate">{displayLabel}</span>
            </div>
            <button
              type="button"
              onClick={() => setShowRawAction((v) => !v)}
              className="inline-flex items-center gap-0.5 text-[11px] px-1.5 py-0.5 rounded-md cursor-pointer opacity-65 hover:opacity-100 hover:bg-[var(--card)] transition-opacity shrink-0"
              style={{ color: 'var(--muted)' }}
              title="원본 A2UI 액션 JSON 보기"
            >
              <span>JSON</span>
              {showRawAction ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            </button>
          </div>
          {contextEntries.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {contextEntries.map(([k, v]) => (
                <span
                  key={k}
                  className="inline-flex items-center gap-1.5 rounded-lg border px-2 py-0.5 text-[12px]"
                  style={{
                    background: 'var(--card)',
                    borderColor: 'var(--border)',
                    color: 'var(--fg-soft)',
                  }}
                >
                  <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    {k}
                  </span>
                  <span className="font-medium" style={{ color: 'var(--fg)' }}>
                    {formatA2uiContextValue(v)}
                  </span>
                </span>
              ))}
            </div>
          )}
          {showRawAction && (
            <pre
              className="mt-2 p-2 rounded-xl border text-[11px] font-mono overflow-x-auto max-h-40 whitespace-pre-wrap break-all scroll-thin"
              style={{
                background: 'var(--card)',
                borderColor: 'var(--border)',
                color: 'var(--muted)',
              }}
            >
              {JSON.stringify(a2uiAction, null, 2)}
            </pre>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="flex justify-end items-center gap-1.5 group/user-msg">
      <button
        type="button"
        onClick={handleCopy}
        className="p-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer opacity-0 group-hover/user-msg:opacity-80 hover:!opacity-100 transition-opacity shrink-0"
        style={{ color: 'var(--muted)' }}
        title="메시지 복사"
      >
        {copied ? <Check size={12} style={{ color: '#22c55e' }} /> : <Copy size={12} />}
      </button>
      <div
        className="max-w-[80%] rounded-[18px] border px-4 py-2.5 leading-relaxed whitespace-pre-wrap break-words"
        style={{
          fontSize: 'var(--chat-font-size, 14px)',
          background: 'var(--surface)',
          borderColor: 'var(--border)',
          color: 'var(--fg)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        {message.images && message.images.length > 0 && (
          <MessageAttachmentGrid images={message.images} chipBackground="var(--card)" />
        )}
        {visibleText}
      </div>
    </div>
  );
};
