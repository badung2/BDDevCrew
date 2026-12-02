import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CONNECTOR_CATALOG } from './connectorCatalog';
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

export function createCrewPluginStore(dbPath = DEFAULT_DB) {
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
    const current = get(kind, id);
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
