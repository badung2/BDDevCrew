import fs from 'node:fs';
import path from 'node:path';
import { crewProfile } from './profile';

export function writeError(kind: 'ui' | 'daemon', tag: string, error: unknown) {
  try {
    const root = path.join(crewProfile, 'logs');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, kind + '-error.log');
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > 2_000_000) {
      fs.rmSync(file + '.1', { force: true });
      fs.renameSync(file, file + '.1');
    }
    // Error classes and system codes only. Provider errors may include request text or credentials.
    const err = error as NodeJS.ErrnoException | undefined;
    const safe = (s: unknown) => String(s || '').replace(/[^a-z0-9:._-]/gi, '').slice(0, 96);
    fs.appendFileSync(file, `${new Date().toISOString()} ${safe(tag)} ${safe(err?.name) || 'Error'} ${safe(err?.code)}\n`);
  } catch { /* Logging must not crash either process. */ }
}
