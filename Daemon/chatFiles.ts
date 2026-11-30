import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { crewProfile } from './profile';
import {
  CHAT_REMOTE_FILES as RPC, CHAT_UPLOAD_CHUNK_BYTES, MAX_CHAT_UPLOAD_BYTES,
  type MentionFileEntry,
} from '../src/shared/chatRemoteFiles';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const SKIP = new Set(['.git', 'node_modules', 'dist', 'dist-electron', 'target', 'venv', '__pycache__']);
const INCOMPLETE_TTL = 15 * 60_000;
const READY_TTL = 72 * 60 * 60_000;
const TOTAL_CAP = 256 * 1024 * 1024;
const SLOT_CAP = 256;
const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.avif': 'image/avif',
};

export async function chatFilePath(raw: unknown, kind: 'directory' | 'file') {
  if (typeof raw !== 'string' || raw.length > 4096 || /[\x00-\x1f]/u.test(raw) ||
      !path.isAbsolute(raw) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(raw))) {
    throw new Error('서버의 절대 경로가 필요해.');
  }
  const resolved = await fs.promises.realpath(raw);
  if (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(resolved)) {
    throw new Error('지원하지 않는 서버 경로야.');
  }
  const info = await fs.promises.stat(resolved);
  if (!(kind === 'directory' ? info.isDirectory() : info.isFile())) {
    throw new Error('서버에 해당 파일 또는 폴더가 없어.');
  }
  return resolved;
}

async function searchFiles(payload: any): Promise<MentionFileEntry[]> {
  const root = await chatFilePath(payload?.cwd || os.homedir(), 'directory');
  const isHome = root === await fs.promises.realpath(os.homedir()).catch(() => os.homedir());
  const depthLimit = isHome ? 2 : 6;
  const limit = Number.isFinite(payload?.limit) ? Math.max(1, Math.min(40, Math.floor(payload.limit))) : 16;
  const query = typeof payload?.query === 'string' ? payload.query.slice(0, 256).trim().toLowerCase() : '';
  const queue = [{ dir: root, relative: '', depth: 0 }];
  const matches: MentionFileEntry[] = [];
  let scanned = 0;
  while (queue.length && scanned < 5000) {
    const next = queue.shift()!;
    const resolved = await fs.promises.realpath(next.dir).catch(() => null);
    if (!resolved) continue;
    const withinRoot = path.relative(root, resolved);
    if (withinRoot === '..' || withinRoot.startsWith('..' + path.sep) || path.isAbsolute(withinRoot)) continue;
    const dir = await fs.promises.opendir(resolved).catch(() => null);
    if (!dir) continue;
    for await (const entry of dir) {
      if (++scanned > 5000) break;
      if (entry.name.startsWith('.') || SKIP.has(entry.name) || (!entry.isFile() && !entry.isDirectory())) continue;
      const isDir = entry.isDirectory();
      const relPath = next.relative ? next.relative + '/' + entry.name : entry.name;
      const fullPath = path.join(next.dir, entry.name);
      if (fullPath.length > 4096) continue;
      if (isDir && next.depth + 1 < depthLimit) queue.push({ dir: fullPath, relative: relPath, depth: next.depth + 1 });
      if (!query || relPath.toLowerCase().includes(query)) {
        matches.push({ name: entry.name, relPath, fullPath, isDir });
      }
    }
  }
  const rank = (item: MentionFileEntry) => query && item.name.toLowerCase().startsWith(query) ? 0 : 1;
  return matches.sort((a, b) => rank(a) - rank(b) || +b.isDir - +a.isDir ||
    a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath)).slice(0, limit);
}

function safeName(raw: unknown) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 240) throw new Error('파일 이름이 올바르지 않아.');
  const cleaned = raw.normalize('NFC').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  const ext = path.extname(cleaned);
  const suffix = ext.length <= 12 ? ext : '';
  const stem = suffix ? cleaned.slice(0, -suffix.length) : cleaned;
  const name = ([...stem].slice(0, 60 - suffix.length).join('') + suffix).replace(/[. ]+$/g, '');
  return !name || /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:\.|$)/i.test(name) ? 'attachment-' + name : name;
}

