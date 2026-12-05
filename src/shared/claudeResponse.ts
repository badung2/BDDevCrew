import type { ChatBlock, ClaudeBlockRange } from './types';

export const claudeTurnId = (uuid: unknown) => typeof uuid === 'string' && uuid ? 'claude-turn:' + uuid : undefined;
export const isClaudeTurnId = (id: string | undefined) => id?.startsWith('claude-turn:') === true;

export function claudeTextBlock(block: Record<string, unknown> | undefined): { kind: 'text' | 'thinking'; text: string } | undefined {
  if (!block) return undefined;
  const kind = block.type;
  return kind === 'text' || kind === 'thinking'
    ? { kind, text: typeof block[kind] === 'string' ? block[kind] : '' } : undefined;
}

type Slot = { id: string; kind: unknown; text: string; confirmed?: boolean };

// One API response, not one SDK envelope. Single-block envelopes have local
// index 0 even when their message.id refers to a later streaming block.
export class ClaudeResponse {
  private readonly slots = new Map<number, Slot>();
  private next = 0;
  private streamIndex?: number;
  private readonly deferred = new Map<Slot, string>();

  constructor(private readonly id: string) {}

  get(index: number) { return this.slots.get(index); }

  private slot(index: number, kind: unknown): Slot {
    let slot = this.slots.get(index);
    if (!slot) {
      slot = { id: JSON.stringify(['claude', this.id, index]), kind, text: '' };
      this.slots.set(index, slot);
    }
    this.next = Math.max(index + 1, this.next);
    return slot;
  }

  stream(index: number, kind: unknown): Slot {
    this.streamIndex = index;
    return this.slot(index, kind);
  }

  reconcileStream(slot: Slot): void {
    const candidate = this.deferred.get(slot);
    if (candidate === undefined) return;
    if (!candidate.startsWith(slot.text) || slot.text === candidate) this.deferred.delete(slot);
    if (slot.text === candidate) slot.confirmed = true;
  }

  close(index?: number): { slot: Slot; kind: 'text' | 'thinking'; text: string }[] {
    const matches: ReturnType<ClaudeResponse['close']> = [];
    for (const [slot, text] of this.deferred) {
      if (index !== undefined && this.slots.get(index) !== slot) continue;
      this.deferred.delete(slot);
      // ponytail: a non-empty indexed prefix + compatible completion wins at
      // close; the SDK has no envelope-level block index to prove attribution.
      if (slot.text && text.startsWith(slot.text) && (slot.kind === 'text' || slot.kind === 'thinking')) {
        slot.confirmed = true;
        matches.push({ slot, kind: slot.kind, text });
      }
    }
    return matches;
  }

  confirm(blocks: Record<string, unknown>[]): (Slot | undefined)[] {
    const whole = blocks.length > 1;
    const claimed = new Set<Slot>();
    return blocks.map((block, index) => {
      const value = claudeTextBlock(block)?.text;
      const compatible = (slot: Slot) => !claimed.has(slot) && slot.kind === block.type &&
        (value === undefined || value.startsWith(slot.text) || slot.text.startsWith(value));
      const ordered = [...this.slots.entries()].sort(([a], [b]) => a - b).map(([, slot]) => slot);
      const indexed = this.slots.get(index);
      const streamed = this.streamIndex === undefined ? undefined : this.slots.get(this.streamIndex);
      const previous = value === undefined ? undefined : ordered.find((slot) =>
        slot.confirmed && slot.kind === block.type && slot.text === value);
      // A truncated snapshot of a confirmed block cannot add content. Only
      // infer replay with indexed evidence; JSONL singleton rows lack it.
      const truncated = streamed && value && ordered.find((slot) => slot.confirmed &&
        slot.kind === block.type && slot.text !== value && slot.text.startsWith(value));
      const fitsStream = streamed && value !== undefined && streamed.kind === block.type &&
        (streamed.text === value || (!streamed.confirmed && streamed.text.length > 0 && value.startsWith(streamed.text)));
      if (!whole && !previous && truncated && !fitsStream) return truncated;
      // Native singletons arrive before the indexed block_stop. If the same
      // completion fits both blocks, wait for more indexed evidence or close.
      if (!whole && streamed && previous && streamed !== previous && value !== undefined &&
          compatible(streamed) && streamed.text !== value && value.startsWith(streamed.text)) {
        if (streamed.confirmed) return previous;
        this.deferred.set(streamed, value);
        return undefined;
      }
      // ponytail: without an indexed stream, preserve distinct singleton rows;
      // new UUID + same text cannot distinguish replay from a legitimate block.
      const singleton = streamed && compatible(streamed) && (!previous || streamed === previous || streamed.text === value)
        ? streamed : streamed ? previous : undefined;
      const slot = whole
        ? (indexed && !claimed.has(indexed) && indexed.kind === block.type ? indexed : !indexed ? this.slot(index, block.type)
          : ordered.find(compatible) ?? this.slot(this.next, block.type))
        : singleton ?? this.slot(this.next, block.type);
      this.deferred.delete(slot);
      claimed.add(slot);
      slot.confirmed = true;
      return slot;
    });
  }
}

// Only compare snapshots for the same block. Identical adjacent deltas are valid.
export function advanceClaudeBlock(slot: { text: string }, text: string, offset = 0): string {
  if (offset > slot.text.length || slot.text.slice(offset, offset + text.length) !== text.slice(0, slot.text.length - offset)) return '';
  const suffix = text.slice(slot.text.length - offset);
  slot.text += suffix;
  return suffix;
}

// Compact contiguous coverage; retain disjoint ranges for replay and history repair.
export function claudeBlockRanges(block?: Extract<ChatBlock, { type: 'text' | 'thinking' }>): ClaudeBlockRange[] {
  return block?.sourceRanges ?? (block?.text ? [{ start: (block.sourceEndOffset ?? block.text.length) - block.text.length, text: block.text }] : []);
}

export function addClaudeRange(ranges: ClaudeBlockRange[], incoming: ClaudeBlockRange): ClaudeBlockRange[] {
  const end = incoming.start + incoming.text.length;
  if (!incoming.text || ranges.some((r) => r.start <= incoming.start && r.start + r.text.length >= end)) return ranges;
  // Already received bytes win on overlaps. Add only the uncovered intervals.
  const added: ClaudeBlockRange[] = [];
  let cursor = incoming.start;
  for (const r of ranges) {
    if (r.start >= end) break;
    if (r.start > cursor) added.push({ start: cursor, text: incoming.text.slice(cursor - incoming.start, r.start - incoming.start) });
    cursor = Math.max(cursor, r.start + r.text.length);
  }
  if (cursor < end) added.push({ start: cursor, text: incoming.text.slice(cursor - incoming.start) });
  const merged: ClaudeBlockRange[] = [];
  for (const range of [...ranges, ...added].sort((a, b) => a.start - b.start)) {
    const tail = merged.at(-1);
    if (tail && tail.start + tail.text.length === range.start) tail.text += range.text;
    else merged.push({ ...range });
  }
  return merged;
}

export function claudeRangeFields(ranges: ClaudeBlockRange[]) {
  const last = ranges.at(-1);
  return { text: ranges.map((r) => r.text).join(''),
    sourceEndOffset: last ? last.start + last.text.length : undefined,
    sourceRanges: ranges.length > 1 ? ranges : undefined };
}
