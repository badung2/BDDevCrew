import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Blocks, FileText, Plug, RotateCcw, SlidersHorizontal, Trash2, Upload, X } from 'lucide-react';
import type { AgentModelOption } from '../../shared/agentProtocol';
import type { WorkflowAgent, WorkflowAgentPermission, WorkflowPack } from '../../shared/workflowProtocol';
import { useIntrospectionStore } from '../../kernel/client';
import { CREW_PLUGIN_RPC, type CrewPluginStateSnapshot } from '../../shared/crewPluginProtocol';
import { crewInvoke, Switch } from '../sidebar-plugins/PluginsPane';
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

const AGENT_EDITOR_TABS = [
  { id: '기본 정보', label: '기본 정보', icon: SlidersHorizontal },
  { id: '크루 플러그인', label: '크루 플러그인', icon: Blocks },
  { id: '하네스 플러그인', label: '하네스 플러그인', icon: Plug },
  { id: '프롬프트', label: '프롬프트', icon: FileText },
] as const;

type AgentEditorTab = (typeof AGENT_EDITOR_TABS)[number]['id'];

export const AgentEditorDialog: React.FC<{
  agent: WorkflowAgent | null; modelsByHarness: Record<string, AgentModelOption[]>; busy: boolean;
  onClose: () => void; onSave: (input: { id?: string; name?: string; description?: string; instructions?: string; permission?: WorkflowAgentPermission; harnessId?: string | null; model?: string | null; effort?: string | null; enabled?: boolean; allowedMcps?: string[]; allowedSkills?: string[]; allowedPlugins?: string[]; allowedCrewMcps?: string[]; allowedCrewSkills?: string[]; allowedCrewConnectors?: string[] }) => Promise<void>;
  onDelete?: (agent: WorkflowAgent) => Promise<void>; onReset?: (id: string) => Promise<void>;
  deleteError?: string;
}> = ({ agent, modelsByHarness, busy, onClose, onSave, onDelete, onReset, deleteError }) => {
  const isLead = agent?.kind === 'lead';
  const locked = Boolean(agent && LOCKED_READONLY_IDS.has(agent.id));
  const [tab, setTab] = useState<AgentEditorTab>('기본 정보');
  const [name, setName] = useState(agent?.name || '');
  const [description, setDescription] = useState(agent?.description || '');
  const [instructions, setInstructions] = useState(agent?.instructions || '');
  const [permission, setPermission] = useState<WorkflowAgentPermission>(agent?.permission || 'inherit');
  const [harnessId, setHarnessId] = useState(agent?.harnessId || '');
  const [model, setModel] = useState(agent?.model || '');
  const [effort, setEffort] = useState(agent?.effort || 'default');
  const [enabled, setEnabled] = useState(agent?.enabled ?? true);
  const [mcps, setMcps] = useState(agent?.allowedMcps || []);
  const [skills, setSkills] = useState(agent?.allowedSkills || []);
  const [plugins, setPlugins] = useState(agent?.allowedPlugins || []);
  const [crewMcps, setCrewMcps] = useState(agent?.allowedCrewMcps || []);
  const [crewSkills, setCrewSkills] = useState(agent?.allowedCrewSkills || []);
  const [crewConnectors, setCrewConnectors] = useState(agent?.allowedCrewConnectors || []);
  const [connectorSearch, setConnectorSearch] = useState('');
  const [crew, setCrew] = useState<CrewPluginStateSnapshot>({ mcps: [], skills: [], connectors: [] });
  const [error, setError] = useState('');
  const runtimeAssets = useIntrospectionStore((s) => s.snapshot?.runtimeAssetsByAdapter?.[harnessId]?.assets);
  const models = modelsByHarness[harnessId] || [];
  const efforts = models.find((m) => m.value === model)?.supportedEfforts || ['low', 'medium', 'high', 'xhigh'];
  useEffect(() => {
    void crewInvoke<CrewPluginStateSnapshot>(CREW_PLUGIN_RPC.STATE_GET).then(setCrew).catch((e) => setError(String(e)));
  }, []);
  const toggle = (items: string[], set: React.Dispatch<React.SetStateAction<string[]>>, id: string) =>
    set(items.includes(id) ? items.filter((x) => x !== id) : [...items, id]);
  const connectedConnectors = crew.connectors.filter((item) => item.status === 'connected' && item.enabled);
  const filteredConnectors = connectedConnectors.filter((item) =>
    [item.name, item.description, item.category].some((value) =>
      value?.toLocaleLowerCase().includes(connectorSearch.trim().toLocaleLowerCase())
    )
  );
  const row = (id: string, label: string, checked: boolean, disabled: boolean, onChange: () => void, badge?: string) => (
    <div key={id} className="flex items-center justify-between gap-3 py-2.5 border-b last:border-b-0" style={{ borderColor: 'var(--border)' }}>
      <span className="text-[12px] flex items-center gap-1.5 min-w-0">
        <span className="truncate">{label}</span>
        {badge && <small className="shrink-0 rounded-full px-2 py-0.5 text-[10px]" style={{ background: 'var(--surface)', color: 'var(--muted)' }}>{badge}</small>}
      </span>
      <Switch label={label} checked={checked} disabled={disabled} onChange={onChange} />
    </div>
  );
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) { setTab('기본 정보'); setError('이름을 입력해 주세요.'); return; }
    try {
      await onSave({
        ...(agent ? { id: agent.id } : {}),
        name: name.trim(),
        description: description.trim(),
        instructions: instructions.trim(),
        permission: locked ? 'read' : permission,
        harnessId: isLead ? null : harnessId || null,
        model: isLead ? null : model || null,
        effort: isLead || effort === 'default' ? null : effort,
        enabled: isLead || Boolean(enabled && harnessId && model),
        ...(!isLead ? {
          allowedMcps: mcps,
          allowedSkills: skills,
          allowedPlugins: plugins,
          allowedCrewMcps: crewMcps,
          allowedCrewSkills: crewSkills,
          allowedCrewConnectors: crewConnectors,
        } : {}),
      });
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : '저장하지 못했습니다.');
    }
  };
  const inputClass = 'w-full px-2.5 py-2 rounded-lg border text-[12px] bg-transparent';
  const fieldStyle = { borderColor: 'var(--border)', background: 'var(--card)', color: 'var(--fg)' };
  const secondaryBtnClass = 'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[12px] font-medium hover:bg-[var(--surface)] transition-colors cursor-pointer disabled:opacity-50';

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center p-4"
      style={{ background: 'rgba(10, 12, 16, 0.48)', backdropFilter: 'blur(4px)' }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={agent ? `에이전트 설정 · ${agent.name}` : '새 에이전트 추가'}
        className="w-full max-w-[780px] h-[min(640px,88vh)] flex flex-col rounded-2xl border shadow-2xl overflow-hidden"
        style={{ background: 'var(--bg)', borderColor: 'var(--border-strong, var(--border))', color: 'var(--fg)' }}
      >
        <header className="shrink-0 flex items-center justify-between px-5 py-3.5 border-b" style={{ borderColor: 'var(--border)', background: 'var(--card)' }}>
          <h3 className="text-[14px] font-semibold">{agent ? `에이전트 설정 · ${agent.name}` : '새 에이전트 추가'}</h3>
          <button type="button" onClick={onClose} aria-label="닫기" className="p-1 rounded-lg hover:bg-[var(--surface)] transition-colors cursor-pointer" style={{ color: 'var(--muted)' }}>
            <X size={16} />
          </button>
        </header>

        <form onSubmit={(e) => void submit(e)} className="flex flex-col flex-1 min-h-0">
          <div className="flex flex-1 min-h-0 overflow-hidden">
            <aside
              className="w-[188px] shrink-0 border-r p-2.5 flex flex-col gap-1 overflow-y-auto"
              style={{ background: 'var(--sidebar, var(--card))', borderColor: 'var(--border)' }}
              aria-label="에이전트 설정 탭"
            >
              {AGENT_EDITOR_TABS.map(({ id, label, icon: Icon }) => {
                const active = tab === id;
                return (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setTab(id)}
                    aria-pressed={active}
                    className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-[12px] text-left transition-colors cursor-pointer"
                    style={{
                      background: active ? 'var(--surface)' : 'transparent',
                      color: active ? 'var(--fg)' : 'var(--muted)',
                      fontWeight: active ? 600 : 400,
                    }}
                  >
                    <Icon size={14} style={{ color: active ? 'var(--accent-fg)' : 'var(--muted)' }} />
                    <span>{label}</span>
                  </button>
                );
              })}
            </aside>

            <div className="flex-1 min-w-0 overflow-y-auto p-5 space-y-4">
              <div className="pb-2 border-b" style={{ borderColor: 'var(--border)' }}>
                <h4 className="text-[13px] font-semibold">{tab}</h4>
              </div>

              {tab === '기본 정보' && (
                <div className="space-y-3.5">
                  <label className="block text-xs space-y-1.5">
                    <span>이름</span>
                    <input className={inputClass} style={fieldStyle} value={name} onChange={(e) => setName(e.target.value)} />
                  </label>
                  <label className="block text-xs space-y-1.5">
                    <span>역할 설명</span>
                    <textarea className={inputClass} style={fieldStyle} value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
                  </label>
                  {isLead ? (
                    <p className="text-xs" style={{ color: 'var(--muted)' }}>리드 에이전트는 현재 채팅의 하네스와 모델을 사용합니다.</p>
                  ) : (
                    <>
                      <div className="grid grid-cols-3 gap-2.5">
                        {[
                          {
                            label: '하네스',
                            value: harnessId,
                            change: (v: string) => { setHarnessId(v); setModel(modelsByHarness[v]?.[0]?.value || ''); setEffort('default'); setMcps([]); setSkills([]); setPlugins([]); },
                            options: [{ value: '', label: '선택 안 함' }, ...HARNESS_OPTIONS.map((h) => ({ value: h.id, label: h.label }))],
                          },
                          {
                            label: '모델',
                            value: model,
                            change: setModel,
                            options: [{ value: '', label: '선택 안 함' }, ...models.map((m) => ({ value: m.value, label: m.label })), ...(model && !models.some((m) => m.value === model) ? [{ value: model, label: model }] : [])],
                          },
                          {
                            label: '추론 강도',
                            value: effort,
                            change: setEffort,
                            options: ['default', ...efforts].map((v) => ({ value: v, label: v })),
                          },
                        ].map((f) => (
                          <label key={f.label} className="text-xs space-y-1.5">
                            <span>{f.label}</span>
                            <select className={inputClass} style={fieldStyle} value={f.value} onChange={(e) => f.change(e.target.value)}>
                              {f.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                            </select>
                          </label>
                        ))}
                      </div>
                      <label className="block text-xs space-y-1.5">
                        <span>권한 정책</span>
                        <select className={inputClass} style={fieldStyle} value={locked ? 'read' : permission} disabled={locked} onChange={(e) => setPermission(e.target.value as WorkflowAgentPermission)}>
                          <option value="inherit">리드 권한 상속</option>
                          <option value="read">읽기 전용</option>
                          <option value="read-write">읽기/쓰기</option>
                        </select>
                      </label>
                      <div className="rounded-xl border px-3.5" style={{ borderColor: 'var(--border)', background: 'var(--card)' }}>
                        {row('enabled', '에이전트 활성화', enabled, false, () => setEnabled(!enabled))}
                      </div>
                    </>
                  )}
                </div>
              )}

              {tab === '크루 플러그인' && (
                <div className="space-y-4">
                  {isLead && <p className="text-xs" style={{ color: 'var(--muted)' }}>리드 채팅창은 크루 플러그인을 필수 사용합니다.</p>}
                  {[
                    { label: 'MCP', items: crew.mcps, selected: crewMcps, set: setCrewMcps },
                    { label: '스킬', items: crew.skills, selected: crewSkills, set: setCrewSkills },
                  ].map((group) => (
                    <section key={group.label} className="space-y-1.5">
                      <h5 className="text-xs font-semibold">{group.label}</h5>
                      {group.items.length ? (
                        <div className="rounded-xl border px-3.5" style={{ borderColor: 'var(--border)', background: 'var(--card)' }}>
                          {group.items.map((item) => row(item.id, item.name, isLead || group.selected.includes(item.id), isLead, () => toggle(group.selected, group.set, item.id), isLead ? '필수' : undefined))}
                        </div>
                      ) : (
                        <p className="text-xs py-1" style={{ color: 'var(--muted)' }}>등록된 항목이 없습니다.</p>
                      )}
                    </section>
                  ))}

                  <section className="space-y-2">
                    <h5 className="text-xs font-semibold">커넥터</h5>
                    {connectedConnectors.length === 0 ? (
                      <p className="text-xs py-1" style={{ color: 'var(--muted)' }}>연결된 커넥터가 없습니다.</p>
                    ) : (
                      <>
                        {connectedConnectors.length > 4 && (
                          <input
                            aria-label="커넥터 검색"
                            className={inputClass}
                            style={fieldStyle}
                            placeholder="이름, 설명, 카테고리 검색"
                            value={connectorSearch}
                            onChange={(e) => setConnectorSearch(e.target.value)}
                          />
                        )}
                        <div className="rounded-xl border px-3.5" style={{ borderColor: 'var(--border)', background: 'var(--card)' }}>
                          {filteredConnectors.length > 0 ? filteredConnectors.map((item) => (
                            <div key={item.id} className="flex items-center gap-3 py-2.5 border-b last:border-b-0" style={{ borderColor: 'var(--border)' }}>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-[12px] font-medium">{item.name}</span>
                                  <span className="rounded-full px-2 py-0.5 text-[10px]" style={{ background: 'var(--surface)', color: 'var(--muted)' }}>{item.mode === 'remote' ? '원격' : '내장'}</span>
                                  {isLead && <span className="text-[10px]" style={{ color: 'var(--muted)' }}>필수</span>}
                                </div>
                                {item.description && <p className="text-[11px] leading-snug mt-1" style={{ color: 'var(--muted)' }}>{item.description}</p>}
                              </div>
                              <Switch label={item.name} checked={isLead || crewConnectors.includes(item.id)} disabled={isLead} onChange={() => toggle(crewConnectors, setCrewConnectors, item.id)} />
                            </div>
                          )) : (
                            <p className="text-xs py-3" style={{ color: 'var(--muted)' }}>일치하는 커넥터가 없습니다.</p>
                          )}
                        </div>
                      </>
                    )}
                  </section>
                </div>
              )}

              {tab === '하네스 플러그인' && (
                <div className="space-y-4">
                  {!harnessId ? (
                    <p className="text-xs" style={{ color: 'var(--muted)' }}>기본 정보에서 하네스를 먼저 선택해 주세요.</p>
                  ) : (
                    [
                      { kind: 'mcp' as const, assetKind: 'mcp', label: 'MCP', selected: mcps, set: setMcps },
                      { kind: 'skill' as const, assetKind: 'skill', label: '스킬', selected: skills, set: setSkills },
                      { kind: 'plugin' as const, assetKind: 'plugin-bundle', label: '플러그인', selected: plugins, set: setPlugins },
                    ].map((g) => {
                      const names = [...new Set((runtimeAssets || []).filter((a) => a.kind === g.assetKind).map((a) => a.name))].sort();
                      return (
                        <section key={g.kind} className="space-y-1.5">
                          <h5 className="text-xs font-semibold">{g.label}</h5>
                          {names.length ? (
                            <div className="rounded-xl border px-3.5" style={{ borderColor: 'var(--border)', background: 'var(--card)' }}>
                              {names.map((n) => row(n, n, isLead || g.selected.includes(n), isLead, () => toggle(g.selected, g.set, n)))}
                            </div>
                          ) : (
                            <p className="text-xs py-1" style={{ color: 'var(--muted)' }}>등록된 항목이 없습니다.</p>
                          )}
                        </section>
                      );
                    })
                  )}
                </div>
              )}

              {tab === '프롬프트' && (
                <label className="block text-xs space-y-2">
                  <span>시스템 프롬프트</span>
                  <textarea
                    className={inputClass + ' font-mono resize-none min-h-[410px]'}
                    style={fieldStyle}
                    value={instructions}
                    onChange={(e) => setInstructions(e.target.value)}
                  />
                </label>
              )}

              {error && <p className="text-xs" style={{ color: 'var(--danger)' }} role="alert">{error}</p>}
            </div>
          </div>

          {deleteError && <p role="alert" className="px-5 py-2 text-xs text-[var(--danger)]">{deleteError}</p>}
          <footer className="shrink-0 flex justify-between items-center px-5 py-3 border-t" style={{ borderColor: 'var(--border)', background: 'var(--card)' }}>
            <div className="flex items-center gap-2">
              {agent?.isBuiltin && onReset && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onReset(agent.id).then(onClose)}
                  className={secondaryBtnClass}
                  style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
                >
                  <RotateCcw size={13} />
                  <span>기본값 복원</span>
                </button>
              )}
              {agent && agent.kind !== 'lead' && onDelete && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onDelete(agent)}
                  className={secondaryBtnClass}
                  style={{ borderColor: 'var(--border)', color: 'var(--danger)' }}
                >
                  <Trash2 size={13} />
                  <span>삭제</span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className={secondaryBtnClass}
                style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
              >
                취소
              </button>
              <button
                type="submit"
                disabled={busy}
                className="px-4 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer disabled:opacity-50"
                style={{ background: 'var(--accent)', color: '#fff' }}
              >
                저장
              </button>
            </div>
          </footer>
        </form>
      </div>
    </div>,
    document.body
  );
};
