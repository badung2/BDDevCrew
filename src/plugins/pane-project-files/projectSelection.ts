import { matchingServerProject, projectPathContains, projectPathKey, serverProjectIdForHost, type ProjectEntry } from '../../shared/projectProtocol';

export function contextualFilesProject(projects: ProjectEntry[], cwd: string | undefined, ownerKey: string | undefined, hostId: string): ProjectEntry | undefined {
  if (ownerKey) {
    try {
      const id = serverProjectIdForHost(ownerKey, hostId);
      return projects.find((project) => project.id === id && (!cwd || projectPathContains(project.path, cwd)));
    } catch {
      return undefined;
    }
  }
  const match = matchingServerProject(projects, cwd);
  // A tie should be chosen by the user, not by list order.
  if (match && projects.filter((project) => projectPathKey(project.path) === projectPathKey(match.path)).length === 1) return match;
  return undefined;
}
