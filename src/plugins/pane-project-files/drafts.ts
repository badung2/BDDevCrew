const pending = new Map<string, 'dirty' | 'saving'>();
type Confirm = (message: string) => boolean | Promise<boolean>;

export function markExplorerDraft(tabId: string, state?: 'dirty' | 'saving') {
  if (state) pending.set(tabId, state);
  else pending.delete(tabId);
}

export function hasExplorerDrafts() {
  return pending.size > 0;
}

export async function confirmDiscardExplorerChanges(confirm: Confirm, tabId?: string) {
  const states = tabId ? [pending.get(tabId)] : Array.from(pending.values());
  if (states.includes('saving')) return false;
  return !states.includes('dirty') || await confirm('저장하지 않은 파일 변경을 버릴까?');
}
