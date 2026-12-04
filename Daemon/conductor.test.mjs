// node --experimental-transform-types --test Daemon/conductor.test.mjs
import assert from 'node:assert/strict';
import { spawn as spawnProcess } from 'node:child_process';
import http from 'node:http';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-conductor-profile-'));
process.env.BDDEVCREW_HOME = profile;
process.once('exit', () => fs.rmSync(profile, { recursive: true, force: true }));

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/agent-agy/bridge.ts') && specifier === 'node:child_process') {
      return next('data:text/javascript,' + encodeURIComponent(
        "export { ChildProcess, execFile, execFileSync } from 'node:child_process'; export const spawn = (...args) => globalThis.__crewTestSpawn(...args);"
      ), context);
    }
    if (context.parentURL?.endsWith('/agent-agy/bridge.ts') && specifier === './transcript') {
      return next('data:text/javascript,' + encodeURIComponent('export const registerOwnSession=()=>{}, countAgyTranscriptTurns=()=>0, analyzeSingleSession=()=>null, readTailMetrics=()=>null, resolveTranscriptPath=()=>null, watchSingleSession=()=>()=>{};'), context);
    }
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && !path.extname(specifier)) {
      return next(specifier + '.ts', context);
    }
    return next(specifier, context);
  },
});
const { createWorkflowStore } = await import('./workflows.ts');
const { createLeadNotificationRoutes, createSubagentOrchestrator } = await import('./subagentOrchestrator.ts');
const { createCrewMcpServer } = await import('./crewMcpServer.ts');
const { composeLeadWorkflowPrompt } = await import('./workflowSeeds.ts');
const { SUBAGENT_RPC } = await import('../src/shared/workflowProtocol.ts');
const { AgyPluginBridge } = await import('../electron/plugins/agent-agy/bridge.ts');
hooks.deregister();

