import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  FILE_EXPLORER_RPC as RPC, FILE_EXPLORER_MAX_IMAGE_BYTES, FILE_EXPLORER_MAX_TEXT_BYTES,
  type FileExplorerEntry, type FileExplorerListing, type FileExplorerRead,
  type FileExplorerRequest, type FileExplorerWriteRequest, type FileExplorerWriteResult,
} from '../src/shared/fileExplorerProtocol';
import type { ProjectEntry } from '../src/shared/projectProtocol';
import { readServerProjects, requireServerProjectPath, WorkspacePathError } from './projects';

const MAX_LISTED = 500;
const MAX_SCANNED = 2500;
const INVALID_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u;
const RESERVED_WINDOWS = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const BLOCKED_NAME = /^(?:\.git|\.ssh|\.aws|\.npmrc|\.pypirc|\.netrc|\.bddevcrew|\.codex|\.claude|\.gemini)$/i;
const BLOCKED_ENV = /^\.env(?:$|\.(?!example$|sample$|template$))/i;
const TEXT_EXTS = new Set(('txt md markdown rst asciidoc adoc csv tsv json jsonc jsonl ndjson js jsx mjs cjs ts tsx mts cts css scss sass less ' +
  'html htm xml xsd xsl xslt svg xhtml vue svelte astro py pyw rb php inc asp aspx cshtml java kt kts c h cpp cxx cc hpp ' +
  'rs go cs fs fsx swift dart sql prisma graphql gql proto toml ini yaml yml conf config properties cfg gradle ' +
  'gitignore editorconfig gitattributes gitmodules dockerignore txt log env.example example sln csproj vbproj lock').split(' '));
const TEXT_NAMES = new Set(['readme', 'license', 'copying', 'notice', 'changelog', 'makefile', 'gnumakefile', 'dockerfile', 'gemfile', 'procfile']);
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.avif': 'image/avif', '.ico': 'image/x-icon',
};
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const error = (message: string) => new WorkspacePathError(message);
const wrongType = () => error('탐색기에서 열 수 없는 파일 형식이야.');
export class FileExplorerConflictError extends WorkspacePathError {}
const conflict = () => new FileExplorerConflictError('파일이 외부에서 변경되었습니다. 다시 열고 변경 내용을 확인해 주세요.');
const safeName = (name: string) => name.length <= 255 && name !== '' && name !== '.' && name !== '..' &&
  !/[\\/:*?"<>|\x00-\x1f]/u.test(name) && !/[. ]$/u.test(name) &&  !RESERVED_WINDOWS.test(name) && !BLOCKED_NAME.test(name) && !BLOCKED_ENV.test(name);
const relativeParts = (value: unknown) => {
  if (value === undefined || value === '') return [];
  if (typeof value !== 'string' || value.length > 2048) throw error('프로젝트 내부의 파일 경로가 필요해.');
  const parts = value.split('/');
  if (parts.length > 64 || parts.some((name) => !safeName(name))) throw error('프로젝트 내부의 파일 경로가 필요해.');
  return parts;
};

function kindFor(filename: string, info: fs.Stats): 'image' | 'text' | null {
  if (!info.isFile() || info.nlink !== 1 || (process.platform !== 'win32' && (info.mode & 0o111) !== 0)) return null;
  const leaf = path.basename(filename).toLowerCase();
  const ext = path.extname(leaf);
  if (Object.hasOwn(IMAGE_MIME, ext)) return info.size <= FILE_EXPLORER_MAX_IMAGE_BYTES ? 'image' : null;
  if (info.size > FILE_EXPLORER_MAX_TEXT_BYTES) return null;
  return TEXT_EXTS.has(ext.slice(1)) ||
    (leaf.startsWith('.') && TEXT_EXTS.has(leaf.slice(1))) || TEXT_NAMES.has(leaf) || leaf.startsWith('dockerfile.')
    ? 'text' : null;
}

function sameFile(a: fs.Stats, b: fs.Stats) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.nlink === b.nlink &&
    a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function locate(request: FileExplorerRequest | undefined, projects: ProjectEntry[], kind: 'file' | 'directory') {
  const project = projects.find((entry) => request?.projectId === entry.id);
  if (!project) throw error('이 호스트에 등록되지 않은 프로젝트야.');
  const parts = relativeParts(request?.path);
  if (kind === 'file' && !parts.length) throw wrongType();
  const root = requireServerProjectPath(project.id, project.path, 'directory', projects);
  let cursor = root;
  for (const [i, leaf] of parts.entries()) {
    cursor = path.join(cursor, leaf);
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) throw error('프로젝트에 이 파일 또는 폴더가 없습니다.');
    if (stat.isSymbolicLink()) throw error('탐색기는 심볼릭 링크와 정션을 열지 않습니다.');
    if (!(i === parts.length - 1 && kind === 'file' ? stat.isFile() : stat.isDirectory())) throw wrongType();
  }
  const resolved = fs.realpathSync.native(cursor);
  // Reject aliases/junctions even when the actual target would remain inside the project.
  if (path.relative(cursor, resolved) !== '' || !isInside(root, resolved)) throw error('등록한 프로젝트 폴더 밖의 경로야.');
  return { root, fullPath: resolved, relPath: parts.join('/') };
}

