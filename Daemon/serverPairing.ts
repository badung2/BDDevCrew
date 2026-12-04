import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { PairedDevices } from './pairedDevices';
import { enforcePairRate, PairHttpError, readPairRequest, sameSecret } from './pairHttp';

export function desktopPairingPaths(wsPath: string): ReadonlySet<string> {
  const prefixed = wsPath.replace(/\/+$/, '') + '/api/pair';
  // Never shadow a route guarded by the mobile proxy marker and origin checks.
  return new Set(prefixed.startsWith('/mobile/') ? ['/api/pair'] : ['/api/pair', prefixed]);
}

export function createServerPairing(devices: PairedDevices, onRotate: (code: string) => void) {
  const freshCode = () => randomBytes(32).toString('base64url');
  let activePairingCode = freshCode();
  // The standalone listener is loopback-only; Cloudflare supplies the client IP.
  // The global cap also applies if the per-client header is spoofed or absent.
  const rateLimit = enforcePairRate((req) => req.headers['cf-connecting-ip'] || req.socket.remoteAddress);
  const consume = (code: string) => {
    if (!sameSecret(code, activePairingCode)) return false;
    activePairingCode = freshCode();
    onRotate(activePairingCode);
    return true;
  };
  return {
    code: () => activePairingCode,
    consume,
    async handle(req: IncomingMessage, res: ServerResponse) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      try {
        rateLimit(req);
        const { code, label } = await readPairRequest(req);
        // Compare, rotate and persist in the same turn, shared with the mobile route.
        if (!consume(code)) throw new PairHttpError(401, 'NOT_PAIRED', '페어링 코드가 맞지 않습니다.');
        res.end(JSON.stringify({ ok: true, ...devices.issueDeviceToken(label, 'desktop') }));
      } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        if (!req.complete) { res.setHeader('Connection', 'close'); req.resume(); }
        res.statusCode = error instanceof PairHttpError ? error.status : 500;
        res.end(JSON.stringify({ ok: false, error: error instanceof PairHttpError ? error.code : 'INTERNAL' }));
      }
    },
  };
}
