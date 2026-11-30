// Run with Node 24 and isolated fixtures: node Daemon/file-explorer-smoke.cjs
const { registerHooks } = require('node:module');
const fs = require('node:fs');
const { fileURLToPath } = require('node:url');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      const candidate = new URL(specifier + '.ts', context.parentURL);
      if (fs.existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
    }
    return next(specifier, context);
  },
});

async function main() {
  const { registerFileExplorer } = await import('./fileExplorer.ts');
  const { FILE_EXPLORER_RPC: RPC, FILE_EXPLORER_MAX_TEXT_BYTES: MAX } = await import('../src/shared/fileExplorerProtocol.ts');
  const bind = fs.mkdtempSync(path.join(os.tmpdir(), 'bddevcrew-file-explorer-'));
  const rootA = path.join(bind, 'project-A');
  const rootB = path.join(bind, 'project-B');
  fs.mkdirSync(rootA);
  fs.mkdirSync(rootB);
  fs.mkdirSync(path.join(rootA, 'sub'));
  fs.writeFileSync(path.join(rootA, 'sub', '한글.html'), '\ufeff<h1>렌더링</h1>\r\n<p>텍스트</p>\r\n');
  fs.writeFileSync(path.join(rootB, 'outside.md'), '외부');
  fs.writeFileSync(path.join(rootA, '.env'), 'fixture only');
  fs.writeFileSync(path.join(rootA, '.env.local'), 'fixture only');
  fs.writeFileSync(path.join(rootA, '.env.example'), 'FIXTURE=1');
  fs.writeFileSync(path.join(rootA, 'app.exe'), 'MZ');
  fs.writeFileSync(path.join(rootA, 'binary.txt'), Buffer.from([0x00, 0xff, 0x0a]));
  fs.writeFileSync(path.join(rootA, 'big.json'), Buffer.alloc(MAX + 1, 65));
  fs.writeFileSync(path.join(rootA, 'image.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2mcAAAAASUVORK5CYII=', 'base64'));
  fs.writeFileSync(path.join(rootA, 'nonimage.png'), '<html>not image</html>');
  fs.writeFileSync(path.join(rootA, 'linkname.txt'), 'safe text');
  fs.linkSync(path.join(rootA, 'linkname.txt'), path.join(rootB, 'hardlink.txt'));
  fs.symlinkSync(rootB, path.join(rootA, 'junction'), 'junction');
  let catalog = [{ id: 'a', name: 'project A', path: fs.realpathSync.native(rootA) }];
  const methods = new Map();
  registerFileExplorer((method, handler) => methods.set(method, handler), () => catalog);
  const invoke = (method, req) => methods.get(method)({ projectId: 'a', ...req });
  try {
    const root = invoke(RPC.list, {});
    assert.equal(root.path, '');
    assert.deepEqual(root.entries.filter((e) => e.kind === 'directory').map((e) => e.name), ['sub']);
    assert.equal(root.entries.find((e) => e.name === 'app.exe').openable, false);
    assert.equal(root.entries.find((e) => e.name === 'big.json').openable, false);
    assert.ok(root.entries.some((e) => e.name === '.env.example'));
    for (const name of ['.env', '.env.local', 'junction', 'linkname.txt']) {
      assert.ok(!root.entries.some((e) => e.name === name), name);
    }
    for (const filename of [
      '../project-B/outside.md', './sub/한글.html', 'sub//한글.html', 'sub\\한글.html', 'junction/outside.md',
      'C:/Windows/win.ini', 'sub/한글.html:stream', '/etc/passwd', '.env', '.env.local', 'app.exe', 'binary.txt', 'big.json',
      'linkname.txt', 'nonimage.png', 'sub',
    ]) assert.throws(() => invoke(RPC.read, { path: filename }), { name: 'Error' }, filename);
    assert.throws(() => invoke(RPC.list, { projectId: 'b', root: rootB }), /등록되지 않은/);
    assert.throws(() => invoke(RPC.read, { root: rootB, path: 'outside.md' }), /없어/);
    assert.ok(invoke(RPC.list, { path: 'sub' }).entries.some((e) => e.path === 'sub/한글.html'));
    const data = invoke(RPC.read, { path: 'sub/한글.html' });
    assert.equal(data.kind, 'text');
    assert.equal(data.text, '<h1>렌더링</h1>\r\n<p>텍스트</p>\r\n');
    const zero = invoke(RPC.write, { path: data.path, text: data.text, revision: data.revision });
    assert.equal(zero.revision, data.revision);
    const saved = invoke(RPC.write, { path: data.path, text: '<h1>수정</h1>\n<p>내용</p>', revision: data.revision });
    const savedPath = path.join(rootA, 'sub', '한글.html');
    assert.equal(fs.readFileSync(savedPath, 'utf8'), '\ufeff<h1>수정</h1>\r\n<p>내용</p>');
    assert.notEqual(saved.revision, data.revision);
    assert.throws(() => invoke(RPC.write, { path: data.path, text: '안 됨', revision: data.revision }), /외부에서 변경/);
    assert.throws(() => invoke(RPC.write, { path: data.path, text: '\ud800', revision: saved.revision }), /유니코드/);
    assert.throws(() => invoke(RPC.write, { path: data.path, text: 'x'.repeat(MAX + 1), revision: saved.revision }), /192 KiB/);
    assert.deepEqual(fs.readdirSync(path.dirname(savedPath)), ['한글.html']);
    const image = invoke(RPC.read, { path: 'image.png' });
    assert.equal(image.kind, 'image');
    assert.match(image.dataUrl, /^data:image\/png;base64,/);
    assert.throws(() => invoke(RPC.write, { path: 'image.png', text: 'x', revision: saved.revision }), /파일 형식/);
    fs.renameSync(rootA, path.join(bind, 'renamed'));
    fs.symlinkSync(rootB, rootA, 'junction');
    assert.throws(() => invoke(RPC.list, {}), /폴더 위치가 바뀌었어/);
    catalog = [];
    assert.throws(() => invoke(RPC.list, {}), /등록되지 않은/);
    console.log('PASS project file explorer: ownership, confinement, junctions, hardlinks, text/raster, BOM/CRLF, stale save, limits');
  } finally { fs.rmSync(bind, { recursive: true, force: true }); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
