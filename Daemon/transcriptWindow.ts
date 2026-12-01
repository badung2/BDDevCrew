import fs from 'node:fs/promises';
import type { AgentLoadedSession } from '../src/shared/agentProtocol';
import type { ChatMessage } from '../src/shared/types';

interface CachedSession {
  mtimeMs: number;
  size: number;
  loaded: AgentLoadedSession;
  cachedAt: number;
}

const MAX_CACHED_SESSIONS = 48;
const NO_PATH_TTL_MS = 1_500;

export function applyTranscriptWindow(
  loaded: AgentLoadedSession,
  opts?: { limit?: number; beforeIndex?: number }
): AgentLoadedSession {
  const total = loaded.messages.length;
  const limit = typeof opts?.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
    ? Math.min(500, Math.floor(opts.limit))
    : 0;
  if (!limit || total === 0) {
    return loaded;
  }
  const end = typeof opts?.beforeIndex === 'number' && Number.isFinite(opts.beforeIndex)
    ? Math.max(0, Math.min(total, Math.floor(opts.beforeIndex)))
    : total;
  const start = Math.max(0, end - limit);
  const sliced: ChatMessage[] = loaded.messages.slice(start, end);
  return {
    ...loaded,
    messages: sliced,
    totalMessages: total,
    hasMore: start > 0,
    nextBeforeIndex: start,
  };
}

export function createTranscriptLoadCache() {
  const cache = new Map<string, CachedSession>();

  function put(key: string, entry: CachedSession): void {
    if (cache.has(key)) cache.delete(key);
    else if (cache.size >= MAX_CACHED_SESSIONS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, entry);
  }

  return {
    async load(
      key: string,
      filePath: string | undefined,
      loader: () => Promise<AgentLoadedSession> | AgentLoadedSession
    ): Promise<AgentLoadedSession> {
      const now = Date.now();
      let stat: { mtimeMs: number; size: number } | null = null;
      if (filePath) {
        try {
          const st = await fs.stat(filePath);
          stat = { mtimeMs: st.mtimeMs, size: st.size };
        } catch {
          stat = null;
        }
      }
      const hit = cache.get(key);
      if (hit) {
        const valid = stat
          ? hit.mtimeMs === stat.mtimeMs && hit.size === stat.size
          : now - hit.cachedAt < NO_PATH_TTL_MS;
        if (valid) {
          // Refresh LRU position
          cache.delete(key);
          cache.set(key, hit);
          return hit.loaded;
        }
      }
      // Yield once so queued WS streaming frames flush before synchronous JSONL parsing runs.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const loaded = await Promise.resolve(loader());
      if (loaded && Array.isArray(loaded.messages)) {
        put(key, {
          mtimeMs: stat?.mtimeMs ?? 0,
          size: stat?.size ?? 0,
          loaded,
          cachedAt: Date.now(),
        });
      }
      return loaded;
    },
    invalidate(key: string): void {
      cache.delete(key);
    },
    clear(): void {
      cache.clear();
    },
  };
}
