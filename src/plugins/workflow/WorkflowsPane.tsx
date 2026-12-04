import React, { useEffect, useState } from 'react';
import { Bot, ChevronRight, Globe, Layers3, Lock, Plus, Search, Trash2, Wrench } from 'lucide-react';
import type { WorkflowAgent, WorkflowPack } from '../../shared/workflowProtocol';
import { AgentEditorDialog, WorkRuleDialog } from './WorkflowDialogs';
import { HARNESS_OPTIONS, useWorkflowStore } from './workflowStore';

function shortHarness(harnessId: string | null): string {
  if (!harnessId) return '';
  const hit = HARNESS_OPTIONS.find((h) => h.id === harnessId);
  if (!hit) return harnessId;
  return hit.id === 'agent-agy' ? 'Agy' : hit.id === 'agent-claude' ? 'Claude' : 'Codex';
}

function routeSummary(agent: WorkflowAgent): string {
  if (agent.kind === 'lead') return '채팅창 선택 모델 사용';
  if (!agent.harnessId || !agent.model) return '미지정 (꺼짐)';
  const h = shortHarness(agent.harnessId);
  const efLabel = agent.effort ? ({ low: 'Low', medium: 'Medium', high: 'High', xhigh: 'xHigh', max: 'Max', ultra: 'Ultra' }[agent.effort.toLowerCase()] || agent.effort) : '';
  const ef = efLabel && agent.effort !== 'default' ? ` · ${efLabel}` : '';
  return `${h} · ${agent.model}${ef}${!agent.enabled ? ' (꺼짐)' : ''}`;
}

function agentIcon(id: string) {
  if (id === 'web-search') return <Globe size={15} />;
  if (id === 'explore') return <Search size={15} />;
  if (id === 'maintainer') return <Wrench size={15} />;
  return <Bot size={15} />;
}

