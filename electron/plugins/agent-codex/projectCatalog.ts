import fs from 'node:fs';
import path from 'node:path';
import { canonicalSessionCwd } from '../sessionCwd';
import { projectPathContains } from '../../../src/shared/projectProtocol';
import { safeTruncateUtf16 } from '../../../src/shared/agentProtocol';
import type { SessionSummary } from '../../../src/shared/types';
import { resolveCodexHome } from './rpcClient';

export function readCodexSessionActivity(rolloutPath: string | undefined, assistantText?: string) {
  const times: Pick<SessionSummary, 'latestUserRequestAt' | 'latestAssistantResponseAt'> = {};
  if (!rolloutPath || !path.isAbsolute(rolloutPath)) return times;
  let fd: number | undefined;
  try {
    if (!fs.statSync(rolloutPath).isFile()) return times;
    fd = fs.openSync(rolloutPath, 'r');
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 131_072));
    const count = fs.readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    for (const line of buffer.toString('utf8', 0, count).split('\n').reverse()) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (typeof entry.timestamp !== 'string') continue;
        const time = Date.parse(entry.timestamp);
        if (!Number.isFinite(time)) continue;
        const p = entry.payload;
        if (times.latestUserRequestAt === undefined && entry.type === 'event_msg' && p?.type === 'user_message') times.latestUserRequestAt = time;
        if (times.latestAssistantResponseAt === undefined && (p?.phase === undefined || p.phase === 'final_answer')) {
          const event = entry.type === 'event_msg' && p?.type === 'agent_message' && typeof p.message === 'string' && p.message.trim();
          const item = entry.type === 'response_item' && p?.type === 'message' && p.role === 'assistant' &&
            Array.isArray(p.content) && p.content.some((c: { type?: string; text?: string } | null) => c?.type === 'output_text' && typeof c.text === 'string' && c.text.trim());
          const text = event ? p.message : item
            ? p.content.filter((c: { type?: string; text?: string } | null) => c?.type === 'output_text' && typeof c.text === 'string')
              .map((c: { text: string }) => c.text).join('\n') : undefined;
          if (typeof text === 'string' && (assistantText === undefined || text.trim() === assistantText.trim())) {
            times.latestAssistantResponseAt = time;
          }
        }
        if (times.latestUserRequestAt !== undefined && times.latestAssistantResponseAt !== undefined) break;
      } catch { /* The first record in a partial tail can be incomplete. */ }
    }
  } catch { /* A retained session may not have a local rollout. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return times;
}

export function resolveCodexProfileRollout(home: string, rolloutPath: string | undefined): string | undefined {
  if (!rolloutPath || !path.isAbsolute(rolloutPath)) return;
  for (const directory of [path.join(home, 'sessions'), path.join(home, 'archived_sessions')]) {
    if (!projectPathContains(directory, rolloutPath)) continue;
    try {
      const file = fs.realpathSync.native(rolloutPath);
      if (projectPathContains(fs.realpathSync.native(directory), file)) {
          return file;
      }
    } catch { /* Retained or archived metadata can outlive a local rollout file. */ }
  }
}

export function readCodexProfileActivity(home: string, rolloutPath: string | undefined, assistantText?: string) {
  const file = resolveCodexProfileRollout(home, rolloutPath);
  return file ? readCodexSessionActivity(file, assistantText) : {};
}

type RolloutMeta = {
  id: string;
  cwd: string;
  title?: string;
  updatedAt: number;
  model?: string;
  rollout?: string;
};

function millis(value: unknown): number {
  if (typeof value === 'number') return value > 1e12 ? value : value * 1000;
  return typeof value === 'string' ? Date.parse(value) || 0 : 0;
}

