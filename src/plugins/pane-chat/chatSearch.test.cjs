const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { transformSync } = require('esbuild');
const api = { exports: {} };
new Function('module', 'exports', transformSync(readFileSync(join(__dirname, 'chatSearch.ts'), 'utf8'), { loader: 'ts', format: 'cjs' }).code)(api, api.exports);
const { findChatMatches, cycleChatMatch, scrollChatMatchIntoView } = api.exports;

test('finds literal case-insensitive matches with UTF-16 offsets', () => {
  assert.deepEqual(findChatMatches('😀a+b A+B ab', 'A+B'), [{ start: 2, end: 5 }, { start: 6, end: 9 }]);
  assert.deepEqual(findChatMatches('text', '['), []);
  assert.deepEqual(findChatMatches('text', ''), []);
});
test('cycles both directions and handles zero matches', () => {
  assert.equal(cycleChatMatch(2, 1, 3), 0);
  assert.equal(cycleChatMatch(0, -1, 3), 2);
  assert.equal(cycleChatMatch(0, -1, 0), 0);
});

test('reveals the range in nested horizontal and vertical scrollers', () => {
  const calls = [];
  const doc = { defaultView: { getComputedStyle: (el) => el.style } };
  const scroller = (name, parentElement, left, top, scrollWidth, scrollHeight) => ({
    nodeType: 1, ownerDocument: doc, parentElement, clientLeft: 0, clientTop: 0,
    clientWidth: 100, clientHeight: 100, scrollLeft: 0, scrollTop: 0, scrollWidth, scrollHeight,
    style: { overflowX: 'auto', overflowY: 'auto' },
    getBoundingClientRect: () => ({ left, top }), scrollBy: (options) => calls.push([name, options]),
  });
  const transcript = scroller('transcript', null, 0, 0, 200, 800);
  const pre = scroller('pre', transcript, 0, 220, 500, 100);
  scrollChatMatchIntoView({ commonAncestorContainer: { ownerDocument: doc, parentElement: pre },
    getBoundingClientRect: () => ({ left: 410, right: 430, top: 240, bottom: 256 }), });
  assert.deepEqual(calls, [
    ['pre', { left: 330, top: 0, behavior: 'instant' }],
    ['transcript', { left: 0, top: 156, behavior: 'instant' }],
  ]);
});
