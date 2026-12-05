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
    if (specifier.endsWith('/package.json')) return next('data:text/javascript,' + encodeURIComponent('export default ' + fs.readFileSync(new URL(specifier, context.parentURL), 'utf8')), context);
    if (context.parentURL?.endsWith('/Daemon/runtime.ts')) {
      const plugin = /agent-(agy|claude|codex)\/host$/.exec(specifier)?.[1];
      if (plugin) {
        const name = 'agent' + plugin[0].toUpperCase() + plugin.slice(1) + 'HostPlugin';
        return next('data:text/javascript,' + encodeURIComponent(
          'export const ' + name + ' = { activate(ctx) { ctx.rpc.handle("agent-' + plugin + ':prompt.send", (req) => { globalThis.__captureLead(req); return { ok: true }; }); } };'
        ), context);
      }
    }
    if (context.parentURL?.endsWith('/agent-agy/bridge.ts') && specifier === 'node:child_process') {
      return next('data:text/javascript,' + encodeURIComponent(
        "export { ChildProcess, execFile, execFileSync } from 'node:child_process'; export const spawn = (...args) => globalThis.__crewTestSpawn(...args);"
      ), context);
    }
    if (context.parentURL?.endsWith('/agent-agy/bridge.ts') && specifier === './transcript') {
      return next('data:text/javascript,' + encodeURIComponent('export const registerOwnSession=()=>{}, countAgyTranscriptTurns=()=>0, analyzeSingleSession=()=>null, readTailMetrics=()=>null, resolveTranscriptPath=()=>null, watchSingleSession=()=>()=>{};'), context);
    }
    if (context.parentURL?.endsWith('.ts') && specifier.startsWith('.') && !path.extname(specifier)) {
      try { return next(specifier + '.ts', context); } catch (error) {
        if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
        return next(specifier + '/index.ts', context);
      }
    }
    return next(specifier, context);
  },
});
const { createWorkflowStore } = await import('./workflows.ts');
const { createLeadNotificationRoutes, createSubagentOrchestrator, parseCompletionReport, renderCompletionResult, MAX_NOTIFICATION_BATCH_CHARS } = await import('./subagentOrchestrator.ts');
const { createCrewMcpServer } = await import('./crewMcpServer.ts');
const { composeLeadWorkflowPrompt } = await import('./workflowSeeds.ts');
const { SUBAGENT_RPC } = await import('../src/shared/workflowProtocol.ts');
const { AgyPluginBridge } = await import('../electron/plugins/agent-agy/bridge.ts');
const { createRuntime } = await import('./runtime.ts');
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
  const result = JSON.parse(await orch.mcpHandler.handleAgentTool(ctx(parent), { type: 'spawn', agent: 'worker', tag, prompt: 'fixture', isolation: 'shared' }));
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
    nextTurnOrdinal: new Map(), daemons: new Map(), tabBindings: new Map(), sessionToTab: new Map(), cachedCommands: [],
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

const sections = { workflowRules: 'workflow', modeRules: 'mode', botPrompt: 'bot', projectInstructions: 'project' };
function prepare(store, parent, prompt = 'request', rules = sections, notification = false) {
  return store.prepareLeadPrompt(parent, prompt, rules, 'conductor', notification);
}

test('lead prompt stores section hashes durably; only changed or removed sections are injected', (t) => {
  const { store, dbPath } = fixture(t);
  const first = prepare(store, 'lead');
  assert.equal(first.prompt, 'request');
  first.accept();
  store.close();
  const reopened = createWorkflowStore(dbPath);
  try {
    assert.equal(prepare(reopened, 'lead').prompt, 'request');
    const delta = prepare(reopened, 'lead', 'request', { ...sections, botPrompt: '', projectInstructions: 'new project' });
    assert.match(delta.prompt, /botPrompt.*철회.*projectInstructions.*new project/s);
    assert.doesNotMatch(delta.prompt, /workflowRules|modeRules/);
  } finally { reopened.close(); }
});

test('compact passes through unchanged and a new session resets hashes and reminder count', (t) => {
  const { store, orch } = fixture(t);
  const parent = orch.bindLeadTab('new-chat', adapterId);
  for (let i = 0; i < 3; i++) prepare(store, parent).accept();
  const compact = prepare(store, parent, '/compact');
  assert.equal(compact.prompt, '/compact');
  assert.match(prepare(store, parent).prompt, /독립 검수/);
  compact.accept();
  const reinject = prepare(store, parent);
  assert.match(reinject.prompt, /workflowRules/);
  assert.doesNotMatch(reinject.prompt, /독립 검수/);
  reinject.accept();
  orch.detachLeadTab('new-chat', adapterId);
  assert.equal(orch.bindLeadTab('new-chat', adapterId), parent);
  assert.equal(prepare(store, parent).prompt, 'request');
});

test('every fourth accepted user turn carries a short anchor; notifications do not count', (t) => {
  const { store } = fixture(t);
  for (const mode of ['none', 'balanced', 'focused', 'swarm', 'conductor']) for (let i = 1; i <= 8; i++) {
    const turn = store.prepareLeadPrompt(mode, 'request', sections, mode, false);
    const anchor = turn.prompt.split('\n').find((line) => line.startsWith(mode + ': '));
    assert.equal(Boolean(anchor), i % 4 === 0);
    if (anchor) assert.ok(anchor.length >= 50 && anchor.length <= 80);
    turn.accept();
    const notification = store.prepareLeadPrompt(mode, 'notice', sections, mode, true);
    assert.equal(notification.prompt, 'notice');
    notification.accept();
  }
});

