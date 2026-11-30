import type { PaneTabRecord } from './kernel/shared/types';

export function productTitle(version?: string): string {
  const installedVersion = version?.trim();
  return installedVersion ? `BDDevCrew - ${installedVersion}` : 'BDDevCrew';
}

function pathKey(value: string): string {
  const unified = value.replace(/\\/g, '/').replace(/\/+$/, '').normalize('NFC');
  return /^(?:[A-Za-z]:|\/\/)/.test(unified) ? unified.toLowerCase() : unified;
}

export function workspaceTabTitle(tab?: PaneTabRecord, projectFolders?: unknown): string {
  if (!tab?.title) return 'Workspace';
  if (tab.paneType !== 'chat') return tab.title;
  const stored = tab.state?.projectLabel;
  if (typeof stored === 'string' && stored.trim()) {
    const suffix = ` - ${stored.trim().normalize('NFC')}`;
    return tab.title.normalize('NFC').endsWith(suffix) ? tab.title : tab.title + suffix;
  }
  if (tab.title !== '새 채팅') return tab.title;
  const cwd = tab.state?.cwd;
  if (typeof cwd !== 'string' || !Array.isArray(projectFolders)) return tab.title;
  const key = pathKey(cwd);
  let match = '', best = 0;
  for (const folder of projectFolders) {
    if (typeof folder !== 'string') continue;
    const normalized = pathKey(folder);
    if (normalized.length > best && (key === normalized || key.startsWith(normalized + '/'))) {
      match = folder;
      best = normalized.length;
    }
  }
  const name = match.split(/[\\/]/).filter(Boolean).pop();
  return name ? `새 채팅 - ${name.normalize('NFC')}` : tab.title;
}
