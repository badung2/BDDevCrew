import React, { useEffect, useMemo, useState } from 'react';
import { GitBranch, ChevronDown } from 'lucide-react';
import type { ChatMessage, SubagentActivity } from '../../shared/types';
import { collectSubagents } from './subagentModel';
import './subagents.css';

const labels: Record<SubagentActivity['status'], string> = { running: '실행 중', done: '완료', error: '실패', stopped: '중지', unknown: '상태 확인 불가' };

function elapsed(agent: SubagentActivity, now: number): string {
  if (!agent.startedAt || agent.status === 'unknown') return '';
  const seconds = Math.max(0, Math.floor(((agent.status === 'running' ? now : agent.updatedAt) - agent.startedAt) / 1000));
  return seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
}

export function SubagentPanel({ messages, connected = true }: { messages: ChatMessage[]; connected?: boolean }) {
  const agents = useMemo(() => collectSubagents(messages), [messages]);
  const tools = useMemo(() => messages.flatMap((m) => m.tools || m.blocks?.flatMap((b) => b.type === 'tool' ? [b.tool] : []) || []), [messages]);
  const running = agents.filter((a) => a.status === 'running').length;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running || !connected) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running, connected]);
  if (!agents.length) return null;
  return <details className="crew-subagents" open>
    <summary><GitBranch size={15} aria-hidden="true" /><strong>서브에이전트</strong>
      <span className="crew-subagents-count">{connected ? `실행 ${running} · 전체 ${agents.length}` : '연결 끊김 · 상태 확인 불가'}</span>
      <ChevronDown size={14} aria-hidden="true" /></summary>
    <div className="crew-subagents-list">{agents.map((agent) => {
      const status = !connected && agent.status === 'running' ? 'unknown' : agent.status;
      const activity = tools.filter((t) => agent.toolUseId && t.parentToolUseId === agent.toolUseId).slice(-20);
      return <details className="crew-subagent" key={agent.id}>
        <summary><span className={`crew-subagent-dot ${status}`} aria-hidden="true" />
          <span className="crew-subagent-task"><strong>{agent.description}</strong><small>{agent.name}</small></span>
          <span className="crew-subagent-state">{labels[status]}<small>{connected ? elapsed(agent, now) : ''}</small></span>
        </summary>
        <div className="crew-subagent-activity">
          {agent.activity && <p>{agent.activity}</p>}
          {activity.length ? <ol>{activity.map((t) => <li key={t.id}><span>{t.name.replace(/^sub:/, '')}</span> {t.title || t.argsSummary}<small>{t.status === 'running' ? '실행 중' : t.status === 'error' ? '실패' : '완료'}</small></li>)}</ol> : <p>세부 도구 활동은 하네스가 제공할 때 표시합니다.</p>}
        </div>
      </details>;
    })}</div>
  </details>;
}
