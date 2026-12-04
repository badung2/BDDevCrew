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

  useLayoutEffect(() => {
    const rail = railRef.current;
    const tick = rail?.querySelector('[aria-current="location"]');
    if (!rail || !tick) return;
    const viewport = rail.getBoundingClientRect();
    const rect = tick.getBoundingClientRect();
    if (rect.top < viewport.top) rail.scrollTop += rect.top - viewport.top - 8;
    else if (rect.bottom > viewport.bottom) rail.scrollTop += rect.bottom - viewport.bottom + 8;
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
    <nav ref={railRef} className="chat-turn-rail" aria-label="사용자 턴 탐색">
      <div className="chat-turn-rail-track">
        {turns.map(({ id, text }, index) => {
          const question = text?.replace(/\s+/g, ' ').trim() || '텍스트 없는 메시지';
          const label = `${index + 1}번째 턴 · ${question.length > 72 ? question.slice(0, 72) + '…' : question}`;
          return (
            <button key={id} type="button" className="chat-turn-rail-tick"
              aria-current={id === activeId ? 'location' : undefined}
              title={label} aria-label={label} onClick={() => onJump(id)} />
          );
        })}
      </div>
    </nav>
  );
}
