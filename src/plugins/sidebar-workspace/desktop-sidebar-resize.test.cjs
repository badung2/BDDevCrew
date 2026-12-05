const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

let width;
const storage = new Map();
const exported = {};
const window = { innerWidth: 1000 };
vm.runInNewContext(ts.transpileModule(fs.readFileSync(require.resolve('./useDesktopSidebarResize.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText, {
  exports: exported,
  require: () => ({ useState: (init) => [width = init(), (next) => { width = next; }], useRef: () => ({ current: null }) }),
  window,
  localStorage: { getItem: (key) => storage.get(key), setItem: (key, value) => storage.set(key, value) },
});
const init = exported.useDesktopSidebarResize;
const { handleProps: handle } = init();
assert.equal(width, 328);
const target = { previousElementSibling: { offsetWidth: 328 }, dataset: {}, setPointerCapture() {}, focus() {} };
const event = (clientX, type) => ({ clientX, type, pointerId: 1, button: 0, currentTarget: target, preventDefault() {} });
handle.onPointerDown(event(328));
handle.onPointerMove(event(900));
assert.equal(width, 520);
handle.onPointerUp(event(328, 'pointerup'));
assert.equal(width, 328);
assert.equal(storage.size, 0);
assert.equal('dragging' in target.dataset, false);
handle.onPointerDown(event(328));
handle.onPointerUp(event(0, 'pointerup'));
assert.equal(init().width, 200);
window.innerWidth = 640;
handle.onKeyDown({ ...event(0), key: 'End' });
assert.equal(init().width, 300);
target.previousElementSibling.offsetWidth = 300;
handle.onKeyDown({ ...event(0), key: 'ArrowLeft' });
assert.equal(init().width, 284);
console.log('Sidebar resize: drag, limits, cleanup, keyboard, storage passed');
