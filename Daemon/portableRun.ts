import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { crewProfile } from './profile';

const root = process.env.BDDEVCREW_PORTABLE_ROOT;
const mode = process.env.BDDEVCREW_PORTABLE_MODE;
const version = process.env.BDDEVCREW_PORTABLE_VERSION;
const state = root && (mode === 'serv' || mode === 'ui') && version
  ? path.join(root, 'app', '.run', mode + '.json') : null;
let marked = false;

export function markPortableReady(quit: () => void) {
  if (!state || marked) return;
  marked = true;
  const nonce = randomBytes(16).toString('hex');
  const temp = state + '.' + process.pid;
  const stop = state + '.stop';
  fs.mkdirSync(path.dirname(state), { recursive: true });
  fs.writeFileSync(temp, JSON.stringify({
    pid: process.pid, nonce, version, port: process.env.BDDEVCREW_PORT || '',
    publicURL: process.env.BDDEVCREW_PUBLIC_URL ?? 'wss://bddc.badung.net/bddevcrew',
  }), { mode: 0o600 });
  fs.renameSync(temp, state);
  const timer = setInterval(() => {
    try {
      if (fs.readFileSync(stop, 'utf8').trim() !== nonce) return;
      clearInterval(timer);
      fs.rmSync(stop, { force: true });
      quit();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Crew launch control unavailable');
    }
  }, 250);
  timer.unref();
  process.on('exit', () => {
    try {
      if (JSON.parse(fs.readFileSync(state, 'utf8')).nonce === nonce) fs.rmSync(state, { force: true });
    } catch {}
  });
}

// Node file modes do not restrict a Windows DACL. Use a protected,
// user-only DACL, inheritable by new files in the directory.
export function protectPairingPath(file: string, directory = false): void {
  const stat = fs.lstatSync(file);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) {
    throw new Error('Invalid pairing storage path');
  }
  if (process.platform !== 'win32') {
    fs.chmodSync(file, directory ? 0o700 : 0o600);
    return;
  }
  const powershell = path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    '$ErrorActionPreference = "Stop"',
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$acl = Get-Acl -LiteralPath $env:BD_PAIRING_ACL_PATH',
    '$acl.SetSecurityDescriptorSddlForm(("D:P(A;" + $env:BD_PAIRING_ACL_FLAGS + ";FA;;;" + $sid + ")"), [Security.AccessControl.AccessControlSections]::Access)',
    'Set-Acl -LiteralPath $env:BD_PAIRING_ACL_PATH -AclObject $acl',
  ].join('; ');
  execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
    env: { ...process.env, BD_PAIRING_ACL_PATH: file, BD_PAIRING_ACL_FLAGS: directory ? 'OICI' : '' },
    stdio: 'ignore', windowsHide: true, timeout: 10_000,
  });
}

export function portableServerPairing(): string[] {
  const dir = path.join(crewProfile, 'pairing');
  const files = [path.join(dir, 'server.key'), path.join(crewProfile, 'server.key')];
  if (root && mode === 'serv') {
    const id = createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex');
    const file = path.join(dir, id + '.key');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    files.push(file);
  }
  return [...new Set(files.flatMap((file) => {
    let value: string;
    try { value = fs.readFileSync(file, 'utf8').trim(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('Invalid stored server pairing key');
    return [value];
  }))];
}
