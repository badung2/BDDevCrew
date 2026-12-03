import React from 'react';
import { AlertTriangle, Minimize2, Play, SquarePen, X } from 'lucide-react';
import { formatTokenCountKo, type ContextEfficiencyResult } from '../../shared/contextEfficiency';

export function ContextEfficiencyBanner({
  result,
  sendKey = 'enter',
  onClose,
  onCompact,
  onNewSession,
  onContinue,
}: {
  result: ContextEfficiencyResult;
  sendKey?: 'enter' | 'cmd-enter';
  onClose: () => void;
  onCompact: () => void;
  onNewSession: () => void;
  onContinue: () => void;
}) {
  const buttonClass =
    'inline-flex min-h-[32px] items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium cursor-pointer hover:bg-[var(--surface)] transition-colors';
  const primaryStyle = { background: 'var(--accent)', color: 'var(--accent-foreground, #fff)' };
  const compactDisabled = !result.supportsCompact;
  const compactBeneficial = result.supportsCompact && result.compact.beneficial;
  const newSessionBeneficial = result.newSession.beneficial;

  const headline =
    newSessionBeneficial && compactBeneficial
      ? '새 세션 또는 압축 시 토큰 절감 가능'
      : newSessionBeneficial
        ? '새 세션 시작 시 토큰 절감 가능'
        : '대화 압축 시 토큰 절감 가능';

  return (
    <div
      role="alert"
      className="rounded-2xl border px-3.5 py-3 text-xs"
      style={{
        background: 'var(--card)',
        borderColor: 'color-mix(in srgb, var(--warn) 42%, var(--border))',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <div className="flex items-start gap-2">
        <AlertTriangle size={16} className="shrink-0 mt-0.5" style={{ color: 'var(--warn)' }} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold">{headline}</div>
          <p className="mt-1 leading-relaxed" style={{ color: 'var(--muted)' }}>
            {result.reason}
          </p>
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 leading-relaxed">
            {newSessionBeneficial && (
              <span>
                새 세션: 약 <strong>{formatTokenCountKo(result.newSession.savedTokens)}</strong> 절감 (
                <strong>-{Math.round(result.newSession.savedPct)}%</strong>)
              </span>
            )}
            {compactBeneficial ? (
              <span>
                압축: 약 <strong>{formatTokenCountKo(result.compact.savedTokens)}</strong> 절감 (
                <strong>-{Math.round(result.compact.savedPct)}%</strong>)
              </span>
            ) : !result.supportsCompact ? (
              <span style={{ color: 'var(--muted)' }}>압축: 이 하네스 미지원</span>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="경고 닫기"
          className="shrink-0 rounded-lg p-1 cursor-pointer hover:bg-[var(--surface)]"
          style={{ color: 'var(--muted)' }}
        >
          <X size={16} />
        </button>
      </div>
      <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
          {sendKey === 'cmd-enter' ? 'Ctrl/Cmd+Enter를 한 번 더 누르면 바로 전송됩니다' : 'Enter를 한 번 더 누르면 바로 전송됩니다'}
        </span>
        <div className="flex flex-wrap justify-end gap-1.5">
          <button
            type="button"
            disabled={compactDisabled}
            title={compactDisabled ? '이 하네스는 /compact를 지원하지 않습니다.' : '현재 대화 압축 (/compact)'}
            className={
              compactDisabled
                ? 'inline-flex min-h-[32px] items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium opacity-40 cursor-not-allowed'
                : buttonClass
            }
            style={!compactDisabled && result.recommended === 'compact' ? primaryStyle : undefined}
            onClick={compactDisabled ? undefined : onCompact}
          >
            <Minimize2 size={14} />
            압축
          </button>
          <button
            type="button"
            className={buttonClass}
            style={result.recommended === 'new_session' ? primaryStyle : undefined}
            onClick={onNewSession}
          >
            <SquarePen size={14} />
            새 세션
          </button>
          <button type="button" className={buttonClass} onClick={onContinue}>
            <Play size={14} />
            계속진행
          </button>
        </div>
      </div>
    </div>
  );
}
