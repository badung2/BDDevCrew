import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BOT_BUS, BOT_RPC, botHomeSessionId,
  type BotRecord, type BotSaveInput, type BotSchedule, type BotScheduleKind,
  type BotScheduleRun, type BotScheduleSaveInput, type BotStateSnapshot,
} from '../src/shared/botProtocol';
import { crewProfile } from './profile';
import type { Handler, Publish } from './runtime';
import type { BotScheduler } from './botScheduler';

const MINUTE = 60_000;
const personaFiles = {
  identityMd: 'IDENTITY.md', soulMd: 'SOUL.md', memoryMd: 'MEMORY.md', heartbeatMd: 'HEARTBEAT.md',
} as const;
const personaKeys = Object.keys(personaFiles) as Array<keyof typeof personaFiles>;
type StoredBot = BotRecord & { homeAdapterId?: string };

function cronField(source: string, min: number, max: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of source.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const [, range, stepText] = match;
    const step = stepText ? Number(stepText) : 1;
    const [a, b = a] = range === '*' ? [min, max] : range.split('-').map(Number);
    if (!Number.isSafeInteger(step) || step < 1 || a < min || b > max || a > b) return null;
    for (let n = a; n <= b; n += step) values.add(max === 7 && n === 7 ? 0 : n);
  }
  return values;
}

function onceTime(expr: string): number {
  if (/^\d+$/.test(expr)) return new Date(Number(expr)).getTime();
  const date = /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(expr);
  if (!date) return NaN;
  const midnight = new Date(date[1]);
  if (!Number.isFinite(+midnight) || midnight.toISOString().slice(0, 10) !== date[1]) return NaN;
  return Date.parse(expr);
}

/** Return the first occurrence strictly after fromMs; cron uses the daemon's local time zone. */
export function computeNextRunAt(kind: BotScheduleKind, expr: string, fromMs: number): number | null {
  if (!Number.isFinite(new Date(fromMs).getTime()) || typeof expr !== 'string') return null;
  expr = expr.trim();
  if (kind === 'interval') {
    const n = Number(expr);
    const at = fromMs + n * MINUTE;
    return /^\d+$/.test(expr) && Number.isSafeInteger(n) && n > 0 && Number.isFinite(new Date(at).getTime()) ? at : null;
  }
  if (kind === 'once') {
    const at = onceTime(expr);
    return at > fromMs ? at : null;
  }
  if (kind !== 'cron') return null;
  const fields = expr.split(/\s+/);
  if (fields.length !== 5) return null;
  const minute = cronField(fields[0], 0, 59);
  const hour = cronField(fields[1], 0, 23);
  const dom = cronField(fields[2], 1, 31);
  const month = cronField(fields[3], 1, 12);
  const dow = cronField(fields[4], 0, 7);
  if (!minute || !hour || !dom || !month || !dow) return null;
  const at = new Date((Math.floor(fromMs / MINUTE) + 1) * MINUTE);
  const end = new Date(at);
  end.setFullYear(end.getFullYear() + 9); // Covers leap-day gaps across non-leap century years.
  while (+at < +end) {
    const dayOfMonth = dom.has(at.getDate());
    const dayOfWeek = dow.has(at.getDay());
    const dayMatches = fields[2].startsWith('*') || fields[4].startsWith('*')
      ? dayOfMonth && dayOfWeek : dayOfMonth || dayOfWeek;
    if (!month.has(at.getMonth() + 1) || !dayMatches) {
      at.setHours(24, 0, 0, 0);
    } else {
      if (hour.has(at.getHours()) && minute.has(at.getMinutes())) return +at;
      at.setTime(+at + MINUTE);
    }
  }
  return null;
}

export function composeBotSystemPrompt(bot: BotRecord, isHeartbeat: boolean): string {
  return [
    ...personaKeys.filter((key) => (key !== 'heartbeatMd' || isHeartbeat) && bot[key].trim())
      .map((key) => `## ${personaFiles[key]}\n${bot[key]}`),
    ...(isHeartbeat ? ['특이사항이 없으면 정확히 HEARTBEAT_OK 만 응답하라'] : []),
  ].join('\n\n');
}

