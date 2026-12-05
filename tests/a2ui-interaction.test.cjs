const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const root = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-a2ui-protocol-'));
const bundle = path.join(temp, 'test.cjs');
buildSync({ stdin: { contents:
  "export * from './src/shared/a2ui'; export * from './src/plugins/pane-chat/chatStore'; export * from './src/plugins/pane-chat/a2ui/activeMessage'; export {DEFAULT_WORKFLOW_RULES} from './src/shared/vendor/a2ui-direct-json-constants'; export * from './src/shared/a2uiUserPrompt'; export * from './electron/plugins/agent-claude/bridge'; export * from './electron/plugins/agent-agy/bridge'; export * from './electron/plugins/agent-codex/bridge';",
  resolveDir: root }, platform: 'node', format: 'cjs', bundle: true, external: ['electron','node-pty','@anthropic-ai/claude-agent-sdk','ws'], outfile: bundle });
const { Module } = require('node:module');
process.env.NODE_PATH = path.join(root,'node_modules')+(process.env.NODE_PATH ? path.delimiter+process.env.NODE_PATH : '');
Module._initPaths();
const { A2UI_USER_PROMPT, LEGACY_A2UI_USER_PROMPT, ClaudePluginBridge, AgyPluginBridge, CodexPluginBridge, A2UI_VERSION: version, A2UI_CATALOG_ID: catalogId, DEFAULT_WORKFLOW_RULES,
  parseA2uiFences, prepareA2uiPrompt, stripA2uiPromptPrefix, materializeA2uiAction, findActiveA2uiMessage, useChatSessionStore: store } = require(bundle);
fs.rmSync(temp, { recursive: true, force: true });
const wrap = (messages) => '<a2ui-json>' + JSON.stringify(messages) + '</a2ui-json>';
const surfaceId = 'weather';
const scene = [
  { version, createSurface: { surfaceId, catalogId } },
  { version, updateComponents: { surfaceId, components: [
    { id: 'root', component: 'Column', children: ['where', 'units', 'send'] },
    { id: 'where', component: 'TextField', label: 'City', value: { path: '/city' } },
    { id: 'units', component: 'ChoicePicker', label: 'Units', value: { path: '/units' }, options: [{ label: 'Celsius', value: 'C' }, { label: 'Fahrenheit', value: 'F' }] },
    { id: 'send', component: 'Button', child: 'text', action: { event: { name: 'weather_details', context: { city: { path: '/city' }, units: { path: '/units' }, mode: 'day' } } } },
    { id: 'text', component: 'Text', text: 'Show details' },
  ] } },
  { version, updateDataModel: { surfaceId, value: { city: 'Seoul', units: ['C'] } } },
];
const parsed = () => parseA2uiFences(wrap(scene))[0];

test('Exact user prompt leads the common opt-in prompt; official rules and visible transcript are preserved', () => {
  assert.deepEqual(prepareA2uiPrompt('날씨 알려줘', false), { prompt: '날씨 알려줘', a2uiEnabled: false });
  assert.deepEqual(prepareA2uiPrompt('/compact', true), { prompt: '/compact', a2uiEnabled: false });
  const outgoing = prepareA2uiPrompt('날씨 알려줘', true).prompt;
  assert.ok(outgoing.startsWith(A2UI_USER_PROMPT));
  assert.equal(outgoing.split(A2UI_USER_PROMPT).length,2);
  assert.match(A2UI_USER_PROMPT, /No Duplication/);
  assert.match(A2UI_USER_PROMPT, /최대 50개 노드/);
  assert.ok(!outgoing.includes('Genkit A2UI response guidance'));
  assert.ok(outgoing.includes(DEFAULT_WORKFLOW_RULES));
  assert.ok(outgoing.endsWith('\n\n날씨 알려줘'));
  assert.equal(stripA2uiPromptPrefix(outgoing), '날씨 알려줘');
  assert.equal(stripA2uiPromptPrefix(outgoing.replace(/\r?\n/g,'\r\n')), '날씨 알려줘');
});