const adapterId = 'agent-agy';
const conversationId = 'provider-conversation';
function fixture(t, sendToLead = async () => {}, publish = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-conductor-'));
  const dbPath = path.join(dir, 'workflows.sqlite');
  const store = createWorkflowStore(dbPath);
  store.saveAgent({ id: 'worker', enabled: true, harnessId: adapterId, model: 'fixture' });
  const make = (store) => createSubagentOrchestrator({
    store, publish, sendToLead,
    getAdapter: () => ({ sendPrompt: async () => ({ ok: true }) }),
  });
  const orch = make(store);
  t.after(() => { orch.dispose(); store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { store, orch, make, dbPath };
}

function ctx(parentSessionId) {
  return { parentSessionId, parentAdapterId: adapterId, cwd: process.cwd(), permissionMode: 'accept-edits', exploreAvailable: false };
}
function lead(orch, tabSessionId, parentSessionId, settings = {}) {
  return orch.registerLeadTurn({
    tabSessionId, parentSessionId, adapterId, cwd: process.cwd(), model: 'fixture', effort: 'default',
    mode: 'accept-edits', projectId: 'project-id-not-cwd', workflowId: 'conductor-workflow', orchestrationMode: 'conductor', ...settings,
  });
}
async function spawn(orch, parent, tag) {
  const result = JSON.parse(await orch.mcpHandler.handleAgentTool(ctx(parent), { type: 'spawn', agent: 'worker', tag, prompt: 'fixture' }));
  assert.equal(result.ok, true);
  return result.task_id;
}
const done = (orch, tabSessionId) => orch.handleAdapterEvent({ type: 'done', tabSessionId, exitCode: 0 });

test('completion notification reuses last accepted project, workflow and Conductor mode', async (t) => {
  let received;
  const { orch } = fixture(t, async (notification) => { received = notification; });
  const parent = orch.bindLeadTab('initial-tab', adapterId, undefined, true);
  lead(orch, 'initial-tab', parent)(true);
  orch.handleAdapterEvent({ type: 'session_init', tabSessionId: 'initial-tab', agyConversationId: conversationId });
  const worker = await spawn(orch, parent, 'notification-worker');
  done(orch, 'initial-tab');
  lead(orch, 'initial-tab', parent, { projectId: 'wrong', workflowId: 'default', orchestrationMode: 'balanced' })(false);
  done(orch, worker);
  assert.equal(received.projectId, 'project-id-not-cwd');
  assert.equal(received.workflowId, 'conductor-workflow');
  assert.equal(received.orchestrationMode, 'conductor');
  assert.equal(received.conversationId, conversationId);
  assert.match(received.prompt, /<task-notification>/);
});

test('reopened tabs share durable worker identity, transfer ownership, and project monitor rows', async (t) => {
  const { orch, store, make, dbPath } = fixture(t);
  const first = orch.bindLeadTab('original-tab', adapterId, undefined, true);
  lead(orch, 'original-tab', first)(true);
  const worker = await spawn(orch, first, 'before-session-init');
  orch.handleAdapterEvent({ type: 'session_init', tabSessionId: 'original-tab', agyConversationId: conversationId });
  assert.throws(() => orch.bindLeadTab('new-tab', adapterId, conversationId, true), /다른 탭/);
  done(orch, 'original-tab');
  const mcp = createCrewMcpServer(orch.mcpHandler, path.dirname(dbPath));
  await mcp.start();
  t.after(() => mcp.close());
  const original = mcp.issueSessionToken(ctx(first));
  const list = () => fetch(original.url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + original.token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const reopened = orch.bindLeadTab('new-tab', adapterId, conversationId, true);
  assert.equal(reopened, first);
  orch.detachLeadTab('original-tab', adapterId);
  assert.equal((await list()).status, 200);
  const handlers = new Map();
  orch.registerRpc((method, handler) => handlers.set(method, handler));
  const rows = handlers.get(SUBAGENT_RPC.LIST)({ parentSessionId: 'new-tab' });
  assert.deepEqual(rows.map((r) => [r.id, r.parentSessionId, r.parentConversationId]), [[worker, 'new-tab', conversationId]]);
  const { workers } = JSON.parse(await orch.mcpHandler.handleAgentTool(ctx(reopened), { type: 'list' }));
  assert.deepEqual(workers.map((r) => r.task_id), [worker]);
  orch.detachLeadTab('new-tab', adapterId);
  assert.equal((await list()).status, 200);
  assert.equal(mcp.issueSessionToken({ ...ctx(first), exploreAvailable: true }).token, original.token);
  const reply = await (await list()).json();
  assert.ok(reply.result.tools.some(({ name }) => name === 'explore'));
  assert.notEqual(orch.bindLeadTab('original-tab', adapterId, 'different-conversation', true), first);
  assert.notEqual(orch.bindLeadTab('another-harness', 'agent-claude', conversationId, true), first);
  const restartedStore = createWorkflowStore(dbPath);
  const restarted = make(restartedStore);
  try {
    const restored = restarted.bindLeadTab('after-restart', adapterId, conversationId);
    assert.equal(restored, first);
    assert.equal(restarted.listRuns(restored)[0].id, worker);
  } finally {
    restarted.dispose();
    restartedStore.close();
  }
  assert.equal(store.getLeadParent(adapterId, conversationId), first);
});

test('closed tabs do not wake on completion; rewatch sends queued completion to the new tab', async (t) => {
  const notifications = [];
  const { orch } = fixture(t, async (notification) => { notifications.push(notification); });
  const parent = orch.bindLeadTab('closed-tab', adapterId, conversationId, true);
  lead(orch, 'closed-tab', parent)(true);
  const worker = await spawn(orch, parent, 'delayed-worker');
  done(orch, 'closed-tab');
  orch.detachLeadTab('closed-tab', adapterId);
  done(orch, worker);
  assert.equal(notifications.length, 0);
  orch.bindLeadTab('rewatched-tab', adapterId, conversationId);
  await new Promise(queueMicrotask);
  assert.deepEqual(notifications.map((note) => [note.tabSessionId, note.orchestrationMode]), [['rewatched-tab', 'conductor']]);
});

test('detaching a busy owner immediately projects to an existing watcher and delivers once the old turn ends', async (t) => {
  const events = [];
  const { promise, resolve } = Promise.withResolvers();
  const { orch } = fixture(t, async (note) => { resolve(note); }, (topic, payload) => events.push({ topic, payload }));
  const parent = orch.bindLeadTab('busy-A', adapterId, conversationId, true);
  lead(orch, 'busy-A', parent)(true);
  const worker = await spawn(orch, parent, 'handoff-worker');
  orch.bindLeadTab('watching-B', adapterId, conversationId);
  assert.equal(orch.bindLeadTab('watching-B', adapterId, conversationId), parent);
  orch.detachLeadTab('busy-A', adapterId);
  assert.equal(events.flatMap(({ payload }) => payload.runs || []).at(-1).parentSessionId, 'watching-B');
  assert.throws(() => orch.bindLeadTab('watching-B', adapterId, conversationId, true), /다른 탭/);
  done(orch, worker);
  assert.equal(events.flatMap(({ payload }) => payload.runs || []).at(-1).parentSessionId, 'watching-B');
  assert.equal(events.filter(({ payload }) => payload.type === 'task_notification').length, 0);
  done(orch, 'busy-A');
  const timeout = setTimeout(() => resolve(null), 1000);
  const notification = await promise;
  clearTimeout(timeout);
  assert.equal(notification?.tabSessionId, 'watching-B');
  assert.equal(notification?.orchestrationMode, 'conductor');
  await new Promise(queueMicrotask);
  assert.deepEqual(events.filter(({ payload }) => payload.type === 'task_notification')
    .map(({ payload }) => payload.tabSessionId), ['watching-B']);
});

test('rejected notification remains queued in order, with no UI event until acceptance', async (t) => {
  const { promise, reject } = Promise.withResolvers();
  const attempts = [];
  const visible = [];
  const { orch } = fixture(t, async ({ prompt }) => {
    attempts.push(prompt);
    if (attempts.length === 1) await promise;
    return () => visible.push('reply');
  }, (_topic, payload) => {
    if (payload.type === 'task_notification') visible.push(payload.text);
  });
  const parent = orch.bindLeadTab('lead', adapterId, conversationId, true);
  lead(orch, 'lead', parent)(true);
  const first = await spawn(orch, parent, 'first-envelope');
  const second = await spawn(orch, parent, 'second-envelope');
  done(orch, 'lead');
  done(orch, first);
  done(orch, second);
  assert.equal(attempts.length, 1);
  assert.deepEqual(visible, []);
  reject(new Error('fixture: ACP resume rejected'));
  await new Promise(setImmediate);
  assert.deepEqual(visible, []);
  assert.equal(attempts.length, 1, 'no immediate busy-loop retry');
  orch.bindLeadTab('lead', adapterId, conversationId);
  await new Promise(setImmediate);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1].split('<task-notification>').length - 1, 2);
  assert.ok(attempts[1].indexOf('first-envelope') < attempts[1].indexOf('second-envelope'));
  assert.deepEqual(visible, [attempts[1], 'reply']);
  done(orch, 'lead');
  orch.bindLeadTab('lead', adapterId, conversationId);
  await new Promise(setImmediate);
  assert.equal(attempts.length, 2, 'accepted batch is not sent twice');
});

test('one-shot cancel delivers exactly one terminal event and releases the surviving watcher', async (t) => {
  const notices = [];
  const { orch } = fixture(t, async (note) => { notices.push(note); });
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false,
    kill() { this.killed = true; return true; },
  });
  globalThis.__crewTestSpawn = () => child;
  t.after(() => { delete globalThis.__crewTestSpawn; });
  const events = [];
  const bridge = Object.assign(Object.create(AgyPluginBridge.prototype), {
    oneShotProcs: new Map(), tabBindings: new Map(), cancelPendingPermissionsForTab() {},
    emit(event) { events.push(event); orch.handleAdapterEvent(event); },
  });
  const parent = orch.bindLeadTab('one-shot-A', adapterId, conversationId, true);
  lead(orch, 'one-shot-A', parent)(true);
  assert.equal((await bridge.sendPrompt({ tabSessionId: 'one-shot-A', prompt: '/usage', cwd: process.cwd() })).ok, true);
  const worker = await spawn(orch, parent, 'during-one-shot');
  orch.bindLeadTab('one-shot-B', adapterId, conversationId);
  orch.detachLeadTab('one-shot-A', adapterId);
  bridge.cancelTurn('one-shot-A');
  bridge.cancelTurn('one-shot-A');
  child.stdout.emit('data', Buffer.from('{"response":"stale"}\n'));
  child.emit('close', null);
  assert.equal(child.killed, true);
  assert.deepEqual(events.map(({ type }) => type), ['done']);
  assert.equal(orch.bindLeadTab('one-shot-B', adapterId, conversationId, true), parent);
  done(orch, worker);
  await new Promise(setImmediate);
  assert.deepEqual(notices.map(({ tabSessionId }) => tabSessionId), ['one-shot-B']);
});

