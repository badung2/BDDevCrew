import { matchingServerProject, projectPathContains, projectSessionKey, serverProjectIdForHost, type ProjectEntry, type SessionVisibilityMap } from '../../shared/projectProtocol';
import type { PaneTabRecord } from '../../kernel/shared/types';
import type { ChatTabState, SentChatRequest } from '../pane-chat/chatStore';
import type { SessionSummary } from '../../shared/types';

export function sessionActivityAt(session: SessionSummary): number {
  return session.latestUserRequestAt ?? session.updatedAt;
}

export function sessionCompletedAt(session: SessionSummary): number {
  return session.latestAssistantResponseAt ?? session.updatedAt ?? session.latestUserRequestAt ?? 0;
}

export function sessionHasUnread(responseAt: number | undefined, baseline: number, readAt?: number): boolean {
  return responseAt !== undefined && responseAt > Math.max(baseline, readAt ?? 0);
}

// The registered ID takes priority over path nesting only when it still encloses the session.
export function projectForSession(projects: ProjectEntry[], session: SessionSummary): ProjectEntry | undefined {
  const cwd = session.cwd || session.projectId;
  const byPath = matchingServerProject(projects, cwd);
  if (!byPath) return undefined;
  const explicit = projects.find((project) => project.id === session.projectId);
  return explicit && projectPathContains(explicit.path, cwd) ? explicit : byPath;
}

const sessionKey = (session: SessionSummary) => projectSessionKey(session.adapterId || 'agent-agy', session.conversationId);

export function projectSessionHistory(
  projects: ProjectEntry[], history: SessionSummary[], tabs: PaneTabRecord[],
  requests: Record<string, SentChatRequest>, hostId: string,
): SessionSummary[] {
  const live = new Map<string, SessionSummary>();
  for (const tab of tabs) {
    if (tab.paneType !== 'chat') continue;
    const state = tab.state as ChatTabState;
    const request = requests[state.sessionId];
    const conversationId = state.externalSessionId ?? state.agyConversationId;
    if (!conversationId || !request || request.hostId !== hostId || request.adapterId !== state.adapterId) continue;

    let project = matchingServerProject(projects, request.cwd);
    if (!project) continue;
    if (request.projectOwnerKey) {
      try {
        const id = serverProjectIdForHost(request.projectOwnerKey, hostId);
        project = projects.find((item) => item.id === id && projectPathContains(item.path, request.cwd));
      } catch {
        continue;
      }
    }
    if (!project) continue;

    const row: SessionSummary = {
      adapterId: request.adapterId, conversationId, source: 'cli', title: tab.title,
      projectId: project.id, projectLabel: project.name, cwd: request.cwd,
      updatedAt: request.at, latestUserRequestAt: request.at,
      currentContext: 0, model: state.model,
    };
    const key = sessionKey(row);
    if ((live.get(key)?.updatedAt ?? -Infinity) < request.at) live.set(key, row);
  }

  const recorded = new Set<string>();
  const joined = history.map((session) => {
    const key = sessionKey(session);
    recorded.add(key);
    const pending = live.get(key);
    if (!pending) return session;
    return {
      ...session,
      projectId: pending.projectId,
      projectLabel: pending.projectLabel,
      cwd: pending.cwd,
      latestUserRequestAt: Math.max(session.latestUserRequestAt ?? 0, pending.updatedAt),
    };
  });
  return [...joined, ...[...live].filter(([key]) => !recorded.has(key)).map(([, row]) => row)];
}

export function groupProjectSessions(
  projects: ProjectEntry[], sessions: SessionSummary[], visibility: SessionVisibilityMap, limit: number,
) {
  const groups = new Map<string, SessionSummary[]>();
  const seen = new Set<string>();
  for (const session of [...sessions].sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a))) {
    const project = projectForSession(projects, session);
    if (!project) continue;
    const key = sessionKey(session);
    if (seen.has(key) || visibility[key] === 'removed' || visibility[key] === 'hidden' && !project.showHidden) continue;
    seen.add(key);
    const rows = groups.get(project.id) || [];
    if (rows.length < limit) rows.push(session);
    groups.set(project.id, rows);
  }
  return groups;
}
