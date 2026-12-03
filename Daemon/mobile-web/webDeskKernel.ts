import {
  BUILTIN_PLUGIN_IDS,
  type BuiltinPluginPackage,
  type DeskKernelBridge,
  type EventEnvelope,
  type IntrospectionCommand,
  type IntrospectionDelta,
  type KernelIntrospectionSnapshot,
  type KernelPluginLifecycleEvent,
  type PluginBootstrapBundle,
  type PluginBootstrapItem,
  type PluginNodeSnapshot,
  type SlotKind,
  type SlotOccupancyEntry,
  type SlotSurface,
} from '../../src/kernel/shared/types';

export const MOBILE_HOST_ID = 'mobile-remote';
const CONFIG_STORAGE_KEY = 'bddevcrew:mobile:configs:v1';
const WORKSPACE_STORAGE_KEY = 'bddevcrew:mobile:workspace:v1';
const AGENT_IDS = new Set<string>([
  BUILTIN_PLUGIN_IDS.AGENT_AGY,
  BUILTIN_PLUGIN_IDS.AGENT_CLAUDE,
  BUILTIN_PLUGIN_IDS.AGENT_CODEX,
]);
const NOTIFY_METHODS = new Set(['pane-terminal:write', 'pane-terminal:resize']);

export type MobileConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'unauthorized' | 'offline';

export interface MobileConnectionSnapshot {
  state: MobileConnectionState;
  error: string | null;
  serverVersion: string;
  updateStatus: string;
}

type DaemonFrame = {
  id?: string;
  event?: string;
  payload?: unknown;
  ready?: boolean;
  reset?: boolean;
  seq?: number;
  value?: unknown;
  error?: string;
  private?: boolean;
  daemonId?: string;
};

type AgentStateEntry = { enabled: boolean; config: Record<string, unknown> };

function randomUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function matchesTopicPattern(pattern: string, topic: string): boolean {
  if (pattern === '*' || pattern === topic) return true;
  if (pattern.endsWith('*')) return topic.startsWith(pattern.slice(0, -1));
  return false;
}

const ORCA_MOBILE_DEFAULTS: Record<string, Record<string, unknown>> = {
  [BUILTIN_PLUGIN_IDS.THEME_APPEARANCE]: {
    theme: 'dark',
    contrast: 'default',
    fontFamily: 'System UI',
    fontSizePx: 14,
    darkBg: '#161616',
    darkFg: '#FAFAFA',
    darkAccent: '#3276F2',
    lightBg: '#FFFFFF',
    lightFg: '#0A0A0A',
    lightAccent: '#225BE3',
  },
  [BUILTIN_PLUGIN_IDS.PANE_CHAT]: {
    sendKey: 'enter',
    pendingMessageMode: 'queue',
    warnOnCacheReset: true,
    a2uiEnabled: true,
    translateThinking: false,
  },
};

function loadStoredConfigs(): Record<string, Record<string, unknown>> {
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveStoredConfigs(configs: Record<string, Record<string, unknown>>): void {
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(configs));
  } catch {
    // ignore storage quota errors
  }
}

function buildDefaultsFromSchema(pkg: BuiltinPluginPackage): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const field of pkg.manifest.configSchema ?? []) {
    result[field.key] = field.defaultValue;
  }
  return { ...result, ...(ORCA_MOBILE_DEFAULTS[pkg.manifest.id] ?? {}) };
}

export interface MobileBridgeHandle {
  bridge: DeskKernelBridge;
  getConnection: () => MobileConnectionSnapshot;
  subscribeConnection: (fn: (snap: MobileConnectionSnapshot) => void) => () => void;
  reconnectNow: () => void;
  close: () => void;
}

