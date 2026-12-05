import React, { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Loader2, X } from 'lucide-react';
import { isA2uiBinding, parseA2uiFences, resolveA2uiValue, type A2uiAction, type A2uiNode, type A2uiSegment } from '../../../shared/a2ui';
import { renderSanitizedMarkdown } from '../sanitizeMarkdown';
import { getDeskKernelBridge } from '../../../kernel/client';
import { InlineImageLightbox, useProseLinks } from '../proseLinks';

const InteractiveSurface = lazy(() => import('./InteractiveSurface'));

class SurfaceBoundary extends React.Component<React.PropsWithChildren<{ fallback: React.ReactNode }>, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

export function useSmoothStreamingText(text: string, streaming: boolean): string {
  const [shownLen, setShownLen] = useState<number>(() => (streaming ? 0 : text.length));
  const targetRef = useRef(text);
  const shownRef = useRef(shownLen);
  targetRef.current = text;
  shownRef.current = shownLen;

  useEffect(() => {
    if (!streaming) {
      if (shownRef.current !== text.length) {
        shownRef.current = text.length;
        setShownLen(text.length);
      }
      return;
    }
    if (text.length < shownRef.current) {
      shownRef.current = text.length;
      setShownLen(text.length);
      return;
    }
    if (shownRef.current >= text.length) return;

    let rafId = 0;
    const tick = () => {
      const target = targetRef.current;
      const cur = shownRef.current;
      const remaining = target.length - cur;
      if (remaining <= 0) return;
      const maxStep = remaining > 300 ? 12 : 6;
      let next = cur + Math.max(1, Math.min(maxStep, Math.ceil(remaining * 0.12)));
      if (next > target.length) next = target.length;
      if (next < target.length) {
        const code = target.charCodeAt(next - 1);
        if (code >= 0xd800 && code <= 0xdbff) next += 1;
      }
      shownRef.current = next;
      setShownLen(next);
      if (next < target.length) rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [text, streaming]);

  return streaming ? text.slice(0, shownLen) : text;
}

function splitMarkdownBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const lines = markdown.split('\n');
  let buf: string[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && line.trim().length === marker.length) {
        inFence = false;
      }
      buf.push(line);
      continue;
    }
    if (!inFence && line.trim() === '') {
      if (buf.length > 0) {
        blocks.push(buf.join('\n'));
        buf = [];
      }
      continue;
    }
    buf.push(line);
  }
  if (buf.length > 0) blocks.push(buf.join('\n'));
  return blocks;
}

const REVEAL_MS = 280; // Keep in sync with .md-stream-reveal.
type RevealRange = { start: number; end: number; addedAt: number };
type RevealFrame = { text: string; ranges: RevealRange[] };

