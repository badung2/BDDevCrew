import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { crewProfile } from './profile';
import { getCrewTitle } from './sessionTitles';
import { createProjectSessionCatalog, type ProjectSessionSource } from './projectSessionCatalog';
import {
  PROJECT_RPC,
  PROJECTS_CHANGED,
  projectPathContains,
  projectPathKey,
  projectSessionKey,
  type SessionVisibilityMap,
  type BrowseDirectoryResult,
  type ProjectEntry,
  type ServerPathKind,
} from '../src/shared/projectProtocol';
import type { SessionSummary } from '../src/shared/types';

export { projectPathContains };

const DEFAULT_CATALOG = path.join(crewProfile, 'projects.json');
const MAX_PROJECTS = 2000;
const MAX_DIR_ENTRIES = 2000;

// Only these authored messages are safe to show verbatim to a paired client.
export class WorkspacePathError extends Error {}

function isServerAbsolute(value: string): boolean {
  // Do not initiate SMB connections or accept Win32 device paths from a remote request.
  return !/[\x00-\x1f]/u.test(value) && (process.platform === 'win32' ? /^[A-Za-z]:[\\/][^:]*$/.test(value) : path.isAbsolute(value));
}

export function requireServerPath(value: unknown, kind: ServerPathKind): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 ||
      !isServerAbsolute(value)) {
    throw new WorkspacePathError('서버의 절대 경로를 입력해.');
  }
  try {
    const canonical = fs.realpathSync.native(value);
    if (!isServerAbsolute(canonical)) throw new Error('Unsupported server path');
    const stat = fs.statSync(canonical);
    if (kind === 'directory' ? stat.isDirectory() : stat.isFile()) return canonical;
  } catch {
    // Avoid leaking filesystem-internal details beyond the requested path.
  }
  throw new WorkspacePathError(kind === 'directory' ? '서버에서 폴더를 찾거나 열 수 없어.' : '서버에서 파일을 찾거나 열 수 없어.');
}

export function readServerProjects(filename = DEFAULT_CATALOG): ProjectEntry[] {
  let raw: string;
  try {
    if (fs.statSync(filename).size > 16 * 1024 * 1024) throw new Error('Oversized project catalog');
    raw = fs.readFileSync(filename, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const saved: unknown = JSON.parse(raw);
  if (!Array.isArray(saved) || saved.length > MAX_PROJECTS || saved.some((entry) => (
    !entry || typeof entry.id !== 'string' || typeof entry.name !== 'string' || typeof entry.path !== 'string' ||
    !entry.id || !entry.name || !isServerAbsolute(entry.path) ||
    (entry.collapsed !== undefined && typeof entry.collapsed !== 'boolean') ||
    (entry.instructions !== undefined && typeof entry.instructions !== 'string') ||
    (entry.showHidden !== undefined && typeof entry.showHidden !== 'boolean')
  ))) throw new WorkspacePathError('서버 프로젝트 목록 파일 형식이 올바르지 않아.');
  return saved as ProjectEntry[];
}

function writeCatalog(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* already renamed */ }
  }
}

function displayName(value: unknown, cwd: string): string {
  if (value === undefined) return (path.basename(cwd) || cwd).normalize('NFC');
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120 || /[\r\n\0]/.test(value)) {
    throw new WorkspacePathError('프로젝트 이름은 한 줄로 1~120자 입력해.');
  }
  return value.trim().normalize('NFC');
}

function browse(raw: unknown, includeFiles: boolean): BrowseDirectoryResult {
  const folder = requireServerPath(raw === undefined ? os.homedir() : raw, 'directory');
  const dir = fs.opendirSync(folder);
  const entries: BrowseDirectoryResult['entries'] = [];
  let total = 0;
  try {
    for (let item = dir.readSync(); item; item = dir.readSync()) {
      if (++total > MAX_DIR_ENTRIES) break;
      if (!item.isDirectory() && !(includeFiles && item.isFile())) continue;
      entries.push({ name: item.name, path: path.join(folder, item.name), kind: item.isDirectory() ? 'directory' : 'file' });
    }
  } finally {
    dir.closeSync();
  }
  entries.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const parent = path.dirname(folder);
  return { path: folder, parent: parent === folder ? null : parent, separator: path.sep as '/' | '\\',
    entries, truncated: total > MAX_DIR_ENTRIES };
}

