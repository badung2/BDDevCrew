import { randomUUID } from 'node:crypto';
import type { AgentAdapterHostService } from '../src/shared/agentProtocol';
import { BOT_BUS, type BotSchedule, type BotScheduleRun } from '../src/shared/botProtocol';
import type { AgentEvent } from '../src/shared/types';
import { DEFAULT_COMMAND_GUARD_CONFIG, resolveActiveCommandGuard, type CommandGuardConfig } from '../src/shared/commandGuard';
import { composeBotSystemPrompt, type BotStore } from './bots';
import type { Publish } from './runtime';

const RUN_PREFIX = 'botrun-';
const POLL_MS = 30_000;
const RUN_TIMEOUT_MS = 15 * 60_000;
const OUTPUT_LIMIT = 4_000;

type ReleaseSession = (tabSessionId: string) => void | Promise<void>;
type ScheduledAdapter = AgentAdapterHostService & {
  closeSession?: ReleaseSession;
  disposeSession?: ReleaseSession;
  deleteSession?: ReleaseSession;
  endSession?: ReleaseSession;
  closeWorker?: ReleaseSession;
};

type ActiveRun = {
  tabSessionId: string;
  schedule: BotSchedule;
  run: BotScheduleRun;
  adapter?: ScheduledAdapter;
  text: string;
  timeout?: ReturnType<typeof setTimeout>;
};

