import fs from 'node:fs';
import path from 'node:path';

export function canonicalSessionCwd(cwd?: string): string | undefined {
  if (!cwd || !path.isAbsolute(cwd)) return cwd || undefined;
  // Do not touch UNC shares or Win32 devices when listing historical sessions.
  if (process.platform === 'win32' && !/^[A-Za-z]:[\\/][^:]*$/.test(cwd)) return cwd;
  try { return fs.realpathSync.native(cwd); }
  catch { return cwd; } // Keep useful history when an older folder was removed.
}
