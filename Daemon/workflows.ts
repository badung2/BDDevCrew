import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crewProfile } from './profile';
import {
  DEFAULT_COMMAND_GUARD_CONFIG,
  normalizeCommandGuardConfig,
  type CommandGuardConfig,
} from '../src/shared/commandGuard';
import {
  WORKFLOW_CHANGED,
  WORKFLOW_RPC,
  DEFAULT_ORCHESTRATION_CONCURRENCY,
  type OrchestrationConcurrencyConfig,
  type OrchestrationMode,
  type ProjectWorkflowPref,
  type SubagentRunRecord,
  type SubagentRunStatus,
  type SubagentSessionReuseMode,
  type WorkflowAgent,
  type WorkflowAgentKind,
  type WorkflowAgentPermission,
  type WorkflowPack,
  type WorkflowStateSnapshot,
} from '../src/shared/workflowProtocol';
import { DEFAULT_AGENTS, DEFAULT_WORKFLOWS } from './workflowSeeds';
import { defaultReuseModeForAgent } from './subagentReusePolicy';
import type { Handler, Publish } from './runtime';

export type StoredSubagentRun = SubagentRunRecord & { worktreeMerged?: boolean };

const DEFAULT_DB_FILE = path.join(crewProfile, 'workflows.sqlite');
const VALID_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const isDelegationLimit = (limit: unknown): limit is number =>
  typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 20;
const VALID_MODES = new Set<OrchestrationMode>(['balanced', 'focused', 'swarm', 'conductor', 'none']);
const VALID_KINDS = new Set<WorkflowAgentKind>(['lead', 'builtin', 'subagent']);
const VALID_PERMS = new Set<WorkflowAgentPermission>(['inherit', 'read', 'read-write']);
const VALID_REUSE_MODES = new Set<SubagentSessionReuseMode>(['auto', 'tag-only', 'fresh']);

function slugifyId(name: string, fallbackPrefix: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9가-힣_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 40);
  if (base && VALID_ID.test(base)) return base;
  return `${fallbackPrefix}-${Date.now().toString(36)}`;
}

function mapPack(row: Record<string, unknown>): WorkflowPack {
  return {
    id: String(row.id),
    name: String(row.name),
    description: String(row.description || ''),
    body: String(row.body || ''),
    isBuiltin: Number(row.is_builtin) === 1,
    isHidden: Number(row.is_hidden) === 1,
    sortOrder: Number(row.sort_order) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function normalizeAllowlist(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean))];
}

function readAllowlist(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    return normalizeAllowlist(JSON.parse(value));
  } catch {
    return [];
  }
}

function mapAgent(row: Record<string, unknown>): WorkflowAgent {
  return {
    id: String(row.id),
    kind: (VALID_KINDS.has(row.kind as WorkflowAgentKind) ? row.kind : 'subagent') as WorkflowAgentKind,
    name: String(row.name),
    description: String(row.description || ''),
    instructions: String(row.instructions || ''),
    permission: (VALID_PERMS.has(row.permission as WorkflowAgentPermission) ? row.permission : 'inherit') as WorkflowAgentPermission,
    sessionReuseMode: (VALID_REUSE_MODES.has(row.session_reuse_mode as SubagentSessionReuseMode) ? row.session_reuse_mode : defaultReuseModeForAgent(String(row.id))) as SubagentSessionReuseMode,
    harnessId: typeof row.harness_id === 'string' && row.harness_id ? row.harness_id : null,
    model: typeof row.model === 'string' && row.model ? row.model : null,
    effort: typeof row.effort === 'string' && row.effort ? row.effort : null,
    allowedMcps: readAllowlist(row.allowed_mcps_json),
    allowedSkills: readAllowlist(row.allowed_skills_json),
    allowedPlugins: readAllowlist(row.allowed_plugins_json),
    allowedCrewMcps: readAllowlist(row.allowed_crew_mcps_json),
    allowedCrewSkills: readAllowlist(row.allowed_crew_skills_json),
    allowedCrewConnectors: readAllowlist(row.allowed_crew_connectors_json),
    enabled: Number(row.enabled) === 1,
    isBuiltin: Number(row.is_builtin) === 1,
    sortOrder: Number(row.sort_order) || 0,
    updatedAt: Number(row.updated_at) || 0,
  };
}

