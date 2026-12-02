import React from 'react';
import { ShieldAlert } from 'lucide-react';
import type { PermissionPrompt } from '../../shared/types';

function translatePermissionOption(opt: { optionId: string; name: string; kind?: string }): string {
  const k = (opt.kind || opt.optionId || '').toLowerCase();
  if (opt.optionId === 'cancel' || opt.name === '거절 후 중단') return '거절 후 중단';
  if (k.includes('reject_always')) return /[가-힣]/.test(opt.name) ? opt.name : '항상 거부';
  if (k.includes('reject_once') || opt.optionId === 'decline') return '거부';
  if (k.includes('allow_always') || opt.name.toLowerCase().includes('always')) return '이 세션에서 항상 허용';
  if (k.includes('allow_once') || k === 'allow' || opt.name.toLowerCase() === 'allow') return '허용';
  if (k.includes('reject') || k.includes('deny') || opt.name.toLowerCase().includes('deny') || opt.name.toLowerCase().includes('reject')) {
    return '거부';
  }
  return opt.name;
}

export function PermissionPromptCard({ prompt: permissionPrompt, onRespond, disabled = false, showCancel = true }: {
  prompt: PermissionPrompt; onRespond: (option: string | null) => void; disabled?: boolean; showCancel?: boolean;
}) {
  return (
    <div
      className="rounded-2xl border px-4 py-3 text-xs space-y-2.5"
      style={{
        background: 'var(--card)',
        borderColor: 'color-mix(in srgb, var(--warn) 45%, transparent)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2 min-w-0">
          <ShieldAlert size={15} className="shrink-0 mt-0.5" style={{ color: 'var(--warn)' }} />
          <div className="min-w-0">
            <div className="font-semibold flex items-center gap-1.5 flex-wrap">
              <span>도구 실행 승인 요청</span>
              <span
                className="font-mono text-[10.5px] px-1.5 py-0.5 rounded-md font-normal"
                style={{ background: 'var(--surface)', color: 'var(--muted)' }}
              >
                {permissionPrompt.toolName}
              </span>
            </div>
            <div className="mt-0.5 font-mono text-[11.5px] break-all" style={{ color: 'var(--fg-soft)' }}>
              {permissionPrompt.argsSummary || permissionPrompt.title}
            </div>
          </div>
        </div>
      </div>

      {permissionPrompt.rawInput && (
        <details className="text-[11px]" style={{ color: 'var(--muted)' }}>
          <summary className="cursor-pointer select-none hover:opacity-100 opacity-80">
            실행 파라미터 상세 보기
          </summary>
          <pre
            className="mt-1.5 p-2 rounded-xl border font-mono text-[11px] overflow-x-auto max-h-36 whitespace-pre-wrap break-words"
            style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
          >
            {permissionPrompt.rawInput}
          </pre>
        </details>
      )}

      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
        {permissionPrompt.options.map((opt, idx) => {
          const isReject =
            (opt.kind || opt.optionId).toLowerCase().includes('reject') ||
            (opt.kind || opt.optionId).toLowerCase().includes('deny');
          const isPrimary = idx === 0 && !isReject;
          return (
            <button
              key={opt.optionId}
              type="button"
              disabled={disabled}
              onClick={() => onRespond(opt.optionId)}
              className="px-3 py-1.5 rounded-lg text-[11.5px] font-medium cursor-pointer transition-opacity hover:opacity-90"
              style={
                isPrimary
                  ? { background: 'var(--accent)', color: '#fff' }
                  : isReject
                    ? {
                        background: 'color-mix(in srgb, var(--danger) 12%, var(--surface))',
                        color: 'var(--danger)',
                      }
                    : { background: 'var(--surface)', color: 'var(--fg-soft)' }
              }
            >
              {translatePermissionOption(opt)}
            </button>
          );
        })}
        {showCancel && !permissionPrompt.options.some((opt) => opt.optionId === 'cancel') && <button
          type="button"
          disabled={disabled}
          onClick={() => onRespond(null)}
          className="px-2.5 py-1.5 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
          style={{ color: 'var(--muted)' }}
        >
          취소
        </button>}
      </div>
    </div>
  );
}
