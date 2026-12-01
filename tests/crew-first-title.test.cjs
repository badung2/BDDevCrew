const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const root = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-title-fixture-'));
const bundle = path.join(temp, 'fixture.cjs');
buildSync({ stdin: { contents: [
  "export * from './src/shared/a2ui';",
  "export * from './src/shared/a2uiUserPrompt';",
  "export * from './src/shared/crewTitle';",
  "export * from './src/plugins/pane-chat/chatStore';",
  "export * from './Daemon/turnInventory';",
].join('\n'), resolveDir: root }, platform:'node', format:'cjs', bundle:true, outfile:bundle });
const { A2UI_USER_PROMPT, CREW_TITLE_DIRECTIVE: directive, useChatSessionStore: store, createTurnInventory,
  prepareA2uiPrompt, stripA2uiPromptPrefix, prependCrewTitleDirective, hideCrewTitleInHistory, hasRecordedCrewQuestion, readLeadingCrewTitle } = require(bundle);
fs.rmSync(temp, {recursive:true, force:true});

test('first outbound request is byte-exact above the real question; partial valid title stays out of live chat', async () => {
  global.window = { deskKernel: { env: { workspaceHostId:'test-host' } } };
  for (const [i,adapterId] of ['agent-agy','agent-claude','agent-codex'].entries()) {
    const enabled = i !== 1;
    const sid = 'crew-'+adapterId;
    const ext = 'provider-'+adapterId;
    const title = '파일 경로 설정 확인';
    const question = '이 앱의 파일 경로 알려줘';
    const chat = { groupId:'g', tabId:'t', state:{ source:'new', sessionId:sid, adapterId, externalSessionId:null, agyConversationId:null } };
    let display = '새 채팅';
    let wire, calls = 0;
    const records=[];
    const visible=[];
    const inventory = createTurnInventory((topic,event) => {
      assert.equal(topic,'agent:event');
      visible.push(event);
      store.getState().handleAgentEvent(event);
    },(a,c,t)=>records.push([a,c,t]));
    const emit = (extra) => inventory.emit('agent:event',{adapterId,tabSessionId:sid,...extra});
    store.getState().setCallbacks({
      invokeRpc: (method, req) => {
        wire = req;
        calls++;
        assert.equal(method,adapterId+':prompt.send');
        return inventory.invoke(() => ({ok:true}),adapterId,req,{});
      },
      getPendingMessageMode: ()=>'queue',
      getA2uiEnabled: ()=>enabled,
      findTabBySessionId: (id)=>id===sid ? chat : null,
      updateTabStateBySession: (id,patch)=>Object.assign(chat.state,patch),
      updateTabTitleBySession: (id,replacement)=>{ display=replacement; },
    });
    await store.getState().sendPrompt('g','t',chat.state,question);
    assert.equal(calls,1,'no separate model request');
    assert.equal(display,'새 채팅');
    assert.equal(wire.requestCrewTitle,true);
    assert.equal(wire.prompt.startsWith(A2UI_USER_PROMPT),enabled);
    assert.equal(stripA2uiPromptPrefix(wire.prompt),directive+'\n'+question);
    assert.equal(store.getState().messagesBySession[sid][0].text,question);
    emit({type:'session_init',agyConversationId:ext});
    assert.deepEqual(records,[[adapterId,ext,null]]);
    emit({type:'session_title',title:'native raw prompt'});
    emit({type:'thinking_delta',delta:'analysis'});
    emit({type:'text_delta',delta:'\n<ti'});
    emit({type:'text_delta',delta:'tle>'+title.slice(0,3)});
    assert.equal(store.getState().messagesBySession[sid].at(-1).text,'');
    assert.equal(display,'새 채팅');
    emit({type:'text_delta',delta:title.slice(3)+'</title>\n\n답변입니다.'});
    assert.equal(display,title);
    assert.equal(store.getState().messagesBySession[sid].at(-1).text,'답변입니다.');
    assert.deepEqual(records.at(-1),[adapterId,ext,title]);
    emit({type:'done'});
    assert.equal(visible.some(e=>e.delta?.includes('<ti')),false);
    const later='다음에는 <title>이 문자열</title> 그대로 답해줘';
    await store.getState().sendPrompt('g','t',chat.state,later);
    assert.equal(wire.requestCrewTitle,undefined);
    assert.equal(stripA2uiPromptPrefix(wire.prompt),later);
    emit({type:'text_delta',delta:'<title>이 문자열</title>'});
    emit({type:'session_title',title:'native changed'});
    emit({type:'done'});
    assert.equal(store.getState().messagesBySession[sid].at(-1).text,'<title>이 문자열</title>');
    assert.equal(display,title);
    store.getState().cleanupSession(sid);
  }
  delete global.window;
});

