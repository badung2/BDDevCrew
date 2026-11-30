import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AccountQuotaSnapshot, QuotaBucket } from '../../../src/shared/types';
import { readClaudeUserSettings } from './env';

const DASHBOARD = 'https://ms.badung.net';
export type ClaudeQuotaSource = 'anthropic' | '9Router' | 'third-party';

export function claudeQuotaSource(configDir?: string): ClaudeQuotaSource {
  const settingsUrl = readClaudeUserSettings(configDir).env?.ANTHROPIC_BASE_URL;
  const base = process.env.ANTHROPIC_BASE_URL || (typeof settingsUrl === 'string' ? settingsUrl : '');
  if (!base.trim()) return 'anthropic';
  try {
    const url = new URL(base);
    if (url.origin === 'https://api.anthropic.com') return 'anthropic';
    const declaredOrigin = (process.env.BDDEVCREW_9ROUTER_ORIGIN || '').trim();
    if ([declaredOrigin, 'http://100.99.99.2:20128', 'http://100.99.99.2:20129'].includes(url.origin)) return '9Router';
  } catch { /* invalid or unsupported origin */ }
  return 'third-party';
}

interface RouterSnapshot {
  source?: string;
  status?: string;
  capturedAt?: string;
  accounts?: Array<{
    id: string;
    provider: string;
    name: string;
    windows?: Array<{ label: string; remainingPercent?: number; resetAt?: string; unlimited?: boolean }>;
  }>;
}

export function mapRouterQuota(raw: RouterSnapshot | undefined, now = Date.now()): AccountQuotaSnapshot {
  const capturedAt = raw?.capturedAt || '';
  const ts = Date.parse(capturedAt);
  if (raw?.source !== '9Router' || !['ok', 'empty'].includes(raw.status || '') || !Number.isFinite(ts) || ts > now + 60_000) {
    throw new Error('9Router 대시보드에 유효한 쿼터가 없어.');
  }
  if (now - ts > 15 * 60_000) throw new Error('9Router 대시보드 쿼터가 15분 이상 갱신되지 않았어.');
  const buckets: QuotaBucket[] = [];
  for (const a of raw.accounts || []) {
    for (const w of a.windows || []) {
      if (w.unlimited || typeof w.remainingPercent !== 'number' || !Number.isFinite(w.remainingPercent) ||
          w.remainingPercent < 0 || w.remainingPercent > 100) continue;
      const reset = Date.parse(w.resetAt || '');
      const label = w.label || '';
      const window = /^(session|5h|five.hour)$/i.test(label) ? '5h'
        : /^(weekly|seven.day)$/i.test(label) ? 'weekly' : /^monthly$/i.test(label) ? 'monthly' : undefined;
      buckets.push({
        id: 'router-' + a.id + '-' + label,
        group: 'claude',
        groupName: a.provider + ' · ' + (a.name || a.id),
        label: window === '5h' ? '5시간' : window === 'weekly' ? '주간' : window === 'monthly' ? '월간' : label,
        window,
        remainingFraction: w.remainingPercent / 100,
        resetInSeconds: Number.isFinite(reset) ? Math.max(0, Math.round((reset - now) / 1000)) : null,
        resetTime: Number.isFinite(reset) ? w.resetAt! : null,
      });
    }
  }
  return {
    adapterId: 'agent-claude', sourceLabel: '9Router · 대시보드', buckets, updatedAt: capturedAt,
    ...(buckets.length ? {} : { error: '9Router에 표시할 계정 쿼터가 없어.' }),
  };
}

