import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export interface WorktreeInfo {
  repoRoot: string
  worktreePath: string
  branch: string
  baseCommit: string
  nodeModulesLinked: boolean
}

export interface WorktreeDiffResult {
  ok: boolean
  changedFiles: string[]
  stat: string
  diff: string
  truncated: boolean
  error?: string
}

export interface WorktreeMergeResult {
  ok: boolean
  mergedFiles: string[]
  conflicts: string[]
  skippedEmpty?: boolean
  error?: string
}

const names = (value: Buffer) => value.toString('utf8').split('\0').filter(Boolean)
const message = (error: unknown) => error instanceof Error ? error.message : String(error)

function git(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, limit = 64 * 1024 * 1024) {
  return new Promise<{ stdout: Buffer; stderr: string; overflow: boolean }>((resolve, reject) => {
    const env = { ...process.env, LC_ALL: 'C', ...extraEnv }
    execFile('git', args, { cwd, windowsHide: true, env, encoding: 'buffer', maxBuffer: limit }, (error, stdout, stderr) => {
      const diagnostics = stderr.toString('utf8')
      const overflow = error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      if (error && !(overflow && limit < 64 * 1024 * 1024)) {
        reject(new Error(diagnostics.trim() || error.message))
      } else {
        resolve({ stdout, stderr: diagnostics, overflow })
      }
    })
  })
}