function isInside(root: string, target: string) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function openBounded(request: FileExplorerRequest, projects: ProjectEntry[]) {
  const file = locate(request, projects, 'file');
  const expected = fs.lstatSync(file.fullPath);
  const kind = kindFor(file.fullPath, expected);
  if (!kind) throw wrongType();
  const max = kind === 'text' ? FILE_EXPLORER_MAX_TEXT_BYTES : FILE_EXPLORER_MAX_IMAGE_BYTES;
  const fd = fs.openSync(file.fullPath, fs.constants.O_RDONLY |
    (process.platform === 'win32' ? 0 : (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)));
  try {
    const info = fs.fstatSync(fd);
    if (!sameFile(expected, info) || !info.isFile() || info.size > max) throw conflict();
    const initialPath = locate(request, projects, 'file').fullPath;
    if (path.relative(initialPath, file.fullPath) !== '' || !sameFile(fs.statSync(initialPath), info)) throw conflict();
    const bytes = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) throw conflict();
      offset += read;
    }
    if (!sameFile(info, fs.fstatSync(fd))) throw conflict();
    return { ...file, kind, bytes, info };
  } finally { fs.closeSync(fd); }
}

function decode(bytes: Buffer) {
  const hasBOM = bytes.subarray(0, BOM.length).equals(BOM);
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(hasBOM ? bytes.subarray(BOM.length) : bytes); }
  catch { throw error('UTF-8 텍스트만 열 수 있습니다.'); }
  if (INVALID_TEXT.test(text)) throw error('바이너리 파일은 열 수 없습니다.');
  return { text, hasBOM };
}

function hasRasterHeader(ext: string, bytes: Buffer) {
  if (bytes.length < 12) return false;
  const head = bytes.toString('ascii', 0, 12);
  switch (ext) {
    case '.png': return bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      bytes.toString('ascii', 12, 16) === 'IHDR';
    case '.jpg':
    case '.jpeg': return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    case '.gif': return head.startsWith('GIF87a') || head.startsWith('GIF89a');
    case '.webp': return head.startsWith('RIFF') && head.endsWith('WEBP');
    case '.bmp': return head.startsWith('BM');
    case '.avif': return head.slice(4, 8) === 'ftyp' && (head.endsWith('avif') || head.endsWith('avis'));
    case '.ico': return bytes.readUInt32LE(0) === 65536 && bytes.readUInt16LE(4) > 0;
    default: return false;
  }
}

const revision = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const friendly = <T>(fn: () => T): T => {
  try { return fn(); }
  catch (cause) {
    if (cause instanceof WorkspacePathError) throw cause;
    switch ((cause as NodeJS.ErrnoException)?.code) {
      case 'EACCES':
      case 'EPERM': throw error('이 파일 또는 폴더에 접근할 권한이 없습니다.');
      case 'ENOENT':
      case 'ENOTDIR': throw error('프로젝트에 이 파일 또는 폴더가 없습니다.');
      case 'EBUSY': throw error('다른 프로그램에서 이 파일을 사용하고 있습니다.');
      default: throw error('파일 탐색기 요청을 처리하지 못했습니다.');
    }
  }
};

