import React, { useEffect, useState } from 'react';
import { Cable, Pencil, Plus, Puzzle, Server, Trash2, X } from 'lucide-react';
import { getDeskKernelBridge } from '../../kernel/client';
import { CREW_PLUGIN_RPC, type CrewMcpConfig, type CrewMcpTestResult, type CrewSkillConfig, type CrewPluginStateSnapshot } from '../../shared/crewPluginProtocol';

export async function crewInvoke<T>(method: string, payload: Record<string, unknown> = {}): Promise<T> {
  const bridge = getDeskKernelBridge();
  if (!bridge) throw new Error('서버 연결이 준비되지 않았습니다.');
  return bridge.rpc.invoke<T>(method, { ...payload, hostId: bridge.env.workspaceHostId || 'local' });
}

export function Switch({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={`${label} 사용`}
      aria-checked={checked}
      disabled={disabled}
      onClick={onChange}
      style={{
        width: 32,
        height: 18,
        borderRadius: 20,
        background: checked ? 'var(--accent)' : 'var(--border)',
        opacity: disabled ? 0.55 : 1,
        position: 'relative',
        flexShrink: 0,
      }}
    >
      <span
        style={{
          position: 'absolute',
          top: 2,
          left: checked ? 16 : 2,
          width: 14,
          height: 14,
          borderRadius: '50%',
          background: 'white',
          transition: 'left .15s',
        }}
      />
    </button>
  );
}

type Tab = 'MCP' | '스킬' | '커넥터';
type AuthMode = 'none' | 'bearer' | 'oauth';
type KvRow = { key: string; value: string };

type Draft = {
  id?: string;
  name: string;
  description: string;
  transport: 'stdio' | 'http' | 'sse';
  command: string;
  argsText: string;
  url: string;
  authMode: AuthMode;
  bearerToken: string;
  oauthClientId: string;
  oauthClientSecret: string;
  headerRows: KvRow[];
  envRows: KvRow[];
  path: string;
  enabled: boolean;
};

const blank = (): Draft => ({
  name: '',
  description: '',
  transport: 'http',
  command: '',
  argsText: '',
  url: '',
  authMode: 'none',
  bearerToken: '',
  oauthClientId: '',
  oauthClientSecret: '',
  headerRows: [],
  envRows: [],
  path: '',
  enabled: true,
});

function parseArgsInput(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) return parsed;
    } catch {
      // fall through to whitespace tokenization
    }
  }
  const tokens: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(trimmed)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function rowsToRecord(rows: KvRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim();
    if (k) out[k] = row.value;
  }
  return out;
}

function recordToRows(rec?: Record<string, string>): KvRow[] {
  if (!rec) return [];
  return Object.entries(rec).map(([key, value]) => ({ key, value }));
}

