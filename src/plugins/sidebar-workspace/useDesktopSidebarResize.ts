import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

const key = 'bddevcrew:desktop:sidebar-width';
const min = 200;
const max = 520;
const clamp = (width: number, limit = max) => Math.max(min, Math.min(limit, width));

export function useDesktopSidebarResize() {
  const [width, setWidth] = useState(() => {
    try {
      const stored = localStorage.getItem(key);
      if (stored?.trim() && Number.isFinite(Number(stored))) return clamp(Number(stored));
    } catch { /* Storage may be unavailable. */ }
    return 328;
  });
  const drag = useRef<{ id: number; x: number; start: number; next: number } | null>(null);
  const limit = () => clamp(window.innerWidth - 340);
  const save = (next: number) => {
    try { localStorage.setItem(key, String(next)); } catch { /* Keep the current window's width. */ }
  };
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    current.next = clamp(current.start + event.clientX - current.x, limit());
    setWidth(current.next);
  };
  const finish = (event: PointerEvent<HTMLDivElement>) => {
    const current = drag.current;
    if (!current || current.id !== event.pointerId) return;
    if (event.type === 'pointerup' && (current.x !== event.clientX || current.next !== current.start)) move(event);
    if (current.next !== current.start) save(current.next);
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
  };

  return {
    width,
    handleProps: {
      className: 'bdcrew-sidebar-resize',
      role: 'separator',
      tabIndex: 0,
      'aria-label': '서버 및 프로젝트 사이드바 너비',
      'aria-orientation': 'vertical' as const,
      'aria-controls': 'desktop-sessions-sidebar',
      'aria-valuemin': min,
      'aria-valuemax': max,
      'aria-valuenow': width,
      onPointerDown(event: PointerEvent<HTMLDivElement>) {
        if (event.button !== 0 || drag.current) return;
        const handle = event.currentTarget;
        const sidebar = handle.previousElementSibling as HTMLElement | null;
        if (!sidebar) return;
        const start = sidebar.offsetWidth;
        handle.setPointerCapture(event.pointerId);
        drag.current = { id: event.pointerId, x: event.clientX, start, next: start };
        handle.dataset.dragging = '';
        handle.focus();
        event.preventDefault();
      },
      onPointerMove: move,
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
        if (drag.current) return;
        const sidebar = event.currentTarget.previousElementSibling as HTMLElement | null;
        if (!sidebar) return;
        const start = sidebar.offsetWidth;
        let next: number;
        switch (event.key) {
          case 'ArrowLeft': next = start - 16; break;
          case 'ArrowRight': next = start + 16; break;
          case 'Home': next = min; break;
          case 'End': next = max; break;
          default: return;
        }
        event.preventDefault();
        next = clamp(next, limit());
        setWidth(next);
        save(next);
      },
    },
  };
}
