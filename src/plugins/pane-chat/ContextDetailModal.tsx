import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { SessionMetrics } from '../../shared/types';
import { useCommandRegistry } from '../../kernel/client/commandRegistry';
import {
  buildWaffleCells,
  compactTokens,
  estimateSessionCostUsd,
  percent,
  type ContextCategory,
} from './contextBreakdown';
import { ContextProgress } from './ContextGaugePopover';

type Props = {
  metrics?: SessionMetrics;
  categories: ContextCategory[];
  onClose: () => void;
  execute: (id: string, args?: unknown) => unknown;
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function ContextDetailModal({ metrics: m, categories, onClose, execute }: Props) {
  const inspector = useCommandRegistry((s) => !!s.commands['runtime-context-inspector:open']);
  const [selected, setSelected] = useState<string | null>(
    () => categories.find((c) => c.tokens > 0 || c.items.length > 0)?.id ?? categories[0]?.id ?? null,
  );
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const prevFocused = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
            e.preventDefault();
            last.focus();
          }
        } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      prevFocused?.focus?.();
    };
  }, [onClose]);

  const limit = m?.contextWindow || 0;
  const used = m?.currentContext || 0;
  const active = categories.find((c) => c.id === selected) ?? null;

  const cells = useMemo(
    () => buildWaffleCells(categories, limit, used),
    [categories, limit, used],
  );

  const input = m?.totalInputTokens ?? m?.lastInputTokens ?? 0;
  const output = m?.totalOutputTokens ?? m?.lastTurnOutput ?? 0;
  const read = m?.totalCacheRead ?? m?.lastCacheRead ?? 0;
  const write = m?.totalCacheWrite ?? m?.lastCacheWrite ?? 0;
  const cost = estimateSessionCostUsd(m);

  const footerItems: Array<{ id: string; label: string; value: string }> = [
    { id: 'cost', label: '환산액', value: cost == null ? '추정 불가' : `≈$${cost.toFixed(4)}` },
    {
      id: 'cacheHit',
      label: '캐시 히트율',
      value: `${(m?.overallCacheHitPct ?? m?.lastCacheHitPct ?? 0).toFixed(1)}%`,
    },
    { id: 'input', label: '입력', value: compactTokens(input) },
    { id: 'output', label: '출력', value: compactTokens(output) },
    { id: 'cacheRead', label: '캐시 읽기', value: compactTokens(read) },
    { id: 'cacheWrite', label: '캐시 쓰기', value: compactTokens(write) },
    {
      id: 'speed',
      label: '속도',
      value: m?.tokPerSec == null ? '—' : `${Math.round(m.tokPerSec)} tok/s`,
    },
    { id: 'turns', label: '호출', value: String(m?.invocations ?? 0) },
  ];

  return createPortal(
    <div
      className="fixed inset-0 z-[1000] flex items-center justify-center p-4"
      style={{ background: 'rgba(0, 0, 0, 0.56)', backdropFilter: 'blur(8px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="컨텍스트 상세"
        className="w-full max-w-[820px] max-h-[88vh] flex flex-col overflow-hidden rounded-2xl border"
        style={{
          background: 'var(--card)',
          borderColor: 'var(--border)',
          color: 'var(--fg)',
          boxShadow: 'var(--shadow-popover)',
        }}
      >
        <header className="px-5 pt-4 pb-3.5 border-b" style={{ borderColor: 'var(--border)' }}>
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-[16px] font-semibold">컨텍스트</h2>
            <div className="flex items-center gap-3 text-[12px]">
              <span className="tabular-nums" style={{ color: 'var(--muted)' }}>
                컨텍스트 사용량{' '}
                <strong style={{ color: 'var(--fg)' }}>
                  {compactTokens(used)} / {compactTokens(limit)} · {percent(used, limit)}%
                </strong>
              </span>
              <button
                ref={closeBtnRef}
                type="button"
                aria-label="닫기"
                onClick={onClose}
                className="p-1 rounded-md cursor-pointer hover:bg-[var(--surface)]"
                style={{ color: 'var(--muted)' }}
              >
                <X size={16} />
              </button>
            </div>
          </div>
          <div className="mt-3">
            <ContextProgress categories={categories} limit={limit} measuredUsed={used} />
          </div>
        </header>

        <main className="grid grid-cols-1 md:grid-cols-[290px_1fr] gap-5 p-5 overflow-y-auto flex-1">
          <div className="flex flex-col">
            <div
              className="grid grid-cols-10 gap-1 w-full max-w-[280px] mb-4"
              aria-label="컨텍스트 점유 그리드"
            >
              {Array.from({ length: 100 }, (_, i) => (
                <div
                  key={i}
                  className="aspect-square rounded-[3px]"
                  style={{ background: cells[i] || 'var(--surface)' }}
                />
              ))}
            </div>

            <div
              className="rounded-xl border p-1.5 space-y-0.5"
              style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}
            >
              {categories.map((c) => {
                const isSelected = selected === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelected(c.id)}
                    className="w-full flex items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12px] cursor-pointer transition-colors"
                    style={{
                      background: isSelected ? 'var(--card)' : 'transparent',
                      color: 'var(--fg)',
                    }}
                  >
                    <span
                      className="w-2 h-2 rounded-sm shrink-0"
                      style={{ background: c.color }}
                    />
                    <span className="flex-1 truncate font-medium">{c.name}</span>
                    <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      {c.items.length}개
                    </span>
                    <span
                      className="tabular-nums text-[11px] w-10 text-right"
                      style={{ color: 'var(--muted)' }}
                    >
                      {percent(c.tokens, limit)}%
                    </span>
                    <span className="tabular-nums font-medium w-14 text-right">
                      ≈{compactTokens(c.tokens)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div
            className="rounded-xl border flex flex-col min-h-[260px] overflow-hidden"
            style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}
          >
            {active ? (
              <>
                <div
                  className="flex items-center gap-2 px-4 py-3 border-b"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <span
                    className="w-2 h-2 rounded-sm shrink-0"
                    style={{ background: active.color }}
                  />
                  <strong className="text-[13px] font-semibold">{active.name}</strong>
                  <span className="text-[12px] tabular-nums flex-1" style={{ color: 'var(--muted)' }}>
                    {active.items.length}개 · ≈{compactTokens(active.tokens)}
                  </span>
                  <button
                    type="button"
                    aria-label="세부 항목 닫기"
                    onClick={() => setSelected(null)}
                    className="p-1 rounded-md cursor-pointer hover:bg-[var(--card)]"
                    style={{ color: 'var(--muted)' }}
                  >
                    <X size={14} />
                  </button>
                </div>

                <div className="max-h-[360px] overflow-y-auto divide-y px-4 text-[12px]" style={{ borderColor: 'var(--border)' }}>
                  {active.items.length > 0 ? (
                    active.items.map((item, idx) => (
                      <div
                        key={`${active.id}-${idx}-${item.name}`}
                        className="flex items-center justify-between gap-3 py-2.5"
                        style={{ borderColor: 'var(--border)' }}
                      >
                        <span className="break-all">{item.name}</span>
                        <span
                          className="tabular-nums whitespace-nowrap font-medium"
                          style={{ color: 'var(--fg)' }}
                        >
                          ≈{compactTokens(item.tokens)}
                        </span>
                      </div>
                    ))
                  ) : (
                    <div className="py-10 text-center text-[12px]" style={{ color: 'var(--muted)' }}>
                      개별 항목 내역이 없습니다.
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div
                className="flex-1 flex items-center justify-center p-6 text-[12px]"
                style={{ color: 'var(--muted)' }}
              >
                좌측에서 카테고리를 선택하면 세부 항목이 표시됩니다.
              </div>
            )}
          </div>
        </main>

        <footer
          className="border-t px-5 py-3 flex flex-wrap items-center justify-between gap-3"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>
            {footerItems.map((item) => (
              <span key={item.id} className="tabular-nums">
                {item.label}{' '}
                <strong style={{ color: 'var(--fg)' }}>{item.value}</strong>
              </span>
            ))}
          </div>

          <div className="flex items-center gap-2 text-[11px]">
            <button
              type="button"
              className="rounded-lg border px-2.5 py-1 cursor-pointer hover:opacity-85"
              style={{
                background: 'var(--surface)',
                borderColor: 'var(--border)',
                color: 'var(--fg)',
              }}
              onClick={() => {
                onClose();
                void execute('hud-token-bar:open-global', { splitIfMissing: true });
              }}
            >
              토큰 밴드
            </button>
            {inspector && (
              <button
                type="button"
                className="rounded-lg border px-2.5 py-1 cursor-pointer hover:opacity-85"
                style={{
                  background: 'var(--surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--fg)',
                }}
                onClick={() => {
                  onClose();
                  void execute('runtime-context-inspector:open');
                }}
              >
                런타임 인스펙터
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
