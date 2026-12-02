import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronsUpDown, Network, Search, Server } from 'lucide-react';
import type { BuiltinPluginPackage, ClientPluginModule } from '../../kernel/shared/types';
import { daemonConnectionManifest } from './manifest';
import { ServerManagement } from './ServerManagement';
import { confirmDiscardExplorerChanges } from '../pane-project-files/drafts';

type Server = { id: string; name: string; url: string };
type Connection = { activeId: string; shared: boolean; servers: Server[]; error: string | null };
type Rpc = <T>(method: string, payload?: unknown) => Promise<T>;
const field = 'w-full rounded-md border border-[var(--border)] bg-[var(--bg)] px-3 py-2 outline-none focus:border-[var(--accent)]';
const button = 'rounded-md border border-[var(--border)] px-3 py-1.5 hover:bg-[var(--surface-active)] disabled:opacity-40';
const localLabel = '로컬 Windows';
const changed = 'crew:connection-changed';

function useConnection(invoke: Rpc) {
  const [status, setStatus] = useState<Connection>();
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  useEffect(() => {
    let mounted = true;
    const refresh = () => void invoke<Connection>('daemon-connection:get').then((value) => {
      if (mounted) setStatus(value);
    }).catch(() => { if (mounted) setNote('연결 설정을 읽지 못했습니다.'); });
    refresh();
    window.addEventListener(changed, refresh);
    return () => { mounted = false; window.removeEventListener(changed, refresh); };
  }, [invoke]);
  const apply = async (input: Record<string, unknown>) => {
    if (busy) return false;
    setBusy(true);
    setNote('');
    try {
      if (input.action === 'select' && !(await confirmDiscardExplorerChanges((message) => window.confirm(message)))) return false;
      const next = await invoke<Connection>('daemon-connection:set', input);
      setStatus(next);
      window.dispatchEvent(new Event(changed));
      return true;
    } catch (error) {
      setNote((error as Error).message);
      return false;
    } finally { setBusy(false); }
  };
  return { status, busy, note, apply };
}

export function DaemonHostPicker({ invoke }: { invoke: Rpc }) {
  const { status, busy, note, apply } = useConnection(invoke);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const hosts = [{ id: 'local', name: localLabel, url: '' }, ...status?.servers ?? []];
  const selected = hosts.find((server) => server.id === status?.activeId)?.name ?? '원격 데몬';
  const filtered = hosts.filter((host) => (host.name + ' ' + host.url).toLowerCase().includes(query.trim().toLowerCase()));
  if (!status) return null;
  return (
    <div ref={ref} className="relative" onKeyDown={(event) => {
      if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false); }
    }}>
      <button type="button" aria-label="작업 데몬 선택" aria-expanded={open} className="flex max-w-56 items-center gap-2 rounded-md bg-[var(--surface-active)] px-2 py-1 text-xs font-medium"
        onClick={() => { setQuery(''); setOpen(!open); }}>
        <span className="truncate">{selected}</span><ChevronsUpDown size={13} />
      </button>
      {open && <div className="absolute right-0 top-full z-20 mt-1 w-64 rounded-lg border border-[var(--border)] bg-[var(--card)] p-1 shadow-xl">
        <label className="flex items-center gap-2 px-2 py-1">
          <Search size={14} /><input autoFocus aria-label="호스트 검색" placeholder="호스트 검색…" className="w-full bg-transparent text-sm outline-none" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <div className="mt-1 max-h-56 overflow-auto border-t border-[var(--border)] pt-1">
          {filtered.map((host) => <button type="button" key={host.id} aria-pressed={host.id === status.activeId}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-[var(--surface-active)] disabled:opacity-40"
            disabled={busy} onClick={async () => {
              if (host.id === status.activeId || await apply({ action: 'select', id: host.id })) setOpen(false);
            }}><span className="w-4">{host.id === status.activeId && <Check size={14} />}</span><span className="truncate">{host.name}</span></button>)}
          {filtered.length === 0 && <p className="px-2 py-1 text-xs text-[var(--muted)]">일치하는 호스트가 없습니다.</p>}
        </div>
        {(busy || note) && <p role="status" className="px-2 py-1 text-xs text-[var(--muted)]">{busy ? '연결 확인 중…' : note}</p>}
      </div>}
    </div>
  );
}

