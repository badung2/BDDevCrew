import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

type ReadState = { baseline: number; read: Record<string, number>; projectReadAllAt: Record<string, number> };
const states = new Map<string, ReadState>();
const listeners = new Set<() => void>();

function getState(key: string): ReadState {
  const existing = states.get(key);
  if (existing) return existing;
  let state: ReadState = { baseline: Date.now(), read: {}, projectReadAllAt: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (Number.isFinite(saved?.baseline) && saved.read && typeof saved.read === 'object' && !Array.isArray(saved.read)) {
      const projectReadAllAt = saved.projectReadAllAt;
      state = {
        ...saved,
        projectReadAllAt: projectReadAllAt && typeof projectReadAllAt === 'object' && !Array.isArray(projectReadAllAt)
          ? Object.fromEntries(Object.entries(projectReadAllAt).filter(([, at]) => Number.isFinite(at))) : {},
      };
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

export function sessionHasUnread(responseAt: number | undefined, baseline: number, readAt?: number, projectReadAllAt?: number): boolean {
  return responseAt !== undefined && responseAt > Math.max(baseline, readAt ?? 0, projectReadAllAt ?? 0);
}

export function useSessionReadState(hostId: string) {
  const key = `bddevcrew:session-read:v1:${hostId}`;
  const state = useSyncExternalStore(subscribe, () => getState(key));
  const markManyRead = useCallback((entries: Iterable<readonly [string, number | undefined]>, project?: { id: string; at: number }) => {
    const current = getState(key);
    let read: ReadState['read'] | undefined;
    for (const [sessionKey, responseAt] of entries) {
      if (!responseAt || !Number.isFinite(responseAt) ||
          !sessionHasUnread(responseAt, current.baseline, (read ?? current.read)[sessionKey])) continue;
      read ??= { ...current.read };
      read[sessionKey] = responseAt;
    }
    const projectReadAllAt = project && Number.isFinite(project.at) && project.at > (current.projectReadAllAt[project.id] ?? 0)
      ? { ...current.projectReadAllAt, [project.id]: project.at } : current.projectReadAllAt;
    if (!read && projectReadAllAt === current.projectReadAllAt) return;
    const next = { ...current, read: read ?? current.read, projectReadAllAt };
    states.set(key, next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep state in memory. */ }
    for (const listener of listeners) listener();
  }, [key]);
  const markRead = useCallback((sessionKey: string, responseAt: number | undefined) => {
    markManyRead([[sessionKey, responseAt]]);
  }, [markManyRead]);
  return { state, markRead, markManyRead };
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
