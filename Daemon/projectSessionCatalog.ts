import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SessionSummary } from '../src/shared/types';
import {
  projectSessionKey, matchingServerProject, type ProjectEntry, type SessionVisibilityMap,
} from '../src/shared/projectProtocol';
import { getCrewTitle } from './sessionTitles';

export interface PartialProjectSessions { rows: SessionSummary[]; complete: false }

export interface ProjectSessionSource {
  adapterId: string;
  // Prevent stale metadata from a different harness profile reaching this caller.
  scope: string;
  scan(roots: readonly string[]): Promise<SessionSummary[] | PartialProjectSessions | undefined> | SessionSummary[] | PartialProjectSessions | undefined;
}

const recentCutoff = () => Date.now() - 3 * 24 * 60 * 60 * 1000;
const activity = (row: SessionSummary) => row.latestUserRequestAt ?? row.updatedAt;

function scoped(rows: unknown, adapterId: string, projects: ProjectEntry[]) {
  if (!Array.isArray(rows)) return [];
  const found: SessionSummary[] = [];
  const done = new Set<string>();
  for (const item of [...rows].filter((r) => r && typeof r === 'object' &&
      typeof r.conversationId === 'string' && r.conversationId.length > 0 && r.conversationId.length <= 256 &&
      typeof r.title === 'string' && typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) &&
      typeof r.cwd === 'string').sort((a, b) => activity(b) - activity(a))) {
    const project = matchingServerProject(projects, item.cwd);
    if (!project || done.has(item.conversationId)) continue;
    done.add(item.conversationId);
    found.push({
      adapterId, conversationId: item.conversationId, title: item.title.slice(0, 256), cwd: item.cwd,
      projectId: project.id, projectLabel: project.name, source: item.source === 'app' ? 'app' : 'cli',
      updatedAt: item.updatedAt, currentContext: item.currentContext || 0,
      model: typeof item.model === 'string' ? item.model.slice(0, 128) : '',
      latestUserRequestAt: item.latestUserRequestAt, latestAssistantResponseAt: item.latestAssistantResponseAt,
      transcriptPath: typeof item.transcriptPath === 'string' && path.isAbsolute(item.transcriptPath) ? item.transcriptPath : undefined,
    });
  }
  return found;
}

