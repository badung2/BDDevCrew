export const PROJECT_RPC = {
  list: 'daemon-projects:list',
  create: 'daemon-projects:create',
  update: 'daemon-projects:update',
  move: 'daemon-projects:move',
  reorder: 'daemon-projects:reorder',
  sessions: 'daemon-projects:sessions',
  sessionVisibility: 'daemon-projects:sessionVisibility',
  remove: 'daemon-projects:remove',
  browse: 'daemon-projects:browse',
  verify: 'daemon-projects:verify',
} as const;

export const PROJECTS_CHANGED = 'daemon-projects:changed';

export interface ProjectEntry {
  id: string;
  name: string;
  path: string;
  collapsed?: boolean;
  showHidden?: boolean;
  instructions?: string;
}

export type SessionVisibility = 'hidden' | 'removed';
export type SessionVisibilityMap = Record<string, SessionVisibility>;

export function projectSessionKey(adapterId: string, conversationId: string): string {
  return JSON.stringify([adapterId, conversationId]);
}

export type ServerPathKind = 'directory' | 'file';

export interface BrowseDirectoryResult {
  path: string;
  parent: string | null;
  separator: '/' | '\\';
  entries: Array<{ name: string; path: string; kind: ServerPathKind }>;
  truncated: boolean;
}

export function projectPathKey(value: string): string {
  if (/^(?:[A-Za-z]:|[\\]{2})/.test(value)) {
    return value.replace(/\\/g, '/').replace(/\/+$/, '').normalize('NFC').toLowerCase();
  }
  return value.replace(/\/+$/, '') || '/';
}

export function projectPathContains(root: string, cwd: string): boolean {
  const prefix = projectPathKey(root);
  const target = projectPathKey(cwd);
  return target === prefix || target.startsWith(prefix.endsWith('/') ? prefix : prefix + '/');
}

export function projectOwnerKey(hostId: string, projectId: string): string {
  return JSON.stringify([hostId, projectId]);
}

export function serverProjectIdForHost(ownerKey: string, activeHostId: string | undefined): string {
  let decoded: unknown;
  try { decoded = JSON.parse(ownerKey); } catch { /* invalid owner */ }
  if (!activeHostId || !Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== activeHostId ||
      typeof decoded[1] !== 'string' || !decoded[1]) {
    throw new Error('이 프로젝트는 지금 연결된 서버의 항목이 아니야.');
  }
  return decoded[1];
}

export function matchingServerProject(projects: ProjectEntry[], cwd?: string): ProjectEntry | undefined {
  if (!cwd || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(cwd)) return undefined;
  let chosen: ProjectEntry | undefined;
  for (const project of projects) {
    if (projectPathContains(project.path, cwd) &&
      (!chosen || projectPathKey(project.path).length > projectPathKey(chosen.path).length)) {
      chosen = project;
    }
  }
  return chosen;
}
