import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Bot, CheckCircle2, Loader2, RefreshCw, Send, Square, X } from 'lucide-react';
import {
  type BuiltinPluginPackage,
  type ClientPluginModule,
  type PaneComponentProps,
} from '../../kernel/client';
import { isActiveSubagentStatus, type SubagentRunRecord, type SubagentRunStatus } from '../../shared/workflowProtocol';
import { PermissionPromptCard } from '../pane-chat/PermissionPromptCard';
import { QuestionPromptCard } from '../pane-chat/QuestionPromptCard';
import { subagentActivityManifest } from './manifest';
import { SUBAGENT_ACTIVITY_PANE, useSubagentStore } from './subagentStore';

export { SUBAGENT_ACTIVITY_PANE };

const STATUS_LABEL: Record<SubagentRunStatus, string> = {
  starting: '시작 중',
  running: '실행 중',
  waiting_approval: '승인 대기',
  idle: '대기',
  done: '완료',
  failed: '실패',
  cancelled: '중지',
  cancel_unconfirmed: '중지 확인 중',
};

function harnessTag(h: string): string {
  return h === 'agent-agy' ? 'Agy' : h === 'agent-claude' ? 'Claude' : h === 'agent-codex' ? 'Codex' : h;
}

function formatElapsed(run: SubagentRunRecord, now: number): string {
  const end = isActiveSubagentStatus(run.status) ? now : (run.endedAt || run.updatedAt);
  const sec = Math.max(0, Math.floor((end - run.startedAt) / 1000));
  return sec < 60 ? `${sec}초` : `${Math.floor(sec / 60)}분 ${sec % 60}초`;
}

