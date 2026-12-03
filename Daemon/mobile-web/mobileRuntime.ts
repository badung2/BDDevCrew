import { useEffect, useRef } from 'react';

const VIEWPORT_VARS = [
  '--bdcrew-vvh', '--bdcrew-vvw', '--bdcrew-vv-top', '--bdcrew-keyboard-inset', '--bdcrew-vv-left',
] as const;
const SURFACE_ATTRIBUTES = ['data-bdcrew-mobile-tabs', 'data-bdcrew-ios', 'data-bdcrew-keyboard-open'] as const;

let surfaceRefCount = 0;
let surfaceTeardown: (() => void) | null = null;

/** Fit the crew surface to the visual viewport, not the layout viewport. Ref-counted singleton. */
export function installMobileSurfaceRuntime(): () => void {
  if (surfaceRefCount === 0) {
    const root = document.documentElement;
    const visual = window.visualViewport;
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
      || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1);
    const previousVars = VIEWPORT_VARS.map((key) => [root.style.getPropertyValue(key), root.style.getPropertyPriority(key)]);
    const previousAttributes = SURFACE_ATTRIBUTES.map((key) => root.getAttribute(key));
    let frame: number | undefined;
    let active = true;
    const apply = () => {
      frame = undefined;
      if (!active) return;
      const height = visual?.height ?? window.innerHeight;
      const top = visual?.offsetTop ?? 0;
      const loss = window.innerHeight - height;
      // A URL bar or pinch zoom must not be treated as a soft keyboard.
      const keyboard = loss > 120 && Math.abs((visual?.scale ?? 1) - 1) < 0.01;
      const values = [height, visual?.width ?? window.innerWidth, top, keyboard ? Math.max(0, loss - top) : 0, visual?.offsetLeft ?? 0];
      VIEWPORT_VARS.forEach((key, index) => {
        const value = `${Math.round(values[index])}px`;
        if (root.style.getPropertyValue(key) !== value) root.style.setProperty(key, value);
      });
      root.setAttribute('data-bdcrew-mobile-tabs', 'true');
      root.toggleAttribute('data-bdcrew-ios', ios);
      root.toggleAttribute('data-bdcrew-keyboard-open', keyboard);
    };
    const schedule = () => {
      if (active && frame === undefined) frame = window.requestAnimationFrame(apply);
    };
    const windowEvents = ['resize', 'orientationchange', 'pageshow'] as const;
    apply();
    windowEvents.forEach((event) => window.addEventListener(event, schedule));
    visual?.addEventListener('resize', schedule);
    visual?.addEventListener('scroll', schedule);
    surfaceTeardown = () => {
      active = false;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      windowEvents.forEach((event) => window.removeEventListener(event, schedule));
      visual?.removeEventListener('resize', schedule);
      visual?.removeEventListener('scroll', schedule);
      VIEWPORT_VARS.forEach((key, index) => {
        const [value, priority] = previousVars[index];
        if (value) root.style.setProperty(key, value, priority);
        else root.style.removeProperty(key);
      });
      SURFACE_ATTRIBUTES.forEach((key, index) => {
        const value = previousAttributes[index];
        if (value === null) root.removeAttribute(key);
        else root.setAttribute(key, value);
      });
    };
  }
  surfaceRefCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    surfaceRefCount = Math.max(0, surfaceRefCount - 1);
    if (surfaceRefCount === 0 && surfaceTeardown) {
      const fn = surfaceTeardown;
      surfaceTeardown = null;
      fn();
    }
  };
}

export type MobileBackPriority = 'surface' | 'drawer' | 'sheet' | 'modal';

const BACK_RANK: Record<MobileBackPriority, number> = { surface: 0, drawer: 1, sheet: 2, modal: 3 };
type BackEntry = { close: () => void; rank: number };
type CloseWatcherLike = { onclose: (() => void) | null; destroy(): void };
type Sentinel = { owner: string; seq: number; depth: number };

const layers: BackEntry[] = [];
const owner = Math.random().toString(36).slice(2);
let seq = 0;
let watcher: CloseWatcherLike | undefined;
let current: Sentinel | undefined;
let sentinelHref: string | undefined;
let listening = false;

function readSentinel(state: unknown): Sentinel | undefined {
  const sentinel = (state as { bdcrewBack?: Sentinel } | null)?.bdcrewBack;
  return sentinel?.owner === owner ? sentinel : undefined;
}

function pushSentinels() {
  if (!listening) {
    window.addEventListener('popstate', onPopState);
    listening = true;
  }
  current = readSentinel(history.state);
  let depth = current?.depth ?? 0;
  while (depth < layers.length) {
    const sentinel = { owner, seq: ++seq, depth: ++depth };
    history.pushState({ ...history.state, bdcrewBack: sentinel }, '');
    current = sentinel;
    sentinelHref = location.href;
  }
}

function onPopState(event: PopStateEvent) {
  const previous = current;
  current = readSentinel(event.state);
  if (!previous || location.href !== sentinelHref || (current && current.seq >= previous.seq)) return;
  if (layers.length === 0) {
    // Skip spare owned entries after layers were dismissed without Back.
    if (current) history.back();
    return;
  }
  // Lower sentinels were pre-pushed: do not push in a normal popstate.
  const top = layers.pop();
  try {
    top?.close();
  } finally {
    // A history jump can land below more than one sentinel.
    if (layers.length > (current?.depth ?? 0)) pushSentinels();
  }
}

function armBack() {
  if (watcher) return;
  const Watcher = (window as Window & { CloseWatcher?: new () => CloseWatcherLike }).CloseWatcher;
  // Android Chrome routes system Back through CloseWatcher. Other browsers
  // (or a failed constructor) fall back to the owned history stack.
  if (!listening && typeof Watcher === 'function' && /Android/i.test(navigator.userAgent)) {
    try {
      const active = new Watcher();
      watcher = active;
      active.onclose = () => {
        if (watcher !== active) return;
        watcher = undefined;
        try {
          layers.pop()?.close();
        } finally {
          if (layers.length > 0) armBack();
        }
      };
      return;
    } catch {
      watcher = undefined;
    }
  }
  pushSentinels();
}

export function useMobileBack(active: boolean, onBack: () => void, priority?: MobileBackPriority): void {
  const callback = useRef(onBack);
  callback.current = onBack;
  const rank = BACK_RANK[priority ?? 'surface'];
  useEffect(() => {
    if (!active) return;
    const entry = { close: () => callback.current(), rank };
    const insertAt = layers.findIndex((layer) => layer.rank > rank);
    layers.splice(insertAt === -1 ? layers.length : insertAt, 0, entry);
    armBack();
    return () => {
      const index = layers.indexOf(entry);
      if (index !== -1) layers.splice(index, 1);
      if (layers.length === 0 && watcher) {
        watcher.destroy();
        watcher = undefined;
      }
    };
  }, [active, rank]);
}