export async function resolveGitRepoRoot(cwd: string): Promise<string | null> {
  try {
    return fs.realpathSync((await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.toString().replace(/\r?\n$/, ''))
  } catch {
    return null
  }
}

function worktreeParent(repoRoot: string) {
  const hash = createHash('sha256').update(repoRoot).digest('hex').slice(0, 8)
  return path.join(path.dirname(repoRoot), '.bddevcrew-worktrees', path.basename(repoRoot) + '-' + hash)
}

function ensurePlainDirectory(directory: string) {
  try { fs.mkdirSync(directory) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('Not a plain directory: ' + directory)
}

export async function createWorktree(repoRoot: string, tag: string): Promise<WorktreeInfo> {
  repoRoot = fs.realpathSync.native(repoRoot)
  if (path.dirname(repoRoot) === repoRoot) throw new Error('Cannot isolate a filesystem-root repository')
  const baseCommit = (await git(repoRoot, ['rev-parse', '--verify', 'HEAD'])).stdout.toString().trim()
  const safeTag = tag.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 48) || 'task'
  const leaf = safeTag + '-' + randomBytes(5).toString('hex')
  const parent = worktreeParent(repoRoot)
  ensurePlainDirectory(path.dirname(parent))
  ensurePlainDirectory(parent)
  const worktreePath = path.join(parent, leaf)
  const branch = 'crew/' + leaf
  await git(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, baseCommit])
  let nodeModulesLinked = false
  try {
    const source = path.join(repoRoot, 'node_modules')
    if (fs.statSync(source).isDirectory()) {
      fs.symlinkSync(source, path.join(worktreePath, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
      nodeModulesLinked = true
    }
  } catch { /* Dependencies can be installed separately if linking fails. */ }
  return { repoRoot, worktreePath, branch, baseCommit, nodeModulesLinked }
}

function dependencyExclusion(cwd: string): string[] {
  return fs.lstatSync(path.join(cwd, 'node_modules'), { throwIfNoEntry: false })?.isSymbolicLink()
    ? [':(top,literal,exclude)node_modules'] : []
}

async function stageSnapshot(cwd: string, exclude: string[], env: NodeJS.ProcessEnv = {}) {
  if (!exclude.length) {
    await git(cwd, ['add', '-A'], env)
    return
  }
  // Git for Windows may still report an ignored junction with an exclude pathspec in git add.
  const { stdout } = await git(cwd, ['ls-files', '-m', '-o', '--exclude-standard', '-z', '--', ...exclude], env)
  if (!stdout.length) return
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-pathspec-'))
  try {
    const file = path.join(scratch, 'paths')
    fs.writeFileSync(file, stdout)
    await git(cwd, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=' + file, '--pathspec-file-nul'], env)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

export async function inspectWorktree(
  info: Pick<WorktreeInfo, 'repoRoot' | 'worktreePath' | 'baseCommit'> & { branch?: string },
  maxDiffBytes = 32768,
): Promise<WorktreeDiffResult> {
  let scratch: string | undefined
  try {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-index-'))
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') }
    const cwd = info.worktreePath
    await git(cwd, ['read-tree', 'HEAD'], env)
    const exclude = dependencyExclusion(cwd)
    await stageSnapshot(cwd, exclude, env)
    const args = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames']
    const compare = [info.baseCommit, '--', ...exclude]
    // Inspect the working snapshot and the real staged delta independently: either
    // can contain edits that the other has reverted.
    const stagedCompare = ['HEAD', '--', ...exclude]
    const stagedFiles = names((await git(cwd, [...args, '--name-only', '-z', ...stagedCompare])).stdout)
    const workingFiles = names((await git(cwd, [...args, '--name-only', '-z', ...compare], env)).stdout)
    const changedFiles = [...new Set([...workingFiles, ...stagedFiles])].sort()
    const stat = (await git(cwd, [...args, '--stat', ...compare], env)).stdout.toString() +
      (stagedFiles.length ? 'Staged changes (relative to HEAD):\n' +
        (await git(cwd, [...args, '--stat', ...stagedCompare])).stdout.toString() : '')
    const cap = Math.min(64 * 1024 * 1024 - 1, Number.isFinite(maxDiffBytes) ? Math.max(0, Math.floor(maxDiffBytes)) : 32768)
    const limit = Math.max(65536, cap + 1)
    const stagedDiff = stagedFiles.length ? await git(cwd, [...args, ...stagedCompare], {}, limit) : undefined
    const workingDiff = await git(cwd, [...args, ...compare], env, limit)
    const stdout = Buffer.concat(stagedDiff ? [stagedDiff.stdout, workingDiff.stdout] : [workingDiff.stdout])
    const truncated = !!stagedDiff?.overflow || workingDiff.overflow || stdout.length > cap
    // Streaming decode drops an incomplete UTF-8 code point at the truncation boundary.
    const diff = new TextDecoder('utf-8', { ignoreBOM: true }).decode(stdout.subarray(0, cap), { stream: truncated })
    return { ok: true, changedFiles, stat, diff, truncated }
  } catch (error) {
    return { ok: false, changedFiles: [], stat: '', diff: '', truncated: false, error: message(error) }
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true })
  }
}

function affectedPaths(files: string[], diagnostics: string) {
  const lines = diagnostics.split(/\r?\n/).filter(line => !line.endsWith(' cleanly.'))
  const identified = files.filter(file => lines.some(line =>
    line.includes("'" + file + "'") || line.startsWith('error: ' + file + ':') ||
    line.startsWith('error: patch failed: ' + file + ':')))
  return identified
}

// Serialize preflight and apply for concurrent requests to this module on the same repo.
const mergeTails = new Map<string, Promise<unknown>>()

export async function mergeWorktree(info: WorktreeInfo): Promise<WorktreeMergeResult> {
  let key: string
  try { key = fs.realpathSync(info.repoRoot) } catch (error) {
    return { ok: false, mergedFiles: [], conflicts: [], error: message(error) }
  }
  const result = (mergeTails.get(key) ?? Promise.resolve()).then(() => mergeSnapshot(info))
  mergeTails.set(key, result)
  try { return await result } finally {
    if (mergeTails.get(key) === result) mergeTails.delete(key)
  }
}

async function stagedOnlyPaths(cwd: string, exclude: string[], alreadyStaged: string[]): Promise<string[]> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-stage-'))
  try {
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') }
    await git(cwd, ['read-tree', 'HEAD'], env)
    await stageSnapshot(cwd, exclude, env)
    const working = new Set(names((await git(cwd, ['diff', '--cached', '--name-only', '--no-renames', '-z', 'HEAD', '--'], env)).stdout))
    return alreadyStaged.filter(file => !working.has(file))
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

async function mergeSnapshot(info: WorktreeInfo): Promise<WorktreeMergeResult> {
  let scratch: string | undefined
  let changedFiles: string[] = []
  try {
    const cwd = info.worktreePath
    const leaf = managedLeaf(info.branch)
    const head = (await git(cwd, ['symbolic-ref', '--quiet', 'HEAD'])).stdout.toString().trim()
    if (head !== 'refs/heads/' + info.branch) throw new Error('Worktree is not on its managed branch')
    const dependencyExclude = dependencyExclusion(cwd)
    const exclude = [...dependencyExclude]
    const alreadyStaged = names((await git(cwd, ['diff', '--cached', '--name-only', '--no-renames', '-z', '--', ...exclude])).stdout)
    if (alreadyStaged.length) {
      // Keep staged edits where adding the working copy would erase the entire delta.
      const stagedOnly = await stagedOnlyPaths(cwd, exclude, alreadyStaged)
      exclude.push(...stagedOnly.map(file => ':(top,literal,exclude)' + file))
    }
    await stageSnapshot(cwd, exclude)
    // Excluding the link from git add does not remove already staged entries.
    if (dependencyExclude.length) await git(cwd, ['reset', '-q', 'HEAD', '--', ':(top,literal)node_modules'])
    const staged = names((await git(cwd, ['diff', '--cached', '--name-only', '-z', '--'])).stdout)
    if (staged.length) {
      await git(cwd, ['-c', 'core.hooksPath=' + os.devNull, 'commit', '--no-verify', '--no-gpg-sign', '-m', 'crew(' + leaf.slice(0, -11) + '): worktree snapshot'], {
        GIT_AUTHOR_NAME: 'BDDevCrew', GIT_AUTHOR_EMAIL: 'crew@bddevcrew.invalid',
        GIT_COMMITTER_NAME: 'BDDevCrew', GIT_COMMITTER_EMAIL: 'crew@bddevcrew.invalid',
      })
    }
    const refs = [info.baseCommit, 'refs/heads/' + info.branch, '--', ...dependencyExclude]
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames']
    changedFiles = names((await git(cwd, [...args, '--name-only', '-z', ...refs])).stdout)
    if (!changedFiles.length) return { ok: true, mergedFiles: [], conflicts: [], skippedEmpty: true }
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-patch-'))
    const patch = path.join(scratch, 'snapshot.patch')
    await git(cwd, [...args, '--binary', '--src-prefix=a/', '--dst-prefix=b/', '--output=' + patch, ...refs])
    const check = await git(info.repoRoot, ['apply', '--check', '--3way', '--', patch])
    // Some Git versions report a three-way conflict in stderr without failing --check.
    if (/with conflicts|^U /m.test(check.stderr)) throw new Error(check.stderr.trim())
    // Git's three-way apply can write conflict stages before returning failure.
    // Do it against a private index only, then publish the resolved delta using
    // ordinary --index apply (no conflict-writing fallback and no --reject).
    const root = info.repoRoot
    const index = (await git(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).stdout.toString().replace(/\r?\n$/, '')
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') }
    fs.copyFileSync(index, env.GIT_INDEX_FILE)
    const before = (await git(root, ['write-tree'], env)).stdout.toString().trim()
    await git(root, ['apply', '--cached', '--3way', '--', patch], env)
    const after = (await git(root, ['write-tree'], env)).stdout.toString().trim()
    if (before !== after) {
      const resolved = path.join(scratch, 'resolved.patch')
      await git(root, [...args, '--binary', '--src-prefix=a/', '--dst-prefix=b/', '--output=' + resolved, before, after, '--'])
      await git(root, ['apply', '--index', '--', resolved])
    }
    return { ok: true, mergedFiles: changedFiles, conflicts: [] }
  } catch (error) {
    const text = message(error)
    return { ok: false, mergedFiles: [], conflicts: affectedPaths(changedFiles, text), error: text }
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true })
  }
}

function managedLeaf(branch: string) {
  if (!/^crew\/[a-zA-Z0-9_-]+-[a-f0-9]{10}$/.test(branch)) throw new Error('Not a managed worktree branch')
  return branch.slice(5)
}

export async function removeWorktree(info: Pick<WorktreeInfo, 'repoRoot' | 'worktreePath' | 'branch'>): Promise<{ ok: boolean; error?: string }> {
  try {
    const root = fs.realpathSync(info.repoRoot)
    const parent = worktreeParent(root)
    const directory = path.join(parent, managedLeaf(info.branch))
    if (path.resolve(info.worktreePath) !== directory || !fs.lstatSync(parent).isDirectory() || !fs.lstatSync(path.dirname(parent)).isDirectory()) {
      throw new Error('Not a managed worktree path')
    }
    const entry = fs.lstatSync(directory, { throwIfNoEntry: false })
    if (entry && !entry.isDirectory()) throw new Error('Worktree path is not a plain directory')
    const listing = (await git(root, ['worktree', 'list', '--porcelain', '-z'])).stdout.toString()
    const registered = listing.split('\0\0').some(record => {
      const [first, ...fields] = record.split('\0')
      return first.startsWith('worktree ') && path.resolve(first.slice(9)) === directory &&
        (fields.includes('branch refs/heads/' + info.branch) || fields.includes('detached'))
    })
    if (entry && !registered) throw new Error('Directory is not registered as the managed worktree')
    if (entry) {
      const link = path.join(directory, 'node_modules')
      if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link)
    }
    try {
      await git(root, ['worktree', 'remove', '--force', '--', directory])
    } catch {
      await git(root, ['worktree', 'prune'])
      fs.rmSync(directory, { recursive: true, force: true })
      await git(root, ['worktree', 'prune', '--expire=now'])
    }
    await git(root, ['branch', '-D', '--', info.branch])
    return { ok: true }
  } catch (error) {
    return { ok: false, error: message(error) }
  }
}
