import React, { useEffect, useMemo, useState } from 'react';
import { ShieldAlert, Sparkles, X } from 'lucide-react';
import { PermissionPromptCard } from '../../src/plugins/pane-chat/PermissionPromptCard';
import { QuestionPromptCard } from '../../src/plugins/pane-chat/QuestionPromptCard';
import { useSubagentStore } from '../../src/plugins/pane-subagent-activity/subagentStore';
import { isActiveSubagentStatus, type SubagentRunRecord } from '../../src/shared/workflowProtocol';
import { useMobileBack } from './mobileRuntime';

function shortHarness(harnessId: string): string {
  if (harnessId === 'agent-claude') return 'Claude';
  if (harnessId === 'agent-codex') return 'Codex';
  if (harnessId === 'agent-agy') return 'AGY';
  return harnessId;
}

function shortModel(run: SubagentRunRecord): string {
  const raw = (run.model || '').trim();
  if (!raw) return shortHarness(run.harnessId);
  return raw.replace(/^models\//i, '');
}

export function isSubagentWaitingApproval(run: SubagentRunRecord): boolean {
  return run.status === 'waiting_approval' || Boolean(run.pendingApproval || run.pendingQuestion);
}

export const MobileSubagentBar: React.FC<{ sessionId?: string }> = ({ sessionId }) => {
  const runsById = useSubagentStore((s) => s.runsById);
  const ensureSubscribed = useSubagentStore((s) => s.ensureSubscribed);
  const refreshRuns = useSubagentStore((s) => s.refreshRuns);
  const resolvePermission = useSubagentStore((s) => s.resolvePermission);
  const resolveQuestion = useSubagentStore((s) => s.resolveQuestion);
  const [popupRunId, setPopupRunId] = useState<string | null>(null);

  useEffect(() => {
    ensureSubscribed();
    void refreshRuns(sessionId);
  }, [ensureSubscribed, refreshRuns, sessionId]);

  // Mobile shows ONLY currently active / waiting-approval subagents (completed ones are hidden immediately)
  const activeRuns = useMemo(() => {
    if (!sessionId) return [] as SubagentRunRecord[];
    return Object.values(runsById)
      .filter((r) => r.parentSessionId === sessionId && (isActiveSubagentStatus(r.status) || isSubagentWaitingApproval(r)))
      .sort((a, b) => {
        const aw = isSubagentWaitingApproval(a) ? 0 : 1;
        const bw = isSubagentWaitingApproval(b) ? 0 : 1;
        if (aw !== bw) return aw - bw;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
  }, [runsById, sessionId]);

  const popupRun = useMemo(() => {
    if (!popupRunId) return null;
    const r = runsById[popupRunId];
    if (!r || !isSubagentWaitingApproval(r)) return null;
    return r;
  }, [popupRunId, runsById]);

  useEffect(() => {
    if (popupRunId && !popupRun) setPopupRunId(null);
  }, [popupRunId, popupRun]);

  useMobileBack(Boolean(popupRun), () => setPopupRunId(null), 'modal');

  if (activeRuns.length === 0) return null;

  return (
    <>
      <div
        className="bd-mobile-activity shrink-0 px-3 py-1.5 border-b flex items-center gap-2 overflow-x-auto no-scrollbar"
        style={{
          background: 'var(--orca-bg-panel)',
          borderColor: 'var(--orca-border-subtle)',
        }}
        aria-label="활동 중인 서브에이전트"
      >
        <span
          className="inline-flex items-center gap-1 text-[11px] font-semibold shrink-0"
          style={{ color: 'var(--orca-text-muted)' }}
        >
          <Sparkles size={12} style={{ color: 'var(--orca-accent)' }} />
          <span>Agents {activeRuns.length}</span>
        </span>
        <div className="flex items-center gap-1.5 min-w-0">
          {activeRuns.map((run) => {
            const waiting = isSubagentWaitingApproval(run);
            const modelEffort = [shortModel(run), run.effort || ''].filter(Boolean).join(' · ');
            const badgeLabel = waiting ? '승인대기중' : '활동중';
            const baseStyle: React.CSSProperties = waiting
              ? {
                  background: 'var(--orca-agent-question-tint)',
                  borderColor: 'color-mix(in srgb, var(--orca-agent-question) 55%, transparent)',
                  color: 'var(--orca-text-primary)',
                }
              : {
                  background: 'var(--orca-bg-raised)',
                  borderColor: 'var(--orca-border-subtle)',
                  color: 'var(--orca-text-primary)',
                };
            const inner = (
              <>
                <span
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${waiting ? '' : 'animate-pulse'}`}
                  style={{ background: waiting ? 'var(--orca-agent-question)' : 'var(--orca-status-green)' }}
                />
                <span className="font-semibold text-[11.5px] truncate max-w-[110px]">{run.agentName}</span>
                {modelEffort && (
                  <span className="text-[10.5px] truncate max-w-[130px]" style={{ color: 'var(--orca-text-secondary)' }}>
                    {modelEffort}
                  </span>
                )}
                <span
                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full shrink-0"
                  style={waiting
                    ? { background: 'var(--orca-agent-question)', color: '#fff' }
                    : { background: 'color-mix(in srgb, var(--orca-status-green) 18%, transparent)', color: 'var(--orca-status-green)' }}
                >
                  {badgeLabel}
                </span>
              </>
            );
            return waiting ? (
              <button
                key={run.id}
                type="button"
                onClick={() => setPopupRunId(run.id)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border shrink-0 cursor-pointer active:scale-[0.98] transition-transform"
                style={baseStyle}
                aria-label={`${run.agentName} 승인 요청 열기`}
              >
                {inner}
              </button>
            ) : (
              <div
                key={run.id}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border shrink-0 select-none"
                style={baseStyle}
              >
                {inner}
              </div>
            );
          })}
        </div>
      </div>

      {popupRun && (
        <div
          className="fixed inset-0 z-[80] flex items-center justify-center p-4"
          style={{ background: 'rgba(0, 0, 0, 0.62)', backdropFilter: 'blur(4px)' }}
          role="dialog"
          aria-modal="true"
          aria-label={`${popupRun.agentName} 승인 요청`}
          onClick={() => setPopupRunId(null)}
        >
          <div
            className="w-full max-w-[440px] max-h-[84vh] rounded-2xl border overflow-hidden flex flex-col shadow-2xl"
            style={{
              background: 'var(--orca-sheet-surface)',
              borderColor: 'var(--orca-border-strong)',
              color: 'var(--orca-text-primary)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="px-4 py-3 border-b flex items-center justify-between gap-2 shrink-0"
              style={{ borderColor: 'var(--orca-border-subtle)' }}
            >
              <div className="min-w-0 flex items-center gap-2">
                <ShieldAlert size={16} className="shrink-0" style={{ color: 'var(--orca-agent-question)' }} />
                <div className="min-w-0">
                  <div className="text-[14px] font-bold truncate">
                    {popupRun.agentName} · 승인 요청
                  </div>
                  <div className="text-[11px] truncate" style={{ color: 'var(--orca-text-secondary)' }}>
                    {[shortModel(popupRun), popupRun.effort || ''].filter(Boolean).join(' · ')}
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="orca-nav-btn shrink-0"
                onClick={() => setPopupRunId(null)}
                aria-label="승인 팝업 닫기"
              >
                <X size={18} />
              </button>
            </div>
            <div className="p-3.5 space-y-3 overflow-y-auto scroll-thin">
              {popupRun.pendingApproval && (
                <PermissionPromptCard
                  prompt={popupRun.pendingApproval}
                  onRespond={(opt) => {
                    void resolvePermission(popupRun.id, popupRun.pendingApproval!.requestId, opt).finally(() => setPopupRunId(null));
                  }}
                />
              )}
              {popupRun.pendingQuestion && (
                <QuestionPromptCard
                  prompt={popupRun.pendingQuestion}
                  onSubmit={(ans) => {
                    void resolveQuestion(popupRun.id, popupRun.pendingQuestion!.requestId, ans).finally(() => setPopupRunId(null));
                  }}
                  onCancel={() => {
                    void resolveQuestion(popupRun.id, popupRun.pendingQuestion!.requestId, null).finally(() => setPopupRunId(null));
                  }}
                />
              )}
              {!popupRun.pendingApproval && !popupRun.pendingQuestion && (
                <div className="text-[12.5px] py-3 text-center" style={{ color: 'var(--orca-text-secondary)' }}>
                  대기 중인 승인 항목이 이미 처리되었습니다.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