test('the two exact user examples both render and preserve row layout and array data bindings', () => {
  const cards = parseA2uiFences(A2UI_USER_PROMPT).filter(p=>p.type==='surface');
  assert.equal(cards.length,3);
  assert.equal(cards[2].root.child.children[2].component,'Tabs');
  assert.equal(cards[0].data.get('/memory'),'5.3 / 11 GB');
  assert.equal(cards[0].root.child.children[2].justify,'spaceBetween');
  assert.equal(cards[0].root.child.children[3].children[0].event.name,'refresh_status');
  assert.equal(cards[1].root.children[1].child.align,'center');
  assert.equal(cards[1].data.get('/items/0/title'),'앱 소프트 리사이클');
  const action = materializeA2uiAction(cards[1].surfaceId,cards[1].root.children[2].child.children[1],cards[1].data);
  assert.equal(action.action.name,'select_option');
  assert.equal(action.action.context.id,'restore_pair');
  const malicious='```a2ui\n'+JSON.stringify({components:[{id:'root',component:'Card',child:'plain'},{id:'plain',component:'Text',text:{path:'/items/01/title'}}],data:{items:[{title:'one'}]}})+'\n```';
  assert.equal(parseA2uiFences(malicious)[0].type,'text');
});

test('provider-bound payload begins with verbatim custom prompt with mixed attachments; plain order preserved', () => {
  const input = '날씨 알려줘';
  const prompt = prepareA2uiPrompt(input,true).prompt;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'crew-a2ui-attachment-'));
  try{
    const image = path.join(tmp,'fixture.png');
    fs.writeFileSync(image,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKMAAAAAASUVORK5CYII=','base64'));
    const attachment = path.join(tmp,'notes.txt');
    const images = [image,attachment];
    const claude = ClaudePluginBridge.prototype.formatPrompt;
    const codex = CodexPluginBridge.prototype.buildUserInput;
    const agy = AgyPluginBridge.prototype.buildPromptBlocks;
    assert.ok(claude({prompt,images}).startsWith(A2UI_USER_PROMPT));
    assert.ok(claude({prompt,images}).includes(attachment));
    assert.ok(claude({prompt:input,images}).startsWith('[첨부 파일:'));
    assert.ok(codex({prompt,images})[0].text.startsWith(A2UI_USER_PROMPT));
    assert.equal(codex({prompt,images})[1].path,image);
    assert.equal(codex({prompt:input,images})[0].type,'localImage');
    assert.ok(agy(prompt,images)[0].text.startsWith(A2UI_USER_PROMPT));
    assert.equal(agy(prompt,images)[1].type,'image');
    assert.ok(agy(prompt,images)[0].text.includes(attachment));
    assert.equal(agy(input,images)[0].type,'image');
  } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
});