export async function createWebDeskKernelBridge(options: {
  builtins: readonly BuiltinPluginPackage[];
  wsPath: string;
  serverVersion?: string;
  updateStatus?: string;
  onUnauthorized?: () => void;
}): Promise<MobileBridgeHandle> {
  const { builtins, wsPath, onUnauthorized } = options;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${location.host}${wsPath}`;

  let socket: WebSocket | null = null;
  let socketEvents: AbortController | undefined;
  const lifetime = new AbortController();
  let ready = false;
  let closed = false;
  let disconnected = false;
  let cursor = 0;
  let daemonId: string | undefined;
  let reconnectTimer: number | undefined;
  let reconnectDelay = 1200;
  let eventCounter = 0;
  const startedAt = Date.now();
  let introspectionSeq = 0;
  const clientId = randomUuid();

  let connectionSnap: MobileConnectionSnapshot = {
    state: 'connecting',
    error: null,
    serverVersion: options.serverVersion || '0.1.0',
    updateStatus: options.updateStatus || 'unknown',
  };
  const connectionListeners = new Set<(snap: MobileConnectionSnapshot) => void>();
  const setConnection = (patch: Partial<MobileConnectionSnapshot>) => {
    connectionSnap = { ...connectionSnap, ...patch };
    for (const fn of connectionListeners) {
      try { fn(connectionSnap); } catch {}
    }
  };

  const busSubscribers = new Set<{ pattern: string; handler: (env: EventEnvelope) => void }>();
  const lifecycleListeners = new Set<(ev: KernelPluginLifecycleEvent) => void>();
  const introListeners = new Set<(delta: IntrospectionDelta) => void>();

  const pending = new Map<
    string,
    {
      frame: { id: string; method: string; payload?: unknown };
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: number;
    }
  >();

  const storedConfigs = loadStoredConfigs();
  let agentState: Record<string, AgentStateEntry> = {};
  const enabledPlugins = new Map<string, boolean>();
  for (const pkg of builtins) {
    enabledPlugins.set(pkg.manifest.id, pkg.manifest.defaultEnabled !== false);
  }

  const envObj = {
    platform: 'win32',
    homeDir: '/',
    workspaceHostId: MOBILE_HOST_ID,
    workspaceDaemonOwned: false,
    showHostSettings: false,
    appVersion: options.serverVersion || '0.1.0',
    kernelApiVersion: '1.0.0',
    safeMode: false,
  };

  function emitBus(topic: string, payload: unknown, source = 'daemon') {
    const env: EventEnvelope = {
      id: `mob-ev-${++eventCounter}`,
      topic,
      source,
      timestamp: Date.now(),
      payload,
    };
    for (const sub of busSubscribers) {
      if (matchesTopicPattern(sub.pattern, topic)) {
        try { sub.handler(env); } catch {}
      }
    }
  }

  function emitLifecycle(ev: KernelPluginLifecycleEvent) {
    for (const fn of lifecycleListeners) {
      try { fn(ev); } catch {}
    }
  }

  function getEffectiveConfig(pluginId: string): Record<string, unknown> {
    const pkg = builtins.find((p) => p.manifest.id === pluginId);
    const defaults = pkg ? buildDefaultsFromSchema(pkg) : {};
    if (AGENT_IDS.has(pluginId)) {
      return { ...defaults, ...(agentState[pluginId]?.config ?? {}) };
    }
    return { ...defaults, ...(storedConfigs[pluginId] ?? {}) };
  }

  function buildBootstrapItem(pkg: BuiltinPluginPackage): PluginBootstrapItem {
    const id = pkg.manifest.id;
    const enabled = AGENT_IDS.has(id)
      ? agentState[id]?.enabled ?? pkg.manifest.defaultEnabled !== false
      : enabledPlugins.get(id) ?? true;
    return {
      id,
      manifest: pkg.manifest,
      origin: 'builtin',
      sourcePath: null,
      enabled,
      lifecycleState: enabled ? 'active' : 'disabled',
      revHash: 'mobile',
      clientModuleUrl: null,
      config: getEffectiveConfig(id),
      lastError: null,
    };
  }

  function sendFrame(frame: { id: string; method: string; payload?: unknown }) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame));
    }
  }

  function invokeDaemon<TRes = unknown>(method: string, payload?: unknown, timeout = 30_000): Promise<TRes> {
    return new Promise<TRes>((resolve, reject) => {
      if (closed) {
        reject(new Error('연결이 닫혔어.'));
        return;
      }
      if (!ready && NOTIFY_METHODS.has(method)) {
        reject(new Error('데몬이 연결된 뒤 다시 입력해 주세요.'));
        return;
      }
      if (pending.size >= 128) {
        reject(new Error('요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.'));
        return;
      }
      const id = randomUuid();
      const frame = { id, method, payload };
      const timer = window.setTimeout(() => {
        pending.delete(id);
        reject(new Error(`데몬 응답 시간 초과: ${method}`));
      }, timeout);
      pending.set(id, {
        frame,
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      if (ready) sendFrame(frame);
    });
  }

  let agentSyncChain = Promise.resolve();
  function syncAgentState() {
    const task = agentSyncChain
      .catch(() => {})
      .then(async () => {
        if (closed) return;
        const fresh = (await invokeDaemon<Record<string, AgentStateEntry>>('daemon:agent-state', undefined, 8000)) || {};
        const prev = agentState;
        agentState = fresh;
        for (const [id, entry] of Object.entries(fresh)) {
          if (!AGENT_IDS.has(id) || typeof entry?.enabled !== 'boolean') continue;
          const oldEntry = prev[id];
          const pkg = builtins.find((p) => p.manifest.id === id);
          if (!pkg) continue;
          if (!oldEntry || oldEntry.enabled !== entry.enabled) {
            if (entry.enabled) {
              emitLifecycle({ type: 'plugin-activated', plugin: buildBootstrapItem(pkg) });
            } else {
              emitLifecycle({ type: 'plugin-deactivated', pluginId: id, reason: 'disabled' });
            }
          } else if (JSON.stringify(oldEntry.config) !== JSON.stringify(entry.config)) {
            emitLifecycle({ type: 'plugin-config-changed', pluginId: id, config: getEffectiveConfig(id) });
          }
        }
      });
    agentSyncChain = task;
    return task;
  }

  let initialReadyResolve: (() => void) | null = null;
  let initialReadyReject: ((err: Error) => void) | null = null;
  const initialReady = new Promise<void>((resolve, reject) => {
    initialReadyResolve = resolve;
    initialReadyReject = reject;
  });

  function receiveFrame(frame: DaemonFrame) {
    if (frame.reset) {
      cursor = frame.seq || 0;
      if (disconnected) {
        emitBus('daemon:replay-gap', {}, 'daemon');
        void syncAgentState().catch(() => {});
      }
    }
    if (frame.event) {
      if (!frame.private) {
        if (typeof frame.seq !== 'number' || frame.seq <= cursor) return;
        cursor = frame.seq;
      }
      if (frame.event === 'agent:state.changed') {
        void syncAgentState().catch(() => {});
      }
      if (/^(agent:|agent-|terminal:|daemon:(?:replay-gap|reconnected)$|daemon-projects:|pane-artifact:|workflow:|subagent:|bot:|workspace:remote-changed$)/.test(frame.event)) {
        emitBus(frame.event, frame.payload, 'daemon');
      }
      return;
    }
    if (frame.ready) {
      cursor = Math.max(cursor, frame.seq || 0);
      ready = true;
      reconnectDelay = 1200;
      const wasDisconnected = disconnected;
      const restarted = Boolean(daemonId && frame.daemonId && daemonId !== frame.daemonId);
      daemonId = frame.daemonId;
      disconnected = false;
      setConnection({ state: 'connected', error: null });
      if (restarted) {
        for (const p of pending.values()) {
          window.clearTimeout(p.timer);
          p.reject(new Error('서버가 재시작돼 진행 중인 요청을 다시 보내지 않았어.'));
        }
        pending.clear();
      } else {
        for (const p of pending.values()) sendFrame(p.frame);
      }
      if (wasDisconnected) {
        emitBus('daemon:reconnected', { restarted }, 'daemon');
      }
      if (initialReadyResolve) {
        const res = initialReadyResolve;
        initialReadyResolve = null;
        initialReadyReject = null;
        res();
      }
      return;
    }
    if (!frame.id) return;
    const p = pending.get(frame.id);
    if (!p) return;
    window.clearTimeout(p.timer);
    pending.delete(frame.id);
    if (frame.error) p.reject(new Error(frame.error));
    else p.resolve(frame.value);
  }

  async function checkStillPaired(): Promise<boolean> {
    try {
      const res = await fetch('/mobile/api/status', { credentials: 'same-origin', cache: 'no-store', signal: lifetime.signal });
      if (!res.ok) return false;
      const data = await res.json();
      return Boolean(data?.paired);
    } catch {
      return true; // Network offline — do not kick user to pairing screen
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer !== undefined) return;
    const delay = reconnectDelay;
    reconnectDelay = Math.min(5000, Math.round(reconnectDelay * 1.4));
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  }

  function connect() {
    if (closed) return;
    if (reconnectTimer !== undefined) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    setConnection({ state: disconnected ? 'reconnecting' : 'connecting', error: null });
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      setConnection({ state: 'offline', error: (err as Error).message });
      scheduleReconnect();
      return;
    }
    socketEvents?.abort();
    socketEvents = new AbortController();
    const { signal } = socketEvents;
    socket = ws;

    ws.addEventListener('open', () => {
      if (socket !== ws) return;
      ws.send(JSON.stringify({ since: cursor, clientId, daemonId }));
    }, { signal });

    ws.addEventListener('message', (event) => {
      if (socket !== ws) return;
      try {
        const data = typeof event.data === 'string' ? event.data : '';
        if (data) receiveFrame(JSON.parse(data) as DaemonFrame);
      } catch {
        // ignore malformed frame
      }
    }, { signal });

    ws.addEventListener('close', (ev) => {
      if (socket !== ws) return;
      socketEvents?.abort();
      const wasReady = ready;
      ready = false;
      for (const [id, p] of pending) {
        if (!NOTIFY_METHODS.has(p.frame.method)) continue;
        window.clearTimeout(p.timer);
        pending.delete(id);
        p.reject(new Error('데몬 연결이 끊겨 터미널 입력을 다시 보내지 않았어.'));
      }
      disconnected = true;
      emitBus('daemon:disconnected', {}, 'daemon');

      if (closed) return;
      if (ev.code === 4001) {
        setConnection({ state: 'unauthorized', error: '세션이 만료되었습니다. 다시 페어링해 주세요.' });
        onUnauthorized?.();
        if (initialReadyReject) {
          const rej = initialReadyReject;
          initialReadyResolve = null;
          initialReadyReject = null;
          rej(new Error('세션이 만료되었습니다.'));
        }
        return;
      }

      if (!wasReady) {
        void checkStillPaired().then((paired) => {
          if (closed || socket !== ws) return;
          if (!paired) {
            setConnection({ state: 'unauthorized', error: '페어링 인증이 필요해.' });
            onUnauthorized?.();
            if (initialReadyReject) {
              const rej = initialReadyReject;
              initialReadyResolve = null;
              initialReadyReject = null;
              rej(new Error('페어링 인증이 필요해.'));
            }
          } else {
            setConnection({ state: navigator.onLine ? 'reconnecting' : 'offline', error: '데몬에 다시 연결하는 중…' });
            scheduleReconnect();
          }
        });
      } else {
        setConnection({ state: navigator.onLine ? 'reconnecting' : 'offline', error: '연결이 끊겨 다시 연결 중…' });
        scheduleReconnect();
      }
    }, { signal });
  }

  const onVisibility = () => {
    if (!document.hidden && !ready && !closed) {
      reconnectDelay = 1200;
      connect();
    }
  };
  const onOnline = () => {
    if (!ready && !closed) {
      reconnectDelay = 1200;
      connect();
    }
  };
  const onOffline = () => {
    if (!ready && !closed) {
      setConnection({ state: 'offline', error: '오프라인 상태야.' });
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);

  function close() {
    if (closed) return;
    closed = true;
    initialReadyResolve = null;
    initialReadyReject = null;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
    if (reconnectTimer !== undefined) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
    lifetime.abort();
    socketEvents?.abort();
    const ws = socket;
    socket = null;
    try { ws?.close(); } catch {}
    for (const p of pending.values()) {
      window.clearTimeout(p.timer);
      p.reject(new Error('연결을 닫았어.'));
    }
    pending.clear();
  }

  try {
    let handshakeTimer: number | undefined;
    try {
      connect();
      await Promise.race([
        initialReady,
        new Promise<never>((_, reject) => {
          handshakeTimer = window.setTimeout(() => reject(new Error('데몬 WebSocket 연결 시간 초과')), 12_000);
        }),
      ]);
    } finally {
      window.clearTimeout(handshakeTimer);
    }

    const status = await invokeDaemon<{
      pid: number;
      protocol: number;
      platform?: string;
      home?: string;
      management?: boolean;
    }>('daemon:status', undefined, 8000);
    if (status.platform) envObj.platform = status.platform;
    if (status.home) envObj.homeDir = status.home;
    agentState = (await invokeDaemon<Record<string, AgentStateEntry>>('daemon:agent-state', undefined, 8000)) || {};
  } catch (error) {
    close();
    throw error;
  }

  // Local mobile workspace store (never overwrites PC desktop split layout)
  let localWorkspaceRevision = 1;
  const readLocalWorkspace = () => {
    try {
      const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.schemaVersion === 4 ? parsed : null;
    } catch {
      return null;
    }
  };
  const writeLocalWorkspace = (workspace: unknown) => {
    try {
      if (workspace && typeof workspace === 'object' && (workspace as { schemaVersion?: number }).schemaVersion === 4) {
        localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(workspace));
      }
    } catch {
      // ignore
    }
  };

  async function handleRpc<TRes = unknown>(method: string, payload?: unknown): Promise<TRes> {
    if (method === 'kernel:client:report-status') {
      return undefined as TRes;
    }

    if (method === 'kernel:config:update') {
      const { pluginId, patch } = (payload ?? {}) as { pluginId: string; patch: Record<string, unknown> };
      if (AGENT_IDS.has(pluginId)) {
        const updated = await invokeDaemon<Record<string, unknown>>('daemon:agent-settings.update', { pluginId, patch });
        await syncAgentState();
        return getEffectiveConfig(pluginId) as TRes;
      }
      const next = { ...getEffectiveConfig(pluginId), ...(patch ?? {}) };
      storedConfigs[pluginId] = next;
      saveStoredConfigs(storedConfigs);
      emitLifecycle({ type: 'plugin-config-changed', pluginId, config: next });
      return next as TRes;
    }

    if (method === 'kernel:workspace:load') {
      return readLocalWorkspace() as TRes;
    }
    if (method === 'kernel:workspace:save') {
      writeLocalWorkspace(payload);
      return undefined as TRes;
    }

    // Keep mobile's single-pane workspace isolated from desktop's split-pane layout
    if (method === 'daemon:workspace.get') {
      return { revision: String(localWorkspaceRevision), workspace: readLocalWorkspace() } as TRes;
    }
    if (method === 'daemon:workspace.put') {
      const { workspace } = (payload ?? {}) as { workspace?: unknown };
      if (workspace) writeLocalWorkspace(workspace);
      localWorkspaceRevision += 1;
      return { accepted: true, revision: String(localWorkspaceRevision), workspace: readLocalWorkspace() } as TRes;
    }

    if (method === 'kernel:shell:open-external') {
      const { url } = (payload ?? {}) as { url?: string };
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return true as TRes;
      }
      return false as TRes;
    }
    if (method === 'kernel:shell:open-path' || method === 'kernel:shell:show-in-finder') {
      return false as TRes;
    }
    if (method === 'kernel:dialog:pick-dir') {
      return null as TRes;
    }

    if (method === 'daemon-connection:get') {
      return {
        activeId: MOBILE_HOST_ID,
        shared: false,
        error: connectionSnap.error,
        servers: [{ id: MOBILE_HOST_ID, name: location.host, url: wsUrl }],
      } as TRes;
    }
    if (method === 'daemon-connection:set') {
      const input = (payload ?? {}) as { action?: string };
      if (input.action === 'select') {
        reconnectDelay = 1200;
        if (socket) {
          try { socket.close(); } catch {}
        }
        connect();
      }
      return handleRpc('daemon-connection:get');
    }

    if (method === 'daemon-management:get') {
      const data = await invokeDaemon('daemon:management.get', undefined);
      return { supported: true, data } as TRes;
    }
    if (method === 'daemon-management:agy-plugin-set') {
      const { assetId, enabled } = (payload ?? {}) as { assetId?: string; enabled?: boolean };
      const data = await invokeDaemon('daemon:management.agy-plugin-set', { assetId, enabled });
      return { supported: true, data } as TRes;
    }

    if (method === 'daemon:agent-accounts.select') {
      await invokeDaemon('daemon:agent-accounts.select', payload);
      await syncAgentState();
      return undefined as TRes;
    }

    return invokeDaemon<TRes>(method, payload);
  }

  function buildIntrospectionSnapshot(): KernelIntrospectionSnapshot {
    const plugins: PluginNodeSnapshot[] = builtins.map((pkg) => {
      const item = buildBootstrapItem(pkg);
      return {
        id: item.id,
        manifest: item.manifest,
        origin: 'builtin',
        sourcePath: null,
        lifecycleState: item.lifecycleState,
        impactClass: item.manifest.impactClass ?? 'instant',
        enabledInConfig: item.enabled,
        locked: false,
        hostActive: item.enabled,
        clientActive: item.enabled,
        revHash: item.revHash,
        watchActive: false,
        hasLastGoodVersion: false,
        activeOpenTabsCount: 0,
        hiddenPreservedTabsCount: 0,
        requires: [...(item.manifest.requires ?? [])],
        optionalRequires: [...(item.manifest.optionalRequires ?? [])],
        provides: [...(item.manifest.provides ?? [])],
        dependents: [],
        occupiedSlots: [],
        currentConfig: item.config,
        disposableCount: { host: 0, client: 0 },
        health: { activationMs: 1, lastReloadMs: null, errorCount: 0, lastError: null, recentErrors: [] },
      };
    });
    const slot = (slotId: SlotKind, surface: SlotSurface): SlotOccupancyEntry => ({
      slotId, label: slotId, surface, cardinality: 'multi', mounts: [],
    });
    const slots = {
      'titlebar.actions': slot('titlebar.actions', 'titlebar'),
      'sidebar.section': slot('sidebar.section', 'sidebar'),
      'pane.type': slot('pane.type', 'pane-body'),
      'pane.header.action': slot('pane.header.action', 'pane-tabbar'),
      'pane.widget': slot('pane.widget', 'chat'),
      'context-menu.item': slot('context-menu.item', 'overlay'),
      'settings.section': slot('settings.section', 'settings'),
      'overlay.layer': slot('overlay.layer', 'overlay'),
    };
    return {
      seq: ++introspectionSeq,
      timestamp: Date.now(),
      bootMode: 'normal',
      profile: { configFilePath: 'mobile-browser', synced: false, overrideCount: 0, mountCount: 0, lastSavedAt: null },
      kernel: {
        appVersion: envObj.appVersion, kernelApiVersion: envObj.kernelApiVersion, uptimeMs: Date.now() - startedAt,
        totalSlotsCount: Object.keys(slots).length, occupiedSlotsCount: 0, busEventsPerSec: 0, busSparkline: [], memoryRssMb: 0,
      },
      plugins: Object.fromEntries(plugins.map((plugin) => [plugin.id, plugin])),
      slots,
      serviceBindings: {},
      eventEdges: {},
      recentPulses: [],
      runtimeAssetsByAdapter: {},
    };
  }

  const bridge: DeskKernelBridge = {
    env: Object.freeze(envObj),

    rpc: {
      invoke: <TRes = unknown>(method: string, payload?: unknown) => handleRpc<TRes>(method, payload),
      notify: (method: string, payload?: unknown) => {
        if (method === 'kernel:workspace:save') {
          writeLocalWorkspace(payload);
          return;
        }
        if (method === 'kernel:client:report-status') return;
        void invokeDaemon(method, payload).catch(() => {});
      },
    },

    bus: {
      publish: (topic: string, payload?: unknown, sourcePluginId?: string) => {
        emitBus(topic, payload, sourcePluginId || 'client');
      },
      subscribe: (pattern: string, handler: (env: EventEnvelope) => void) => {
        const entry = { pattern, handler };
        busSubscribers.add(entry);
        return () => {
          busSubscribers.delete(entry);
        };
      },
    },

    plugins: {
      getBootstrap: async (): Promise<PluginBootstrapBundle> => ({
        bootMode: 'normal',
        configFilePath: 'mobile-browser',
        slotOverrides: {},
        plugins: builtins.map(buildBootstrapItem),
      }),
      onLifecycleEvent: (handler: (ev: KernelPluginLifecycleEvent) => void) => {
        lifecycleListeners.add(handler);
        return () => {
          lifecycleListeners.delete(handler);
        };
      },
    },

    introspection: {
      getSnapshot: async () => buildIntrospectionSnapshot(),
      subscribe: (handler: (delta: IntrospectionDelta) => void) => {
        introListeners.add(handler);
        return () => {
          introListeners.delete(handler);
        };
      },
      sendCommand: async (cmd: IntrospectionCommand) => {
        try {
          if (cmd.type === 'plugin:toggle') {
            if (AGENT_IDS.has(cmd.pluginId)) {
              await invokeDaemon('daemon:agent-state.enable', { pluginId: cmd.pluginId, enabled: cmd.enabled });
              await syncAgentState();
              return { ok: true };
            }
            enabledPlugins.set(cmd.pluginId, cmd.enabled);
            const pkg = builtins.find((p) => p.manifest.id === cmd.pluginId);
            if (pkg) {
              emitLifecycle(
                cmd.enabled
                  ? { type: 'plugin-activated', plugin: buildBootstrapItem(pkg) }
                  : { type: 'plugin-deactivated', pluginId: cmd.pluginId, reason: 'disabled' }
              );
            }
            return { ok: true };
          }
          if (cmd.type === 'plugin:update-config') {
            await handleRpc('kernel:config:update', { pluginId: cmd.pluginId, patch: cmd.patch });
            return { ok: true };
          }
          return { ok: false, error: '이 작업은 데스크톱 앱에서 실행해 주세요.' };
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
      },
    },

    files: {
      // Returning empty forces ChatPaneView to use chunked remote upload over WS RPC
      getPathForFile: () => '',
    },
  };

  return {
    bridge,
    getConnection: () => connectionSnap,
    subscribeConnection: (fn) => {
      connectionListeners.add(fn);
      return () => {
        connectionListeners.delete(fn);
      };
    },
    reconnectNow: () => {
      reconnectDelay = 1200;
      if (socket) {
        try { socket.close(); } catch {}
      }
      connect();
    },
    close,
  };
}
