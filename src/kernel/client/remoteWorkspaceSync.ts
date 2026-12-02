import type { LayoutNode, PersistedLayoutWorkspace } from '../shared/types';
import { sanitizeWorkspace, type WorkspaceSnapshot } from '../shared/remoteWorkspace';
import { projectOwnerKey, serverProjectIdForHost } from '../../shared/projectProtocol';
import { getDeskKernelBridge } from './sharedRuntime';

type Reply = WorkspaceSnapshot & { accepted: boolean };
type Apply = (snapshot: PersistedLayoutWorkspace) => void;

function withLocalPresentation(server: PersistedLayoutWorkspace, local: PersistedLayoutWorkspace): PersistedLayoutWorkspace {
  const hostId = getDeskKernelBridge()?.env.workspaceHostId;
  const ratios = new Map<string, number>();
  const walk = (node: LayoutNode) => {
    if (node.type === 'split') { ratios.set(node.id, node.ratio); walk(node.a); walk(node.b); }
  };
  walk(local.layout);
  const localTabs = new Map(Object.values(local.groups).flatMap((group) => group.tabs).map((tab) => [tab.id, tab]));
  const project = (node: LayoutNode): LayoutNode => node.type === 'leaf' ? node :
    { ...node, ratio: ratios.get(node.id) ?? node.ratio, a: project(node.a), b: project(node.b) };
  const groups = Object.fromEntries(Object.entries(server.groups).map(([id, group]) => [id, {
    ...group,
    tabs: group.tabs.map((tab) => {
      const previous = localTabs.get(tab.id);
      const activeTerminal = tab.paneType === 'terminal' && previous !== undefined && !previous.state.restoredTerminal;
      return {
        ...tab, color: previous?.color,
        state: {
          ...tab.state,
          ...(hostId && typeof tab.state.projectId === 'string' ?
            { projectOwnerKey: projectOwnerKey(hostId, tab.state.projectId) } : {}),
          ...(tab.paneType === 'terminal' ? { restoredTerminal: !activeTerminal } : {}),
          ...(tab.paneType === 'chat' && previous?.state.sessionId === tab.state.sessionId ?
            { initialPrompt: previous?.state.initialPrompt } : {}),
          ...(tab.paneType === 'webview' && typeof previous?.state.url === 'string' &&
            previous.state.url.split(/[?#]/, 1)[0] === tab.state.url ? { url: previous.state.url } : {}),
        },
      };
    }),
  }]));
  return { ...server, layout: project(server.layout), groups, sidebarOpen: local.sidebarOpen };
}

export function createRemoteWorkspaceSync(apply: Apply, error: (status: string | null) => void) {
  let revision: string | undefined;
  let queued: PersistedLayoutWorkspace | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sending = false;
  let refreshing = false;
  let retryRefresh = false;
  let missedRevision: string | undefined;
  let lastLocal: PersistedLayoutWorkspace | undefined;

  function accept(snapshot: WorkspaceSnapshot) {
    revision = snapshot.revision;
    missedRevision = undefined;
    if (snapshot.workspace && lastLocal) apply(withLocalPresentation(snapshot.workspace, lastLocal));
  }

  async function refresh() {
    if (refreshing || sending) { retryRefresh = true; return; }
    refreshing = true;
    try {
      const snapshot = await getDeskKernelBridge()!.rpc.invoke<WorkspaceSnapshot>('daemon:workspace.get', { hostId: getDeskKernelBridge()?.env.workspaceHostId });
      if (snapshot.revision !== revision) {
        const changedWhilePending = queued !== undefined;
        queued = undefined;
        accept(snapshot);
        error(changedWhilePending ? '다른 작업 화면의 변경을 받아왔어. 저장되지 않은 변경은 다시 적용해 주세요.' : null);
      } else error(null);
    } catch {
      error('서버의 열린 작업을 동기화하지 못했습니다.');
    } finally {
      refreshing = false;
      if (retryRefresh) { retryRefresh = false; void refresh(); }
    }
  }

  function projectWorkspace(workspace: PersistedLayoutWorkspace) {
    const hostId = getDeskKernelBridge()?.env.workspaceHostId;
    return sanitizeWorkspace({
      ...workspace,
      groups: Object.fromEntries(Object.entries(workspace.groups).map(([key, group]) => [key, {
        ...group, tabs: group.tabs.map((tab) => {
          const state = { ...tab.state };
          if (hostId) {
            // Persist the host's canonical project ID, not the local registry alias for this host.
            state.projectId = typeof state.projectOwnerKey === 'string'
              ? serverProjectIdForHost(state.projectOwnerKey, hostId) : undefined;
          }
          return { ...tab, state };
        }),
      }])),
    });
  }

  async function send() {
    if (sending || refreshing || !revision || !queued) return;
    const workspace = queued;
    queued = undefined;
    sending = true;
    try {
      const result = await getDeskKernelBridge()!.rpc.invoke<Reply>('daemon:workspace.put', { base: revision, workspace, hostId: getDeskKernelBridge()?.env.workspaceHostId });
      if (!result.accepted) {
        queued = undefined;
        accept(result);
        error('다른 작업 화면의 변경을 받아왔어. 저장되지 않은 변경은 다시 적용해 주세요.');
      } else {
        revision = result.revision;
        error(null);
      }
    } catch {
      // A delayed write may have reached the host. Do not repeat it against a newer revision.
      queued = undefined;
      error('서버의 열린 작업을 저장하지 못했습니다. 연결 복구 후 다시 확인해 주세요.');
    } finally {
      sending = false;
      if (retryRefresh || (missedRevision && missedRevision !== revision)) {
        retryRefresh = false;
        void refresh().then(() => { if (queued) void send(); });
      } else if (queued) void send();
    }
  }

  async function start(fallback: PersistedLayoutWorkspace): Promise<PersistedLayoutWorkspace> {
    lastLocal = fallback;
    const bridge = getDeskKernelBridge();
    if (!bridge || !(bridge.env.workspaceHostId || bridge.env.workspaceDaemonOwned)) return fallback;
    // Even a stale local backup can only attach existing PTYs, never spawn them on login.
    lastLocal = {
      ...fallback, groups: Object.fromEntries(Object.entries(fallback.groups)
        .map(([id, group]) => [id, { ...group, tabs: group.tabs.map((tab) =>
          tab.paneType === 'terminal' ? { ...tab, state: { ...tab.state, restoredTerminal: true } } : tab) }])),
    };
    try {
      const snapshot = await bridge.rpc.invoke<WorkspaceSnapshot>('daemon:workspace.get', { hostId: getDeskKernelBridge()?.env.workspaceHostId });
      revision = snapshot.revision;
      if (snapshot.workspace) lastLocal = withLocalPresentation(snapshot.workspace, lastLocal);
    } catch {
      error('서버의 열린 작업을 불러오지 못했습니다. 연결 복구 후 다시 확인해 주세요.');
    }
    bridge.bus.subscribe('workspace:remote-changed', ({ payload }) => {
      const changed = (payload as { revision?: string })?.revision;
      if (!changed || changed === revision) return;
      if (sending) { missedRevision = changed; return; }
      void refresh();
    });
    bridge.bus.subscribe('daemon:reconnected', () => { void refresh(); });
    return lastLocal;
  }

  function save(workspace: PersistedLayoutWorkspace, sync = true) {
    const prior = lastLocal;
    lastLocal = workspace;
    if (!sync || !revision) return;
    try {
      const candidate = projectWorkspace(workspace);
      if (prior && JSON.stringify(projectWorkspace(prior)) === JSON.stringify(candidate)) return;
      queued = candidate;
    }
    catch { error('열린 작업 데이터가 올바르지 않거나 너무 커서 서버에 저장하지 못했습니다.'); return; }
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { void send(); }, 120);
  }

  return { start, save };
}
