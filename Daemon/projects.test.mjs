// Run directly with Node.js 24+ from the checkout: node --test Daemon/projects.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && !path.extname(specifier)) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { registerProjects, validateWorkspaceRequest, WorkspacePathError } = await import('./projects.ts');
const { matchingServerProject, PROJECT_RPC, PROJECTS_CHANGED, projectOwnerKey, projectPathContains, serverProjectIdForHost } =
  await import('../src/shared/projectProtocol.ts');
hooks.deregister();

function host(root, seed, notifications = []) {
  const handlers = new Map();
  registerProjects((method, handler) => { handlers.set(method, handler); }, {
    filename: path.join(root, 'projects.json'), seed: () => seed,
    publish: (topic, payload) => notifications.push({ topic, payload }),
  });
  return (method, payload) => {
    assert.ok(handlers.has(method), method);
    return handlers.get(method)(payload);
  };
}

test('daemon project RPC persists empty projects, CRUD and order independently across two hosts', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-catalog-test-'));
  try {
    const sa = path.join(temp, 'A');
    const sb = path.join(temp, 'B');
    const a = path.join(sa, 'common');
    const b = path.join(sb, 'common');
    const external = path.join(sa, 'unused');
    for (const directory of [a, b, external]) fs.mkdirSync(directory, { recursive: true });

    const events = [];
    const rpcA = host(sa, [a, a], events);
    const rpcB = host(sb, [b], events);
    const firstA = rpcA(PROJECT_RPC.list)[0];
    const firstB = rpcB(PROJECT_RPC.list)[0];
    assert.equal(firstA.name, firstB.name);
    assert.notEqual(firstA.id, firstB.id);
    assert.notEqual(projectOwnerKey('A', firstA.id), projectOwnerKey('B', firstA.id));
    assert.equal(rpcA(PROJECT_RPC.list).length, 1);
    const [, extra] = rpcA(PROJECT_RPC.create, { path: external });
    assert.equal(rpcA(PROJECT_RPC.create, { path: external }).length, 2);
    assert.deepEqual(rpcA(PROJECT_RPC.move, { id: extra.id, direction: -1 }).map((row) => row.id), [extra.id, firstA.id]);
    assert.equal(rpcA(PROJECT_RPC.update, { id: firstA.id, name: '이름 변경' })[1].name, '이름 변경');
    const instructions = '# 작업 규칙\n- Markdown 유지';
    rpcA(PROJECT_RPC.update, { id: firstA.id, instructions });
    assert.equal(rpcA(PROJECT_RPC.list).find(row => row.id === firstA.id).instructions, instructions);
    assert.throws(() => rpcA(PROJECT_RPC.update, { id: firstA.id, instructions: 42 }), WorkspacePathError);
    rpcA(PROJECT_RPC.update, { id: firstA.id, instructions: ' ' });
    assert.equal(rpcA(PROJECT_RPC.list).find(row => row.id === firstA.id).instructions, undefined);
    assert.throws(() => rpcB(PROJECT_RPC.remove, { id: firstA.id }), WorkspacePathError);

    // A later daemon startup must not resurrect entries from the old local catalog.
    assert.equal(host(sa, [])(PROJECT_RPC.list)[0].id, extra.id);
    assert.deepEqual(rpcA(PROJECT_RPC.remove, { id: extra.id }).map((row) => row.id), [firstA.id]);
    assert.equal(fs.statSync(external).isDirectory(), true);
    assert.equal(rpcB(PROJECT_RPC.list)[0].name, 'common');
    assert.equal(events.length, 6);
    assert.ok(events.every(({ topic }) => topic === PROJECTS_CHANGED));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test('server browser and launch validation distinguish directories, files and invalid cwd', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-browse-test-'));
  try {
    const nested = path.join(root, '한글 폴더');
    const image = path.join(root, '사진.png');
    fs.mkdirSync(nested);
    fs.writeFileSync(image, '');
    const rpc = host(root, []);
    const folders = rpc(PROJECT_RPC.browse, { path: root });
    assert.deepEqual(folders.entries.map((item) => item.name), ['한글 폴더']);
    assert.equal(folders.separator, path.sep);
    const mixed = rpc(PROJECT_RPC.browse, { path: root, includeFiles: true });
    assert.deepEqual(mixed.entries.map((item) => item.kind), ['directory', 'file']);
    assert.equal(rpc(PROJECT_RPC.browse, { path: nested }).parent, fs.realpathSync(root));
    assert.throws(() => rpc(PROJECT_RPC.verify, { path: image }), WorkspacePathError);
    assert.throws(() => rpc(PROJECT_RPC.verify, { path: '.' }), WorkspacePathError);
    for (const adapter of ['agy', 'claude', 'codex']) {
      const method = 'agent-' + adapter + ':prompt.send';
      const request = validateWorkspaceRequest(method, { cwd: nested, addDirs: [root], images: [image], prompt: 'x' });
      assert.equal(request.cwd, fs.realpathSync(nested));
      assert.deepEqual(request.addDirs, [fs.realpathSync(root)]);
      assert.deepEqual(request.images, [fs.realpathSync(image)]);
      assert.throws(() => validateWorkspaceRequest(method, { cwd: path.join(root, 'missing') }), WorkspacePathError);
      assert.throws(() => validateWorkspaceRequest(method, { cwd: root, addDirs: ['.'] }), WorkspacePathError);
      assert.throws(() => validateWorkspaceRequest(method, { cwd: root, images: [nested] }), WorkspacePathError);
      assert.throws(() => validateWorkspaceRequest(method, { cwd: root, images: Array(13).fill(image) }), WorkspacePathError);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('project verification rejects escaped junctions and a replaced project root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-root-test-'));
  try {
    const actual = path.join(root, 'actual');
    const external = path.join(root, 'external');
    const inside = path.join(actual, 'inside');
    for (const dir of [inside, external]) fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(external, path.join(actual, 'escaped'), process.platform === 'win32' ? 'junction' : 'dir');
    const rpc = host(root, [actual]);
    const projects = rpc(PROJECT_RPC.list);
    const { id } = projects[0];
    const launch = (cwd, projectId = id) => validateWorkspaceRequest('agent-codex:prompt.send', { cwd, projectId }, projects);
    assert.equal(launch(inside).cwd, fs.realpathSync(inside));
    assert.throws(() => launch(external), WorkspacePathError);
    assert.throws(() => launch(inside, 'nonexistent'), WorkspacePathError);
    assert.equal(rpc(PROJECT_RPC.verify, { path: inside, projectId: id }).path, fs.realpathSync(inside));
    assert.throws(() => rpc(PROJECT_RPC.verify, { path: path.join(actual, 'escaped'), projectId: id }), WorkspacePathError);
    fs.renameSync(actual, path.join(root, 'old'));
    fs.symlinkSync(external, actual, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => rpc(PROJECT_RPC.verify, { path: actual, projectId: id }), /다시 등록해/);
    assert.throws(() => launch(actual), /다시 등록해/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('project ownership differs across hosts; path resolution chooses most specific whole directory', () => {
  assert.equal(projectPathContains('C:\\Dev\\One', 'c:/DEV/one/src'), true);
  assert.equal(projectPathContains('C:\\Dev\\One', 'C:\\Dev\\OneDrive'), false);
  assert.equal(projectPathContains('/', '/var'), true);
  assert.equal(projectPathContains('/a', '/A/sub'), false);
  assert.equal(matchingServerProject([{ id: 'root', name: 'same', path: '/a' }, {
    id: 'nested', name: 'same', path: '/a/build',
  }], '/a/build/tmp')?.id, 'nested');
  assert.notEqual(projectOwnerKey('one:two', 'three'), projectOwnerKey('one', 'two:three'));
  assert.equal(serverProjectIdForHost(projectOwnerKey('A', 'server-uuid'), 'A'), 'server-uuid');
  assert.throws(() => serverProjectIdForHost(projectOwnerKey('A', 'server-uuid'), 'B'), /지금 연결된 서버/);
});