test('official card shares only declared local fields and rejects unsafe surfaces', () => {
  const card = parsed();
  assert.equal(card.type, 'surface');
  assert.equal(card.data.get('/city'), 'Seoul');
  const input = new Map(card.data);
  input.set('/city','Busan');
  input.set('/units',['F']);
  input.set('/unlisted','not transmitted');
  const send = card.root.children[2];
  const action = materializeA2uiAction(card.surfaceId, send, input);
  assert.deepEqual(JSON.parse(JSON.stringify(action.action.context)), { city: 'Busan', units:['F'], mode:'day' });
  assert.equal(action.version, version);
  assert.equal(action.action.surfaceId, surfaceId);
  assert.equal(action.action.sourceComponentId, 'send');
  assert.ok(Number.isFinite(Date.parse(action.action.timestamp)));
  const bad = [
    (s) => s[0].createSurface.catalogId = 'https://invalid.test/catalog',
    (s) => s[0].createSurface.sendDataModel = true,
    (s) => s[1].updateComponents.surfaceId = 'different',
    (s) => s[1].updateComponents.components[1].value.path = '/constructor/key',
    (s) => s[1].updateComponents.components[3].action = { functionCall: 'exec', arguments: { command: 'echo fixture' } },
    (s) => s[1].updateComponents.components[3].action.event.context = { path: { path: 'C:/host/file' } },
    (s) => s[1].updateComponents.components[3].action.event.context = JSON.parse('{"__proto__":"malicious"}'),
    (s) => s[1].updateComponents.components[3].action.event.name = 'https://invalid.test/',
    (s) => s[1].updateComponents.components[4].text = { call: 'runShell' },
    (s) => s[1].updateComponents.components[4].component = 'Image',
    (s) => s[2].updateDataModel.value = JSON.parse('{"__proto__":"malicious"}'),
  ];
  for (const mutate of bad) {
    const mock = structuredClone(scene);
    mutate(mock);
    const [result] = parseA2uiFences(wrap(mock));
    assert.equal(result.type, 'text', mutate.toString());
    assert.equal(result.verbatim,true);
  }
  const legacy = structuredClone(scene.slice(0,2));
  legacy[1].updateComponents.components = [
    { id:'root', component:'Button', child:'layout' },
    { id:'layout', component:'Column', children:['label'] },
    { id:'label', component:'Text', text:'Legacy inert' },
  ];
  const [old] = parseA2uiFences('```a2ui\n'+legacy.map(x=>JSON.stringify(x)).join('\n')+'\n```');
  assert.equal(old.type, 'surface');
  assert.equal(materializeA2uiAction(old.surfaceId,old.root,old.data), null);
});

test('all shipped harnesses use the original conversation and actual prompted setting; stale and busy routes reject', async () => {
  const hostId = 'fixture-host';
  global.window = { deskKernel: { env: { workspaceHostId: hostId } } };
  let sequence = 0;
  for (const adapterId of ['agent-agy','agent-claude','agent-codex']) {
    const sid = 'a2ui-'+adapterId;
    const ext = 'original-'+adapterId;
    const chat = { groupId:'project', tabId:'chat', state:{ sessionId:sid, adapterId, externalSessionId: ext, cwd:'C:/fixture', mode:'strict' } };
    let enabled = false;
    const rpc = [];
    store.getState().setCallbacks({
      invokeRpc(method, payload) { rpc.push({ method,payload }); return Promise.resolve({ ok:true }); },
      findTabBySessionId: (id) => id === sid ? chat : null,
      getPendingMessageMode: () => 'queue',
      getA2uiEnabled: () => enabled,
      updateTabTitleIfDefault: () => {},
      updateTabTitleBySession: () => {},
      updateTabStateBySession: () => {},
    });
    for (enabled of [false, true]) {
      store.getState().cleanupSession(sid);
      const message = { id:'answer-'+ ++sequence, role:'assistant', text:wrap(scene), createdAt:Date.now(), streaming:false };
      store.getState().hydrateSession(sid,[message]);
      const origin = { sessionId:sid, messageId:message.id, adapterId, externalSessionId:ext, hostId };
      const card = parsed();
      const localData = new Map(card.data);
      const city = adapterId + (enabled ? '-on' : '-off');
      localData.set('/city',city);
      const action = materializeA2uiAction(card.surfaceId, card.root.children[2], localData);
      assert.equal(card.data.get('/city'),'Seoul','same-key surfaces never share edits');
      const before = rpc.length;
      await store.getState().sendA2uiAction({ ...origin, hostId:'wrong-host' },action);
      await store.getState().sendA2uiAction({ ...origin, externalSessionId:'new-conversation' },action);
      await store.getState().sendA2uiAction({ ...origin, adapterId:'other-adapter' },action);
      await store.getState().sendA2uiAction({ ...origin, messageId:'wrong-answer' },action);
      assert.equal(rpc.length,before);
      await store.getState().sendA2uiAction(origin,action);
      assert.equal(rpc.length,before+1);
      assert.equal(rpc.at(-1).method,adapterId+':prompt.send');
      assert.equal(rpc.at(-1).payload.externalSessionId,ext);
      assert.equal(rpc.at(-1).payload.tabSessionId,sid);
      assert.equal(rpc.at(-1).payload.mode,'strict');
      const {prompt}=rpc.at(-1).payload;
      assert.equal(prompt.startsWith(A2UI_USER_PROMPT),enabled);
      const text = stripA2uiPromptPrefix(prompt);
      assert.deepEqual(JSON.parse(text.split('\n').at(-1)),JSON.parse(JSON.stringify(action)));
      assert.equal(JSON.parse(text.split('\n').at(-1)).action.context.city,city);
      await store.getState().sendA2uiAction(origin,action);
      assert.equal(rpc.length,before+1,'no duplicate and no cancellation on busy session');
      assert.equal(store.getState().queuedPromptsBySession[sid],undefined);
      store.getState().handleAgentEvent({ type:'done', adapterId, tabSessionId:sid });
      await store.getState().sendA2uiAction(origin,action);
      assert.equal(rpc.length,before+1,'older answer cannot send');
    }
    store.getState().cleanupSession(sid);
  }
  delete global.window;
});

