import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { crewProfile } from './profile';
import type { Handler } from './runtime';
import type { WorkflowAgent } from '../src/shared/workflowProtocol';
import {
  CREW_PLUGIN_RPC,
  type CrewConnectorConfig,
  type CrewMcpConfig,
  type CrewPluginStateSnapshot,
  type CrewSkillConfig,
} from '../src/shared/crewPluginProtocol';

const DEFAULT_DB = path.join(crewProfile, 'crew-plugins.sqlite');
const CONNECTORS: CrewConnectorConfig[] = [
  { id: 'git-github', name: 'Git & GitHub', icon: 'git-branch' },
  { id: 'memory', name: '메모리', icon: 'brain' },
  { id: 'browser-use', name: '브라우저 유즈', icon: 'globe' },
  { id: 'computer-use', name: '컴퓨터 유즈', icon: 'monitor' },
  { id: 'office', name: 'Office', icon: 'files' },
  { id: 'media-generation', name: '미디어 생성', icon: 'image' },
  { id: 'code-cleanup', name: '코드 정리', icon: 'code' },
  { id: 'local-provider', name: '로컬 프로바이더', icon: 'server' },
  { id: 'auto-reasoning', name: '자동 추론 조절', icon: 'sliders' },
].map((item) => ({ ...item, status: 'not_installed', enabled: false }));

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

export function createCrewPluginStore(dbPath = DEFAULT_DB) {
  let db: DatabaseSync | undefined;
  function open(): DatabaseSync {
    if (db) return db;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const next = new DatabaseSync(dbPath);
    try {
      next.exec(`
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS crew_plugins (
          kind TEXT NOT NULL, id TEXT NOT NULL, config_json TEXT NOT NULL, PRIMARY KEY (kind, id)
        );
      `);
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
    open().prepare(`INSERT INTO crew_plugins(kind, id, config_json) VALUES (?, ?, ?)
      ON CONFLICT(kind, id) DO UPDATE SET config_json = excluded.config_json`).run(kind, config.id, JSON.stringify(config));
    return config;
  }
  function getStateSnapshot(): CrewPluginStateSnapshot {
    const mcps: CrewMcpConfig[] = [];
    const skills: CrewSkillConfig[] = [];
    const connectors = new Map(CONNECTORS.map((item) => [item.id, { ...item }]));
    for (const row of open().prepare('SELECT kind, config_json FROM crew_plugins ORDER BY id').all()) {
      const config = JSON.parse(String(row.config_json));
      if (row.kind === 'mcp') mcps.push(config);
      else if (row.kind === 'skill') skills.push(config);
      else if (row.kind === 'connector') connectors.set(config.id, config);
    }
    return { mcps, skills, connectors: [...connectors.values()] };
  }

  function save(kind: 'mcp' | 'skill', input: unknown) {
    const req = record(input);
    const id = req.id === undefined ? randomUUID() : required(req.id, 'id');
    const current = get(kind, id);
    const base = {
      id, name: required(req.name, 'name'),
      description: typeof req.description === 'string' ? req.description.trim() : undefined,
      enabled: req.enabled === undefined ? current?.enabled ?? true : flag(req.enabled),
      updatedAt: Date.now(),
    };
    if (kind === 'skill') return put(kind, { ...base, path: required(req.path, 'path') });
    if (isReservedMcpName(base.name)) throw new Error('Reserved crew MCP name: crew_orchestrator');
    const transport = req.transport;
    if (transport === 'stdio') {
      const args = req.args;
      if (args !== undefined && (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string'))) {
        throw new Error('Invalid crew MCP arguments');
      }
      return put(kind, { ...base, transport, command: required(req.command, 'command'), args, env: stringMap(req.env) });
    }
    if (transport !== 'http' && transport !== 'sse') throw new Error('Invalid crew MCP transport');
    const url = required(req.url, 'url');
    if (!['http:', 'https:'].includes(new URL(url).protocol)) throw new Error('Invalid crew MCP URL protocol');
    const headers = req.headers === undefined && current && 'transport' in current && current.transport === transport
      ? current.headers : stringMap(req.headers);
    return put(kind, { ...base, transport, url, env: stringMap(req.env), headers });
  }

  function toggle(kind: Kind, input: unknown) {
    const req = record(input);
    const id = required(req.id, 'id');
    const enabled = flag(req.enabled);
    const current = get(kind, id) ?? (kind === 'connector' ? CONNECTORS.find((item) => item.id === id) : undefined);
    if (!current) throw new Error('Unknown crew plugin');
    return put(kind, { ...current, enabled, ...('updatedAt' in current ? { updatedAt: Date.now() } : {}) });
  }

  function remove(kind: 'mcp' | 'skill', input: unknown) {
    const id = required(record(input).id, 'id');
    return Number(open().prepare('DELETE FROM crew_plugins WHERE kind = ? AND id = ?').run(kind, id).changes) > 0;
  }

  return { getStateSnapshot, save, toggle, remove, close: () => { db?.close(); db = undefined; } };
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
  register(CREW_PLUGIN_RPC.MCP_SAVE, (p) => store.save('mcp', p));
  register(CREW_PLUGIN_RPC.MCP_DELETE, (p) => store.remove('mcp', p));
  register(CREW_PLUGIN_RPC.MCP_TOGGLE, (p) => store.toggle('mcp', p));
  register(CREW_PLUGIN_RPC.SKILL_SAVE, (p) => store.save('skill', p));
  register(CREW_PLUGIN_RPC.SKILL_DELETE, (p) => store.remove('skill', p));
  register(CREW_PLUGIN_RPC.SKILL_TOGGLE, (p) => store.toggle('skill', p));
  register(CREW_PLUGIN_RPC.CONNECTOR_TOGGLE, (p) => store.toggle('connector', p));
}