test('notification handoff routes buffered and later reply events to the envelope tab until done', async (t) => {
  const routes = createLeadNotificationRoutes();
  const published = [];
  const accounted = [];
  const visible = (_topic, event) => published.push([event.type, event.tabSessionId]);
  const project = routes.publish(visible);
  const accepted = Promise.withResolvers();
  const { orch } = fixture(t, async (note) => {
    const route = routes.begin(note.adapterId, note.tabSessionId);
    await accepted.promise;
    return route.accept;
  }, (topic, event) => { if (event.type === 'task_notification') visible(topic, event); });
  const emitFromA = (type) => {
    const event = { type, adapterId, tabSessionId: 'notify-A' };
    const emit = () => {
      accounted.push([type, event.tabSessionId]);
      orch.handleAdapterEvent(event);
      project('agent:event', event);
    };
    if (!routes.buffer(adapterId, event.tabSessionId, emit)) emit();
  };
  const parent = orch.bindLeadTab('notify-A', adapterId, conversationId, true);
  lead(orch, 'notify-A', parent)(true);
  const worker = await spawn(orch, parent, 'notify-worker');
  done(orch, 'notify-A');
  done(orch, worker);
  emitFromA('text_delta');
  orch.bindLeadTab('notify-B', adapterId, conversationId);
  orch.detachLeadTab('notify-A', adapterId);
  assert.deepEqual(published, []);
  accepted.resolve();
  await new Promise(setImmediate);
  emitFromA('thinking_delta');
  emitFromA('done');
  assert.deepEqual(published, ['task_notification', 'text_delta', 'thinking_delta', 'done'].map((type) => [type, 'notify-B']));
  assert.deepEqual(accounted, ['text_delta', 'thinking_delta', 'done'].map((type) => [type, 'notify-A']));
  assert.equal(orch.bindLeadTab('notify-B', adapterId, conversationId, true), parent);
  emitFromA('text_delta');
  assert.deepEqual(published.at(-1), ['text_delta', 'notify-A'], 'the terminal event clears the projection');
});

