import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { createMcpOAuthManager, oauthUrl, refreshOAuthToken } from './mcpOAuth';
import { CONNECTOR_CATALOG } from './connectorCatalog';
import { crewProfile } from './profile';
import type { Handler } from './runtime';
import type { WorkflowAgent } from '../src/shared/workflowProtocol';
import {
  CREW_PLUGIN_RPC,
  type CrewConnectorConfig,
  type CrewMcpConfig,
  type CrewMcpOAuth,
  type CrewMcpTestResult,
  type CrewPluginStateSnapshot,
  type CrewSkillConfig,
} from '../src/shared/crewPluginProtocol';

const DEFAULT_DB = path.join(crewProfile, 'crew-plugins.sqlite');
const LEGACY_CONNECTOR_IDS = [
  'git-github', 'memory', 'browser-use', 'computer-use', 'office',
  'media-generation', 'code-cleanup', 'local-provider', 'auto-reasoning',
];
const CATALOG_IDS = new Set(CONNECTOR_CATALOG.map(({ id }) => id));

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid crew plugin configuration');
  return value as Record<string, unknown>;
}

function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Invalid crew plugin ${field}`);
  return value.trim();
}

function isReservedMcpName(name: string): boolean {
  return name.trim().toLowerCase() === 'crew_orchestrator';
}

function flag(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('Invalid crew plugin enabled flag');
  return value;
}

function stringMap(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  const entries = Object.entries(record(value));
  if (entries.some(([, item]) => typeof item !== 'string')) throw new Error('Invalid crew plugin env or headers');
  return Object.fromEntries(entries) as Record<string, string>;
}

type Config = CrewMcpConfig | CrewSkillConfig | CrewConnectorConfig;
type Kind = 'mcp' | 'skill' | 'connector';

function preparePut(db: DatabaseSync) {
  return db.prepare(`INSERT INTO crew_plugins(kind, id, description, config_json) VALUES (?, ?, ?, ?)
    ON CONFLICT(kind, id) DO UPDATE SET description = excluded.description, config_json = excluded.config_json
    WHERE crew_plugins.description <> excluded.description OR crew_plugins.config_json <> excluded.config_json`);
}

function seedConnectors(db: DatabaseSync) {
  const find = db.prepare("SELECT config_json FROM crew_plugins WHERE kind = 'connector' AND id = ?");
  const remove = db.prepare("DELETE FROM crew_plugins WHERE kind = 'connector' AND id = ?");
  const upsert = preparePut(db);
  for (const item of CONNECTOR_CATALOG) {
    const row = find.get(item.id);
    const current: CrewConnectorConfig | undefined = row && JSON.parse(String(row.config_json));
    const config = current ? {
      ...current, ...item, endpointUrl: item.endpointUrl, enabled: current.enabled, status: current.status,
    } : item;
    upsert.run('connector', item.id, item.description ?? '', JSON.stringify(config));
  }
  for (const id of LEGACY_CONNECTOR_IDS) {
    if (CATALOG_IDS.has(id)) continue;
    const row = find.get(id);
    if (!row) continue;
    const parsed = JSON.parse(String(row.config_json));
    if (parsed.status !== 'connected' && !parsed.enabled) remove.run(id);
  }
}

export class McpProbeError extends Error {}
class McpHttpError extends McpProbeError {
  constructor(readonly status: number) {
    super(status === 401 || status === 403 ? '인증이 필요하거나 토큰이 올바르지 않습니다.'
      : status === 404 ? 'MCP 엔드포인트 주소를 찾을 수 없습니다.'
        : `MCP 서버가 HTTP ${status} 오류를 반환했습니다.`);
  }
}

type Probe = (config: CrewMcpConfig) => CrewMcpTestResult | Promise<CrewMcpTestResult>;
type RpcMessage = { jsonrpc: '2.0'; id?: number; method: string; params?: object };
const MCP_VERSION = '2025-03-26';
const MODERN_MCP_VERSION = '2026-07-28';

function invalidResponse() {
  return new McpProbeError('서버에서 유효한 MCP 응답을 받지 못했습니다.');
}

function rpcResult(value: unknown, id: number): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || !('id' in value) || value.id !== id) return;
  if (!('jsonrpc' in value) || value.jsonrpc !== '2.0') throw invalidResponse();
  if ('error' in value) throw new McpProbeError('서버가 MCP 요청을 처리하지 못했습니다.');
  if (!('result' in value)) throw invalidResponse();
  return record(value.result);
}

async function handshake(send: (message: RpcMessage) => Promise<Record<string, unknown> | undefined>,
  onVersion?: (version: string) => void) {
  const info = await send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: MCP_VERSION, capabilities: {}, clientInfo: { name: 'BDDevCrew', version: '1.0.0' },
  } });
  const serverName = (info?.serverInfo as { name?: unknown } | undefined)?.name;
  if (typeof serverName !== 'string' || !serverName || typeof info?.protocolVersion !== 'string'
    || !['2024-11-05', MCP_VERSION, '2025-06-18', '2025-11-25'].includes(info.protocolVersion)
    || !info.capabilities || typeof info.capabilities !== 'object' || Array.isArray(info.capabilities)) throw invalidResponse();
  onVersion?.(info.protocolVersion);
  await send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const list = await send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  if (!Array.isArray(list?.tools) || list.tools.some((tool) => typeof tool?.name !== 'string')) throw invalidResponse();
  return { serverName, toolCount: list.tools.length };
}

async function* sseEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', event = '', data = '';
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      buffer += decoder.decode(next.value, { stream: true });
      if (buffer.length + data.length > 2_000_000) throw invalidResponse();
      let end: number;
      while ((end = buffer.search(/[\r\n]/)) !== -1) {
        if (buffer[end] === '\r' && end === buffer.length - 1) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + (buffer.slice(end, end + 2) === '\r\n' ? 2 : 1));
        if (!line) {
          if (data) yield { event, data: data.slice(0, -1) };
          event = data = '';
        } else if (line.startsWith('data:')) data += line.slice(5).replace(/^ /, '') + '\n';
        else if (line.startsWith('event:')) event = line.slice(6).replace(/^ /, '');
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function probeRemote(config: CrewMcpConfig, signal: AbortSignal) {
  const url = new URL(config.url!);
  const headers = new Headers(config.headers);
  headers.set('accept', 'application/json, text/event-stream');
  headers.set('content-type', 'application/json');
  const request = async (target: URL, message?: RpcMessage) => {
    const response = await fetch(target, {
      method: message ? 'POST' : 'GET', headers, signal, redirect: 'manual',
      body: message ? JSON.stringify(message) : undefined,
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new McpHttpError(response.status);
    }
    return response;
  };
  const readRpc = async (response: Response, id: number) => {
    if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream') && response.body) {
      for await (const frame of sseEvents(response.body)) {
        const result = rpcResult(JSON.parse(frame.data), id);
        if (result) return result;
      }
    } else {
      const result = rpcResult(await response.json(), id);
      if (result) return result;
    }
    throw invalidResponse();
  };

  const streamable = () => handshake(async (message) => {
    const response = await request(url, message);
    const session = response.headers.get('mcp-session-id');
    if (session) headers.set('mcp-session-id', session);
    if (message.id === undefined) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    return readRpc(response, message.id);
  }, (version) => headers.set('mcp-protocol-version', version));

  const stateless = async (version = MODERN_MCP_VERSION, retried = false): Promise<{ serverName: string; toolCount: number }> => {
    const modernHeaders = new Headers(config.headers);
    modernHeaders.set('accept', 'application/json, text/event-stream');
    modernHeaders.set('content-type', 'application/json');
    modernHeaders.set('mcp-protocol-version', version);
    modernHeaders.set('mcp-method', 'tools/list');
    const response = await fetch(url, {
      method: 'POST', headers: modernHeaders, signal, redirect: 'manual',
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': version,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      }),
    });
    if (!response.ok) {
      if (response.status === 400 && !retried) {
        const body = await response.json().catch(() => undefined) as { error?: { code?: unknown; data?: { supported?: unknown } } } | undefined;
        const supported = Array.isArray(body?.error?.data?.supported)
          ? body.error.data.supported.find((v): v is string => typeof v === 'string' && v.length > 0 && v !== version)
          : undefined;
        if (body?.error?.code === -32022 && supported) return stateless(supported, true);
      } else {
        void response.body?.cancel().catch(() => {});
      }
      throw new McpHttpError(response.status);
    }
    const list = await readRpc(response, 1);
    if (!Array.isArray(list?.tools) || list.tools.some((tool) => typeof tool?.name !== 'string')) throw invalidResponse();
    const meta = list._meta && typeof list._meta === 'object' ? list._meta as Record<string, unknown> : undefined;
    const serverInfo = meta?.['io.modelcontextprotocol/serverInfo'] as { name?: unknown } | undefined;
    const serverName = typeof serverInfo?.name === 'string' && serverInfo.name ? serverInfo.name : (config.name || url.hostname);
    return { serverName, toolCount: list.tools.length };
  };

  try {
    return await streamable();
  } catch (error) {
    if (!signal.aborted && error instanceof McpHttpError && error.status === 400) {
      try {
        return await stateless();
      } catch {
        // fall through to SSE fallback or original HTTP 400 error
      }
    }
    if (config.transport !== 'sse' || signal.aborted
      || (error instanceof McpHttpError && ![400, 404, 405, 406, 415, 501].includes(error.status))) throw error;
  }
  headers.delete('mcp-session-id');
  headers.delete('mcp-protocol-version');
  headers.set('accept', 'text/event-stream');
  const response = await request(url);
  if (!response.body || !response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    void response.body?.cancel().catch(() => {});
    throw invalidResponse();
  }
  const events = sseEvents(response.body);
  try {
    for (let next = await events.next(); !next.done; next = await events.next()) {
      if (next.value.event !== 'endpoint') continue;
      const endpoint = new URL(next.value.data.trim(), url);
      if (endpoint.origin !== url.origin || endpoint.username || endpoint.password) {
        throw new McpProbeError('SSE 서버가 다른 출처의 MCP 엔드포인트를 반환했습니다.');
      }
      return await handshake(async (message) => {
        const ack = await request(endpoint, message);
        void ack.body?.cancel().catch(() => {});
        if (message.id === undefined) return;
        for (let frame = await events.next(); !frame.done; frame = await events.next()) {
          if (frame.value.event && frame.value.event !== 'message') continue;
          const result = rpcResult(JSON.parse(frame.value.data), message.id);
          if (result) return result;
        }
        throw invalidResponse();
      });
    }
    throw invalidResponse();
  } finally {
    await events.return(undefined);
  }
}

async function probeStdio(config: CrewMcpConfig, signal: AbortSignal) {
  const child = spawn(config.command!, config.args, {
    env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  child.stderr.resume();
  let fail!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => { fail = reject; });
  const abort = () => fail(new Error('aborted'));
  signal.addEventListener('abort', abort, { once: true });
  child.on('error', () => fail(new McpProbeError('MCP 실행 명령을 시작할 수 없습니다. 명령과 경로를 확인해 주세요.')));
  child.stdin.on('error', () => fail(new McpProbeError('MCP 프로세스에 요청을 보낼 수 없습니다.')));
  try {
    return await Promise.race([stopped, handshake(async (message) => {
      child.stdin.write(JSON.stringify(message) + '\n');
      if (message.id === undefined) return;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
        const result = rpcResult(JSON.parse(next.value), message.id);
        if (result) return result;
      }
      throw new McpProbeError('MCP 프로세스가 응답을 완료하기 전에 종료되었습니다.');
    })]);
  } finally {
    signal.removeEventListener('abort', abort);
    lines.close();
    child.kill('SIGKILL');
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

export async function probeMcp(config: CrewMcpConfig): Promise<CrewMcpTestResult> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const result = await (config.transport === 'stdio'
      ? probeStdio(config, controller.signal) : probeRemote(config, controller.signal));
    return { ok: true, ...result, latencyMs: Date.now() - started, message: 'MCP 서버에 연결했습니다.' };
  } catch (error) {
    const message = controller.signal.aborted ? '연결 시간이 초과되었습니다.'
      : error instanceof McpProbeError ? error.message
        : error instanceof TypeError && config.transport !== 'stdio' ? '네트워크 연결에 실패했습니다. 주소와 네트워크를 확인해 주세요.'
          : invalidResponse().message;
    return { ok: false, latencyMs: Date.now() - started, message };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function createCrewPluginStore(dbPath = DEFAULT_DB, options?: { probeMcp?: Probe }) {
  const probe = options?.probeMcp ?? probeMcp;
  const oauth = createMcpOAuthManager();
  const refreshing = new Map<string, Promise<CrewMcpConfig>>();
  let db: DatabaseSync | undefined;
  function open(): DatabaseSync {
    if (db) return db;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const next = new DatabaseSync(dbPath);
    try {
      next.exec(`
        PRAGMA busy_timeout = 5000;
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS crew_plugins (
          kind TEXT NOT NULL, id TEXT NOT NULL, config_json TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '', PRIMARY KEY (kind, id)
        );
      `);
      if (!next.prepare('PRAGMA table_info(crew_plugins)').all().some(({ name }) => name === 'description')) {
        next.exec("ALTER TABLE crew_plugins ADD COLUMN description TEXT NOT NULL DEFAULT ''");
      }
      seedConnectors(next);
      next.exec('COMMIT');
      return db = next;
    } catch (error) {
      next.close();
      throw error;
    }
  }

  function get<T extends Config>(kind: Kind, id: string): T | undefined {
    const row = open().prepare('SELECT config_json FROM crew_plugins WHERE kind = ? AND id = ?').get(kind, id);
    return row && JSON.parse(String(row.config_json)) as T;
  }
  function put<T extends Config>(kind: Kind, config: T): T {
    preparePut(open()).run(kind, config.id, config.description ?? '', JSON.stringify(config));
    return config;
  }
  function getStateSnapshot(): CrewPluginStateSnapshot {
    const mcps: CrewMcpConfig[] = [];
    const skills: CrewSkillConfig[] = [];
    const storedConnectors = new Map<string, CrewConnectorConfig>();
    for (const row of open().prepare('SELECT kind, config_json FROM crew_plugins ORDER BY id').all()) {
      const config = JSON.parse(String(row.config_json));
      if (row.kind === 'mcp') mcps.push(config);
      else if (row.kind === 'skill') skills.push(config);
      else if (row.kind === 'connector') storedConnectors.set(config.id, config);
    }
    const connectors: CrewConnectorConfig[] = [];
    for (const { id } of CONNECTOR_CATALOG) {
      const config = storedConnectors.get(id);
      if (config) connectors.push(config);
      storedConnectors.delete(id);
    }
    return { mcps, skills, connectors: [...connectors, ...storedConnectors.values()] };
  }

  function parseMcp(input: unknown): CrewMcpConfig {
    const req = record(input);
    const id = req.id === undefined ? randomUUID() : required(req.id, 'id');
    const current = req.id === undefined ? undefined : get<CrewMcpConfig>('mcp', id);
    const base = {
      id, name: required(req.name, 'name'),
      description: typeof req.description === 'string' ? req.description.trim() : undefined,
      enabled: req.enabled === undefined ? current?.enabled ?? true : flag(req.enabled),
      updatedAt: Date.now(),
    };
    if (isReservedMcpName(base.name)) throw new Error('Reserved crew MCP name: crew_orchestrator');
    const transport = req.transport;
    if (transport === 'stdio') {
      const args = req.args;
      if (args !== undefined && (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string'))) {
        throw new Error('Invalid crew MCP arguments');
      }
      return { ...base, transport, command: required(req.command, 'command'), args, env: stringMap(req.env) };
    }
    if (transport !== 'http' && transport !== 'sse') throw new Error('Invalid crew MCP transport');
    const url = required(req.url, 'url');
    if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Invalid crew MCP URL protocol');
    const headers = req.headers === undefined && current && 'transport' in current && current.transport === transport && current.url === url
      ? current.headers : stringMap(req.headers);
    let oauth: CrewMcpOAuth | undefined;
    if (req.oauth === undefined) oauth = current?.url === url ? current.oauth : undefined;
    else if (req.oauth !== null) {
      const raw = record(req.oauth);
      const str = (key: string) => raw[key] === undefined ? undefined : required(raw[key], key);
      const expiresAt = raw.expiresAt;
      if (expiresAt !== undefined && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt < 0)) {
        throw new Error('Invalid OAuth expiry');
      }
      const endpoint = str('tokenEndpoint');
      const connectorId = str('connectorId');
      if (connectorId && !CATALOG_IDS.has(connectorId)) throw new Error('Unknown OAuth connector');
      oauth = { clientId: str('clientId'), clientSecret: str('clientSecret'), refreshToken: str('refreshToken'),
        scope: str('scope'), connectorId, expiresAt, tokenEndpoint: endpoint && oauthUrl(endpoint).href || undefined };
    }
    if (oauth) oauthUrl(url);
    return { ...base, transport, url, env: stringMap(req.env), headers, oauth };
  }

  async function refreshMcp(config: CrewMcpConfig, stored?: CrewMcpConfig): Promise<CrewMcpConfig> {
    const auth = config.oauth;
    if (!auth?.refreshToken || auth.expiresAt === undefined || auth.expiresAt > Date.now() + 60_000) return config;
    const key = JSON.stringify([config.id, config.url, auth]);
    let task = refreshing.get(key);
    if (!task) {
      task = refreshOAuthToken(auth, config.url).then((result) => {
        const headers = new Headers(config.headers);
        headers.set('Authorization', 'Bearer ' + result.accessToken);
        const updated = { ...config, headers: Object.fromEntries(headers.entries()), oauth: { ...auth,
          expiresAt: result.expiresAt, refreshToken: result.refreshToken, scope: result.scope } };
        if (stored && JSON.stringify(get('mcp', stored.id)) === JSON.stringify(stored)) {
          put('mcp', { ...stored, headers: updated.headers, oauth: updated.oauth, updatedAt: Date.now() });
        }
        return updated;
      }).finally(() => refreshing.delete(key));
      refreshing.set(key, task);
    }
    const updated = await task;
    const headers = new Headers(config.headers);
    headers.set('Authorization', updated.headers.authorization);
    return { ...config, oauth: updated.oauth, headers: Object.fromEntries(headers.entries()) };
  }

  function refreshForProbe(config: CrewMcpConfig) {
    const stored = get<CrewMcpConfig>('mcp', config.id);
    const same = stored && stored.url === config.url && JSON.stringify(stored.oauth) === JSON.stringify(config.oauth)
      && JSON.stringify(stored.headers) === JSON.stringify(config.headers);
    return refreshMcp(config, same ? stored : undefined).catch(() => {
      throw new McpProbeError('OAuth 토큰을 갱신하지 못했습니다. 다시 인증해 주세요.');
    });
  }

  function checkMcpCaller(config: CrewMcpConfig, allowStdio: boolean) {
    if (config.transport === 'stdio' && !allowStdio) {
      throw new McpProbeError('로컬 실행형 MCP는 서버에서 직접 테스트하고 등록해 주세요.');
    }
  }
  async function testMcp(input: unknown, allowStdio = true): Promise<CrewMcpTestResult> {
    try {
      const config = parseMcp(input);
      checkMcpCaller(config, allowStdio);
      return await probe(await refreshForProbe(config));
    } catch (error) {
      return { ok: false, latencyMs: 0, message: error instanceof McpProbeError ? error.message
        : 'MCP 설정이 올바르지 않습니다. 이름과 연결 설정을 확인해 주세요.' };
    }
  }
  async function saveMcp(input: unknown, allowStdio: boolean) {
    const config = parseMcp(input);
    checkMcpCaller(config, allowStdio);
    const refreshed = await refreshForProbe(config);
    const result = await probe(refreshed);
    if (!result.ok) throw new McpProbeError(result.message);
    const connectorId = refreshed.oauth?.connectorId;
    const connector = connectorId && get<CrewConnectorConfig>('connector', connectorId);
    const database = open();
    database.exec('BEGIN IMMEDIATE');
    try {
      const saved = put('mcp', { ...refreshed, updatedAt: Date.now() });
      if (connector) put('connector', { ...connector, status: 'connected', enabled: true });
      database.exec('COMMIT');
      return saved;
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  }
  function save(kind: 'mcp', input: unknown, allowStdio?: boolean): Promise<CrewMcpConfig>;
  function save(kind: 'skill', input: unknown): CrewSkillConfig;
  function save(kind: 'mcp' | 'skill', input: unknown, allowStdio = true) {
    if (kind === 'mcp') return saveMcp(input, allowStdio);
    const req = record(input);
    const id = req.id === undefined ? randomUUID() : required(req.id, 'id');
    return put(kind, {
      id, name: required(req.name, 'name'), path: required(req.path, 'path'),
      description: typeof req.description === 'string' ? req.description.trim() : undefined,
      enabled: req.enabled === undefined ? get('skill', id)?.enabled ?? true : flag(req.enabled),
      updatedAt: Date.now(),
    });
  }

  function toggle(kind: Kind, input: unknown) {
    const req = record(input);
    const id = required(req.id, 'id');
    const enabled = flag(req.enabled);
    const current = get(kind, id);
    if (!current) throw new Error('Unknown crew plugin');
    return put(kind, { ...current, enabled, ...('updatedAt' in current ? { updatedAt: Date.now() } : {}) });
  }

  function remove(kind: 'mcp' | 'skill', input: unknown) {
    const id = required(record(input).id, 'id');
    return Number(open().prepare('DELETE FROM crew_plugins WHERE kind = ? AND id = ?').run(kind, id).changes) > 0;
  }

  return { getStateSnapshot, testMcp, save, toggle, remove, oauth, refreshForProbe, close: () => { oauth.close(); db?.close(); db = undefined; } };
}

export type CrewPluginStore = ReturnType<typeof createCrewPluginStore>;
const defaultStore = createCrewPluginStore();

export function resolveCrewPluginsForLead(store = defaultStore) {
  const { mcps, skills } = store.getStateSnapshot();
  return {
    crewMcps: mcps.filter((item) => item.enabled && !isReservedMcpName(item.name)),
    crewSkills: skills.filter((item) => item.enabled),
  };
}

export function resolveCrewPluginsForAgent(agent: Pick<WorkflowAgent, 'allowedCrewMcps' | 'allowedCrewSkills'>, store = defaultStore) {
  const { crewMcps, crewSkills } = resolveCrewPluginsForLead(store);
  return {
    crewMcps: crewMcps.filter(({ id }) => agent.allowedCrewMcps?.includes(id)),
    crewSkills: crewSkills.filter(({ id }) => agent.allowedCrewSkills?.includes(id)),
  };
}

export function registerCrewPluginRpc(register: (method: string, handler: Handler) => void, store: CrewPluginStore) {
  register(CREW_PLUGIN_RPC.STATE_GET, store.getStateSnapshot);
  register(CREW_PLUGIN_RPC.OAUTH_START, (p, caller) => store.oauth.start(p, caller.connectionId));
  register(CREW_PLUGIN_RPC.OAUTH_POLL, (p, caller) => store.oauth.poll(required(record(p).flowId, 'flowId'), caller.connectionId));
  register(CREW_PLUGIN_RPC.OAUTH_CANCEL, (p, caller) => store.oauth.cancel(required(record(p).flowId, 'flowId'), caller.connectionId));
  register(CREW_PLUGIN_RPC.MCP_TEST, (p, caller) => store.testMcp(p, caller.trustedLocal));
  register(CREW_PLUGIN_RPC.MCP_SAVE, (p, caller) => store.save('mcp', p, caller.trustedLocal));
  register(CREW_PLUGIN_RPC.MCP_DELETE, (p) => store.remove('mcp', p));
  register(CREW_PLUGIN_RPC.MCP_TOGGLE, (p) => store.toggle('mcp', p));
  register(CREW_PLUGIN_RPC.SKILL_SAVE, (p) => store.save('skill', p));
  register(CREW_PLUGIN_RPC.SKILL_DELETE, (p) => store.remove('skill', p));
  register(CREW_PLUGIN_RPC.SKILL_TOGGLE, (p) => store.toggle('skill', p));
  register(CREW_PLUGIN_RPC.CONNECTOR_TOGGLE, (p) => store.toggle('connector', p));
}