function stateRows(home: string): { live: RolloutMeta[]; excluded: Set<string> } {
  const files = fs.readdirSync(home, { withFileTypes: true })
    .filter((f) => f.isFile() && /^state_\d+\.sqlite$/.test(f.name))
    .sort((a, b) => Number(b.name.match(/\d+/)?.[0]) - Number(a.name.match(/\d+/)?.[0]));
  const live: RolloutMeta[] = [];
  const excluded = new Set<string>();
  // Let the supported native SQLite engine read WAL, but never transition its journal mode.
  if (!files.length) return { live, excluded };
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(path.join(home, files[0].name), { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250');
    const cols = new Set(db.prepare("PRAGMA table_info('threads')").all().map((r) => r.name));
    const optional = (key: string) => cols.has(key) ? key : 'NULL AS ' + key;
    const records = db.prepare("SELECT id, cwd, rollout_path, " +
      ['name', 'title', 'preview', 'first_user_message', 'updated_at_ms', 'updated_at', 'model', 'archived', 'agent_role', 'source']
        .map(optional).join(', ') + ' FROM threads').all();
    for (const r of records) {
      if (typeof r.id !== 'string' || !r.id) continue;
      if (r.archived || r.agent_role || (typeof r.source === 'string' && /subagent/i.test(r.source))) {
        excluded.add(r.id);
        continue;
      }
      if (typeof r.cwd !== 'string' || !r.cwd) continue;
      const title = [r.name, r.title, r.preview, r.first_user_message].find((v): v is string => typeof v === 'string' && Boolean(v.trim()));
      live.push({
        id: r.id, cwd: r.cwd, title, updatedAt: millis(r.updated_at_ms ?? r.updated_at),
        model: typeof r.model === 'string' ? r.model : undefined,
        rollout: typeof r.rollout_path === 'string' ? r.rollout_path : undefined,
      });
    }
    return { live, excluded };
  } finally {
    db.close();
  }
}

function readRolloutHead(file: string, roots: readonly string[]): RolloutMeta | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const s = fs.fstatSync(fd);
    const buffer = Buffer.alloc(Math.min(s.size, 256 * 1024));
    const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
    let found: RolloutMeta | undefined;
    for (const line of buffer.toString('utf8', 0, n).split('\n')) {
      try {
        const e = JSON.parse(line);
        const payload = e?.payload;
        if (!found && e.type === 'session_meta' && typeof payload?.id === 'string' && typeof payload?.cwd === 'string') {
          if (/subagent/i.test(JSON.stringify(payload.source)) || payload.agent_role) return;
          const cwd = canonicalSessionCwd(payload.cwd);
          if (!cwd || !roots.some((root) => projectPathContains(root, cwd))) return;
          found = { id: payload.id, cwd, updatedAt: s.mtimeMs, rollout: file,
            model: typeof payload.model === 'string' ? payload.model : undefined };
        } else if (found && e.type === 'event_msg' && payload?.type === 'user_message' && typeof payload.message === 'string') {
          found.title = payload.message;
          return found;
        }
      } catch { /* last or older malformed record */ }
    }
    return found;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function *rollouts(folder: string, depth = 0): Iterable<string> {
  if (depth > 4) return;
  let files: fs.Dirent[];
  try { files = fs.readdirSync(folder, { withFileTypes: true }); }
  catch { return; }
  for (const file of files) {
    const full = path.join(folder, file.name);
    if (file.isDirectory()) yield *rollouts(full, depth + 1);
    else if (file.isFile() && /^rollout-.*\.jsonl$/i.test(file.name)) yield full;
  }
}

export function findCodexSessionPath(id: string, configuredHome?: string): string | null {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
  const home = resolveCodexHome(configuredHome);
  try {
    const file = stateRows(home).live.find(row => row.id === id)?.rollout;
    if (file && fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
  } catch { /* Fall back to the native rollout filename. */ }
  for (const file of rollouts(path.join(home, 'sessions'))) {
    if (path.basename(file).endsWith('-' + id + '.jsonl')) return file;
  }
  return null;
}

export function listCodexProjectSessions(roots: readonly string[], configuredHome?: string): SessionSummary[] | undefined {
  const home = resolveCodexHome(configuredHome);
  if (!fs.statSync(home, { throwIfNoEntry: false })?.isDirectory()) return [];
  const directory = path.join(home, 'sessions');
  const defaults = new Map<string, string>();
  try {
    const file = path.join(home, 'session_index.jsonl');
    const maxBytes = 16 * 1024 * 1024;
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? Infinity) <= maxBytes) {
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        try {
          const j = JSON.parse(line);
          if (typeof j.id === 'string' && typeof j.thread_name === 'string') defaults.set(j.id, j.thread_name);
        } catch { /* partial index entry */ }
      }
    }
  } catch { /* Legacy/native profiles may not have a separate rename index. */ }
  let data: ReturnType<typeof stateRows>;
  try { data = stateRows(home); }
  catch { data = { live: [], excluded: new Set() }; }

  const seen = new Set<string>();
  const indexed = new Set(data.live.map((r) => r.rollout)
    .filter((s): s is string => typeof s === 'string')
    .map((s) => path.normalize(s)));
  const entries = [...data.live];
  for (const file of rollouts(directory)) {
    if (indexed.has(path.normalize(file))) continue;
    const item = readRolloutHead(file, roots);
    if (item) entries.push(item);
  }
  return entries.flatMap((r): SessionSummary[] => {
    if (!r.id || r.id.length > 256 || data.excluded.has(r.id) || seen.has(r.id)) return [];
    const cwd = canonicalSessionCwd(r.cwd);
    if (!cwd || !roots.some((root) => projectPathContains(root, cwd))) return [];
    seen.add(r.id);
    const title = (defaults.get(r.id) || r.title || '이름 없는 Codex 세션').replace(/\s+/g, ' ').trim();
    return [{
      transcriptPath: r.rollout,
      adapterId: 'agent-codex', conversationId: r.id, source: 'cli', title: safeTruncateUtf16(title, 256),
      cwd, projectId: cwd, projectLabel: path.basename(cwd), updatedAt: r.updatedAt,
      currentContext: 0, model: r.model || 'codex', ...readCodexProfileActivity(home, r.rollout),
    }];
  });
}
