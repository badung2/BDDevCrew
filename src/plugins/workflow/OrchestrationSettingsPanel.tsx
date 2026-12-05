import React, { useEffect, useState } from 'react';
import { Layers3 } from 'lucide-react';
import type { DeskClientContext } from '../../kernel/client';
import { WORKFLOW_RPC, type OrchestrationMode } from '../../shared/workflowProtocol';
import { invokeWf } from './workflowStore';

const modes = [
  ['balanced', '균형 — 필요에 따라 위임'],
  ['focused', '집중 — 핵심 작업 위주로 위임'],
  ['swarm', '병렬 — 독립 작업을 동시에 위임'],
  ['conductor', '풀위임 — 리드가 조율하고 실행은 위임'],
  ['none', '위임 없음 — 리드가 직접 수행'],
] as const satisfies ReadonlyArray<readonly [OrchestrationMode, string]>;

type Limits = Record<OrchestrationMode, number>;
const choices = Array.from({ length: 20 }, (_, i) => i + 1);

function OrchestrationSettingsPanel() {
  const [limits, setLimits] = useState<Limits | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let mounted = true;
    void invokeWf<Limits>(WORKFLOW_RPC.ORCHESTRATION_SETTINGS_GET).then(
      (value) => { if (mounted) setLimits(value); },
      () => { if (mounted) setError('오케스트레이션 설정을 불러오지 못했습니다. 데몬 연결과 버전을 확인해 주세요.'); },
    );
    return () => { mounted = false; };
  }, []);

  const update = async (mode: OrchestrationMode, value: number) => {
    if (mode === 'none' || !limits || saving || !Number.isInteger(value) || value < 1 || value > 20) return;
    setSaving(true);
    setError('');
    try {
      setLimits(await invokeWf<Limits>(WORKFLOW_RPC.ORCHESTRATION_SETTINGS_UPDATE, { [mode]: value }));
    } catch {
      setError('변경 사항을 저장하지 못했습니다.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      {error && <p role="alert" className="text-sm text-[var(--danger)]">{error}</p>}
      {!limits && !error && <p role="status">설정을 불러오는 중…</p>}
      {limits && (
        <fieldset disabled={saving} className="space-y-2">
          <legend className="mb-2 font-medium">모드별 최대 동시 서브에이전트 수</legend>
          {modes.map(([mode, label]) => (
            <label key={mode} className="flex items-center justify-between gap-3 text-sm">
              <span>{label} ({mode})</span>
              <select className="rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-[var(--fg)]"
                disabled={mode === 'none'} value={mode === 'none' ? 0 : limits[mode]} onChange={(event) => void update(mode, Number(event.target.value))}>
                {(mode === 'none' ? [0] : choices).map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}

export function registerOrchestrationSettings(ctx: DeskClientContext): void {
  ctx.slots.register('settings.section', {
    id: 'orchestration-settings',
    group: '에이전트 · 모델',
    title: '오케스트레이션',
    description: '위임 모드별 최대 동시 서브에이전트 수를 설정합니다.',
    icon: Layers3,
    order: 27,
    Component: OrchestrationSettingsPanel,
  });
}
