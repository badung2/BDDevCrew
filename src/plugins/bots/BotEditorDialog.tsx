import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { BotRecord, BotSaveInput } from '../../shared/botProtocol';
import { HARNESS_OPTIONS } from '../workflow/workflowStore';
import { effortLabel, useBotStore } from './botStore';

const inputClass = 'w-full px-3 py-1.5 rounded-lg border text-[12.5px] bg-transparent';
const border = { borderColor: 'var(--border)' };
const selectStyle = { borderColor: 'var(--border)', background: 'var(--card)', color: 'var(--fg)' };
type MdKey = 'identityMd' | 'soulMd' | 'memoryMd' | 'heartbeatMd';
const tabs: [MdKey, string][] = [['identityMd', 'IDENTITY'], ['soulMd', 'SOUL'], ['memoryMd', 'MEMORY'], ['heartbeatMd', 'HEARTBEAT']];
export const BotEditorDialog: React.FC<{ bot: BotRecord | null; primary?: boolean; onClose: () => void }> = ({ bot, primary, onClose }) => {
  const store = useBotStore();
  const [form, setForm] = useState<BotSaveInput>({ name: bot?.name || (primary ? '대표 봇' : ''), description: bot?.description || '', isPrimary: bot?.isPrimary ?? !!primary, harnessId: bot?.harnessId || 'agent-agy', model: bot?.model || '', effort: bot?.effort || '', cwd: bot?.cwd || '', autoClearMin: bot?.autoClearMin ?? 0, kakaoRoom: bot?.kakaoRoom || '', identityMd: bot?.identityMd || '', soulMd: bot?.soulMd || '', memoryMd: bot?.memoryMd || '', heartbeatMd: bot?.heartbeatMd || '', ...(bot ? { id: bot.id, enabled: bot.enabled } : {}) });
  const [tab, setTab] = useState<MdKey>('identityMd'); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const update = (patch: Partial<BotSaveInput>) => setForm((v) => ({ ...v, ...patch }));
  const act = async (fn: () => Promise<void>, close = false) => { setBusy(true); setError(''); try { await fn(); if (close) onClose(); } catch (e) { setError(e instanceof Error ? e.message : '작업에 실패했습니다.'); } finally { setBusy(false); } };
  const models = store.modelsByHarness[form.harnessId || ''] || []; const model = models.find((m) => m.value === form.model);
  return createPortal(<div className="fixed inset-0 z-[120] flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.52)' }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}><div role="dialog" aria-modal="true" aria-label="봇 설정" className="w-full max-w-[620px] max-h-[85vh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden" style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}>
    <header className="flex items-center justify-between px-4 py-3 border-b" style={border}><h3 className="text-[14px] font-semibold">{bot ? '봇 설정' : '새 봇'}</h3><button type="button" aria-label="닫기" onClick={onClose}><X size={16}/></button></header>
    <form className="overflow-y-auto p-4 space-y-3" onSubmit={(e) => { e.preventDefault(); void act(() => store.saveBot({ ...form, name: form.name.trim() }), true); }}>
      <label className="block text-xs space-y-1">이름<input required value={form.name} onChange={(e) => update({ name: e.target.value })} className={inputClass} style={border}/></label>
      <label className="block text-xs space-y-1">설명<input value={form.description} onChange={(e) => update({ description: e.target.value })} className={inputClass} style={border}/></label>
      <label className="flex gap-2 text-xs"><input type="checkbox" checked={form.isPrimary} onChange={(e) => update({ isPrimary: e.target.checked })}/>대표 봇</label>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2"> <label className="text-xs space-y-1">하네스<select value={form.harnessId || ''} onChange={(e) => update({ harnessId: e.target.value, model: '', effort: '' })} className="w-full px-2 py-1.5 rounded-lg border text-[12px]" style={selectStyle}>{HARNESS_OPTIONS.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}</select></label>
      <label className="text-xs space-y-1">모델<select value={form.model || ''} onChange={(e) => update({ model: e.target.value, effort: '' })} className="w-full px-2 py-1.5 rounded-lg border text-[12px]" style={selectStyle}><option value="">기본값</option>{form.model && !model && <option value={form.model}>{form.model}</option>}{models.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}</select></label>
      <label className="text-xs space-y-1">추론 강도<select value={form.effort || ''} onChange={(e) => update({ effort: e.target.value })} className="w-full px-2 py-1.5 rounded-lg border text-[12px]" style={selectStyle}><option value="">기본값</option>{(model?.supportedEfforts?.length ? model.supportedEfforts : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']).map((v) => <option key={v} value={v}>{effortLabel(v)}</option>)}</select></label></div>
      <label className="block text-xs space-y-1">작업 폴더<input value={form.cwd || ''} onChange={(e) => update({ cwd: e.target.value })} className={inputClass} style={border}/></label>
      <label className="block text-xs space-y-1">유휴 자동 정리 (분, 0 = 무제한)<input type="number" min="0" value={form.autoClearMin} onChange={(e) => update({ autoClearMin: Number(e.target.value) })} className={inputClass} style={border}/></label>
      <label className="block text-xs space-y-1">카카오톡 방 이름 매핑<input value={form.kakaoRoom || ''} onChange={(e) => update({ kakaoRoom: e.target.value })} className={inputClass} style={border}/></label>
      <div className="flex gap-2 flex-wrap">{tabs.map(([key, label]) => <button type="button" key={key} onClick={() => setTab(key)} className="px-2 py-1 rounded text-xs" style={{ background: tab === key ? 'var(--accent)' : 'var(--surface)', color: tab === key ? '#fff' : 'var(--fg)' }}>{label}</button>)}<label className="ml-auto text-xs cursor-pointer">.md 불러오기<input hidden type="file" accept=".md,text/markdown" onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ''; if (!file) return; if (!/\.md$/i.test(file.name) || file.size > 256 * 1024) { setError('256 KB 이하의 .md 파일을 선택하세요.'); return; } void file.text().then((text) => update({ [tab]: text })).catch(() => setError('파일을 읽지 못했습니다.')); }}/></label></div>
      <textarea aria-label={`${tab} 마크다운`} rows={7} value={form[tab] || ''} onChange={(e) => update({ [tab]: e.target.value })} className={`${inputClass} font-mono`} style={border}/>
      {error && <p className="text-xs" style={{ color: 'var(--danger)' }}>{error}</p>}
      <footer className="flex flex-wrap gap-2 justify-end border-t pt-3" style={border}>{bot && <><button type="button" disabled={busy} onClick={() => { if (confirm('봇의 홈 대화를 초기화하시겠습니까?')) void act(() => store.resetHome(bot.id)); }} className="mr-auto text-xs">대화 초기화</button><button type="button" disabled={busy} style={{ color: 'var(--danger)' }} onClick={() => { if (confirm('봇을 삭제하시겠습니까?')) void act(() => store.deleteBot(bot.id), true); }}>삭제</button></>}<button type="button" onClick={onClose} className="text-xs px-3">취소</button><button disabled={busy} className="px-3 py-1.5 rounded-lg text-xs" style={{ background: 'var(--accent)', color: '#fff' }}>저장</button></footer>
    </form></div></div>, document.body);
};
