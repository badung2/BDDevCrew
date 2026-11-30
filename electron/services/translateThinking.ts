import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CACHE_MAX = 300;
const SQLITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SQLITE_PRUNE_EVERY = 50;
const OLLAMA_CHUNK_LIMIT = 2400;
const GTX_CHUNK_LIMIT = 3400;
const OLLAMA_TIMEOUT_MS = 18_000;
const OLLAMA_COOLDOWN_MS = 30_000;
const GTX_TIMEOUT_MS = 8_000;
const RETRY_DELAY_MS = 450;

const OLLAMA_URL = (process.env.BDDEVCREW_OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
const OLLAMA_MODEL = process.env.BDDEVCREW_TRANSLATE_MODEL || 'kanana-translate';
const GTX_URL = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ko&dt=t';

const SYSTEM_PROMPT = [
  'You are a technical English-to-Korean translator for AI software engineering reasoning.',
  'Translate the user text into natural, concise Korean for developers.',
  'Preserve code identifiers, file paths, backtick spans, URLs, and existing Korean text verbatim.',
  'Output ONLY the Korean translation with no preamble, commentary, or extra quotes.',
].join(' ');

export interface TranslateThinkingResult {
  ok: boolean;
  translated?: string;
  engine?: 'ollama' | 'gtx';
  skipped?: boolean;
  error?: string;
}

const cache = new Map<string, { translated: string; engine: 'ollama' | 'gtx' }>();
const inFlight = new Map<string, Promise<TranslateThinkingResult>>();
let ollamaDownUntil = 0;

// Serialize local LLM inference (1 slot) so CPU is never thrashed by concurrent blocks
let activeSlots = 0;
const waitQueue: Array<() => void> = [];

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeSlots >= 1) {
    await new Promise<void>((resolve) => waitQueue.push(resolve));
  }
  activeSlots++;
  try {
    return await fn();
  } finally {
    activeSlots--;
    const next = waitQueue.pop(); // LIFO: prioritize latest / retried block
    if (next) next();
  }
}

function splitChunks(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const paragraphs = text.split(/(\n\n+)/);
  const chunks: string[] = [];
  let buf = '';
  for (const part of paragraphs) {
    if (buf.length + part.length <= limit) {
      buf += part;
    } else {
      if (buf) chunks.push(buf);
      if (part.length <= limit) {
        buf = part;
      } else {
        for (let i = 0; i < part.length; i += limit) {
          chunks.push(part.slice(i, i + limit));
        }
        buf = '';
      }
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

async function translateChunkOllama(chunk: string): Promise<string> {
  const res = await fetch(`${OLLAMA_URL}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: OLLAMA_MODEL,
      stream: false,
      keep_alive: '30m',
      options: {
        temperature: 0.1,
        num_predict: Math.min(1536, Math.max(256, Math.ceil(chunk.length * 1.4))),
        stop: ['<|eot_id|>', '<|end_of_text|>'],
      },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: chunk },
      ],
    }),
    signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Ollama HTTP ${res.status}`);
  }
  const data = (await res.json()) as { message?: { content?: string } };
  const content = data?.message?.content?.replace(/<\|(?:eot_id|end_of_text)\|>/g, '').trim();
  if (!content) throw new Error('Empty Ollama response');
  return content;
}

function maskProtectedSpans(text: string): { masked: string; tokens: string[] } {
  const tokens: string[] = [];
  const hold = (match: string) => {
    const idx = tokens.length;
    tokens.push(match);
    return `XBDT${idx}X`;
  };
  const masked = text
    .replace(/```[\s\S]*?```/g, hold)
    .replace(/`[^`\n]+`/g, hold)
    .replace(/https?:\/\/[^\s)]+/g, hold)
    .replace(/[A-Za-z]:\\[^\s"'`<>|)\]]+/g, hold)
    .replace(/[가-힣]+(?:[\s.,?!~·()\-:%0-9]+[가-힣]+)*/g, hold);
  return { masked, tokens };
}

function restoreProtectedSpans(text: string, tokens: string[]): string {
  if (tokens.length === 0) return text;
  return text.replace(/X\s*BDT\s*(\d+)\s*X/gi, (full, num) => {
    const idx = Number(num);
    return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx] : full;
  });
}

async function fetchChunkGtxOnce(chunk: string): Promise<string> {
  const body = new URLSearchParams({ q: chunk }).toString();
  const res = await fetch(GTX_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      'User-Agent': 'Mozilla/5.0',
    },
    body,
    signal: AbortSignal.timeout(GTX_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as unknown;
  if (!Array.isArray(data) || !Array.isArray(data[0])) {
    throw new Error('Unexpected translate response');
  }
  return (data[0] as unknown[])
    .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
    .join('');
}

async function translateViaGtx(text: string): Promise<string> {
  const { masked, tokens } = maskProtectedSpans(text);
  const chunks = splitChunks(masked, GTX_CHUNK_LIMIT);
  const out: string[] = [];
  for (const chunk of chunks) {
    if (!chunk.trim()) {
      out.push(chunk);
      continue;
    }
    try {
      out.push(await fetchChunkGtxOnce(chunk));
    } catch {
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      out.push(await fetchChunkGtxOnce(chunk));
    }
  }
  return restoreProtectedSpans(out.join(''), tokens);
}

interface SqliteLikeDb {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): Record<string, unknown> | undefined;
    run(...params: unknown[]): unknown;
  };
}

