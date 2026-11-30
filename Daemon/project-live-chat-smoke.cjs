const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

test('a new project chat appears with its label and real adapter session ID while streaming', async () => {
  const root = path.join(__dirname, '..');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-project-chat-'));
  const bundle = path.join(directory, 'fixture.cjs');
  try {
    buildSync({
      stdin: {
        contents: [
          "export * from './src/workspaceTitle';",
          "export * from './src/shared/projectProtocol';",
          "export * from './src/plugins/sidebar-workspace/projectSessions';",
          "export { useChatSessionStore } from './src/plugins/pane-chat/chatStore';",
        ].join('\n'),
        resolveDir: root,
      },
      platform: 'node', format: 'cjs', bundle: true, outfile: bundle,
    });
    const {
      workspaceTabTitle, projectOwnerKey, projectSessionKey, projectForSession,
      projectSessionHistory, groupProjectSessions, useChatSessionStore: store,
    } = require(bundle);
    const host = 'fixture-server';
    const project = { id: 'etc', name: 'ETC', path: 'C:/work/ETC' };
    const nested = { id: 'nested', name: 'Nested', path: 'C:/work/ETC/sub' };
    const tab = { id: 'tab', paneType: 'chat', title: '새 채팅', state: {
      sessionId: 'local-tab-1', adapterId: 'agent-claude', cwd: 'C:/work/ETC/sub',
      externalSessionId: null, agyConversationId: null, projectLabel: project.name,
      projectOwnerKey: projectOwnerKey(host, project.id), model: 'claude-fixture', effort: 'low', mode: 'plan', source: 'new',
    } };
    const previousWindow = global.window;
    global.window = { deskKernel: { env: { workspaceHostId: host } } };
    try {
      let settle, rpcPayload;
      const reply = new Promise((resolve) => { settle = resolve; });
      const sid = tab.state.sessionId;
      store.getState().setCallbacks({
        invokeRpc: (_method, payload) => { rpcPayload = payload; return reply; },
        getPendingMessageMode: () => 'queue',
        getA2uiEnabled: () => false,
        updateTabTitleIfDefault: (_groupId, _tabId, prompt) => { if (tab.title === '새 채팅') tab.title = prompt; },
        updateTabStateBySession: (_sid, patch) => Object.assign(tab.state, patch),
        updateTabTitleBySession: (_sid, title) => { tab.title = title; },
        findTabBySessionId: (id) => id === sid ? { groupId: 'group', tabId: tab.id, state: tab.state } : null,
      });
      const projects = [project, nested];
      const history = (stored = [], activeHost = host, chat = tab) =>
        projectSessionHistory(projects, stored, [chat], store.getState().sentRequestsBySession, activeHost);
      assert.equal(workspaceTabTitle(tab), '새 채팅 - ETC');
      assert.equal(workspaceTabTitle({ ...tab, title: 'Already - ETC' }), 'Already - ETC');
      assert.equal(workspaceTabTitle({ ...tab, title: 'Neutral', state: {} }), 'Neutral');

      const sending = store.getState().sendPrompt('group', tab.id, tab.state, '반갑');
      assert.equal(rpcPayload.projectId, project.id);
      assert.equal(tab.title, '새 채팅', 'the first user prompt is not exposed as a title');
      assert.equal(workspaceTabTitle(tab), '새 채팅 - ETC');
      assert.equal(store.getState().runningSessions[sid], true);
      assert.equal(history().length, 0, 'local tab ID is not a provider session');
      store.getState().handleAgentEvent({
        type: 'session_init', tabSessionId: sid, adapterId: 'agent-claude',
        agyConversationId: 'fixture-claude-uuid', model: 'fixture-model',
      });
      assert.equal(store.getState().runningSessions[sid], true);
      store.getState().handleAgentEvent({ type: 'session_title', tabSessionId: sid, adapterId: 'agent-claude', title: '반갑' });
      assert.equal(workspaceTabTitle(tab), '새 채팅 - ETC', 'provider preview is not a generated Crew title');
      store.getState().handleAgentEvent({ type: 'session_title', tabSessionId: sid, adapterId: 'agent-claude', title: '기능 확인', crewGenerated: true });
      assert.equal(workspaceTabTitle(tab), '기능 확인 - ETC');
      const [live] = history();
      assert.equal(live.title, '기능 확인');
      assert.equal(live.conversationId, 'fixture-claude-uuid');
      assert.equal(live.projectId, project.id, 'registered explicit parent beats nested path');
      assert.equal(projectForSession(projects, live).id, project.id);
      assert.deepEqual(groupProjectSessions(projects, [live], {}, 10).get(project.id), [live]);
      assert.equal(history([], 'another-host').length, 0);
      assert.equal(history([], host, { ...tab, state: { ...tab.state, adapterId: 'agent-codex' } }).length, 0);
      const key = projectSessionKey(live.adapterId, live.conversationId);
      assert.equal(groupProjectSessions(projects, [live], { [key]: 'hidden' }, 10).size, 0);
      assert.equal(groupProjectSessions([{ ...project, showHidden: true }], [live], { [key]: 'hidden' }, 10).size, 1);
      assert.equal(groupProjectSessions(projects, [live], { [key]: 'removed' }, 10).size, 0);

      const settled = { ...live, title: 'Stored provider title', updatedAt: live.updatedAt + 3000, latestUserRequestAt: live.updatedAt - 1 };
      const newerUser = { ...live, conversationId: 'newer-user', updatedAt: live.updatedAt + 1, latestUserRequestAt: live.updatedAt + 1 };
      const collision = { ...settled, adapterId: 'agent-codex' };
      const combined = history([settled, newerUser, collision]);
      assert.equal(combined.length, 3, 'merge duplicate live Claude ID but retain a Codex ID collision');
      assert.equal(combined[0].title, settled.title);
      assert.equal(combined[0].latestUserRequestAt, live.updatedAt);
      assert.equal(groupProjectSessions(projects, combined, {}, 10).get(project.id)[0].conversationId, 'newer-user');
      settle({ ok: true });
      await sending;
      store.getState().handleAgentEvent({ type: 'done', tabSessionId: sid, adapterId: 'agent-claude' });
      assert.equal(history([settled]).length, 1);
      store.getState().cleanupSession(sid);
      assert.equal(history().length, 0);
      assert.equal(history([settled]).length, 1, 'provider record remains after closing its tab');
    } finally {
      if (previousWindow === undefined) delete global.window;
      else global.window = previousWindow;
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
