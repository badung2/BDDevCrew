import type { AgentModelOption } from '../../../src/shared/agentProtocol';
import { readClaudeUserSettings } from './env';

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
type Effort = typeof EFFORTS[number];

export function claudeEffortLevel(input: unknown): Effort | undefined {
  return typeof input === 'string' ? EFFORTS.find((level) => level === input.trim().toLowerCase()) : undefined;
}

type Settings = ReturnType<typeof readClaudeUserSettings>;

export function claudeEnvironmentEffort(settings: Settings): Effort | 'auto' | undefined {
  const level = process.env.CLAUDE_CODE_EFFORT_LEVEL ?? settings.env?.CLAUDE_CODE_EFFORT_LEVEL;
  return level === 'auto' || level === 'unset' ? 'auto' : claudeEffortLevel(level);
}

function effortSettings(option: AgentModelOption, settings: Settings, crewDefault?: string): AgentModelOption {
  const forModel = settings.modelSettings?.[option.value];
  const forResolved = option.resolvedModel ? settings.modelSettings?.[option.resolvedModel] : undefined;
  const cap = Math.min(...[
    claudeEffortLevel(settings.maxEffortLevel),
    claudeEffortLevel(forModel?.maxEffortLevel),
    claudeEffortLevel(forResolved?.maxEffortLevel),
  ].map((value) => value ? EFFORTS.indexOf(value) : EFFORTS.length - 1));
  const supported = option.supportedEfforts?.filter((value) => {
    const effort = claudeEffortLevel(value);
    return effort !== undefined && EFFORTS.indexOf(effort) <= cap;
  });
  const availability = option.effortAvailability ?? (supported?.length ? 'reported' : 'unknown');
  const env = claudeEnvironmentEffort(settings);
  if (env && availability !== 'unsupported') {
    return { ...option, effortAvailability: 'locked', supportedEfforts: [],
      defaultEffort: env, defaultEffortSource: 'environment' };
  }
  const crew = claudeEffortLevel(crewDefault);
  const configured = claudeEffortLevel(forModel?.effortLevel ?? forResolved?.effortLevel ?? settings.effortLevel);
  const requested = crew ?? configured;
  const chosen = requested && (supported?.includes(requested) || availability === 'unknown')
    ? requested : undefined;
  return { ...option, supportedEfforts: supported, effortAvailability: availability,
    defaultEffort: chosen,
    defaultEffortSource: chosen ? (crew ? 'crew' : 'claude-settings') : undefined };
}

export function claudePickerFromSettings(
  configDir: string | undefined, models: AgentModelOption[], crewDefault?: string, crewDefaultModel?: string,
  capabilitiesVerified = true
): AgentModelOption[] {
  const settings = readClaudeUserSettings(configDir);
  const { modelPicker, model, env } = settings;
  // Default fixture rows are names, not evidence about any configured runtime's effort.
  const available: AgentModelOption[] = capabilitiesVerified ? models : models.map(({ supportedEfforts: _efforts, ...option }) => option);
  const find = (id: string) => available.find((entry) => entry.value === id)
    || available.find((entry) => entry.resolvedModel === id && entry.value !== 'default');
  const configured = new Map<string, AgentModelOption>();
  for (const option of Array.isArray(modelPicker?.options) ? modelPicker.options : []) {
    const id = typeof option?.model === 'string' ? option.model.trim() : '';
    if (!id || id === 'default' || configured.has(id)) continue;
    const exact = find(id);
    const behavesAs = typeof option.behavesAs === 'string' ? find(option.behavesAs) : undefined;
    configured.set(id, {
      ...exact,
      ...(!exact?.effortAvailability && !exact?.supportedEfforts?.length && behavesAs?.supportedEfforts?.length
        ? { supportedEfforts: behavesAs.supportedEfforts, effortAvailability: 'mapped' as const } : {}),
      value: id,
      label: typeof option.label === 'string' && option.label.trim() ? option.label.trim() : id,
      ...(typeof option.description === 'string' ? { description: option.description } : {}),
    });
  }
  const current = [process.env.ANTHROPIC_MODEL, env?.ANTHROPIC_MODEL, model]
    .find((value): value is string => typeof value === 'string' && Boolean(value.trim()))?.trim();
  const resolvedDefault = crewDefaultModel && crewDefaultModel !== 'default' ? crewDefaultModel : current;
  const rows = modelPicker?.replaceBuiltInOptions === true
    ? [find('default') ?? { value: 'default', label: '기본 모델 (Claude)' }, ...configured.values(),
       ...(current && current !== 'default' && !configured.has(current)
         ? [find(current) ?? { value: current, label: current }] : [])]
    : [...available.map((entry) => configured.get(entry.value) ?? entry),
       ...Array.from(configured.values()).filter((entry) => !available.some((m) => m.value === entry.value))];
  return rows.map((entry) => {
    if (entry.value === 'default' && resolvedDefault && resolvedDefault !== 'default') {
      const actual = configured.get(resolvedDefault) ?? find(resolvedDefault);
      // The SDK's generic Default row may reflect a different account/model than the explicit Crew default.
      entry = { ...entry, label: `기본 모델 (${actual?.label || resolvedDefault})`,
        resolvedModel: actual?.resolvedModel || resolvedDefault,
        supportedEfforts: actual?.supportedEfforts, effortAvailability: actual?.effortAvailability };
    }
    return effortSettings(entry, settings, crewDefault);
  });
}