let sqliteDb: SqliteLikeDb | null | undefined;
let sqliteWriteCount = 0;

function getSqliteCacheDb(): SqliteLikeDb | null {
  if (sqliteDb !== undefined) return sqliteDb;
  try {
    const homeDir = process.env.BDDEVCREW_HOME || path.join(os.homedir(), '.BDDevCrew');
    fs.mkdirSync(homeDir, { recursive: true });
    const dbPath = path.join(homeDir, 'thinking-translate-cache.sqlite');
    // Node 22.5+ / 24 built-in node:sqlite (zero native binary rebuild needed)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const sqlite = require('node:sqlite') as { DatabaseSync: new (file: string) => SqliteLikeDb };
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS translations (
        hash TEXT PRIMARY KEY,
        translated TEXT NOT NULL,
        engine TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_translations_updated_at ON translations(updated_at);
    `);
    db.prepare('DELETE FROM translations WHERE updated_at < ?').run(Date.now() - SQLITE_TTL_MS);
    sqliteDb = db;
    return db;
  } catch {
    sqliteDb = null;
    return null;
  }
}

function hashText(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function readPersistentCache(text: string): { translated: string; engine: 'ollama' | 'gtx' } | undefined {
  const db = getSqliteCacheDb();
  if (!db) return undefined;
  try {
    const hash = hashText(text);
    const cutoff = Date.now() - SQLITE_TTL_MS;
    const row = db.prepare('SELECT translated, engine, updated_at FROM translations WHERE hash = ?').get(hash);
    if (!row || typeof row.translated !== 'string') return undefined;
    const updatedAt = Number(row.updated_at || 0);
    if (updatedAt < cutoff) {
      db.prepare('DELETE FROM translations WHERE hash = ?').run(hash);
      return undefined;
    }
    const engine: 'ollama' | 'gtx' = row.engine === 'gtx' ? 'gtx' : 'ollama';
    return { translated: row.translated, engine };
  } catch {
    return undefined;
  }
}

function writePersistentCache(text: string, value: { translated: string; engine: 'ollama' | 'gtx' }): void {
  const db = getSqliteCacheDb();
  if (!db) return;
  try {
    const now = Date.now();
    db.prepare(
      'INSERT OR REPLACE INTO translations (hash, translated, engine, updated_at) VALUES (?, ?, ?, ?)'
    ).run(hashText(text), value.translated, value.engine, now);
    sqliteWriteCount++;
    if (sqliteWriteCount >= SQLITE_PRUNE_EVERY) {
      sqliteWriteCount = 0;
      db.prepare('DELETE FROM translations WHERE updated_at < ?').run(now - SQLITE_TTL_MS);
    }
  } catch {
    // Non-fatal: in-memory cache still works
  }
}

function setCache(key: string, value: { translated: string; engine: 'ollama' | 'gtx' }): void {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  writePersistentCache(key, value);
}

export async function translateThinkingToKorean(rawText: string): Promise<TranslateThinkingResult> {
  const text = typeof rawText === 'string' ? rawText.trim() : '';
  if (!text) return { ok: true, translated: '', skipped: true };
  if (text.length > 32_000) {
    return { ok: false, error: '추론 텍스트가 너무 길어 번역을 생략했습니다.' };
  }
  if (!/[A-Za-z]/.test(text)) {
    return { ok: true, translated: text, skipped: true };
  }

  const cached = cache.get(text);
  if (cached !== undefined) {
    return { ok: true, translated: cached.translated, engine: cached.engine };
  }

  const persisted = readPersistentCache(text);
  if (persisted !== undefined) {
    if (cache.size >= CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(text, persisted);
    return { ok: true, translated: persisted.translated, engine: persisted.engine };
  }

  const pending = inFlight.get(text);
  if (pending) return pending;

  const task = withSlot(async (): Promise<TranslateThinkingResult> => {
    try {
      // 1. Primary: Home server local Ollama (Kanana-1.5-2.1B-Instruct)
      if (Date.now() >= ollamaDownUntil) {
        try {
          const chunks = splitChunks(text, OLLAMA_CHUNK_LIMIT);
          const out: string[] = [];
          for (const chunk of chunks) {
            if (!chunk.trim()) {
              out.push(chunk);
              continue;
            }
            out.push(await translateChunkOllama(chunk));
          }
          const translated = out.join('');
          setCache(text, { translated, engine: 'ollama' });
          return { ok: true, translated, engine: 'ollama' };
        } catch {
          // Cool down briefly so offline Ollama never slows down chat or retries
          ollamaDownUntil = Date.now() + OLLAMA_COOLDOWN_MS;
        }
      }

      // 2. Non-blocking fallback: Google free gtx endpoint
      const translated = await translateViaGtx(text);
      setCache(text, { translated, engine: 'gtx' });
      return { ok: true, translated, engine: 'gtx' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '번역 요청 실패',
      };
    } finally {
      inFlight.delete(text);
    }
  });

  inFlight.set(text, task);
  return task;
}
