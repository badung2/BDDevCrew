import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectPathContains } from '../../../src/shared/projectProtocol';
import type { SessionSummary } from '../../../src/shared/types';
import { canonicalSessionCwd } from '../sessionCwd';
import { extractPrimaryWorkspacePath, readTailMetrics, resolveTranscriptPath } from './transcript';

type NativeRow = {
  conversation_id: string;
  title: string;
  preview?: string;
  workspace_uris?: string;
  last_modified_time?: string;
  last_user_input_time?: string;
};

function time(value: unknown): number {
  if (typeof value !== 'string') return 0;
  return Date.parse(value.replace(' ', 'T')) || 0;
}

function readNativeRows(file: string, desktop: boolean): NativeRow[] {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return [];
  // Native SQLite ships with the Node/Electron runtime; no system executable or writes.
  const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250');
    const fields = new Set(db.prepare("PRAGMA table_info('conversation_summaries')").all().map((r) => r.name));
    const optional = (column: string) => fields.has(column) ? column : 'NULL AS ' + column;
    return db.prepare(`
      SELECT conversation_id, title, ${optional('preview')}, workspace_uris, last_modified_time,
             ${optional('last_user_input_time')}
      FROM conversation_summaries
      WHERE coalesce(parent_conversation_id, '') = '' AND coalesce(nesting_depth, 0) = 0
        AND coalesce(killed, 0) = 0
        AND coalesce(workspace_uris, '') <> ''
        ${desktop ? "AND coalesce(source, '') <> 'CORTEX_TRAJECTORY_SOURCE_CLI'" : ''}
    `).all() as unknown as NativeRow[];
  } finally {
    db.close();
  }
}

export function listAntigravityProjectSessions(
  roots: readonly string[],
  home = os.homedir(),
  crewHome = process.env.BDDEVCREW_HOME || home,
): SessionSummary[] | { rows: SessionSummary[]; complete: false } {
  const byId = new Map<string, SessionSummary>();
  const cwdFor = (candidate?: string) => {
    const cwd = canonicalSessionCwd(candidate);
    return cwd && roots.some((root) => projectPathContains(root, cwd)) ? cwd : undefined;
  };
  const add = (id: string, title: string, cwd: string | undefined, source: 'app' | 'cli',
    updatedAt: number, latestUserRequestAt?: number) => {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) || !cwd) return;
    const existing = byId.get(id);
    if (existing && existing.updatedAt >= updatedAt) return;
    const transcript = resolveTranscriptPath(id);
    const observed = transcript ? readTailMetrics(transcript) : undefined;
    byId.set(id, {
      transcriptPath: transcript ?? undefined,
      adapterId: 'agent-agy', conversationId: id, source, title: title.trim().normalize('NFC').slice(0, 256) || '이름 없는 Antigravity 세션',
      projectId: cwd, projectLabel: path.basename(cwd), cwd, updatedAt, currentContext: observed?.currentContext || 0,
      model: observed?.model || 'antigravity', latestUserRequestAt: latestUserRequestAt ?? observed?.latestUserRequestAt,
      latestAssistantResponseAt: observed?.latestAssistantResponseAt,
    });
  };

  let incomplete = false;
  for (const [directory, source] of [['antigravity', 'app'], ['antigravity-cli', 'cli']] as const) {
    const location = path.join(home, '.gemini', directory);
    try {
      for (const row of readNativeRows(path.join(location, 'conversation_summaries.db'), source === 'app')) {
        const id = row.conversation_id;
        const cwd = cwdFor(extractPrimaryWorkspacePath(row.workspace_uris));
        if (!cwd || typeof id !== 'string') continue;
        add(id, row.title || row.preview || '', cwd, source, time(row.last_modified_time),
          time(row.last_user_input_time) || undefined);
      }
    } catch {
      // Keep rows read from the other source and the daemon's last snapshot of this profile.
      incomplete = true;
    }
  }

  try {
    const filename = path.join(crewHome, '.gemini', 'antigravity', 'agy-desk-sessions.json');
    if (fs.statSync(filename, { throwIfNoEntry: false })?.isFile()) {
      const stored: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
      if (Array.isArray(stored)) for (const row of stored) {
        if (!row || typeof row.conversationId !== 'string' || byId.has(row.conversationId)) continue;
        const cwd = cwdFor(typeof row.cwd === 'string' ? row.cwd : undefined);
        if (!cwd) continue;
        // Preserve Crew-created older sessions that exist only in its index.
        const exists = resolveTranscriptPath(row.conversationId) || row.updatedAt > 0;
        if (exists) add(row.conversationId, typeof row.title === 'string' ? row.title : '', cwd, 'cli', Number(row.updatedAt) || 0);
      }
    }
  } catch { incomplete = true; }
  const rows = [...byId.values()];
  return incomplete ? { rows, complete: false } : rows;
}
