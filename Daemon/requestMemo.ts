const MAX_ACTIVE = 256;
const MAX_SAVED = 1024;
const MAX_VALUE = 64 * 1024;
const MAX_TOTAL = 8 * 1024 * 1024;
const TTL = 10 * 60_000;

export function createRequestMemo() {
  const active = new Map<string, Promise<object>>();
  const saved = new Map<string, { value: object; expires: number; bytes: number }>();
  let bytes = 0;
  function remove(key: string) {
    const previous = saved.get(key);
    if (!previous) return;
    bytes -= previous.bytes;
    saved.delete(key);
  }
  function trim(now: number) {
    for (const [key, item] of saved) {
      if (item.expires > now && saved.size <= MAX_SAVED && bytes <= MAX_TOTAL) break;
      remove(key);
    }
  }
  return {
    run(key: string, create: () => Promise<object>, busy: () => object): Promise<object> {
      const now = Date.now();
      trim(now);
      const inflight = active.get(key);
      if (inflight) return inflight;
      const previous = saved.get(key);
      if (previous) return Promise.resolve(previous.value);
      if (active.size >= MAX_ACTIVE) return Promise.resolve(busy());
      const result = Promise.resolve().then(create);
      active.set(key, result);
      void result.then((value) => {
        active.delete(key);
        // Large previews or file lists must not accumulate in the request replay cache.
        let size: number;
        try { size = Buffer.byteLength(JSON.stringify(value)); } catch { return; }
        if (size > MAX_VALUE) return;
        const completed = Date.now();
        saved.set(key, { value, expires: completed + TTL, bytes: size });
        bytes += size;
        trim(completed);
      }, () => { active.delete(key); });
      return result;
    },
  };
}