test('subagent task-notification reports do not deactivate pending A2UI card actions', async () => {
  const hostId = 'fixture-host';
  global.window = { deskKernel: { env: { workspaceHostId: hostId } } };
  const sid = 'a2ui-subagent-report';
  const adapterId = 'agent-agy';
  const ext = 'conv-subagent-report';
  const chat = { groupId: 'project', tabId: 'chat', state: { sessionId: sid, adapterId, externalSessionId: ext, cwd: 'C:/fixture', mode: 'strict' } };
  const rpc = [];
  store.getState().setCallbacks({
    invokeRpc(method, payload) { rpc.push({ method, payload }); return Promise.resolve({ ok: true }); },
    findTabBySessionId: (id) => (id === sid ? chat : null),
    getPendingMessageMode: () => 'queue',
    getA2uiEnabled: () => true,
    updateTabTitleIfDefault: () => {},
    updateTabTitleBySession: () => {},
    updateTabStateBySession: () => {},
  });

  const notif = '<task-notification>\n<task-id>sub-1</task-id>\n<tag>explore-d324</tag>\n<agent>explore</agent>\n<status>done</status>\n<result>done</result>\n</task-notification>';
  const a1 = { id: 'a1', role: 'assistant', text: wrap(scene), createdAt: 1000, streaming: false };
  const n1 = { id: 'n1', role: 'user', text: notif, createdAt: 1100 };
  const a2Text = { id: 'a2-text', role: 'assistant', text: '서브에이전트 보고를 확인했습니다. 승인 대기 중입니다.', createdAt: 1200, streaming: false };
  const a2Streaming = { id: 'a2-stream', role: 'assistant', text: '', createdAt: 1200, streaming: true };
  const a2NewCard = { id: 'a2-card', role: 'assistant', text: wrap(scene), createdAt: 1200, streaming: false };
  const u2 = { id: 'u2', role: 'user', text: '직접 텍스트로 답변함', createdAt: 1300 };

  // 1) A1 -> N1 (서브에이전트 보고만 도착)
  assert.equal(findActiveA2uiMessage([a1, n1])?.message.id, 'a1');
  // 2) A1 -> N1 -> A2 (깨어나서 텍스트 전용 응답 완료)
  assert.equal(findActiveA2uiMessage([a1, n1, a2Text])?.message.id, 'a1');
  // 3) A1 -> N1 -> A2 (스트리밍 중이면 비활성)
  assert.equal(findActiveA2uiMessage([a1, n1, a2Streaming]), null);
  // 4) A1 -> N1 -> A2 (새 A2UI 카드 제시 시 A2가 활성)
  assert.equal(findActiveA2uiMessage([a1, n1, a2NewCard])?.message.id, 'a2-card');
  // 5) A1 -> N1 -> U2 (사용자가 실제 응답을 보낸 경우 비활성)
  assert.equal(findActiveA2uiMessage([a1, n1, u2]), null);
  assert.equal(findActiveA2uiMessage([a1, n1, u2, a2Text]), null);

  // 6) store.sendA2uiAction도 서브에이전트 보고 및 텍스트 응답 이후 A1 액션 전송을 허용
  store.getState().cleanupSession(sid);
  store.getState().hydrateSession(sid, [a1, n1, a2Text]);
  const card = parsed();
  const action = materializeA2uiAction(card.surfaceId, card.root.children[2], card.data);
  const origin = { sessionId: sid, messageId: 'a1', adapterId, externalSessionId: ext, hostId };
  await store.getState().sendA2uiAction(origin, action);
  assert.equal(rpc.length, 1, 'pending A2UI card remains clickable after subagent report');

  // 전송 완료 후(사용자 액션이 기록된 뒤)에는 이전 A1 재전송이 거부되어야 함
  store.getState().handleAgentEvent({ type: 'done', adapterId, tabSessionId: sid });
  await store.getState().sendA2uiAction(origin, action);
  assert.equal(rpc.length, 1, 'card deactivates once user submits an action');

  // 7) 사용자가 직접 <task-notification> 텍스트를 보낸 경우 이전 카드가 재활성화되면 안 됨 (병합 후에도 유지)
  store.getState().cleanupSession(sid);
  store.getState().hydrateSession(sid, [a1]);
  await store.getState().sendPrompt('project', 'chat', chat.state, notif);
  store.getState().handleAgentEvent({ type: 'text', adapterId, tabSessionId: sid, text: '직접 입력 확인' });
  store.getState().handleAgentEvent({ type: 'done', adapterId, tabSessionId: sid });
  const afterDirect = store.getState().messagesBySession[sid];
  assert.equal(findActiveA2uiMessage(afterDirect), null, 'direct user prompt with notification markup deactivates previous card');
  // 원격 히스토리와 병합되어도 직접 입력 출처(taskNotification: false)가 유지되어야 함
  const savedCopy = afterDirect.map(({ taskNotification: _drop, ...rest }) => rest);
  store.getState().reconcileRemoteSession(sid, savedCopy, undefined, false);
  assert.equal(findActiveA2uiMessage(store.getState().messagesBySession[sid]), null, 'reconciled direct user prompt still deactivates previous card');
  const rpcBeforeDirect = rpc.length;
  await store.getState().sendA2uiAction(origin, action);
  assert.equal(rpc.length, rpcBeforeDirect, 'sendA2uiAction rejects after direct user prompt');

  // 8) 실제 서브에이전트 보고 본문에 </task-notification>이 인용되어 있어도 실시간·복원 경로 모두 카드 활성 유지
  const quotedNotif = '<task-notification>\n<task-id>sub-2</task-id>\n<tag>reviewer-1</tag>\n<agent>reviewer</agent>\n<status>done</status>\n<result>파서가 </task-notification> 인용 태그에서 닫히지 않아야 합니다.</result>\n</task-notification>';
  store.getState().cleanupSession(sid);
  store.getState().hydrateSession(sid, [a1]);
  store.getState().handleAgentEvent({ type: 'task_notification', adapterId, tabSessionId: sid, id: 'n-quoted', text: quotedNotif, createdAt: 1500 });
  assert.equal(findActiveA2uiMessage(store.getState().messagesBySession[sid])?.message.id, 'a1', 'live report with quoted closing tag keeps card active');
  // 복원 경로(taskNotification 미지정)에서도 정상 파싱되어야 함
  assert.equal(findActiveA2uiMessage([a1, { id: 'n-quoted-restored', role: 'user', text: quotedNotif, createdAt: 1500 }])?.message.id, 'a1', 'restored report with quoted closing tag keeps card active');
  // 빈 <task-notification></task-notification>은 복원 경로에서도 보고로 오인되지 않아야 함
  assert.equal(findActiveA2uiMessage([a1, { id: 'u-empty-tag', role: 'user', text: '<task-notification></task-notification>', createdAt: 1500 }]), null);
  // 로컬 상태 없이 원격 기록만 복원된 경우에도 필수 메타 태그가 없는 부분 태그는 보고로 오인되지 않아야 함
  store.getState().cleanupSession(sid);
  store.getState().hydrateSession(sid, [a1, { id: 'u-partial-restored', role: 'user', text: '<task-notification><status>done</status></task-notification>', createdAt: 1500 }, a2Text]);
  assert.equal(findActiveA2uiMessage(store.getState().messagesBySession[sid]), null);
  const rpcBeforePartial = rpc.length;
  await store.getState().sendA2uiAction(origin, action);
  assert.equal(rpc.length, rpcBeforePartial, 'partial notification markup after cold restore rejects sendA2uiAction');

  store.getState().cleanupSession(sid);
  delete global.window;
});

 test('Text renders safe inline markup and local links without HTML injection', () => {
  const result = buildSync({ stdin: { contents: "export { default } from './src/plugins/pane-chat/a2ui/InteractiveSurface'", resolveDir: root }, platform: 'node', format: 'cjs', bundle: true, external: ['react', 'react-dom'], write: false });
  const Module = require('node:module');
  const m = new Module(path.join(root, 'surface-test.cjs'), module);
  m.filename = path.join(root, 'surface-test.cjs');
  m.paths = module.paths;
  m._compile(result.outputFiles[0].text, m.filename);
  const React = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const text = '**bold** \u0060code\u0060\n[파일](file:///C:/test.ts#L2-L3) [bad](javascript:alert) <img src=x>';
  const html = renderToStaticMarkup(React.createElement(m.exports.default, { surface: { data: new Map(), root: { id:'root', component:'Card', child: { id:'text', component:'Text', text } } } }));
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<code[^>]*>code<\/code>/);
  assert.match(html, /data-local-file="C:\/test.ts"/);
  assert.match(html, /data-local-lines="2-3"/);
  assert.doesNotMatch(html, /href="javascript:|<img/);
  assert.match(html, /&lt;img/);
});

 test('pre-upgrade saved prompt strips exactly without affecting ordinary text', () => {
  const current = prepareA2uiPrompt('saved message', true).prompt;
  const legacy = current.replace(A2UI_USER_PROMPT, LEGACY_A2UI_USER_PROMPT).replace(
    /- 최종 결과 보고\(Goal 완료\)·선택지·승인 요청은 상단 텍스트[^\n]+\n- 일반 요약 카드는 8~25개 노드[^\n]+/,
    '- 출력 순서 필수: 설명·분석·결과 보고 텍스트를 먼저 모두 작성한 뒤, 응답의 맨 마지막에 A2UI 블록을 출력하라. A2UI 블록 뒤에 본문 보고를 이어 쓰지 마라.'
  );
  assert.equal(stripA2uiPromptPrefix(legacy), 'saved message');
  assert.equal(stripA2uiPromptPrefix(legacy.replace(/\r?\n/g, '\r\n')), 'saved message');
  assert.equal(stripA2uiPromptPrefix('ordinary text'), 'ordinary text');
});