test('revoking a deleted parent invalidates its token and returns a JSON-RPC HTTP error', async (t) => {
  const { orch, dbPath } = fixture(t);
  const mcp = createCrewMcpServer(orch.mcpHandler, path.dirname(dbPath));
  await mcp.start();
  t.after(() => mcp.close());
  const parent = orch.bindLeadTab('deleting-tab', adapterId, conversationId, true);
  const { url, token } = mcp.issueSessionToken(ctx(parent));
  const authenticate = () => fetch(url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal((await authenticate()).status, 200);
  // Same deletion sequence as runtime's onSessionRemoved hook.
  orch.deleteRunsForParent(parent);
  mcp.revokeSession(parent);
  const denied = await authenticate();
  assert.equal(denied.status, 401);
  assert.deepEqual(await denied.json(), {
    jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' },
  });
});

test('stdio bridge normalizes HTTP and malformed RPC errors without dropping the connection', { timeout: 5000 }, async (t) => {
  const { orch, dbPath } = fixture(t);
  const mcp = createCrewMcpServer(orch.mcpHandler, path.dirname(dbPath));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { method, id } = JSON.parse(Buffer.concat(chunks).toString());
    if (method === 'denied') return res.writeHead(401).end('{"error":"Unauthorized"}');
    if (method === 'broken') return res.writeHead(500).end('server failed');
    if (method === 'malformed') return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: 'oops' }));
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const child = spawnProcess(process.execPath, [mcp.getBridgePath()], {
    env: { ...process.env, CREW_MCP_URL: 'http://127.0.0.1:' + server.address().port + '/mcp', CREW_MCP_TOKEN: 'fixture' },
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  const replies = lines[Symbol.asyncIterator]();
  const send = (method, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id }) + '\n');
  for (const [method, id, code] of [['denied', 0, -32001], ['broken', 'b', -32603], ['malformed', null, -32603]]) {
    send(method, id);
    const reply = JSON.parse((await replies.next()).value);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, id);
    assert.equal(reply.error.code, code);
    assert.equal(typeof reply.error.message, 'string');
  }
  await t.test('malformed request returns a JSON-RPC parse error', async () => {
    child.stdin.write('{"jsonrpc":\n');
    assert.deepEqual(JSON.parse((await replies.next()).value), {
      jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' },
    });
  });
  // Wait until the HTTP notification reaches the bridge before sending the final request.
  const notification = new Promise((resolve) => server.once('request', (req, res) => res.once('finish', resolve)));
  send('denied');
  await notification;
  send('tools/list', 42);
  assert.deepEqual(JSON.parse((await replies.next()).value), { jsonrpc: '2.0', id: 42, result: { ok: true } });
});

