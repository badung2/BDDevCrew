import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, HelpCircle, Layers3, Lock } from 'lucide-react';
import {
  DEFAULT_AGENT_GUIDES,
  ORCHESTRATION_MODE_GUIDES,
  type OrchestrationMode,
} from '../../shared/workflowProtocol';
import { useWorkflowStore } from '../workflow/workflowStore';

export const WorkflowRulePicker: React.FC<{
  projectKey: string;
  disabled?: boolean;
}> = ({ projectKey, disabled = false }) => {
  const workflows = useWorkflowStore((s) => s.workflows);
  const prefs = useWorkflowStore((s) => s.prefs);
  const ensureLoaded = useWorkflowStore((s) => s.ensureLoaded);
  const setProjectPref = useWorkflowStore((s) => s.setProjectPref);

  const [menuOpen, setMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void ensureLoaded();
  }, [ensureLoaded]);

  useEffect(() => {
    if (!menuOpen && !helpOpen) return;
    const onDown = (e: PointerEvent) => {
      if (e.target instanceof Node && wrapRef.current && !wrapRef.current.contains(e.target)) {
        setMenuOpen(false);
        setHelpOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setMenuOpen(false); setHelpOpen(false); }
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen, helpOpen]);

  const key = projectKey.trim() || 'default';
  const pref = prefs[key] || { projectId: key, workflowId: 'default', orchestrationMode: 'balanced' as OrchestrationMode, updatedAt: 0 };
  const activePack = workflows.find((w) => w.id === pref.workflowId) || workflows[0];
  const activeMode = ORCHESTRATION_MODE_GUIDES.find((m) => m.id === pref.orchestrationMode) || ORCHESTRATION_MODE_GUIDES[0];

  return (
    <div ref={wrapRef} className="relative inline-flex items-center gap-0.5 shrink-0">
      <button
        type="button"
        disabled={disabled}
        onClick={() => { setHelpOpen(false); setMenuOpen((v) => !v); }}
        className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg hover:bg-[var(--surface)] cursor-pointer text-[11.5px] max-w-[140px] shrink-0"
        style={{ color: 'var(--fg-soft)' }}
        title={`작업 규칙: ${activePack?.name || 'Default'} · 위임 모드: ${activeMode.label}`}
      >
        <Layers3 size={12} className="shrink-0" style={{ color: 'var(--accent-fg)' }} />
        <span className="truncate">{activePack?.name || 'Default'} · {activeMode.shortLabel}</span>
        <ChevronDown size={11} className="shrink-0" style={{ color: 'var(--muted)' }} />
      </button>
      <button
        type="button"
        onClick={() => { setMenuOpen(false); setHelpOpen((v) => !v); }}
        className="inline-flex items-center justify-center w-5 h-5 rounded-full hover:bg-[var(--surface)] cursor-pointer transition-colors shrink-0"
        style={{ color: helpOpen ? 'var(--accent-fg)' : 'var(--muted)' }}
        title="위임 모드 및 기본 에이전트 안내"
        aria-label="위임 모드 및 기본 에이전트 안내"
      >
        <HelpCircle size={13} />
      </button>

      {menuOpen && (
        <div
          className="absolute bottom-full left-0 mb-2 w-[268px] max-h-[min(560px,80vh)] overflow-y-auto scroll-thin rounded-xl border p-1.5 shadow-xl z-[95] space-y-1.5"
          style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
        >
          <div className="px-2 pt-1 text-[10.5px] font-semibold" style={{ color: 'var(--muted)' }}>작업 규칙 (프로젝트별 자동 저장)</div>
          <div className="space-y-0.5">
            {workflows.map((wf) => {
              const selected = wf.id === pref.workflowId;
              return (
                <button
                  key={wf.id}
                  type="button"
                  onClick={() => { void setProjectPref(key, { workflowId: wf.id }); setMenuOpen(false); }}
                  className="w-full text-left flex items-start justify-between gap-2 px-2 py-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer"
                  style={{ background: selected ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : undefined }}
                >
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium truncate" style={{ color: 'var(--fg)' }}>{wf.name}</div>
                    {wf.description && <div className="text-[10.5px] truncate" style={{ color: 'var(--muted)' }}>{wf.description}</div>}
                  </div>
                  {selected && <Check size={13} className="shrink-0 mt-0.5" style={{ color: 'var(--accent-fg)' }} />}
                </button>
              );
            })}
          </div>
          <div className="border-t my-1" style={{ borderColor: 'var(--border)' }} />
          <div className="px-2 text-[10.5px] font-semibold" style={{ color: 'var(--muted)' }}>위임 모드 (오케스트레이션)</div>
          <div className="space-y-0.5">
            {ORCHESTRATION_MODE_GUIDES.map((m) => {
              const selected = m.id === pref.orchestrationMode;
              return (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => { void setProjectPref(key, { orchestrationMode: m.id }); setMenuOpen(false); }}
                  className="w-full text-left flex items-start justify-between gap-2 px-2 py-1.5 rounded-lg hover:bg-[var(--surface)] cursor-pointer"
                  style={{ background: selected ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : undefined }}
                >
                  <div className="min-w-0">
                    <div className="text-[12px] font-medium" style={{ color: 'var(--fg)' }}>{m.label}</div>
                    <div className="text-[10.5px] leading-snug" style={{ color: 'var(--muted)' }}>{m.whenToUse}</div>
                  </div>
                  {selected && <Check size={13} className="shrink-0 mt-0.5" style={{ color: 'var(--accent-fg)' }} />}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {helpOpen && (
        <div
          className="absolute bottom-full left-0 mb-2 w-[360px] max-h-[min(560px,80vh)] overflow-y-auto scroll-thin rounded-xl border p-3 shadow-xl z-[95] space-y-2.5"
          style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
        >
          <div>
            <div className="text-[12.5px] font-semibold">위임 모드 안내 (기본값 기준)</div>
            <div className="text-[10.5px] mt-0.5" style={{ color: 'var(--muted)' }}>모드는 작업 분할 방식을 정하고, 각 기본 에이전트의 설명이 호출 시점을 정합니다. (커스텀 에이전트 제외)</div>
          </div>
          <div className="space-y-1.5">
            {ORCHESTRATION_MODE_GUIDES.map((m) => (
              <div key={m.id} className="rounded-lg border px-2.5 py-1.5" style={{ borderColor: m.id === pref.orchestrationMode ? 'var(--accent)' : 'var(--border)', background: 'var(--surface)' }}>
                <div className="text-[11.5px] font-semibold">{m.label}</div>
                <div className="text-[11px] leading-snug mt-0.5" style={{ color: 'var(--fg-soft)' }}>{m.summary}</div>
              </div>
            ))}
          </div>
          <div className="border-t pt-2 space-y-1" style={{ borderColor: 'var(--border)' }}>
            <div className="text-[11.5px] font-semibold">기본 에이전트별 호출 상황</div>
            {DEFAULT_AGENT_GUIDES.map((ag) => (
              <div key={ag.id} className="text-[11px] leading-snug flex gap-1.5">
                <span className="font-semibold shrink-0 inline-flex items-center gap-0.5" style={{ color: 'var(--accent-fg)' }}>
                  {ag.name}
                  {ag.readonly && <Lock size={9} />}
                </span>
                <span style={{ color: 'var(--muted)' }}>— {ag.trigger}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