function formatTokens(n: number): string {
  if (!n) return '';
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k tok` : `${n} tok`;
}

const SubagentActivityPane: React.FC<PaneComponentProps> = ({ tab }) => {
  const parentSessionId = typeof tab.state?.parentSessionId === 'string' ? tab.state.parentSessionId : undefined;
  const runsById = useSubagentStore((s) => s.runsById);
  const transcriptsByRunId = useSubagentStore((s) => s.transcriptsByRunId);
  const liveStreamByRunId = useSubagentStore((s) => s.liveStreamByRunId);
  const loadingTranscript = useSubagentStore((s) => s.loadingTranscript);
  const selectedRunId = useSubagentStore((s) => s.selectedRunId);
  const ensureSubscribed = useSubagentStore((s) => s.ensureSubscribed);
  const refreshRuns = useSubagentStore((s) => s.refreshRuns);
  const selectRun = useSubagentStore((s) => s.selectRun);
  const sendUserDirect = useSubagentStore((s) => s.sendUserDirect);
  const cancelRun = useSubagentStore((s) => s.cancelRun);
  const resolvePermission = useSubagentStore((s) => s.resolvePermission);
  const resolveQuestion = useSubagentStore((s) => s.resolveQuestion);

  const [filter, setFilter] = useState<'all' | 'active' | 'done'>('all');
  const [now, setNow] = useState(Date.now);
  const [commandInput, setCommandInput] = useState('');
  const [sending, setSending] = useState(false);
  const [sendNotice, setSendNotice] = useState('');
  const chatScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    ensureSubscribed();
    void refreshRuns(parentSessionId);
  }, [ensureSubscribed, refreshRuns, parentSessionId]);

  const scopedRuns = useMemo(() => {
    const all = Object.values(runsById);
    const filtered = parentSessionId ? all.filter((r) => r.parentSessionId === parentSessionId) : all;
    return filtered.sort((a, b) => {
      const aAct = isActiveSubagentStatus(a.status) ? 0 : 1;
      const bAct = isActiveSubagentStatus(b.status) ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      return b.updatedAt - a.updatedAt;
    });
  }, [runsById, parentSessionId]);

  const activeCount = useMemo(() => scopedRuns.filter((r) => isActiveSubagentStatus(r.status)).length, [scopedRuns]);
  const visibleRuns = useMemo(() => {
    if (filter === 'active') return scopedRuns.filter((r) => isActiveSubagentStatus(r.status));
    if (filter === 'done') return scopedRuns.filter((r) => !isActiveSubagentStatus(r.status));
    return scopedRuns;
  }, [scopedRuns, filter]);

  useEffect(() => {
    if (activeCount === 0) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeCount]);

  const selectedRun = selectedRunId ? runsById[selectedRunId] || null : null;
  const selectedMessages = selectedRun ? transcriptsByRunId[selectedRun.id] || [] : [];
  const selectedStream = selectedRun ? liveStreamByRunId[selectedRun.id] : undefined;

  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [selectedMessages.length, selectedStream?.text]);

  const handleSendDirect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRun || !commandInput.trim() || sending) return;
    const msg = commandInput.trim();
    setSending(true);
    setSendNotice('');
    try {
      const res = await sendUserDirect(selectedRun.id, msg);
      if (res.ok) {
        setCommandInput('');
        setSendNotice(res.mode === 'queued' ? '현재 턴 완료 후 이어서 실행되며 리드에게 자동 고지됩니다.' : '추가 명령을 전달했습니다. 완료 시 리드에게 자동 고지됩니다.');
      } else {
        setSendNotice(res.error || '명령 전송에 실패했습니다.');
      }
    } catch (err) {
      setSendNotice(err instanceof Error ? err.message : '명령 전송 실패');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="h-full w-full flex flex-col min-h-0" style={{ background: 'var(--bg)', color: 'var(--fg)' }}>
      {/* Header */}
      <div className="shrink-0 px-3 py-2 border-b flex items-center justify-between gap-2" style={{ borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-1.5 min-w-0">
          <Bot size={15} style={{ color: 'var(--accent)' }} className="shrink-0" />
          <span className="text-[12.5px] font-semibold truncate">서브에이전트 활동내역</span>
          <span className="px-1.5 py-0.5 rounded-full text-[10.5px] font-medium" style={{ background: 'var(--surface)', color: activeCount > 0 ? 'var(--accent)' : 'var(--muted)' }}>
            실행 {activeCount} · 전체 {scopedRuns.length}
          </span>
        </div>
        <button type="button" onClick={() => void refreshRuns(parentSessionId)} className="p-1 rounded hover:bg-[var(--surface)] cursor-pointer" style={{ color: 'var(--muted)' }} title="새로고침">
          <RefreshCw size={13} />
        </button>
      </div>

      {/* Filter Tabs */}
      <div className="shrink-0 px-3 py-1.5 border-b flex items-center gap-1 text-[11px]" style={{ borderColor: 'var(--border)' }}>
        {(['all', 'active', 'done'] as const).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setFilter(k)}
            className="px-2 py-0.5 rounded-md cursor-pointer transition-colors"
            style={{
              background: filter === k ? 'color-mix(in srgb, var(--accent) 14%, transparent)' : 'transparent',
              color: filter === k ? 'var(--accent)' : 'var(--muted)',
              fontWeight: filter === k ? 600 : 400,
            }}
          >
            {k === 'all' ? '전체' : k === 'active' ? '실행 중' : '완료 · 보관'}
          </button>
        ))}
      </div>

      {/* Top Half: Subagent List */}
      <div className={`${selectedRun ? 'h-[42%] border-b' : 'flex-1'} min-h-[120px] overflow-y-auto scroll-thin p-2 space-y-1.5`} style={{ borderColor: 'var(--border)' }}>
        {visibleRuns.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-4 py-8 text-[12px]" style={{ color: 'var(--muted)' }}>
            <Bot size={22} className="opacity-40 mb-2" />
            <div>아직 가동된 서브에이전트가 없습니다.</div>
            <div className="text-[11px] mt-1 opacity-80">리드가 작업을 위임하면 이곳에 실시간으로 표시됩니다.</div>
          </div>
        ) : (
          visibleRuns.map((run) => {
            const active = isActiveSubagentStatus(run.status);
            const waiting = run.status === 'waiting_approval' || Boolean(run.pendingApproval || run.pendingQuestion);
            const selected = selectedRun?.id === run.id;
            return (
              <div
                key={run.id}
                onClick={() => selectRun(run.id)}
                className="rounded-xl border px-2.5 py-2 cursor-pointer transition-colors space-y-1"
                style={{
                  background: selected ? 'color-mix(in srgb, var(--accent) 9%, var(--card))' : 'var(--card)',
                  borderColor: waiting ? 'var(--warn)' : selected ? 'var(--accent)' : 'var(--border)',
                }}
              >
                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    {waiting ? (
                      <AlertTriangle size={13} style={{ color: 'var(--warn)' }} className="shrink-0" />
                    ) : active ? (
                      <Loader2 size={13} className="animate-spin shrink-0" style={{ color: 'var(--accent)' }} />
                    ) : run.status === 'done' ? (
                      <CheckCircle2 size={13} className="shrink-0" style={{ color: 'var(--success, #22c55e)' }} />
                    ) : (
                      <AlertTriangle size={13} className="shrink-0" style={{ color: 'var(--danger)' }} />
                    )}
                    <span className="text-[12px] font-semibold truncate">{run.agentName}</span>
                    <span className="text-[10.5px] font-mono truncate opacity-75">{run.tag}</span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="text-[10.5px] tabular-nums" style={{ color: waiting ? 'var(--warn)' : active ? 'var(--accent)' : 'var(--muted)' }}>
                      {STATUS_LABEL[run.status]} · {formatElapsed(run, now)}
                    </span>
                    {active && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); void cancelRun(run.id); }}
                        className="p-0.5 rounded hover:bg-[var(--surface)] cursor-pointer"
                        style={{ color: 'var(--danger)' }}
                        title="서브에이전트 중지"
                      >
                        <Square size={10} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="text-[10.5px] flex items-center justify-between gap-2" style={{ color: 'var(--muted)' }}>
                  <span className="truncate">{harnessTag(run.harnessId)} · {run.model}{run.effort && run.effort !== 'default' ? ` (${run.effort})` : ''}</span>
                  {run.tokenTotal > 0 && <span className="shrink-0 tabular-nums">{formatTokens(run.tokenTotal)}</span>}
                </div>
                <div className="text-[11px] truncate" style={{ color: 'var(--fg-soft)' }}>
                  {run.todo ? `[${run.todo.done}/${run.todo.total}] ${run.todo.current || run.stage}` : (run.briefSummary || run.stage)}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Bottom Half: Selected Subagent Live Chat & Follow-up Command */}
      {selectedRun && (
        <div className="flex-1 min-h-0 flex flex-col">
          <div className="shrink-0 px-3 py-1.5 border-b flex items-center justify-between gap-2" style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
            <div className="min-w-0">
              <div className="text-[11.5px] font-semibold truncate">{selectedRun.agentName} · {selectedRun.tag}</div>
              <div className="text-[10px] truncate" style={{ color: 'var(--muted)' }}>
                {harnessTag(selectedRun.harnessId)} · {selectedRun.model} {selectedRun.transcriptPath ? '· 원본 로그 연결됨' : ''}
              </div>
            </div>
            <button type="button" onClick={() => selectRun(null)} className="p-1 rounded hover:bg-[var(--card)] cursor-pointer" style={{ color: 'var(--muted)' }} title="하단 상세 닫기">
              <X size={13} />
            </button>
          </div>

          <div ref={chatScrollRef} className="flex-1 min-h-0 overflow-y-auto scroll-thin p-2.5 space-y-2 text-[12px]">
            {loadingTranscript[selectedRun.id] && selectedMessages.length === 0 && (
              <div className="text-[11.5px]" style={{ color: 'var(--muted)' }}>원본 대화 불러오는 중…</div>
            )}
            {selectedMessages.map((msg) => (
              <div
                key={msg.id}
                className="rounded-xl border px-2.5 py-2 whitespace-pre-wrap break-words leading-relaxed"
                style={{
                  background: msg.role === 'user' ? 'color-mix(in srgb, var(--accent) 8%, var(--card))' : 'var(--card)',
                  borderColor: 'var(--border)',
                }}
              >
                <div className="text-[10px] font-semibold mb-1" style={{ color: 'var(--muted)' }}>
                  {msg.role === 'user' ? '브리프 / 지시' : selectedRun.agentName}
                </div>
                <div>{msg.text || (msg.thinking ? `[사고] ${msg.thinking.slice(0, 240)}` : '(도구 실행 중)')}</div>
              </div>
            ))}
            {isActiveSubagentStatus(selectedRun.status) && (selectedStream?.text || selectedStream?.thinking) && (
              <div className="rounded-xl border px-2.5 py-2 whitespace-pre-wrap break-words leading-relaxed" style={{ background: 'var(--card)', borderColor: 'var(--accent)' }}>
                <div className="text-[10px] font-semibold mb-1 flex items-center gap-1" style={{ color: 'var(--accent)' }}>
                  <Loader2 size={10} className="animate-spin" /><span>실시간 스트림 ({selectedRun.stage})</span>
                </div>
                <div>{selectedStream.text || selectedStream.thinking}</div>
              </div>
            )}
            {selectedRun.pendingApproval && (
              <PermissionPromptCard
                prompt={selectedRun.pendingApproval}
                onRespond={(opt) => void resolvePermission(selectedRun.id, selectedRun.pendingApproval!.requestId, opt)}
              />
            )}
            {selectedRun.pendingQuestion && (
              <QuestionPromptCard
                prompt={selectedRun.pendingQuestion}
                onSubmit={(ans) => void resolveQuestion(selectedRun.id, selectedRun.pendingQuestion!.requestId, ans)}
                onCancel={() => void resolveQuestion(selectedRun.id, selectedRun.pendingQuestion!.requestId, null)}
              />
            )}
          </div>

          {/* Direct follow-up composer (steer/queue while running, resume when finished + auto notify Lead) */}
          <form onSubmit={(e) => void handleSendDirect(e)} className="shrink-0 p-2 border-t space-y-1" style={{ borderColor: 'var(--border)', background: 'var(--card)' }}>
            {sendNotice && <div className="text-[10.5px] px-1" style={{ color: 'var(--accent)' }}>{sendNotice}</div>}
            <div className="flex items-center gap-1.5">
              <input
                value={commandInput}
                onChange={(e) => setCommandInput(e.target.value)}
                placeholder={isActiveSubagentStatus(selectedRun.status) ? '실행 중 추가 명령 전송…' : '종료된 세션 이어서 명령 (리드 자동 고지)…'}
                className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border text-[11.5px] bg-transparent"
                style={{ borderColor: 'var(--border)' }}
              />
              <button
                type="submit"
                disabled={sending || !commandInput.trim()}
                className="p-1.5 rounded-lg cursor-pointer disabled:opacity-40"
                style={{ background: 'var(--accent)', color: '#fff' }}
                title="추가 명령 전송"
              >
                <Send size={13} />
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};

const clientModule: ClientPluginModule = {
  activate(ctx) {
    useSubagentStore.getState().ensureSubscribed();
    ctx.panes.registerType({
      type: SUBAGENT_ACTIVITY_PANE,
      label: '서브에이전트 활동내역',
      description: '활성 및 완료된 서브에이전트 작업 현황·원본 대화·승인·추가 지시',
      icon: Bot,
      accentColor: '#8b5cf6',
      keepAlive: 'never',
      showInLauncher: false,
      showInOmnibox: false,
      order: 48,
      createDefaultState: (init) => ({ title: '서브에이전트 활동내역', state: { ...(init || {}) } }),
      Component: SubagentActivityPane,
    });
  },
};

export const subagentActivityClientPackage: BuiltinPluginPackage = {
  manifest: subagentActivityManifest,
  client: clientModule,
};
