import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Host Claude session environment variables stripped so child sessions never attach
 * to an outer Claude Code session (ported from t3code `ClaudeHome.ts` / `ClaudeAdapterV2.ts`).
 */
const STRIPPED_HOST_CLAUDE_ENV = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  // Crucial inside Electron: prevent child Node/Electron processes from misbehaving
  'ELECTRON_RUN_AS_NODE',
] as const;

const STRIPPED_HOST_CLAUDE_ENV_SET = new Set<string>(STRIPPED_HOST_CLAUDE_ENV);

const PROTECTED_SYSTEM_ENV_KEYS = new Set<string>([
  'PATH',
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'CLAUDE_CONFIG_DIR',
]);

const ISOLATED_CLAUDE_SETTINGS_STRIPPED_KEYS = new Set<string>([
  'env',
  'hooks',
  'disableAllHooks',
  'permissions',
  'mcpServers',
  'enableAllProjectMcpServers',
  'enabledMcpjsonServers',
  'disabledMcpjsonServers',
  'managedMcpServers',
  'allowedMcpServers',
  'deniedMcpServers',
  'allowAllClaudeAiMcps',
  'enabledPlugins',
  'prependPlugins',
  'appendPlugins',
  'extraKnownMarketplaces',
  'additionalMarketplaces',
  'syncClaudeAiPlugins',
  'syncClaudeAiSkills',
  'skillOverrides',
  'statusLine',
  'subagentStatusLine',
  'theme',
]);

let warningPatched = false;

/**
 * Suppresses noisy `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning emitted by the SDK
 * whenever `canUseTool` is installed alongside `bypassPermissions` or `allowedTools`.
 */