export interface RawClaudeSdkModelInfo {
  value?: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: readonly string[];
}

const CLAUDE_ALIAS_VALUES = new Set(['fable', 'opus', 'sonnet', 'haiku']);

function formatResolvedModelFallback(modelId?: string): string {
  if (!modelId) return '';
  const cleaned = modelId
    .replace(/^claude-/i, '')
    .replace(/-\d{8}$/, '')
    .trim();
  if (!cleaned) return '';
  const m = cleaned.match(/^([a-z]+)-(\d+)(?:-(\d+))?$/i);
  if (m) {
    const family = m[1].charAt(0).toUpperCase() + m[1].slice(1).toLowerCase();
    return m[3] ? `${family} ${m[2]}.${m[3]}` : `${family} ${m[2]}`;
  }
  return cleaned;
}

function formatClaudeDisplayLabel(rawDisplay: string, value: string): string {
  const base = rawDisplay.trim() || formatResolvedModelFallback(value) || value;
  if (/^claude\b/i.test(base)) return base;
  if (/^(fable|opus|sonnet|haiku)\b/i.test(base)) return `Claude ${base}`;
  return base;
}

/**
 * Normalizes live `ModelInfo[]` returned by `@anthropic-ai/claude-agent-sdk`
 * (`initializationResult().models` / `supportedModels()`) while preserving
 * Anthropic's official model ordering and per-model effort capabilities.
 */
export function normalizeClaudeSdkModels(raw: unknown): AgentModelOption[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];

  const out: AgentModelOption[] = [];
  const seen = new Set<string>();

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as RawClaudeSdkModelInfo;
    const value = typeof item.value === 'string' ? item.value.trim() : '';
    if (!value || seen.has(value)) continue;
    seen.add(value);

    const resolvedModel =
      typeof item.resolvedModel === 'string' && item.resolvedModel.trim()
        ? item.resolvedModel.trim()
        : undefined;
    const rawDisplay = typeof item.displayName === 'string' ? item.displayName.trim() : '';
    const rawDesc = typeof item.description === 'string' ? item.description.trim() : '';

    const efforts =
      item.supportsEffort !== false && Array.isArray(item.supportedEffortLevels)
        ? [...new Set(item.supportedEffortLevels.map(claudeEffortLevel).filter((level): level is Effort => Boolean(level)))]
        : undefined;
    const effortAvailability = item.supportsEffort === false ? 'unsupported' as const
      : efforts?.length ? 'reported' as const : undefined;

    if (value === 'default') {
      const descLooksLikeModel =
        Boolean(rawDesc) && rawDesc.length <= 28 && /^(claude\s+)?(fable|opus|sonnet|haiku)\b/i.test(rawDesc);
      const resolvedLabel = descLooksLikeModel
        ? rawDesc.replace(/^claude\s+/i, '')
        : formatResolvedModelFallback(resolvedModel);
      out.push({
        value: 'default',
        label: resolvedLabel ? `기본 모델 (${resolvedLabel})` : '기본 모델 (Claude)',
        resolvedModel,
        description: rawDesc || undefined,
        badge: { label: '추천', tone: 'new' },
        supportedEfforts: efforts && efforts.length > 0 ? efforts : undefined,
        effortAvailability,
      });
      continue;
    }

    const isLatestAlias = CLAUDE_ALIAS_VALUES.has(value.toLowerCase());
    out.push({
      value,
      label: formatClaudeDisplayLabel(rawDisplay, value),
      resolvedModel,
      description: rawDesc || undefined,
      ...(isLatestAlias ? { badge: { label: '최신', tone: 'new' as const } } : {}),
      supportedEfforts: efforts && efforts.length > 0 ? efforts : undefined,
      effortAvailability,
    });
  }

  return out;
}