function advanceReveal(previous: RevealFrame, text: string, now: number): RevealFrame {
  const old = previous.text;
  const active = previous.ranges.filter(({ addedAt }) => now - addedAt < REVEAL_MS);
  const ranges: RevealRange[] = [];
  const add = (start: number, end: number, addedAt: number) => {
    if (start === end) return;
    const last = ranges.at(-1);
    if (last?.end === start && last.addedAt === addedAt) last.end = end;
    else ranges.push({ start, end, addedAt });
  };
  let rangeIndex = 0;
  const keep = (from: number, to: number, offset: number) => {
    while (rangeIndex < active.length && active[rangeIndex].end <= from) rangeIndex++;
    while (rangeIndex < active.length) {
      const range = active[rangeIndex];
      if (range.start >= to) break;
      add(Math.max(from, range.start) + offset, Math.min(to, range.end) + offset, range.addedAt);
      if (range.end > to) break;
      rangeIndex++;
    }
  };

  let prefix = 0;
  while (prefix < old.length && prefix < text.length && old[prefix] === text[prefix]) prefix++;
  let oldEnd = old.length;
  let newEnd = text.length;
  // Marked can append its own newline (e.g. inside <pre>); don't age it again.
  while (oldEnd > prefix && newEnd > prefix && old[oldEnd - 1] === text[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  keep(0, prefix, 0);
  // Closing inline Markdown can remove visible delimiters. Carry the surviving
  // text's age across that reparse rather than fading the formatted text again.
  let fresh = prefix;
  for (let from = prefix; fresh < newEnd && from < oldEnd;) {
    const char = String.fromCodePoint(text.codePointAt(fresh)!);
    const match = old.indexOf(char, from);
    if (match < 0 || match + char.length > oldEnd) break;
    keep(match, match + char.length, fresh - match);
    fresh += char.length;
    from = match + char.length;
  }
  add(fresh, newEnd, now);
  keep(oldEnd, old.length, newEnd - oldEnd);
  return { text, ranges };
}

type MarkdownChunkProps = {
  value: string;
  cwd?: string;
  remote: boolean;
  browser: boolean;
  onClick: React.MouseEventHandler<HTMLDivElement>;
};

const MemoMarkdownChunk = React.memo(function MemoMarkdownChunk({
  value, cwd, remote, browser, onClick,
}: MarkdownChunkProps) {
  const html = useMemo(() => renderSanitizedMarkdown(value, cwd, remote, browser), [value, cwd, remote, browser]);
  return <div className="md-prose break-words" onClick={onClick} data-chat-search-text dangerouslySetInnerHTML={{ __html: html }} />;
});

const StreamingMarkdownChunk = React.memo(function StreamingMarkdownChunk({
  value, cwd, remote, browser, onClick,
}: MarkdownChunkProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const previous = useRef<RevealFrame>({ text: '', ranges: [] });
  const html = useMemo(() => renderSanitizedMarkdown(value, cwd, remote, browser), [value, cwd, remote, browser]);

  useLayoutEffect(() => {
    const host = hostRef.current!;
    const doc = host.ownerDocument;
    const template = doc.createElement('template');
    template.innerHTML = html; // Already sanitized; decorate text nodes only.
    const content = template.content;
    const now = performance.now();
    const frame = advanceReveal(previous.current, content.textContent ?? '', now);
    previous.current = frame;
    const walker = doc.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
    let offset = 0;
    let i = 0;
    for (const node of nodes) {
      const end = offset + node.length;
      let tail = node;
      let cursor = offset;
      while (i < frame.ranges.length && frame.ranges[i].start < end) {
        const { start, end: rangeEnd, addedAt } = frame.ranges[i];
        if (rangeEnd <= cursor) { i++; continue; }
        if (start > cursor) {
          tail = tail.splitText(start - cursor);
          cursor = start;
        }
        const cut = Math.min(end, rangeEnd);
        const rest = cut < end ? tail.splitText(cut - cursor) : null;
        const span = doc.createElement('span');
        span.className = 'md-stream-reveal';
        span.style.animationDelay = `-${now - addedAt}ms`;
        tail.replaceWith(span);
        span.append(tail);
        if (rangeEnd === cut) i++;
        if (!rest) break;
        tail = rest;
        cursor = cut;
      }
      offset = end;
    }
    host.replaceChildren(content);
  }, [html]);

  return <div ref={hostRef} className="md-prose break-words" onClick={onClick} data-chat-search-text />;
});

function StreamingMarkdown({ value, streaming, ...props }: MarkdownChunkProps & { streaming: boolean }) {
  const displayed = useSmoothStreamingText(value, streaming);
  const blocks = useMemo(() => streaming ? splitMarkdownBlocks(displayed) : [], [displayed, streaming]);

  if (!streaming) return <MemoMarkdownChunk {...props} value={displayed} />;
  return (
    <div className="md-stream-blocks">
      {blocks.map((chunk, i) => i === blocks.length - 1
        ? <StreamingMarkdownChunk key={i} {...props} value={chunk} />
        : <MemoMarkdownChunk key={i} {...props} value={chunk} />)}
    </div>
  );
}

function A2uiLoadingCard() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="my-2 flex items-center gap-2 rounded-xl border px-3.5 py-2.5 text-xs md-stream-fade"
      style={{ borderColor: 'var(--border)', background: 'var(--card)', color: 'var(--muted)' }}
    >
      <Loader2 size={14} className="shrink-0 animate-spin" style={{ color: 'var(--accent-fg)' }} />
      <span>UI 구성 중…</span>
    </div>
  );
}

