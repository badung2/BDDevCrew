import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { gzipSync } from 'node:zlib';
import type { IncomingMessage, ServerResponse } from 'node:http';

const COOKIE = '__Secure-bdcrew-mobile';
const PROXY_HEADER = 'x-bddevcrew-mobile-proxy';
const TOKEN = /^[A-Za-z0-9_-]{43}$/u;
const COOKIE_TOKEN = /^[A-Za-z0-9_-]{16,64}\.\d{10,12}\.[A-Za-z0-9_-]{43}$/u;
const BASE = '/mobile/';
export const MOBILE_WS_PATH = '/mobile/ws';
const PAIR_BODY_MAX = 4096;
const SESSION_AGE_SEC = 30 * 24 * 60 * 60; // 30 days
const PAIR_WINDOW = 10 * 60 * 1000;

const TYPES: Record<string, string> = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'app.css': 'text/css; charset=utf-8',
  'manifest.webmanifest': 'application/manifest+json; charset=utf-8',
  'sw.js': 'text/javascript; charset=utf-8',
  'icon-192.png': 'image/png',
  'icon-512.png': 'image/png',
  'icon-maskable.png': 'image/png',
};

const COMPRESSIBLE = new Set(['index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'sw.js']);

class MobileError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

const deny = () => new MobileError(403, 'DENIED', '허용되지 않은 요청이야.');
const bad = () => new MobileError(400, 'BAD_REQUEST', '요청 형식이 올바르지 않습니다.');
const limited = () => new MobileError(429, 'RATE_LIMIT', '요청이 많습니다. 잠시 뒤에 다시 해 주세요.');

const sameSecret = (received: unknown, expected: string): boolean => {
  if (typeof received !== 'string' || !expected) return false;
  const a = Buffer.from(received, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
};

interface Counter { count: number; start: number }

function increment(counter: Counter, now: number, window: number, max: number) {
  if (now - counter.start >= window) {
    counter.start = now;
    counter.count = 0;
  }
  if (counter.count >= max) throw limited();
  counter.count++;
}

function json(res: ServerResponse, status: number, value: unknown) {
  const encoded = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(encoded);
}

function object(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some((key) => !keys.includes(key))) throw bad();
  return row;
}

async function readJson(req: IncomingMessage, max: number) {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] || '') ||
      req.headers['content-encoding']) throw bad();
  if (req.headers['content-length'] !== undefined && Number(req.headers['content-length']) > max) {
    throw new MobileError(413, 'TOO_LARGE', '요청이 너무 커.');
  }
  const chunks: Buffer[] = [];
  let length = 0;
  const deadline = setTimeout(() => req.destroy(), 5000);
  try {
    for await (const buffer of req.iterator({ destroyOnReturn: false })) {
      const part = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
      length += part.length;
      if (length > max) throw new MobileError(413, 'TOO_LARGE', '요청이 너무 커.');
      chunks.push(part);
    }
  } finally {
    clearTimeout(deadline);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw bad();
  }
}

export interface MobileHttpController {
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  authorizeUpgrade: (req: IncomingMessage) => { sessionId: string } | null;
  onSessionRevoked: (listener: (sessionId: string) => void) => () => void;
}

