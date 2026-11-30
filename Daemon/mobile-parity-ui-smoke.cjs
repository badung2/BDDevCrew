const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const assets = require(path.resolve(process.env.CREW_MOBILE_PARITY_ASSETS || path.join(process.cwd(), 'dist-electron', 'mobile-assets.cjs')));
const files = {
  '/mobile/': ['index.html', 'text/html; charset=utf-8'],
  '/mobile/app.js': ['app.js', 'application/javascript'],
  '/mobile/app.css': ['app.css', 'text/css'],
  '/mobile/sw.js': ['sw.js', 'application/javascript'],
  '/mobile/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/mobile/icon-192.png': ['icon-192.png', 'image/png'],
  '/mobile/icon-512.png': ['icon-512.png', 'image/png'],
  '/mobile/icon-maskable.png': ['icon-maskable.png', 'image/png'],
};
const calls = [];
const turns = new Map();
const requests = new Map();
const projectId = 'editor-project';
const cid = 'fixture-mobile-native-id';
const adapterId = 'agent-claude';
const prior = '기존 세션';
let scope = null;
let currentFile = '원본 텍스트\n';
let revision = 'r1';
let filesBusyFailure = false;
let timestamps = 0;
let history = [
  {id:'old-user',role:'user',text:'기존 질문',createdAt:Date.now()},
  {id:'old-assistant',role:'assistant',text:'기존 답변: **작업 완료**',createdAt:Date.now()},
];
const cards = '`'.repeat(3) + 'a2ui\n' + JSON.stringify({components:[
  {id:'root',component:'Column',children:['heading','city','go']},
  {id:'heading',component:'Text',text:'지역을 골라줘'},
  {id:'city',component:'TextField',label:'도시 이름',value:{path:'/city'}},
  {id:'go',component:'Button',child:'go-label',action:{event:{name:'weather',context:{city:{path:'/city'}}}}},
  {id:'go-label',component:'Text',text:'날씨 다시 보기'},
],data:{city:'서울'}}) + '\n' + '`'.repeat(3);
const permitted = () => ({ 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff',
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'" });
const json = (res,status,body,extras={}) => {res.writeHead(status,{...permitted(),'Content-Type':'application/json',...extras});res.end(JSON.stringify(body));};
const result = (res, value) => json(res,200,{ result:value });
const fail = (res,status,code) => json(res,status,{error:{code}});
const listen = async srv => {await new Promise(resolve=>srv.listen(0,'127.0.0.1',resolve));return srv.address().port;};
const server = http.createServer(async(req,res)=>{
  const route=new URL(req.url,'http://127.0.0.1').pathname;
  if (route==='/bad-external') calls.push({method:'unexpected network fetch'});
  if (files[route]) { const [filename,mime]=files[route]; res.writeHead(200,{...permitted(),'Content-Type':mime});return res.end(Buffer.from(assets[filename],'base64')); }
  if (!route.startsWith('/mobile/api/')) return fail(res,404,'NO_ROUTE');
  const endpoint=route.split('/').at(-1);
  const paired=Boolean(scope && req.headers.cookie?.includes('crew_fixture=ok'));
  if (endpoint==='status') return json(res,200,{paired,...paired?{scope}:{}});
  let raw='';for await (const chunk of req) raw+=chunk;
  const data=JSON.parse(raw||'{}');
  if(endpoint==='pair'){
    if(!['fixture-read','fixture-interactive'].includes(data.code))return fail(res,401,'BAD_PAIR');
    scope=data.code==='fixture-read'?'read':'interactive';
    return json(res,200,{paired:true,scope},{'Set-Cookie':'crew_fixture=ok; Path=/mobile/; SameSite=Strict; HttpOnly; Secure'});
  }
  if(!paired)return fail(res,401,'NOT_PAIRED');
  if(endpoint==='logout'){scope=null;return json(res,200,{paired:false},{'Set-Cookie':'crew_fixture=; Path=/mobile/; Max-Age=0; HttpOnly; Secure'});}
  if(endpoint!=='rpc')return fail(res,404,'NO_ROUTE');
  const {method,params}=data;calls.push({method,params});
  if (method==='projects.list') return result(res,[{id:projectId,name:'ETC'}]);
  if (method==='chat.capabilities') return result(res,{scope,adapters:[
    {id:adapterId,label:'Claude Code',enabled:true,models:[{id:'default',label:'서버 기본 모델',source:'fallback',effortAvailability:'unknown'},{id:'sonnet-qa',label:'Claude Sonnet Fixture',efforts:['low','high'],source:'live',effortAvailability:'reported'}]},
    {id:'agent-codex',label:'Codex',enabled:false,reason:'기록만',models:[]},
  ],activeTurns:[...turns.values()].filter(x=>x.state==='running'||x.state==='queued').map(({turnId,requestId,projectId,adapterId,conversationId,state})=>({turnId,requestId,projectId,adapterId,conversationId,state})),
  attachments:{kind:'project-text',maxFiles:3,maxBytes:16384,phoneText:true,image:{maxBytes:524288,mimes:['image/png'],adapters:[adapterId]}},queueMax:3,maxPromptLength:12000});
  if (method==='chat.events') {
    const turn=turns.get(params.turnId);
    if(!turn)return fail(res,404,'NOT_FOUND');
    turn.polls++;
    if (turn.state==='queued' && ![...turns.values()].some(other=>other!==turn && other.state==='running')) turn.state='running';
    const permission=turn.prompt==='첫 모바일 메시지' && turn.polls>1 && !turn.choice && turn.state==='running'
      ? [{requestId:'perm-1',toolName:'Read',summary:'note.txt 읽기'}] : [];
    if(turn.choice && turn.state==='running') {
      turn.state='complete';turn.text='내용 정리:\n\n'+cards+'\n\n<img src="/bad-external" onerror="globalThis.BAD=1"><script>globalThis.BAD=2</script>';
      history.push({id:'u-'+turn.turnId,role:'user',text:turn.prompt,createdAt:Date.now()},
        {id:'a-'+turn.turnId,role:'assistant',text:turn.text,createdAt:Date.now()});
    }
    const events = turn.prompt==='첫 모바일 메시지' && turn.polls>1 ? [{type:'tool',seq:turn.polls,requestId:'perm-1',
      toolName:'Read',summary:'note.txt',status:turn.choice?'complete':'awaiting'}] : [];
    return result(res,{next:turn.polls,events,state:turn.state,pendingPermissions:permission,text:turn.text,conversationId:cid,title:'모바일 테스트'});
  }
  if(method==='chat.approve') {
    const t=turns.get(params.turnId);
    if(!t||t.state!=='running'||params.requestId!=='perm-1')return fail(res,404,'NOT_FOUND');
    t.choice=params.decision;return result(res,{ok:true});
  }
  if(method==='chat.cancel'){
    const t=turns.get(params.turnId);
    if(!t)return fail(res,404,'NOT_FOUND');
    t.state='cancelled';return result(res,{ok:true});
  }
  if(params.projectId!==projectId)return fail(res,403,'DENIED');
  if(method==='sessions.list')return result(res,[{conversationId:cid,adapterId,title:prior,updatedAt:Date.now()}]);
  if(method==='chat.load')return params.conversationId===cid?result(res,params.before===2
    ? {messages:[{id:'earlier',role:'assistant',text:'이전 페이지 확인',createdAt:1}],crewTitle:prior}
    : {messages:history,nextBefore:2,crewTitle:history.length>2?'모바일 테스트':prior}):fail(res,403,'DENIED');
  if(method==='chat.send'){
    if(scope!=='interactive')return fail(res,403,'DENIED');
    if(requests.has(params.requestId))return result(res,{turnId:requests.get(params.requestId)});
    const turnId='turn-'+ ++timestamps;
    const t={...params,turnId,polls:0,text:'답변이 오고 있어',state:[...turns.values()].some(item=>item.state==='running')?'queued':'running',conversationId:cid};
    turns.set(turnId,t);requests.set(params.requestId,turnId);
    return result(res,{turnId});
  }
  if(method==='files.list')return result(res,{path:'',entries:[{name:'note.txt',path:'note.txt',kind:'file',size:70,openable:true}],truncated:false});
  if(method==='files.read')return result(res,{kind:'text',path:'note.txt',text:currentFile,revision});
  if(method==='files.write') {
    if(scope!=='interactive')return fail(res,403,'DENIED');
    if(params.revision!==revision||filesBusyFailure)return fail(res,409,'CONFLICT');
    currentFile=params.text;revision='r2';return result(res,{revision});
  }
  return fail(res,403,'DENIED');
});
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function until(fn, label='condition', ms=7000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const result = await fn(); if (result) return result; } catch {}
    await sleep(50);
  }
  throw Error('Timed out: ' + label);
}
const profile = fs.mkdtempSync(path.join(os.tmpdir(),'crew-pwa-chrome-'));
let browser, socket;
(async () => {
  const port = await listen(server);
  const blocker=net.createServer();
  const debug=await listen(blocker);
  await new Promise(resolve=>blocker.close(resolve));
  const start = 'http://127.0.0.1:'+port+'/mobile/';
  if (process.platform === 'win32') {
    const electron = path.join(process.cwd(),'node_modules','electron','dist','electron.exe');
    const main = path.join(profile,'index.cjs');
    fs.writeFileSync(main,`
      const {app,BrowserWindow}=require('electron');
      app.setPath('userData',process.env.CREW_MOBILE_QA_PROFILE);
      let window;
      app.whenReady().then(()=>{
        window=new BrowserWindow({show:false, width:390,height:844,paintWhenInitiallyHidden:true,
          webPreferences:{ contextIsolation:true, sandbox:true, nodeIntegration:false, offscreen:true, backgroundThrottling:false }});
        return window.loadURL(process.env.CREW_MOBILE_QA_URL);
      }).catch(error=>{ console.error(error); app.exit(1); });
    `);
    browser=spawn(electron,['--disable-gpu','--disable-background-networking','--remote-debugging-port='+debug,main],
      {stdio:'ignore',env:{...process.env,CREW_MOBILE_QA_PROFILE:profile,CREW_MOBILE_QA_URL:'about:blank'},windowsHide:true});
  } else {
    browser = spawn('/usr/bin/chromium',['--headless=new','--no-sandbox','--disable-gpu','--disable-dev-shm-usage',
      '--disable-background-networking','--disable-sync','--disable-features=MediaRouter','--no-first-run',
      '--user-data-dir='+profile,'--remote-debugging-port='+debug,'about:blank'],{stdio:'ignore'});
  }
  const target = await until(async () => (await (await fetch('http://127.0.0.1:'+debug+'/json/list')).json()).find(x=>x.type==='page'),'devtools');
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ socket.onopen=resolve; socket.onerror=reject; });
  const pending = new Map();
  let seq=0;
  socket.onmessage = ({data}) => {
    const event=JSON.parse(data), turn=pending.get(event.id);
    if (!turn) return;
    pending.delete(event.id);
    if (event.error) turn.reject(Error(event.error.message)); else turn.resolve(event.result);
  };
  const cdp = (method, params={})=>new Promise((resolve,reject)=>{
    const id=++seq;
    pending.set(id,{resolve,reject});
    socket.send(JSON.stringify({id,method,params}));
  });
  const evaluate=async(expression)=>{
    const result=await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description||result.exceptionDetails.text);
    return result.result?.value;
  };
  const width = async(value,mobile=true) => cdp('Emulation.setDeviceMetricsOverride',{width:value,height:844,mobile,deviceScaleFactor:1});
  const body = () => evaluate('document.body.innerText');
  const click = async(text) => until(()=>evaluate(`(()=>{const match=[...document.querySelectorAll('button')].find(x=>x.offsetParent && (x.textContent.trim()===${JSON.stringify(text)} || x.getAttribute('aria-label')===${JSON.stringify(text)}));if(!match||match.disabled)return false;match.click();return true;})()`),'click '+text);
  const typePair = (value) => evaluate(`document.querySelector('#pair-code').value=${JSON.stringify(value)};true`);
  const screenshot=async(name)=>{
    const image=await cdp('Page.captureScreenshot',{format:'png'});
    fs.writeFileSync(path.join(__dirname,name),Buffer.from(image.data,'base64'));
  };
  const sel=async(selector)=>until(()=>evaluate("(()=>{const x=document.querySelector("+JSON.stringify(selector)+");if(!x || !x.offsetParent || x.disabled)return false;x.click();return true})()"),selector);
  const input=async(selector,value)=>evaluate("(()=>{const q=document.querySelector("+JSON.stringify(selector)+");const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(q),'value').set;set.call(q,"+JSON.stringify(value)+");q.dispatchEvent(new InputEvent('input',{bubbles:true}));return q.value})()");
  const expect=async(value)=>until(async()=>(await body()).includes(value),value,18000);
  async function trustedButton(value) {
    const box=await until(()=>evaluate("(()=>{const q=Array.from(document.querySelectorAll('button')).find(x=>x.textContent.trim()==="+JSON.stringify(value)+" && !x.disabled);if(!q)return null;q.scrollIntoView({block:'center'});const b=q.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()"),value);
    await cdp('Input.dispatchMouseEvent',{type:'mousePressed',x:box.x,y:box.y,button:'left',clickCount:1});
    await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',x:box.x,y:box.y,button:'left',clickCount:1});
  }
  await cdp('Page.enable'); await cdp('Network.enable'); await cdp('DOM.enable');
  await width(390);
  await cdp('Page.navigate',{url:start});
  await expect('BDDevCrew에 연결');
  await typePair('fixture-interactive');await click('연결');
  await expect('기존 세션');
  await sel('.session-row');
  await expect('작업 완료');
  await sel('#chat-load-earlier');
  await expect('이전 페이지 확인');
  assert.equal(await evaluate("document.querySelector('.md-prose strong').textContent"),'작업 완료');
  await sel('#new-chat');await expect('무엇을 도와줄까?');
  await until(()=>evaluate("Boolean(document.querySelector('#chat-input'))"),'composer available');
  await width(320);
  await sel('#chat-model');await expect('Claude Sonnet Fixture');
  assert.equal(await evaluate("document.activeElement?.getAttribute('aria-label')"),'모델과 추론 수준 선택');
  assert.equal(await evaluate("document.querySelector('#chat-model').getBoundingClientRect().width>150"),true);
  await click('모델 목록 새로고침');
  await until(()=>calls.some(x=>x.method==='chat.capabilities'&&x.params.force===true),'catalog refresh');
  await until(()=>evaluate("(()=>{const e=Array.from(document.querySelectorAll('[role=option]')).find(o=>o.textContent.includes('Claude Sonnet Fixture'));if(!e)return false;e.click();return true})()"),'specific Claude model');
  await screenshot('mobile-parity-effort-320.png');
  await click('낮음');
  console.log('PASS picker and forced model refresh @320px');
  await width(390);
  await until(()=>evaluate("document.querySelector('#chat-model').textContent.includes('낮음')"),'model effort');
  await sel('#chat-attachment');await click('note.txt');
  const phone=path.join(profile,'phone.txt');fs.writeFileSync(phone,'휴대폰 첨부 테스트');
  const node=(await cdp('DOM.getDocument')).root.nodeId;
  const fileNode=(await cdp('DOM.querySelector',{nodeId:node,selector:'#chat-phone-file'})).nodeId;
  assert.ok(fileNode);
  await cdp('DOM.setFileInputFiles',{nodeId:fileNode,files:[phone]});
  await expect('phone.txt');
  const png=path.join(profile,'phone.png');
  fs.writeFileSync(png,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf2sAAAAASUVORK5CYII=','base64'));
  await cdp('DOM.setFileInputFiles',{nodeId:fileNode,files:[png]});
  await expect('phone.png');
  await sel('#chat-a2ui');
  await input('#chat-input','첫 모바일 메시지');
  await evaluate("document.querySelector('#chat-input').focus()");
  await cdp('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,modifiers:2});
  await cdp('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,modifiers:2});
  await expect('답변이 오고 있어');
  await expect('도구 실행 승인 요청');
  await sel('#chat-show-details');
  await input('#chat-input','대기 취소할 메시지');
  await sel('#chat-send');
  await expect('대기 요청 1개');
  await click('대기 요청 취소');
  await until(()=>calls.some(x=>x.method==='chat.cancel'&&x.params.turnId==='turn-2'),'queued cancel');
  await click('허용');
  await expect('날씨 다시 보기');
  assert.equal(await evaluate('typeof globalThis.BAD'),'undefined');
  assert.equal(calls.some(x=>x.method==='unexpected network fetch'),false);
  const first=calls.find(x=>x.method==='chat.send').params;
  assert.equal(first.model,'sonnet-qa');assert.equal(first.effort,'low');assert.equal(first.a2ui,true);
  assert.deepEqual(first.attachments,['note.txt']);assert.equal(first.phoneFiles[0].text,'휴대폰 첨부 테스트');
  assert.equal(first.phoneImages[0].mime,'image/png');assert.match(first.phoneImages[0].dataUrl,/^data:image\/png;base64,/);
  assert.equal(calls.find(x=>x.method==='chat.approve').params.decision,'allow');
  assert.equal(await evaluate("document.documentElement.scrollWidth > innerWidth"),false);
  await screenshot('mobile-interactive-chat.png');
  await input('[aria-label="A2UI 응답"] input','부산');
  await trustedButton('날씨 다시 보기');
  await until(()=>calls.filter(x=>x.method==='chat.send').length===3,'trusted A2ui');
  const follow=calls.filter(x=>x.method==='chat.send').at(-1).params;
  assert.equal(follow.conversationId,cid);
  assert.match(follow.prompt,/부산/);
  await expect('답변이 오고 있어');
  await cdp('Page.reload');
  await expect('답변이 오고 있어');
  await sel('#chat-stop');
  await expect('요청을 중단했어.');
  assert.equal(calls.filter(x=>x.method==='chat.send').length,3);
  await sel('#files-tab');
  await sel('.mfiles .mfiles-entry .mfiles-row');
  await expect('원본 텍스트');
  await click('편집');
  await input('textarea[aria-label="note.txt 편집"]','모바일 변경');
  await click('저장');
  await expect('저장했어.');
  assert.equal(currentFile,'모바일 변경');
  await input('textarea[aria-label="note.txt 편집"]','동시 수정이면 보존');
  filesBusyFailure=true;
  await click('저장');
  await expect('덮어쓰지 않았어.');
  assert.equal(await evaluate("document.querySelector('textarea[aria-label=\"note.txt 편집\"]').value"),'동시 수정이면 보존');
  assert.equal(currentFile,'모바일 변경');
  await input('textarea[aria-label="note.txt 편집"]','모바일 변경');
  await click('편집 닫기');
  await click('연결 메뉴');await click('연결 해제');await expect('BDDevCrew에 연결');
  const oldCalls=calls.length;
  await typePair('fixture-read');await click('연결');await expect('기존 세션');await sel('.session-row');
  await expect('작업 완료');
  assert.equal(await evaluate("document.querySelector('#chat-input')===null && document.querySelector('#new-chat').hidden"),true);
  await sel('#chat-model');
  await expect('조회 전용 연결이라 모델과 추론을 바꿀 수 없어.');
  assert.ok(!calls.slice(oldCalls).some(x=>x.method==='chat.capabilities'));
  const storage = await evaluate('({ prefs: Object.entries(localStorage), temporary: Object.entries(sessionStorage) })');
  const allowedKeys = new Set(['bdcrew-mobile-read-v1','bdcrew-mobile-session-limit-v1','bddevcrew-mobile-ui-v1']);
  assert.ok(storage.prefs.every(([key]) => allowedKeys.has(key)));
  assert.equal(storage.temporary.length,0);
  assert.doesNotMatch(JSON.stringify(storage),/fixture-interactive|fixture-read|crew_fixture|첫 모바일 메시지|휴대폰 첨부 테스트|data:image/);
  console.log('PASS Windows 320/390px: model/Low+forced refresh, history paging, Ctrl+Enter, text+PNG attachments, live approval/tool activity, FIFO queued cancellation, trusted A2UI follow-up, reload/stop, file save/conflict, read-only model reason.');
})().catch(err=>{ console.error(err);process.exitCode=1; }).finally(async()=>{
 socket?.close();browser?.kill();server.closeAllConnections();
 await new Promise(resolve=>server.close(resolve));await sleep(250);
 try{fs.rmSync(profile,{recursive:true,force:true});}catch{}
});