function mapSubagentRun(row: Record<string, unknown>): StoredSubagentRun {
  let todo = null;
  if (typeof row.todo_json === 'string' && row.todo_json) {
    try { todo = JSON.parse(row.todo_json); } catch { todo = null; }
  }
  return {
    id: String(row.id),
    parentSessionId: String(row.parent_session_id),
    parentAdapterId: String(row.parent_adapter_id),
    parentSubagentId: typeof row.parent_subagent_id === 'string' ? row.parent_subagent_id : null,
    projectId: typeof row.project_id === 'string' ? row.project_id : null,
    cwd: String(row.cwd),
    tag: String(row.tag),
    agentId: String(row.agent_id),
    agentName: String(row.agent_name),
    harnessId: String(row.harness_id),
    model: String(row.model),
    effort: typeof row.effort === 'string' ? row.effort : null,
    permissionMode: (typeof row.permission_mode === 'string' ? row.permission_mode : 'accept-edits') as SubagentRunRecord['permissionMode'],
    status: String(row.status) as SubagentRunStatus,
    stage: String(row.stage || 'starting'),
    failureReason: typeof row.failure_reason === 'string' ? row.failure_reason : null,
    externalSessionId: typeof row.external_session_id === 'string' ? row.external_session_id : null,
    transcriptPath: typeof row.transcript_path === 'string' ? row.transcript_path : null,
    briefSummary: String(row.brief_summary || ''),
    resultSummary: typeof row.result_summary === 'string' ? row.result_summary : null,
    todo,
    tokenTotal: Number(row.token_total) || 0,
    lastContextUsed: Number(row.last_context_used) || 0,
    contextWindow: Number(row.context_window) || 0,
    lastUsedPct: Number(row.last_used_pct) || 0,
    lastCacheRead: Number(row.last_cache_read) || 0,
    lastCacheWrite: Number(row.last_cache_write) || 0,
    lastCacheHitPct: Number(row.last_cache_hit_pct) || 0,
    lastCallAt: typeof row.last_call_at === 'number' ? row.last_call_at : null,
    reuseCount: Number(row.reuse_count) || 0,
    turnCount: Number(row.turn_count) || 0,
    worktreePath: typeof row.worktree_path === 'string' ? row.worktree_path : null,
    worktreeBranch: typeof row.worktree_branch === 'string' ? row.worktree_branch : null,
    worktreeMerged: Number(row.worktree_merged) === 1,
    startedAt: Number(row.started_at) || 0,
    turnStartedAt: typeof row.turn_started_at === 'number' ? row.turn_started_at : null,
    endedAt: typeof row.ended_at === 'number' ? row.ended_at : null,
    updatedAt: Number(row.updated_at) || 0,
  };
}