export const PluginsPane: React.FC<{ active: boolean; mobileOpen?: boolean }> = ({ active, mobileOpen }) => {
  const [tab, setTab] = useState<Tab>('MCP');
  const [state, setState] = useState<CrewPluginStateSnapshot>({ mcps: [], skills: [], connectors: [] });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ fingerprint: string; result: CrewMcpTestResult } | null>(null);
  const [connectorSearch, setConnectorSearch] = useState('');
  const [connectorMode, setConnectorMode] = useState<'all' | 'remote' | 'local'>('all');

  const fingerprint = draft ? JSON.stringify([draft.transport, draft.command, draft.argsText, draft.url, draft.authMode, draft.bearerToken, draft.oauthClientId, draft.oauthClientSecret, draft.headerRows, draft.envRows]) : '';
  useEffect(() => { setTestResult(null); }, [fingerprint]);

  const mcpPayload = (d: Draft): Record<string, unknown> => {
    const env = rowsToRecord(d.envRows);
    const common = { ...(d.id ? { id: d.id } : {}), name: d.name.trim(), description: d.description.trim(), enabled: d.enabled };
    if (d.transport === 'stdio') {
      if (!d.command.trim()) throw new Error('실행 명령을 입력해 주세요.');
      return { ...common, transport: 'stdio', command: d.command.trim(), args: parseArgsInput(d.argsText), env };
    }
    if (!d.url.trim()) throw new Error('서버 URL을 입력해 주세요.');
    const headers = rowsToRecord(d.headerRows);
    if (d.authMode === 'bearer') {
      if (!d.bearerToken.trim()) throw new Error('Bearer 토큰을 입력해 주세요.');
      headers.Authorization = `Bearer ${d.bearerToken.trim()}`;
    } else if (d.authMode === 'oauth') {
      headers['X-Crew-Auth'] = 'oauth';
      if (d.oauthClientId.trim()) env.CREW_OAUTH_CLIENT_ID = d.oauthClientId.trim();
      if (d.oauthClientSecret.trim()) env.CREW_OAUTH_CLIENT_SECRET = d.oauthClientSecret.trim();
    }
    return { ...common, transport: d.transport, url: d.url.trim(), headers, env };
  };

  const testConnection = async (payload: Record<string, unknown>, key: string): Promise<boolean> => {
    setTesting(true);
    setTestResult(null);
    setError('');
    try {
      const result = await crewInvoke<CrewMcpTestResult>(CREW_PLUGIN_RPC.MCP_TEST, payload);
      setTestResult({ fingerprint: key, result });
      return result.ok;
    } catch (err) {
      setTestResult({ fingerprint: key, result: { ok: false, latencyMs: 0, message: err instanceof Error ? err.message : '연결 테스트에 실패했습니다.' } });
      return false;
    } finally {
      setTesting(false);
    }
  };

  const handleTest = async () => {
    if (!draft) return;
    try { await testConnection(mcpPayload(draft), fingerprint); }
    catch (err) { setTestResult({ fingerprint, result: { ok: false, latencyMs: 0, message: err instanceof Error ? err.message : '입력 내용을 확인해 주세요.' } }); }
  };

  const refresh = async () => {
    try {
      setState(await crewInvoke<CrewPluginStateSnapshot>(CREW_PLUGIN_RPC.STATE_GET));
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : '목록을 불러오지 못했습니다.');
    }
  };

  useEffect(() => {
    if (active) void refresh();
  }, [active]);

  const run = async (method: string, payload: Record<string, unknown>) => {
    setBusy(true);
    try {
      await crewInvoke(method, payload);
      await refresh();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : '요청을 처리하지 못했습니다.');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const edit = (item: CrewMcpConfig | CrewSkillConfig) => {
    const m = item as CrewMcpConfig;
    const rawHeaders = { ...(m.headers || {}) };
    let authMode: AuthMode = 'none';
    let bearerToken = '';
    const authHeaderKey = Object.keys(rawHeaders).find((k) => k.toLowerCase() === 'authorization');
    if (authHeaderKey && /^bearer\s+/i.test(rawHeaders[authHeaderKey])) {
      authMode = 'bearer';
      bearerToken = rawHeaders[authHeaderKey].replace(/^bearer\s+/i, '').trim();
      delete rawHeaders[authHeaderKey];
    } else if (rawHeaders['X-Crew-Auth'] === 'oauth') {
      authMode = 'oauth';
      delete rawHeaders['X-Crew-Auth'];
    }
    const rawEnv = { ...(m.env || {}) };
    const oauthClientId = rawEnv.CREW_OAUTH_CLIENT_ID || '';
    const oauthClientSecret = rawEnv.CREW_OAUTH_CLIENT_SECRET || '';
    if (authMode === 'oauth') {
      delete rawEnv.CREW_OAUTH_CLIENT_ID;
      delete rawEnv.CREW_OAUTH_CLIENT_SECRET;
    }

    setDraft({
      ...blank(),
      id: item.id,
      name: item.name,
      description: item.description || '',
      enabled: item.enabled,
      transport: m.transport || 'stdio',
      command: m.command || '',
      argsText: (m.args || []).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '),
      url: m.url || '',
      authMode,
      bearerToken,
      oauthClientId,
      oauthClientSecret,
      headerRows: recordToRows(rawHeaders),
      envRows: recordToRows(rawEnv),
      path: (item as CrewSkillConfig).path || '',
    });
    setError('');
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    try {
      const common = {
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim(),
        description: draft.description.trim(),
        enabled: draft.enabled,
      };
      if (!common.name) throw new Error('이름을 입력해 주세요.');

      let payload: Record<string, unknown>;
      if (tab === 'MCP') {
        payload = mcpPayload(draft);
        if (!(testResult?.fingerprint === fingerprint && testResult.result.ok) && !(await testConnection(payload, fingerprint))) return;
      } else {
        if (!draft.path.trim()) throw new Error('스킬 경로를 입력해 주세요.');
        payload = { ...common, path: draft.path.trim() };
      }

      if (await run(tab === 'MCP' ? CREW_PLUGIN_RPC.MCP_SAVE : CREW_PLUGIN_RPC.SKILL_SAVE, payload)) {
        setDraft(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : '입력 내용을 확인해 주세요.');
    }
  };

  const updateKvRow = (field: 'envRows' | 'headerRows', index: number, part: 'key' | 'value', val: string) => {
    setDraft((d) => {
      if (!d) return d;
      const next = d[field].map((row, i) => (i === index ? { ...row, [part]: val } : row));
      return { ...d, [field]: next };
    });
  };

  const addKvRow = (field: 'envRows' | 'headerRows') => {
    setDraft((d) => (d ? { ...d, [field]: [...d[field], { key: '', value: '' }] } : d));
  };

  const removeKvRow = (field: 'envRows' | 'headerRows', index: number) => {
    setDraft((d) => (d ? { ...d, [field]: d[field].filter((_, i) => i !== index) } : d));
  };

  const renderKvEditor = (field: 'envRows' | 'headerRows', title: string, keyPh: string, valPh: string) => (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium">{title}</span>
        <button
          type="button"
          onClick={() => addKvRow(field)}
          className="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px]"
          style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
        >
          <Plus size={11} /> 추가
        </button>
      </div>
      {draft?.[field].length === 0 ? (
        <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
          설정된 항목이 없습니다.
        </p>
      ) : (
        <div className="space-y-1.5">
          {draft?.[field].map((row, idx) => (
            <div key={idx} className="flex items-center gap-1">
              <input
                value={row.key}
                placeholder={keyPh}
                onChange={(e) => updateKvRow(field, idx, 'key', e.target.value)}
                className="w-[42%] rounded-lg border px-2 py-1 text-[11.5px] bg-transparent"
                style={{ borderColor: 'var(--border)' }}
              />
              <input
                value={row.value}
                placeholder={valPh}
                onChange={(e) => updateKvRow(field, idx, 'value', e.target.value)}
                className="flex-1 min-w-0 rounded-lg border px-2 py-1 text-[11.5px] bg-transparent"
                style={{ borderColor: 'var(--border)' }}
              />
              <button
                type="button"
                aria-label="항목 삭제"
                onClick={() => removeKvRow(field, idx)}
                className="p-1"
                style={{ color: 'var(--muted)' }}
              >
                <X size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const field = (key: keyof Draft, label: string, placeholder?: string, type: 'text' | 'password' = 'text') => (
    <label className="block text-xs space-y-1">
      <span>{label}</span>
      <input
        type={type}
        value={String(draft?.[key] ?? '')}
        placeholder={placeholder}
        onChange={(e) => setDraft((d) => d && { ...d, [key]: e.target.value })}
        className="w-full rounded-lg border px-2 py-1.5 bg-transparent"
        style={{ borderColor: 'var(--border)' }}
      />
    </label>
  );

  if (!active) return null;
  const items = tab === 'MCP' ? state.mcps : state.skills;
  const query = connectorSearch.trim().toLocaleLowerCase();
  const matchingConnectors = state.connectors.filter((c) => [c.name, c.description, c.category].some((v) => v?.toLocaleLowerCase().includes(query)));
  const connectorGroups = new Map<string, typeof state.connectors>();
  for (const connector of matchingConnectors.filter((c) => connectorMode === 'all' || (c.mode || 'local') === connectorMode)) {
    const category = connector.category || '기타';
    connectorGroups.set(category, [...(connectorGroups.get(category) || []), connector]);
  }
  const pill = 'inline-block rounded-full px-2 py-0.5 text-[10px]';

  return (
    <aside className="mixdog-session-panel mixdog-static-panel flex flex-col select-none min-h-0" data-active="true" data-open={mobileOpen} aria-label="플러그인">
      <header className="session-panel-header">
        <span className="session-panel-title">플러그인</span>
        {tab !== '커넥터' && (
          <button
            type="button"
            aria-label="추가"
            disabled={busy || testing}
            onClick={() => {
              setTestResult(null);
              setDraft(blank());
              setError('');
            }}
          >
            <Plus size={16} />
          </button>
        )}
      </header>
      <nav className="flex px-3 border-b" style={{ borderColor: 'var(--border)' }}>
        {(['MCP', '스킬', '커넥터'] as Tab[]).map((t) => (
          <button
            key={t}
            type="button"
            aria-pressed={t === tab}
            disabled={busy || testing}
            onClick={() => {
              setTab(t);
              setDraft(null);
              setError('');
            }}
            className="px-3 py-3 text-xs"
            style={{
              borderBottom: t === tab ? '2px solid var(--accent)' : '2px solid transparent',
              color: t === tab ? 'var(--fg)' : 'var(--muted)',
            }}
          >
            {t}
          </button>
        ))}
      </nav>
      <div className="overflow-y-auto flex-1 p-3 space-y-2">
        {error && (
          <p role="alert" className="text-xs" style={{ color: 'var(--danger)' }}>
            {error}
          </p>
        )}
        {draft ? (
          <form className="space-y-3" onSubmit={(e) => void save(e)}>
            <fieldset disabled={busy || testing} className="space-y-3 min-w-0">
            {field('name', '이름', tab === 'MCP' ? '예: homeserver' : '예: code-review')}
            {field('description', '설명 (선택)', '간단한 용도를 입력해 주세요.')}
            {tab === 'MCP' ? (
              <>
                <label className="block text-xs space-y-1">
                  <span>연결 방식</span>
                  <select
                    value={draft.transport}
                    onChange={(e) => setDraft({ ...draft, transport: e.target.value as Draft['transport'] })}
                    className="w-full rounded-lg border px-2 py-1.5"
                    style={{ borderColor: 'var(--border)', background: 'var(--card)' }}
                  >
                    <option value="http">원격 서버 (HTTP)</option>
                    <option value="sse">원격 서버 (SSE)</option>
                    <option value="stdio">로컬 명령 (stdio)</option>
                  </select>
                </label>
                {draft.transport === 'stdio' ? (
                  <>
                    {field('command', '실행 명령', '예: npx 또는 C:\path\server.exe')}
                    {field('argsText', '실행 인자 (공백 구분)', '예: -y @modelcontextprotocol/server-github')}
                    {renderKvEditor('envRows', '환경 변수', 'KEY', '값')}
                  </>
                ) : (
                  <>
                    {field('url', '서버 URL', 'https://example.com/mcp')}
                    <label className="block text-xs space-y-1">
                      <span>인증 방식</span>
                      <select
                        value={draft.authMode}
                        onChange={(e) => setDraft({ ...draft, authMode: e.target.value as AuthMode })}
                        className="w-full rounded-lg border px-2 py-1.5"
                        style={{ borderColor: 'var(--border)', background: 'var(--card)' }}
                      >
                        <option value="none">인증 없음</option>
                        <option value="bearer">Bearer 토큰 / API 키</option>
                        <option value="oauth">OAuth</option>
                      </select>
                    </label>
                    {draft.authMode === 'bearer' && field('bearerToken', 'Bearer 토큰', '토큰 값을 입력해 주세요.', 'password')}
                    {draft.authMode === 'oauth' && (
                      <div className="space-y-2 rounded-lg border p-2.5" style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}>
                        <p className="text-[11px]" style={{ color: 'var(--muted)' }}>
                          OAuth를 지원하는 원격 MCP 서버는 클라이언트 정보 없이 자동 탐색하거나, 필요 시 아래 정보를 입력해 연결합니다.
                        </p>
                        {field('oauthClientId', 'OAuth Client ID (선택)', '비워두면 동적 등록 시도')}
                        {field('oauthClientSecret', 'OAuth Client Secret (선택)', '필요한 서버만 입력', 'password')}
                      </div>
                    )}
                    {renderKvEditor('headerRows', '추가 HTTP 헤더 (선택)', 'Header-Name', '값')}
                  </>
                )}
              </>
            ) : (
              field('path', 'SKILL.md 또는 폴더 경로', 'C:\path\to\skill')
            )}
            {tab === 'MCP' && (
              <>
                <button type="button" onClick={() => void handleTest()} className="w-full text-xs px-3 py-1.5 rounded-lg border" style={{ borderColor: 'var(--border)' }}>연결 테스트</button>
                {testResult?.fingerprint === fingerprint && (
                  <div role={testResult.result.ok ? 'status' : 'alert'} className="rounded-lg border px-3 py-2 text-xs break-words" style={{ borderColor: testResult.result.ok ? '#22a06b' : 'var(--danger)', color: testResult.result.ok ? '#168052' : 'var(--danger)', background: testResult.result.ok ? 'rgba(34, 160, 107, 0.1)' : 'rgba(220, 38, 38, 0.08)' }}>
                    {testResult.result.ok ? `연결 확인됨${testResult.result.serverName ? ` · ${testResult.result.serverName}` : ''} · 도구 ${testResult.result.toolCount ?? 0}개 · ${testResult.result.latencyMs}ms` : testResult.result.message}
                  </div>
                )}
              </>
            )}
            </fieldset>
            {testing && <p role="status" className="text-xs" style={{ color: 'var(--muted)' }}>연결 확인 중...</p>}
            <div className="flex justify-end gap-2 pt-1">
              <button disabled={busy || testing} type="button" onClick={() => { setDraft(null); setTestResult(null); }} className="text-xs px-3 py-1.5 rounded-lg border" style={{ borderColor: 'var(--border)' }}>
                취소
              </button>
              <button disabled={busy || testing} type="submit" className="text-xs px-3 py-1.5 rounded-lg" style={{ background: 'var(--accent)', color: 'white' }}>
                저장
              </button>
            </div>
          </form>
        ) : tab === '커넥터' ? (
          <div className="space-y-4">
            <input aria-label="커넥터 검색" value={connectorSearch} onChange={(e) => setConnectorSearch(e.target.value)} placeholder="이름, 설명, 카테고리 검색" className="w-full rounded-lg border px-3 py-2 text-xs bg-transparent" style={{ borderColor: 'var(--border)' }} />
            <div className="flex flex-wrap gap-1.5">
              {([{ mode: 'all', label: '전체', count: matchingConnectors.length }, { mode: 'remote', label: '원격 연결', count: matchingConnectors.filter((c) => c.mode === 'remote').length }, { mode: 'local', label: '크루 내장', count: matchingConnectors.filter((c) => c.mode !== 'remote').length }] as const).map((filter) => <button key={filter.mode} type="button" aria-pressed={connectorMode === filter.mode} onClick={() => setConnectorMode(filter.mode)} className="rounded-full border px-2.5 py-1 text-[11px]" style={{ borderColor: connectorMode === filter.mode ? 'var(--accent)' : 'var(--border)', color: connectorMode === filter.mode ? 'var(--accent)' : 'var(--muted)' }}>{filter.label} ({filter.count})</button>)}
            </div>
            {connectorGroups.size === 0 && <p className="py-4 text-xs" style={{ color: 'var(--muted)' }}>일치하는 커넥터가 없습니다.</p>}
            {Array.from(connectorGroups, ([category, connectors]) => <section key={category}>
              <h3 className="pb-1 text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>{category} <span className="font-normal">{connectors.length}</span></h3>
              {connectors.map((connector) => <div key={connector.id} className="flex items-start gap-2 border-b py-3" style={{ borderColor: 'var(--border)' }}>
                <Cable size={16} className="mt-0.5 shrink-0" style={{ color: 'var(--muted)' }} />
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1"><span className="text-xs font-medium break-words">{connector.name}</span><span className={pill} style={{ background: 'var(--surface)', color: 'var(--muted)' }}>{connector.mode === 'remote' ? '원격' : '내장'}</span><span className={pill} style={{ background: 'var(--surface)', color: 'var(--muted)' }}>{connector.authType === 'oauth' ? 'OAuth' : connector.authType === 'token' ? '토큰' : '인증 없음'}</span></div>
                  {connector.description && <p className="text-[11px] leading-snug break-words" style={{ color: 'var(--muted)' }}>{connector.description}</p>}
                  <div className="flex flex-wrap items-center gap-1.5">{connector.status !== 'connected' && <span className={pill} style={{ background: 'var(--surface)', color: 'var(--muted)' }}>{connector.status === 'not_installed' ? '설치되지 않음' : '사용할 수 없음'}</span>}
                  {connector.mode === 'remote' && connector.endpointUrl && <button type="button" className="rounded-md border px-2 py-0.5 text-[10px]" style={{ borderColor: 'var(--border)', color: 'var(--accent)' }} onClick={() => { const url = connector.endpointUrl!; setTab('MCP'); setDraft({ ...blank(), name: connector.name, description: connector.description || '', transport: /\/sse\/?(?:[?#].*)?$/i.test(url) ? 'sse' : 'http', url, authMode: connector.authType === 'oauth' ? 'oauth' : connector.authType === 'token' ? 'bearer' : 'none' }); setError(''); }}>MCP 추가</button>}</div>
                </div>
                <Switch label={connector.name} checked={connector.enabled} disabled={busy || connector.status !== 'connected'} onChange={() => void run(CREW_PLUGIN_RPC.CONNECTOR_TOGGLE, { id: connector.id, enabled: !connector.enabled })} />
              </div>)}
            </section>)}
          </div>
        ) : (
          <>
            {items.length === 0 && (
              <p className="text-xs py-4" style={{ color: 'var(--muted)' }}>
                등록된 항목이 없습니다.
              </p>
            )}
            {items.map((item) => {
              const connector = 'status' in item ? item : null;
              const Icon = tab === 'MCP' ? Server : tab === '스킬' ? Puzzle : Cable;
              return (
                <div key={item.id} className="flex items-center gap-2 py-3 border-b" style={{ borderColor: 'var(--border)' }}>
                  <Icon size={16} style={{ color: 'var(--muted)', flexShrink: 0 }} />
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-medium truncate">{item.name}</div>
                    {item.description && (
                      <div className="text-[11px] truncate" style={{ color: 'var(--muted)' }}>
                        {item.description}
                      </div>
                    )}
                    {connector && connector.status !== 'connected' && (
                      <span className="inline-block rounded-full px-2 py-0.5 mt-1 text-[10px]" style={{ background: 'var(--surface)', color: 'var(--muted)' }}>
                        {connector.status === 'not_installed' ? '설치되지 않음' : '사용할 수 없음'}
                      </span>
                    )}
                  </div>
                  {!connector && (
                    <>
                      <button type="button" aria-label={`${item.name} 편집`} onClick={() => edit(item as CrewMcpConfig | CrewSkillConfig)}>
                        <Pencil size={13} />
                      </button>
                      <button
                        type="button"
                        aria-label={`${item.name} 삭제`}
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(`${item.name}을(를) 삭제하시겠습니까?`)) {
                            void run(tab === 'MCP' ? CREW_PLUGIN_RPC.MCP_DELETE : CREW_PLUGIN_RPC.SKILL_DELETE, { id: item.id });
                          }
                        }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </>
                  )}
                  <Switch
                    label={item.name}
                    checked={item.enabled}
                    disabled={busy || Boolean(connector && connector.status !== 'connected')}
                    onChange={() =>
                      void run(
                        tab === 'MCP'
                          ? CREW_PLUGIN_RPC.MCP_TOGGLE
                          : tab === '스킬'
                            ? CREW_PLUGIN_RPC.SKILL_TOGGLE
                            : CREW_PLUGIN_RPC.CONNECTOR_TOGGLE,
                        { id: item.id, enabled: !item.enabled }
                      )
                    }
                  />
                </div>
              );
            })}
          </>
        )}
      </div>
    </aside>
  );
};