function stripVisibleCrewTitle(raw: string): string {
  if (!raw.includes('<title>')) return raw;
  const lines = raw.split(/\r?\n/);
  let inFence = false;
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (!inFence) {
      const stripped = line.replace(/^\s*(?:#{1,3}\s+|\*\*|`)?<title>[^<>\r\n]*<\/title>(?:\*\*|`)?\s*$/g, '');
      if (stripped !== line) {
        if (stripped.trim()) out.push(stripped);
        continue;
      }
    }
    out.push(line);
  }
  return out.join('\n').replace(/^\n+/, '');
}

export function AssistantAnswer({ text: rawText, canRenderA2ui, streaming = false, hideSurfaces = false, cwd, remote, browser = false, onClick, onA2uiAction, onPin }: {
  text: string;
  canRenderA2ui: boolean;
  streaming?: boolean;
  hideSurfaces?: boolean;
  cwd?: string;
  remote: boolean;
  browser?: boolean;
  onPin?: () => void;
  onA2uiAction?: (action: A2uiAction) => void;
  onClick: React.MouseEventHandler<HTMLElement>;
}) {
  const text = useMemo(() => stripVisibleCrewTitle(rawText), [rawText]);
  const segments = useMemo(() => /a2ui/i.test(text)
    ? parseA2uiFences(text, { streaming }) : [{ type: 'text' as const, text }], [text, streaming]);
  const orderedSegments = useMemo(() => {
    if (!segments.some((s) => s.type === 'surface' || s.type === 'pending')) return segments;
    const texts: A2uiSegment[] = [];
    const cards: A2uiSegment[] = [];
    for (const seg of segments) {
      if (seg.type === 'text') texts.push(seg);
      else cards.push(seg);
    }
    return [...texts, ...cards];
  }, [segments]);
  const lastTextIndex = useMemo(() => {
    for (let i = orderedSegments.length - 1; i >= 0; i--) {
      if (orderedSegments[i].type === 'text') return i;
    }
    return -1;
  }, [orderedSegments]);
  const markdown = (value: string, isStreamingBlock: boolean) => (
    <StreamingMarkdown value={value} streaming={isStreamingBlock} cwd={cwd} remote={remote} browser={browser} onClick={onClick} />
  );
  const verbatim = (value: string) => <pre data-chat-search-text className="md-prose max-w-full overflow-auto whitespace-pre-wrap break-words"><code
    className="language-a2ui">{value}</code></pre>;
  return <>{orderedSegments.map((segment, index) => {
    if (segment.type === 'text') return <React.Fragment key={index}>{
      'verbatim' in segment && segment.verbatim ? verbatim(segment.text) : markdown(segment.text, streaming && index === lastTextIndex)
    }</React.Fragment>;
    if (segment.type === 'pending') return <A2uiLoadingCard key={'pending:' + index} />;
    if (canRenderA2ui && hideSurfaces) return null;
    const fallback = verbatim(segment.source);
    if (!canRenderA2ui) return streaming ? <A2uiLoadingCard key={segment.surfaceId + ':' + index} /> : <React.Fragment key={index}>{fallback}</React.Fragment>;
    return <SurfaceBoundary key={segment.surfaceId + ':' + index} fallback={fallback}>
      <Suspense fallback={<A2uiLoadingCard />}>
        <InteractiveSurface surface={segment} onAction={onA2uiAction} onPin={onPin} onClick={onClick} />
      </Suspense>
    </SurfaceBoundary>;
  })}</>;
}

type SurfaceSegment = Extract<A2uiSegment, { type: 'surface' }>;

function extractSurfaceTitle(surface: SurfaceSegment): string {
  const resolveText = (node: Extract<A2uiNode, { component: 'Text' }>): string => {
    const raw = isA2uiBinding(node.text) ? resolveA2uiValue(surface.data, node.text.path) : node.text;
    return typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
  };
  let fallback = '';
  const walk = (node: A2uiNode): string | null => {
    if (node.component === 'Text') {
      const txt = resolveText(node);
      if (txt) {
        if (node.variant === 'h1' || node.variant === 'h2' || node.variant === 'h3') return txt;
        if (!fallback) fallback = txt;
      }
      return null;
    }
    if (node.component === 'Card') return walk(node.child);
    if (node.component === 'Row' || node.component === 'Column' || node.component === 'List') {
      for (const child of node.children) {
        const hit = walk(child);
        if (hit) return hit;
      }
      return null;
    }
    if (node.component === 'Tabs') {
      for (const tab of node.tabs) {
        const hit = walk(tab.child);
        if (hit) return hit;
      }
      return null;
    }
    if (node.component === 'Modal') return walk(node.trigger) ?? walk(node.content);
    return null;
  };
  const found = walk(surface.root) || fallback || '고정된 카드';
  return found.split(/\r?\n/)[0].trim();
}

export function PinnedA2uiDock({ surfaces, onAction, onUnpin, groupId }: {
  groupId: string;
  surfaces: SurfaceSegment[];
  onAction?: (action: A2uiAction) => void;
  onUnpin: () => void;
}) {
  const remote = Boolean(getDeskKernelBridge()?.env.workspaceHostId);
  const { handleProseClick, lightbox, closeLightbox } = useProseLinks(remote, groupId);
  const signature = surfaces.map((s) => s.surfaceId + ':' + s.source.length).join('|');
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    setCollapsed(false);
  }, [signature]);

  const primaryTitle = useMemo(
    () => (surfaces.length > 0 ? extractSurfaceTitle(surfaces[0]) : ''),
    [surfaces]
  );

  if (!surfaces.length) return null;
  const handleAction = onAction ? (action: A2uiAction) => {
    onUnpin();
    onAction(action);
  } : undefined;
  return (
    <div
      className="rounded-xl border px-3 py-2 space-y-2"
      style={{
        background: 'var(--card)',
        borderColor: 'color-mix(in srgb, var(--accent) 36%, var(--border))',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <div className="flex items-center justify-between gap-2 text-[11.5px]" style={{ color: 'var(--muted)' }}>
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
          title={collapsed ? '클릭하여 펼치기' : '클릭하여 접기'}
        >
          {collapsed ? (
            <span className="truncate font-semibold text-[12.5px]" style={{ color: 'var(--fg)' }}>
              {primaryTitle}
            </span>
          ) : (
            <span className="font-semibold">고정됨</span>
          )}
        </button>
        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="p-1 rounded hover:bg-[var(--surface)] cursor-pointer opacity-75 hover:opacity-100 transition-opacity"
            style={{ color: 'var(--muted)' }}
            title={collapsed ? '카드 펼치기' : '카드 접기'}
            aria-label={collapsed ? '고정 카드 펼치기' : '고정 카드 접기'}
            aria-expanded={!collapsed}
          >
            {collapsed ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
          <button
            type="button"
            onClick={onUnpin}
            className="p-1 rounded hover:bg-[var(--surface)] cursor-pointer opacity-75 hover:opacity-100 transition-opacity"
            style={{ color: 'var(--muted)' }}
            title="하단 고정 해제 (원래 위치에 표시)"
            aria-label="고정 해제"
          >
            <X size={13} />
          </button>
        </div>
      </div>
      {!collapsed && (
        <div className="max-h-[42vh] overflow-y-auto scroll-thin space-y-2">
          {surfaces.map((segment, index) => (
            <SurfaceBoundary
              key={segment.surfaceId + ':' + index}
              fallback={<pre className="md-prose max-w-full overflow-auto whitespace-pre-wrap break-words"><code className="language-a2ui">{segment.source}</code></pre>}
            >
              <Suspense fallback={<A2uiLoadingCard />}>
                <InteractiveSurface surface={segment} onAction={handleAction} onClick={handleProseClick} />
              </Suspense>
            </SurfaceBoundary>
          ))}
        </div>
      )}
      {lightbox && <InlineImageLightbox {...lightbox} onClose={closeLightbox} />}
    </div>
  );
}
