import type { AgentModelCatalog, AgentModelOption } from '../../shared/agentProtocol';

type Selection = { model: string; effort: string };
const key = (adapterId: string) => 'pane-chat:last-model:' + adapterId;
const effortOrder = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function rememberModel(adapterId: string, selection: Selection): void {
  try {
    const { model, effort } = selection;
    localStorage.setItem(key(adapterId), JSON.stringify({ model, effort }));
  } catch { /* Storage can be unavailable. */ }
}

export function canValidateModelDefaults(catalog?: AgentModelCatalog): catalog is AgentModelCatalog {
  return Boolean(catalog && catalog.source !== 'fallback' && catalog.source !== 'failed');
}

export function resolveNewChatModel(
  adapterId: string,
  models: readonly AgentModelOption[],
  session: { externalSessionId?: string | null; agyConversationId?: string | null; source?: string; hasMessages?: boolean },
  canValidate = true,
): Selection | undefined {
  if (session.externalSessionId || session.agyConversationId || session.hasMessages ||
      (session.source && session.source !== 'new')) return;

  let saved: Partial<Selection> | undefined;
  try { saved = JSON.parse(localStorage.getItem(key(adapterId)) ?? 'null'); } catch { /* Ignore bad storage. */ }

  if (!canValidate && typeof saved?.model === 'string' && saved.model &&
      typeof saved.effort === 'string' && saved.effort) {
    return { model: saved.model, effort: saved.effort };
  }

  const supported = (model: AgentModelOption) =>
    model.effortAvailability === 'locked' || model.effortAvailability === 'unsupported'
      ? [] : (model.supportedEfforts ?? []).map(effort => effort.toLowerCase());
  const remembered = saved?.model && models.find(model => model.value === saved?.model);
  if (remembered && typeof saved?.effort === 'string' &&
      (saved.effort === 'default' || supported(remembered).includes(saved.effort))) {
    return { model: remembered.value, effort: saved.effort };
  }

  const first = models.find(model => model.value && model.value !== 'default');
  if (!first) return;
  const efforts = supported(first);
  const effort = efforts.includes('low') ? 'low' : effortOrder.find(value => efforts.includes(value)) ?? 'default';
  return { model: first.value, effort };
}
