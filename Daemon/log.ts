import fs from 'node:fs';
import path from 'node:path';
import { crewProfile } from './profile';

export function formatLocalTimestamp(input?: string | Date, withMs = true): string {
  const d = input instanceof Date ? input : input ? new Date(input) : new Date();
  if (Number.isNaN(d.getTime())) return typeof input === 'string' ? input : '시각 미상';
  const pad = (n: number, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const tz = `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  const ms = withMs ? `.${pad(d.getMilliseconds(), 3)}` : '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${ms} ${tz}`;
}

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
    fs.appendFileSync(file, `${formatLocalTimestamp()} ${safe(tag)} ${safe(err?.name) || 'Error'} ${safe(err?.code)}\n`);
  } catch { /* Logging must not crash either process. */ }
}