type Register = (method: string, handler: (params: any) => unknown) => void;

export function registerProjects(add: Register, options: {
  filename?: string;
  seed?: () => unknown;
  publish?: (topic: string, payload: unknown) => void;
  sessionSources?: () => ProjectSessionSource[];
  mobileOnlySessions?: (projectId: string) => SessionSummary[];
  isExcludedSession?: (adapterId: string, conversationId: string) => boolean;
  onSessionRemoved?: (adapterId: string, conversationId: string) => void;
} = {}) {
  const filename = options.filename || DEFAULT_CATALOG;
  const sessions = createProjectSessionCatalog(filename + '.sessions.sqlite', options.sessionSources ?? (() => []), options.isExcludedSession);
  const listSessions = sessions.list;
  const read = (): ProjectEntry[] => {
    if (options.seed && !fs.existsSync(filename)) {
      const seed = options.seed();
      const projects: ProjectEntry[] = [];
      for (const candidate of Array.isArray(seed) ? seed.slice(0, MAX_PROJECTS) : []) {
        if (typeof candidate !== 'string' || !isServerAbsolute(candidate)) continue;
        let cwd = path.normalize(candidate);
        try { cwd = requireServerPath(candidate, 'directory'); } catch { /* keep temporarily offline registered folders */ }
        if (projects.some((project) => projectPathKey(project.path) === projectPathKey(cwd))) continue;
        projects.push({ id: randomUUID(), name: displayName(undefined, cwd), path: cwd });
      }
      writeCatalog(filename, projects);
      return projects;
    }
    return readServerProjects(filename);
  };
  const save = (projects: ProjectEntry[]) => {
    writeCatalog(filename, projects);
    options.publish?.(PROJECTS_CHANGED, {});
    return projects;
  };
  const withProject = (id: unknown, mutate: (entries: ProjectEntry[], index: number) => boolean) => {
    const projects = read();
    const index = projects.findIndex((project) => project.id === id);
    if (index < 0) throw new WorkspacePathError('이 서버에 등록되지 않은 프로젝트야.');
    return mutate(projects, index) ? save(projects) : projects;
  };
  add(PROJECT_RPC.list, read);
  add(PROJECT_RPC.create, ({ path: requested, name, requireExactPath } = {}) => {
    const cwd = requireServerPath(requested, 'directory');
    if (requireExactPath === true && projectPathKey(cwd) !== projectPathKey(requested)) {
      throw new WorkspacePathError('승인한 폴더의 실제 위치가 바뀌었어.');
    }
    const projects = read();
    if (projects.some((project) => projectPathKey(project.path) === projectPathKey(cwd))) return projects;
    if (projects.length >= MAX_PROJECTS) throw new WorkspacePathError('서버 프로젝트 등록 한도에 도달했어.');
    const entry = { id: randomUUID(), name: displayName(name, cwd), path: cwd };
    const next = save([...projects, entry]);
    void listSessions(next, entry.id, 40, readVisibility).catch(() => { /* next refresh can retry */ });
    return next;
  });
  add(PROJECT_RPC.update, ({ id, name, collapsed, showHidden, instructions } = {}) => withProject(id, (projects, i) => {
    if (collapsed !== undefined && typeof collapsed !== 'boolean' ||
        showHidden !== undefined && typeof showHidden !== 'boolean') throw new WorkspacePathError('프로젝트 표시 설정이 올바르지 않아.');
    if (instructions !== undefined && (typeof instructions !== 'string' || Buffer.byteLength(instructions) > 64 * 1024)) {
      throw new WorkspacePathError('프로젝트 지침은 64 KiB 이하의 텍스트여야 해.');
    }
    const previous = projects[i];
    const next = {
      ...previous,
      ...(instructions !== undefined ? { instructions: instructions.trim() ? instructions : undefined } : {}),
      ...(name !== undefined ? { name: displayName(name, previous.path) } : {}),
      ...(collapsed !== undefined ? { collapsed } : {}),
      ...(showHidden !== undefined ? { showHidden } : {}),
    };
    if (previous.name === next.name && previous.collapsed === next.collapsed && previous.showHidden === next.showHidden && previous.instructions === next.instructions) return false;
    projects[i] = next;
    return true;
  }));
  add(PROJECT_RPC.reorder, ({ id, targetId, placement } = {}) => {
    if (placement !== 'before' && placement !== 'after') throw new WorkspacePathError('프로젝트 이동 위치가 올바르지 않아.');
    return withProject(id, (projects, i) => {
      if (id === targetId) return false;
      if (!projects.some((project) => project.id === targetId)) throw new WorkspacePathError('이동할 위치의 프로젝트가 없어.');
      const [moved] = projects.splice(i, 1);
      const target = projects.findIndex((project) => project.id === targetId);
      projects.splice(target + (placement === 'after' ? 1 : 0), 0, moved);
      return true;
    });
  });
  const visibilityPath = filename + '.session-visibility.json';
  const readVisibility = (): SessionVisibilityMap => {
    try {
      if (fs.statSync(visibilityPath).size > 4 * 1024 * 1024) throw new Error('Oversized session visibility file');
      return Object.assign(Object.create(null), JSON.parse(fs.readFileSync(visibilityPath, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Object.create(null);
      throw error;
    }
  };
  add(PROJECT_RPC.sessions, ({ projectId, limit } = {}) => {
    const projects = read();
    if (projectId !== undefined && !projects.some((project) => project.id === projectId)) {
      throw new WorkspacePathError('이 서버에 등록되지 않은 프로젝트야.');
    }
    const perProject = Number.isSafeInteger(limit) ? Math.max(1, Math.min(100, limit)) : 40;
    return listSessions(projects, projectId, perProject, readVisibility);
  });
  const changeVisibility = ({ adapterId, conversationId, visibility }: { adapterId?: unknown; conversationId?: unknown; visibility?: unknown } = {}) => {
    const current = readVisibility();
    if (visibility === undefined) return current;
    if (typeof adapterId !== 'string' || !/^agent-(?:agy|claude|codex)$/.test(adapterId) ||
      typeof conversationId !== 'string' || !conversationId || conversationId.length > 256 ||
      typeof visibility !== 'string' || !['visible', 'hidden', 'removed'].includes(visibility)) {
      throw new WorkspacePathError('세션 표시 설정이 올바르지 않아.');
    }
    const key = projectSessionKey(adapterId, conversationId);
    if (current[key] === 'removed') return current;
    if (visibility === 'visible') delete current[key];
    else current[key] = visibility as 'hidden' | 'removed';
    if (Buffer.byteLength(JSON.stringify(current)) > 2 * 1024 * 1024) {
      throw new WorkspacePathError('세션 표시 설정 한도를 넘었어.');
    }
    writeCatalog(visibilityPath, current);
    if (visibility === 'removed') {
      try { options.onSessionRemoved?.(adapterId, conversationId); } catch { /* ignore */ }
    }
    options.publish?.(PROJECTS_CHANGED, {});
    return current;
  };
  add(PROJECT_RPC.sessionVisibility, changeVisibility);
  add(PROJECT_RPC.move, ({ id, direction } = {}) => {
    if (direction !== -1 && direction !== 1) throw new WorkspacePathError('프로젝트 이동 방향이 올바르지 않아.');
    return withProject(id, (projects, i) => {
      const next = i + direction;
      if (next < 0 || next >= projects.length) return false;
      [projects[i], projects[next]] = [projects[next], projects[i]];
      return true;
    });
  });
  add(PROJECT_RPC.remove, ({ id } = {}) => withProject(id, (projects, i) => {
    projects.splice(i, 1);
    return true;
  }));
  add(PROJECT_RPC.browse, ({ path: requested, includeFiles } = {}) => browse(requested, includeFiles === true));
  add(PROJECT_RPC.verify, ({ path: requested, kind = 'directory', projectId } = {}) => {
    if (kind !== 'directory' && kind !== 'file') throw new WorkspacePathError('파일 형식이 올바르지 않아.');
    if (projectId === undefined) return { path: requireServerPath(requested, kind) };
    return { path: requireServerProjectPath(projectId, requested, kind, read()) };
  });

  const mobileList = async (projectId: string, showHidden: boolean) => {
    const projects = read();
    if (!projects.some(project => project.id === projectId)) throw new WorkspacePathError('이 서버에 등록되지 않은 프로젝트야.');
    const rows = await listSessions(projects.map(project => ({ ...project, showHidden })), projectId, 100, readVisibility);
    if (!read().some(project => project.id === projectId)) throw new WorkspacePathError('이 서버에 등록되지 않은 프로젝트야.');
    const latest = readVisibility();
    const combined = new Map(rows.map(row => [projectSessionKey(row.adapterId || 'agent-agy', row.conversationId), row]));
    for (const row of options.mobileOnlySessions?.(projectId) ?? []) {
      if (row.projectId !== projectId || row.adapterId !== 'agent-codex') continue;
      const title = getCrewTitle(row.adapterId, row.conversationId);
      combined.set(projectSessionKey(row.adapterId, row.conversationId), { ...row, ...(title ? { title } : {}) });
    }
    return [...combined.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)).flatMap(row => {
      const state = latest[projectSessionKey(row.adapterId || 'agent-agy', row.conversationId)];
      return state === 'removed' || state === 'hidden' && !showHidden ? [] :
        [{ ...row, ...(state === 'hidden' ? { visibility: 'hidden' as const } : {}) }];
    });
  };
  return {
    list: mobileList,
    getInstructions: (id: string) => read().find(project => project.id === id)?.instructions,
    close: sessions.close,
    sessionPath: sessions.path,
    record: (adapterId: string, row: SessionSummary) => sessions.record(read(), adapterId, row),
    async change(projectId: string, adapterId: string, conversationId: string, visibility: 'visible' | 'hidden' | 'removed', active: () => boolean) {
      const entries = await mobileList(projectId, true);
      if (!entries.some(row => row.projectId === projectId && row.adapterId === adapterId && row.conversationId === conversationId)) {
        throw new WorkspacePathError('등록한 프로젝트의 대화만 변경할 수 있어.');
      }
      if (!active()) throw new WorkspacePathError('페어링 세션이 끝났어.');
      changeVisibility({ adapterId, conversationId, visibility });
      return { ok: true };
    },
  };
}

export function requireServerProjectPath(
  projectId: unknown, requested: unknown, kind: ServerPathKind, projects = readServerProjects(),
): string {
  const project = projects.find((entry) => entry.id === projectId);
  if (!project) throw new WorkspacePathError('이 서버에 등록되지 않은 프로젝트야.');
  const root = requireServerPath(project.path, 'directory');
  // A replaced project root pointing elsewhere must not silently move an existing work item.
  if (projectPathKey(root) !== projectPathKey(project.path)) {
    throw new WorkspacePathError('등록한 프로젝트 폴더 위치가 바뀌었어. 새 위치를 다시 등록해.');
  }
  const target = requireServerPath(requested, kind);
  if (!projectPathContains(root, target)) throw new WorkspacePathError('등록한 프로젝트 폴더 밖의 경로야.');
  return target;
}

export function validateWorkspaceRequest(method: string, payload: unknown, projectCatalog?: ProjectEntry[]): unknown {
  if (!/^agent-(?:agy|claude|codex):prompt\.send$/.test(method)) return payload;
  if (!payload || typeof payload !== 'object') throw new WorkspacePathError('잘못된 채팅 요청이야.');
  const req = payload as Record<string, unknown>;
  const cwd = req.projectId !== undefined
    ? requireServerProjectPath(req.projectId, req.cwd, 'directory', projectCatalog)
    : requireServerPath(req.cwd === undefined ? os.homedir() : req.cwd, 'directory');
  const optionalPaths = (value: unknown, kind: ServerPathKind) => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.length > 12) {
      throw new WorkspacePathError(kind === 'directory' ? '추가 작업 폴더는 최대 12개야.' : '첨부 파일은 최대 12개야.');
    }
    return value.map((item) => requireServerPath(item, kind));
  };
  return { ...req, cwd, addDirs: optionalPaths(req.addDirs, 'directory'), images: optionalPaths(req.images, 'file') };
}
