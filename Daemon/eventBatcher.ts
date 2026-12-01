/**
 * Coalesces high-frequency daemon events (subagent deltas, streaming chunks) into bounded frames
 * every `intervalMs` while flushing immediately on terminal or interactive events.
 */
export class KeyedEventBatcher<T> {
  private pending = new Map<string, T>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly intervalMs: number,
    private readonly merge: (prev: T, next: T) => T,
    private readonly onFlush: (items: T[]) => void
  ) {}

  enqueue(key: string, value: T, immediate = false): void {
    if (this.disposed) return;
    const prev = this.pending.get(key);
    this.pending.set(key, prev === undefined ? value : this.merge(prev, value));
    if (immediate) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, this.intervalMs);
    }
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.size === 0) return;
    const batch = [...this.pending.values()];
    this.pending.clear();
    this.onFlush(batch);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
  }
}
