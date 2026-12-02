import React, { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, Trash2, Upload, X } from 'lucide-react';
import type { AgentModelOption } from '../../shared/agentProtocol';
import { isMandatorySubagentAsset, type WorkflowAgent, type WorkflowAgentPermission, type WorkflowPack } from '../../shared/workflowProtocol';
import { useIntrospectionStore } from '../../kernel/client';
import { HARNESS_OPTIONS } from './workflowStore';

const MAX_IMPORT_BYTES = 256 * 1024;
const LOCKED_READONLY_IDS = new Set(['explore', 'reviewer', 'advisor', 'security']);

export const WorkRuleDialog: React.FC<{
  pack: WorkflowPack | null;
  busy: boolean;
  onClose: () => void;
  onSave: (input: { id?: string; name: string; description: string; body: string }) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
  onReset?: (id: string) => Promise<void>;
}> = ({ pack, busy, onClose, onSave, onDelete, onReset }) => {
  const [name, setName] = useState(pack?.name || '');
  const [description, setDescription] = useState(pack?.description || '');
  const [body, setBody] = useState(pack?.body || '');
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!/\.(md|txt)$/i.test(file.name) || file.size > MAX_IMPORT_BYTES) {
      setError('256 KB 이하의 .md 또는 .txt 파일만 불러올 수 있습니다.');
      return;
    }
    setBody(await file.text());
    setError('');
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) { setError('작업 규칙 이름을 입력해 주세요.'); return; }
    if (!body.trim()) { setError('작업 규칙 본문은 비워둘 수 없습니다.'); return; }
    setError('');
    try {
      await onSave({ ...(pack ? { id: pack.id } : {}), name: name.trim(), description: description.trim(), body: body.trim() });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '저장에 실패했습니다.');
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.52)' }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-[540px] max-h-[85vh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden" style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}>
        <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border)' }}>
          <h3 className="text-[14px] font-semibold">{pack ? `작업 규칙 편집 · ${pack.name}` : '새 작업 규칙'}</h3>
          <button type="button" onClick={onClose} className="p-1 rounded-lg hover:bg-[var(--surface)] cursor-pointer" style={{ color: 'var(--muted)' }}><X size={16} /></button>
        </div>
        <form onSubmit={(e) => void submit(e)} className="flex-1 min-h-0 flex flex-col overflow-y-auto p-4 space-y-3">
          <label className="block space-y-1">
            <span className="text-[12px] font-medium">이름</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="예: 엄격 코드리뷰" className="w-full px-3 py-1.5 rounded-lg border text-[12.5px] bg-transparent" style={{ borderColor: 'var(--border)' }} required />
          </label>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium">한 줄 설명</span>
            <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="채팅 하단 목록에 표시될 짧은 설명" className="w-full px-3 py-1.5 rounded-lg border text-[12.5px] bg-transparent" style={{ borderColor: 'var(--border)' }} />
          </label>
          <div className="space-y-1 flex-1 flex flex-col min-h-0">
            <div className="flex items-center justify-between">
              <span className="text-[12px] font-medium">지침 본문 (WORKFLOW.md)</span>
              <button type="button" onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:bg-[var(--surface)]" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                <Upload size={11} /><span>.md 불러오기</span>
              </button>
              <input ref={fileRef} type="file" accept=".md,.txt" hidden onChange={(e) => void handleImport(e)} />
            </div>
            <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={9} placeholder="리드 에이전트에게 주입할 작업 규칙 내용을 작성하세요..." className="w-full px-3 py-2 rounded-lg border text-[12px] font-mono bg-transparent leading-relaxed resize-y" style={{ borderColor: 'var(--border)' }} required />
          </div>
          {error && <div className="text-[11.5px]" style={{ color: 'var(--danger)' }}>{error}</div>}
          <div className="flex items-center justify-between pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-1.5">
              {pack?.isBuiltin && onReset && (
                <button type="button" disabled={busy} onClick={() => void onReset(pack.id).then(onClose)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11.5px] cursor-pointer hover:bg-[var(--surface)]" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                  <RotateCcw size={12} /><span>기본값 복원</span>
                </button>
              )}
              {pack && !pack.isBuiltin && onDelete && (
                <button type="button" disabled={busy} onClick={() => void onDelete(pack.id).then(onClose)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11.5px] cursor-pointer hover:bg-[var(--surface)]" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
                  <Trash2 size={12} /><span>삭제</span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg border text-[12px] cursor-pointer hover:bg-[var(--surface)]" style={{ borderColor: 'var(--border)' }}>취소</button>
              <button type="submit" disabled={busy} className="px-3.5 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer" style={{ background: 'var(--accent)', color: '#fff' }}>저장</button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

export const AgentEditorDialog: React.FC<{
  agent: WorkflowAgent | null;
  modelsByHarness: Record<string, AgentModelOption[]>;
  busy: boolean;
  onClose: () => void;
  onSave: (input: {
    id?: string;
    name?: string;
    description?: string;
    instructions?: string;
    permission?: WorkflowAgentPermission;
    harnessId?: string | null;
    model?: string | null;
    effort?: string | null;
    enabled?: boolean;
    allowedMcps?: string[];
    allowedSkills?: string[];
    allowedPlugins?: string[];
  }) => Promise<void>;
  onDelete?: (id: string) => Promise<void>;
  onReset?: (id: string) => Promise<void>;
}> = ({ agent, modelsByHarness, busy, onClose, onSave, onDelete, onReset }) => {
  const isLead = agent?.kind === 'lead';
  const readOnlyLocked = Boolean(agent && LOCKED_READONLY_IDS.has(agent.id));
  const [name, setName] = useState(agent?.name || '');
  const [description, setDescription] = useState(agent?.description || '');
  const [instructions, setInstructions] = useState(agent?.instructions || '');
  const [permission, setPermission] = useState<WorkflowAgentPermission>(agent?.permission || 'inherit');
  const [harnessId, setHarnessId] = useState(agent?.harnessId || '');
  const [allowedMcps, setAllowedMcps] = useState<string[]>(agent?.allowedMcps || []);
  const [allowedSkills, setAllowedSkills] = useState<string[]>(agent?.allowedSkills || []);
  const [allowedPlugins, setAllowedPlugins] = useState<string[]>(agent?.allowedPlugins || []);
  const runtimeAssets = useIntrospectionStore((s) => s.snapshot?.runtimeAssetsByAdapter?.[harnessId]?.assets);
  const [model, setModel] = useState(agent?.model || '');
  const [effort, setEffort] = useState(agent?.effort || 'default');
  const [enabled, setEnabled] = useState(agent ? agent.enabled : true);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  const harnessModels = useMemo(() => (harnessId ? modelsByHarness[harnessId] || [] : []), [harnessId, modelsByHarness]);
  const selectedModelObj = useMemo(() => harnessModels.find((m) => m.value === model), [harnessModels, model]);
  const effortOptions = useMemo(() => {
    const list = selectedModelObj?.supportedEfforts;
    if (list && list.length > 0) return ['default', ...list];
    return ['default', 'low', 'medium', 'high', 'xhigh'];
  }, [selectedModelObj]);

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!/\.(md|txt)$/i.test(file.name) || file.size > MAX_IMPORT_BYTES) {
      setError('256 KB 이하의 .md 또는 .txt 파일만 불러올 수 있습니다.');
      return;
    }
    setInstructions(await file.text());
    setError('');
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) { setError('에이전트 이름을 입력해 주세요.'); return; }
    setError('');
    try {
      await onSave({
        ...(agent ? { id: agent.id } : {}),
        name: name.trim() || agent?.name,
        description: description.trim(),
        instructions: instructions.trim(),
        permission: readOnlyLocked ? 'read' : permission,
        harnessId: isLead ? null : (harnessId || null),
        model: isLead ? null : (harnessId && model ? model : null),
        effort: isLead ? null : (harnessId && model && effort && effort !== 'default' ? effort : null),
        enabled: isLead ? true : Boolean(enabled && harnessId && model),
        ...(!isLead ? { allowedMcps, allowedSkills, allowedPlugins } : {}),
      });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '저장에 실패했습니다.');
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[120] flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.52)' }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="w-full max-w-[560px] max-h-[88vh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden" style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}>
        <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--border)' }}>
          <h3 className="text-[14px] font-semibold">{agent ? `에이전트 설정 · ${agent.name}` : '새 서브에이전트 추가'}</h3>
          <button type="button" onClick={onClose} className="p-1 rounded-lg hover:bg-[var(--surface)] cursor-pointer" style={{ color: 'var(--muted)' }}><X size={16} /></button>
        </div>
        <form onSubmit={(e) => void submit(e)} className="flex-1 min-h-0 flex flex-col overflow-y-auto p-4 space-y-3">
          {!isLead && (
            <div className="flex items-center justify-between rounded-xl border px-3 py-2" style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
              <div>
                <div className="text-[12px] font-medium">서브에이전트 활성화</div>
                <div className="text-[11px]" style={{ color: 'var(--muted)' }}>하네스와 모델을 지정해야 리드의 위임 목록에 노출됩니다.</div>
              </div>
              <input type="checkbox" checked={enabled && Boolean(harnessId && model)} disabled={!harnessId || !model} onChange={(e) => setEnabled(e.target.checked)} className="w-4 h-4 accent-[var(--accent)] cursor-pointer" />
            </div>
          )}
          {isLead ? (
            <div className="rounded-xl border px-3 py-2 text-[11.5px]" style={{ borderColor: 'var(--border)', background: 'var(--surface)', color: 'var(--muted)' }}>
              리드 에이전트는 현재 채팅창에서 선택한 하네스·모델·추론을 그대로 사용합니다. 여기서는 이름·역할 설명·리드 추가 지침을 편집할 수 있습니다.
            </div>
          ) : (
            <div className="grid grid-cols-3 gap-2">
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium">하네스</span>
                <select
                  value={harnessId}
                  onChange={(e) => {
                    const nextH = e.target.value;
                    if (nextH !== harnessId) {
                      setAllowedMcps([]);
                      setAllowedSkills([]);
                      setAllowedPlugins([]);
                    }
                    setHarnessId(nextH);
                    const list = modelsByHarness[nextH] || [];
                    setModel(list[0]?.value || '');
                    setEffort('default');
                    if (nextH && list[0]?.value) setEnabled(true);
                  }}
                  className="w-full px-2 py-1.5 rounded-lg border text-[12px]" style={{ borderColor: 'var(--border)', background: 'var(--card)', color: 'var(--fg)' }}
                >
                  <option value="">미지정 (꺼짐)</option>
                  {HARNESS_OPTIONS.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium">모델</span>
                <select value={model} disabled={!harnessId} onChange={(e) => setModel(e.target.value)} className="w-full px-2 py-1.5 rounded-lg border text-[12px]" style={{ borderColor: 'var(--border)', background: 'var(--card)', color: 'var(--fg)' }}>
                  <option value="">모델 선택</option>
                  {harnessModels.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                  {model && !harnessModels.some((m) => m.value === model) && <option value={model}>{model}</option>}
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium">추론 강도</span>
                <select value={effort} disabled={!harnessId || !model} onChange={(e) => setEffort(e.target.value)} className="w-full px-2 py-1.5 rounded-lg border text-[12px]" style={{ borderColor: 'var(--border)', background: 'var(--card)', color: 'var(--fg)' }}>
                  {effortOptions.map((ef) => <option key={ef} value={ef}>{ef === 'default' ? '기본' : ({ low: 'Low', medium: 'Medium', high: 'High', xhigh: 'xHigh', max: 'Max', ultra: 'Ultra' }[ef.toLowerCase()] || ef)}</option>)}
                </select>
              </label>
            </div>
          )}
          {!isLead && (
            <section className="space-y-2 rounded-xl border p-3" style={{ borderColor: 'var(--border)' }}>
              <div className="text-[12px] font-medium">허용할 하네스 자산</div>
              {!harnessId ? <p className="text-[11px]" style={{ color: 'var(--muted)' }}>하네스를 먼저 선택하세요</p> : (
                <>
                  <p className="text-[11px]" style={{ color: 'var(--muted)' }}>체크한 항목만 서브에이전트에 허용됩니다. 필수 자산은 해제할 수 없습니다.</p>
                  {([
                    { kind: 'mcp' as const, assetKind: 'mcp', label: 'MCP', selected: allowedMcps, setSelected: setAllowedMcps },
                    { kind: 'skill' as const, assetKind: 'skill', label: '스킬', selected: allowedSkills, setSelected: setAllowedSkills },
                    { kind: 'plugin' as const, assetKind: 'plugin-bundle', label: '플러그인', selected: allowedPlugins, setSelected: setAllowedPlugins },
                  ]).map(({ kind, assetKind, label, selected, setSelected }) => {
                    const names = [...new Set((runtimeAssets || []).filter((asset) => asset.kind === assetKind).map((asset) => asset.name))]
                      .sort((a, b) => Number(isMandatorySubagentAsset(kind, b)) - Number(isMandatorySubagentAsset(kind, a)) || a.localeCompare(b));
                    return (
                      <fieldset key={kind} className="space-y-1">
                        <legend className="text-[11.5px] font-medium">{label}</legend>
                        {names.length === 0 ? <p className="text-[11px]" style={{ color: 'var(--muted)' }}>설치된 항목 없음</p> : names.map((name) => {
                          const mandatory = isMandatorySubagentAsset(kind, name);
                          return (
                            <label key={name} className="flex items-center gap-2 text-[11.5px]">
                              <input type="checkbox" checked={mandatory || selected.includes(name)} disabled={mandatory} onChange={(e) => setSelected((current) => e.target.checked ? [...current, name] : current.filter((item) => item !== name))} className="accent-[var(--accent)]" />
                              <span>{name}</span>
                              {mandatory && <span className="rounded px-1 text-[10px]" style={{ background: 'var(--surface)', color: 'var(--muted)' }}>필수</span>}
                            </label>
                          );
                        })}
                      </fieldset>
                    );
                  })}
                </>
              )}
            </section>
          )}
          <div className={isLead ? 'grid grid-cols-1 gap-2' : 'grid grid-cols-2 gap-2'}>
            <label className="block space-y-1">
              <span className="text-[11.5px] font-medium">이름</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="예: DB Architect" className="w-full px-2.5 py-1.5 rounded-lg border text-[12px] bg-transparent" style={{ borderColor: 'var(--border)' }} />
            </label>
            {!isLead && (
              <label className="block space-y-1">
                <span className="text-[11.5px] font-medium">권한 정책</span>
                <select value={readOnlyLocked ? 'read' : permission} disabled={readOnlyLocked} onChange={(e) => setPermission(e.target.value as WorkflowAgentPermission)} className="w-full px-2 py-1.5 rounded-lg border text-[12px]" style={{ borderColor: 'var(--border)', background: 'var(--card)', color: 'var(--fg)' }}>
                  <option value="inherit">리드 권한 상속</option>
                  <option value="read">읽기 전용 (쓰기 차단)</option>
                  <option value="read-write">읽기/쓰기</option>
                </select>
              </label>
            )}
          </div>
          <label className="block space-y-1">
            <span className="text-[11.5px] font-medium">역할 설명 (리드가 언제 호출할지 판단하는 기준)</span>
            <textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} className="w-full px-2.5 py-1.5 rounded-lg border text-[12px] bg-transparent resize-y" style={{ borderColor: 'var(--border)' }} />
          </label>
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-medium">에이전트 지침 (AGENT.md)</span>
              <button type="button" onClick={() => fileRef.current?.click()} className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:bg-[var(--surface)]" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                <Upload size={11} /><span>.md 불러오기</span>
              </button>
              <input ref={fileRef} type="file" accept=".md,.txt" hidden onChange={(e) => void handleImport(e)} />
            </div>
            <textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} rows={6} className="w-full px-2.5 py-2 rounded-lg border text-[12px] font-mono bg-transparent leading-relaxed resize-y" style={{ borderColor: 'var(--border)' }} />
          </div>
          {error && <div className="text-[11.5px]" style={{ color: 'var(--danger)' }}>{error}</div>}
          <div className="flex items-center justify-between pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-1.5">
              {agent?.isBuiltin && onReset && (
                <button type="button" disabled={busy} onClick={() => void onReset(agent.id).then(onClose)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11.5px] cursor-pointer hover:bg-[var(--surface)]" style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}>
                  <RotateCcw size={12} /><span>기본값 복원</span>
                </button>
              )}
              {agent && !agent.isBuiltin && onDelete && (
                <button type="button" disabled={busy} onClick={() => void onDelete(agent.id).then(onClose)} className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border text-[11.5px] cursor-pointer hover:bg-[var(--surface)]" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
                  <Trash2 size={12} /><span>삭제</span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button type="button" onClick={onClose} className="px-3 py-1.5 rounded-lg border text-[12px] cursor-pointer hover:bg-[var(--surface)]" style={{ borderColor: 'var(--border)' }}>취소</button>
              <button type="submit" disabled={busy} className="px-3.5 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer" style={{ background: 'var(--accent)', color: '#fff' }}>저장</button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};
