const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');

const root = path.join(__dirname, '..');

test('streamed Markdown fades only recent text, resumes its age, and preserves markup and cached paragraphs', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-streaming-reveal-'));
  try {
    // Exercise the real DOM, React commits, and CSS animation in the app's Chromium.
    const bundle = buildSync({
      stdin: { resolveDir: root, contents: [
        "import React from 'react';",
        "import { createRoot } from 'react-dom/client';",
        "import { flushSync } from 'react-dom';",
        "import { AssistantAnswer } from './src/plugins/pane-chat/a2ui/Answer';",
        "const root = createRoot(document.querySelector('#root'));",
        "const onClick = () => {};",
        "let now = 0; performance.now = () => now;",
        "const frames = new Map(); let id = 0;",
        "window.requestAnimationFrame = cb => { frames.set(++id, cb); return id; };",
        "window.cancelAnimationFrame = id => frames.delete(id);",
        "window.show = (text, time, streaming = true) => {",
        "  now = time;",
        "  flushSync(() => root.render(React.createElement(AssistantAnswer, { text, streaming, remote: false, canRenderA2ui: false, onClick })));",
        "  while (frames.size) { const batch = [...frames.values()]; frames.clear(); flushSync(() => batch.forEach(cb => cb(time))); }",
        "};",
      ].join('\n') },
      bundle: true, platform: 'browser', write: false, define: { 'process.env.NODE_ENV': '"production"' },
    }).outputFiles[0].text;
    fs.writeFileSync(path.join(temp, 'app.js'), bundle);
    fs.copyFileSync(path.join(root, 'src/plugins/pane-chat/markdown.css'), path.join(temp, 'markdown.css'));
    fs.writeFileSync(path.join(temp, 'index.html'), '<!doctype html><link rel="stylesheet" href="markdown.css"><div id="root"></div><script src="app.js"></script>');
    fs.writeFileSync(path.join(temp, 'main.cjs'), [
      "const { app, BrowserWindow } = require('electron');",
      "app.whenReady().then(async () => {",
      "  const win = new BrowserWindow({ show: false });",
      "  await win.loadFile(require('node:path').join(__dirname, 'index.html'));",
      "  await win.webContents.debugger.attach('1.3');",
      "  await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });",
      "  console.log(JSON.stringify(await win.webContents.executeJavaScript('(' + (" + scenario.toString() + ").toString() + ')()')));",
      "  app.exit(0);",
      "}).catch(error => { console.error(error); app.exit(1); });",
    ].join('\n'));
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), ['--headless', path.join(temp, 'main.cjs')], { env, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const actual = JSON.parse(result.stdout.trim());
    assert.deepEqual(actual.initial, { text: 'old', delay: 0, duration: 280, opacity: 0 });
    assert.deepEqual(actual.appended, { text: ' new', delay: 0, duration: 280, opacity: 0 });
    assert.equal(actual.oldOpacity, 1);
    assert.equal(actual.stillFading.delay, -40);
    assert.ok(actual.stillFading.opacity > 0 && actual.stillFading.opacity < 1);
    assert.equal(actual.nextDelay, 0);
    assert.equal(actual.expired, 'old new!');
    assert.deepEqual(actual.markup, ['bold', 'code', 'link', 'https://example.com/']);
    assert.equal(actual.formattedDelay, -50);
    assert.equal(actual.formattedNew, ' plus');
    assert.equal(actual.cached, true);
    assert.equal(actual.finished, 'old new!? bold code link');
    assert.equal(actual.finishedWrappers, 0);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

function scenario() {
  const paragraph = () => document.querySelector('.md-stream-blocks > :last-child p');
  const spans = () => [...paragraph().querySelectorAll('.md-stream-reveal')];
  const delay = span => Number.parseFloat(span.style.animationDelay);
  const describe = span => {
    const animation = span.getAnimations()[0];
    animation.pause();
    animation.currentTime = 0; // CSS negative delay still applies at timeline time zero.
    return { text: span.textContent, delay: delay(span) || 0, duration: animation.effect.getTiming().duration, opacity: Number(getComputedStyle(span).opacity) };
  };
  show('cached\n\nold', 0);
  const cachedParagraph = document.querySelector('.md-stream-blocks p');
  const initial = describe(spans()[0]);
  show('cached\n\nold new', 280);
  const oldOpacity = paragraph().firstChild.nodeType === Node.TEXT_NODE ? Number(getComputedStyle(paragraph()).opacity) : -1;
  const appended = describe(spans()[0]);
  show('cached\n\nold new!', 320);
  const stillFading = describe(spans()[0]);
  const nextDelay = delay(spans()[1]) || 0;
  show('cached\n\nold new!? **bold', 600);
  const expired = paragraph().firstChild.data;
  show('cached\n\nold new!? **bold** plus', 650);
  const formattedDelay = delay(paragraph().querySelector('strong .md-stream-reveal'));
  const formattedNew = spans().at(-1).textContent;
  const text = 'cached\n\nold new!? **bold** ' + String.fromCharCode(96) + 'code' + String.fromCharCode(96) + ' [link](https://example.com/)';
  show(text, 1000);
  const p = paragraph();
  const markup = [p.querySelector('strong').textContent, p.querySelector('code').textContent, p.querySelector('a').textContent, p.querySelector('a').href];
  const cached = cachedParagraph === document.querySelector('.md-stream-blocks p');
  show(text, 1010, false);
  const finished = document.querySelector('.md-prose p:last-of-type').textContent;
  const finishedWrappers = document.querySelectorAll('.md-stream-reveal').length;
  return { initial, oldOpacity, appended, stillFading, nextDelay, expired, formattedDelay, formattedNew, markup, cached, finished, finishedWrappers };
}
