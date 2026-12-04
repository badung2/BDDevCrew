import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { exchangePairingCode } from './pairingExchange';
import { randomUUID } from 'node:crypto';
import { LOCAL_SERV_PATH } from '../Daemon/localServ';
import { app, safeStorage } from 'electron';
import type { RemoteTarget } from '../Daemon/client';

export const LOCAL_HOST = 'local';
export type SavedServer = { id: string; name: string; url: string; code: string };
export type ConnectionCatalog = { selectedId: string; servers: SavedServer[] };
export type ConnectionChange =
  | { action: 'save'; name: string; url: string; pairingCode: string }
  | { action: 'remove' | 'select'; id: string };
const file = () => path.join(app.getPath('userData'), 'connection.json');

export function readConnection(): ConnectionCatalog {
  try {
    const data = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (Array.isArray(data.servers)) {
      const servers = (data.servers as SavedServer[]).filter((v) => v &&
        /^(legacy|[a-f0-9-]{36})$/.test(v.id) && typeof v.name === 'string' &&
        typeof v.url === 'string' && typeof v.code === 'string');
      return { selectedId: servers.some((server) => server.id === data.selectedId) ? data.selectedId : LOCAL_HOST,
        servers: servers.map(({ id, name, url, code }) => ({ id, name, url, code })) };
    }
    if (data.url && data.code) {
      return { selectedId: data.mode === 'remote' ? 'legacy' : LOCAL_HOST,
        servers: [{ id: 'legacy', name: new URL(data.url).hostname, url: data.url, code: data.code }] };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { selectedId: LOCAL_HOST, servers: [] };
}

function decrypt(value: string) { return safeStorage.decryptString(Buffer.from(value, 'base64')); }
function encrypt(value: string) { return safeStorage.encryptString(value).toString('base64'); }
export function getSavedRemote(server: SavedServer): RemoteTarget {
  return { url: server.url, code: decrypt(server.code) };
}

export function writeConnection(next: ConnectionCatalog) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = file() + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, file());
  } finally { fs.rmSync(tmp, { force: true }); }
}

export async function saveServer(catalog: ConnectionCatalog, input: Extract<ConnectionChange, {action: 'save'}>,
    verify: (target: RemoteTarget) => Promise<void>) {
  const url = new URL(input.url.trim());
  if ((url.protocol !== 'wss:' && !(url.protocol === 'ws:' && url.hostname === '127.0.0.1')) ||
      url.username || url.password || url.hash || url.search || url.href.length > 500 ||
      url.pathname === LOCAL_SERV_PATH) {
    throw new Error('서버 주소는 인증 정보가 없는 원격 WebSocket 주소여야 해.');
  }
  const previous = catalog.servers.find((server) => server.url === url.href);
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 보안 저장소를 사용할 수 없어.');
  const enteredCode = input.pairingCode.trim();
  const credential = enteredCode || (previous ? decrypt(previous.code) : '');
  if (!/^[A-Za-z0-9_-]{43}$/.test(credential)) throw new Error('서버 콘솔의 페어링 코드를 확인해 줘.');
  const code = enteredCode ? await exchangePairingCode(url, credential, os.hostname()) : credential;
  // Match the authenticated daemon before replacing even an existing entry.
  await verify({ url: url.href, code });
  const server: SavedServer = {
    id: previous?.id || randomUUID(),
    name: input.name.trim().slice(0, 80) || previous?.name || url.hostname,
    url: url.href,
    code: enteredCode ? encrypt(code) : previous!.code,
  };
  writeConnection({ ...catalog, servers: previous
    ? catalog.servers.map((item) => item.id === server.id ? server : item)
    : [...catalog.servers, server] });
}
