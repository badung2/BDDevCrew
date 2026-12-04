import { useEffect, useRef } from 'react';
import { ListFilter, Minimize2 } from 'lucide-react';
import type { SessionMetrics } from '../../shared/types';
import { builtinSlashCommandsForAdapter } from './modelCatalog';
import { compactTokens, percent, type ContextCategory } from './contextBreakdown';

type Props = {
  metrics?: SessionMetrics;
  adapterId: string;
  categories: ContextCategory[];
  onClose: () => void;
  onDetail: () => void;
  onCompact: () => void;
  compactDisabled: boolean;
};

export const contextPct = (m?: SessionMetrics) =>
  Math.round(
    Math.max(
      0,
      Number.isFinite(m?.usedPct)
        ? m!.usedPct
        : m?.contextWindow
          ? (m.currentContext / m.contextWindow) * 100
          : 0,
    ),
  );

export const contextColor = (pct: number) =>
  pct >= 85 ? 'var(--danger)' : pct >= 70 ? 'var(--warn)' : 'var(--accent-fg)';

export function ContextProgress({
  categories,
  limit,
  measuredUsed,
}: {
  categories: ContextCategory[];
  limit: number;
  measuredUsed?: number;
}) {
  const maxPct =
    limit > 0 && typeof measuredUsed === 'number'
      ? Math.min(100, Math.max(0, (measuredUsed / limit) * 100))
      : 100;
  let remaining = maxPct;
  return (
    <div
      className="flex h-1.5 rounded-full overflow-hidden gap-[1px]"
      style={{ background: 'var(--surface)' }}
    >
      {categories.map((c) => {
        if (c.tokens <= 0 || remaining <= 0 || limit <= 0) return null;
        const width = Math.min(remaining, (c.tokens / limit) * 100);
        remaining -= width;
        if (width <= 0) return null;
        return (
          <div
            key={c.id}
            title={`${c.name}: ≈${compactTokens(c.tokens)}`}
            style={{ width: `${width}%`, background: c.color, minWidth: '2px' }}
          />
        );
      })}
    </div>
  );
}

export function ContextGaugePopover({
  metrics,
  adapterId,
  categories,
  onClose,
  onDetail,
  onCompact,
  compactDisabled,
}: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const outside = (e: MouseEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) onClose();
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [onClose]);

  const limit = metrics?.contextWindow || 0;
  const used = metrics?.currentContext || 0;
  const measured = used > 0;
  const supportsCompact = builtinSlashCommandsForAdapter(adapterId).some(
    (c) => c.command === '/compact',
  );
  const visibleCategories = categories.filter((c) => c.tokens > 0 || c.items.length > 0);

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label="컨텍스트 요약"
      className="absolute bottom-full right-0 mb-2 z-50 rounded-xl border p-3.5 text-xs w-[min(360px,calc(100vw-24px))] max-h-[70vh] overflow-y-auto"
      style={{
        background: 'var(--card)',
        borderColor: 'var(--border)',
        color: 'var(--fg)',
        boxShadow: 'var(--shadow-popover)',
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2">
        <strong className="text-[13px] font-semibold">컨텍스트</strong>
        <span className="tabular-nums text-[12px]" style={{ color: 'var(--muted)' }}>
          {measured ? (
            <>
              {compactTokens(used)} / {compactTokens(limit)} ·{' '}
              <strong style={{ color: 'var(--fg)' }}>{percent(used, limit)}%</strong>
            </>
          ) : (
            '미측정'
          )}
        </span>
      </div>

      <div className="mt-2.5">
        <ContextProgress categories={categories} limit={limit} measuredUsed={used} />
      </div>

      {!measured ? (
        <p className="py-5 text-center text-[11px]" style={{ color: 'var(--muted)' }}>
          첫 응답이 완료되면 컨텍스트 사용량이 표시됩니다.
        </p>
      ) : (
        <div className="mt-3 space-y-1.5">
          {visibleCategories.map((c) => (
            <div key={c.id} className="flex items-center gap-2 text-[12px]">
              <span
                className="w-2 h-2 rounded-sm shrink-0"
                style={{ background: c.color }}
              />
              <span className="flex-1 truncate">{c.name}</span>
              <span className="tabular-nums font-medium">{compactTokens(c.tokens)}</span>
              <span
                className="tabular-nums w-11 text-right"
                style={{ color: 'var(--muted)' }}
              >
                {percent(c.tokens, limit)}%
              </span>
            </div>
          ))}
        </div>
      )}

      <div
        className={`mt-3.5 pt-2.5 border-t flex items-center gap-2 ${supportsCompact ? 'justify-between' : 'justify-end'}`}
        style={{ borderColor: 'var(--border)' }}
      >
        {supportsCompact && (
          <button
            type="button"
            disabled={compactDisabled}
            onClick={() => {
              onClose();
              onCompact();
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium cursor-pointer transition-opacity hover:opacity-85 disabled:opacity-40 disabled:cursor-not-allowed"
            style={{
              background: 'var(--surface)',
              borderColor: 'var(--border)',
              color: 'var(--fg)',
            }}
          >
            <Minimize2 size={13} />
            <span>압축</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            onClose();
            onDetail();
          }}
          className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[12px] font-medium cursor-pointer transition-opacity hover:opacity-85"
          style={{
            background: 'var(--surface)',
            borderColor: 'var(--border)',
            color: 'var(--fg)',
          }}
        >
          <ListFilter size={13} />
          <span>세부 항목 보기</span>
        </button>
      </div>
    </div>
  );
}
