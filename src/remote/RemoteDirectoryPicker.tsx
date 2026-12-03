import { ArrowUp, Folder, File, X } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PROJECT_RPC, type BrowseDirectoryResult, type ServerPathKind } from '../shared/projectProtocol';

export interface RemoteDirectoryPickerProps {
  hostId: string;
  invoke: (method: string, payload: unknown) => Promise<unknown>;
  initialPath?: string;
  title?: string;
  kind?: ServerPathKind;
  onChoose: (path: string) => void;
  onCancel: () => void;
}

export function RemoteDirectoryPicker({
  hostId, invoke, initialPath, title, kind = 'directory', onChoose, onCancel,
}: RemoteDirectoryPickerProps) {
  const [folder, setFolder] = useState<BrowseDirectoryResult | null>(null);
  const [input, setInput] = useState(initialPath ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const operation = useRef(0);
  const navigate = async (path?: string) => {
    const id = ++operation.current;
    setBusy(true);
    setError('');
    try {
      const next = await invoke(PROJECT_RPC.browse, { hostId, path, includeFiles: kind === 'file' }) as BrowseDirectoryResult;
      if (id === operation.current) {
        setFolder(next);
        setInput(next.path);
      }
    } catch (err) {
      if (id === operation.current) setError((err as Error).message);
    } finally {
      if (id === operation.current) setBusy(false);
    }
  };
  const select = async (path: string) => {
    const id = ++operation.current;
    setBusy(true);
    setError('');
    try {
      const verified = await invoke(PROJECT_RPC.verify, { hostId, path, kind }) as { path: string };
      if (id === operation.current) onChoose(verified.path);
    } catch (err) {
      if (id === operation.current) setError((err as Error).message);
    } finally {
      if (id === operation.current) setBusy(false);
    }
  };

  useEffect(() => {
    setFolder(null);
    setInput(initialPath ?? '');
    void navigate(initialPath || undefined);
    return () => { operation.current++; };
  }, [hostId, initialPath, kind]);

  return createPortal(
    <div className="fixed inset-0 z-[200] grid place-items-center bg-black/45 p-4"
      onClick={onCancel}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onCancel(); } }}>
      <section role="dialog" aria-modal="true" aria-label={title || '서버 경로 선택'}
        className="flex h-[min(560px,80vh)] w-full max-w-lg flex-col space-y-3 rounded-xl border p-4 shadow-xl"
        style={{ background: 'var(--card)', borderColor: 'var(--border)', color: 'var(--fg)' }}
        onClick={(e) => e.stopPropagation()}>
        <header className="flex shrink-0 items-center justify-between text-sm font-semibold">
          {title || (kind === 'directory' ? '서버 폴더 선택' : '서버 파일 선택')}
          <button type="button" className="cursor-pointer" onClick={onCancel} aria-label="닫기"><X size={16} /></button>
        </header>
        <form className="flex shrink-0 gap-2" onSubmit={(e) => { e.preventDefault(); void navigate(input); }}>
          <input autoFocus aria-label="서버 절대 경로" value={input} onChange={(e) => setInput(e.target.value)}
            className="min-w-0 flex-1 rounded border px-2 py-1.5 text-xs" style={{ borderColor: 'var(--border)' }} />
          <button type="submit" className="cursor-pointer rounded px-2 text-xs hover:bg-[var(--surface-active)]"
            disabled={!input || busy}>열기</button>
        </form>
        {error && <p role="alert" className="shrink-0 text-xs text-red-500">{error}</p>}
        <div className="min-h-0 flex-1 overflow-y-auto rounded border p-1 text-xs"
          style={{ borderColor: 'var(--border)' }} aria-busy={busy}>
          {folder?.parent && (
            <button type="button" className="flex w-full cursor-pointer items-center gap-2 rounded p-1.5 text-left hover:bg-[var(--surface-active)]"
              disabled={busy} onClick={() => void navigate(folder.parent!)}>
              <ArrowUp size={14} /> 상위 폴더
            </button>
          )}
          {folder?.entries.map((row) => (
            <button key={row.path} type="button" title={row.path}
              className="flex w-full cursor-pointer items-center gap-2 rounded p-1.5 text-left hover:bg-[var(--surface-active)]"
              disabled={busy} onClick={() => row.kind === 'directory' ? void navigate(row.path) : void select(row.path)}>
              {row.kind === 'directory' ? <Folder size={14} /> : <File size={14} />}
              <span className="truncate">{row.name}</span>
            </button>
          ))}
          {!folder?.entries.length && <p className="px-2 py-2" style={{ color: 'var(--muted)' }}>
            {busy ? '서버에서 불러오는 중…' : '표시할 항목이 없습니다.'}
          </p>}
          {folder?.truncated && <p className="px-2 py-2" style={{ color: 'var(--muted)' }}>
            일부 항목만 표시했어. 경로를 직접 입력할 수 있습니다.
          </p>}
        </div>
        <footer className="flex shrink-0 justify-end gap-2 text-xs">
          <button type="button" onClick={onCancel} className="cursor-pointer rounded px-3 py-1.5 hover:bg-[var(--surface-active)]">
            취소
          </button>
          <button type="button" disabled={!input || busy} onClick={() => void select(input)}
            className="cursor-pointer rounded px-3 py-1.5 disabled:cursor-not-allowed disabled:opacity-50"
            style={{ background: 'var(--surface-active)' }}>
            {kind === 'directory' ? '이 폴더 선택' : '이 파일 선택'}
          </button>
        </footer>
      </section>
    </div>, document.body,
  );
}
