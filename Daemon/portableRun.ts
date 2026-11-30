import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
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

export function portableServerPairing(): string {
  const fresh = () => randomBytes(32).toString('base64url');
  if (!root || mode !== 'serv') return fresh();
  const id = require('node:crypto').createHash('sha256').update(path.resolve(root).toLowerCase()).digest('hex');
  const file = path.join(crewProfile, 'pairing', id + '.key');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try { fs.writeFileSync(file, fresh(), { flag: 'wx', mode: 0o600 }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
  const value = fs.readFileSync(file, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error('Invalid stored portable pairing code');
  return value;
}
