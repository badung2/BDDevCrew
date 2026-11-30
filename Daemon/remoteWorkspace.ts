import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_WORKSPACE_BYTES, sanitizeWorkspace, type WorkspaceSnapshot } from '../src/kernel/shared/remoteWorkspace';
import { crewProfile } from './profile';
import type { Handler, Publish } from './runtime';

export const WORKSPACE_METHODS = ['daemon:workspace.get', 'daemon:workspace.put'] as const;
export function installRemoteWorkspace(methods: Map<string, Handler>, publish: Publish, profile = crewProfile) {
  const file = path.join(profile, 'remote-workspace.json');
  let current: WorkspaceSnapshot = { revision: randomUUID(), workspace: null };
  try {
    if (fs.statSync(file).size <= MAX_WORKSPACE_BYTES) {
      current.workspace = sanitizeWorkspace(JSON.parse(fs.readFileSync(file, 'utf8')));
    }
  } catch {}
  methods.set(WORKSPACE_METHODS[0], () => current);
  methods.set(WORKSPACE_METHODS[1], (request) => {
    if (request?.base !== current.revision) return { accepted: false, ...current };
    const workspace = sanitizeWorkspace(request.workspace);
    const serialized = JSON.stringify(workspace);
    if (serialized === JSON.stringify(current.workspace)) return { accepted: true, ...current };
    if (Buffer.byteLength(serialized) > MAX_WORKSPACE_BYTES) throw new Error('열린 작업 데이터가 너무 커.');
    fs.mkdirSync(profile, { recursive: true });
    const tmp = file + '.tmp';
    try {
      fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
    current = { revision: randomUUID(), workspace };
    publish('workspace:remote-changed', { revision: current.revision });
    return { accepted: true, ...current };
  });
}
