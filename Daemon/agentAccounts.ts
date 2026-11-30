import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveClaudeConfigDir } from '../electron/plugins/agent-claude/env';
import { resolveCodexHome } from '../electron/plugins/agent-codex/rpcClient';

export function accountField(adapterId: string): 'configDir' | 'codexHome' | null {
  return adapterId === 'agent-claude' ? 'configDir' : adapterId === 'agent-codex' ? 'codexHome' : null;
}

export function serverAccountProfiles(adapterId: string, config: Readonly<Record<string, unknown>>) {
  const field = accountField(adapterId);
  if (!field) return [];
  const claude = adapterId === 'agent-claude';
  const resolve = claude ? resolveClaudeConfigDir : resolveCodexHome;
  const active = resolve(String(config[field] || ''));
  const approved = (process.env[claude ? 'BDDEVCREW_CLAUDE_PROFILES' : 'BDDEVCREW_CODEX_PROFILES'] || '')
    .split(path.delimiter).map((p) => p.trim()).filter(Boolean).slice(0, 24).map(resolve);
  const roots = [...new Set([active, resolve(), ...approved])];
  return roots.flatMap((root, i) => {
    if (root !== active && !fs.statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
    return [{ id: createHash('sha256').update(root).digest('hex').slice(0, 24),
      label: i === 0 ? path.basename(root) || '현재 프로필' : path.basename(root) || '서버 프로필',
      active: root === active, root }];
  });
}