export function createWorkflowStore(dbPath = DEFAULT_DB_FILE) {
  let db: DatabaseSync | undefined;

  function openDb(): DatabaseSync {
    if (db) return db;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const opened = new DatabaseSync(dbPath);
    opened.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS workflows (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        is_hidden INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS workflow_agents (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        instructions TEXT NOT NULL DEFAULT '',
        permission TEXT NOT NULL DEFAULT 'inherit',
        session_reuse_mode TEXT NOT NULL DEFAULT 'auto',
        harness_id TEXT,
        model TEXT,
        effort TEXT,
        allowed_mcps_json TEXT NOT NULL DEFAULT '[]',
        allowed_skills_json TEXT NOT NULL DEFAULT '[]',
        allowed_plugins_json TEXT NOT NULL DEFAULT '[]',
        allowed_crew_mcps_json TEXT NOT NULL DEFAULT '[]',
        allowed_crew_skills_json TEXT NOT NULL DEFAULT '[]',
        allowed_crew_connectors_json TEXT NOT NULL DEFAULT '[]',
        disallowed_tools_json TEXT NOT NULL DEFAULT '[]',
        enabled INTEGER NOT NULL DEFAULT 0,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS project_workflow_prefs (
        project_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL DEFAULT 'default',
        orchestration_mode TEXT NOT NULL DEFAULT 'balanced',
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS orchestration_settings (id INTEGER PRIMARY KEY, config_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS deleted_builtin_agents (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS command_guard_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lead_prompt_state (
        parent_session_id TEXT PRIMARY KEY,
        hashes_json TEXT NOT NULL,
        turn_count INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS crew_lead_conversations (
        adapter_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        parent_session_id TEXT NOT NULL UNIQUE,
        PRIMARY KEY (adapter_id, conversation_id)
      );
      CREATE TABLE IF NOT EXISTS subagent_runs (
        id TEXT PRIMARY KEY,
        parent_session_id TEXT NOT NULL,
        parent_adapter_id TEXT NOT NULL,
        parent_subagent_id TEXT,
        project_id TEXT,
        cwd TEXT NOT NULL,
        tag TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        agent_name TEXT NOT NULL,
        harness_id TEXT NOT NULL,
        model TEXT NOT NULL,
        effort TEXT,
        permission_mode TEXT NOT NULL,
        status TEXT NOT NULL,
        stage TEXT NOT NULL DEFAULT 'starting',
        failure_reason TEXT,
        external_session_id TEXT,
        transcript_path TEXT,
        brief_summary TEXT NOT NULL DEFAULT '',
        result_summary TEXT,
        todo_json TEXT,
        token_total INTEGER NOT NULL DEFAULT 0,
        last_context_used INTEGER NOT NULL DEFAULT 0,
        context_window INTEGER NOT NULL DEFAULT 0,
        last_used_pct REAL NOT NULL DEFAULT 0,
        last_cache_read INTEGER NOT NULL DEFAULT 0,
        last_cache_write INTEGER NOT NULL DEFAULT 0,
        last_cache_hit_pct REAL NOT NULL DEFAULT 0,
        last_call_at INTEGER,
        reuse_count INTEGER NOT NULL DEFAULT 0,
        turn_count INTEGER NOT NULL DEFAULT 0,
        worktree_path TEXT,
        worktree_branch TEXT,
        worktree_merged INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        turn_started_at INTEGER,
        ended_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent ON subagent_runs(parent_session_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_subagent_runs_external ON subagent_runs(harness_id, external_session_id);
    `);
    const agentColumns = new Set(opened.prepare('PRAGMA table_info(workflow_agents)').all().map((column) => column.name));
    for (const column of ['allowed_mcps_json', 'allowed_skills_json', 'allowed_plugins_json', 'allowed_crew_mcps_json', 'allowed_crew_skills_json', 'allowed_crew_connectors_json', 'disallowed_tools_json']) {
      if (!agentColumns.has(column)) {
        opened.exec(`ALTER TABLE workflow_agents ADD COLUMN ${column} TEXT NOT NULL DEFAULT '[]'`);
      }
    }
    if (!agentColumns.has('session_reuse_mode')) {
      opened.exec('BEGIN IMMEDIATE');
      try {
        opened.exec("ALTER TABLE workflow_agents ADD COLUMN session_reuse_mode TEXT NOT NULL DEFAULT 'auto'");
        opened.exec("UPDATE workflow_agents SET session_reuse_mode = 'fresh' WHERE id IN ('reviewer', 'advisor', 'security')");
        opened.exec('COMMIT');
      } catch (err) {
        opened.exec('ROLLBACK');
        throw err;
      }
    }
    const runColumns = new Set(opened.prepare('PRAGMA table_info(subagent_runs)').all().map((column) => column.name));
    for (const [column, ddl] of [
      ['last_context_used', 'INTEGER NOT NULL DEFAULT 0'],
      ['context_window', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_used_pct', 'REAL NOT NULL DEFAULT 0'],
      ['last_cache_read', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_cache_write', 'INTEGER NOT NULL DEFAULT 0'],
      ['last_cache_hit_pct', 'REAL NOT NULL DEFAULT 0'],
      ['last_call_at', 'INTEGER'],
      ['reuse_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['turn_count', 'INTEGER NOT NULL DEFAULT 0'],
      ['worktree_merged', 'INTEGER NOT NULL DEFAULT 0'],
    ] as const) {
      if (!runColumns.has(column)) {
        opened.exec(`ALTER TABLE subagent_runs ADD COLUMN ${column} ${ddl}`);
      }
    }
    const now = Date.now();
    const insertWf = opened.prepare(
      'INSERT OR IGNORE INTO workflows(id, name, description, body, is_builtin, is_hidden, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    for (const wf of DEFAULT_WORKFLOWS) {
      insertWf.run(wf.id, wf.name, wf.description, wf.body, wf.isBuiltin ? 1 : 0, wf.isHidden ? 1 : 0, wf.sortOrder, now);
    }
    const insertAg = opened.prepare(
      'INSERT OR IGNORE INTO workflow_agents(id, kind, name, description, instructions, permission, session_reuse_mode, harness_id, model, effort, allowed_mcps_json, allowed_crew_mcps_json, enabled, is_builtin, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    // Seed only missing rows: an empty MCP allowlist on an existing agent may be intentional.
    const reviewerRow = opened.prepare("SELECT * FROM workflow_agents WHERE id = 'reviewer'").get() as Record<string, unknown> | undefined;
    const reviewer = reviewerRow ? mapAgent(reviewerRow) : null;
    const deleted = opened.prepare('SELECT 1 FROM deleted_builtin_agents WHERE id = ?');
    for (const ag of DEFAULT_AGENTS) {
      if (deleted.get(ag.id)) continue;
      const source = ag.id === 'integrator' ? reviewer : null;
      const route = source?.harnessId && source.model ? source : ag;
      insertAg.run(ag.id, ag.kind, ag.name, ag.description, ag.instructions, ag.permission, ag.sessionReuseMode || defaultReuseModeForAgent(ag.id), route.harnessId, route.model, route.effort, JSON.stringify(source?.allowedMcps ?? []), JSON.stringify(source?.allowedCrewMcps ?? []), route.enabled ? 1 : 0, ag.isBuiltin ? 1 : 0, ag.sortOrder, now);
    }
    db = opened;
    return opened;
  }

  function listWorkflows(includeHidden = false): WorkflowPack[] {
    const sql = openDb();
    const rows = (includeHidden
      ? sql.prepare('SELECT * FROM workflows ORDER BY sort_order ASC, name ASC').all()
      : sql.prepare('SELECT * FROM workflows WHERE is_hidden = 0 ORDER BY sort_order ASC, name ASC').all()) as Record<string, unknown>[];
    return rows.map(mapPack);
  }

  function getWorkflow(id: string): WorkflowPack | null {
    const row = openDb().prepare('SELECT * FROM workflows WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapPack(row) : null;
  }

  function saveWorkflow(input: { id?: string; name: string; description?: string; body: string }): WorkflowPack {
    const sql = openDb();
    const name = String(input.name || '').trim().slice(0, 80);
    const body = String(input.body || '').trim();
    if (!name) throw new Error('작업 규칙 이름을 입력해 주세요.');
    if (!body) throw new Error('작업 규칙 본문은 비워둘 수 없습니다.');
    const description = String(input.description || '').trim().slice(0, 240);
    const now = Date.now();
    const existing = input.id ? getWorkflow(input.id) : null;
    if (existing) {
      sql.prepare('UPDATE workflows SET name = ?, description = ?, body = ?, updated_at = ? WHERE id = ?').run(name, description, body, now, existing.id);
      return getWorkflow(existing.id)!;
    }
    let id = input.id && VALID_ID.test(input.id) ? input.id : slugifyId(name, 'wf');
    while (getWorkflow(id)) id = `${id.slice(0, 54)}-${Math.random().toString(36).slice(2, 6)}`;
    const maxOrder = (sql.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM workflows WHERE is_hidden = 0').get() as { m?: number })?.m ?? 0;
    sql.prepare('INSERT INTO workflows(id, name, description, body, is_builtin, is_hidden, sort_order, updated_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?)').run(id, name, description, body, maxOrder + 1, now);
    return getWorkflow(id)!;
  }

  function deleteWorkflow(id: string): { deleted: boolean } {
    const existing = getWorkflow(id);
    if (!existing) return { deleted: false };
    if (existing.isBuiltin) throw new Error('기본 제공 작업 규칙은 삭제할 수 없습니다. 초기화를 사용해 주세요.');
    const sql = openDb();
    sql.prepare('DELETE FROM workflows WHERE id = ?').run(id);
    sql.prepare("UPDATE project_workflow_prefs SET workflow_id = 'default', updated_at = ? WHERE workflow_id = ?").run(Date.now(), id);
    return { deleted: true };
  }

  function resetWorkflow(id: string): WorkflowPack {
    const seed = DEFAULT_WORKFLOWS.find((w) => w.id === id);
    if (!seed) throw new Error('초기화할 기본 작업 규칙을 찾지 못했습니다.');
    const now = Date.now();
    openDb().prepare('UPDATE workflows SET name = ?, description = ?, body = ?, updated_at = ? WHERE id = ?').run(seed.name, seed.description, seed.body, now, id);
    return getWorkflow(id)!;
  }

  function reorderWorkflows(ids: readonly string[]): WorkflowPack[] {
    const sql = openDb();
    const stmt = sql.prepare('UPDATE workflows SET sort_order = ? WHERE id = ?');
    ids.forEach((id, idx) => stmt.run(idx, id));
    return listWorkflows();
  }

  function listAgents(): WorkflowAgent[] {
    const rows = openDb().prepare('SELECT * FROM workflow_agents ORDER BY sort_order ASC, name ASC').all() as Record<string, unknown>[];
    return rows.map(mapAgent);
  }

  function getAgent(id: string): WorkflowAgent | null {
    const row = openDb().prepare('SELECT * FROM workflow_agents WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapAgent(row) : null;
  }

  function saveAgent(input: {
    sessionReuseMode?: SubagentSessionReuseMode;
    id?: string;
    name?: string;
    description?: string;
    instructions?: string;
    permission?: WorkflowAgentPermission;
    harnessId?: string | null;
    model?: string | null;
    effort?: string | null;
    allowedMcps?: string[];
    allowedSkills?: string[];
    allowedPlugins?: string[];
    allowedCrewMcps?: string[];
    allowedCrewSkills?: string[];
    allowedCrewConnectors?: string[];
    enabled?: boolean;
  }): WorkflowAgent {
    const sql = openDb();
    const now = Date.now();
    const existing = input.id ? getAgent(input.id) : null;
    const allowedMcps = JSON.stringify(normalizeAllowlist(input.allowedMcps ?? existing?.allowedMcps));
    const allowedSkills = JSON.stringify(normalizeAllowlist(input.allowedSkills ?? existing?.allowedSkills));
    const allowedPlugins = JSON.stringify(normalizeAllowlist(input.allowedPlugins ?? existing?.allowedPlugins));
    const allowedCrewMcps = JSON.stringify(normalizeAllowlist(input.allowedCrewMcps ?? existing?.allowedCrewMcps));
    const allowedCrewSkills = JSON.stringify(normalizeAllowlist(input.allowedCrewSkills ?? existing?.allowedCrewSkills));
    const allowedCrewConnectors = JSON.stringify(normalizeAllowlist(input.allowedCrewConnectors ?? existing?.allowedCrewConnectors));
    const harnessId = typeof input.harnessId === 'string' && input.harnessId.trim() ? input.harnessId.trim() : null;
    const model = typeof input.model === 'string' && input.model.trim() ? input.model.trim() : null;
    const effort = typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim() : null;
    if (existing) {
      const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 80) : existing.name;
      const description = typeof input.description === 'string' ? input.description.trim().slice(0, 400) : existing.description;
      const instructions = typeof input.instructions === 'string' ? input.instructions.trim() : existing.instructions;
      const permission = input.permission && VALID_PERMS.has(input.permission) ? input.permission : existing.permission;
      const sessionReuseMode = input.sessionReuseMode && VALID_REUSE_MODES.has(input.sessionReuseMode) ? input.sessionReuseMode : (existing.sessionReuseMode || defaultReuseModeForAgent(existing.id));
      const nextHarness = input.harnessId !== undefined ? harnessId : existing.harnessId;
      const nextModel = input.model !== undefined ? model : existing.model;
      const nextEffort = input.effort !== undefined ? effort : existing.effort;
      const hasRoute = Boolean(nextHarness && nextModel);
      const enabled = existing.kind === 'lead'
        ? true
        : input.enabled !== undefined
          ? Boolean(input.enabled && hasRoute)
          : (existing.enabled && hasRoute) || (!existing.harnessId && hasRoute);
      sql.prepare(
        'UPDATE workflow_agents SET name = ?, description = ?, instructions = ?, permission = ?, session_reuse_mode = ?, harness_id = ?, model = ?, effort = ?, allowed_mcps_json = ?, allowed_skills_json = ?, allowed_plugins_json = ?, allowed_crew_mcps_json = ?, allowed_crew_skills_json = ?, allowed_crew_connectors_json = ?, enabled = ?, updated_at = ? WHERE id = ?'
      ).run(name, description, instructions, permission, sessionReuseMode, nextHarness, nextModel, nextEffort, allowedMcps, allowedSkills, allowedPlugins, allowedCrewMcps, allowedCrewSkills, allowedCrewConnectors, enabled ? 1 : 0, now, existing.id);
      return getAgent(existing.id)!;
    }
    const name = String(input.name || '').trim().slice(0, 80);
    if (!name) throw new Error('에이전트 이름을 입력해 주세요.');
    let id = input.id && VALID_ID.test(input.id) ? input.id : slugifyId(name, 'agent');
    while (getAgent(id)) id = `${id.slice(0, 54)}-${Math.random().toString(36).slice(2, 6)}`;
    const description = String(input.description || '').trim().slice(0, 400);
    const instructions = String(input.instructions || '').trim();
    const permission: WorkflowAgentPermission = input.permission && VALID_PERMS.has(input.permission) ? input.permission : 'inherit';
    const sessionReuseMode: SubagentSessionReuseMode = input.sessionReuseMode && VALID_REUSE_MODES.has(input.sessionReuseMode) ? input.sessionReuseMode : defaultReuseModeForAgent(id);
    const enabled = Boolean(harnessId && model && input.enabled !== false);
    const maxOrder = (sql.prepare('SELECT COALESCE(MAX(sort_order), 20) AS m FROM workflow_agents').get() as { m?: number })?.m ?? 20;
    sql.prepare(
      "INSERT INTO workflow_agents(id, kind, name, description, instructions, permission, session_reuse_mode, harness_id, model, effort, allowed_mcps_json, allowed_skills_json, allowed_plugins_json, allowed_crew_mcps_json, allowed_crew_skills_json, allowed_crew_connectors_json, disallowed_tools_json, enabled, is_builtin, sort_order, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 0, ?, ?)"
    ).run(id, 'subagent', name, description, instructions, permission, sessionReuseMode, harnessId, model, effort, allowedMcps, allowedSkills, allowedPlugins, allowedCrewMcps, allowedCrewSkills, allowedCrewConnectors, enabled ? 1 : 0, maxOrder + 1, now);
    return getAgent(id)!;
  }

  function toggleAgent(id: string, enabled: boolean): WorkflowAgent {
    const existing = getAgent(id);
    if (!existing) throw new Error('에이전트를 찾지 못했습니다.');
    if (existing.kind === 'lead') return existing;
    if (enabled && (!existing.harnessId || !existing.model)) {
      throw new Error('하네스와 모델을 먼저 지정해야 에이전트를 활성화할 수 있습니다.');
    }
    openDb().prepare('UPDATE workflow_agents SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, Date.now(), id);
    return getAgent(id)!;
  }

  function deleteAgent(id: string): { deleted: boolean } {
    const existing = getAgent(id);
    if (!existing) return { deleted: false };
    if (existing.kind === 'lead') throw new Error('리드 에이전트는 삭제할 수 없습니다.');
    const sql = openDb();
    sql.exec('BEGIN IMMEDIATE');
    try {
      if (existing.isBuiltin) sql.prepare('INSERT OR IGNORE INTO deleted_builtin_agents VALUES (?)').run(id);
      sql.prepare('DELETE FROM workflow_agents WHERE id = ?').run(id);
      sql.exec('COMMIT');
    } catch (error) {
      sql.exec('ROLLBACK');
      throw error;
    }
    return { deleted: true };
  }

  function resetAgent(id: string): WorkflowAgent {
    const seed = DEFAULT_AGENTS.find((a) => a.id === id);
    if (!seed) throw new Error('초기화할 기본 에이전트를 찾지 못했습니다.');
    openDb().prepare(
      "UPDATE workflow_agents SET name = ?, description = ?, instructions = ?, permission = ?, allowed_mcps_json = '[]', allowed_skills_json = '[]', allowed_plugins_json = '[]', allowed_crew_mcps_json = '[]', allowed_crew_skills_json = '[]', allowed_crew_connectors_json = '[]', disallowed_tools_json = '[]', updated_at = ? WHERE id = ?"
    ).run(seed.name, seed.description, seed.instructions, seed.permission, Date.now(), id);
    return getAgent(id)!;
  }

  function reorderAgents(ids: readonly string[]): WorkflowAgent[] {
    const sql = openDb();
    const stmt = sql.prepare('UPDATE workflow_agents SET sort_order = ? WHERE id = ?');
    ids.forEach((id, idx) => stmt.run(idx, id));
    return listAgents();
  }

  function getProjectPref(projectId: string): ProjectWorkflowPref {
    const key = String(projectId || 'default').trim() || 'default';
    const row = openDb().prepare('SELECT * FROM project_workflow_prefs WHERE project_id = ?').get(key) as Record<string, unknown> | undefined;
    if (row) {
      const wfId = String(row.workflow_id || 'default');
      const validWf = getWorkflow(wfId) ? wfId : 'default';
      const mode = VALID_MODES.has(row.orchestration_mode as OrchestrationMode) ? (row.orchestration_mode as OrchestrationMode) : 'balanced';
      return { projectId: key, workflowId: validWf, orchestrationMode: mode, updatedAt: Number(row.updated_at) || 0 };
    }
    return { projectId: key, workflowId: 'default', orchestrationMode: 'balanced', updatedAt: 0 };
  }

  function setProjectPref(input: { projectId: string; workflowId?: string; orchestrationMode?: OrchestrationMode }): ProjectWorkflowPref {
    const key = String(input.projectId || 'default').trim() || 'default';
    const cur = getProjectPref(key);
    const workflowId = input.workflowId && getWorkflow(input.workflowId) ? input.workflowId : cur.workflowId;
    const orchestrationMode = input.orchestrationMode && VALID_MODES.has(input.orchestrationMode) ? input.orchestrationMode : cur.orchestrationMode;
    const now = Date.now();
    openDb().prepare(
      'INSERT INTO project_workflow_prefs(project_id, workflow_id, orchestration_mode, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(project_id) DO UPDATE SET workflow_id = excluded.workflow_id, orchestration_mode = excluded.orchestration_mode, updated_at = excluded.updated_at'
    ).run(key, workflowId, orchestrationMode, now);
    return { projectId: key, workflowId, orchestrationMode, updatedAt: now };
  }

  function getOrchestrationConcurrency(): OrchestrationConcurrencyConfig {
    const row = openDb().prepare('SELECT config_json FROM orchestration_settings WHERE id = 1').get();
    const config = { ...DEFAULT_ORCHESTRATION_CONCURRENCY };
    let stored: unknown;
    try { stored = row ? JSON.parse(String(row.config_json)) : null; } catch { return config; }
    if (stored && typeof stored === 'object') {
      for (const [mode, limit] of Object.entries(stored)) {
        if (mode !== 'none' && VALID_MODES.has(mode as OrchestrationMode) && isDelegationLimit(limit)) {
          config[mode as OrchestrationMode] = limit;
        }
      }
    }
    return config;
  }

  function updateOrchestrationConcurrency(input: unknown): OrchestrationConcurrencyConfig {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('동시 실행 설정이 올바르지 않습니다.');
    const config = getOrchestrationConcurrency();
    for (const [mode, limit] of Object.entries(input)) {
      if (mode === 'hostId' || (mode === 'none' && limit === 0)) continue;
      if (mode === 'none') throw new Error('솔로 모드의 동시 실행 상한은 0으로 고정됩니다.');
      if (!VALID_MODES.has(mode as OrchestrationMode) || !isDelegationLimit(limit)) {
        throw new Error('모드별 동시 실행 상한은 1~20 사이의 정수여야 합니다.');
      }
      config[mode as OrchestrationMode] = limit;
    }
    openDb().prepare('INSERT OR REPLACE INTO orchestration_settings VALUES (1, ?)').run(JSON.stringify(config));
    return config;
  }

  function getCommandGuard(): CommandGuardConfig {
    const row = openDb().prepare('SELECT config_json FROM command_guard_settings WHERE id = 1').get() as { config_json?: unknown } | undefined;
    if (typeof row?.config_json !== 'string') return normalizeCommandGuardConfig(DEFAULT_COMMAND_GUARD_CONFIG);
    try {
      return normalizeCommandGuardConfig(JSON.parse(row.config_json));
    } catch {
      return normalizeCommandGuardConfig(DEFAULT_COMMAND_GUARD_CONFIG);
    }
  }

  function saveCommandGuard(input: Partial<CommandGuardConfig>): CommandGuardConfig {
    const cur = getCommandGuard();
    const next = normalizeCommandGuardConfig({
      read: { ...cur.read, ...(input?.read && typeof input.read === 'object' ? input.read : undefined) },
      readWrite: { ...cur.readWrite, ...(input?.readWrite && typeof input.readWrite === 'object' ? input.readWrite : undefined) },
      denyMessage: input?.denyMessage !== undefined ? input.denyMessage : cur.denyMessage,
    });
    const now = Date.now();
    openDb().prepare(
      'INSERT INTO command_guard_settings(id, config_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at'
    ).run(JSON.stringify(next), now);
    return next;
  }

  function getStateSnapshot(): WorkflowStateSnapshot {
    const prefRows = openDb().prepare('SELECT * FROM project_workflow_prefs').all() as Record<string, unknown>[];
    const prefs: Record<string, ProjectWorkflowPref> = {};
    for (const r of prefRows) {
      const pid = String(r.project_id);
      prefs[pid] = {
        projectId: pid,
        workflowId: String(r.workflow_id || 'default'),
        orchestrationMode: (VALID_MODES.has(r.orchestration_mode as OrchestrationMode) ? r.orchestration_mode : 'balanced') as OrchestrationMode,
        updatedAt: Number(r.updated_at) || 0,
      };
    }
    return { workflows: listWorkflows(false), agents: listAgents(), prefs, commandGuard: getCommandGuard() };
  }

  // --- Subagent Run Persistence ---
  function upsertSubagentRun(run: StoredSubagentRun): void {
    openDb().prepare(`
      INSERT INTO subagent_runs(
        id, parent_session_id, parent_adapter_id, parent_subagent_id, project_id, cwd, tag,
        agent_id, agent_name, harness_id, model, effort, permission_mode, status, stage,
        failure_reason, external_session_id, transcript_path, brief_summary, result_summary,
        todo_json, token_total, last_context_used, context_window, last_used_pct,
        last_cache_read, last_cache_write, last_cache_hit_pct, last_call_at, reuse_count, turn_count,
        worktree_path, worktree_branch, worktree_merged, started_at, turn_started_at, ended_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        tag = excluded.tag,
        status = excluded.status,
        stage = excluded.stage,
        failure_reason = excluded.failure_reason,
        external_session_id = COALESCE(excluded.external_session_id, subagent_runs.external_session_id),
        transcript_path = COALESCE(excluded.transcript_path, subagent_runs.transcript_path),
        brief_summary = excluded.brief_summary,
        result_summary = COALESCE(excluded.result_summary, subagent_runs.result_summary),
        todo_json = COALESCE(excluded.todo_json, subagent_runs.todo_json),
        token_total = excluded.token_total,
        last_context_used = excluded.last_context_used,
        context_window = excluded.context_window,
        last_used_pct = excluded.last_used_pct,
        last_cache_read = excluded.last_cache_read,
        last_cache_write = excluded.last_cache_write,
        last_cache_hit_pct = excluded.last_cache_hit_pct,
        last_call_at = COALESCE(excluded.last_call_at, subagent_runs.last_call_at),
        reuse_count = excluded.reuse_count,
        turn_count = excluded.turn_count,
        worktree_path = excluded.worktree_path,
        worktree_branch = excluded.worktree_branch,
        worktree_merged = excluded.worktree_merged,
        turn_started_at = COALESCE(excluded.turn_started_at, subagent_runs.turn_started_at),
        ended_at = excluded.ended_at,
        updated_at = excluded.updated_at
    `).run(
      run.id, run.parentSessionId, run.parentAdapterId, run.parentSubagentId ?? null, run.projectId ?? null,
      run.cwd ?? '', run.tag ?? run.agentId, run.agentId, run.agentName, run.harnessId, run.model ?? '', run.effort ?? null,
      run.permissionMode ?? 'accept-edits', run.status, run.stage ?? run.status, run.failureReason ?? null, run.externalSessionId ?? null,
      run.transcriptPath ?? null, run.briefSummary || '', run.resultSummary ?? null,
      run.todo ? JSON.stringify(run.todo) : null, run.tokenTotal || 0,
      run.lastContextUsed || 0, run.contextWindow || 0, run.lastUsedPct || 0,
      run.lastCacheRead || 0, run.lastCacheWrite || 0, run.lastCacheHitPct || 0,
      run.lastCallAt ?? null, run.reuseCount || 0, run.turnCount || 0,
      run.worktreePath ?? null, run.worktreeBranch ?? null, run.worktreeMerged ? 1 : 0, run.startedAt ?? Date.now(), run.turnStartedAt ?? null,
      run.endedAt ?? null, run.updatedAt ?? Date.now()
    );
  }

  function getLeadParent(adapterId: string, conversationId: string): string | undefined {
    const row = openDb().prepare('SELECT parent_session_id FROM crew_lead_conversations WHERE adapter_id = ? AND conversation_id = ?')
      .get(adapterId, conversationId) as { parent_session_id: string } | undefined;
    return row?.parent_session_id;
  }

  function isBoundLeadParent(parentSessionId: string): boolean {
    return Boolean(openDb().prepare('SELECT 1 FROM crew_lead_conversations WHERE parent_session_id = ?').get(parentSessionId));
  }

  function bindLeadParent(adapterId: string, conversationId: string, parentSessionId: string): string {
    openDb().prepare('INSERT INTO crew_lead_conversations(adapter_id, conversation_id, parent_session_id) VALUES (?, ?, ?) ON CONFLICT(adapter_id, conversation_id) DO NOTHING')
      .run(adapterId, conversationId, parentSessionId);
    return getLeadParent(adapterId, conversationId)!;
  }

  function moveUnboundLeadRuns(adapterId: string, from: string, to: string): void {
    openDb().prepare('UPDATE subagent_runs SET parent_session_id = ? WHERE parent_session_id = ? AND parent_adapter_id = ?')
      .run(to, from, adapterId);
  }

  function listSubagentRuns(parentSessionId?: string): StoredSubagentRun[] {
    const sql = openDb();
    const rows = (parentSessionId
      ? sql.prepare('SELECT * FROM subagent_runs WHERE parent_session_id = ? ORDER BY started_at ASC').all(parentSessionId)
      : sql.prepare('SELECT * FROM subagent_runs ORDER BY updated_at DESC LIMIT 200').all()) as Record<string, unknown>[];
    return rows.map(mapSubagentRun);
  }

  function getSubagentRun(id: string): StoredSubagentRun | null {
    const row = openDb().prepare('SELECT * FROM subagent_runs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? mapSubagentRun(row) : null;
  }

  function findSubagentByTag(parentSessionId: string, tag: string): StoredSubagentRun | null {
    const row = openDb().prepare('SELECT * FROM subagent_runs WHERE parent_session_id = ? AND tag = ? ORDER BY updated_at DESC LIMIT 1').get(parentSessionId, tag) as Record<string, unknown> | undefined;
    return row ? mapSubagentRun(row) : null;
  }

  function deleteSubagentRunsForParent(parentSessionId: string): number {
    const res = openDb().prepare('DELETE FROM subagent_runs WHERE parent_session_id = ?').run(parentSessionId) as { changes?: number };
    return Number(res?.changes || 0);
  }

  function listSubagentExternalIds(): Set<string> {
    const rows = openDb().prepare('SELECT harness_id, external_session_id FROM subagent_runs WHERE external_session_id IS NOT NULL').all() as Array<{ harness_id: string; external_session_id: string }>;
    const set = new Set<string>();
    for (const r of rows) {
      set.add(`${r.harness_id}:${r.external_session_id}`);
      set.add(r.external_session_id);
    }
    return set;
  }

  function markInterruptedRunsOnBoot(): void {
    const now = Date.now();
    openDb().prepare(
      "UPDATE subagent_runs SET status = 'failed', stage = 'process-restart', failure_reason = 'process-restart', ended_at = ?, updated_at = ? WHERE status IN ('starting', 'running', 'waiting_approval')"
    ).run(now, now);
  }

  function resetLeadPrompt(parent: string): void {
    openDb().prepare('DELETE FROM lead_prompt_state WHERE parent_session_id = ?').run(parent);
  }

  function prepareLeadPrompt(parent: string, prompt: string, sections: Record<'workflowRules' | 'modeRules' | 'botPrompt' | 'projectInstructions', string>, mode: OrchestrationMode, notification: boolean) {
    if (notification) return { prompt, accept: () => {} };
    // Leave slash commands intact for the harness. Reinject on the next accepted turn.
    if (/^\s*\/compact(?:\s|$)/.test(prompt)) return { prompt, accept: () => openDb().prepare("INSERT OR REPLACE INTO lead_prompt_state VALUES (?, '{}', 0)").run(parent) };
    if (prompt.trimStart().startsWith('/')) return { prompt, accept: () => {} };
    const sql = openDb();
    const row = sql.prepare('SELECT hashes_json, turn_count FROM lead_prompt_state WHERE parent_session_id = ?').get(parent) as { hashes_json: string; turn_count: number } | undefined;
    // No row means a fresh baseline; an empty hash map marks an accepted /compact.
    const previous: Record<string, string> | undefined = row && JSON.parse(row.hashes_json);
    const hashes: Record<string, string> = {};
    const changes: string[] = [];
    for (const [key, value] of Object.entries(sections)) {
      const hash = hashes[key] = createHash('sha256').update(value).digest('hex');
      if (previous && hash !== previous[key] && (value || previous[key])) changes.push('[' + key + ' 갱신]\n' + (value || '이전 지침 철회: 이 섹션은 비어 있음.'));
    }
    const turnCount = (row?.turn_count ?? 0) + 1;
    if (turnCount % 4 === 0) {
      changes.push(mode + ': ' + (mode === 'none'
        ? '위임 없이 직접 실행·검수. 내장 서브에이전트 금지. 승인 없는 Git 커밋·푸시 금지.'
        : (mode === 'conductor' ? '모든 실행·독립 검수 위임. 내장 도구·실행 MCP로 직접 탐색·검증 금지.' : '독립 스코프만 위임하고 신규 리뷰어에게 검수 요청. 하네스 내장 서브에이전트 사용 금지.')));
    }
    const prefix = changes.join('\n\n');
    return {
      prompt: prefix ? `[lead-instructions lines=${prefix.split(/\r\n|\r|\n/).length}]\n${prefix}\n\n---\n\n${prompt}` : prompt,
      accept: () => {
        sql.prepare('INSERT OR REPLACE INTO lead_prompt_state VALUES (?, ?, ?)').run(parent, JSON.stringify(hashes), turnCount);
      },
    };
  }

  function close(): void {
    try { db?.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
    try { db?.close(); } catch { /* ignore */ }
    db = undefined;
  }

  return {
    openDb,
    resetLeadPrompt,
    prepareLeadPrompt,
    listWorkflows,
    getWorkflow,
    saveWorkflow,
    deleteWorkflow,
    resetWorkflow,
    reorderWorkflows,
    listAgents,
    getAgent,
    saveAgent,
    toggleAgent,
    deleteAgent,
    getOrchestrationConcurrency,
    updateOrchestrationConcurrency,
    resetAgent,
    reorderAgents,
    getProjectPref,
    setProjectPref,
    getCommandGuard,
    saveCommandGuard,
    getStateSnapshot,
    upsertSubagentRun,
    listSubagentRuns,
    getLeadParent,
    isBoundLeadParent,
    bindLeadParent,
    moveUnboundLeadRuns,
    getSubagentRun,
    findSubagentByTag,
    deleteSubagentRunsForParent,
    listSubagentExternalIds,
    markInterruptedRunsOnBoot,
    close,
  };
}

export type WorkflowStore = ReturnType<typeof createWorkflowStore>;

export function registerWorkflowRpc(
  register: (method: string, handler: Handler) => void,
  publish: Publish,
  store: WorkflowStore
): void {
  const broadcast = () => publish(WORKFLOW_CHANGED, store.getStateSnapshot());
  register(WORKFLOW_RPC.STATE_GET, () => store.getStateSnapshot());
  register(WORKFLOW_RPC.PACK_SAVE, (p: any) => { const res = store.saveWorkflow(p || {}); broadcast(); return res; });
  register(WORKFLOW_RPC.PACK_DELETE, (p: any) => { const res = store.deleteWorkflow(String(p?.id || '')); broadcast(); return res; });
  register(WORKFLOW_RPC.PACK_RESET, (p: any) => { const res = store.resetWorkflow(String(p?.id || '')); broadcast(); return res; });
  register(WORKFLOW_RPC.PACK_REORDER, (p: any) => { const res = store.reorderWorkflows(Array.isArray(p?.ids) ? p.ids : []); broadcast(); return res; });
  register(WORKFLOW_RPC.AGENT_SAVE, (p: any) => { const res = store.saveAgent(p || {}); broadcast(); return res; });
  register(WORKFLOW_RPC.AGENT_DELETE, (p: any) => { const res = store.deleteAgent(String(p?.id || '')); broadcast(); return res; });
  register(WORKFLOW_RPC.AGENT_RESET, (p: any) => { const res = store.resetAgent(String(p?.id || '')); broadcast(); return res; });
  register(WORKFLOW_RPC.AGENT_TOGGLE, (p: any) => { const res = store.toggleAgent(String(p?.id || ''), Boolean(p?.enabled)); broadcast(); return res; });
  register(WORKFLOW_RPC.AGENT_REORDER, (p: any) => { const res = store.reorderAgents(Array.isArray(p?.ids) ? p.ids : []); broadcast(); return res; });
  register(WORKFLOW_RPC.PROJECT_PREF_GET, (p: any) => store.getProjectPref(String(p?.projectId || 'default')));
  register(WORKFLOW_RPC.PROJECT_PREF_SET, (p: any) => { const res = store.setProjectPref(p || {}); broadcast(); return res; });
  register(WORKFLOW_RPC.ORCHESTRATION_SETTINGS_GET, () => store.getOrchestrationConcurrency());
  register(WORKFLOW_RPC.ORCHESTRATION_SETTINGS_UPDATE, (p: unknown) => store.updateOrchestrationConcurrency(p));
  register(WORKFLOW_RPC.COMMAND_GUARD_GET, () => store.getCommandGuard());
  register(WORKFLOW_RPC.COMMAND_GUARD_SAVE, (p: any) => { const res = store.saveCommandGuard(p || {}); broadcast(); return res; });
}
