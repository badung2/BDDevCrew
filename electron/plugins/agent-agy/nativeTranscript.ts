import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_STEPS = 512;
const MAX_PAYLOAD_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_DB_BYTES = 128 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export interface NativeAgyDisplayStep {
  step_index: number;
  type: 'USER_INPUT' | 'PLANNER_RESPONSE';
  created_at: string;
  content?: string;
  tool_calls?: Array<{ id?: string; name: string }>;
}

interface WireField {
  id: number;
  value: bigint | Uint8Array;
}

// Antigravity does not publish this storage schema. Decode only the user-facing
// subset independently documented in session-migrate/docs/antigravity-format.md.
function fields(input: Uint8Array): WireField[] {
  const result: WireField[] = [];
  let offset = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; shift < 70n && offset < input.length; shift += 7n) {
      const byte = input[offset++];
      if (shift === 63n && byte > 1) break;
      value |= BigInt(byte & 127) << shift;
      if ((byte & 128) === 0) return value;
    }
    throw new Error('Invalid Antigravity protobuf varint');
  };

  while (offset < input.length) {
    if (result.length >= 4096) throw new Error('Antigravity protobuf field limit');
    const tag = varint();
    const id = Number(tag >> 3n);
    if (id < 1 || id > 0x1fffffff) throw new Error('Invalid Antigravity protobuf field');
    const wire = Number(tag & 7n);
    if (wire === 0) {
      result.push({ id, value: varint() });
      continue;
    }
    const size = wire === 1 ? 8 : wire === 5 ? 4 : wire === 2 ? Number(varint()) : -1;
    if (size < 0 || size > input.length - offset) throw new Error('Invalid Antigravity protobuf length');
    if (wire === 2) result.push({ id, value: input.subarray(offset, offset + size) });
    offset += size;
  }
  return result;
}

function bytes(fields: WireField[], id: number): Uint8Array | undefined {
  return fields.find((f) => f.id === id && f.value instanceof Uint8Array)?.value as Uint8Array | undefined;
}

function userText(fields: WireField[], id: number): string | undefined {
  const value = bytes(fields, id);
  if (!value) return undefined;
  try {
    return utf8.decode(value);
  } catch {
    return undefined;
  }
}

function timestamp(metadata: Uint8Array | undefined, fallback: number): string {
  try {
    const stamp = metadata && bytes(fields(metadata), 1);
    if (stamp) {
      const entries = fields(stamp);
      const seconds = Number(entries.find((f) => f.id === 1 && typeof f.value === 'bigint')?.value);
      const nanos = Number(entries.find((f) => f.id === 2 && typeof f.value === 'bigint')?.value ?? 0);
      if (seconds > 0 && nanos >= 0 && nanos < 1e9) return new Date(seconds * 1000 + nanos / 1e6).toISOString();
    }
  } catch {
    // A malformed timestamp must not hide otherwise readable chat.
  }
  return new Date(fallback).toISOString();
}

function decodeStep(
  idx: number,
  type: number,
  payload: Uint8Array,
  metadata: Uint8Array | undefined,
  fallbackTimestamp: number,
): NativeAgyDisplayStep | undefined {
  const envelope = fields(payload);
  if (!envelope.some((entry) => entry.id === 1 && entry.value === BigInt(type))) return undefined;
  const user = type === 14;
  const body = bytes(envelope, user ? 19 : 20);
  if (!body) return undefined;
  const display = fields(body);
  const content = userText(display, user ? 2 : 1);
  const toolCalls: NativeAgyDisplayStep['tool_calls'] = [];
  if (!user) {
    for (const field of display) {
      if (field.id !== 7 || !(field.value instanceof Uint8Array)) continue;
      try {
        const call = fields(field.value);
        const name = userText(call, 2);
        if (name) toolCalls.push({ id: userText(call, 1), name });
      } catch {
        // Tool metadata may drift; keep the visible assistant reply.
      }
    }
  }
  if (!content?.trim() && toolCalls.length === 0) return undefined;
  return {
    step_index: idx,
    type: user ? 'USER_INPUT' : 'PLANNER_RESPONSE',
    created_at: timestamp(metadata ?? bytes(envelope, 5), fallbackTimestamp),
    content,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
}

export function readNativeAgySteps(conversationId: string, home = os.homedir(), userIndices?: number[]): NativeAgyDisplayStep[] {
  if (!UUID_RE.test(conversationId)) return [];
  let db: import('node:sqlite').DatabaseSync | undefined;
  try {
    const root = fs.realpathSync(path.join(home, '.gemini', 'antigravity-cli', 'conversations'));
    const entry = path.join(root, conversationId + '.db');
    const stat = fs.lstatSync(entry);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_DB_BYTES) return [];
    const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
    db = new DatabaseSync(entry, { readOnly: true });
    if (!db.prepare('SELECT 1 FROM trajectory_meta WHERE cascade_id = ? COLLATE NOCASE').get(conversationId)) return [];
    // Count input boundaries independently of the bounded display payload reader.
    if (userIndices) {
      for (const row of db.prepare('SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx').iterate()) {
        userIndices.push(Number(row.idx));
      }
    }
    const select = db.prepare(
      'SELECT idx, step_type, ' +
      'CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload, ' +
      'CASE WHEN length(metadata) <= ? THEN metadata END AS metadata ' +
      'FROM steps WHERE step_type IN (14, 15) ORDER BY idx DESC LIMIT ?'
    );
    const out: NativeAgyDisplayStep[] = [];
    let budget = MAX_TOTAL_BYTES;
    for (const row of select.iterate(MAX_PAYLOAD_BYTES, 32768, MAX_STEPS)) {
      if (!(row.payload instanceof Uint8Array)) continue;
      const metadata = row.metadata instanceof Uint8Array ? row.metadata : undefined;
      budget -= row.payload.byteLength + (metadata?.byteLength ?? 0);
      if (budget < 0) break;
      try {
        const step = decodeStep(Number(row.idx), Number(row.step_type), row.payload, metadata, stat.mtimeMs);
        if (step) out.push(step);
      } catch {
        // Skip unsupported rows; never interpret a private or corrupt blob as text.
      }
    }
    return out.reverse();
  } catch {
    // Missing, locked, incompatible DB, or a runtime without optional node:sqlite.
    // The caller can still use the JSONL display log where available.
    return [];
  } finally {
    db?.close();
  }
}
