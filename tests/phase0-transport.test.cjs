const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const root = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-p0-'));
const bundle = path.join(temp, 'bundle.cjs');
buildSync({ stdin: { contents: [
  "export * from './Daemon/eventBatcher';",
  "export * from './Daemon/transcriptWindow';",
].join('\n'), resolveDir: root }, platform: 'node', format: 'cjs', bundle: true, outfile: bundle });
const { KeyedEventBatcher, applyTranscriptWindow, createTranscriptLoadCache } = require(bundle);
fs.rmSync(temp, { recursive: true, force: true });

test('KeyedEventBatcher coalesces bursts and flushes immediately on terminal events', async () => {
  const flushed = [];
  const batcher = new KeyedEventBatcher(30, (a, b) => ({ id: b.id, text: a.text + b.text }), (items) => flushed.push(items));
  batcher.enqueue('s1', { id: 's1', text: 'hel' });
  batcher.enqueue('s1', { id: 's1', text: 'lo' });
  assert.equal(flushed.length, 0);
  batcher.enqueue('s1', { id: 's1', text: '!' }, true);
  assert.equal(flushed.length, 1);
  assert.deepEqual(flushed[0], [{ id: 's1', text: 'hello!' }]);
  batcher.dispose();
});

test('applyTranscriptWindow paginates tail slices cleanly and cache invalidates on file change', async () => {
  const msgs = Array.from({ length: 120 }, (_, i) => ({ id: 'm' + i, role: i % 2 ? 'assistant' : 'user', text: 'msg ' + i, createdAt: i }));
  const page1 = applyTranscriptWindow({ messages: msgs, metrics: null }, { limit: 30 });
  assert.equal(page1.messages.length, 30);
  assert.equal(page1.messages[0].id, 'm90');
  assert.equal(page1.hasMore, true);
  assert.equal(page1.nextBeforeIndex, 90);
  const page2 = applyTranscriptWindow({ messages: msgs, metrics: null }, { limit: 30, beforeIndex: page1.nextBeforeIndex });
  assert.equal(page2.messages[0].id, 'm60');
  assert.equal(page2.nextBeforeIndex, 60);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cache-'));
  const f = path.join(dir, 'log.jsonl');
  fs.writeFileSync(f, 'line1\n');
  const cache = createTranscriptLoadCache();
  let loads = 0;
  await cache.load('a:1', f, () => ({ messages: [{ id: '1', role: 'user', text: 'v1', createdAt: 1 }], metrics: null, totalMessages: ++loads }));
  await cache.load('a:1', f, () => ({ messages: [{ id: '1', role: 'user', text: 'v2', createdAt: 2 }], metrics: null, totalMessages: ++loads }));
  assert.equal(loads, 1);
  fs.writeFileSync(f, 'line1\nline2\n');
  await cache.load('a:1', f, () => ({ messages: [{ id: '1', role: 'user', text: 'v3', createdAt: 3 }], metrics: null, totalMessages: ++loads }));
  assert.equal(loads, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});