export function createBotScheduler(deps: {
  store: BotStore;
  publish: Publish;
  getAdapter: (harnessId: string | null) => ScheduledAdapter | undefined;
  resolveCwd: (cwd: string | null) => string;
  getCommandGuard?: () => CommandGuardConfig;
}) {
  const { store, publish } = deps;
  const runningSchedules = new Set<string>();
  const runs = new Map<string, ActiveRun>();
  let disposed = false;
  store.markInterruptedRunsOnBoot();

  const changed = () => publish(BOT_BUS.CHANGED, store.getStateSnapshot());

  async function release(active: ActiveRun, cancel: boolean) {
    const { adapter, tabSessionId } = active;
    if (!adapter) return;
    if (cancel) {
      try { await adapter.cancelTurn(tabSessionId); }
      catch { /* The harness may have already stopped the turn. */ }
    }
    // Session/worker disposal is independent of turn cancellation and transcript watching.
    const close = adapter.closeSession ?? adapter.disposeSession ?? adapter.deleteSession ?? adapter.endSession ?? adapter.closeWorker;
    await close?.call(adapter, tabSessionId);
  }

  function finish(active: ActiveRun, error?: string, cancel = false) {
    if (!runs.has(active.tabSessionId)) return;
    const output = active.text.trim();
    const alert = Boolean(output && !/^(HEARTBEAT_OK|NO_ALERT)$/.test(output));
    const mode = active.schedule.notifyMode;
    const run: BotScheduleRun = {
      ...active.run,
      endedAt: Date.now(),
      status: error !== undefined ? 'error' : mode === 'on_alert' && alert ? 'alert' : 'ok',
      notified: active.schedule.notifyChannels.includes('app')
        && (mode === 'always' || (mode === 'on_alert' && alert && error === undefined)),
      summary: (error ?? output).slice(0, 500) || null,
      outputPreview: output || null,
    };
    let persisted: boolean;
    try { persisted = store.finishRun(run, active.schedule); }
    finally {
      clearTimeout(active.timeout);
      runs.delete(active.tabSessionId);
      runningSchedules.delete(active.schedule.id);
      // Let the adapter finish dispatching the terminal event before closing its session.
      void Promise.resolve().then(() => release(active, cancel))
        .catch((failure) => console.warn('Could not release scheduled bot session', failure));
    }
    if (!persisted) return;
    changed();
    if (run.notified) {
      publish(BOT_BUS.SCHEDULE_NOTIFIED, { schedule: store.getSchedule(run.scheduleId), run });
    }
  }

  function abort(active: ActiveRun, reason: string) {
    finish(active, reason, true);
  }

  function runScheduleNow(id: string): BotScheduleRun {
    if (disposed) throw new Error('Bot scheduler is stopped');
    if (runningSchedules.has(id)) throw new Error('Schedule is already running');
    const schedule = store.getSchedule(id);
    if (!schedule) throw new Error('Schedule not found');
    const bot = store.getBot(schedule.botId);
    if (!bot?.enabled) throw new Error('Bot is missing or disabled');
    const run: BotScheduleRun = {
      id: randomUUID(), scheduleId: id, botId: bot.id, startedAt: Date.now(), endedAt: null,
      status: 'running', notified: false, summary: null, outputPreview: null,
    };
    const active: ActiveRun = { tabSessionId: RUN_PREFIX + run.id, schedule, run, text: '' };
    store.beginRun(schedule, run);
    runningSchedules.add(id);
    runs.set(active.tabSessionId, active);
    active.timeout = setTimeout(() => {
      try { abort(active, 'Scheduled run timed out.'); }
      catch (error) { console.warn('Could not finalize timed-out bot run', error); }
    }, RUN_TIMEOUT_MS);
    active.timeout.unref();
    changed();

    void (async () => {
      try {
        const adapter = deps.getAdapter(bot.harnessId);
        if (!adapter) throw new Error('Bot harness is unavailable');
        active.adapter = adapter;
        const result = await adapter.sendPrompt({
          tabSessionId: active.tabSessionId, externalSessionId: null, agyConversationId: null,
          prompt: schedule.prompt, cwd: deps.resolveCwd(bot.cwd), model: bot.model || 'default',
          effort: bot.effort || 'default', mode: 'strict', readOnlyGuard: true, isSubagent: true,
          commandGuard: resolveActiveCommandGuard(deps.getCommandGuard?.() ?? DEFAULT_COMMAND_GUARD_CONFIG, 'read'),
          systemPromptAppend: composeBotSystemPrompt(bot, true),
        });
        if (!result.ok) finish(active, result.error || 'Bot harness rejected the prompt');
      } catch (error) {
        finish(active, error instanceof Error ? error.message : String(error));
      }
    })().catch((error) => console.warn('Could not finalize bot run', error));
    return run;
  }

  function handleAdapterEvent(event: AgentEvent): boolean {
    if (!('tabSessionId' in event) || !event.tabSessionId?.startsWith(RUN_PREFIX)) return false;
    const active = runs.get(event.tabSessionId);
    if (!active || (event.adapterId && event.adapterId !== active.adapter?.id)) return true;
    if (event.type === 'text_delta') {
      active.text += event.delta.slice(0, OUTPUT_LIMIT - active.text.length);
    } else if (event.type === 'done') {
      finish(active, event.error || (event.exitCode ? `Bot harness exited with code ${event.exitCode}` : undefined));
    } else if (event.type === 'permission_request' || event.type === 'question_request') {
      // No interactive client owns the scheduled turn.
      abort(active, 'Scheduled run requires interactive input or approval.');
    }
    return true;
  }

  const timer = setInterval(() => {
    try {
      for (const schedule of store.listDue(Date.now())) {
        if (runningSchedules.has(schedule.id)) continue;
        try {
          if (store.getBot(schedule.botId)?.enabled) runScheduleNow(schedule.id);
        } catch (error) { console.warn('Could not start bot schedule', schedule.id, error); }
      }
    } catch (error) { console.warn('Could not poll bot schedules', error); }
  }, POLL_MS);
  timer.unref();

  return {
    runScheduleNow, handleAdapterEvent,
    dispose() {
      disposed = true;
      clearInterval(timer);
      for (const active of runs.values()) {
        clearTimeout(active.timeout);
        try { abort(active, 'Daemon stopped before the run completed.'); }
        catch (error) { console.warn('Could not finalize interrupted bot run', error); }
      }
      runs.clear();
      runningSchedules.clear();
    },
  };
}

export type BotScheduler = ReturnType<typeof createBotScheduler>;
