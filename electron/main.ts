import appIconData from '../assets/icon.png';
import { app, BrowserWindow, nativeImage, nativeTheme } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {
  createHostKernel,
  DESK_APP_SCHEME,
  registerKernelProtocolSchemes,
  type HostKernelInstance,
} from './kernel';
import { invokeRemoteScoped, withRemoteHandlers } from './hostScopedRpc';
import { AGENT_HOST_PLUGINS } from './plugins/agent-group';
import { SHELL_HOST_PLUGINS } from './plugins/shell-group';
import { VISUAL_HOST_PLUGINS } from './plugins/visual-group';
import { daemonHost, startDaemonClient, TERMINAL_METHODS, type DaemonClient, type RemoteTarget } from '../Daemon/client';
import { writeError } from '../Daemon/log';
import { markPortableReady } from '../Daemon/portableRun';
import { crewProfile } from '../Daemon/profile';
import { claimWindowsUI } from '../Daemon/localServ';
import { LOCAL_HOST, getSavedRemote, readConnection, saveServer, writeConnection, type ConnectionChange } from './connectionSettings';
import { agentConfig, isAgentSetting } from '../Daemon/agentSettings';
import { PROJECT_RPC } from '../src/shared/projectProtocol';
import { FILE_EXPLORER_RPC } from '../src/shared/fileExplorerProtocol';
import { SUBAGENT_RPC, WORKFLOW_RPC } from '../src/shared/workflowProtocol';
import { CREW_PLUGIN_RPC } from '../src/shared/crewPluginProtocol';
import { BOT_RPC } from '../src/shared/botProtocol';
import { CHAT_REMOTE_FILES } from '../src/shared/chatRemoteFiles';
import { AGY_RPC } from '../src/plugins/agent-agy/types';
import { CLAUDE_RPC } from '../src/plugins/agent-claude/types';
import { CODEX_RPC } from '../src/plugins/agent-codex/types';
import { BUILTIN_PLUGIN_IDS } from '../src/kernel/shared/types';

const APP_DISPLAY_NAME = 'BDDevCrew';
const APP_ICON = nativeImage.createFromDataURL(appIconData);
const DIST_DIR = path.join(__dirname, '../dist');

// Keep BDDevCrew's Chromium profile separate from the upstream app.
app.setName(APP_DISPLAY_NAME);
fs.mkdirSync(crewProfile, { recursive: true });
app.setPath('userData', crewProfile);
if (process.platform === 'win32') app.setAppUserModelId('BDDevCrew');

// Must be registered BEFORE app.whenReady() for privileged `desk-app://` and `desk-plugin://` ESM
registerKernelProtocolSchemes();

let mainWindow: BrowserWindow | null = null;
let kernel: HostKernelInstance | null = null;
let isQuitting = false;
type RuntimeAgentState = { enabled: boolean; config: Record<string, unknown> };
type Runtime = { id: string; client: DaemonClient; location: { home: string; platform: NodeJS.Platform };
  settings: Record<string, unknown>; agentState: Record<string, RuntimeAgentState> };
let active: Runtime | null = null;
let local: Runtime | null = null;
let unsubscribe: (() => void) | undefined;
let showHostSettings = false;
let switching = false;
let starting = true;
process.on('uncaughtExceptionMonitor', (error) => writeError('ui', 'uncaught', error));