type Handler = (request?: any) => unknown;
export function registerFileExplorer(add: (method: string, handler: Handler) => unknown, catalog = readServerProjects) {
  add(RPC.list, (request: FileExplorerRequest | undefined): FileExplorerListing => friendly(() => {
    const folder = locate(request, catalog(), 'directory');
    const dir = fs.opendirSync(folder.fullPath);
    const entries: FileExplorerEntry[] = [];
    try {
      for (let scan = 0; scan < MAX_SCANNED; scan++) {
        const entry = dir.readSync();
        if (!entry) {
          return { path: folder.relPath, entries: sortEntries(entries), truncated: false };
        }
        if (!safeName(entry.name) || entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) continue;
        const relPath = folder.relPath ? folder.relPath + '/' + entry.name : entry.name;
        if (entry.isDirectory()) {
          entries.push({ name: entry.name, path: relPath, kind: 'directory', openable: true });
        } else {
          const filePath = path.join(folder.fullPath, entry.name);
          const info = fs.lstatSync(filePath, { throwIfNoEntry: false });
          if (!info?.isFile() || info.nlink !== 1) continue;
          entries.push({ name: entry.name, path: relPath, kind: 'file', size: info.size, openable: kindFor(filePath, info) !== null });
        }
        if (entries.length >= MAX_LISTED) break;
      }
      return { path: folder.relPath, entries: sortEntries(entries), truncated: true };
    } finally { dir.closeSync(); }
  }));

  add(RPC.read, (request: FileExplorerRequest): FileExplorerRead => friendly(() => {
    const file = openBounded(request, catalog());
    if (file.kind === 'image') {
      const ext = path.extname(file.fullPath).toLowerCase();
      if (!hasRasterHeader(ext, file.bytes)) throw error('이미지 파일 형식이 확장자와 맞지 않습니다.');
      return { kind: 'image', path: file.relPath, dataUrl: 'data:' + IMAGE_MIME[ext] + ';base64,' + file.bytes.toString('base64') };
    }
    return { kind: 'text', path: file.relPath, text: decode(file.bytes).text, revision: revision(file.bytes) };
  }));

  add(RPC.write, (request: FileExplorerWriteRequest): FileExplorerWriteResult => friendly(() => {
    const text = request?.text;
    if (typeof text !== 'string' || INVALID_TEXT.test(text) || Buffer.byteLength(text, 'utf8') > FILE_EXPLORER_MAX_TEXT_BYTES) {
      throw error('192 KiB 이하의 UTF-8 텍스트만 저장할 수 있습니다.');
    }
    if (typeof request.revision !== 'string' || !/^[a-f0-9]{64}$/.test(request.revision)) throw conflict();
    const file = openBounded(request, catalog());
    if (file.kind !== 'text') throw wrongType();
    if (request.revision !== revision(file.bytes)) throw conflict();
    const baseline = decode(file.bytes);
    const lineEndings = baseline.text.includes('\r\n') && !/(?<!\r)\n/.test(baseline.text);
    const normalized = lineEndings ? text.replace(/\r?\n/g, '\r\n') : text;
    const content = Buffer.from(normalized, 'utf8');
    // Do not silently replace malformed JS Unicode sequences during UTF-8 save.
    if (normalized !== content.toString('utf8')) throw error('올바르지 않은 유니코드 문자가 있습니다.');
    const bytes = baseline.hasBOM ? Buffer.concat([BOM, content]) : content;
    if (bytes.length > FILE_EXPLORER_MAX_TEXT_BYTES) throw error('192 KiB 이하의 UTF-8 텍스트만 저장할 수 있습니다.');
    if (bytes.equals(file.bytes)) return { revision: request.revision };
    const temp = path.join(path.dirname(file.fullPath), '.bddevcrew-edit-' + randomUUID() + '.tmp');
    let created = false;
    try {
      const fd = fs.openSync(temp, 'wx', file.info.mode & 0o666);
      created = true;
      try {
        fs.writeFileSync(fd, bytes);
        if (process.platform !== 'win32') fs.fchmodSync(fd, file.info.mode & 0o666);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      const current = openBounded(request, catalog());
      if (path.relative(current.fullPath, file.fullPath) !== '' || !sameFile(current.info, file.info) ||
          revision(current.bytes) !== request.revision) throw conflict();
      fs.renameSync(temp, file.fullPath);
      created = false;
      return { revision: revision(bytes) };
    } finally {
      if (created) { try { fs.unlinkSync(temp); } catch { /* atomic write failed */ } }
    }
  }));
}

function sortEntries(entries: FileExplorerEntry[]) {
  return entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') ||
    a.name.localeCompare(b.name, undefined, { numeric: true }));
}
