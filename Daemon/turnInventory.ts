import type { Handler, Publish } from './runtime';
import type { AgentEvent, ChatStepItem } from '../src/shared/types';
import { extractStandaloneCrewTitle, hasRecordedCrewQuestion, readLeadingCrewTitle } from '../src/shared/crewTitle';

type TitleRecord = (adapterId: string, conversationId: string, title: string | null) => void;
type Probe = { pending: string; settled: boolean; title: string | null; tailBuf: string };
type Turn = {
  tabSessionId: string;
  adapterId: string;
  conversationId?: string;
  ticket: symbol;
  cwd?: string;
  requestedAt: number;
  crewTitle?: Probe;
  steps?: ChatStepItem[];
  focus?: string;
};

export function createTurnInventory(publish: Publish, recordCrewTitle?: TitleRecord, recordSession?: (adapterId: string, conversationId: string, cwd: string, at: number, completed: boolean) => void, hasActiveSubagents?: (tabSessionId: string) => boolean) {
  const runs = new Map<string, Turn>();
  const reserved = new Set<string>();
  const keyFor = (adapterId: string, conversationId: string) => JSON.stringify([adapterId, conversationId]);
  const list = () => [...runs.values()].map(({ ticket: _ticket, crewTitle: _crewTitle, cwd: _cwd, requestedAt: _requestedAt, ...turn }) => turn);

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
    if (e.type === 'steps_update' && Array.isArray(e.steps) && e.steps.length > 0) {
      running.steps = e.steps;
    }
    if (e.type === 'focus_update' && typeof e.focus === 'string') {
      running.focus = e.focus;
    }

    const probe = running.crewTitle;
    if (probe && e.type === 'session_title') return; // Provider-generated raw prompt names are not Crew titles.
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
        const body = raw.slice(0, leading.start) + raw.slice(leading.end);
        if (body) publish(topic, { ...e, delta: body }, targetConnectionId);
      } else {
        const late = extractStandaloneCrewTitle(raw);
        if (late) {
          probe.title = late.title;
          persist(running);
          publish(topic, {
            type: 'session_title', tabSessionId: running.tabSessionId, adapterId: running.adapterId,
            title: late.title, crewGenerated: true,
          } satisfies AgentEvent, targetConnectionId);
          const body = raw.slice(0, late.start) + raw.slice(late.end);
          if (body) publish(topic, { ...e, delta: body }, targetConnectionId);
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
        const body = combined.slice(0, late.start) + combined.slice(late.end);
        if (body) publish(topic, { ...e, delta: body }, targetConnectionId);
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
      if (leftover) publish(topic, {
        type: 'text_delta', tabSessionId: running.tabSessionId, adapterId: running.adapterId, delta: leftover,
      } satisfies AgentEvent, targetConnectionId);
      if (running.cwd && running.conversationId) recordSession?.(running.adapterId, running.conversationId, running.cwd, running.requestedAt, !e.error);
      runs.delete(running.tabSessionId);
      if (hasActiveSubagents?.(running.tabSessionId)) {
        publish(topic, { ...e, hasActiveSubagents: true } satisfies AgentEvent, targetConnectionId);
        return;
      }
    }
    publish(topic, p, targetConnectionId);
  };

  async function invoke(handler: Handler, adapterId: string, request: any, caller: Parameters<Handler>[1]) {
    const id = request?.tabSessionId;
    if (typeof id !== 'string' || !/^[\w:-]{1,160}$/.test(id)) throw new Error('채팅 작업 ID가 올바르지 않아.');
    const ticket = Symbol();
    const previous = runs.get(id);
    if (!previous && runs.size >= 64) throw new Error('진행 중인 채팅이 너무 많아.');
    if (previous && previous.adapterId !== adapterId) throw new Error('현재 작업이 끝난 뒤 하네스를 바꿔 줘.');
    const saved = request?.externalSessionId ?? request?.agyConversationId;
    if (typeof saved === 'string' && reserved.has(keyFor(adapterId, saved))) throw new Error('휴대폰에서 이 대화를 사용하는 중이야.');
    const probe: Probe | undefined = request?.requestCrewTitle === true && !saved && !previous &&
      typeof request.prompt === 'string' && hasRecordedCrewQuestion(request.prompt)
      ? { pending: '', settled: false, title: null, tailBuf: '' } : undefined;
    runs.set(id, { tabSessionId: id, adapterId, conversationId: typeof saved === 'string' ? saved.slice(0, 160) : previous?.conversationId, ticket, crewTitle: probe, cwd: typeof request.cwd === 'string' ? request.cwd : undefined, requestedAt: Date.now() });
    const rollback = () => {
      if (runs.get(id)?.ticket !== ticket) return;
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
