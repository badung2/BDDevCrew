import type { Handler, Publish } from './runtime';
import type { AgentEvent } from '../src/shared/types';
import { hasRecordedCrewQuestion, readLeadingCrewTitle } from '../src/shared/crewTitle';

type TitleRecord = (adapterId: string, conversationId: string, title: string | null) => void;
type Probe = { pending: string; settled: boolean; title: string | null };
type Turn = {
  tabSessionId: string;
  adapterId: string;
  conversationId?: string;
  ticket: symbol;
  crewTitle?: Probe;
};

export function createTurnInventory(publish: Publish, recordCrewTitle?: TitleRecord) {
  const runs = new Map<string, Turn>();
  const reserved = new Set<string>();
  const keyFor = (adapterId: string, conversationId: string) => JSON.stringify([adapterId, conversationId]);
  const list = () => [...runs.values()].map(({ ticket: _ticket, crewTitle: _crewTitle, ...turn }) => turn);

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
        publish(topic, { ...e, delta: raw }, targetConnectionId);
      }
      return;
    }

    if (e.type === 'done') {
      // Flush a malformed or incomplete leading prefix unchanged; neutral title stays durable.
      if (probe?.pending) publish(topic, {
        type: 'text_delta', tabSessionId: running.tabSessionId, adapterId: running.adapterId, delta: probe.pending,
      } satisfies AgentEvent, targetConnectionId);
      runs.delete(running.tabSessionId);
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
      ? { pending: '', settled: false, title: null } : undefined;
    runs.set(id, { tabSessionId: id, adapterId, conversationId: typeof saved === 'string' ? saved.slice(0, 160) : previous?.conversationId, ticket, crewTitle: probe });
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
