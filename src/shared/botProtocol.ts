export type BotScheduleKind = 'cron' | 'interval' | 'once';
export type BotNotifyMode = 'always' | 'on_alert' | 'silent';
export type BotScheduleStatus = 'idle' | 'running' | 'ok' | 'alert' | 'error';

export interface BotRecord {
  id: string;
  name: string;
  description: string;
  isPrimary: boolean;
  harnessId: string | null;
  model: string | null;
  effort: string | null;
  cwd: string | null;
  identityMd: string;
  soulMd: string;
  memoryMd: string;
  heartbeatMd: string;
  autoClearMin: number;
  kakaoRoom: string | null;
  homeSessionId: string;
  homeExternalSessionId: string | null;
  lastActiveAt: number | null;
  enabled: boolean;
  sortOrder: number;
  updatedAt: number;
}

export interface BotSchedule {
  id: string;
  botId: string;
  name: string;
  scheduleKind: BotScheduleKind;
  scheduleExpr: string;
  prompt: string;
  notifyMode: BotNotifyMode;
  notifyChannels: string[];
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: BotScheduleStatus;
  lastSummary: string | null;
  updatedAt: number;
}

export interface BotScheduleRun {
  id: string;
  scheduleId: string;
  botId: string;
  startedAt: number;
  endedAt: number | null;
  status: Exclude<BotScheduleStatus, 'idle'>;
  notified: boolean;
  summary: string | null;
  outputPreview: string | null;
}

export interface BotStateSnapshot {
  bots: BotRecord[];
  schedules: BotSchedule[];
}

export interface BotSaveInput {
  id?: string;
  name: string;
  description?: string;
  isPrimary?: boolean;
  harnessId?: string | null;
  model?: string | null;
  effort?: string | null;
  cwd?: string | null;
  identityMd?: string;
  soulMd?: string;
  memoryMd?: string;
  heartbeatMd?: string;
  autoClearMin?: number;
  kakaoRoom?: string | null;
  enabled?: boolean;
}

export interface BotScheduleSaveInput {
  id?: string;
  botId: string;
  name: string;
  scheduleKind: BotScheduleKind;
  scheduleExpr: string;
  prompt: string;
  notifyMode?: BotNotifyMode;
  notifyChannels?: string[];
  enabled?: boolean;
}

export const BOT_HOME_PREFIX = 'sess_bot_';

export function botHomeSessionId(botId: string): string {
  return `${BOT_HOME_PREFIX}${botId}`;
}

export function botIdFromHomeSession(sessionId: string | undefined | null): string | null {
  if (!sessionId || !sessionId.startsWith(BOT_HOME_PREFIX)) return null;
  const id = sessionId.slice(BOT_HOME_PREFIX.length).trim();
  return id || null;
}

export const BOT_RPC = {
  STATE: 'bot:state',
  SAVE: 'bot:save',
  DELETE: 'bot:delete',
  TOGGLE: 'bot:toggle',
  RESET_HOME: 'bot:resetHome',
  SCHEDULE_SAVE: 'schedule:save',
  SCHEDULE_DELETE: 'schedule:delete',
  SCHEDULE_TOGGLE: 'schedule:toggle',
  SCHEDULE_RUN_NOW: 'schedule:runNow',
  SCHEDULE_HISTORY: 'schedule:history',
} as const;

export const BOT_BUS = {
  CHANGED: 'bot:changed',
  SCHEDULE_NOTIFIED: 'bot:schedule.notified',
} as const;
