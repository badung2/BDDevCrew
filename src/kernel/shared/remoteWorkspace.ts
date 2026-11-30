import type { LayoutNode, PaneTabRecord, PersistedLayoutWorkspace } from './types';

export const MAX_WORKSPACE_BYTES = 512 * 1024;
const fields: Record<string, readonly string[]> = {
  chat: ['cwd', 'projectLabel', 'projectId', 'addDirs', 'adapterId', 'model', 'effort', 'mode', 'source', 'sessionId', 'externalSessionId', 'agyConversationId'],
  terminal: ['terminalId', 'cwd', 'shellId', 'projectId'],
  diff: ['cwd', 'selectedFile'],
  artifact: ['filePath', 'lineStart', 'lineEnd'],
  webview: ['url'],
};

function record(v: unknown): Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('열린 작업 데이터가 올바르지 않아.');
  return v as Record<string, any>;
}
function identifier(v: unknown): string {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_:-]{1,160}$/.test(v) || ['__proto__', 'constructor', 'prototype'].includes(v))
    throw new Error('열린 작업 ID가 올바르지 않아.');
  return v;
}
export function sanitizeWorkspace(input: unknown): PersistedLayoutWorkspace {
  if (new TextEncoder().encode(JSON.stringify(input) ?? '').length > MAX_WORKSPACE_BYTES) throw new Error('열린 작업 데이터가 너무 커.');
  const src = record(input);
  if (src.schemaVersion !== 4) throw new Error('지원하지 않는 열린 작업 버전이야.');
  const entries = Object.entries(record(src.groups));
  if (entries.length < 1 || entries.length > 32) throw new Error('열린 그룹 수가 올바르지 않아.');
  const groups: PersistedLayoutWorkspace['groups'] = Object.create(null);
  const allTabs = new Set<string>();
  for (const [key, value] of entries) {
    const group = record(value);
    const id = identifier(key);
    if (group.id !== id || !Array.isArray(group.tabs) || group.tabs.length < 1 || group.tabs.length > 64)
      throw new Error('열린 탭 데이터가 올바르지 않아.');
    const tabs = group.tabs.map((entry: unknown): PaneTabRecord => {
      const tab = record(entry);
      const tabId = identifier(tab.id);
      if (allTabs.has(tabId) || allTabs.size >= 256) throw new Error('중복되거나 너무 많은 열린 탭이야.');
      allTabs.add(tabId);
      const paneType = identifier(tab.paneType);
      const state: PaneTabRecord['state'] = {};
      const raw = record(tab.state);
      for (const key of Object.hasOwn(fields, paneType) ? fields[paneType] : []) {
        const value = raw[key];
        if (key === 'projectId') {
          if (typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value)) state.projectId = value;
        } else if (key === 'url' && typeof value === 'string') {
          try {
            const url = new URL(value);
            if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && value.length <= 2048)
              state.url = url.origin + url.pathname; // Query and fragment may contain client secrets.
          } catch {}
        } else if (key === 'addDirs' && Array.isArray(value)) {
          state.addDirs = value.filter((directory) => typeof directory === 'string' && directory.length <= 32767).slice(0, 16);
        } else if ((typeof value === 'string' && value.length <= 32767) || value === null ||
          (typeof value === 'number' && Number.isFinite(value))) state[key] = value;
      }
      return { id: tabId, paneType, ownerPluginId: identifier(tab.ownerPluginId), state,
        title: paneType === 'webview' ? '웹사이트' : typeof tab.title === 'string' ? tab.title.slice(0, 160) : '',
        ...(tab.pinned === true ? { pinned: true } : {}),
        ...(typeof tab.stateVersion === 'number' && Number.isSafeInteger(tab.stateVersion) ? { stateVersion: tab.stateVersion } : {}) };
    });
    groups[id] = { id, tabs, activeTabId: tabs.some((tab: PaneTabRecord) => tab.id === group.activeTabId) ? group.activeTabId : tabs[0].id };
  }
  const visited = new Set<string>();
  const splitIds = new Set<string>();
  function visit(v: unknown, depth: number): LayoutNode {
    if (depth > 31) throw new Error('작업 레이아웃이 너무 깊어.');
    const node = record(v);
    if (node.type === 'leaf') {
      const groupId = identifier(node.groupId);
      if (!groups[groupId] || visited.has(groupId)) throw new Error('열린 그룹이 올바르지 않아.');
      visited.add(groupId);
      return { type: 'leaf', groupId };
    }
    if (node.type !== 'split' || (node.dir !== 'h' && node.dir !== 'v')) throw new Error('분할이 올바르지 않아.');
    const id = identifier(node.id);
    if (splitIds.has(id)) throw new Error('중복된 분할 ID야.');
    splitIds.add(id);
    return { type: 'split', id, dir: node.dir, ratio: 0.5, a: visit(node.a, depth + 1), b: visit(node.b, depth + 1) };
  }
  const layout = visit(src.layout, 0);
  if (visited.size !== entries.length) throw new Error('연결되지 않은 작업 그룹이 있어.');
  const first = entries[0][0];
  return { schemaVersion: 4, layout, groups, focusedGroupId: typeof src.focusedGroupId === 'string' && groups[src.focusedGroupId] ? src.focusedGroupId : first, sidebarOpen: true };
}

export type WorkspaceSnapshot = { revision: string; workspace: PersistedLayoutWorkspace | null };

