import React, { useEffect, useState } from 'react';
import { RotateCcw, Shield } from 'lucide-react';
import {
  COMMAND_GUARD_TOOLS,
  DEFAULT_COMMAND_GUARD_CONFIG,
  formatCommandGuardDenyReason,
  type CommandGuardPolicyScope,
  type CommandGuardTool,
} from '../../shared/commandGuard';
import { useWorkflowStore } from './workflowStore';

const POLICY_SECTIONS: ReadonlyArray<{
  scope: CommandGuardPolicyScope;
  title: string;
  description: string;
}> = [
  {
    scope: 'read',
    title: '권한 정책 · 읽기 (read)',
    description: '읽기 전용 에이전트 또는 Plan 모드에서 허용할 내장 툴을 선택합니다.',
  },
  {
    scope: 'readWrite',
    title: '권한 정책 · 읽기/쓰기 (read-write)',
    description: '읽기/쓰기 권한을 가진 에이전트 및 일반 모드에서 허용할 내장 툴을 선택합니다.',
  },
];

export const CommandGuardSettingsPanel: React.FC = () => {
  const commandGuard = useWorkflowStore((s) => s.commandGuard);
  const ensureLoaded = useWorkflowStore((s) => s.ensureLoaded);
  const saveCommandGuard = useWorkflowStore((s) => s.saveCommandGuard);

  const [denyDraft, setDenyDraft] = useState(commandGuard.denyMessage);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    void ensureLoaded(true);
  }, [ensureLoaded]);

  useEffect(() => {
    setDenyDraft(commandGuard.denyMessage);
  }, [commandGuard.denyMessage]);

  const toggleTool = async (scope: CommandGuardPolicyScope, tool: CommandGuardTool, allowed: boolean) => {
    setBusy(true);
    setStatus(null);
    try {
      await saveCommandGuard({
        [scope]: {
          ...commandGuard[scope],
          [tool]: allowed,
        },
      });
    } catch (err) {
      setStatus({
        kind: 'err',
        text: err instanceof Error ? err.message : '커맨드 가드 설정을 저장하지 못했습니다.',
      });
    } finally {
      setBusy(false);
    }
  };

  const saveDenyMessage = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const saved = await saveCommandGuard({ denyMessage: denyDraft });
      setDenyDraft(saved.denyMessage);
      setStatus({ kind: 'ok', text: '차단 안내 문구를 저장했습니다.' });
    } catch (err) {
      setStatus({
        kind: 'err',
        text: err instanceof Error ? err.message : '차단 안내 문구를 저장하지 못했습니다.',
      });
    } finally {
      setBusy(false);
    }
  };

  const resetDefaults = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const saved = await saveCommandGuard(DEFAULT_COMMAND_GUARD_CONFIG);
      setDenyDraft(saved.denyMessage);
      setStatus({ kind: 'ok', text: '커맨드 가드 기본값으로 복원했습니다.' });
    } catch (err) {
      setStatus({
        kind: 'err',
        text: err instanceof Error ? err.message : '기본값 복원에 실패했습니다.',
      });
    } finally {
      setBusy(false);
    }
  };

  const previewText = formatCommandGuardDenyReason('BDDevCrew command guard', denyDraft);
  const denyChanged = denyDraft !== commandGuard.denyMessage;

  return (
    <div className="space-y-4">
      <section
        className="rounded-xl border px-4 py-3 flex items-start gap-3"
        style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
      >
        <Shield size={16} className="shrink-0 mt-0.5" style={{ color: 'var(--accent-fg)' }} />
        <div className="text-[12px] leading-relaxed" style={{ color: 'var(--fg-soft, var(--fg))' }}>
          <div className="font-semibold" style={{ color: 'var(--fg)' }}>내장 툴 전용 커맨드 가드</div>
          <p className="mt-0.5 text-[11.5px]" style={{ color: 'var(--muted)' }}>
            커맨드 가드는 아래 8개 내장 툴(Bash, Edit, Write, Read, Glob, Grep, WebFetch, WebSearch)의 허용·차단만 제어합니다.
            에이전트에 연결된 MCP 서버나 커넥터 도구는 차단하지 않습니다.
          </p>
        </div>
      </section>

      {POLICY_SECTIONS.map(({ scope, title, description }) => (
        <section
          key={scope}
          className="rounded-xl border p-4 space-y-3"
          style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
        >
          <div>
            <h4 className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>{title}</h4>
            <p className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>{description}</p>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-2.5 pt-1">
            {COMMAND_GUARD_TOOLS.map((tool) => {
              const checked = commandGuard[scope][tool];
              return (
                <label
                  key={tool}
                  className="inline-flex items-center gap-2 text-[12.5px] select-none cursor-pointer"
                  style={{ color: 'var(--fg)' }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={busy}
                    onChange={(e) => void toggleTool(scope, tool, e.target.checked)}
                    className="w-3.5 h-3.5 shrink-0 accent-[var(--accent)] cursor-pointer disabled:opacity-50"
                  />
                  <span>{tool}</span>
                </label>
              );
            })}
          </div>
        </section>
      ))}

      <section
        className="rounded-xl border p-4 space-y-3"
        style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
      >
        <div>
          <h4 className="text-[13px] font-semibold" style={{ color: 'var(--fg)' }}>차단 시 출력 문구 (Deny 멘트)</h4>
          <p className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
            비워두면 기본 차단 문구만 출력합니다. 내용을 입력하면 기본 문구 뒤에 등록한 내용이 이어서 출력됩니다.
          </p>
        </div>

        <textarea
          value={denyDraft}
          onChange={(e) => setDenyDraft(e.target.value)}
          maxLength={1000}
          rows={3}
          placeholder="비워두면 기본 차단 문구만 출력합니다. 내용을 입력하면 기본 문구 뒤에 이어서 출력됩니다."
          className="w-full px-3 py-2 rounded-lg border text-[12px] bg-transparent resize-y"
          style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
        />

        <div className="space-y-1">
          <div className="text-[11px] font-medium" style={{ color: 'var(--muted)' }}>실제 차단 사유 미리보기</div>
          <pre
            className="rounded-lg border px-3 py-2 text-[11.5px] font-mono whitespace-pre-wrap break-words"
            style={{ background: 'var(--surface)', borderColor: 'var(--border)', color: 'var(--fg-soft, var(--fg))' }}
          >
            {previewText}
          </pre>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="text-[11.5px] min-h-[16px]" role="status" style={{ color: status?.kind === 'err' ? 'var(--danger)' : 'var(--muted)' }}>
            {status?.text || ''}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void resetDefaults()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-[12px] font-medium hover:bg-[var(--surface)] transition-colors cursor-pointer disabled:opacity-50"
              style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
            >
              <RotateCcw size={13} />
              <span>기본값 복원</span>
            </button>
            <button
              type="button"
              disabled={busy || !denyChanged}
              onClick={() => void saveDenyMessage()}
              className="px-4 py-1.5 rounded-lg text-[12px] font-medium cursor-pointer disabled:opacity-50"
              style={{ background: 'var(--accent)', color: '#fff' }}
            >
              문구 저장
            </button>
          </div>
        </div>
      </section>
    </div>
  );
};