export async function fetchRouterQuota(): Promise<AccountQuotaSnapshot> {
  const { session } = await import('electron').catch(() => ({ session: undefined }));
  if (!session) return fetchServerRouterQuota();
  const browser = session.fromPartition('persist:agy-desk-browser');
  const opts = { credentials: 'include', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000) } as const;
  const page = await browser.fetch(DASHBOARD + '/index.asp', opts);
  const csrf = page.ok ? (await page.text()).match(/window\.MagiSecurity\s*=\s*\{csrf:"([a-f0-9]{64})"/i)?.[1] : null;
  if (!csrf) throw new Error('BDDevCrew 웹 탭에서 ms.badung.net에 로그인한 뒤 다시 조회해 줘.');
  const result = await browser.fetch(DASHBOARD + '/api_daemon.asp', {
    ...opts,
    method: 'POST',
    headers: { 'X-Magi-CSRF': csrf, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'type=quota_snapshot',
  });
  if (result.status === 401 || result.status === 403) {
    throw new Error('BDDevCrew 웹 탭에서 ms.badung.net에 다시 로그인해 줘.');
  }
  if (!result.ok) throw new Error('9Router 대시보드 쿼터 조회 실패 (HTTP ' + result.status + ').');
  const data = await result.json() as { ok?: boolean; result?: RouterSnapshot };
  return mapRouterQuota(data.ok ? data.result : undefined);
}

// Read the dashboard's normalized snapshot without browser cookies, provider tokens,
// or interactive login. Use Windows integrated auth unless the host operator has
// explicitly selected an existing local Dashboard connection file. Read only the
// normalized row; connection values never return to JS or a remote caller.
const dashboardSnapshotQuery = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$b = [System.Data.SqlClient.SqlConnectionStringBuilder]::new()
$configured = $env:BDDEVCREW_9ROUTER_DASHBOARD_CONFIG
if ($configured) {
  if (-not [IO.Path]::IsPathRooted($configured) -or (Get-Item -LiteralPath $configured).Length -gt 32768) {
    throw 'Invalid dashboard connection configuration'
  }
  $rawConfig = [IO.File]::ReadAllText($configured)
  $values = @{}
  foreach ($setting in [regex]::Matches($rawConfig,'(?im)^\s*Const\s+(DB_SERVER|DB_DATABASE|DB_USER|DB_PASSWORD)\s*=\s*"((?:""|[^"\r\n])*)"\s*$')) {
    $values.Add($setting.Groups[1].Value, $setting.Groups[2].Value.Replace('""','"'))
  }
  if ($values.Count -ne 4) { throw 'Missing dashboard connection configuration' }
  $b.Add('Data Source', $values.DB_SERVER)
  $b.Add('Initial Catalog', $values.DB_DATABASE)
  $b.Add('User ID', $values.DB_USER)
  $b.Add('Password', $values.DB_PASSWORD)
} else {
  $server = $env:BDDEVCREW_QUOTA_SQLSERVER
  if (-not $server) { $server = '.' }
  $b.Add('Data Source', $server)
  $b.Add('Initial Catalog', 'BD_UNIVERSE')
  $b.Add('Integrated Security', $true)
}
$b.Add('Connect Timeout', 4)
$c = [System.Data.SqlClient.SqlConnection]::new($b.ConnectionString)
try {
  $c.Open()
  $q = $c.CreateCommand()
  $q.CommandTimeout = 4
  $q.CommandText = 'SELECT snapshot_json FROM dbo.ai_quota_latest WHERE snapshot_id = 1'
  $snapshot = $q.ExecuteScalar()
  if ($null -ne $snapshot) { [Console]::Write($snapshot) }
} finally { $c.Dispose() }
`;

export async function fetchServerRouterQuota(): Promise<AccountQuotaSnapshot> {
  let raw: string;
  try {
    const snapshotFile = process.env.BDDEVCREW_9ROUTER_QUOTA_SNAPSHOT;
    if (snapshotFile) {
      if (!path.isAbsolute(snapshotFile) || (await fs.stat(snapshotFile)).size > 512 * 1024) throw new Error('Invalid snapshot');
      raw = await fs.readFile(snapshotFile, 'utf8');
    } else {
      if (process.platform !== 'win32') throw new Error('Windows MSSQL is unavailable');
      const out = await promisify(execFile)('powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
          Buffer.from(dashboardSnapshotQuery, 'utf16le').toString('base64')],
        { timeout: 9_000, maxBuffer: 512 * 1024, windowsHide: true, encoding: 'utf8' });
      raw = out.stdout;
    }
    raw = raw.replace(/^\uFEFF/, '');
  } catch {
    throw new Error('서버에서 9Router 쿼터를 읽지 못했어. 대시보드 DB 읽기 권한 또는 서버 스냅숏 설정을 확인해 줘.');
  }
  let snapshot: RouterSnapshot;
  try { snapshot = JSON.parse(raw); }
  catch { throw new Error('서버의 9Router 쿼터 스냅숏이 비어 있거나 형식이 올바르지 않아.'); }
  return mapRouterQuota(snapshot);
}
