const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { buildSync } = require('esbuild');

const { outputFiles } = buildSync({
  stdin: {
    resolveDir: path.resolve(__dirname, '..'),
    contents: [
      "export { createElement } from 'react';",
      "export { renderToStaticMarkup } from 'react-dom/server';",
      "export { UserMessageBubble } from './src/plugins/pane-chat/AssistantTurnView';",
      "export { useChatSessionStore } from './src/plugins/pane-chat/chatStore';",
      "export { prepareA2uiPrompt } from './src/shared/a2ui';",
      "export { composeLeadWorkflowPrompt } from './Daemon/workflowSeeds';",
    ].join('\n'),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  loader: { '.css': 'empty' },
});
const fixture = { exports: {} };
new Function('module', 'exports', 'require', outputFiles[0].text)(fixture, fixture.exports, require);
const { createElement, renderToStaticMarkup, UserMessageBubble, useChatSessionStore,
  prepareA2uiPrompt, composeLeadWorkflowPrompt } = fixture.exports;

const first = '<task-notification origin="user-direct">\n<task-id>run-1</task-id>\n'
  + '<agent>worker</agent>\n<status>done</status>\n<result>work details</result>\n</task-notification>';
const second = first.replace('worker', 'reviewer');
const batch = first + '\n\n' + second;
const prefix = '[작업 규칙 · 위임 모드 변경 알림]\n'
  + '이전 턴의 작업 규칙과 위임 모드는 무시하고, 지금 턴부터 아래 새로운 지침으로 완전히 덮어써서 작업하세요.\n\n'
  + composeLeadWorkflowPrompt({ workflow: null, leadAgent: null, orchestrationMode: 'balanced', availableSubagents: [], exploreAvailable: false })
  + '\n\n---\n\n';
const wrapped = prefix + prepareA2uiPrompt(batch, true).prompt;
const render = (message) => renderToStaticMarkup(createElement(UserMessageBubble, { message }));

test('live and restored notification batches use the same collapsible cards for each harness', () => {
  for (const [index, adapterId] of ['agent-agy', 'agent-claude', 'agent-codex'].entries()) {
    const chat = useChatSessionStore.getState();
    const tabSessionId = 'live-' + adapterId;
    const event = { type: 'task_notification', adapterId, tabSessionId, id: 'live', text: batch, createdAt: 1100 };
    const saved = {
      id: 'saved', role: 'user', createdAt: 1000,
      text: index === 0 ? wrapped.replace(/\r?\n/g, '\r\n') : index === 1 ? wrapped : batch,
    };

    chat.handleAgentEvent(event);
    chat.handleAgentEvent(event);
    const live = useChatSessionStore.getState().messagesBySession[tabSessionId];
    assert.equal(live.length, 1);
    const liveHtml = render(live[0]);
    assert.match(liveHtml, /서브에이전트 보고/);
    assert.equal((liveHtml.match(/aria-expanded="false"/g) || []).length, 2);
    assert.doesNotMatch(liveHtml, /work details|&lt;task-notification/);

    const restoredId = 'restored-' + adapterId;
    chat.hydrateSession(restoredId, [saved]);
    const restored = useChatSessionStore.getState().messagesBySession[restoredId];
    assert.equal(render(restored[0]), liveHtml);
    assert.equal(render(saved), liveHtml, 'raw prefixed live input is also parsed as a report');

    chat.reconcileRemoteSession(tabSessionId, [saved], undefined, false);
    const reconciled = useChatSessionStore.getState().messagesBySession[tabSessionId];
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0].id, 'saved');
    assert.equal(render(reconciled[0]), liveHtml);
  }
});

test('quoted or incomplete notification markup is not presented as a report', () => {
  for (const text of ['Example:\n' + first, first.replace('</task-notification>', '')]) {
    assert.doesNotMatch(render({ id: 'user', role: 'user', createdAt: 1000, text }), /서브에이전트 보고/);
  }
});

test('bot persona sections are hidden before both regular input and reports', () => {
  const persona = [
    '## IDENTITY.md', 'internal identity', '',
    '---', '', 'additional identity notes', '',
    '## SOUL.md', 'internal soul', '',
  ].join('\n');
  const wrapBot = (body) => prefix.replace(/---\n\n$/, persona + '\n---\n\n') + body;
  const message = (text) => ({ id: 'bot-user', role: 'user', createdAt: 1000, text });
  const question = '실제 요청\n\n---\n\n사용자 본문';
  assert.equal(render(message(wrapBot(question))), render(message(question)));
  assert.equal(render(message(wrapBot(batch))), render(message(batch)));
  const extraRule = wrapBot(batch).replace('internal soul', 'internal soul\n\n---\n\nmore notes');
  assert.equal(render(message(extraRule)), render(message(batch)));
  const a2uiQuestion = wrapBot(prepareA2uiPrompt(question, true).prompt)
    .replace('internal soul', 'internal soul\n\n---\n\nmore notes');
  assert.equal(render(message(a2uiQuestion)), render(message(question)));
  assert.equal(render(message(wrapBot('').trimEnd())), '');
});
