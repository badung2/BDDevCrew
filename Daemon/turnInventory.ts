import { randomUUID } from 'node:crypto';
import type { Handler, Publish } from './runtime';
import type { AgentEvent, ChatStepItem } from '../src/shared/types';
import { extractStandaloneCrewTitle, hasRecordedCrewQuestion, readLeadingCrewTitle } from '../src/shared/crewTitle';

type TitleRecord = (adapterId: string, conversationId: string, title: string | null) => void;
type Probe = { textEvent?: Extract<AgentEvent, { type: 'text_delta' }>; pending: string; settled: boolean; title: string | null; tailBuf: string };
type Turn = {
  tabSessionId: string;
  adapterId: string;
  conversationId?: string;
  runId: string;
  cwd?: string;
  requestedAt: number;
  crewTitle?: Probe;
  steps?: ChatStepItem[];
  focus?: string;
  providerTurnId?: string;
};

export function createTurnInventory(publish: Publish, recordCrewTitle?: TitleRecord, recordSession?: (adapterId: string, conversationId: string, cwd: string, at: number, completed: boolean) => void) {
  const runs = new Map<string, Turn>();
  const reserved = new Set<string>();
  const keyFor = (adapterId: string, conversationId: string) => JSON.stringify([adapterId, conversationId]);
  const list = () => [...runs.values()].map(({ crewTitle: _crewTitle, cwd: _cwd, requestedAt: _requestedAt, ...turn }) => turn);

  function persist(run: Turn) {
    if (run.crewTitle && run.conversationId) {
      try { recordCrewTitle?.(run.adapterId, run.conversationId, run.crewTitle.title); }
      catch { /* Metadata must not obstruct delivery of the user's response. */ }
    }
  }

  const emit: Publish = (topic, p, targetConnectionId) => {
    if (topic !== 'agent:event' || !p || typeof p !== 'object') {
      publish(topic, p, targetConnectionId);
      return;
    }
    const e = p as AgentEvent;
    const running = 'tabSessionId' in e && e.tabSessionId ? runs.get(e.tabSessionId) : undefined;
    if (!running || (e.adapterId && e.adapterId !== running.adapterId)) {
      publish(topic, p, targetConnectionId);
      return;
    }
    if (e.type === 'session_init' && typeof e.agyConversationId === 'string') {
      running.conversationId = e.agyConversationId;
      persist(running);
      if (running.cwd) recordSession?.(running.adapterId, running.conversationId, running.cwd, running.requestedAt, false);
    }
    if (e.type === 'turn_start') running.providerTurnId = e.providerTurnId;
    if (e.type === 'steps_update' && Array.isArray(e.steps) && e.steps.length > 0) {
      running.steps = e.steps;
    }
    if (e.type === 'focus_update' && typeof e.focus === 'string') {
      running.focus = e.focus;
    }

    const probe = running.crewTitle;
    if (probe && e.type === 'session_title') return; // Provider-generated raw prompt names are not Crew titles.
    if (probe && e.type === 'text_delta') {
      const previous = probe.textEvent;
      if (previous?.blockId && previous.blockId !== e.blockId) {
        const pending = probe.pending + probe.tailBuf;
        if (pending) publish(topic, { ...previous, delta: pending }, targetConnectionId);
        probe.pending = probe.tailBuf = '';
      }
      probe.textEvent = e;
    }
    // Tx offsets refer to the raw SDK block. Do not shift bytes before a removed title.
    function publishWithoutTitle(event: Extract<AgentEvent, { type: 'text_delta' }>, raw: string, start: number, end: number) {
      const before = raw.slice(0, start);
      const after = raw.slice(end);
      if (before && after && event.endOffset !== undefined) {
        publish(topic, { ...event, delta: before, endOffset: event.endOffset - raw.length + start }, targetConnectionId);
        publish(topic, { ...event, delta: after }, targetConnectionId);
      } else if (before || after) {
        const endOffset = before && event.endOffset !== undefined ? event.endOffset - (raw.length - start) : event.endOffset;
        publish(topic, { ...event, delta: before + after, endOffset }, targetConnectionId);
      }
    }
    if (probe && e.type === 'text_delta' && !probe.settled) {
      probe.pending += e.delta;
      const leading = readLeadingCrewTitle(probe.pending, false);
      if (leading.kind === 'pending') return;
      const raw = probe.pending;
      probe.pending = '';
      probe.settled = true;

      if (leading.kind === 'title') {
        probe.title = leading.title;
        persist(running);
        publish(topic, {
          type: 'session_title', tabSessionId: running.tabSessionId, adapterId: running.adapterId,
          title: leading.title, crewGenerated: true,
        } satisfies AgentEvent, targetConnectionId);
        publishWithoutTitle(e, raw, leading.start, leading.end);
      } else {
        const late = extractStandaloneCrewTitle(raw);
        if (late) {
          probe.title = late.title;
          persist(running);
          publish(topic, {
            type: 'session_title', tabSessionId: running.tabSessionId, adapterId: running.adapterId,
            title: late.title, crewGenerated: true,
          } satisfies AgentEvent, targetConnectionId);
          publishWithoutTitle(e, raw, late.start, late.end);
        } else {
          publish(topic, { ...e, delta: raw }, targetConnectionId);
        }
      }
      return;
    }
    if (probe && e.type === 'text_delta' && probe.settled && !probe.title) {
      const combined = probe.tailBuf + e.delta;
      const openIdx = combined.lastIndexOf('<title>');
      const partialOpen = openIdx < 0 && /<(?:t(?:i(?:t(?:l(?:e)?)?)?)?)?$/.test(combined);
      if ((openIdx >= 0 && combined.indexOf('</title>', openIdx) < 0 && combined.length - openIdx < 160) || (partialOpen && combined.length < 320)) {
        probe.tailBuf = combined;
        return;
      }
      probe.tailBuf = '';
      const late = extractStandaloneCrewTitle(combined);
      if (late) {
        probe.title = late.title;
        persist(running);
        publish(topic, {
          type: 'session_title', tabSessionId: running.tabSessionId, adapterId: running.adapterId,
          title: late.title, crewGenerated: true,
        } satisfies AgentEvent, targetConnectionId);
        publishWithoutTitle(e, combined, late.start, late.end);
        return;
      }
      if (combined !== e.delta) {
        publish(topic, { ...e, delta: combined }, targetConnectionId);
        return;
      }
    }

    if (e.type === 'done') {
      // Flush a malformed or incomplete leading prefix unchanged; neutral title stays durable.
      const leftover = (probe?.pending || '') + (probe?.tailBuf || '');
      if (leftover && probe?.textEvent) publish(topic, { ...probe.textEvent, delta: leftover }, targetConnectionId);
      if (running.cwd && running.conversationId) recordSession?.(running.adapterId, running.conversationId, running.cwd, running.requestedAt, !e.error);
      runs.delete(running.tabSessionId);
      publish(topic, { ...e, runId: running.runId }, targetConnectionId);
      return;
    }
    publish(topic, p, targetConnectionId);
  };

  async function invoke(handler: Handler, adapterId: string, request: any, caller: Parameters<Handler>[1]) {
    const id = request?.tabSessionId;
    if (typeof id !== 'string' || !/^[\w:-]{1,160}$/.test(id)) throw new Error('채팅 작업 ID가 올바르지 않아.');
    const runId = randomUUID();
    const previous = runs.get(id);
    if (!previous && runs.size >= 64) throw new Error('진행 중인 채팅이 너무 많아.');
    if (previous && previous.adapterId !== adapterId) throw new Error('현재 작업이 끝난 뒤 하네스를 바꿔 줘.');
    const saved = request?.externalSessionId ?? request?.agyConversationId;
    if (typeof saved === 'string' && reserved.has(keyFor(adapterId, saved))) throw new Error('휴대폰에서 이 대화를 사용하는 중이야.');
    const probe: Probe | undefined = request?.requestCrewTitle === true && !saved && !previous &&
      typeof request.prompt === 'string' && hasRecordedCrewQuestion(request.prompt)
      ? { pending: '', settled: false, title: null, tailBuf: '' } : undefined;
    runs.set(id, { tabSessionId: id, adapterId, conversationId: typeof saved === 'string' ? saved.slice(0, 160) : previous?.conversationId, runId, crewTitle: probe, cwd: typeof request.cwd === 'string' ? request.cwd : undefined, requestedAt: Date.now() });
    const rollback = () => {
      if (runs.get(id)?.runId !== runId) return;
      if (previous) runs.set(id, previous); else runs.delete(id);
    };
    try {
      const result = await handler(request, caller);
      if ((result as { ok?: boolean } | undefined)?.ok !== true) rollback();
      return result;
    } catch (error) {
      rollback();
      throw error;
    }
  }
  function reserve(adapterId: string, conversationId: string) {
    const key = keyFor(adapterId, conversationId);
    if (reserved.has(key) || [...runs.values()].some(run => run.adapterId === adapterId && run.conversationId === conversationId)) return undefined;
    reserved.add(key);
    return () => { reserved.delete(key); };
  }
  return { emit, invoke, list, reserve };
}