export const WorkflowsPane: React.FC<{ active: boolean; mobileOpen?: boolean }> = ({ active, mobileOpen }) => {
  const workflows = useWorkflowStore((s) => s.workflows);
  const agents = useWorkflowStore((s) => s.agents);
  const modelsByHarness = useWorkflowStore((s) => s.modelsByHarness);
  const loading = useWorkflowStore((s) => s.loading);
  const error = useWorkflowStore((s) => s.error);
  const ensureLoaded = useWorkflowStore((s) => s.ensureLoaded);
  const refreshHarnessModels = useWorkflowStore((s) => s.refreshHarnessModels);
  const savePack = useWorkflowStore((s) => s.savePack);
  const deletePack = useWorkflowStore((s) => s.deletePack);
  const resetPack = useWorkflowStore((s) => s.resetPack);
  const saveAgent = useWorkflowStore((s) => s.saveAgent);
  const deleteAgent = useWorkflowStore((s) => s.deleteAgent);
  const resetAgent = useWorkflowStore((s) => s.resetAgent);
  const toggleAgent = useWorkflowStore((s) => s.toggleAgent);

  const [editingPack, setEditingPack] = useState<WorkflowPack | 'new' | null>(null);
  const [editingAgent, setEditingAgent] = useState<WorkflowAgent | 'new' | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!active) return;
    void ensureLoaded(true);
    void refreshHarnessModels();
  }, [active, ensureLoaded, refreshHarnessModels]);

  const openPackEditor = async (wf: WorkflowPack) => {
    await ensureLoaded(true);
    const fresh = useWorkflowStore.getState().workflows.find((p) => p.id === wf.id) || wf;
    setEditingPack(fresh);
  };

  const openAgentEditor = async (agent: WorkflowAgent) => {
    await ensureLoaded(true);
    const fresh = useWorkflowStore.getState().agents.find((a) => a.id === agent.id) || agent;
    setEditingAgent(fresh);
  };

  const [deleteError, setDeleteError] = useState('');
  const confirmDeleteAgent = async (agent: WorkflowAgent) => {
    if (busy || agent.kind === 'lead' || !window.confirm(`‘${agent.name}’ 에이전트를 삭제할까요?`)) return;
    setDeleteError('');
    setBusy(true);
    try {
      await deleteAgent(agent.id);
      setEditingAgent(null);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : '에이전트를 삭제하지 못했습니다.');
    } finally {
      setBusy(false);
    }
  };

  if (!active) return null;

  const leadAgent = agents.find((a) => a.kind === 'lead') || null;
  const orderedAgents = [...agents].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.sortOrder - b.sortOrder);
  const builtinAgents = orderedAgents.filter((a) => a.kind === 'builtin');
  const subagents = orderedAgents.filter((a) => a.kind === 'subagent');

  const renderAgentRow = (agent: WorkflowAgent) => {
    const canToggle = agent.kind !== 'lead' && Boolean(agent.harnessId && agent.model);
    return (
      <div key={agent.id} className="flex items-center gap-1">
        <button
          type="button"
          onClick={() => void openAgentEditor(agent)}
          className="schedules-row utilities-row sidebar-resource-row workflows-agent-summary-row flex-1 min-w-0 cursor-pointer"
          title={agent.description}
        >
          <span className="sidebar-resource-icon" style={{ color: agent.enabled ? 'var(--accent-fg)' : 'var(--muted)' }}>
            {agentIcon(agent.id)}
          </span>
          <span className="schedules-row-copy utilities-row-copy min-w-0">
            <b className="flex items-center gap-1 truncate">
              <span className="truncate">{agent.name}</span>
              {agent.permission === 'read' && <Lock size={10} className="shrink-0 opacity-70" />}
            </b>
            <small className="truncate">{routeSummary(agent)}</small>
          </span>
          <ChevronRight size={15} className="utilities-row-chevron shrink-0" />
        </button>
        {agent.kind !== 'lead' && (
          <button type="button" disabled={busy} className="session-panel-action shrink-0 cursor-pointer"
            aria-label={`${agent.name} 삭제`} title={`${agent.name} 삭제`} onClick={() => void confirmDeleteAgent(agent)}>
            <Trash2 size={14} />
          </button>
        )}
        {canToggle && (
          <input
            type="checkbox"
            checked={agent.enabled}
            disabled={busy}
            aria-label={`${agent.name} 활성화 토글`}
            title={agent.enabled ? '활성화됨' : '비활성화됨'}
            onChange={(e) => { setBusy(true); void toggleAgent(agent.id, e.target.checked).finally(() => setBusy(false)); }}
            className="w-3.5 h-3.5 mr-1 shrink-0 accent-[var(--accent)] cursor-pointer"
          />
        )}
      </div>
    );
  };

  return (
    <aside className="mixdog-session-panel mixdog-static-panel flex flex-col select-none min-h-0" data-active="true" data-open={mobileOpen} aria-label="워크플로우">
      <header className="session-panel-header">
        <span className="session-panel-title">워크플로우</span>
      </header>
      <div className="schedules-page flex-1 min-h-0 overflow-y-auto scroll-thin">
        {deleteError && !editingAgent && <p role="alert" className="px-2 py-1.5 text-xs text-[var(--danger)]">{deleteError}</p>}
        {error && <div className="px-2 py-1.5 text-[11.5px] rounded-lg border" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>{error}</div>}
        {loading && workflows.length === 0 ? (
          <div className="px-2 py-4 text-[12px]" style={{ color: 'var(--muted)' }}>워크플로우 불러오는 중…</div>
        ) : (
          <>
            <section className="workflows-models workflows-packs" aria-label="작업 규칙">
              <div className="workflows-section-head">
                <h2>작업 규칙</h2>
                <button type="button" className="session-panel-action schedules-new cursor-pointer" aria-label="새 작업 규칙" title="새 작업 규칙" onClick={() => setEditingPack('new')}>
                  <Plus size={15} />
                </button>
              </div>
              <div className="schedules-list">
                {workflows.map((wf) => (
                  <button key={wf.id} type="button" className="schedules-row utilities-row sidebar-resource-row cursor-pointer" onClick={() => void openPackEditor(wf)} title={wf.description}>
                    <span className="sidebar-resource-icon"><Layers3 size={15} /></span>
                    <span className="schedules-row-copy utilities-row-copy min-w-0">
                      <b className="truncate">{wf.name}</b>
                      <small className="truncate">{wf.description || '작업 규칙'}</small>
                    </span>
                    <ChevronRight size={15} className="utilities-row-chevron shrink-0" />
                  </button>
                ))}
              </div>
            </section>

            {leadAgent && (
              <section className="workflows-models" aria-label="리드 에이전트">
                <h2>리드 에이전트</h2>
                <div className="schedules-list">{renderAgentRow(leadAgent)}</div>
              </section>
            )}

            <section className="workflows-models" aria-label="기본 에이전트">
              <h2>기본 에이전트</h2>
              <div className="schedules-list">{builtinAgents.map(renderAgentRow)}</div>
            </section>

            <section className="workflows-models" aria-label="에이전트">
              <div className="workflows-section-head">
                <h2>에이전트</h2>
                <button type="button" className="session-panel-action schedules-new cursor-pointer" aria-label="새 에이전트 추가" title="새 에이전트 추가" onClick={() => setEditingAgent('new')}>
                  <Plus size={15} />
                </button>
              </div>
              <div className="schedules-list">{subagents.map(renderAgentRow)}</div>
            </section>
          </>
        )}
      </div>

      {editingPack && (
        <WorkRuleDialog
          key={editingPack === 'new' ? 'new' : `${editingPack.id}:${editingPack.updatedAt}`}
          pack={editingPack === 'new' ? null : editingPack}
          busy={busy}
          onClose={() => setEditingPack(null)}
          onSave={async (input) => { setBusy(true); try { await savePack(input); } finally { setBusy(false); } }}
          onDelete={async (id) => { setBusy(true); try { await deletePack(id); } finally { setBusy(false); } }}
          onReset={async (id) => { setBusy(true); try { await resetPack(id); } finally { setBusy(false); } }}
        />
      )}

      {editingAgent && (
        <AgentEditorDialog
          key={editingAgent === 'new' ? 'new' : `${editingAgent.id}:${editingAgent.updatedAt}`}
          agent={editingAgent === 'new' ? null : editingAgent}
          modelsByHarness={modelsByHarness}
          busy={busy}
          onClose={() => setEditingAgent(null)}
          onSave={async (input) => { setBusy(true); try { await saveAgent(input); } finally { setBusy(false); } }}
          onDelete={confirmDeleteAgent}
          deleteError={deleteError}
          onReset={async (id) => { setBusy(true); try { await resetAgent(id); } finally { setBusy(false); } }}
        />
      )}
    </aside>
  );
};