export function createMobileHttp(options: {
  origin: URL;
  pairing: string;
  proxyToken: string;
  interactivePairing?: string;
  serverPairing?: string;
  assets: Record<string, string>; // Build-local, base64, never user-supplied.
  now?: () => number;
  serverInfo?: { version?: string; updateStatus?: 'unknown' | 'current' | 'updated' | 'unavailable' };
}): MobileHttpController {
  const { origin, pairing, proxyToken, interactivePairing, serverPairing } = options;
  const httpHost = origin.host.toLowerCase();
  const version = options.serverInfo?.version;
  const updateStatus = options.serverInfo?.updateStatus ?? 'unknown';
  const serverInfo = {
    ...(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]{1,32})?$/u.test(version ?? '') ? { version } : {}),
    updateStatus,
  };
  const now = options.now ?? Date.now;

  const rawAssets = new Map<string, { raw: Buffer; gzip?: Buffer }>();
  for (const name of Object.keys(TYPES)) {
    if (!Object.hasOwn(options.assets, name)) continue;
    const raw = Buffer.from(options.assets[name], 'base64');
    const gzip = COMPRESSIBLE.has(name) && raw.byteLength >= 1024 ? gzipSync(raw, { level: 6 }) : undefined;
    rawAssets.set(name, { raw, gzip });
  }

  if (
    origin.protocol !== 'https:' ||
    origin.origin !== origin.href.slice(0, -1) ||
    !TOKEN.test(pairing) ||
    !TOKEN.test(proxyToken) ||
    rawAssets.size !== Object.keys(TYPES).length ||
    (interactivePairing !== undefined &&
      (!TOKEN.test(interactivePairing) || interactivePairing === pairing || interactivePairing === proxyToken))
  ) {
    throw new Error('Invalid mobile origin, proxy marker, pairing format, or missing mobile assets');
  }

  const validCodes = [pairing, interactivePairing, serverPairing].filter(
    (code): code is string => typeof code === 'string' && TOKEN.test(code)
  );

  // Derive cookie signing key from active pairing secrets so restarts preserve sessions,
  // while rotating any mobile pairing code immediately invalidates all prior cookies.
  const signingKey = createHash('sha256')
    .update('bddevcrew-mobile-session-v2:')
    .update(pairing)
    .update(':')
    .update(interactivePairing ?? '')
    .digest();

  const revokedIds = new Set<string>();
  const revokeListeners = new Set<(sessionId: string) => void>();
  const clientPair = new Map<string, Counter>();
  const globalPair = { start: now(), count: 0 };

  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self' wss://${origin.host}`,
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "frame-src 'self' data:",
    "manifest-src 'self'",
    "worker-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');

  const signToken = (sid: string, expSec: number): string => {
    const payload = `${sid}.${expSec}`;
    const sig = createHmac('sha256', signingKey).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  };

  const verifyCookie = (req: IncomingMessage): { sid: string; expSec: number } | null => {
    const cookies = (req.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(COOKIE + '='));
    if (cookies.length !== 1) return null;
    const value = cookies[0].slice(COOKIE.length + 1);
    if (!COOKIE_TOKEN.test(value)) return null;
    const parts = value.split('.');
    if (parts.length !== 3) return null;
    const [sid, expRaw, sig] = parts;
    const expSec = Number(expRaw);
    if (!Number.isSafeInteger(expSec) || expSec * 1000 <= now()) return null;
    if (revokedIds.has(sid)) return null;
    const expectedSig = createHmac('sha256', signingKey).update(`${sid}.${expRaw}`).digest('base64url');
    if (!sameSecret(sig, expectedSig)) return null;
    return { sid, expSec };
  };

  const formatCookie = (value: string, maxAgeSec: number) =>
    `${COOKIE}=${value}; Path=/mobile/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSec}`;

  const verifyEdge = (req: IncomingMessage): boolean => {
    const loopback =
      req.socket.remoteAddress === '127.0.0.1' ||
      req.socket.remoteAddress === '::1' ||
      req.socket.remoteAddress === '::ffff:127.0.0.1';
    return (
      loopback &&
      req.headers.host?.toLowerCase() === httpHost &&
      sameSecret(req.headers[PROXY_HEADER], proxyToken) &&
      req.headers['x-forwarded-proto'] === 'https'
    );
  };

  const revokeSid = (sid: string) => {
    if (revokedIds.size >= 4096) revokedIds.clear();
    revokedIds.add(sid);
    const sessionId = 'mobile:' + sid;
    for (const listener of revokeListeners) {
      try { listener(sessionId); } catch {}
    }
  };

  return {
    onSessionRevoked(listener) {
      revokeListeners.add(listener);
      return () => { revokeListeners.delete(listener); };
    },

    authorizeUpgrade(req: IncomingMessage) {
      if (req.url !== MOBILE_WS_PATH) return null;
      if (!verifyEdge(req)) return null;
      if (req.headers.origin !== origin.origin) return null;
      const verified = verifyCookie(req);
      if (!verified) return null;
      return { sessionId: 'mobile:' + verified.sid };
    },

    async handle(req: IncomingMessage, res: ServerResponse) {
      try {
        const reqPath = req.url;
        if (reqPath !== '/mobile' && !reqPath?.startsWith(BASE)) {
          res.writeHead(404).end();
          return;
        }
        if (!verifyEdge(req)) {
          res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
          return;
        }

        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Security-Policy', csp);
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Frame-Options', 'DENY');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

        const isGet = req.method === 'GET';
        if (isGet && reqPath === '/mobile') {
          res.writeHead(308, { Location: BASE }).end();
          return;
        }

        const route = (reqPath?.slice(BASE.length) || '').split('?', 1)[0];
        if (isGet && !route.startsWith('api/')) {
          const assetName = route || 'index.html';
          const asset = rawAssets.get(assetName);
          if (!asset) {
            res.writeHead(404).end();
            return;
          }
          const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
          if (acceptsGzip && asset.gzip) {
            res.writeHead(200, {
              'Content-Type': TYPES[assetName],
              'Content-Encoding': 'gzip',
              'Content-Length': asset.gzip.byteLength,
              Vary: 'Accept-Encoding',
            }).end(asset.gzip);
          } else {
            res.writeHead(200, {
              'Content-Type': TYPES[assetName],
              'Content-Length': asset.raw.byteLength,
            }).end(asset.raw);
          }
          return;
        }

        const requestOrigin = req.headers.origin;
        const site = req.headers['sec-fetch-site'];
        if (((req.method === 'POST' || requestOrigin) && requestOrigin !== origin.origin) || (site && site !== 'same-origin')) {
          throw deny();
        }

        const verified = verifyCookie(req);

        if (isGet && route === 'api/status') {
          if (verified) {
            json(res, 200, { paired: true, scope: 'full', wsPath: MOBILE_WS_PATH, ...serverInfo });
          } else {
            json(res, 200, { paired: false });
          }
          return;
        }

        if (req.method !== 'POST' || (route !== 'api/pair' && route !== 'api/logout')) {
          throw new MobileError(404, 'NOT_FOUND', '이 주소는 사용할 수 없습니다.');
        }

        if (route === 'api/pair') {
          const time = now();
          for (const [id, counter] of clientPair) {
            if (time - counter.start >= PAIR_WINDOW) clientPair.delete(id);
          }
          increment(globalPair, time, PAIR_WINDOW, 100);
          const ip = req.headers['cf-connecting-ip'];
          const identity = typeof ip === 'string' && isIP(ip) && (clientPair.has(ip) || clientPair.size < 128) ? ip : '';
          const counter = clientPair.get(identity) ?? { start: time, count: 0 };
          clientPair.set(identity, counter);
          increment(counter, time, PAIR_WINDOW, 16);

          const params = object(await readJson(req, PAIR_BODY_MAX), ['code']);
          const suppliedCode = typeof params.code === 'string' ? params.code.trim() : '';
          const matched = validCodes.some((expected) => sameSecret(suppliedCode, expected));
          if (!matched) {
            throw new MobileError(401, 'NOT_PAIRED', '페어링 코드가 맞지 않습니다.');
          }

          if (verified) revokeSid(verified.sid);
          const sid = randomBytes(18).toString('base64url');
          const expSec = Math.floor(time / 1000) + SESSION_AGE_SEC;
          const cookieVal = signToken(sid, expSec);
          res.setHeader('Set-Cookie', formatCookie(cookieVal, SESSION_AGE_SEC));
          json(res, 200, { paired: true, scope: 'full', wsPath: MOBILE_WS_PATH, ...serverInfo });
          return;
        }

        // api/logout
        object(await readJson(req, PAIR_BODY_MAX), []);
        if (verified) revokeSid(verified.sid);
        res.setHeader('Set-Cookie', formatCookie('', 0));
        json(res, 200, { paired: false });
      } catch (err) {
        if (res.destroyed || res.writableEnded) return;
        if (!req.complete) {
          res.setHeader('Connection', 'close');
          req.resume();
        }
        if (err instanceof MobileError) {
          json(res, err.status, { error: { code: err.code, message: err.message } });
        } else {
          json(res, 500, { error: { code: 'INTERNAL', message: '서버가 요청을 처리하지 못했습니다.' } });
        }
      }
    },
  };
}
