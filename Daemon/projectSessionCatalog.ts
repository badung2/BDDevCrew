import fs from 'node:fs';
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

type Snapshot = Record<string, { scope: string; rows: SessionSummary[] }>;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_CACHED_PER_PROJECT = 200;
const activity = (row: SessionSummary) => row.latestUserRequestAt ?? row.updatedAt;

function getSnapshot(file: string): Snapshot {
  try {
    if (fs.statSync(file).size > MAX_CACHE_BYTES) return {};
    const stored: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Snapshot : {};
  } catch {
    return {};
  }
}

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
    });
  }
  return found;
}

export function createProjectSessionCatalog(
  file: string,
  getSources: () => ProjectSessionSource[],
  save: (file: string, data: unknown) => void,
) {
  let snapshot = getSnapshot(file);
  const pending = new Map<string, Promise<SessionSummary[]>>();

  function collect(projects: ProjectEntry[]) {
    const roots = projects.map((p) => p.path);
    const sources = getSources();
    const key = JSON.stringify([roots, sources.map(({ adapterId, scope }) => [adapterId, scope])]);
    const running = pending.get(key);
    if (running) return running;
    const task = (async () => {
      const scans = await Promise.all(sources.map(async (source) => {
        try { return await source.scan(roots); } catch { return undefined; }
      }));
      // Reconcile with the most recent snapshot, not the value captured before awaiting scanners.
      const next = { ...snapshot };
      const all = sources.flatMap(({ adapterId, scope }, index) => {
        const rows = scans[index];
        const retained = snapshot[adapterId]?.scope === scope ? snapshot[adapterId].rows : [];
        if (!rows) return scoped(retained, adapterId, projects);
        const supplied = Array.isArray(rows) ? rows : rows.rows;
        const byId = new Map(supplied.map((row) => [row.conversationId, row]));
        if (!Array.isArray(rows)) for (const row of retained) {
          if (!byId.has(row.conversationId)) byId.set(row.conversationId, row);
        }
        const matches = scoped([...byId.values()], adapterId, projects);
        const counts = new Map<string, number>();
        const kept = matches.filter((row) => {
          const n = counts.get(row.projectId) ?? 0;
          counts.set(row.projectId, n + 1);
          return n < MAX_CACHED_PER_PROJECT;
        });
        next[adapterId] = { scope, rows: kept };
        return matches;
      });
      const json = JSON.stringify(next);
      if (Buffer.byteLength(json) <= MAX_CACHE_BYTES && json !== JSON.stringify(snapshot)) {
        try {
          save(file, next);
          snapshot = next;
        } catch { /* A valid live list is useful even if its local cache cannot be saved. */ }
      }
      return all;
    })().finally(() => pending.delete(key));
    pending.set(key, task);
    return task;
  }

  return async (
    projects: ProjectEntry[], projectId: string | undefined, limit: number, readVisibility: () => SessionVisibilityMap,
  ): Promise<SessionSummary[]> => {
    if (!projects.length) return [];
    const rows = await collect(projects);
    const visibility = readVisibility();
    const byId = new Map(projects.map((project) => [project.id, project]));
    const counts = new Map<string, number>();
    return rows.sort((a, b) => activity(b) - activity(a)).flatMap((row) => {
      const project = byId.get(row.projectId);
      if (!project || projectId && row.projectId !== projectId) return [];
      const state = visibility[projectSessionKey(row.adapterId || 'agent-agy', row.conversationId)];
      if (state === 'removed' || state === 'hidden' && !project.showHidden) return [];
      const count = counts.get(project.id) ?? 0;
      if (count >= limit) return [];
      counts.set(project.id, count + 1);
      let title: string | null | undefined;
      try { title = getCrewTitle(row.adapterId || 'agent-agy', row.conversationId); }
      catch { /* A damaged optional title map should not hide the sessions. */ }
      return [title === undefined ? row : { ...row, title: title ?? '새 채팅' }];
    });
  };
}
