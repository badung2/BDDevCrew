import React, { useCallback, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Eye, EyeOff, Lock, RefreshCw } from 'lucide-react';
import './app.css';
import { ALL_MOBILE_PLUGINS, MobileShell } from './MobileShell';
import { createWebDeskKernelBridge, type MobileBridgeHandle } from './webDeskKernel';

type AuthPhase =
  | { kind: 'checking' }
  | { kind: 'unpaired'; error?: string }
  | { kind: 'connecting'; serverVersion?: string; updateStatus?: string; wsPath: string }
  | { kind: 'ready'; handle: MobileBridgeHandle }
  | { kind: 'error'; message: string };

interface StatusResponse {
  paired?: boolean;
  wsPath?: string;
  version?: string;
  updateStatus?: string;
}

const MobilePairScreen: React.FC<{
  initialError?: string;
  onPaired: (status: StatusResponse) => void;
}> = ({ initialError, onPaired }) => {
  const [code, setCode] = useState('');
  const [showCode, setShowCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError || '');

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = code.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/mobile/api/pair', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ code: trimmed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.paired) {
        setError(data?.error?.message || '페어링 코드가 올바르지 않습니다.');
        return;
      }
      setCode('');
      onPaired(data as StatusResponse);
    } catch {
      setError('서버에 연결하지 못했습니다. 네트워크 상태를 확인해 주세요.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="orca-pair-page">
      <div className="orca-pair-card">
        <div className="flex flex-col items-center text-center mb-6">
          <img
            src="/mobile/icon-192.png"
            alt="BDDevCrew"
            width={56}
            height={56}
            className="rounded-2xl mb-3 shadow-md"
          />
          <h1 className="text-[22px] font-bold tracking-tight">BDDevCrew</h1>
          <p className="text-[13.5px] mt-1.5 leading-relaxed" style={{ color: 'var(--orca-text-secondary)' }}>
            홈서버 크루 데몬과 연결할 페어링 코드를 입력해 주세요.
          </p>
        </div>

        <form onSubmit={(e) => void submit(e)} className="space-y-3.5">
          <div className="relative">
            <input
              type={showCode ? 'text' : 'password'}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              placeholder="페어링 코드 (43자)"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              className="orca-pair-input"
              aria-label="페어링 코드"
            />
            <button
              type="button"
              onClick={() => setShowCode((v) => !v)}
              aria-label={showCode ? '코드 숨기기' : '코드 보기'}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-9 h-9 rounded-xl flex items-center justify-center cursor-pointer"
              style={{ color: 'var(--orca-text-secondary)' }}
            >
              {showCode ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>

          {error && (
            <div
              role="alert"
              className="px-3.5 py-2.5 rounded-xl text-[13px] leading-snug"
              style={{
                background: 'rgba(255, 101, 104, 0.14)',
                color: 'var(--orca-status-red)',
              }}
            >
              {error}
            </div>
          )}

          <button type="submit" disabled={busy || !code.trim()} className="orca-pair-submit">
            {busy ? '연결 확인 중…' : '데몬에 연결'}
          </button>
        </form>

        <div className="mt-5 pt-4 border-t flex items-center justify-center gap-1.5 text-[11.5px]" style={{ borderColor: 'var(--orca-border-subtle)', color: 'var(--orca-text-muted)' }}>
          <Lock size={12} />
          <span>{location.host} · TLS + HttpOnly 세션 보호</span>
        </div>
      </div>
    </div>
  );
};

const MobileRoot: React.FC = () => {
  const [phase, setPhase] = useState<AuthPhase>({ kind: 'checking' });

  const startBridge = useCallback((status: StatusResponse) => {
    const wsPath = status.wsPath || '/mobile/ws';
    setPhase({ kind: 'connecting', serverVersion: status.version, updateStatus: status.updateStatus, wsPath });
    void createWebDeskKernelBridge({
      builtins: ALL_MOBILE_PLUGINS,
      wsPath,
      serverVersion: status.version,
      updateStatus: status.updateStatus,
      onUnauthorized: () => {
        setPhase((prev) => {
          if (prev.kind === 'ready') prev.handle.close();
          return { kind: 'unpaired', error: '세션이 만료되었습니다. 다시 페어링해 주세요.' };
        });
      },
    })
      .then((handle) => {
        (window as unknown as { deskKernel?: unknown }).deskKernel = handle.bridge;
        setPhase({ kind: 'ready', handle });
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : '데몬에 연결하지 못했습니다.';
        setPhase({ kind: 'error', message: msg });
      });
  }, []);

  const checkStatus = useCallback(async () => {
    setPhase({ kind: 'checking' });
    try {
      const res = await fetch('/mobile/api/status', { credentials: 'same-origin', cache: 'no-store' });
      const data = (await res.json().catch(() => ({}))) as StatusResponse;
      if (res.ok && data?.paired) {
        startBridge(data);
      } else {
        setPhase({ kind: 'unpaired' });
      }
    } catch {
      setPhase({ kind: 'error', message: '서버 상태를 확인하지 못했습니다. 네트워크를 확인해 주세요.' });
    }
  }, [startBridge]);

  useEffect(() => {
    document.documentElement.dataset.crewMobile = 'true';
    void checkStatus();
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      void navigator.serviceWorker.register('/mobile/sw.js', { scope: '/mobile/' }).catch(() => {});
    }
  }, [checkStatus]);

  const handleSignOut = useCallback(async () => {
    try {
      await fetch('/mobile/api/logout', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
    } catch {
      // ignore
    }
    setPhase((prev) => {
      if (prev.kind === 'ready') prev.handle.close();
      return { kind: 'unpaired' };
    });
    location.reload();
  }, []);

  if (phase.kind === 'checking' || phase.kind === 'connecting') {
    return (
      <div className="orca-pair-page">
        <div className="flex flex-col items-center gap-3 text-center">
          <img src="/mobile/icon-192.png" alt="" width={48} height={48} className="rounded-2xl" />
          <div className="text-[15px] font-semibold">
            {phase.kind === 'checking' ? '연결 확인 중…' : '크루 데몬에 연결 중…'}
          </div>
          <div className="text-[12.5px]" style={{ color: 'var(--orca-text-muted)' }}>
            {location.host}
          </div>
        </div>
      </div>
    );
  }

  if (phase.kind === 'error') {
    return (
      <div className="orca-pair-page">
        <div className="orca-pair-card text-center space-y-4">
          <img src="/mobile/icon-192.png" alt="" width={44} height={44} className="rounded-xl mx-auto" />
          <div className="text-[16px] font-bold">연결할 수 없어</div>
          <p className="text-[13px] leading-relaxed" style={{ color: 'var(--orca-text-secondary)' }}>
            {phase.message}
          </p>
          <button
            type="button"
            onClick={() => void checkStatus()}
            className="orca-pair-submit inline-flex items-center justify-center gap-2"
          >
            <RefreshCw size={16} />
            <span>다시 시도</span>
          </button>
        </div>
      </div>
    );
  }

  if (phase.kind === 'unpaired') {
    return <MobilePairScreen initialError={phase.error} onPaired={startBridge} />;
  }

  return <MobileShell handle={phase.handle} onSignOut={handleSignOut} />;
};

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(<MobileRoot />);
}
