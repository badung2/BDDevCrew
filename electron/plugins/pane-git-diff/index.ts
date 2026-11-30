import { execFile } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import {
  BUILTIN_PLUGIN_IDS,
  type BuiltinPluginPackage,
  type ConfigFieldSchema,
  type HostPluginModule,
  type PluginManifest,
} from '../../../src/kernel/shared/types';

export interface GitDiffFile {
  status: string;
  path: string;
}

export interface GitDiffSnapshot {
  ok: boolean;
  cwd: string;
  branch: string;
  files: GitDiffFile[];
  diffText: string;
  error?: string;
}

export const paneGitDiffConfigSchema: readonly ConfigFieldSchema[] = [
  {
    key: 'gitDiffBase',
    label: 'Git Diff 비교 기준',
    description: '워킹 트리 변경분만 볼지 HEAD 대비 전체 변경을 볼지 선택합니다.',
    group: 'Git Diff',
    type: 'segmented',
    defaultValue: 'working',
    options: [
      { value: 'working', label: '워킹 트리' },
      { value: 'head', label: 'HEAD 전체' },
    ],
    keywords: ['git', 'diff', 'head', '워킹 트리', '비교'],
  },
];

export const paneGitDiffManifest: PluginManifest = {
  id: BUILTIN_PLUGIN_IDS.PANE_GIT_DIFF,
  name: 'Git Diff 뷰어',
  version: '1.0.0',
  apiVersion: '^1.0.0',
  description: '작업 호스트 Git 저장소의 변경 파일 목록과 Unified Diff를 표시하는 독립 패인',
  layer: 'app',
  category: 'pane',
  icon: 'GitCompareArrows',
  impactClass: 'instant',
  defaultEnabled: true,
  entry: {
    host: './electron/plugins/pane-git-diff/index.ts',
    client: './src/plugins/pane-git-diff/index.tsx',
  },
  capabilities: ['process:spawn', 'fs:read'],
  configSchema: paneGitDiffConfigSchema,
  contributes: {
    slots: ['pane.type', 'sidebar.section', 'settings.section'],
    paneTypes: [{ type: 'diff', label: 'Git Diff', icon: 'GitCompareArrows' }],
    commands: [{ id: 'pane-git-diff:new-tab', title: 'Git Diff 탭 열기', defaultShortcut: 'Mod+Shift+G' }],
  },
};

const exec = promisify(execFile);
const MAX_GIT_OUTPUT = 2 * 1024 * 1024;

export function gitError(cwd: string, error: string): GitDiffSnapshot {
  return { ok: false, cwd, branch: '', files: [], diffText: '', error };
}

/** Invoked only after the daemon checks the requested working directory. */
export async function runGitDiffSnapshot(
  cwd: string, diffBase: 'working' | 'head', filePath: unknown,
  verifyRepoRoot: (root: string) => Promise<string>,
): Promise<GitDiffSnapshot> {
  const filterOverrides: string[] = [];
  const git = async (dir: string, args: string[]) => (await exec('git', [
    '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
    '-c', 'submodule.recurse=false', ...filterOverrides, ...args,
  ], { cwd: dir, maxBuffer: MAX_GIT_OUTPUT, timeout: 10_000, windowsHide: true })).stdout;
  let root: string;
  try {
    root = await verifyRepoRoot((await git(cwd, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, ''));
  } catch {
    return gitError(cwd, '접근 가능한 Git 저장소가 아니야. 저장소 경로와 Git 설치를 확인해 줘.');
  }

  try {
    // Git status/diff can run clean filters configured by a repository. This viewer
    // reads source; it must not execute external Git conversion programs.
    const filters = await git(root, ['config', '--null', '--name-only', '--get-regexp', '^filter[.].*[.](clean|process|required)$'])
      .catch((error) => { if (error?.code === 1) return ''; throw error; });
    for (const key of new Set(filters.split('\0').filter(Boolean))) {
      filterOverrides.push('-c', key + (key.endsWith('.required') ? '=false' : '='));
    }
    const [branch, rawStatus] = await Promise.all([
      git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => git(root, ['rev-parse', '--short', 'HEAD'])),
      git(root, ['status', '--porcelain=v1', '-z', '--ignore-submodules=dirty']),
    ]);
    const entries = rawStatus.split('\0');
    const files: GitDiffFile[] = [];
    const renameSources = new Map<string, string>();
    for (let index = 0; index < entries.length - 1; index++) {
      const row = entries[index];
      const status = row.slice(0, 2).trim();
      const relative = row.slice(3);
      if (/[RC]/.test(status)) renameSources.set(relative, entries[++index]);
      files.push({ status, path: relative });
    }

    const repoSubdir = path.relative(root, cwd).split(path.sep).join('/');
    const visible = repoSubdir ? files.filter((file) => file.path.startsWith(repoSubdir + '/')) : files;
    if (filePath !== undefined && (typeof filePath !== 'string' || !visible.some((file) => file.path === filePath))) {
      return gitError(cwd, '선택한 파일이 작업 폴더의 변경 목록에 없어.');
    }
    const diffArgs = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty'];
    if (diffBase === 'head') {
      try {
        await git(root, ['rev-parse', '--verify', 'HEAD']);
        diffArgs.push('HEAD');
      } catch {
        // An unborn branch has no HEAD; cached diff compares against the empty tree.
        diffArgs.push('--cached');
      }
    }
    diffArgs.push('--');
    if (typeof filePath === 'string') {
      diffArgs.push(filePath);
      const source = renameSources.get(filePath);
      if (source && (!repoSubdir || source.startsWith(repoSubdir + '/'))) diffArgs.push(source);
    } else if (repoSubdir) diffArgs.push(repoSubdir + '/');
    const diffText = await git(root, diffArgs);
    const result: GitDiffSnapshot = { ok: true, cwd, branch: branch.trim(), files: visible, diffText };
    if (Buffer.byteLength(JSON.stringify(result)) > 5_000_000) return gitError(cwd, 'Git 변경 출력이 전송 가능한 크기를 넘었어.');
    return result;
  } catch {
    return gitError(cwd, 'Git 변경 조회에 실패했어. 저장소 상태나 출력 크기를 확인해 줘.');
  }
}

export const paneGitDiffHost: HostPluginModule = {
  activate(ctx) {
    ctx.rpc.handle<{ cwd: string; filePath?: string }, GitDiffSnapshot>(
      'pane-git-diff:snapshot',
      async ({ cwd, filePath }) => {
        const diffBase = ctx.config.getKey('gitDiffBase') === 'head' ? 'head' : 'working';
        try {
          const canonical = await fs.realpath(cwd);
          if (!(await fs.stat(canonical)).isDirectory()) return gitError(cwd, '작업 폴더를 확인해 줘.');
          return runGitDiffSnapshot(canonical, diffBase, filePath, fs.realpath);
        } catch {
          return gitError(cwd, '작업 폴더를 확인해 줘.');
        }
      }
    );
  },
};

export const paneGitDiffHostPackage: BuiltinPluginPackage = {
  manifest: paneGitDiffManifest,
  host: paneGitDiffHost,
};
