import path from 'node:path';
import { readServerProjects, requireServerPath } from './projects';
import { createArtifactWatchers, readArtifactFile } from '../electron/plugins/pane-artifact';
import { gitError, runGitDiffSnapshot } from '../electron/plugins/pane-git-diff';

type Caller = { webContentsId: number; connectionId?: string; trustedLocal?: boolean };
type Handler = (payload: any, caller: Caller) => unknown;
type Publish = (topic: string, payload: unknown, targetConnectionId?: string) => void;

export const GIT_DIFF_METHODS = ['pane-git-diff:snapshot'] as const;
export const ARTIFACT_METHODS = ['pane-artifact:read-file', 'pane-artifact:watch', 'pane-artifact:unwatch'] as const;

export interface GitDiffRequest { cwd: string; diffBase?: 'working' | 'head'; filePath?: string; hostId?: string }
export interface ArtifactReadRequest { filePath: string; hostId?: string }
export interface ArtifactWatchRequest extends ArtifactReadRequest { watchId: string }
export interface ArtifactUnwatchRequest { watchId: string; hostId?: string }

const SCOPE_ERROR = '서버에 등록된 프로젝트 안의 경로만 사용할 수 있어.';
// Native realpath resolves the actual path casing. Only the Windows drive letter can vary.
function projectPathContains(root: string, target: string): boolean {
  const key = (value: string) => process.platform === 'win32'
    ? value.replace(/^[A-Za-z]:/, (drive) => drive.toUpperCase()) : value;
  const prefix = key(root);
  const canonical = key(target);
  return canonical === prefix || canonical.startsWith(prefix.endsWith(path.sep) ? prefix : prefix + path.sep);
}
function projectScope(canonical: string): string {
  const roots = readServerProjects().flatMap(({ path: projectPath }) => {
    try {
      return [requireServerPath(projectPath, 'directory')];
    } catch {
      return [];
    }
  }).filter((root) => projectPathContains(root, canonical));
  const root = roots.sort((a, b) => b.length - a.length)[0];
  if (!root) throw new Error(SCOPE_ERROR);
  return root;
}

function artifactError(raw: string, error: string) {
  return { ok: false, filePath: raw, fileName: path.basename(raw), dirPath: '', ext: '', error };
}
function safePathError(error: unknown): string {
  return error instanceof Error && error.message === SCOPE_ERROR ? SCOPE_ERROR : '서버에서 해당 경로를 찾을 수 없어.';
}
function validWatchId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
}

export function registerWorkspaceViews(methods: Map<string, Handler>, publish: Publish) {
  const watchersByCaller = new Map<string, ReturnType<typeof createArtifactWatchers>>();
  methods.set(GIT_DIFF_METHODS[0], async (input: GitDiffRequest, caller) => {
    const raw = typeof input?.cwd === 'string' ? input.cwd : '';
    try {
      const cwd = requireServerPath(raw, 'directory');
      const scope = caller.trustedLocal ? undefined : projectScope(cwd);
      return runGitDiffSnapshot(cwd, input.diffBase === 'head' ? 'head' : 'working', input.filePath, async (root) => {
        const canonical = requireServerPath(root, 'directory');
        if (scope && !projectPathContains(scope, canonical)) throw new Error(SCOPE_ERROR);
        return canonical;
      });
    } catch (error) {
      return gitError(raw, safePathError(error));
    }
  });

  methods.set(ARTIFACT_METHODS[0], async (input: ArtifactReadRequest, caller) => {
    const raw = typeof input?.filePath === 'string' ? input.filePath : '';
    try {
      const resolved = requireServerPath(raw, 'file');
      if (!caller.trustedLocal) projectScope(resolved);
      const snapshot = await readArtifactFile(resolved);
      return snapshot.ok || snapshot.tooLarge || snapshot.isBinary || caller.trustedLocal
        ? snapshot : artifactError(raw, '서버 파일을 읽을 수 없어.');
    } catch (error) {
      return artifactError(raw, safePathError(error));
    }
  });

  methods.set(ARTIFACT_METHODS[1], (input: ArtifactWatchRequest, caller) => {
    const id = caller.connectionId;
    if (!id || !validWatchId(input?.watchId)) return false;
    const { watchId, filePath } = input;
    try {
      const resolved = requireServerPath(filePath, 'file');
      if (!caller.trustedLocal) projectScope(resolved);
      let group = watchersByCaller.get(id);
      if (!group) { group = createArtifactWatchers(32); watchersByCaller.set(id, group); }
      return group.watch(watchId, resolved, (unavailable) => publish('pane-artifact:changed', { watchId, unavailable }, id));
    } catch {
      return false;
    }
  });

  methods.set(ARTIFACT_METHODS[2], (input: ArtifactUnwatchRequest, caller) => {
    if (caller.connectionId && validWatchId(input?.watchId)) watchersByCaller.get(caller.connectionId)?.stop(input.watchId);
    return true;
  });

  return {
    closeCaller(id: string) {
      watchersByCaller.get(id)?.dispose();
      watchersByCaller.delete(id);
    },
    dispose() {
      for (const group of watchersByCaller.values()) group.dispose();
      watchersByCaller.clear();
    },
  };
}