test('completion notification leaves pending instruction changes for the next user turn', (t) => {
  const { store } = fixture(t);
  for (let i = 0; i < 3; i++) prepare(store, 'lead').accept();
  const changed = { ...sections, projectInstructions: 'updated project' };
  const notice = '<task-notification>report</task-notification>';
  const notification = prepare(store, 'lead', notice, changed, true);
  assert.equal(notification.prompt, notice);
  notification.accept();
  const next = prepare(store, 'lead', 'request', changed);
  assert.match(next.prompt, /projectInstructions.*updated project.*conductor:.*request/s);
  next.accept();
  assert.equal(prepare(store, 'lead', 'request', changed).prompt, 'request');
});

test('completion report respects default and opt-in hard caps, stripping only a leading marker line', () => {
  const x = (n) => 'x'.repeat(n);
  for (const [marker, limit] of [['', 1500], ['  <expand-report/> \r\n', 4000]]) {
    assert.deepEqual(parseCompletionReport(marker + x(limit)), { summary: x(limit), limit });
    assert.equal(renderCompletionResult(x(limit), limit, 'id'), '<result>' + x(limit) + '</result>');
    const report = parseCompletionReport(marker + x(limit + 1));
    const result = renderCompletionResult(report.summary, report.limit, 'id');
    assert.ok(result.startsWith('<result truncated="true" total_chars="' + (limit + 1) + '">' + x(limit) + '\n'));
    assert.match(result, /agent_manage.*read.*id/);
  }
  assert.equal(parseCompletionReport('Status: done\n<expand-report/>').limit, 1500);
});

test('parallel notifications respect aggregate cap and send remaining envelopes on next lead turn', async (t) => {
  const batches = [];
  const { store, orch } = fixture(t, async ({ prompt }) => { batches.push(prompt); });
  store.updateOrchestrationConcurrency({ conductor: 5 });
  const parent = orch.bindLeadTab('parallel', adapterId);
  lead(orch, 'parallel', parent)(true);
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const id = await spawn(orch, parent, 'parallel-' + i);
    ids.push(id);
    orch.handleAdapterEvent({ type: 'text_delta', tabSessionId: id, delta: '<expand-report/>\n' + 'x'.repeat(4000) });
    done(orch, id);
  }
  done(orch, 'parallel');
  for (let i = 1; i <= 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(batches.length, i);
    assert.ok(batches[i - 1].length <= MAX_NOTIFICATION_BATCH_CHARS);
    done(orch, 'parallel');
  }
  for (const id of ids) assert.equal(batches.filter((batch) => batch.includes('<task-id>' + id + '</task-id>')).length, 1);
});

test('expanded report is available by read after reopening the daemon store', async (t) => {
  const { store, orch, make, dbPath } = fixture(t);
  const parent = orch.bindLeadTab('report-restart', adapterId);
  const id = await spawn(orch, parent, 'expanded-report');
  const report = 'Status: done\n' + 'x'.repeat(5000) + 'last line';
  orch.handleAdapterEvent({ type: 'text_delta', tabSessionId: id, delta: '<expand-report/>\n' + report });
  done(orch, id);
  orch.dispose();
  store.close();
  const reopened = createWorkflowStore(dbPath);
  const restarted = make(reopened);
  try {
    assert.equal(await restarted.mcpHandler.handleAgentTool(ctx(parent), { type: 'read', task_id: id }), report);
  } finally { restarted.dispose(); reopened.close(); }
});

test('runtime delivers baseline, delta and one post-compact reinjection to adapter', async (t) => {
  const received = [];
  globalThis.__captureLead = (req) => received.push(req);
  t.after(() => { delete globalThis.__captureLead; });
  const runtime = await createRuntime(() => {});
  t.after(() => runtime.dispose());
  const send = async (prompt, orchestrationMode = 'balanced') => {
    assert.deepEqual(await runtime.invoke('agent-agy:prompt.send', { tabSessionId: 'lead-runtime', cwd: process.cwd(), prompt, orchestrationMode }), { ok: true });
    return received.at(-1);
  };
  const first = await send('first');
  assert.equal(first.prompt, 'first');
  assert.match(first.systemPromptAppend, /작업 규칙.*위임 모드: Balanced/s);
  const changed = await send('second', 'swarm');
  assert.match(changed.systemPromptAppend, /작업 규칙.*위임 모드: Swarm/s);
  assert.match(changed.prompt, /modeRules.*위임 모드: Swarm.*second/s);
  assert.doesNotMatch(changed.prompt, /workflowRules|botPrompt|projectInstructions/);
  const compact = await send('/compact', 'swarm');
  assert.equal(compact.prompt, '/compact');
  const next = await send('third', 'swarm');
  assert.match(next.prompt, /workflowRules.*modeRules.*third/s);
  assert.equal((await send('fourth', 'swarm')).prompt, 'fourth');
  assert.equal(compact.systemPromptAppend, changed.systemPromptAppend);
  assert.equal(next.systemPromptAppend, changed.systemPromptAppend);
});