test('Conductor composes mode-consistent delegation and Korean user-facing text rules', (t) => {
  const { store } = fixture(t);
  const opts = { workflow: store.getWorkflow('default'), leadAgent: store.getAgent('lead'), availableSubagents: [], exploreAvailable: false };
  const full = composeLeadWorkflowPrompt({ ...opts, orchestrationMode: 'conductor' });
  assert.match(full, /Conductor/);
  assert.match(full, /실행용 MCP.*위임을 우회하지 않는다/);
  assert.ok(!full.includes('homeserver'));
  assert.match(full, /update_steps.*도구 호출 요약.*한국어/);
  assert.match(full, /활성 서브에이전트가 없다\. 직접 실행하지 말고/);
  assert.doesNotMatch(full, /Balanced|직접 조사해 해결|실제 검증 명령을 새로 실행해|리드가 직접 작업을 수행한다/);
  assert.match(composeLeadWorkflowPrompt({ ...opts, orchestrationMode: 'balanced' }), /Balanced.*직접 수정한다/s);
});

test('Antigravity resumes with one current MCP binding and keeps it for resident turns', async () => {
  const requests = [];
  const bridge = Object.create(AgyPluginBridge.prototype);
  Object.assign(bridge, {
    daemons: new Map(), tabBindings: new Map(), sessionToTab: new Map(), cachedCommands: [],
    getConfig: () => ({}), killOneShot() {}, ensureDaemon: async () => ({}),
    emit() {}, cancelPendingPermissionsForTab() {}, ensureWatcher() {}, buildPromptBlocks: () => [],
    quota: { getCachedSnapshot: () => null },
    async sendRequest(_daemon, method, params) {
      requests.push({ method, params });
      if (method === 'session/new' || method === 'session/resume') return { sessionId: conversationId };
      return { stopReason: 'end_turn' };
    },
  });
  const base = {
    cwd: process.cwd(), prompt: 'fixture', crewMcpUrl: 'http://localhost/mcp',
    crewMcpBridgePath: 'fixture.cjs', crewMcpToken: 'initial-token',
    crewMcps: [{ name: 'crew_orchestrator_old', transport: 'stdio', command: 'ignored' }],
  };
  assert.equal((await bridge.sendPrompt({ ...base, tabSessionId: 'initial' })).ok, true);
  await bridge.tabBindings.get('initial').activePromptPromise;
  const resumed = { ...base, tabSessionId: 'reopened', agyConversationId: conversationId };
  assert.equal((await bridge.sendPrompt(resumed)).ok, true);
  await bridge.tabBindings.get('reopened').activePromptPromise;
  assert.equal(bridge.tabBindings.has('initial'), false);
  assert.equal(bridge.sessionToTab.get(conversationId), 'reopened');
  const resumes = requests.filter((r) => r.method === 'session/resume');
  assert.equal(resumes.length, 1);
  assert.deepEqual(resumes[0].params.mcpServers.map((mcp) => mcp.name), ['crew_orchestrator']);
  assert.equal(resumes[0].params.mcpServers[0].env.find((e) => e.name === 'CREW_MCP_TOKEN').value, 'initial-token');
  assert.equal((await bridge.sendPrompt(resumed)).ok, true);
  await bridge.tabBindings.get('reopened').activePromptPromise;
  assert.equal(requests.filter((r) => r.method === 'session/resume').length, 1);
});
