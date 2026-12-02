import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { crewProfile } from './profile';

export const DEFAULT_SERV_PORT = 17263;
export const LOCAL_SERV_PATH = '/_bddevcrew_local';
const dir = crewProfile;
const file = path.join(dir, 'local-serv.json');
interface Endpoint { pid: number; port: number | null; key: string }

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

function readEndpoint(): Endpoint | null {
  let text: string;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (missing(error)) return null; throw error; }
  const e: Endpoint = JSON.parse(text);
  if (!Number.isInteger(e.pid) || e.pid <= 0 || (e.port !== null && (!Number.isInteger(e.port) || e.port < 1024 || e.port > 65535)) || !/^[A-Za-z0-9_-]{43}$/.test(e.key)) {
    throw new Error('크루의 로컬 서버 등록 정보가 올바르지 않습니다.');
  }
  return e;
}

function claim(filename: string, contents: string): () => void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stage = filename + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(stage, contents, { flag: 'wx', mode: 0o600 });
    fs.linkSync(stage, filename);
  } finally { fs.rmSync(stage, { force: true }); }
  const release = () => {
    try { if (fs.readFileSync(filename, 'utf8') === contents) fs.unlinkSync(filename); } catch {}
  };
  process.once('exit', release);
  return release;
}

export function claimWindowsUI(): (() => void) | null {
  const lock = path.join(dir, 'ui.lock');
  try {
    const before = Number(fs.readFileSync(lock, 'utf8'));
    if (Number.isInteger(before) && before > 0 && alive(before)) return null;
    fs.unlinkSync(lock);
  } catch (error) { if (!missing(error)) throw error; }
  try { return claim(lock, String(process.pid)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
}

export function reserveDaemon(port: number | null): Endpoint {
  const e = { pid: process.pid, port, key: randomBytes(32).toString('base64url') };
  const previous = readEndpoint();
  if (previous) {
    if (alive(previous.pid)) throw new Error('이미 이 Windows 계정에 크루 데몬이 실행 중이야.');
    fs.unlinkSync(file);
  }
  try { claim(file, JSON.stringify(e)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('이미 다른 크루 데몬이 시작 중이야.');
    throw error;
  }
  return e;
}

function activeEndpoint(e: Endpoint | null) {
  if (!e || !alive(e.pid)) return null;
  if (e.port === null) throw new Error('다른 UI의 로컬 자식 데몬이 아직 실행 중이야.');
  return { ...e, port: e.port };
}

export async function getLocalServ() {
  const existing = activeEndpoint(readEndpoint());
  if (existing) return existing;
  const port = Number(process.env.BDDEVCREW_PORT || DEFAULT_SERV_PORT);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid BDDEVCREW_PORT');
  // Do not spawn a second daemon when an older / other-account server has no discovery file.
  const busy = await new Promise<boolean>((resolve) => {
    const probe = net.connect(port, '127.0.0.1');
    const finish = (value: boolean) => { probe.destroy(); resolve(value); };
    probe.once('connect', () => finish(true));
    probe.once('error', (err: NodeJS.ErrnoException) => finish(err.code !== 'ECONNREFUSED'));
    probe.setTimeout(650, () => finish(true));
  });
  const late = activeEndpoint(readEndpoint());
  if (late) return late;
  if (busy) throw new Error('크루 서버 포트가 이미 사용 중이야. 같은 Windows 계정에서 최신 크루 서버로 다시 시작해 주세요.');
  return null;
}
