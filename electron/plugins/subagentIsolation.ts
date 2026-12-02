import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMandatorySubagentAsset } from '../../src/shared/workflowProtocol';

export const SUBAGENT_INSTRUCTIONS = 'You are a BDDevCrew subagent. Complete the assigned task within its scope and report the result to the lead agent.';

export interface SubagentAssets {
  allowedMcps?: string[];
  allowedSkills?: string[];
  allowedPlugins?: string[];
}

export function allowsSubagentAsset(kind: 'mcp' | 'skill' | 'plugin', name: string, allowed?: string[]): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized !== 'crew_orchestrator' &&
    (isMandatorySubagentAsset(kind, name) || !!allowed?.some((entry) => entry.trim().toLowerCase() === normalized));
}

export function isolationKey(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function readConfig(file: string): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    // Preserve quoted strings when removing JSONC comments and trailing commas.
    const clean = raw.replace(/"(?:\\[\s\S]|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
      (token) => token.startsWith('"') ? token : ' ');
    return asRecord(JSON.parse(clean.replace(/"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g,
      (token) => token === ',' ? '' : token)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new Error(`Unable to read isolation configuration: ${file}`);
  }
}

function entries(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

function filterSubagentAssets(value: unknown, kind: 'mcp' | 'skill' | 'plugin', allowed?: string[]) {
  return Object.fromEntries(Object.entries(asRecord(value))
    .filter(([name]) => allowsSubagentAsset(kind, name, allowed)));
}

function readSkill(dir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
}

function skillName(body: string | undefined): string | undefined {
  const frontmatter = body?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  return frontmatter?.match(/^name:[ \t]*([^\r\n]+)/m)?.[1].trim().replace(/^['"]|['"]$/g, '');
}

function allowedSkillDirectories(root: string, allowed?: string[]): Array<[string, string]> {
  const selected: Array<[string, string]> = [];
  for (const name of entries(root)) {
    if (name.startsWith('.')) continue;
    const dir = path.join(root, name);
    const body = readSkill(dir);
    if (body && (allowsSubagentAsset('skill', skillName(body) || name, allowed) ||
        allowsSubagentAsset('skill', name, allowed))) selected.push([name, dir]);
  }
  return selected;
}

export function subagentSkillInstructions(skillPaths: Iterable<{ name: string; dir: string }>, allowed?: string[]): string[] {
  const instructions: string[] = [];
  for (const { name, dir } of skillPaths) {
    const body = readSkill(dir);
    const declaredName = skillName(body);
    if (body && (allowsSubagentAsset('skill', name, allowed) ||
      (declaredName && allowsSubagentAsset('skill', declaredName, allowed)))) {
      instructions.push(`## Skill: ${declaredName || name}\n\n${body}`);
    }
  }
  return instructions;
}

export function claudeSubagentAssets(configDir: string, assets: SubagentAssets, cwd?: string) {
  const roots = [...new Set([path.join(os.homedir(), '.claude'), configDir, ...(cwd ? [path.join(cwd, '.claude')] : [])])];
  const mcpServers = Object.fromEntries([
    path.join(os.homedir(), '.claude.json'),
    path.join(configDir, '.claude.json'),
    path.join(configDir, 'settings.json'),
    ...(cwd ? [path.join(cwd, '.mcp.json')] : []),
  ].flatMap((file) => Object.entries(filterSubagentAssets(readConfig(file).mcpServers, 'mcp', assets.allowedMcps))));
  const skills = new Map<string, { name: string; dir: string }>();
  const plugins = new Map<string, { type: 'local'; path: string }>();
  for (const root of roots) {
    const skillRoot = path.join(root, 'skills');
    for (const name of entries(skillRoot)) skills.set(name, { name, dir: path.join(skillRoot, name) });
    const installed = filterSubagentAssets(
      readConfig(path.join(root, 'plugins', 'installed_plugins.json')).plugins, 'plugin', assets.allowedPlugins,
    );
    for (const [name, installs] of Object.entries(installed)) {
      if (!Array.isArray(installs)) continue;
      const install = installs.find((entry) => entry?.scope === 'user' && typeof entry.installPath === 'string');
      if (install && fs.existsSync(install.installPath)) plugins.set(name, { type: 'local', path: install.installPath });
    }
  }
  const pluginSkills = [...plugins.values()].flatMap((plugin) =>
    allowedSkillDirectories(path.join(plugin.path, 'skills'), assets.allowedSkills).map(([name, dir]) =>
      skillName(readSkill(dir)) || name));
  return {
    mcpServers,
    plugins: [...plugins.values()],
    skills: subagentSkillInstructions(skills.values(), assets.allowedSkills),
    nativeSkills: [...new Set([...(assets.allowedSkills ?? []), ...pluginSkills])],
  };
}

function authSettings(value: unknown): Record<string, unknown> {
  const safe = new Set([
    'auth', 'authentication', 'authType', 'selectedAuthType', 'authMode', 'authMethod',
    'selectedAuthMethod', 'security', 'oauth', 'account',
  ]);
  return Object.fromEntries(Object.entries(asRecord(value)).filter(([key]) => safe.has(key)));
}

export function prepareAgySubagentConfig(assets: SubagentAssets): string {
  const gemini = path.join(os.homedir(), '.gemini');
  const source = path.join(gemini, 'config');
  const globalConfig = readConfig(path.join(source, 'config.json'));
  const mcpServers = filterSubagentAssets(readConfig(path.join(source, 'mcp_config.json')).mcpServers, 'mcp', assets.allowedMcps);
  const cliBuiltin = path.join(gemini, 'antigravity-cli', 'builtin');
  const appBuiltin = path.join(gemini, 'antigravity', 'builtin');
  const builtinRoot = (kind: string) => fs.existsSync(path.join(cliBuiltin, kind)) ? cliBuiltin : appBuiltin;
  const skills = [...new Map([builtinRoot('skills'), source]
    .flatMap((root) => allowedSkillDirectories(path.join(root, 'skills'), assets.allowedSkills)))];
  const pluginPaths = new Map<string, { dir: string; manifest: Record<string, unknown> }>();
  for (const root of [builtinRoot('plugins'), source]) {
    const dir = path.join(root, 'plugins');
    for (const name of entries(dir)) {
      if (name.startsWith('.')) continue;
      const from = path.join(dir, name);
      if (!fs.statSync(from, { throwIfNoEntry: false })?.isDirectory()) continue;
      const manifest = readConfig(path.join(from, 'plugin.json'));
      const label = String(manifest.displayName || manifest.name || name);
      if (allowsSubagentAsset('plugin', label, assets.allowedPlugins) ||
          allowsSubagentAsset('plugin', name, assets.allowedPlugins)) pluginPaths.set(name, { dir: from, manifest });
    }
  }
  const plugins = [...pluginPaths].map(([name, { dir, manifest }]) => ({
    name,
    dir,
    manifest,
    skills: allowedSkillDirectories(path.join(dir, 'skills'), assets.allowedSkills),
    mcp: filterSubagentAssets(readConfig(path.join(dir, 'mcp_config.json')).mcpServers, 'mcp', assets.allowedMcps),
  }));
  const pluginSettings = asRecord(globalConfig.plugins);
  const config = {
    userSettings: authSettings(globalConfig.userSettings),
    plugins: Object.fromEntries([...pluginPaths.keys()]
      .filter((name) => Object.hasOwn(pluginSettings, name)).map((name) => [name, pluginSettings[name]])),
  };
  const settings = ['', 'config', 'antigravity-cli'].map((subdir) => ({
    subdir, value: authSettings(readConfig(path.join(gemini, subdir, 'settings.json'))),
  }));
  const shared = ['', 'config', 'antigravity-cli'].flatMap((dir) =>
    ['oauth_creds.json', 'google_accounts.json', 'acp-auth-state.json', 'auth.json'].map((name) => path.join(dir, name))
      .flatMap((name) => {
        const info = fs.statSync(path.join(gemini, name), { throwIfNoEntry: false });
        return info?.isFile() ? [{ name, mtime: info.mtimeMs, size: info.size }] : [];
      }));
  const root = path.join(os.homedir(), '.BDDevCrew', 'subagent-agy-config');
  const target = path.join(root, isolationKey({ mcpServers, skills, plugins, config, settings, shared }));
  if (fs.existsSync(target)) return target;
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(path.join(root, 'pending-'));
  try {
    const write = (name: string, value: unknown) => {
      const dest = path.join(staging, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, JSON.stringify(value, null, 2), { mode: 0o600 });
    };
    write('config/mcp_config.json', { mcpServers });
    write('config/config.json', config);
    for (const { subdir, value } of settings) write(path.join(subdir, 'settings.json'), value);
    const linkSkills = (relative: string, paths: Array<[string, string]>) => {
      const dir = path.join(staging, relative);
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, from] of paths) fs.symlinkSync(from, path.join(dir, name), 'junction');
    };
    linkSkills('config/skills', skills);
    fs.mkdirSync(path.join(staging, 'config', 'plugins'));
    for (const plugin of plugins) {
      const relative = path.join('config', 'plugins', plugin.name);
      write(path.join(relative, 'mcp_config.json'), { mcpServers: plugin.mcp });
      linkSkills(path.join(relative, 'skills'), plugin.skills);
      for (const name of entries(plugin.dir)) {
        if (name === 'skills' || name === 'mcp_config.json') continue;
        const from = path.join(plugin.dir, name);
        const to = path.join(staging, relative, name);
        if (fs.statSync(from).isDirectory()) fs.symlinkSync(from, to, 'junction');
        else fs.copyFileSync(from, to);
      }
    }
    for (const { name } of shared) {
      fs.copyFileSync(path.join(gemini, name), path.join(staging, name));
      fs.chmodSync(path.join(staging, name), 0o600);
    }
    try {
      fs.renameSync(staging, target);
    } catch (error) {
      if (!fs.existsSync(target)) throw error;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return target;
}
