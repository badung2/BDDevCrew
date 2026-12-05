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

type RpcFailure = { requestId: string; stage: string; payload: unknown; safeError?: { code: string; message: string } };

function rpcDetails(method: string, error: unknown, { requestId, stage, payload, safeError }: RpcFailure) {
  const params = payload as Record<string, unknown> | null | undefined;
  const sessions: Record<string, string> = {};
  for (const key of ['sessionId', 'tabSessionId', 'externalSessionId', 'agyConversationId']) {
    const id = params?.[key];
    if (typeof id === 'string' && id) {
      const prefix = /^(?:sess_(?:bot_)?)?([0-9a-f]{8})-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.exec(id)?.[1];
      sessions[key] = prefix ? prefix + '…' : '[redacted]';
    }
  }
  // Provider messages are arbitrary text, including unlabeled prompts and credentials. Keep only known-safe messages.
  const nativeName = error instanceof TypeError ? 'TypeError' : error instanceof RangeError ? 'RangeError'
    : error instanceof SyntaxError ? 'SyntaxError' : 'Error';
  const stack: string[] = [];
  if (error instanceof Error && typeof error.stack === 'string') {
    for (const line of error.stack.split('\n').slice(1)) {
      const frame = /^\s+at (?:[^()]* \()?[^()\r\n]*?([\\/]|node:)([\w.-]+\.(?:[cm]?js|tsx?)|[\w/]+):(\d+):(\d+)\)?\s*$/.exec(line);
      if (frame) stack.push('at ' + (frame[1] === 'node:' ? 'node:' : '') + frame[2] + ':' + frame[3] + ':' + frame[4]);
      if (stack.length === 5) break;
    }
  }
  return JSON.stringify({ requestId, method, stage, ...sessions, code: safeError?.code,
    message: safeError?.message ?? nativeName + ': [상세 메시지 제거]', stack });
}

export function writeError(kind: 'ui' | 'daemon', tag: string, error: unknown, rpc?: RpcFailure) {
  try {
    const root = path.join(crewProfile, 'logs');
    fs.mkdirSync(root, { recursive: true });
    const file = path.join(root, kind + '-error.log');
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size || 0) > 2_000_000) {
      fs.rmSync(file + '.1', { force: true });
      fs.renameSync(file, file + '.1');
    }
    if (rpc) {
      fs.appendFileSync(file, `${formatLocalTimestamp()} ${rpcDetails(tag, error, rpc)}\n`);
      return;
    }
    // Error classes and system codes only. Provider errors may include request text or credentials.
    const err = error as NodeJS.ErrnoException | undefined;
    const safe = (s: unknown) => String(s || '').replace(/[^a-z0-9:._-]/gi, '').slice(0, 96);
    fs.appendFileSync(file, `${formatLocalTimestamp()} ${safe(tag)} ${safe(err?.name) || 'Error'} ${safe(err?.code)}\n`);
  } catch { /* Logging must not crash either process. */ }
}