export function suppressClaudeShadowedWarning(): void {
  if (warningPatched) return;
  warningPatched = true;
  const origEmitWarning = process.emitWarning.bind(process);
  (process as { emitWarning: typeof process.emitWarning }).emitWarning = ((
    warning: string | Error,
    ...rest: unknown[]
  ) => {
    const second = rest[0];
    const code =
      typeof rest[1] === 'string'
        ? rest[1]
        : second && typeof second === 'object' && 'code' in (second as Record<string, unknown>)
          ? String((second as Record<string, unknown>).code)
          : '';
    if (code === 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED') return;
    return (origEmitWarning as (...a: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

export function expandTilde(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Resolves the effective Claude config directory without calling `realpathSync`
 * (macOS Keychain entries are keyed by the literal path).
 */
export function resolveClaudeConfigDir(configured?: string): string {
  const custom = configured ? expandTilde(configured) : '';
  if (custom) return path.resolve(custom);
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  return path.join(os.homedir(), '.claude');
}

export function resolveClaudeBinary(configured?: string): string {
  const custom = configured ? expandTilde(configured) : '';
  if (custom && fs.existsSync(custom)) return custom;

  const home = os.homedir();
  if (process.platform === 'win32') {
    const pathValue = process.env.PATH || '';
    const candidates = [
      path.join(home, '.local', 'bin', 'claude.exe'),
      ...pathValue.split(path.delimiter).filter(Boolean).map((dir) => path.join(dir.replace(/^"|"$/g, ''), 'claude.exe')),
    ];
    const executable = candidates.find((candidate) => fs.existsSync(candidate));
    if (executable) return executable;
  }
  const candidates = [
    path.join(home, '.local', 'bin', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(home, '.npm-global', 'bin', 'claude'),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) return cand;
    } catch {
      // continue
    }
  }
  return 'claude';
}

export function detectClaudeCliVersion(cliPath?: string): string {
  try {
    const out = execFileSync(resolveClaudeBinary(cliPath), ['--version'], {
      encoding: 'utf8',
      timeout: 2500,
      env: buildClaudeSpawnEnv({}),
    }).trim();
    return out || '미설치';
  } catch {
    return '미설치';
  }
}

export function hasManagedMcpJson(): boolean {
  const managedPath =
    process.platform === 'darwin'
      ? '/Library/Application Support/ClaudeCode/managed-mcp.json'
      : process.platform === 'win32'
        ? 'C:\\Program Files\\ClaudeCode\\managed-mcp.json'
        : '/etc/claude-code/managed-mcp.json';
  try {
    return fs.existsSync(managedPath);
  } catch {
    return false;
  }
}

export function readClaudeRawSettings(configDir?: string): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(path.join(resolveClaudeConfigDir(configDir), 'settings.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function readClaudeUserSettings(configDir?: string): {
  model?: unknown;
  effortLevel?: unknown;
  maxEffortLevel?: unknown;
  modelSettings?: Record<string, { effortLevel?: unknown; maxEffortLevel?: unknown }>;
  modelOverrides?: unknown;
  modelPicker?: { replaceBuiltInOptions?: unknown; options?: unknown };
  env?: Record<string, unknown>;
} {
  return readClaudeRawSettings(configDir) as {
    model?: unknown;
    effortLevel?: unknown;
    maxEffortLevel?: unknown;
    modelSettings?: Record<string, { effortLevel?: unknown; maxEffortLevel?: unknown }>;
    modelOverrides?: unknown;
    modelPicker?: { replaceBuiltInOptions?: unknown; options?: unknown };
    env?: Record<string, unknown>;
  };
}

/**
 * Builds child Claude CLI environment by merging global/profile settings.json env
 * while protecting host/OS variables and applying Crew runtime overrides.
 */
export function buildClaudeSpawnEnv(opts: {
  configDir?: string;
  isResume?: boolean;
  isProbe?: boolean;
  model?: string;
  effort?: string;
}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  const userSettings = readClaudeUserSettings(opts.configDir);

  const settingsEnv = userSettings.env;
  if (typeof settingsEnv === 'object' && settingsEnv !== null && !Array.isArray(settingsEnv)) {
    for (const [rawKey, rawVal] of Object.entries(settingsEnv)) {
      const key = rawKey.trim();
      if (!key || typeof rawVal !== 'string') continue;
      if (STRIPPED_HOST_CLAUDE_ENV_SET.has(key) || PROTECTED_SYSTEM_ENV_KEYS.has(key.toUpperCase())) continue;
      env[key] = rawVal;
    }
  }

  for (const key of STRIPPED_HOST_CLAUDE_ENV) {
    delete env[key];
  }

  const home = os.homedir();
  const extraPaths = [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  const existingPath = env.PATH || '';
  if (process.platform !== 'win32') {
    env.PATH = [...extraPaths, ...existingPath.split(path.delimiter).filter(Boolean)]
      .filter((v, i, arr) => arr.indexOf(v) === i)
      .join(path.delimiter);
  }

  // Preserve macOS Keychain visibility by NEVER mutating HOME; only set CLAUDE_CONFIG_DIR when custom.
  const customDir = opts.configDir ? path.resolve(expandTilde(opts.configDir)) : '';
  if (customDir) {
    env.CLAUDE_CONFIG_DIR = customDir;
  }

  const settingsEntrypoint = userSettings.env?.CLAUDE_CODE_ENTRYPOINT;
  if (typeof settingsEntrypoint === 'string' && settingsEntrypoint.trim()) {
    env.CLAUDE_CODE_ENTRYPOINT = settingsEntrypoint.trim();
  } else {
    env.CLAUDE_CODE_ENTRYPOINT = 'BDDevCrew';
  }

  if (opts.model && opts.model !== 'default') {
    delete env.ANTHROPIC_MODEL;
  }
  if (opts.effort && opts.effort !== 'default') {
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
  }

  if (opts.isResume) {
    env.MCP_CONNECTION_NONBLOCKING = '0';
  }

  if (opts.isProbe) {
    env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
    delete env.FORCE_CODE_TERMINAL;
    env.CLAUDE_CODE_AUTO_CONNECT_IDE = '0';
    env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = '1';
  }

  return env;
}

/**
 * Inherits safe non-isolated settings from global/profile settings.json and
 * overlays Crew subagent isolation defaults.
 */
export function buildClaudeSubagentSettings(
  configDir?: string,
  overrides?: { model?: string; effort?: string },
): Record<string, unknown> {
  const raw = readClaudeRawSettings(configDir);
  const merged: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ISOLATED_CLAUDE_SETTINGS_STRIPPED_KEYS.has(key)) {
      merged[key] = value;
    }
  }
  if (overrides?.model && overrides.model !== 'default') {
    delete merged.model;
  }
  if (overrides?.effort && overrides.effort !== 'default') {
    delete merged.effortLevel;
  }
  return {
    ...merged,
    showThinkingSummaries: true,
    disableBundledSkills: true,
    disableClaudeAiConnectors: true,
  };
}

/**
 * Dynamic ESM loader that survives esbuild CJS bundling without turning `import()` into `require()`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cachedSdkPromise: Promise<any> | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadClaudeAgentSdk(): Promise<any> {
  if (!cachedSdkPromise) {
    const dynamicImport = new Function('spec', 'return import(spec)') as (spec: string) => Promise<unknown>;
    let specifier = '@anthropic-ai/claude-agent-sdk';
    try {
      const req = typeof require === 'function' ? require : createRequire(path.join(process.cwd(), 'package.json'));
      const resolved = req.resolve('@anthropic-ai/claude-agent-sdk');
      if (resolved) {
        specifier = pathToFileURL(resolved).href;
      }
    } catch {
      // Fallback to bare ESM specifier
    }
    cachedSdkPromise = dynamicImport(specifier).catch((err) => {
      cachedSdkPromise = null;
      throw err;
    });
  }
  return cachedSdkPromise;
}