function safeId(id: string): string {
  if (typeof id !== 'string' || !/^[a-z0-9_-]{1,100}$/.test(id)
      || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(id)) throw new Error('Invalid bot or schedule ID');
  return id;
}

function decode<T>(row: Record<string, unknown> | undefined): T | undefined {
  return row ? JSON.parse(String(row.data)) as T : undefined;
}

function readPersonaBackup(file: string): Buffer | undefined {
  try { return fs.readFileSync(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

function replacePersonaFile(target: string, contents: Buffer | string) {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, contents, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(temp, target);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Could not write or clean up persona file'); }
    throw error;
  }
}

export function createBotStore(profile = crewProfile) {
  fs.mkdirSync(profile, { recursive: true });
  const db = new DatabaseSync(path.join(profile, 'bots.sqlite'));
  try {
    db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS bots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS bot_schedules (
        id TEXT PRIMARY KEY, botId TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL, nextRunAt INTEGER, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bot_schedules_due ON bot_schedules(enabled, nextRunAt);
      CREATE INDEX IF NOT EXISTS bot_schedules_bot ON bot_schedules(botId);
      CREATE TABLE IF NOT EXISTS bot_schedule_runs (
        id TEXT PRIMARY KEY, scheduleId TEXT NOT NULL REFERENCES bot_schedules(id) ON DELETE CASCADE,
        startedAt INTEGER NOT NULL, status TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS bot_schedule_runs_recent ON bot_schedule_runs(scheduleId, startedAt DESC);
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  function transaction<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const personaDir = (id: string) => path.join(profile, 'bots', safeId(id));
  const readBot = (id: string) => decode<StoredBot>(db.prepare('SELECT data FROM bots WHERE id=?').get(id));
  function loadPersona({ homeAdapterId: _adapter, ...bot }: StoredBot): BotRecord {
    for (const key of personaKeys) {
      try { bot[key] = fs.readFileSync(path.join(personaDir(bot.id), personaFiles[key]), 'utf8'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return bot;
  }
  function getBot(id: string): BotRecord | undefined {
    const bot = readBot(id);
    return bot && loadPersona(bot);
  }
  const putBot = (bot: StoredBot) => db.prepare(`
    INSERT INTO bots (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data
  `).run(bot.id, JSON.stringify(bot));

  function saveBot(input: BotSaveInput): BotRecord {
    if (typeof input?.name !== 'string' || !input.name.trim()) throw new Error('Bot name is required');
    const id = input.id === undefined ? randomUUID() : safeId(input.id);
    const old = getBot(id);
    const pickText = (value: unknown, fallback: string | null): string | null =>
      value === null ? null : typeof value === 'string' ? value : fallback;
    const bot: BotRecord = {
      id, name: input.name.trim(), description: typeof input.description === 'string' ? input.description : old?.description ?? '',
      isPrimary: typeof input.isPrimary === 'boolean' ? input.isPrimary : old?.isPrimary ?? false,
      harnessId: pickText(input.harnessId, old?.harnessId ?? null), model: pickText(input.model, old?.model ?? null),
      effort: pickText(input.effort, old?.effort ?? null), cwd: pickText(input.cwd, old?.cwd ?? null),
      identityMd: '', soulMd: '', memoryMd: '', heartbeatMd: '',
      autoClearMin: Number.isFinite(input.autoClearMin) ? Math.max(0, Number(input.autoClearMin)) : old?.autoClearMin ?? 0,
      kakaoRoom: pickText(input.kakaoRoom, old?.kakaoRoom ?? null),
      homeSessionId: botHomeSessionId(id), homeExternalSessionId: old?.homeExternalSessionId ?? null,
      lastActiveAt: old?.lastActiveAt ?? null,
      enabled: typeof input.enabled === 'boolean' ? input.enabled : old?.enabled ?? true,
      sortOrder: old?.sortOrder ?? Date.now(), updatedAt: Date.now(),
    };
    const sameHarness = old?.harnessId === bot.harnessId;
    if (old && !sameHarness) {
      bot.homeExternalSessionId = null;
      bot.lastActiveAt = null;
    }
    const folder = personaDir(id);
    // Read every original before touching any target, preserving the exact bytes on rollback.
    const backups = personaKeys.map((key) => {
      const target = path.join(folder, personaFiles[key]);
      return { key, target, previous: readPersonaBackup(target) };
    });
    const written: typeof backups = [];
    try {
      fs.mkdirSync(folder, { recursive: true });
      for (const backup of backups) {
        const { key, target, previous } = backup;
        // Reuse on-disk originals even when recreating metadata after DB loss.
        const supplied = typeof input[key] === 'string';
        bot[key] = supplied ? input[key]! : previous?.toString('utf8') ?? old?.[key] ?? '';
        if (!supplied && previous !== undefined) continue;
        replacePersonaFile(target, bot[key]);
        written.push(backup);
      }
      putBot({ ...bot, homeAdapterId: sameHarness ? readBot(id)?.homeAdapterId : undefined });
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const { target, previous } of written.reverse()) {
        try {
          if (previous === undefined) fs.rmSync(target, { force: true });
          else replacePersonaFile(target, previous);
        } catch (rollbackError) { rollbackErrors.push(rollbackError); }
      }
      if (rollbackErrors.length) {
        throw new AggregateError([error, ...rollbackErrors], 'Bot save failed and persona rollback was incomplete');
      }
      throw error;
    }
    return bot;
  }

  function patchBot(id: string, patch: Partial<BotRecord>): BotRecord | null {
    const bot = readBot(id);
    if (!bot) return null;
    Object.assign(bot, patch, { updatedAt: Date.now() });
    putBot(bot);
    return loadPersona(bot);
  }

  function checkAndAutoClear(id: string, now: number): boolean {
    const bot = readBot(id);
    if (!bot || bot.autoClearMin <= 0 || bot.lastActiveAt === null || now - bot.lastActiveAt < bot.autoClearMin * MINUTE) return false;
    if (bot.homeExternalSessionId !== null) patchBot(id, { homeExternalSessionId: null });
    return true;
  }

  const getSchedule = (id: string) => decode<BotSchedule>(db.prepare('SELECT data FROM bot_schedules WHERE id=?').get(id));
  const putSchedule = (schedule: BotSchedule) => db.prepare(`
    INSERT INTO bot_schedules (id, botId, enabled, nextRunAt, data) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET botId=excluded.botId, enabled=excluded.enabled, nextRunAt=excluded.nextRunAt, data=excluded.data
  `).run(schedule.id, schedule.botId, +schedule.enabled, schedule.nextRunAt, JSON.stringify(schedule));

  function saveSchedule(input: BotScheduleSaveInput): BotSchedule {
    if (typeof input?.name !== 'string' || !input.name.trim() || typeof input.prompt !== 'string'
        || typeof input.scheduleExpr !== 'string' || typeof input.botId !== 'string' || !readBot(input.botId)) {
      throw new Error('Invalid schedule');
    }
    const id = input.id === undefined ? randomUUID() : safeId(input.id);
    const old = getSchedule(id);
    if (old?.lastStatus === 'running' && old.botId !== input.botId) throw new Error('Cannot move a running schedule');
    const now = Date.now();
    const scheduleExpr = input.scheduleExpr.trim();
    const computed = computeNextRunAt(input.scheduleKind, scheduleExpr, now);
    if (computed === null && (input.scheduleKind !== 'once' || !Number.isFinite(onceTime(scheduleExpr)))) {
      throw new Error('Invalid schedule expression');
    }
    const notifyMode = input.notifyMode ?? old?.notifyMode ?? 'on_alert';
    if (notifyMode !== 'always' && notifyMode !== 'on_alert' && notifyMode !== 'silent') throw new Error('Invalid notify mode');
    const enabled = typeof input.enabled === 'boolean' ? input.enabled : old?.enabled ?? true;
    const unchanged = old && old.scheduleKind === input.scheduleKind && old.scheduleExpr === scheduleExpr && old.enabled === enabled;
    const schedule: BotSchedule = {
      id, botId: input.botId, name: input.name.trim(), scheduleKind: input.scheduleKind, scheduleExpr, prompt: input.prompt,
      notifyMode, notifyChannels: Array.isArray(input.notifyChannels)
        ? input.notifyChannels.filter((channel): channel is string => typeof channel === 'string') : old?.notifyChannels ?? [],
      enabled, nextRunAt: enabled ? (unchanged ? old.nextRunAt : computed) : null,
      lastRunAt: old?.lastRunAt ?? null, lastStatus: old?.lastStatus ?? 'idle', lastSummary: old?.lastSummary ?? null, updatedAt: now,
    };
    putSchedule(schedule);
    return schedule;
  }

  function toggleSchedule(id: string, enabled: boolean): BotSchedule | null {
    const schedule = getSchedule(id);
    if (!schedule) return null;
    if (schedule.enabled !== enabled) {
      schedule.enabled = enabled;
      schedule.updatedAt = Date.now();
      schedule.nextRunAt = enabled
        ? computeNextRunAt(schedule.scheduleKind, schedule.scheduleExpr, schedule.updatedAt) : null;
      putSchedule(schedule);
    }
    return schedule;
  }

  function getStateSnapshot(): BotStateSnapshot {
    return {
      bots: db.prepare('SELECT data FROM bots ORDER BY rowid').all().map((row) => loadPersona(decode<StoredBot>(row)!)),
      schedules: db.prepare('SELECT data FROM bot_schedules ORDER BY rowid').all().map((row) => decode<BotSchedule>(row)!),
    };
  }

  function listDue(now: number): BotSchedule[] {
    return db.prepare(`
      SELECT data FROM bot_schedules WHERE enabled=1 AND nextRunAt<=? ORDER BY nextRunAt
    `).all(now).map((row) => decode<BotSchedule>(row)!);
  }

  const history = (id: string) => db.prepare(`
    SELECT data FROM bot_schedule_runs WHERE scheduleId=? ORDER BY startedAt DESC, rowid DESC LIMIT 100
  `).all(id).map((row) => decode<BotScheduleRun>(row)!);

  function beginRun(schedule: BotSchedule, run: BotScheduleRun) {
    transaction(() => {
      db.prepare('INSERT INTO bot_schedule_runs (id, scheduleId, startedAt, status, data) VALUES (?, ?, ?, ?, ?)')
        .run(run.id, schedule.id, run.startedAt, run.status, JSON.stringify(run));
      db.prepare(`
        DELETE FROM bot_schedule_runs WHERE scheduleId=? AND rowid IN (
          SELECT rowid FROM bot_schedule_runs WHERE scheduleId=? ORDER BY startedAt DESC, rowid DESC LIMIT -1 OFFSET 100
        )
      `).run(schedule.id, schedule.id);
      putSchedule({ ...schedule, lastRunAt: run.startedAt, lastStatus: 'running', lastSummary: null, updatedAt: run.startedAt });
    });
  }

  function finishRun(run: BotScheduleRun, startedWith: BotSchedule): boolean {
    return transaction(() => {
      const schedule = getSchedule(run.scheduleId);
      if (!schedule) return false;
      const updated = db.prepare("UPDATE bot_schedule_runs SET status=?, data=? WHERE id=? AND status='running'")
        .run(run.status, JSON.stringify(run), run.id);
      if (!updated.changes) return false;
      const now = run.endedAt ?? Date.now();
      const sameTiming = schedule.scheduleKind === startedWith.scheduleKind
        && schedule.scheduleExpr === startedWith.scheduleExpr && schedule.nextRunAt === startedWith.nextRunAt;
      if (schedule.enabled && sameTiming) {
        if (schedule.scheduleKind === 'once') schedule.nextRunAt = null;
        else if (schedule.nextRunAt !== null && schedule.nextRunAt <= now) {
          schedule.nextRunAt = computeNextRunAt(schedule.scheduleKind, schedule.scheduleExpr, now);
        }
      }
      putSchedule({ ...schedule, lastStatus: run.status, lastSummary: run.summary, updatedAt: now });
      return true;
    });
  }

  function markInterruptedRunsOnBoot() {
    for (const row of db.prepare("SELECT data FROM bot_schedule_runs WHERE status='running'").all()) {
      const run = decode<BotScheduleRun>(row)!;
      const schedule = getSchedule(run.scheduleId);
      if (schedule) finishRun({
        ...run, status: 'error', endedAt: Date.now(), summary: 'Daemon stopped before the run completed.',
      }, schedule);
    }
  }

  return {
    getBot, saveBot, getSchedule, saveSchedule, toggleSchedule, getStateSnapshot, listDue, history,
    deleteBot: (id: string) => Boolean(db.prepare('DELETE FROM bots WHERE id=?').run(id).changes),
    deleteSchedule: (id: string) => Boolean(db.prepare('DELETE FROM bot_schedules WHERE id=?').run(id).changes),
    toggleBot: (id: string, enabled: boolean) => patchBot(id, { enabled }),
    resetHome: (id: string) => patchBot(id, { homeExternalSessionId: null, lastActiveAt: null }),
    getHomeAdapterId: (id: string) => readBot(id)?.homeAdapterId,
    recordHomeActivity: (id: string, homeAdapterId: string, lastActiveAt: number) => {
      const bot = readBot(id);
      if (bot) putBot({
        ...bot, homeAdapterId, lastActiveAt, updatedAt: Date.now(),
        homeExternalSessionId: bot.homeAdapterId && bot.homeAdapterId !== homeAdapterId ? null : bot.homeExternalSessionId,
      });
    },
    recordHomeSession: (id: string, homeExternalSessionId: string, turnStartedAt: number) => {
      const bot = readBot(id);
      // Ignore a late init from a turn that predates a reset or replacement.
      if (bot?.lastActiveAt !== turnStartedAt) return false;
      putBot({ ...bot, homeExternalSessionId, updatedAt: Date.now() });
      return true;
    },
    recordHomeCompletion: (id: string, turnStartedAt: number, now: number) => {
      const bot = readBot(id);
      if (bot?.lastActiveAt !== turnStartedAt) return false;
      putBot({ ...bot, lastActiveAt: Math.max(now, turnStartedAt), updatedAt: Date.now() });
      return true;
    },
    checkAndAutoClear, beginRun, finishRun, markInterruptedRunsOnBoot, close: () => db.close(),
  };
}

export type BotStore = ReturnType<typeof createBotStore>;

export function registerBotRpc(
  register: (method: string, handler: Handler) => void, publish: Publish, store: BotStore, scheduler: BotScheduler,
) {
  const changed = (fn: Handler): Handler => (payload, caller) => {
    const result = fn(payload, caller);
    publish(BOT_BUS.CHANGED, store.getStateSnapshot());
    return result;
  };
  const id = (p: { id?: string; botId?: string; scheduleId?: string } | null, alias: 'botId' | 'scheduleId') =>
    safeId(p?.id ?? p?.[alias] ?? '');
  const enabled = (p: { enabled?: boolean } | null) => {
    if (typeof p?.enabled !== 'boolean') throw new Error('enabled must be a boolean');
    return p.enabled;
  };
  register(BOT_RPC.STATE, () => store.getStateSnapshot());
  register(BOT_RPC.SAVE, changed((p) => store.saveBot(p)));
  register(BOT_RPC.DELETE, changed((p) => store.deleteBot(id(p, 'botId'))));
  register(BOT_RPC.TOGGLE, changed((p) => store.toggleBot(id(p, 'botId'), enabled(p))));
  register(BOT_RPC.RESET_HOME, changed((p) => store.resetHome(id(p, 'botId'))));
  register(BOT_RPC.SCHEDULE_SAVE, changed((p) => store.saveSchedule(p)));
  register(BOT_RPC.SCHEDULE_DELETE, changed((p) => store.deleteSchedule(id(p, 'scheduleId'))));
  register(BOT_RPC.SCHEDULE_TOGGLE, changed((p) => store.toggleSchedule(id(p, 'scheduleId'), enabled(p))));
  register(BOT_RPC.SCHEDULE_RUN_NOW, (p) => scheduler.runScheduleNow(id(p, 'scheduleId')));
  register(BOT_RPC.SCHEDULE_HISTORY, (p) => store.history(id(p, 'scheduleId')));
}