function createWindow(previous?: BrowserWindow) {
  const isDark = nativeTheme.shouldUseDarkColors;
  app.accessibilitySupportEnabled = true;

  const priorBounds = previous?.getBounds();
  const maximized = previous?.isMaximized();
  const fullScreen = previous?.isFullScreen();
  mainWindow = new BrowserWindow({
    title: APP_DISPLAY_NAME,
    width: 1420,
    height: 900,
    ...priorBounds,
    show: !previous,
    minWidth: 820,
    minHeight: 540,
    icon: APP_ICON.isEmpty() ? undefined : APP_ICON,
    backgroundColor: isDark ? '#111317' : '#ffffff',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : process.platform === 'win32' ? 'hidden' : 'default',
    ...(process.platform === 'win32' ? {
      titleBarOverlay: { height: 35, color: '#00000000', symbolColor: isDark ? '#EEF1F6' : '#0A0A0C' },
    } : {}),
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 15 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  });

  const win = mainWindow;
  win.webContents.once('did-finish-load', () => markPortableReady(() => app.quit()));
  const detach = kernel?.attachWindow(win);
  if (previous) {
    win.once('ready-to-show', () => {
      if (maximized) win.maximize();
      if (fullScreen) win.setFullScreen(true);
      win.show();
      if (!previous.isDestroyed()) previous.destroy();
      showHostSettings = false;
    });
  }

  mainWindow.webContents.on('console-message', (_ev, level, message, line, sourceId) => {
    if (level >= 2) {
      console.error(`[renderer:${level}] ${message} (${sourceId}:${line})`);
      writeError('ui', 'renderer-console', { name: 'RendererError', code: String(level) });
    }
  });

  mainWindow.webContents.on('did-fail-load', (_ev, code, desc, url) => {
    console.error(`[renderer:fail-load] ${code} ${desc} ${url}`);
    writeError('ui', 'renderer-load', { name: 'LoadError', code: String(code) });
  });

  // Prevent accidental file drops on non-droppable surfaces from navigating the app window away
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  mainWindow.webContents.on('will-navigate', (ev, navUrl) => {
    const allowedPrefix = devUrl || `${DESK_APP_SCHEME}://`;
    if (!navUrl.startsWith(allowedPrefix)) {
      ev.preventDefault();
    }
  });

  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    // Load production bundle via privileged `desk-app://app/` origin (avoids `file://` opaque origin CORS)
    void mainWindow.loadURL(`${DESK_APP_SCHEME}://app/index.html`);
  }

  win.on('closed', () => {
    void detach?.();
    if (mainWindow === win) mainWindow = null;
  });
}

app.on('before-quit', () => {
  isQuitting = true;
  kernel?.plugins.markQuitting();
  unsubscribe?.();
  active?.client.close();
  if (local && local !== active) local.client.close();
  void kernel?.dispose();
});