test('durable history strips only the admitted first directive and exact assigned title, leaving explicit tags elsewhere', () => {
  const title = '파일 경로 설정 확인';
  const question = '이 앱의 파일 경로 알려줘';
  const raw = [
    {role:'user',text:prepareA2uiPrompt(prependCrewTitleDirective(question),true).prompt},
    {role:'assistant',text:'',blocks:[{type:'thinking',text:'thought'}]},
    {role:'assistant',text:'<title>'+title+'</title>\r\n\r\n사용자 본문',blocks:[
      {type:'thinking',text:'reason'}, {type:'text',text:'<title>'+title+'</title>\r\n\r\n사용자 본문'}]},
    {role:'user',text:'<title>다음 메시지</title>'},
    {role:'assistant',text:'<title>사용자가 요청한 예시</title>'},
  ];
  const clean = hideCrewTitleInHistory(raw,title);
  assert.equal(clean[0].text,question);
  assert.equal(clean[2].text,'사용자 본문');
  assert.equal(clean[2].blocks[1].text,'사용자 본문');
  assert.equal(clean[3],raw[3]);
  assert.equal(clean[4],raw[4]);
  assert.equal(hideCrewTitleInHistory(raw,null)[2],raw[2]);
  const imported = [{ role:'user', text:'다른 대화' },raw[2]];
  assert.equal(hideCrewTitleInHistory(imported,title),imported);
  const attached = [{ role:'user',text:'[첨부 파일: notes.txt]\r\n\r\n'+directive+'\r\n'+question },raw[2]];
  assert.ok(hasRecordedCrewQuestion(attached[0].text));
  assert.equal(hideCrewTitleInHistory(attached,title)[0].text,'[첨부 파일: notes.txt]\r\n\r\n'+question);
  const legacy = [{ role:'user', text:'아래 프롬프트를 파악해서 20자 내외의 적절한 제목을 <title>제목</title> 형식으로 먼저 출력해줘\n'+question },raw[2]];
  assert.equal(hideCrewTitleInHistory(legacy,title)[0].text,question);
});

test('malformed title, absent title, or unchanged imported session cannot create a new title', async () => {
  const records=[], events=[];
  const inv=createTurnInventory((t,e)=>events.push(e),(a,c,t)=>records.push(t));
  const e = (sid,type,extra={})=>inv.emit('agent:event',{ type,tabSessionId:sid,adapterId:'agent-claude',...extra });
  for(const [i,response] of ['<tit','<title></title>\n답변','일반 답변','<title><b>대상</b></title> 그대로'].entries()){
    const sid='malformed-'+i;
    await inv.invoke(()=>({ok:true}),'agent-claude',{ tabSessionId:sid, requestCrewTitle:true,prompt:prependCrewTitleDirective('새 질문') },{});
    e(sid,'session_init',{agyConversationId:sid});
    e(sid,'text_delta',{delta:response});
    e(sid,'done');
    assert.deepEqual(events.filter(x=>x.tabSessionId===sid&&x.type==='text_delta').map(x=>x.delta).join(''),response);
    assert.equal(events.some(x=>x.tabSessionId===sid&&x.type==='session_title'),false);
  }
  assert.deepEqual(records,[null,null,null,null]);
  await inv.invoke(()=>({ok:true}),'agent-claude',{tabSessionId:'import',externalSessionId:'existing',requestCrewTitle:true,prompt:prependCrewTitleDirective('원문')},{});
  e('import','session_init',{agyConversationId:'existing'});
  e('import','session_title',{title:'imported title'});
  e('import','text_delta',{delta:'<title>사용자 내용</title>'});
  e('import','done');
  assert.ok(events.some(x=>x.tabSessionId==='import'&&x.title==='imported title'));
  assert.ok(events.some(x=>x.tabSessionId==='import'&&x.delta==='<title>사용자 내용</title>'));
  assert.equal(records.length,4);
  assert.equal(readLeadingCrewTitle('<tit',true).kind,'plain');
  assert.equal(readLeadingCrewTitle('<tit',false).kind,'pending');
});
