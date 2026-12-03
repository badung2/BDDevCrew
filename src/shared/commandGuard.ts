export const COMMAND_GUARD_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'Read',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
] as const;

export type CommandGuardTool = (typeof COMMAND_GUARD_TOOLS)[number];
export type CommandGuardPolicyScope = 'read' | 'readWrite';
export type CommandGuardToolAllowMap = Record<CommandGuardTool, boolean>;

export interface CommandGuardConfig {
  read: CommandGuardToolAllowMap;
  readWrite: CommandGuardToolAllowMap;
  denyMessage: string;
}

export interface ActiveCommandGuardPolicy {
  scope: CommandGuardPolicyScope;
  allowedTools: CommandGuardToolAllowMap;
  denyMessage: string;
}

export const DEFAULT_COMMAND_GUARD_CONFIG: CommandGuardConfig = {
  read: {
    Bash: false,
    Edit: false,
    Write: false,
    Read: true,
    Glob: true,
    Grep: true,
    WebFetch: true,
    WebSearch: true,
  },
  readWrite: {
    Bash: true,
    Edit: true,
    Write: true,
    Read: true,
    Glob: true,
    Grep: true,
    WebFetch: true,
    WebSearch: true,
  },
  denyMessage: '',
};

const MAX_DENY_MESSAGE_LENGTH = 1000;

function normalizeAllowMap(raw: unknown, fallback: CommandGuardToolAllowMap): CommandGuardToolAllowMap {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  const out = { ...fallback };
  for (const tool of COMMAND_GUARD_TOOLS) {
    if (rec && typeof rec[tool] === 'boolean') {
      out[tool] = rec[tool] as boolean;
    }
  }
  return out;
}

export function normalizeCommandGuardConfig(raw: unknown): CommandGuardConfig {
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
  const denyMessage =
    typeof rec?.denyMessage === 'string'
      ? rec.denyMessage.slice(0, MAX_DENY_MESSAGE_LENGTH)
      : DEFAULT_COMMAND_GUARD_CONFIG.denyMessage;
  return {
    read: normalizeAllowMap(rec?.read, DEFAULT_COMMAND_GUARD_CONFIG.read),
    readWrite: normalizeAllowMap(rec?.readWrite, DEFAULT_COMMAND_GUARD_CONFIG.readWrite),
    denyMessage,
  };
}

export function resolveActiveCommandGuard(
  config: CommandGuardConfig,
  scope: CommandGuardPolicyScope
): ActiveCommandGuardPolicy {
  const normalized = normalizeCommandGuardConfig(config);
  return {
    scope,
    allowedTools: { ...normalized[scope] },
    denyMessage: normalized.denyMessage,
  };
}

export function getBlockedCommandGuardTools(policy?: ActiveCommandGuardPolicy): CommandGuardTool[] {
  if (!policy) return [];
  return COMMAND_GUARD_TOOLS.filter((tool) => !policy.allowedTools[tool]);
}

export function formatCommandGuardDenyReason(baseReason: string, denyMessage?: string): string {
  const extra = typeof denyMessage === 'string' ? denyMessage.trim() : '';
  return extra ? `${baseReason}\n${extra}` : baseReason;
}

export function isMcpToolName(toolName: string): boolean {
  const t = toolName.trim();
  return /^mcp_/i.test(t) || /^(?:call_mcp_tool|list_resources|read_resource)$/i.test(t);
}

const CLAUDE_BUILTIN_MAP: Record<string, CommandGuardTool> = {
  bash: 'Bash',
  powershell: 'Bash',
  edit: 'Edit',
  multiedit: 'Edit',
  notebookedit: 'Edit',
  write: 'Write',
  read: 'Read',
  ls: 'Read',
  notebookread: 'Read',
  glob: 'Glob',
  grep: 'Grep',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
};

export function classifyClaudeBuiltinCommandGuardTool(toolName: string): CommandGuardTool | null {
  if (isMcpToolName(toolName)) return null;
  const key = toolName.trim().toLowerCase();
  return CLAUDE_BUILTIN_MAP[key] ?? null;
}

const AGY_BUILTIN_MAP: Record<string, CommandGuardTool> = {
  bash: 'Bash',
  powershell: 'Bash',
  run_command: 'Bash',
  terminal: 'Bash',
  execute: 'Bash',
  edit: 'Edit',
  edit_file: 'Edit',
  apply_patch: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  write: 'Write',
  write_file: 'Write',
  create_file: 'Write',
  delete_file: 'Write',
  move_file: 'Write',
  read: 'Read',
  read_file: 'Read',
  view_file: 'Read',
  view_file_outline: 'Read',
  view_code_item: 'Read',
  list_files: 'Read',
  list_dir: 'Read',
  ls: 'Read',
  glob: 'Glob',
  find_by_name: 'Glob',
  grep: 'Grep',
  grep_search: 'Grep',
  webfetch: 'WebFetch',
  web_fetch: 'WebFetch',
  read_url_content: 'WebFetch',
  websearch: 'WebSearch',
  web_search: 'WebSearch',
  search_web: 'WebSearch',
};

export function classifyAgyBuiltinCommandGuardTool(
  toolName: string,
  kind?: string,
  input?: Record<string, unknown>
): CommandGuardTool | null {
  if (isMcpToolName(toolName)) return null;
  const tool = toolName.trim().toLowerCase();
  const matched = AGY_BUILTIN_MAP[tool];
  if (matched) return matched;
  if (tool === '' || tool === 'tool') {
    const normalizedKind = (kind ?? '').trim().toLowerCase();
    if (normalizedKind === 'execute' || input?.command !== undefined || input?.cmd !== undefined) return 'Bash';
    if (normalizedKind === 'edit') return 'Edit';
    if (normalizedKind === 'write' || normalizedKind === 'delete' || normalizedKind === 'move') return 'Write';
    if (normalizedKind === 'read') return 'Read';
    if (normalizedKind === 'search') return 'Grep';
  }
  return null;
}

const AGY_DISABLED_TOOLS_BY_GUARD: Record<CommandGuardTool, readonly string[]> = {
  Bash: ['bash', 'run_command', 'terminal', 'execute'],
  Edit: ['edit', 'edit_file', 'apply_patch', 'replace_file_content', 'multi_replace_file_content'],
  Write: ['write', 'write_file', 'create_file', 'delete_file', 'move_file'],
  Read: ['read', 'read_file', 'view_file', 'list_files', 'list_dir'],
  Glob: ['glob', 'find_by_name'],
  Grep: ['grep', 'grep_search'],
  WebFetch: ['web_fetch', 'webfetch', 'read_url_content'],
  WebSearch: ['search_web', 'web_search', 'websearch'],
};

export function mapCommandGuardBlockedToolsToAgyDisabled(policy?: ActiveCommandGuardPolicy): string[] {
  const blocked = getBlockedCommandGuardTools(policy);
  if (!blocked.length) return [];
  return [...new Set(blocked.flatMap((tool) => AGY_DISABLED_TOOLS_BY_GUARD[tool]))];
}

export function formatCommandGuardPromptNote(policy?: ActiveCommandGuardPolicy): string | undefined {
  const blocked = getBlockedCommandGuardTools(policy);
  if (!blocked.length) return undefined;
  const extra = typeof policy?.denyMessage === 'string' ? policy.denyMessage.trim() : '';
  if (!extra) return undefined;
  return `# 커맨드 가드\n차단된 내장 툴(${blocked.join(', ')}): ${formatCommandGuardDenyReason('BDDevCrew command guard', extra)}`;
}