test('inline and pinned file links invoke the same artifact and local shell routes; unsafe URLs stay inert', async () => {
  const result = buildSync({ stdin: { contents: [
    "export { AssistantTurnView } from './src/plugins/pane-chat/AssistantTurnView';",
    "export { PinnedA2uiDock } from './src/plugins/pane-chat/a2ui/Answer';",
    "export { useLayoutStore, useSlotRegistry } from './src/kernel/client';",
  ].join(' '), resolveDir: root }, platform: 'node', format: 'cjs', bundle: true,
  jsx: 'automatic', external: ['react', 'react-dom'], write: false });
  const React = require('react');
  const { renderToPipeableStream } = require('react-dom/server');
  const { Writable } = require('node:stream');
  const m = new Module(path.join(root, 'link-routing-test.cjs'), module);
  m.filename = path.join(root, 'link-routing-test.cjs');
  m.paths = module.paths;
  const runtime = require('react/jsx-runtime');
  const anchors = [];
  const cardHandlers = [];
  const observe = (create) => (type, props, key) => {
    if (type === 'a') anchors.push(props);
    if (type === 'section' && props['aria-label'] === 'A2UI 응답') cardHandlers.push(props.onClick);
    return create(type, props, key);
  };
  const observedRuntime = { ...runtime, jsx: observe(runtime.jsx), jsxs: observe(runtime.jsxs) };
  m.require = (id) => id === 'react/jsx-runtime' ? observedRuntime : require(id);
  m._compile(result.outputFiles[0].text, m.filename);
  const { AssistantTurnView, PinnedA2uiDock, useLayoutStore, useSlotRegistry } = m.exports;
  const text = '[파일](file:///C:/my%20project/file.ts#L2-L3) [bad-js](javascript:alert) [bad-data](data:text/html,bad)';
  const answer = wrap([scene[0], { version, updateComponents: { surfaceId, components: [
    { id: 'root', component: 'Card', child: 'text' }, { id: 'text', component: 'Text', text },
  ] } }]);
  const message = { id: 'message', role: 'assistant', createdAt: 1, text: answer };
  const views = [
    React.createElement(AssistantTurnView, { message, transcriptView: 'normal', groupId: 'chat' }),
    React.createElement(PinnedA2uiDock, { groupId: 'chat', surfaces: parseA2uiFences(answer), onUnpin() {} }),
  ];
  const rpc = [];
  const splits = [];
  const oldWindow = global.window;
  const env = {};
  global.window = { deskKernel: { env, rpc: { invoke(...args) { rpc.push(args); } } } };
  useLayoutStore.setState({ groups: { chat: { tabs: [] } }, splitGroup: (...args) => splits.push(args) });
  try {
    for (const view of views) {
      anchors.length = cardHandlers.length = 0;
      // Wait for the real lazy surface, then invoke its rendered event prop with a DOM-shaped target.
      await new Promise((resolve, reject) => {
        const sink = new Writable({ write(_chunk, _encoding, done) { done(); } });
        sink.on('finish', resolve).on('error', reject);
        const stream = renderToPipeableStream(view, { onAllReady() { stream.pipe(sink); }, onError: reject });
      });
      assert.equal(cardHandlers.length, 1);
      assert.equal(anchors.length, 1, 'javascript: and data: must not render as anchors');
      assert.equal(anchors[0].href, '#local-file');
      const click = (attrs) => {
        const intercepted = [];
        cardHandlers[0]({
          target: { closest: (selector) => selector === 'a' ? { getAttribute: (name) => attrs[name] ?? null } : null },
          preventDefault: () => intercepted.push('preventDefault'),
          stopPropagation: () => intercepted.push('stopPropagation'),
        });
        return intercepted;
      };
      rpc.length = splits.length = 0;
      useSlotRegistry.setState({ paneTypes: { artifact: {} } });
      assert.deepEqual(click(anchors[0]), ['preventDefault', 'stopPropagation']);
      assert.equal(splits.length, 1);
      const [groupId, direction, pane, payload, side] = splits[0];
      assert.deepEqual([groupId, direction, pane, side], ['chat', 'h', 'artifact', 'after']);
      const { filePath, lineStart, lineEnd } = payload;
      assert.deepEqual({ filePath, lineStart, lineEnd }, { filePath: 'C:/my project/file.ts', lineStart: 2, lineEnd: 3 });
      assert.deepEqual(rpc, []);

      useSlotRegistry.setState({ paneTypes: {} });
      assert.deepEqual(click(anchors[0]), ['preventDefault', 'stopPropagation']);
      assert.deepEqual(rpc, [['kernel:shell:open-path', { targetPath: 'C:/my project/file.ts' }]]);
      rpc.length = 0;
      for (const href of ['javascript:alert', 'data:text/html,bad']) {
        assert.deepEqual(click({ ...anchors[0], href }), []);
      }
      assert.deepEqual(rpc, []);
      assert.equal(splits.length, 1);
    }
  } finally {
    if (oldWindow === undefined) delete global.window;
    else global.window = oldWindow;
  }
});
