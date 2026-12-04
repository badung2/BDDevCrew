import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

type Turn = { id: string; text?: string };

type Props = {
  turns: Turn[];
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  visibleStart: number;
  onJump: (id: string) => void;
};

export function TurnScrollRail({ turns, scrollRef, contentRef, visibleStart, onJump }: Props) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeRef = useRef<string | null>(null);
  const railRef = useRef<HTMLElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<{ index: number; id: string; question: string; y: number } | null>(null);

  useLayoutEffect(() => {
    const rail = trackRef.current;
    const tick = rail?.querySelector('[aria-current="location"]');
    if (!rail || !tick) return;
    const viewport = rail.getBoundingClientRect();
    const rect = tick.getBoundingClientRect();
    if (rect.top < viewport.top) rail.scrollTop += rect.top - viewport.top;
    else if (rect.bottom > viewport.bottom) rail.scrollTop += rect.bottom - viewport.bottom;
  }, [activeId]);

  useLayoutEffect(() => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    const anchors = Array.from(content.querySelectorAll<HTMLElement>('[data-chat-user-turn]'));
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      if (!viewport.clientHeight) return;
      const top = viewport.getBoundingClientRect().top;
      const bottom = top + viewport.clientHeight;
      // Find the first question still on screen; in a long answer, use its preceding question.
      let lo = 0;
      let hi = anchors.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (anchors[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
        else hi = mid;
      }
      const candidate = anchors[lo];
      const current = candidate && candidate.getBoundingClientRect().top < bottom ? candidate : anchors[lo - 1];
      const id = current?.dataset.msgAnchorId ?? null;
      if (id !== activeRef.current) {
        activeRef.current = id;
        setActiveId(id);
      }
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(measure);
    };
    measure();
    viewport.addEventListener('scroll', schedule, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    observer?.observe(viewport);
    observer?.observe(content);
    return () => {
      viewport.removeEventListener('scroll', schedule);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [scrollRef, contentRef, turns, visibleStart]);

  return (
    <nav ref={railRef} aria-label="사용자 턴 탐색"
      className="group/rail absolute left-1 top-1/2 z-10 max-h-[60%] w-7 -translate-y-1/2"
      style={{ height: turns.length * 14 }}>
      <div ref={trackRef} onScroll={() => setPreview(null)}
        className="flex h-full flex-col overflow-y-auto overscroll-contain [scrollbar-width:none]">
        {turns.map(({ id, text }, index) => {
          const question = text?.replace(/\s+/g, ' ').trim() || '텍스트 없는 메시지';
          const active = id === activeId;
          const showPreview = (button: HTMLButtonElement) => {
            const rail = railRef.current?.getBoundingClientRect();
            if (!rail) return;
            const tick = button.getBoundingClientRect();
            setPreview({ id, index, question, y: tick.top + tick.height / 2 - rail.top });
          };
          const hidePreview = () => setPreview((current) => current?.id === id ? null : current);
          return (
            <button key={id} type="button" aria-current={active ? 'location' : undefined}
              aria-label={`${index + 1}번째 턴 · ${question}`} onClick={() => onJump(id)}
              onPointerEnter={(event) => { if (event.pointerType !== 'touch') showPreview(event.currentTarget); }}
              onPointerLeave={hidePreview}
              onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) showPreview(event.currentTarget); }}
              onBlur={hidePreview}
              className="group/tick flex min-h-2 flex-1 cursor-pointer items-center justify-center rounded-sm focus-visible:outline focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-[var(--accent)]">
              <span aria-hidden="true" className={`rounded-full transition-all duration-150 motion-reduce:transition-none group-hover/tick:w-5 group-focus-visible/tick:w-5 ${active
                ? 'h-[2.5px] w-4 bg-[var(--accent)]'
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
