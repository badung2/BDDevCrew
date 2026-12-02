import { useEffect, useRef } from 'react';
import type { SessionMetrics } from '../../shared/types';
import { fmtKo } from '../../utils/formatKo';
import { useCommandRegistry } from '../../kernel/client/commandRegistry';

type Props = { metrics?: SessionMetrics; adapterId: string; onClose: () => void; execute: (id: string, args?: unknown) => unknown };
const clamp = (n: number) => Math.max(0, Math.min(100, Number.isFinite(n) ? n : 0));
export const contextPct = (m?: SessionMetrics) => Math.round(Math.max(0, Number.isFinite(m?.usedPct) ? m!.usedPct : (m?.contextWindow ? m.currentContext / m.contextWindow * 100 : 0)));
export const contextColor = (pct: number) => pct >= 85 ? 'var(--danger)' : pct >= 70 ? 'var(--warn)' : 'var(--accent)';

export function ContextGaugePopover({ metrics: m, adapterId, onClose, execute }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const inspector = useCommandRegistry((s) => !!s.commands['runtime-context-inspector:open']);
  useEffect(() => {
    const outside = (e: MouseEvent) => { if (!ref.current?.parentElement?.contains(e.target as Node)) onClose(); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', escape); };
  }, [onClose]);
  const measured = !!m && m.currentContext > 0;
  const pct = contextPct(m);
  const cacheShare = m ? clamp(m.lastCacheRead / Math.max(1, m.currentContext) * 100) : 0;
  const used = clamp(pct);
  const cacheBar = used * cacheShare / 100;
  const freshBar = Math.max(0, used - cacheBar);
  const badge = adapterId.includes('claude') ? 'Claude Code' : adapterId.includes('codex') ? 'Codex CLI' : 'Antigravity';
  const metric = (label: string, value: string, detail?: string) => <div className="rounded-lg p-2" style={{ background: 'var(--surface)' }}><div style={{ color: 'var(--muted)' }}>{label}</div><div className="font-semibold text-[13px] mt-0.5">{value}</div>{detail && <div style={{ color: 'var(--muted)' }}>{detail}</div>}</div>;
  return <div ref={ref} role="dialog" aria-label="컨텍스트 사용량 상세" className="absolute bottom-full right-0 mb-2 z-50 rounded-xl border p-3 text-[11px] w-[min(340px,calc(100vw-24px))] max-h-[min(70vh,600px)] overflow-y-auto" style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)', boxShadow: 'var(--shadow-popover)' }} onClick={(e) => e.stopPropagation()}>
    <div className="flex items-center justify-between gap-2"><strong className="text-[13px]">컨텍스트 사용량</strong><span className="rounded-full px-2 py-0.5 truncate" style={{ background: 'var(--surface)', color: 'var(--muted)' }}>{badge}{m?.model ? ` · ${m.model}` : ''}</span></div>
    {!measured ? <p className="py-6 text-center" style={{ color: 'var(--muted)' }}>첫 응답이 완료되면 컨텍스트 사용량이 표시됩니다.</p> : <>
      <div className="mt-3 flex justify-between items-baseline gap-2"><strong className="text-[15px]">{fmtKo(m.currentContext)} / {fmtKo(m.contextWindow)}</strong><strong style={{ color: contextColor(pct) }}>{pct}%</strong></div>
      <div className="flex h-2 rounded-full overflow-hidden mt-2" style={{ background: 'var(--surface)' }}><div style={{ width: `${cacheBar}%`, background: 'var(--accent)', opacity: 0.5 }} /><div style={{ width: `${freshBar}%`, background: contextColor(pct) }} /></div>
      <div className="mt-1" style={{ color: 'var(--muted)' }}>캐시 읽기 {fmtKo(m.lastCacheRead)} · 신규 입력 {fmtKo(m.lastInputTokens)}</div>
      <div className="grid grid-cols-2 gap-1.5 mt-3">{metric('직전 입력', fmtKo(m.lastInputTokens))}{metric('캐시 읽기 · 적중률', `${fmtKo(m.lastCacheRead)} · ${Math.round(m.lastCacheHitPct)}%`)}{metric('세션 누적', fmtKo(m.sessionCumulative))}{metric('최근 출력 · 속도', fmtKo(m.lastTurnOutput), m.tokPerSec == null ? '속도 미측정' : `${Math.round(m.tokPerSec)} tok/s`)}</div>
      {m.recentTurns?.[0]?.compacted && <div className="mt-2 font-semibold" style={{ color: 'var(--warn)' }}>압축 감지</div>}
      {!!m.toolDeltas?.length && <section className="mt-3"><h3 className="font-semibold mb-1.5">도구별 컨텍스트 증가</h3>{[...m.toolDeltas].sort((a,b) => b.deltaTokens-a.deltaTokens).slice(0,4).map((t) => <div key={t.name} className="flex items-center gap-2 py-1"><span className="truncate flex-1" title={t.name}>{t.name}</span><span style={{ color: 'var(--muted)' }}>{t.count}회</span><div className="w-12 h-1 rounded-full overflow-hidden" style={{ background: 'var(--surface)' }}><div className="h-full" style={{ width: `${clamp(t.sharePct)}%`, background: 'var(--accent)' }} /></div><strong>+{fmtKo(t.deltaTokens)}</strong></div>)}</section>}
      {!!m.recentTurns?.length && <section className="mt-3"><h3 className="font-semibold mb-1.5">최근 턴 추이</h3>{m.recentTurns.slice(0,6).map((t, i) => <div key={`${t.invocation}-${i}`} className="flex justify-between gap-2 py-1 border-t" style={{ borderColor: 'var(--border)' }}><span>#{t.invocation}</span><strong>{fmtKo(t.contextAtCall)}</strong><span style={{ color: t.cacheMiss ? 'var(--danger)' : 'var(--muted)' }}>캐시 {Math.round(t.cacheHitPct)}%{t.compacted ? ' · 압축' : ''}{t.cacheMiss ? ' · 캐시 미스' : ''}</span></div>)}</section>}
    </>}
    <div className="flex flex-wrap gap-2 mt-3 pt-2 border-t" style={{ borderColor: 'var(--border)' }}><button type="button" className="rounded-lg px-2 py-1 hover:opacity-80" style={{ background: 'var(--surface)' }} onClick={() => { onClose(); void execute('hud-token-bar:open-global', { splitIfMissing: true }); }}>토큰 밴드 열기</button>{inspector && <button type="button" className="rounded-lg px-2 py-1 hover:opacity-80" style={{ background: 'var(--surface)' }} onClick={() => { onClose(); void execute('runtime-context-inspector:open'); }}>런타임 컨텍스트 인스펙터 열기</button>}</div>
  </div>;
}
