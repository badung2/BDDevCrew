import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

type Turn = { id: string; text?: string };

type Props = {
  turns: Turn[];
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  spacerRef: RefObject<HTMLDivElement | null>;
  visibleStart: number;
  selectedId: string | null;
  onClearSelection: () => void;
  onJump: (id: string) => void;
};

export function TurnScrollRail({ turns, scrollRef, contentRef, spacerRef, visibleStart, selectedId, onClearSelection, onJump }: Props) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeRef = useRef<string | null>(null);
  const railRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<{ index: number; id: string; question: string; y: number } | null>(null);
  const currentActiveId = selectedId ?? activeId;

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    const anchors = Array.from(content.querySelectorAll<HTMLElement>('[data-chat-user-turn]'));
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      if (!viewport.clientHeight) return;
      let id: string | null;
      if (viewport.scrollHeight - (spacerRef.current?.offsetHeight ?? 0) - viewport.scrollTop - viewport.clientHeight <= 24) {
        id = turns[turns.length - 1]?.id ?? null;
      } else {
        const readingLine = viewport.getBoundingClientRect().top + viewport.clientHeight / 3;
        let lo = 0;
        let hi = anchors.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (anchors[mid].getBoundingClientRect().top <= readingLine) lo = mid + 1;
          else hi = mid;
        }
        id = anchors[Math.max(0, lo - 1)]?.dataset.msgAnchorId ?? null;
      }
      if (id !== activeRef.current) {
        activeRef.current = id;
        setActiveId(id);
      }
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(measure);
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY && !event.ctrlKey) onClearSelection();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, select, [contenteditable]')) return;
      if (event.key === ' ' && target instanceof Element && target.closest('button, a, [role="button"]')) return;
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) onClearSelection();
    };
    const onPointerDown = (event: PointerEvent) => {
      // A press in the native scrollbar gutter can start a thumb drag or page scroll.
      if (event.button === 0 && event.target === viewport &&
          event.clientX >= viewport.getBoundingClientRect().left + viewport.clientWidth) onClearSelection();
    };
    measure();
    viewport.addEventListener('wheel', onWheel, { passive: true });
    viewport.addEventListener('touchmove', onClearSelection, { passive: true });
    viewport.addEventListener('keydown', onKeyDown);
    viewport.addEventListener('pointerdown', onPointerDown);
    viewport.addEventListener('scroll', schedule, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(viewport);
    observer?.observe(content);
    return () => {
      viewport.removeEventListener('scroll', schedule);
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('touchmove', onClearSelection);
      viewport.removeEventListener('keydown', onKeyDown);
      viewport.removeEventListener('pointerdown', onPointerDown);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollRef, contentRef, spacerRef, turns, visibleStart, onClearSelection]);

  const targetId = currentActiveId ?? turns[turns.length - 1]?.id;
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (!targetId) return;
    const keepTickVisible = () => {
      const tick = list.querySelector<HTMLElement>(`[data-turn-tick-id="${CSS.escape(targetId)}"]`);
      if (!tick) return;
      const top = tick.offsetTop;
      const bottom = top + tick.offsetHeight;
      if (top < list.scrollTop) {
        list.scrollTop = Math.max(0, top - 8);
      } else if (bottom > list.scrollTop + list.clientHeight) {
        list.scrollTop = Math.max(0, bottom - list.clientHeight + 8);
      }
    };
    keepTickVisible();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(keepTickVisible);
    observer?.observe(list);
    return () => observer?.disconnect();
  }, [targetId, turns]);

  return (
    <nav ref={railRef} aria-label="사용자 턴 탐색"
      className="group/rail absolute left-1 top-1/2 z-10 -translate-y-1/2 max-h-[calc(100%-2rem)] w-7"
      style={{ height: turns.length * 14 }}>
      <div ref={listRef} onScroll={() => setPreview(null)}
        className="relative flex h-full flex-col overflow-y-auto overscroll-contain [overflow-anchor:none] [scrollbar-width:none]">
        {turns.map(({ id, text }, index) => {
          const question = text?.replace(/\s+/g, ' ').trim() || '텍스트 없는 메시지';
          const active = id === currentActiveId;
          const showPreview = (button: HTMLButtonElement) => {
            const rail = railRef.current?.getBoundingClientRect();
            if (!rail) return;
            const tick = button.getBoundingClientRect();
            const rawY = tick.top + tick.height / 2 - rail.top;
            const y = rail.height > 28 ? Math.max(14, Math.min(rail.height - 14, rawY)) : rawY;
            setPreview({ id, index, question, y });
          };
          const hidePreview = () => setPreview((current) => current?.id === id ? null : current);
          return (
            <button key={id} data-turn-tick-id={id} type="button" aria-current={active ? 'location' : undefined}
              aria-label={`${index + 1}번째 턴 · ${question}`} onClick={() => onJump(id)}
              onPointerEnter={(event) => { if (event.pointerType !== 'touch') showPreview(event.currentTarget); }}
              onPointerLeave={hidePreview}
              onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) showPreview(event.currentTarget); }}
              onBlur={hidePreview}
              className="group/tick flex h-[14px] shrink-0 cursor-pointer items-center justify-center rounded-sm focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--accent-fg)]">
              <span aria-hidden="true" className={`rounded-full transition-all duration-150 motion-reduce:transition-none group-hover/tick:w-5 group-focus-visible/tick:w-5 ${active
                ? 'h-[2.5px] w-4 bg-[var(--accent-fg)]'
                : 'h-[2px] w-2.5 bg-[var(--muted)] opacity-60 group-hover/rail:opacity-80 group-hover/tick:opacity-100 group-focus-visible/tick:opacity-100'}`} />
            </button>
          );
        })}
      </div>
      {preview && turns[preview.index]?.id === preview.id && (
        <div aria-hidden="true" style={{ top: preview.y }}
          className="pointer-events-none absolute left-full ml-1 flex w-max max-w-[min(16rem,calc(100cqw-2.75rem))] -translate-y-1/2 items-center gap-2 rounded-lg bg-[var(--card)] px-2 py-1.5 text-xs text-[var(--fg)] shadow-md">
          <span className="shrink-0 rounded bg-[var(--surface)] px-1.5 py-0.5 text-[var(--fg-soft)] tabular-nums">
            #{preview.index + 1}
          </span>
          <span className="truncate">{preview.question}</span>
        </div>
      )}
    </nav>
  );
}
