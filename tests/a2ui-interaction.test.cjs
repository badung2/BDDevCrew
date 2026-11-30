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
  "export * from './src/shared/a2ui'; export * from './src/plugins/pane-chat/chatStore'; export {DEFAULT_WORKFLOW_RULES} from './src/shared/vendor/a2ui-direct-json-constants'; export * from './src/shared/a2uiUserPrompt'; export * from './electron/plugins/agent-claude/bridge'; export * from './electron/plugins/agent-agy/bridge'; export * from './electron/plugins/agent-codex/bridge';",
  resolveDir: root }, platform: 'node', format: 'cjs', bundle: true, external: ['electron','node-pty','@anthropic-ai/claude-agent-sdk','ws'], outfile: bundle });
const { Module } = require('node:module');
process.env.NODE_PATH = path.join(root,'node_modules')+(process.env.NODE_PATH ? path.delimiter+process.env.NODE_PATH : '');
Module._initPaths();
const { A2UI_USER_PROMPT, ClaudePluginBridge, AgyPluginBridge, CodexPluginBridge, A2UI_VERSION: version, A2UI_CATALOG_ID: catalogId, DEFAULT_WORKFLOW_RULES,
  parseA2uiFences, prepareA2uiPrompt, stripA2uiPromptPrefix, materializeA2uiAction, useChatSessionStore: store } = require(bundle);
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
  assert.equal(Buffer.byteLength(A2UI_USER_PROMPT,'utf8'),7909);
  assert.equal(require('node:crypto').createHash('sha256').update(A2UI_USER_PROMPT).digest('hex'),
    '1edbf6b9b0745b66f84f540f6294d79126c2503e516712a2acbac5c730a25a55');
  assert.ok(!outgoing.includes('Genkit A2UI response guidance'));
  assert.ok(outgoing.includes(DEFAULT_WORKFLOW_RULES));
  assert.ok(outgoing.endsWith('\n\n날씨 알려줘'));
  assert.equal(stripA2uiPromptPrefix(outgoing), '날씨 알려줘');
  assert.equal(stripA2uiPromptPrefix(outgoing.replace(/\r?\n/g,'\r\n')), '날씨 알려줘');
});

test('the two exact user examples both render and preserve row layout and array data bindings', () => {
  const cards = parseA2uiFences(A2UI_USER_PROMPT).filter(p=>p.type==='surface');
  assert.equal(cards.length,2);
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
