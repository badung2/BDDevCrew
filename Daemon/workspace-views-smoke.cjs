// Node 24+: run from the source checkout with `node Daemon/workspace-views-smoke.cjs`.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { registerHooks } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Resolve this app's bundler-style imports without running Electron or installing dependencies.
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (!specifier.startsWith('.') || !context.parentURL) throw error;
      const url = new URL(specifier, context.parentURL).href;
      for (const candidate of [url + '.ts', url + '/index.ts']) {
        if (fs.existsSync(fileURLToPath(candidate))) return { shortCircuit: true, url: candidate };
      }
      throw error;
    }
  },
});

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-views-smoke-'));
  const repo = path.join(temp, 'owned-repo');
  const outside = path.join(temp, 'owned-repo-sibling');
  const view = path.join(repo, 'docs');
  const current = path.join(view, '샘플 example.md');
  const outsideFile = path.join(outside, 'outside.md');
  process.env.BDDEVCREW_HOME = path.join(temp, 'profile');
  const methods = new Map();
  const events = [];
  const { registerWorkspaceViews } = require('./workspaceViews.ts');
  const runtime = registerWorkspaceViews(methods, (topic, payload, client) => events.push({ topic, payload, client }));
  const request = (client, method, payload, trustedLocal = false) =>
    methods.get(method)(payload, { webContentsId: -1, connectionId: client, trustedLocal });
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });

  async function awaitEvent(timeout = 4000) {
    const end = Date.now() + timeout;
    while (!events.length && Date.now() < end) await delay(25);
    assert.ok(events.length, 'expected artifact invalidation');
    return events.shift();
  }

  try {
    fs.mkdirSync(view, { recursive: true });
    fs.mkdirSync(outside);
    fs.mkdirSync(process.env.BDDEVCREW_HOME);
    fs.writeFileSync(path.join(process.env.BDDEVCREW_HOME, 'projects.json'),
      JSON.stringify([{ id: 'p1', name: 'Fixture', path: repo }]));
    fs.writeFileSync(current, 'original\n');
    fs.writeFileSync(outsideFile, 'outside allowed project\n');
    git('init', '-b', 'smoke-branch');
    git('add', '--', 'docs');
    git('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-m', 'baseline');
    fs.writeFileSync(current, 'server staged\n');
    git('add', '--', 'docs');
    fs.writeFileSync(current, 'server working\n');
    const working = await request('A', 'pane-git-diff:snapshot', { cwd: view, diffBase: 'working' });
    const head = await request('A', 'pane-git-diff:snapshot', { cwd: repo, diffBase: 'head', filePath: 'docs/샘플 example.md' });
    assert.equal(working.ok, true, working.error);
    assert.equal(head.ok, true, head.error);
    assert.equal(working.branch, 'smoke-branch');
    assert.deepEqual(working.files, [{ status: 'MM', path: 'docs/샘플 example.md' }]);
    assert.match(working.diffText, /-server staged/);
    assert.match(head.diffText, /-original/);
    assert.match(head.diffText, /\+server working/);

    for (const invalid of [undefined, 'relative', outside, path.join(repo, 'absent')]) {
      assert.equal((await request('A', 'pane-git-diff:snapshot', { cwd: invalid })).ok, false);
    }
    assert.equal((await request('A', 'pane-git-diff:snapshot', { cwd: repo, filePath: ':(glob)**' })).ok, false);
    assert.equal((await request('A', 'pane-artifact:read-file', { filePath: current })).content, 'server working\n');
    assert.equal((await request('A', 'pane-artifact:read-file', { filePath: outsideFile })).ok, false);
    assert.equal((await request('A', 'pane-artifact:read-file', { filePath: outsideFile }, true)).ok, true);
    fs.symlinkSync(outside, path.join(repo, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal((await request('A', 'pane-artifact:read-file', { filePath: path.join(repo, 'escape', 'outside.md') })).ok, false);
    const oversize = path.join(repo, 'oversize.txt');
    fs.closeSync(fs.openSync(oversize, 'w'));
    fs.truncateSync(oversize, 2 * 1024 * 1024 + 1);
    assert.equal((await request('A', 'pane-artifact:read-file', { filePath: oversize })).tooLarge, true);

    assert.equal(await request('A', 'pane-artifact:watch', { filePath: current, watchId: 'same' }), true);
    assert.equal(await request('B', 'pane-artifact:watch', { filePath: current, watchId: 'same' }), true);
    await request('B', 'pane-artifact:unwatch', { watchId: 'same' });
    const replacement = path.join(view, 'replacement.tmp');
    fs.writeFileSync(replacement, 'atomic server replacement\n');
    fs.renameSync(replacement, current);
    assert.deepEqual(await awaitEvent(), { topic: 'pane-artifact:changed', payload: { watchId: 'same', unavailable: undefined }, client: 'A' });
    assert.equal((await request('A', 'pane-artifact:read-file', { filePath: current })).content, 'atomic server replacement\n');
    runtime.closeCaller('A');
    fs.writeFileSync(current, 'offline update\n');
    await delay(500);
    assert.deepEqual(events, []);

    assert.equal(await request('C', 'pane-artifact:watch', { filePath: current, watchId: 'same' }), true);
    fs.writeFileSync(current, 'new connection ready\n');
    assert.equal((await awaitEvent()).client, 'C');
    console.log('PASS: Git remote scope/status/branch/diff; artifact scope, symlink denial, previews, size, atomic watch, unwatch, disconnect and resubscribe');
  } finally {
    runtime.dispose();
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
