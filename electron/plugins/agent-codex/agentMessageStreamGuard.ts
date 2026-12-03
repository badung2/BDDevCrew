/**
 * Tracks per-turn Codex `agentMessage` item lifecycles to prevent duplicate
 * concatenation while guaranteeing zero loss for distinct items:
 *  - completed `itemId` ignores late/replayed deltas,
 *  - consecutive non-retry `agentMessage` items drop ONLY exact duplicates
 *    (`resolved === base`) and preserve shorter, longer, or diverged items
 *    with a `\n\n` separator,
 *  - `error(willRetry: true)` retries strip already-emitted prefixes and emit
 *    only new suffixes,
 *  - `onToolBoundary()` / `flushPending()` flush any non-duplicate held text
 *    before resetting segment state.
 */

interface ActiveMessageEntry {
  raw: string;
  emitted: string;
  dedupBase: string | null;
  fromRetry: boolean;
  holding: boolean;
  needsSeparator: boolean;
}

export class AgentMessageStreamGuard {
  private readonly completedIds = new Set<string>();
  private readonly activeItems = new Map<string, ActiveMessageEntry>();
  private lastCompletedText: string | null = null;
  private retryBaseText: string | null = null;
  private hasTextInSegment = false;

  reset(): void {
    this.completedIds.clear();
    this.activeItems.clear();
    this.lastCompletedText = null;
    this.retryBaseText = null;
    this.hasTextInSegment = false;
  }

  onDelta(itemId: string, delta: string): string {
    if (!delta) return '';
    if (this.completedIds.has(itemId)) return '';

    let entry = this.activeItems.get(itemId);
    if (!entry) {
      const fromRetry = this.retryBaseText !== null;
      const dedupBase = this.retryBaseText ?? this.lastCompletedText;
      this.retryBaseText = null;
      entry = {
        raw: '',
        emitted: '',
        dedupBase: dedupBase && dedupBase.length > 0 ? dedupBase : null,
        fromRetry,
        holding: Boolean(dedupBase && dedupBase.length > 0),
        needsSeparator: this.hasTextInSegment && !fromRetry,
      };
      this.activeItems.set(itemId, entry);
    }

    entry.raw += delta;

    if (entry.holding && entry.dedupBase) {
      const base = entry.dedupBase;
      if (base.startsWith(entry.raw)) {
        return '';
      }
      entry.holding = false;
      if (entry.fromRetry && entry.raw.startsWith(base)) {
        const suffix = entry.raw.slice(base.length);
        entry.emitted = entry.raw;
        entry.needsSeparator = false;
        if (suffix) this.hasTextInSegment = true;
        return suffix;
      }
      const prefix = entry.needsSeparator && !entry.raw.startsWith('\n') ? '\n\n' : '';
      entry.needsSeparator = false;
      entry.emitted = entry.raw;
      this.hasTextInSegment = true;
      return prefix + entry.raw;
    }

    const prefix = entry.needsSeparator && !entry.emitted && !delta.startsWith('\n') ? '\n\n' : '';
    entry.needsSeparator = false;
    entry.emitted += delta;
    this.hasTextInSegment = true;
    return prefix + delta;
  }

  onCompleted(itemId: string, finalText?: string): string {
    if (this.completedIds.has(itemId)) return '';
    this.completedIds.add(itemId);
    const entry = this.activeItems.get(itemId);
    this.activeItems.delete(itemId);

    if (entry) {
      if (entry.holding && entry.dedupBase) {
        const base = entry.dedupBase;
        const resolved = finalText && finalText.length > 0 ? finalText : entry.raw;
        if (resolved === base) {
          return '';
        }
        if (entry.fromRetry) {
          if (base.startsWith(resolved)) {
            return '';
          }
          if (resolved.startsWith(base)) {
            const suffix = resolved.slice(base.length);
            this.lastCompletedText = resolved;
            this.hasTextInSegment = true;
            return suffix;
          }
        }
        const prefix = entry.needsSeparator && !resolved.startsWith('\n') ? '\n\n' : '';
        this.lastCompletedText = resolved;
        this.hasTextInSegment = true;
        return prefix + resolved;
      }
      const committed = entry.raw || finalText || '';
      if (committed) {
        this.lastCompletedText = committed;
      }
      return '';
    }

    if (finalText) {
      this.lastCompletedText = finalText;
    }
    return '';
  }

  onRetryError(): void {
    let latestEmitted: string | null = null;
    for (const entry of this.activeItems.values()) {
      if (entry.emitted) latestEmitted = entry.emitted;
    }
    if (latestEmitted) {
      this.retryBaseText = latestEmitted;
    } else if (this.lastCompletedText) {
      this.retryBaseText = this.lastCompletedText;
    }
    this.activeItems.clear();
  }

  flushPending(): string {
    let out = '';
    for (const entry of this.activeItems.values()) {
      if (!entry.holding || !entry.raw) continue;
      if (entry.dedupBase && entry.raw === entry.dedupBase) continue;
      if (entry.fromRetry && entry.dedupBase && entry.dedupBase.startsWith(entry.raw)) continue;
      const prefix = entry.needsSeparator && !entry.raw.startsWith('\n') ? '\n\n' : '';
      out += prefix + entry.raw;
      this.hasTextInSegment = true;
    }
    this.activeItems.clear();
    return out;
  }

  onToolBoundary(): string {
    const flushed = this.flushPending();
    this.lastCompletedText = null;
    this.retryBaseText = null;
    this.hasTextInSegment = false;
    return flushed;
  }
}