type Caller = { connectionId: string };
type Handler = (payload: any, caller: Caller) => unknown;
type Transfer = { owner: string; folder: string; name: string; received: number; size: number; seen: number };
export function registerFiles(add: (method: string, handler: Handler) => unknown, root = path.join(crewProfile, 'chat-uploads')) {
  const transfers = new Map<string, Transfer>();
  const completed = new Map<string, { owner: string; folder: string }>();
  let searches = 0;
  let previews = 0;
  const staging = (entry: Transfer) => path.join(entry.folder, 'data.part');
  const lookup = (id: unknown, caller: Caller) => {
    const entry = typeof id === 'string' && UUID.test(id) && transfers.get(id);
    if (!entry || entry.owner !== caller.connectionId) throw new Error('첨부 업로드가 없거나 만료됐어.');
    return entry;
  };

  // Periodically expire incomplete writes and committed attachments. Committed files remain
  // usable across daemon restarts for queued turns and recent conversation previews.
  const sweep = () => {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(root).isDirectory()) throw new Error('첨부 저장 폴더가 올바르지 않아.');
    const now = Date.now();
    let bytes = 0;
    let slots = 0;
    for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || !UUID.test(ent.name)) continue;
      const folder = path.join(root, ent.name);
      const active = transfers.get(ent.name);
      if (active) {
        if (now - active.seen < INCOMPLETE_TTL) { bytes += active.size; slots++; continue; }
        fs.rmSync(folder, { recursive: true, force: true });
        transfers.delete(ent.name);
        continue;
      }
      const entries = fs.readdirSync(folder, { withFileTypes: true });
      const ttl = entries.some((file) => file.name === 'data.part') ? INCOMPLETE_TTL : READY_TTL;
      if (now - fs.statSync(folder).mtimeMs >= ttl) {
        fs.rmSync(folder, { recursive: true, force: true });
        completed.delete(ent.name);
        continue;
      }
      slots++;
      for (const file of entries) {
        if (file.isFile()) bytes += fs.statSync(path.join(folder, file.name)).size;
      }
    }
    return { bytes, slots };
  };
  const timer = setInterval(() => { try { sweep(); } catch { /* live requests surface failures */ } }, 5 * 60_000);
  timer.unref();

  add(RPC.search, async (payload) => {
    if (searches >= 4) throw new Error('서버 경로 검색이 사용 중이야.');
    searches++;
    try { return await searchFiles(payload); } finally { searches--; }
  });
  add(RPC.begin, (payload, caller) => {
    const name = safeName(payload?.name);
    const size = payload?.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_CHAT_UPLOAD_BYTES) throw new Error('첨부 파일은 최대 20 MiB야.');
    const { bytes, slots } = sweep();
    if (bytes + size > TOTAL_CAP || slots >= SLOT_CAP || transfers.size >= 8) {
      throw new Error('서버 첨부 저장 한도가 찼어.');
    }
    const id = randomUUID();
    const folder = path.join(root, id);
    fs.mkdirSync(folder, { mode: 0o700 });
    const entry = { owner: caller.connectionId, folder, name: name.toLowerCase() === 'data.part'
      ? 'attachment-' + name : name, received: 0, size, seen: Date.now() };
    try { fs.writeFileSync(staging(entry), Buffer.alloc(0), { mode: 0o600, flag: 'wx' }); }
    catch (error) { fs.rmSync(folder, { recursive: true, force: true }); throw error; }
    transfers.set(id, entry);
    return { id };
  });
  add(RPC.append, (payload, caller) => {
    const entry = lookup(payload?.id, caller);
    const { offset, base64 } = payload;
    if (offset !== entry.received || typeof base64 !== 'string' || !base64.length ||
        base64.length > 4 * Math.ceil(CHAT_UPLOAD_CHUNK_BYTES / 3) || base64.length % 4 || !BASE64.test(base64)) {
      throw new Error('첨부 조각이 올바르지 않아.');
    }
    const data = Buffer.from(base64, 'base64');
    if (!data.length || data.length > CHAT_UPLOAD_CHUNK_BYTES || data.toString('base64') !== base64 ||
        entry.received + data.length > entry.size) throw new Error('첨부 조각 크기가 올바르지 않아.');
    fs.appendFileSync(staging(entry), data);
    entry.received += data.length;
    entry.seen = Date.now();
    return { received: entry.received };
  });
  add(RPC.finish, (payload, caller) => {
    const entry = lookup(payload?.id, caller);
    if (entry.received !== entry.size || fs.statSync(staging(entry)).size !== entry.size) throw new Error('첨부 파일 전송이 끝나지 않았어.');
    const result = path.join(entry.folder, entry.name);
    fs.renameSync(staging(entry), result);
    transfers.delete(payload.id);
    completed.set(payload.id, { owner: entry.owner, folder: entry.folder });
    return { path: result };
  });
  add(RPC.discard, (payload, caller) => {
    const id = payload?.id;
    const entry = typeof id === 'string' && UUID.test(id) && (transfers.get(id) ?? completed.get(id));
    if (!entry || entry.owner !== caller.connectionId) return false;
    fs.rmSync(entry.folder, { recursive: true, force: true });
    transfers.delete(id);
    completed.delete(id);
    return true;
  });
  add(RPC.preview, async (payload) => {
    if (previews >= 4) return null;
    previews++;
    try {
      const image = await chatFilePath(payload?.filePath, 'file').catch(() => null);
      if (!image) return null;
      const mime = IMAGE_MIME[path.extname(image).toLowerCase()];
      if (!mime) return null;
      const handle = await fs.promises.open(image, 'r');
      try {
        const { size } = await handle.stat();
        if (size === 0 || size > 512 * 1024) return null;
        const buffer = Buffer.alloc(size);
        const { bytesRead } = await handle.read(buffer, 0, size, 0);
        return bytesRead === size ? 'data:' + mime + ';base64,' + buffer.toString('base64') : null;
      } finally { await handle.close(); }
    } finally { previews--; }
  });
  const closeCaller = (connectionId?: string) => {
    for (const [id, entry] of completed) {
      if (connectionId === undefined || entry.owner === connectionId) completed.delete(id);
    }
    for (const [id, entry] of transfers) {
      if (connectionId !== undefined && entry.owner !== connectionId) continue;
      try { fs.rmSync(entry.folder, { recursive: true, force: true }); } catch { /* later sweep */ }
      transfers.delete(id);
    }
  };
  return { closeCaller, dispose: () => { clearInterval(timer); closeCaller(); } };
}
