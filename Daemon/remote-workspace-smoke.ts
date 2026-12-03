import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { installRemoteWorkspace, WORKSPACE_METHODS } from './remoteWorkspace';
import { serverPreview, validatePreviewUrl } from './hostTools';
import { createTurnInventory } from './turnInventory';
import { mergeRemoteHistory } from '../src/plugins/pane-chat/remoteHistory';
import type { Handler } from './runtime';

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-workspace-'));
  try {
    const handlers = new Map<string, Handler>();
    const events: string[] = [];
    const caller = { webContentsId: -1, connectionId: 'test', clientId: 'test', trustedLocal: true };
    installRemoteWorkspace(handlers, (topic) => events.push(topic), profile);
    const get = () => handlers.get(WORKSPACE_METHODS[0])!(null, caller) as any;
    const put = (request: unknown) => handlers.get(WORKSPACE_METHODS[1])!(request, caller) as any;
    const before = get();
    assert.equal(before.workspace, null);
    const workspace = {
      schemaVersion: 4,
      layout: { type: 'split', id: 'split-one', dir: 'h', ratio: 0.7, a: { type: 'leaf', groupId: 'chat' }, b: { type: 'leaf', groupId: 'term' } },
      groups: {
        chat: { id: 'chat', activeTabId: 'tab-chat', tabs: [
          { id: 'tab-chat', paneType: 'chat', ownerPluginId: 'pane-chat', title: '채팅', color: 'blue',
            state: { sessionId: 'session-a', externalSessionId: 'harness-a', source: 'cli', projectId: 'project-a', projectOwnerKey: 'client-alias', initialPrompt: 'client draft' } },
          { id: 'tab-browser', paneType: 'webview', ownerPluginId: 'pane-webview', title: 'Secret from page', state: { url: 'http://localhost:5173/tests?private=yes#private', partition: 'client' } },
        ] },
        term: { id: 'term', activeTabId: 'tab-term', tabs: [
          { id: 'tab-term', paneType: 'terminal', ownerPluginId: 'pane-terminal', title: '터미널', state: { terminalId: 'pty-a', cwd: 'C:\\work', shellId: 'pwsh' } },
        ] },
      },
      focusedGroupId: 'term',
      sidebarOpen: false,
    };
    const saved = put({ base: before.revision, workspace });
    assert.equal(saved.accepted, true);
    assert.notEqual(saved.revision, before.revision);
    assert.equal(saved.workspace.layout.ratio, 0.5);
    assert.equal(saved.workspace.sidebarOpen, true);
    assert.deepEqual(saved.workspace.groups.chat.tabs[0].state,
      { sessionId: 'session-a', externalSessionId: 'harness-a', source: 'cli', projectId: 'project-a' });
    assert.equal(saved.workspace.groups.chat.tabs[0].color, undefined);
    assert.deepEqual(saved.workspace.groups.chat.tabs[1].state, { url: 'http://localhost:5173/tests' });
    assert.equal(saved.workspace.groups.chat.tabs[1].title, '웹사이트');
    assert.equal(saved.workspace.groups.term.tabs[0].state.shellId, 'pwsh');
    assert.equal(put({ base: before.revision, workspace: null }).accepted, false);
    assert.equal(put({ base: saved.revision, workspace }).revision, saved.revision);
    assert.deepEqual(events, ['workspace:remote-changed']);
    assert.throws(() => put({ base: saved.revision, workspace: { ...workspace, layout: { type: 'leaf', groupId: 'chat' } } }), /그룹/);
    installRemoteWorkspace(handlers, () => {}, profile);
    assert.notEqual(get().revision, saved.revision);
    assert.equal(get().workspace.groups.chat.tabs[0].state.sessionId, 'session-a');

    const publish: unknown[][] = [];
    const turns = createTurnInventory((...args) => publish.push(args));
    await turns.invoke(() => ({ ok: true }), 'agent-claude', { tabSessionId: 'new-turn' }, caller);
    assert.equal(turns.list()[0].tabSessionId, 'new-turn');
    turns.emit('agent:event', { type: 'session_init', tabSessionId: 'new-turn', agyConversationId: 'saved-turn' });
    assert.equal(turns.list()[0].conversationId, 'saved-turn');
    await assert.rejects(turns.invoke(() => { throw Error('not started'); }, 'agent-claude', { tabSessionId: 'failed' }, caller));
    assert.equal(turns.list().length, 1);
    turns.emit('agent:event', { type: 'done', tabSessionId: 'new-turn' });
    assert.equal(turns.list().length, 0);
    assert.equal(publish.length, 2);

    const fromHost = { id: 'server-first', role: 'user' as const, createdAt: 100_000, text: 'same' };
    const fromLocal = { id: 'local-first', role: 'user' as const, createdAt: 100_100, text: 'same', images: ['c:/attached'] };
    const onHostLater = { id: 'server-answer', role: 'assistant' as const, createdAt: 101_000, text: 'missed' };
    const optimistic = { id: 'local-next', role: 'user' as const, createdAt: 110_000, text: 'unsaved' };
    const merged = mergeRemoteHistory([fromLocal, optimistic], [fromHost, onHostLater]);
    assert.deepEqual(merged.map((message) => message.text), ['same', 'missed', 'unsaved']);
    assert.deepEqual(merged[0].images, fromLocal.images);
    assert.deepEqual(mergeRemoteHistory([optimistic], []), [optimistic]);
    const savedTurn = { ...onHostLater, providerTurnId: 'codex-turn-1', text: '<title>Heading</title>\n\nAnswer' };
    const streamedTurn = { ...savedTurn, id: 'local-answer', createdAt: savedTurn.createdAt + 1, text: 'Answer' };
    assert.deepEqual(mergeRemoteHistory([fromLocal, streamedTurn], [fromHost, savedTurn]).map((message) => message.id),
      [fromHost.id, savedTurn.id]);
    const nextTurn = { ...streamedTurn, providerTurnId: 'codex-turn-2', text: savedTurn.text };
    assert.deepEqual(mergeRemoteHistory([fromLocal, nextTurn], [fromHost, savedTurn]).map((message) => message.id),
      [fromHost.id, savedTurn.id, nextTurn.id]);
    const liveStream = { id: 'local-live', role: 'assistant' as const, createdAt: 102_000, text: 'streaming once', streaming: true };
    const remoteInProgress = { id: 'turn-live', providerTurnId: 'codex-live', role: 'assistant' as const, createdAt: 101_900, text: 'streaming once', streaming: true };
    const mergedLive = mergeRemoteHistory([fromLocal, liveStream], [fromHost, remoteInProgress]);
    assert.equal(mergedLive.length, 2);
    assert.equal(mergedLive[1].streaming, true);
    assert.equal(mergedLive[1].text, 'streaming once');

    const test = http.createServer((req, res) => {
      if (req.url === '/redirect') { res.writeHead(302, { Location: '/ok' }); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(req.url === '/large' ? 'x'.repeat(270_000) : '<h1>server</h1>');
    });
    await new Promise<void>((resolve, reject) => {
      test.once('error', reject);
      test.listen(0, '127.0.0.1', resolve);
    });
    try {
      const port = (test.address() as { port: number }).port;
      process.env.BDDEVCREW_PREVIEW_PORTS = String(port);
      const base = 'http://localhost:' + port;
      assert.deepEqual(await serverPreview(base + '/ok'), { kind: 'html', body: '<h1>server</h1>' });
      await assert.rejects(serverPreview(base + '/redirect'));
      await assert.rejects(serverPreview(base + '/large'));
      for (const invalid of [
        'https://localhost:' + port, 'http://example.com:' + port, 'http://127.1:' + port,
        'http://0.0.0.0:' + port, 'http://localhost:' + port + '?token=secret', 'http://localhost:80',
        'http://localhost:' + port + '/#fragment', 'http://localhost:' + port + '@example.com/',
      ]) assert.throws(() => validatePreviewUrl(invalid), invalid);
    } finally { await new Promise<void>((resolve) => test.close(() => resolve())); }

    console.log('remote workspace revision, restart, host IDs, turn inventory, history merge and constrained preview: PASS');
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
