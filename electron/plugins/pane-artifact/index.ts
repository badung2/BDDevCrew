import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { BuiltinPluginPackage, HostPluginModule } from '../../../src/kernel/shared/types';
import { paneArtifactManifest } from '../../../src/plugins/pane-artifact/manifest';

const MAX_ARTIFACT_READ_BYTES = 2 * 1024 * 1024; // 2 MB text preview cap
const MARKDOWN_EXT_RE = /\.(md|mdx|markdown)$/i;

export interface ArtifactFileSnapshot {
  ok: boolean;
  filePath: string;
  fileName: string;
  dirPath: string;
  ext: string;
  content?: string;
  size?: number;
  mtimeMs?: number;
  isMarkdown?: boolean;
  isBinary?: boolean;
  tooLarge?: boolean;
  error?: string;
}

function resolveLocalPath(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  const expanded = trimmed.replace(/^~(?=\/|$)/, os.homedir());
  if (!path.isAbsolute(expanded)) return null;
  return path.resolve(expanded);
}

export async function readArtifactFile(rawPath: string, followLocalLink = false): Promise<ArtifactFileSnapshot> {
  const resolved = resolveLocalPath(rawPath);
  if (!resolved) {
    return {
      ok: false,
      filePath: rawPath,
      fileName: path.basename(rawPath || ''),
      dirPath: '',
      ext: '',
      error: '올바른 절대 경로가 아닙니다.',
    };
  }
  const fileName = path.basename(resolved);
  const dirPath = path.dirname(resolved);
  const ext = path.extname(resolved).toLowerCase();

  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    const openedPath = followLocalLink ? await fsp.realpath(resolved) : resolved;
    const initial = await fsp.stat(openedPath);
    if (!initial.isFile()) throw new Error('일반 파일만 미리볼 수 있어.');
    handle = await fsp.open(openedPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = await handle.stat();
    const latestPath = await fsp.realpath(openedPath);
    const key = (value: string) => process.platform === 'win32'
      ? value.replace(/^[A-Za-z]:/, (drive) => drive.toUpperCase()) : value;
    const latest = await fsp.stat(latestPath);
    const sameFile = (value: typeof stat) => value.dev === stat.dev && value.ino === stat.ino;
    if (!sameFile(initial) || !sameFile(latest) || key(openedPath) !== key(latestPath)) {
      throw new Error('미리보기 중 파일이 바뀌었어. 다시 열어 줘.');
    }
    if (!stat.isFile()) {
      return {
        ok: false,
        filePath: resolved,
        fileName,
        dirPath,
        ext,
        error: '파일이 아닙니다 (디렉터리 또는 특수 경로).',
      };
    }
    if (stat.size > MAX_ARTIFACT_READ_BYTES) {
      return {
        ok: false,
        filePath: resolved,
        fileName,
        dirPath,
        ext,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        tooLarge: true,
        error: `파일 크기가 ${(stat.size / (1024 * 1024)).toFixed(1)}MB로 인앱 미리보기 한도(2MB)를 초과합니다.`,
      };
    }

    // Read no more than the known size + 1, even when the file grows during the read.
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > stat.size) throw new Error('미리보기 중 파일이 바뀌었어. 다시 열어 줘.');
    const buf = buffer.subarray(0, offset);
    const probeLen = Math.min(buf.length, 8192);
    let hasNullByte = false;
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) {
        hasNullByte = true;
        break;
      }
    }
    if (hasNullByte) {
      return {
        ok: false,
        filePath: resolved,
        fileName,
        dirPath,
        ext,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        isBinary: true,
        error: '바이너리 파일은 텍스트 미리보기를 지원하지 않습니다.',
      };
    }

    const content = buf.toString('utf8');
    if (Buffer.byteLength(JSON.stringify(content)) > 5_000_000) {
      return { ok: false, filePath: resolved, fileName, dirPath, ext, size: stat.size, tooLarge: true,
        error: '파일을 미리보기로 전송할 수 있는 크기를 넘었어.' };
    }
    return {
      ok: true,
      filePath: resolved,
      fileName,
      dirPath,
      ext,
      content,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      isMarkdown: MARKDOWN_EXT_RE.test(resolved),
    };
  } catch (err) {
    return {
      ok: false,
      filePath: resolved,
      fileName,
      dirPath,
      ext,
      error: err instanceof Error ? err.message : '파일을 읽을 수 없습니다.',
    };
  } finally {
    await handle?.close().catch(() => {});
  }
}

interface WatchEntry {
  watcher: fs.FSWatcher;
  timer: ReturnType<typeof setTimeout> | null;
}

export function createArtifactWatchers(limit = 64) {
  const watchers = new Map<string, WatchEntry>();
  const stop = (id: string): void => {
    const entry = watchers.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.watcher.close();
    watchers.delete(id);
  };

  return {
    watch(id: string, resolved: string, changed: (unavailable?: boolean) => void): boolean {
      stop(id);
      if (watchers.size >= limit) return false;
      const dirPath = path.dirname(resolved);
      const targetBase = path.basename(resolved);
      const nameKey = (name: string) => process.platform === 'win32' ? name.toLowerCase() : name;
      try {
        const entry: WatchEntry = {
          watcher: fs.watch(dirPath, { persistent: false }, (_ev, changedName) => {
            if (changedName && nameKey(changedName) !== nameKey(targetBase)) return;
            if (entry.timer) clearTimeout(entry.timer);
            entry.timer = setTimeout(() => {
              entry.timer = null;
              changed();
            }, 160);
          }),
          timer: null,
        };
        entry.watcher.on('error', () => { stop(id); changed(true); });
        watchers.set(id, entry);
        return true;
      } catch {
        return false;
      }
    },
    stop,
    dispose() { for (const id of watchers.keys()) stop(id); },
  };
}

const localWatchers = createArtifactWatchers();

export const paneArtifactHost: HostPluginModule = {
  activate(ctx) {
    ctx.rpc.handle<{ filePath: string }, ArtifactFileSnapshot>('pane-artifact:read-file', ({ filePath }) =>
      readArtifactFile(filePath, true));
    ctx.rpc.handle<{ watchId: string; filePath: string }, boolean>('pane-artifact:watch', async ({ watchId, filePath }) => {
      const resolved = resolveLocalPath(filePath);
      return !!watchId && !!resolved && localWatchers.watch(watchId, resolved, (unavailable) =>
        ctx.bus.publish('pane-artifact:changed', { watchId, unavailable }));
    });
    ctx.rpc.handle<{ watchId: string }, boolean>('pane-artifact:unwatch', async ({ watchId }) => {
      localWatchers.stop(watchId);
      return true;
    });
  },
  deactivate() { localWatchers.dispose(); },
};

export const paneArtifactHostPackage: BuiltinPluginPackage = {
  manifest: paneArtifactManifest,
  host: paneArtifactHost,
};
