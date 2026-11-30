// Run with Node 24 (SRC TypeScript stripping) on a disposable filesystem.
const { registerHooks } = require('node:module');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { basename, dirname, join } = require('node:path');
const { fileURLToPath } = require('node:url');
const { randomBytes } = require('node:crypto');
const assert = require('node:assert/strict');

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && context.parentURL?.endsWith('.ts')) {
      const resolved = new URL(specifier + '.ts', context.parentURL);
      if (existsSync(fileURLToPath(resolved))) return next(resolved.href, context);
    }
    return next(specifier, context);
  },
});

global.FileReader = class {
  async readAsDataURL(blob) {
    try {
      this.result = 'data:application/octet-stream;base64,' + Buffer.from(await blob.arrayBuffer()).toString('base64');
      this.onload();
    } catch { this.onerror(); }
  }
};

async function main() {
  const { registerFiles, chatFilePath } = await import('./chatFiles.ts');
  const { CHAT_REMOTE_FILES: RPC, CHAT_UPLOAD_CHUNK_BYTES: CHUNK, MAX_CHAT_UPLOAD_BYTES: MAX } = await import('../src/shared/chatRemoteFiles.ts');
  const { uploadChatFile } = await import('../src/plugins/pane-chat/remoteUploads.ts');
  const testRoot = mkdtempSync(join(tmpdir(), 'crew-remote-files-'));
  const staging = join(testRoot, 'uploads');
  const methods = new Map();
  const files = registerFiles((id, fn) => methods.set(id, fn), staging);
  const server = (method, params, owner = 'owner-1') => methods.get(method)(params, { connectionId: owner });
  const invoke = async (method, params) => {
    assert.equal(params.hostId, 'selected');
    assert.ok(Buffer.byteLength(JSON.stringify(params)) < 512 * 1024);
    return server(method, params);
  };
  try {
    const serverOnly = join(testRoot, 'server-only');
    mkdirSync(serverOnly);
    writeFileSync(join(serverOnly, '한글.txt'), 'server contents');
    writeFileSync(join(serverOnly, '.env'), 'test credential');
    try { symlinkSync(testRoot, join(serverOnly, 'outside'), 'junction'); } catch (error) {
      if (error.code !== 'EPERM') throw error;
    }

    assert.equal(await chatFilePath(serverOnly, 'directory'), serverOnly);
    await assert.rejects(chatFilePath('server-only', 'directory'), /절대 경로/);
    await assert.rejects(chatFilePath(serverOnly, 'file'), /파일 또는 폴더/);
    assert.deepEqual((await server(RPC.search, { cwd: serverOnly })).map((file) => file.name), ['한글.txt']);
    assert.deepEqual((await server(RPC.search, { cwd: serverOnly, query: '한글' })).map((file) => file.name), ['한글.txt']);
    await assert.rejects(server(RPC.search, { cwd: join(testRoot, 'missing') }));

    const original = randomBytes(CHUNK * 2 + 19);
    const { path: filepath } = await uploadChatFile('selected', invoke, new Blob([original]), '한글.png');
    assert.equal(basename(filepath), '한글.png');
    assert.deepEqual(readFileSync(filepath), original);
    assert.match(await server(RPC.preview, { filePath: filepath }), /^data:image\/png;base64,/);
    const second = await uploadChatFile('selected', invoke, new Blob([]), 'CON.png');
    assert.match(basename(second.path), /^attachment-/);
    assert.equal(readFileSync(second.path).length, 0);
    assert.throws(() => server(RPC.begin, { name: 'big.dat', size: MAX + 1 }), /20 MiB/);
    assert.equal(server(RPC.discard, { id: second.id }, 'other'), false);
    assert.equal(server(RPC.discard, { id: second.id }), true);
    assert.equal(existsSync(second.path), false);
    assert.equal((await uploadChatFile('selected', invoke, new Blob(['x']), 'DATA.PART')).path.endsWith('attachment-DATA.PART'), true);
    const partial = server(RPC.begin, { name: '../../bad.txt', size: 3 }).id;
    assert.throws(() => server(RPC.finish, { id: partial }), /전송이 끝나지/);
    assert.throws(() => server(RPC.append, { id: partial, base64: 'YXNk', offset: 0 }, 'other'), /만료/);
    assert.throws(() => server(RPC.append, { id: partial, base64: 'YXNk', offset: 1 }), /조각/);
    assert.throws(() => server(RPC.append, { id: partial, base64: 'YR==', offset: 0 }), /조각/);
    assert.deepEqual(readdirSync(join(staging, partial)), ['data.part']);
    files.closeCaller('owner-1');
    assert.equal(existsSync(join(staging, partial)), false);
    assert.ok(existsSync(filepath));

    const abort = new AbortController();
    let cancelledId;
    await assert.rejects(uploadChatFile('selected', async (method, params) => {
      const result = await invoke(method, params);
      if (method === RPC.begin) { cancelledId = result.id; abort.abort(); }
      return result;
    }, new Blob(['partial']), 'abort.txt', abort.signal), { name: 'AbortError' });
    assert.equal(existsSync(join(staging, cancelledId)), false);

    const age = Date.now() - 73 * 60 * 60 * 1000;
    utimesSync(dirname(filepath), new Date(age), new Date(age));
    server(RPC.begin, { name: 'expiry', size: 0 });
    assert.equal(existsSync(filepath), false);
    console.log('PASS: server path search, 3-frame byte-for-byte transfer, preview, path/size/owner rejects, cancellation, expiry');
  } finally {
    files.dispose();
    rmSync(testRoot, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
