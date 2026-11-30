import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { crewProfile } from './profile';
import { projectSessionKey } from '../src/shared/projectProtocol';

const filename = path.join(crewProfile, 'projects.json.session-titles.json');
const maxBytes = 16 * 1024 * 1024;
let loaded: Map<string, string | null> | undefined;

function titles() {
  if (loaded) return loaded;
  try {
    if (fs.statSync(filename).size > maxBytes) throw new Error('Project session titles exceed maximum size');
    const value: unknown = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid project session titles');
    const rows = new Map<string, string | null>();
    for (const [key, title] of Object.entries(value)) {
      if (typeof title === 'string' || title === null) rows.set(key, title);
    }
    return loaded = rows;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return loaded = new Map();
  }
}

// undefined = legacy or imported; null = created by Crew with no accepted model title.
export function getCrewTitle(adapterId: string, conversationId: string): string | null | undefined {
  return titles().get(projectSessionKey(adapterId, conversationId));
}

export function recordCrewTitle(adapterId: string, conversationId: string, title: string | null): void {
  if (!/^agent-(?:agy|claude|codex)$/.test(adapterId) || !conversationId || conversationId.length > 256 ||
      (title !== null && (!title.trim() || title.length > 256 || /[\r\n\0]/.test(title)))) return;
  const key = projectSessionKey(adapterId, conversationId);
  const current = titles();
  const previous = current.get(key);
  // Replayed initialization must not erase an already accepted title.
  if (previous !== undefined && (title === null || previous === title)) return;
  const next = new Map(current).set(key, title);
  const json = JSON.stringify(Object.fromEntries(next)) + '\n';
  if (Buffer.byteLength(json) > maxBytes) throw new Error('Project session title store is full');
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  const staging = filename + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(staging, json, { mode: 0o600, flag: 'wx' });
    fs.renameSync(staging, filename);
    loaded = next;
  } finally {
    try { fs.unlinkSync(staging); } catch { /* already renamed */ }
  }
}
