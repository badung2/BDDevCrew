import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

const BODY_MAX = 4096;
const WINDOW = 10 * 60 * 1000;
export class PairHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
const bad = () => new PairHttpError(400, 'BAD_REQUEST', '요청 형식이 올바르지 않습니다.');
const tooLarge = () => new PairHttpError(413, 'TOO_LARGE', '요청이 너무 커.');

export function sameSecret(received: unknown, expected: string): boolean {
  if (typeof received !== 'string' || !expected) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function enforcePairRate(clientIp: (req: IncomingMessage) => unknown) {
  const counters = new Map<string, { start: number; count: number }>();
  const global = { start: 0, count: 0 };
  const limited = () => new PairHttpError(429, 'RATE_LIMIT', '요청이 많습니다. 잠시 뒤에 다시 해 주세요.');
  return (req: IncomingMessage, now = Date.now()) => {
    if (now - global.start >= WINDOW) { global.start = now; global.count = 0; }
    if (global.count >= 100) throw limited();
    for (const [id, counter] of counters) if (now - counter.start >= WINDOW) counters.delete(id);
    const ip = clientIp(req);
    const id = typeof ip === 'string' && isIP(ip) && (counters.has(ip) || counters.size < 128) ? ip : '';
    const counter = counters.get(id) ?? { start: now, count: 0 };
    if (counter.count >= 16) throw limited();
    counter.count++;
    global.count++;
    counters.set(id, counter);
  };
}

export function pairObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !keys.includes(key))) throw bad();
  return row;
}

export async function readPairJson(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
      req.headers['content-encoding']) throw bad();
  if (Number(req.headers['content-length']) > BODY_MAX) throw tooLarge();
  const chunks: Buffer[] = [];
  let length = 0;
  const deadline = setTimeout(() => req.destroy(), 5000);
  try {
    for await (const buffer of req.iterator({ destroyOnReturn: false })) {
      const part = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      length += part.length;
      if (length > BODY_MAX) throw tooLarge();
      chunks.push(part);
    }
  } finally { clearTimeout(deadline); }
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
  catch { throw bad(); }
}

export async function readPairRequest(req: IncomingMessage) {
  const { code, label } = pairObject(await readPairJson(req), ['code', 'label']);
  if (label !== undefined && typeof label !== 'string') throw bad();
  return { code: typeof code === 'string' ? code.trim() : '', label };
}
