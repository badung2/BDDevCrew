import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

type ReadState = { baseline: number; read: Record<string, number> };
const states = new Map<string, ReadState>();
const listeners = new Set<() => void>();

function getState(key: string): ReadState {
  const existing = states.get(key);
  if (existing) return existing;
  let state: ReadState = { baseline: Date.now(), read: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (Number.isFinite(saved?.baseline) && saved.read && typeof saved.read === 'object' && !Array.isArray(saved.read)) {
      state = saved;
    } else {
      localStorage.setItem(key, JSON.stringify(state));
    }
  } catch { /* Keep state in memory. */ }
  states.set(key, state);
  return state;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function sessionHasUnread(responseAt: number | undefined, baseline: number, readAt?: number): boolean {
  return responseAt !== undefined && responseAt > Math.max(baseline, readAt ?? 0);
}

export function useSessionReadState(hostId: string) {
  const key = `bddevcrew:session-read:v1:${hostId}`;
  const state = useSyncExternalStore(subscribe, () => getState(key));
  const markRead = useCallback((sessionKey: string, responseAt: number | undefined) => {
    if (!responseAt || !Number.isFinite(responseAt)) return;
    const current = getState(key);
    if (!sessionHasUnread(responseAt, current.baseline, current.read[sessionKey])) return;
    const next = { ...current, read: { ...current.read, [sessionKey]: responseAt } };
    states.set(key, next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep state in memory. */ }
    for (const listener of listeners) listener();
  }, [key]);
  return { state, markRead };
}

export function useWindowForeground(): boolean {
  const [foreground, setForeground] = useState(() => !document.hidden && document.hasFocus());
  useEffect(() => {
    const update = () => setForeground(!document.hidden && document.hasFocus());
    window.addEventListener('focus', update);
    window.addEventListener('blur', update);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      window.removeEventListener('focus', update);
      window.removeEventListener('blur', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return foreground;
}
