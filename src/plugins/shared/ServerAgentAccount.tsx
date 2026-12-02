import { useEffect, useState } from 'react';
import type { DeskClientContext } from '../../kernel/shared/types';

interface AccountInfo {
  profiles: Array<{ id: string; label: string; active: boolean }>;
  supported: boolean;
  email: string | null;
  planTier: string | null;
  installed: boolean | null;
}

export function ServerAgentAccount({ ctx }: { ctx: Pick<DeskClientContext, 'pluginId' | 'rpc' | 'bus'> }) {
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true, sequence = 0;
    const refresh = async () => {
      const generation = ++sequence;
      try {
        const value = await ctx.rpc.invoke<AccountInfo>('daemon:agent-accounts', { pluginId: ctx.pluginId });
        if (active && generation === sequence) { setAccount(value); setError(''); }
      } catch {
        if (active && generation === sequence) { setAccount(null); setError('서버 하네스 상태를 확인하지 못했습니다.'); }
      }
    };
    void refresh();
    const state = ctx.bus.subscribe('agent:state.changed', () => void refresh());
    const gap = ctx.bus.subscribe('daemon:replay-gap', () => void refresh());
    const quota = ctx.bus.subscribe(ctx.pluginId + ':quota.updated', () => void refresh());
    return () => { active = false; state(); gap(); quota(); };
  }, [ctx]);

  return <section className="space-y-2 rounded-xl border p-3 text-[12px]" style={{ borderColor: 'var(--border)' }}>
    <div className="font-semibold">서버 하네스 · 계정</div>
    <div role="status">{error || (account
      ? (account.installed === null ? '설치 확인 안 됨' : account.installed ? '설치됨' : '미설치') +
        (account.email ? ' · ' + account.email : '') + (account.planTier ? ' · ' + account.planTier : '')
      : '확인 중…')}</div>
    {account?.supported && account.profiles.length > 0 &&
      <label className="flex items-center justify-between gap-3">
        계정 프로필
        <select aria-label="서버 계정 프로필" disabled={busy || account.profiles.length < 2}
          value={account.profiles.find((item) => item.active)?.id || ''}
          className="rounded-md border bg-[var(--surface)] px-2 py-1"
          onChange={async ({ currentTarget }) => {
            const profileId = currentTarget.value;
            setBusy(true);
            try {
              await ctx.rpc.invoke('daemon:agent-accounts.select', { pluginId: ctx.pluginId, profileId });
            } catch {
              setError('서버 계정 프로필을 바꾸지 못했습니다.');
            } finally { setBusy(false); }
          }}>
          {account.profiles.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
        </select>
      </label>}
    <div style={{ color: 'var(--muted)' }}>
      {account?.supported ? '서버에 등록된 프로필만 고를 수 있습니다.' : '이 하네스는 원격 계정 전환을 지원하지 않습니다.'}
      {' '}로그인과 인증정보 관리는 서버에서만 해.
    </div>
  </section>;
}