const plugin: ClientPluginModule = {
  activate(ctx) {
    const Settings = () => {
      const { status, busy, note, apply } = useConnection(ctx.rpc.invoke);
      const [name, setName] = useState('');
      const [url, setUrl] = useState('');
      const [code, setCode] = useState('');
      const [savedNote, setSavedNote] = useState('');
      const hosts = [{ id: 'local', name: localLabel, url: '' }, ...status?.servers ?? []];
      return (
        <section aria-label="로컬 · 원격 연결" className="space-y-3 text-sm">
          <div aria-label="등록된 데몬" className="divide-y divide-[var(--border)] rounded-md border border-[var(--border)]">
            {hosts.map((host) => <div key={host.id} className="flex items-center justify-between gap-3 p-3">
              <div className="min-w-0"><p className="truncate font-medium">{host.name}</p>
                <p className="truncate text-xs text-[var(--muted)]">{host.url || '이 컴퓨터의 크루 데몬'}</p></div>
              <div className="flex shrink-0 gap-2">
                <button type="button" className={button} disabled={!status || busy || (host.id === 'local' && status.activeId === 'local')}
                  onClick={() => void apply({ action: 'select', id: host.id })}>
                  {status?.activeId === host.id ? (host.id === 'local' ? '사용 중' : '사용 중 · 다시 연결') : '연결'}
                </button>
                {host.id !== 'local' && <button type="button" className={button} disabled={busy} onClick={() => {
                  setName(host.name); setUrl(host.url); setCode(''); setSavedNote('');
                }}>편집</button>}
                {host.id !== 'local' && <button type="button" className={button} disabled={busy || status?.activeId === host.id}
                  onClick={() => { if (window.confirm('이 서버의 등록을 해제할까? 서버에서 실행 중인 작업은 그대로야.')) void apply({ action: 'remove', id: host.id }); }}>등록 해제</button>}
              </div>
            </div>)}
          </div>
          <form className="space-y-3 rounded-md border border-[var(--border)] p-3" onSubmit={async (event) => {
            event.preventDefault();
            setSavedNote('');
            if (await apply({ action: 'save', name, url, pairingCode: code })) {
              setName(''); setUrl(''); setCode(''); setSavedNote('인증 확인 후 서버를 저장했어.');
            }
          }}>
            <label className="block space-y-1">서버 이름<input className={field} value={name} onChange={(e) => setName(e.target.value)} placeholder="예: Magi-System" maxLength={80} /></label>
            <label className="block space-y-1">서버 주소<input className={field} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="wss://bddc.badung.net/bddevcrew" autoComplete="off" spellCheck={false} required /></label>
            <label className="block space-y-1">페어링 코드<input className={field} value={code} onChange={(e) => setCode(e.target.value)} placeholder="빈칸이면 이 주소에 저장된 코드 유지" type="password" autoComplete="off" spellCheck={false} /></label>
            <div className="flex justify-end"><button type="submit" className={button} disabled={busy || !url.trim()}>{busy ? '연결 확인 중…' : '연결 확인 및 저장'}</button></div>
          </form>
          {(busy || note || savedNote || status?.error) && <p role="status" className="text-xs text-[var(--muted)]">{busy ? '서버 응답과 인증 확인 중…' : note || savedNote || `원격 연결 실패 · 로컬로 열었어. ${status?.error}`}</p>}
        </section>
      );
    };
    const Management = () => {
      const { status, note } = useConnection(ctx.rpc.invoke);
      if (!status) return <p role="status">{note || '현재 데몬 확인 중…'}</p>;
      const host = status.servers.find(({ id }) => id === status.activeId);
      const name = status.activeId === 'local' ? localLabel : host?.name ?? '원격 데몬';
      return <ServerManagement key={status.activeId} invoke={ctx.rpc.invoke} hostId={status.activeId} hostName={name} />;
    };
    ctx.slots.register('settings.section', {
      id: 'daemon-management', group: '연결', title: '데몬 상태 · 서버 자산',
      description: '선택한 데몬의 버전, 업데이트 결과와 설치 자산', icon: Server, order: 13, Component: Management,
    });
    ctx.slots.register('settings.section', {
      id: 'daemon-connection', group: '연결', title: '로컬 · 원격 연결',
      description: '로컬 및 원격 크루 데몬 등록과 선택', icon: Network, order: 12, Component: Settings,
    });
  },
};
export const daemonConnectionClient: BuiltinPluginPackage = { manifest: daemonConnectionManifest, client: plugin };