const acquiredUI = app.requestSingleInstanceLock();
const releaseUI = acquiredUI ? claimWindowsUI() : null;
if (!releaseUI) app.exit(0);
else {
app.once('will-quit', releaseUI);
app.on('second-instance', () => {
  if (mainWindow?.isMinimized()) mainWindow.restore();
  mainWindow?.show();
  mainWindow?.focus();
});
app.whenReady().then(async () => {
  if (process.platform === 'darwin' && !APP_ICON.isEmpty()) app.dock?.setIcon(APP_ICON);

  let connectionError: string | null = null;
  const openRuntime = async (id: string, target?: RemoteTarget, verifyOnly = false): Promise<Runtime> => {
    if (id === LOCAL_HOST && local) {
      try { await local.client.invoke('daemon:status', undefined, 2500); return local; }
      catch { local.client.close(); local = null; }
    }
    const client = await startDaemonClient(target, verifyOnly);
    try {
      const location = await client.invoke('daemon:status', undefined, target ? 9500 : 18000) as
        Runtime['location'] & { protocol: number; agentState?: boolean };
      if (location.protocol !== 1) throw new Error('BDDevCrew 데몬 프로토콜이 다릅니다.');
      if (client.remote && !location.agentState) throw new Error('선택한 서버의 BDDevCrew 데몬을 먼저 업데이트해 줘.');
      const agentState = client.remote ? await client.invoke('daemon:agent-state', undefined, 6500) as Runtime['agentState'] : {};
      if (!agentState || typeof agentState !== 'object' || Array.isArray(agentState)) throw new Error('서버 설정 응답이 올바르지 않아.');
      const settings = Object.fromEntries(Object.entries(agentState).map(([id, state]) => [id, agentConfig(id, state.config)]));
      const state = { id, client, location, settings, agentState };
      if (id === LOCAL_HOST) local = state;
      return state;
    } catch (error) {
      client.close();
      throw error;
    }
  };
  let agentSync = Promise.resolve();
  const syncAgentState = (runtime: Runtime) => {
    const task = agentSync.catch(() => {}).then(async () => {
      if (!runtime.client.remote || active !== runtime) return;
      const fresh = await runtime.client.invoke('daemon:agent-state', undefined, 6500) as Runtime['agentState'];
      if (active !== runtime) return;
      const previous = runtime.agentState;
      runtime.agentState = fresh;
      for (const [id, value] of Object.entries(fresh)) {
        if (active !== runtime) return;
        if (!isAgentSetting(id) || typeof value?.enabled !== 'boolean') continue;
        const config = agentConfig(id, value.config);
        runtime.settings[id] = config;
        if (JSON.stringify(previous[id]) !== JSON.stringify(value)) {
          await kernel?.plugins.reconcileAgentState(id, value.enabled, config);
        }
      }
    });
    agentSync = task;
    return task;
  };
  const subscribe = (runtime: Runtime) => {
    unsubscribe?.();
    unsubscribe = runtime.client.subscribe((topic, payload) => {
      if (active !== runtime) return;
      if (topic === 'agent:state.changed' || topic === 'daemon:replay-gap') {
        void syncAgentState(runtime).catch((error) => writeError('ui', 'agent-state', error));
      }
      if (/^(agent:|agent-|terminal:|daemon:(?:replay-gap|reconnected)$|daemon-projects:|pane-artifact:|workflow:|subagent:|bot:|workspace:remote-changed$)/.test(topic)) kernel?.bus.publish(topic, payload, 'daemon');
    });
  };
  const cli = process.argv.indexOf('--connect');
  const cfg = readConnection();
  const previous = cfg.servers.find((server) => server.id === cfg.selectedId);
  try {
    active = cli !== -1
      ? await openRuntime('manual', { url: process.argv[cli + 1] || '', code: process.env.BDDEVCREW_PAIRING_CODE || '' })
      : previous ? await openRuntime(previous.id, getSavedRemote(previous)) : await openRuntime(LOCAL_HOST);
  } catch (error) {
    writeError('ui', 'connection', error);
    if (cli === -1 && !previous) throw error;
    connectionError = (error as Error).message;
    active = await openRuntime(LOCAL_HOST);
  }

  kernel = createHostKernel({
    appDisplayName: APP_DISPLAY_NAME,
    appDistDir: DIST_DIR,
    getRuntimeLocation: () => ({ ...active!.location,
      workspaceHostId: active!.client.remote ? active!.id : undefined,
      workspaceDaemonOwned: active!.client.remote || active!.client.shared, showHostSettings }),
    projectBootstrap: (bundle) => {
      const state = active!;
      if (!state.client.remote) return bundle;
      return { ...bundle, plugins: bundle.plugins.map((plugin) => isAgentSetting(plugin.id)
        ? { ...plugin, config: { ...agentConfig(plugin.id, state.settings[plugin.id]) } } : plugin) };
    },
    getAgentState: (id) => active?.client.remote ? active.agentState[id] : undefined,
    setAgentEnabled: (id, enabled) => {
      const state = active!;
      if (!state.client.remote || !isAgentSetting(id)) return undefined;
      return state.client.invoke('daemon:agent-state.enable', { pluginId: id, enabled })
        .then(() => syncAgentState(state));
    },
    updateRuntimeConfig: (pluginId, patch) => {
      const state = active!;
      if (!state.client.remote || !isAgentSetting(pluginId)) return undefined;
      return state.client.invoke('daemon:agent-settings.update', { pluginId, patch }).then(async (data) => {
        await syncAgentState(state);
        const next = agentConfig(pluginId, data);
        state.settings[pluginId] = next;
        return next;
      });
    },
    getMainWindow: () => mainWindow,
    createOrShowWindow: () => {
      if (!mainWindow) createWindow();
      else {
        mainWindow.show();
        mainWindow.focus();
      }
    },
    requestQuit: () => {
      isQuitting = true;
      kernel?.plugins.markQuitting();
      app.quit();
    },
  });

  kernel.rpc.handle('daemon-client', 'daemon:status', () => active!.client.invoke('daemon:status'));
  const routeRemote = (methods: Iterable<string>, requireHostId = true) => {
    for (const method of methods) kernel!.rpc.handle('daemon-host-scope', method, (payload) =>
      invokeRemoteScoped(() => active, method, payload, requireHostId));
  };
  routeRemote(Object.values(CHAT_REMOTE_FILES));
  for (const method of [...Object.values(PROJECT_RPC), ...Object.values(FILE_EXPLORER_RPC), ...Object.values(WORKFLOW_RPC), ...Object.values(SUBAGENT_RPC), ...Object.values(BOT_RPC), ...Object.values(CREW_PLUGIN_RPC)]) {
    kernel.rpc.handle('daemon-host-scope', method, async (payload, caller) => {
      const state = active!;
      if (method.startsWith('file-explorer:') && (!mainWindow || switching || caller.webContentsId !== mainWindow.webContents.id)) throw new Error('파일 탐색기 창이 바뀌었어.');
      if (state.client.remote) return invokeRemoteScoped(() => active, method, payload, true);
      const input = payload as Record<string, unknown> | undefined;
      if (input?.hostId !== LOCAL_HOST || switching) throw new Error('프로젝트 호스트가 바뀌었어.');
      const { hostId: _, ...request } = input;
      const result = await state.client.invoke(method, request);
      if (state !== active || switching) throw new Error('프로젝트 호스트가 바뀌어 이전 서버 결과를 적용하지 않았어.');
      return result;
    });
  }
  routeRemote(['pane-webview:server-preview']);
  for (const method of ['daemon:workspace.get', 'daemon:workspace.put', 'daemon:work.turns']) {
    kernel.rpc.handle('daemon-host-scope', method, async (payload) => {
      const state = active!;
      if (state.client.remote) return invokeRemoteScoped(() => active, method, payload, true);
      if (!state.client.shared) throw new Error('독립 데몬 작업공간이 아니야.');
      const input = payload as Record<string, unknown> | undefined;
      if (input?.hostId !== undefined && input.hostId !== LOCAL_HOST) throw new Error('작업 서버가 바뀌었어.');
      const result = await state.client.invoke(method, payload);
      if (state !== active) throw new Error('작업 서버가 바뀌어 이전 서버의 결과를 적용하지 않았어.');
      return result;
    });
  }
  const withManagement = async (method: string, payload: unknown) => {
    const state = active!;
    const { hostId, assetId, enabled } = (payload ?? {}) as { hostId?: unknown; assetId?: unknown; enabled?: unknown };
    if (state.id !== hostId || switching) throw new Error('작업 대상 데몬이 바뀌었어.');
    const status = await state.client.invoke('daemon:status', undefined, 5000) as { management?: boolean };
    if (state !== active || switching) throw new Error('작업 대상 데몬이 바뀌었어.');
    if (!status.management) return { supported: false };
    const data = await state.client.invoke(method, method === 'daemon:management.get' ? undefined : { assetId, enabled });
    if (state !== active || switching) throw new Error('작업 대상 데몬이 바뀌었어.');
    return { supported: true, data };
  };
  kernel.rpc.handle('daemon-connection', 'daemon-management:get', (payload) => withManagement('daemon:management.get', payload));
  kernel.rpc.handle('daemon-connection', 'daemon-management:agy-plugin-set', (payload) => withManagement('daemon:management.agy-plugin-set', payload));
  kernel.rpc.handle('daemon-client', 'daemon:agent-accounts', (input) =>
    active!.client.invoke('daemon:agent-accounts', input));
  kernel.rpc.handle('daemon-client', 'daemon:agent-accounts.select', async (input) => {
    const state = active!;
    await state.client.invoke('daemon:agent-accounts.select', input);
    await syncAgentState(state);
  });
  const connectionView = () => {
    const cfg = readConnection();
    return { activeId: active!.id, shared: active!.client.shared, error: connectionError,
      servers: cfg.servers.map(({ id, name, url }) => ({ id, name, url })) };
  };
  kernel.rpc.handle('daemon-connection', 'daemon-connection:get', connectionView);
  kernel.rpc.handle('daemon-connection', 'daemon-connection:set', async (input: ConnectionChange) => {
    if (!input || switching) throw new Error('다른 데몬으로 전환 중이야.');
    const catalog = readConnection();
    if (input.action === 'save') {
      switching = true;
      try {
        await saveServer(catalog, input, async (target) => {
          const probe = await openRuntime('verify', target, true);
          probe.client.close();
        });
      } finally {
        switching = false;
      }
    } else if (input.action === 'remove') {
      if (input.id === active!.id) throw new Error('다른 데몬을 선택한 뒤 등록을 해제해 줘.');
      writeConnection({ selectedId: catalog.selectedId === input.id ? LOCAL_HOST : catalog.selectedId,
        servers: catalog.servers.filter((server) => server.id !== input.id) });
    } else if (input.action === 'select') {
      if (showHostSettings) throw new Error('새 데몬 화면을 불러오는 중이야.');
      const target = catalog.servers.find((server) => server.id === input.id);
      if (!target && input.id !== LOCAL_HOST) throw new Error('등록된 데몬이 아니야.');
      if (input.id === LOCAL_HOST && active!.id === LOCAL_HOST) return connectionView();
      switching = true;
      let next: Runtime | undefined;
      try {
        next = await openRuntime(input.id, target ? getSavedRemote(target) : undefined);
        writeConnection({ ...catalog, selectedId: next.id });
        const old = active!;
        active = next;
        connectionError = null;
        subscribe(next);
        if (old.client.remote) old.client.close();
        for (const id of Object.keys({ ...old.agentState, ...next.agentState })) {
          const remote = next.agentState[id];
          const localPlugin = kernel!.config.getDocument().plugins[id];
          const enabled = remote?.enabled ?? localPlugin?.enabled ?? true;
          await kernel!.plugins.reconcileAgentState(id, enabled, remote?.config);
        }
        showHostSettings = true;
        createWindow(mainWindow ?? undefined);
      } catch (error) {
        if (next?.client.remote && next !== active) next.client.close();
        throw error;
      } finally {
        switching = false;
      }
    } else throw new Error('알 수 없는 연결 작업이야.');
    return connectionView();
  });
  subscribe(active);
  const adapters: Record<string, readonly string[]> = {
    [BUILTIN_PLUGIN_IDS.AGENT_AGY]: Object.values(AGY_RPC),
    [BUILTIN_PLUGIN_IDS.AGENT_CLAUDE]: Object.values(CLAUDE_RPC),
    [BUILTIN_PLUGIN_IDS.AGENT_CODEX]: Object.values(CODEX_RPC),
    'pane-terminal': TERMINAL_METHODS,
  };
  const packages = [...AGENT_HOST_PLUGINS, ...SHELL_HOST_PLUGINS, ...VISUAL_HOST_PLUGINS].map((pkg) => {
    const id = pkg.manifest.id;
    const passthrough = id === 'pane-git-diff' ? ['pane-git-diff:snapshot']
      : id === 'pane-artifact' ? ['pane-artifact:read-file', 'pane-artifact:watch', 'pane-artifact:unwatch']
      : id === 'pane-chat' ? ['pane-chat:translateThinking'] : [];
    if (pkg.host && passthrough.length) return { ...pkg, host: withRemoteHandlers(pkg.host, new Set(passthrough), () => active) };
    const methods = adapters[id];
    return methods ? {
      ...pkg,
      host: daemonHost(() => active!.client, methods),
    } : pkg;
  });
  await kernel.boot(packages);
  createWindow();
  starting = false;

  app.on('activate', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow();
    }
  });
}).catch((error) => { writeError('ui', 'startup', error); console.error(error.message); app.quit(); });

app.on('window-all-closed', () => {
  if (!starting && (isQuitting || process.platform !== 'darwin')) {
    app.quit();
  }
});

}
