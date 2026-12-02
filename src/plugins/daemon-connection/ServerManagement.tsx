import React, { useCallback, useEffect, useState } from 'react';
import type { DaemonManagementStatus } from './managementTypes';

type Rpc = <T>(method: string, payload?: unknown) => Promise<T>;
type Reply<T> = { supported: false } | { supported: true; data: T };
const button = 'rounded-md border border-[var(--border)] px-3 py-1.5 hover:bg-[var(--surface-active)] disabled:opacity-40';
const updates = {
  current: '시작 시 최신 버전 확인',
  updated: '시작 시 업데이트 적용',
  unavailable: '시작 시 업데이트 확인 실패',
  'not-checked': '시작 시 업데이트 검사 기록 없음',
};
const kinds = {
  'plugin-bundle': '플러그인', 'rule': '규칙', 'skill': '스킬', 'mcp': 'MCP', 'preset': '프리셋',
  'hook': '훅', 'subagent': '서브에이전트', 'prompt-template': '프롬프트',
};
const scopes = {
  builtin: '기본 제공', global: '전역', workspace: '프로젝트',
  'session-overlay': '세션', plugin: '플러그인 소속', preset: '프리셋',
};

export function ServerManagement({ invoke, hostId, hostName }: { invoke: Rpc; hostId: string; hostName: string }) {
  const [reply, setReply] = useState<Reply<DaemonManagementStatus>>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<'read' | 'write'>();
  const [note, setNote] = useState('');
  const load = useCallback(() => invoke<Reply<DaemonManagementStatus>>('daemon-management:get', { hostId }), [hostId, invoke]);
  useEffect(() => {
    let alive = true;
    void load().then((result) => { if (alive) setReply(result); }).catch(() => {
      if (alive) setNote('서버 관리 정보를 읽지 못했습니다.');
    });
    return () => { alive = false; };
  }, [load]);
  const refresh = async () => {
    setBusy(true); setProgress('read'); setNote('');
    try { setReply(await load()); }
    catch { setNote('서버 관리 정보를 새로 읽지 못했습니다.'); }
    finally { setBusy(false); setProgress(undefined); }
  };
  const toggle = async (assetId: string, name: string, enabled: boolean) => {
    if (!window.confirm(`${hostName}의 Antigravity 전역 플러그인 ‘${name}’을 ${enabled ? '활성화' : '비활성화'}할까? 이 서버의 다른 Antigravity 세션에도 영향을 줄 수 있습니다.`)) return;
    setBusy(true); setProgress('write'); setNote('');
    let result: Reply<{ enabled: boolean; changed: boolean }> | undefined;
    try {
      result = await invoke<Reply<{ enabled: boolean; changed: boolean }>>('daemon-management:agy-plugin-set', { hostId, assetId, enabled });
      if (result.supported) setNote(result.data.changed ? '서버에서 새 상태를 확인했어.' : '서버가 이미 그 상태야.');
      else setNote('이 데몬 버전은 관리 기능을 지원하지 않습니다.');
    } catch {
      setNote('변경 결과를 확인하지 못했습니다. 현재 서버 상태를 다시 읽을게.');
    }
    try { setReply(await load()); }
    catch { setNote(result?.supported ? '서버에서 변경은 확인했지만 목록을 갱신하지 못했습니다.' : '변경 결과와 새 목록을 확인하지 못했습니다.'); }
    finally { setBusy(false); setProgress(undefined); }
  };
  const status = reply?.supported ? reply.data : undefined;
  return <section className="space-y-3 text-sm" aria-label="선택한 데몬 관리">
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0"><h3 className="break-all font-medium">{hostName}</h3>
        <p className="text-xs text-[var(--muted)]">이 화면은 선택한 데몬의 상태야. 플러그인 스튜디오의 소스와 편집은 이 PC에만 적용돼.</p>
      </div>
      <button type="button" className={button} disabled={busy} onClick={() => void refresh()}>서버 정보 새로고침</button>
    </div>
    {(note || progress || !reply) && <p role="status" className="text-xs text-[var(--muted)]">
      {progress === 'write' ? '서버 플러그인 상태 확인 중…' : progress === 'read' ? '서버 상태 읽는 중…' : note || '서버 관리 정보 읽는 중…'}</p>}
    {reply?.supported === false && <p>이 데몬 버전은 서버 상태 및 자산 관리를 지원하지 않습니다.</p>}
    {status && <>
      <dl className="grid grid-cols-[auto,1fr] gap-x-4 gap-y-1 rounded-md border border-[var(--border)] p-3">
        <dt>실행 버전</dt><dd>{status.version} · {status.platform}/{status.arch}</dd>
        <dt>실행 모드</dt><dd>{status.mode === 'serv' ? '서버 데몬' : 'UI 자식 데몬'} · 가동 {status.uptimeSeconds.toLocaleString()}초</dd>
        <dt>업데이트</dt><dd>{updates[status.update]} · 원격 요청으로 설치하거나 재시작하지 않음</dd>
        <dt>지원 기능</dt><dd>{[
          status.capabilities.runtimeInventory && '하네스 플러그인 조회',
          status.capabilities.installedAgyPluginControl && '설치된 Antigravity 전역 플러그인 전환',
        ].filter(Boolean).join(' · ') || '별도 관리 기능 없음'}</dd>
      </dl>
      <div className="space-y-2">
        {status.inventory.map((adapter) => <details key={adapter.id} className="rounded-md border border-[var(--border)] p-3">
          <summary className="cursor-pointer font-medium">{adapter.name}{'error' in adapter ? ' · 조회 실패' : ` · 자산 ${adapter.total}개`}</summary>
          {'error' in adapter ? <p className="mt-2">서버에서 이 하네스의 자산을 읽지 못했습니다.</p> : <>
            <p className="mt-2 text-xs text-[var(--muted)]">서버 전역·기본 자산. 검색 시각 {new Date(adapter.scannedAt).toLocaleString()}.</p>
            {adapter.total > adapter.assets.length && <p className="text-xs text-[var(--muted)]">상위 {adapter.assets.length}개만 표시해.</p>}
            {adapter.assets.length === 0 ? <p className="mt-2">조회된 자산 없음.</p> : <ul className="mt-1 max-h-80 divide-y divide-[var(--border)] overflow-auto">
              {adapter.assets.map((asset, index) => <li key={asset.controlId ?? index} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0"><p className="break-all">{asset.name}</p>
                  <p className="text-xs text-[var(--muted)]">{kinds[asset.kind]} · {scopes[asset.scope]} · {asset.enabled ? '활성' : '비활성'}</p>
                </div>
                {asset.controlId && <button type="button" className={button + ' shrink-0'} disabled={busy}
                  onClick={() => void toggle(asset.controlId!, asset.name, !asset.enabled)}>
                  {asset.enabled ? '서버에서 끄기' : '서버에서 켜기'}</button>}
              </li>)}
            </ul>}
          </>}
        </details>)}
      </div>
    </>}
  </section>;
}