export function createProjectSessionCatalog(
  file: string,
  getSources: () => ProjectSessionSource[],
  isExcludedSession?: (adapterId: string, conversationId: string) => boolean,
) {
  let db: DatabaseSync | undefined;
  const database = () => {
    if (db) return db;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const opened = new DatabaseSync(file);
    try {
      opened.exec(`PRAGMA busy_timeout=3000;
        CREATE TABLE IF NOT EXISTS session_index (adapter TEXT, scope TEXT, project TEXT, id TEXT, metadata TEXT NOT NULL, PRIMARY KEY(adapter, scope, project, id));
        CREATE TABLE IF NOT EXISTS session_imports (adapter TEXT, scope TEXT, project TEXT, PRIMARY KEY(adapter, scope, project));
        CREATE INDEX IF NOT EXISTS session_lookup ON session_index(adapter, scope, id);`);
    } catch (error) { opened.close(); throw error; }
    return db = opened;
  };
  const pending = new Map<string, Promise<void>>();
  const upsert = (sql: DatabaseSync, scope: string, row: SessionSummary) => {
    const old = sql.prepare('SELECT metadata FROM session_index WHERE adapter=? AND scope=? AND project=? AND id=?')
      .get(row.adapterId!, scope, row.projectId, row.conversationId);
    const previous = old ? JSON.parse(String(old.metadata)) as SessionSummary : undefined;
    const newer = previous && activity(previous) > activity(row) ? previous : row;
    const next = { ...newer, transcriptPath: newer.transcriptPath ?? row.transcriptPath ?? previous?.transcriptPath,
      title: newer.title === '새 채팅' ? previous?.title ?? newer.title : newer.title,
      latestAssistantResponseAt: newer.latestAssistantResponseAt ?? previous?.latestAssistantResponseAt };
    sql.prepare('INSERT OR REPLACE INTO session_index VALUES (?, ?, ?, ?, ?)').run(row.adapterId!, scope, row.projectId, row.conversationId, JSON.stringify(next));
  };
  function importOnce(source: ProjectSessionSource, project: ProjectEntry) {
    const { adapterId, scope } = source;
    const key = JSON.stringify([adapterId, scope, project.id]);
    const existing = pending.get(key);
    if (existing) return existing;
    if (database().prepare('SELECT 1 FROM session_imports WHERE adapter=? AND scope=? AND project=?').get(adapterId, scope, project.id)) return;
    const task = Promise.resolve().then(async () => {
      let result;
      try { result = await source.scan([project.path]); } catch { return; }
      if (!result) return;
      const cutoff = recentCutoff();
      const sql = database();
      sql.exec('BEGIN IMMEDIATE');
      try {
        for (const row of scoped(Array.isArray(result) ? result : result.rows, adapterId, [project])) {
          if (row.projectId === project.id && activity(row) >= cutoff) upsert(sql, scope, row);
        }
        if (Array.isArray(result)) sql.prepare('INSERT OR IGNORE INTO session_imports VALUES (?, ?, ?)').run(adapterId, scope, project.id);
        sql.exec('COMMIT');
      } catch (error) { sql.exec('ROLLBACK'); throw error; }
    }).finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }
  const list = async (
    projects: ProjectEntry[], projectId: string | undefined, limit: number, readVisibility: () => SessionVisibilityMap,
  ): Promise<SessionSummary[]> => {
    const selected = projects.filter(project => !projectId || project.id === projectId);
    if (!selected.length) return [];
    const sources = getSources();
    await Promise.all(sources.flatMap(source => selected.map(project => importOnce(source, project))));
    const rows = sources.flatMap(({ adapterId, scope }) => selected.flatMap(project =>
      database().prepare('SELECT metadata FROM session_index WHERE adapter=? AND scope=? AND project=?')
        .all(adapterId, scope, project.id).map(row => JSON.parse(String(row.metadata)) as SessionSummary)));
    const visibility = readVisibility();
    const byId = new Map(projects.map((project) => [project.id, project]));
    const counts = new Map<string, number>();
    const cutoff = recentCutoff();
    return rows.filter(row => activity(row) >= cutoff).sort((a, b) => activity(b) - activity(a)).flatMap((row) => {
      const project = byId.get(row.projectId);
      if (!project || matchingServerProject(projects, row.cwd ?? '')?.id !== project.id) return [];
      const aid = row.adapterId || 'agent-agy';
      if (isExcludedSession?.(aid, row.conversationId)) return [];
      const state = visibility[projectSessionKey(aid, row.conversationId)];
      if (state === 'removed' || state === 'hidden' && !project.showHidden) return [];
      const count = counts.get(project.id) ?? 0;
      if (count >= limit) return [];
      counts.set(project.id, count + 1);
      let title: string | null | undefined;
      try { title = getCrewTitle(row.adapterId || 'agent-agy', row.conversationId); }
      catch { /* A damaged optional title map should not hide the sessions. */ }
      const { transcriptPath: _privatePath, ...visible } = row;
      return [{ ...visible, projectLabel: project.name, ...(title === undefined ? {} : { title: title ?? '새 채팅' }) }];
    });
  };
  return { list, record(projects: ProjectEntry[], adapterId: string, row: SessionSummary) {
    const source = getSources().find(source => source.adapterId === adapterId);
    const matched = scoped([row], adapterId, projects)[0];
    if (source && matched) upsert(database(), source.scope, matched);
  }, path(adapterId: string, conversationId: string) {
    const source = getSources().find(item => item.adapterId === adapterId);
    if (!source) return undefined;
    const row = database().prepare('SELECT metadata FROM session_index WHERE adapter=? AND scope=? AND id=? ORDER BY rowid DESC LIMIT 1').get(adapterId, source.scope, conversationId);
    return row ? (JSON.parse(String(row.metadata)) as SessionSummary).transcriptPath : undefined;
  }, close() { db?.close(); db = undefined; } };
}
