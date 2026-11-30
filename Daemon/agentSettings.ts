import { AGENT_AGY_MANIFEST } from '../src/plugins/agent-agy/manifest';
import { AGENT_CLAUDE_MANIFEST } from '../src/plugins/agent-claude/manifest';
import { AGENT_CODEX_MANIFEST } from '../src/plugins/agent-codex/manifest';

export const agentManifests = [AGENT_AGY_MANIFEST, AGENT_CLAUDE_MANIFEST, AGENT_CODEX_MANIFEST] as const;

export function isAgentSetting(pluginId: string): boolean {
  return agentManifests.some((manifest) => manifest.id === pluginId);
}

export function agentConfig(pluginId: string, input: unknown): Record<string, unknown> {
  const manifest = agentManifests.find((item) => item.id === pluginId);
  if (!manifest || !input || typeof input !== 'object' || Array.isArray(input)) return {};
  const data = input as Record<string, unknown>;
  return Object.fromEntries((manifest.configSchema || []).flatMap((field) => {
    if (!Object.hasOwn(data, field.key)) return [];
    const value = data[field.key];
    const valid = field.type === 'enum' ? field.options?.some((option) => option.value === value)
      : field.type === 'string-list' ? Array.isArray(value) &&
      value.length <= 500 && value.every((item) => typeof item === 'string' && item.length <= 8192)
      : typeof value === typeof field.defaultValue &&
        (typeof value !== 'string' || value.length <= 8192);
    return valid ? [[field.key, value]] : [];
  }));
}
