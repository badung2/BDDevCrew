import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { crewProfile } from './profile';
import { protectPairingPath } from './portableRun';

export type DeviceKind = 'desktop' | 'mobile';
type Device = { id: string; label: string; kind: DeviceKind; createdAt: string; lastSeenAt: string };
type StoredDevice = Device & { tokenHash: string };
export const DEVICE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const digest = (token: string) => createHash('sha256').update(token).digest();
const publicDevice = ({ id, label, kind, createdAt, lastSeenAt }: StoredDevice): Device =>
  ({ id, label, kind, createdAt, lastSeenAt });

// One writer per profile: the standalone daemon holds the profile reservation.
export function createPairedDevices(profile = crewProfile) {
  const dir = path.join(profile, 'pairing');
  const file = path.join(dir, 'devices.json');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  protectPairingPath(dir, true);
  let devices: StoredDevice[] = [];
  try {
    protectPairingPath(file);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data) || data.some((d) => !d ||
        typeof d.id !== 'string' || !/^[a-f0-9-]{36}$/.test(d.id) ||
        typeof d.label !== 'string' || (d.kind !== 'desktop' && d.kind !== 'mobile') ||
        typeof d.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(d.tokenHash) ||
        typeof d.createdAt !== 'string' || !Number.isFinite(Date.parse(d.createdAt)) ||
        typeof d.lastSeenAt !== 'string' || !Number.isFinite(Date.parse(d.lastSeenAt))) ||
        new Set(data.map((d) => d.id)).size !== data.length ||
        new Set(data.map((d) => d.tokenHash)).size !== data.length) {
      throw new Error('Invalid paired device store');
    }
    devices = data.map((d) => ({ ...publicDevice(d), tokenHash: d.tokenHash }));
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }

  function save(next: StoredDevice[]) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      // The directory's Windows DACL is inheritable. POSIX uses mode 0600.
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true });
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch { /* Preserve the original write error. */ }
      throw error;
    }
    devices = next;
  }
  function issueDeviceToken(label: string | undefined, kind: DeviceKind, previousId?: string) {
    if (previousId !== undefined && !devices.some((d) => d.id === previousId && d.kind === kind)) {
      throw new Error('Paired device not found');
    }
    const token = randomBytes(32).toString('base64url');
    const id = randomUUID();
    const at = new Date().toISOString();
    save([...devices.filter((d) => d.id !== previousId), { id, label: label?.trim().slice(0, 80) || kind, kind,
      tokenHash: digest(token).toString('hex'), createdAt: at, lastSeenAt: at }]);
    return { token, deviceId: id };
  }

  return {
    issueDeviceToken(label: string | undefined, kind: DeviceKind) {
      return issueDeviceToken(label, kind);
    },
    replaceDeviceToken(previousId: string, label: string | undefined, kind: DeviceKind) {
      return issueDeviceToken(label, kind, previousId);
    },
    verifyDeviceToken(token: unknown, kind?: DeviceKind): Device | null {
      if (typeof token !== 'string' || !DEVICE_TOKEN.test(token)) return null;
      const hash = digest(token);
      const match = devices.find((d) => (!kind || kind === d.kind) &&
        timingSafeEqual(Buffer.from(d.tokenHash, 'hex'), hash));
      if (!match) return null;
      // Activity writes are throttled and best-effort; an I/O error must not break auth.
      const now = Date.now();
      if (now - Date.parse(match.lastSeenAt) >= 300_000) {
        const updated = { ...match, lastSeenAt: new Date(now).toISOString() };
        try { save(devices.map((d) => d === match ? updated : d)); return publicDevice(updated); }
        catch { /* Keep the last successfully persisted timestamp. */ }
      }
      return publicDevice(match);
    },
    listDevices() { return devices.map(publicDevice); },
    revokeDevice(id: string) {
      const next = devices.filter((d) => d.id !== id);
      if (next.length === devices.length) return false;
      save(next);
      return true;
    },
  };
}
export type PairedDevices = ReturnType<typeof createPairedDevices>;
