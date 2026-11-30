const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');
const assets = require(path.join(process.cwd(), 'dist-electron', 'mobile-assets.cjs'));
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
  if (route==='/outside') { res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end('<!doctype html><title>외부</title>다른 테스트 앱'); }
  if (route==='/unrelated/sw.js') { res.writeHead(200,{'Content-Type':'application/javascript'});return res.end("self.addEventListener('install',()=>{});"); }
  if (files[route]) { const [filename,mime]=files[route]; res.writeHead(200,{...permitted(),'Content-Type':mime});return res.end(Buffer.from(assets[filename],'base64')); }
  if (!route.startsWith('/mobile/api/')) return fail(res,404,'NO_ROUTE');
  const endpoint=route.split('/').at(-1);
  const paired=Boolean(scope && req.headers.cookie?.includes('crew_fixture=ok'));
  if (endpoint==='status') return json(res,200,{paired,...paired?{scope,version:'0.1.15',updateStatus:'current'}:{}});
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
    {id:adapterId,label:'Claude Code',enabled:true,models:[{id:'sonnet-qa',label:'Claude Sonnet Fixture',efforts:['low','high']}]},
    {id:'agent-codex',label:'Codex',enabled:false,reason:'기록만',models:[]},
  ],activeTurns:[...turns.values()].filter(x=>x.state==='running').map(({turnId,requestId,projectId,adapterId,conversationId,state})=>({turnId,requestId,projectId,adapterId,conversationId,state})),
  attachments:{kind:'project-text',maxFiles:3,maxBytes:16384,phoneText:true},maxPromptLength:12000});
  if (method==='chat.events') {
    const turn=turns.get(params.turnId);
    if(!turn)return fail(res,404,'NOT_FOUND');
    turn.polls++;
    const permission=turn.prompt==='첫 모바일 메시지' && turn.polls>1 && !turn.choice && turn.state==='running'
      ? [{requestId:'perm-1',toolName:'Read',summary:'note.txt 읽기'}] : [];
    if(turn.choice && turn.state==='running') {
      turn.state='complete';turn.text='내용 정리:\n\n'+cards+'\n\n<img src="/bad-external" onerror="globalThis.BAD=1"><script>globalThis.BAD=2</script>';
      history.push({id:'u-'+turn.turnId,role:'user',text:turn.prompt,createdAt:Date.now()},
        {id:'a-'+turn.turnId,role:'assistant',text:turn.text,createdAt:Date.now()});
    }
    return result(res,{next:turn.polls,events:[],state:turn.state,pendingPermissions:permission,text:turn.text,conversationId:cid,title:'모바일 테스트'});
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
  if(method==='chat.load')return params.conversationId===cid?result(res,{messages:history,crewTitle:history.length>2?'모바일 테스트':prior}):fail(res,403,'DENIED');
  if(method==='chat.send'){
    if(scope!=='interactive')return fail(res,403,'DENIED');
    if(requests.has(params.requestId))return result(res,{turnId:requests.get(params.requestId)});
    const turnId='turn-'+ ++timestamps;
    const t={...params,turnId,polls:0,text:'답변이 오고 있어',state:'running',conversationId:cid};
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
  const origin='http://127.0.0.1:'+port;
  await cdp('Page.navigate',{url:origin+'/outside'});
  await expect('다른 테스트 앱');
  await cdp('Page.navigate',{url:start});
  await expect('BDDevCrew에 연결');
  await typePair('fixture-interactive'); await click('연결');
  await expect('ETC');
  await sel('#drawer-close');
  await sel('#actions-open'); await sel('#crew-settings-open');
  await expect('데몬 버전'); await sel('#crew-check-update');
  await expect('0.1.15');
  await evaluate("(()=>{const x=document.querySelector('#crew-theme');x.value='dark';x.dispatchEvent(new Event('change'));return x.value;})()");
  assert.equal(await evaluate("document.documentElement.dataset.crewTheme"),'dark');
  assert.equal(await evaluate("document.documentElement.scrollWidth <= innerWidth"),true);
  await sel('#crew-settings-close');
  await sel('#actions-open'); await sel('#crew-palette-open');
  await input('#crew-command-query','설정');
  await until(()=>evaluate("document.querySelectorAll('#crew-command-list button').length===1"),'single filtered command');
  await sel('#crew-command-list button'); await sel('#crew-settings-close');

  await sel('#drawer-open');
  await until(async()=>typeof await evaluate("document.querySelector('.session-row')?.textContent")==='string' || await evaluate("document.querySelector('.project-row').click() || false"),'load project history');
  await sel('.session-row'); await expect('작업 완료');
  await sel('#new-chat'); await until(()=>evaluate("Boolean(document.querySelector('#chat-input'))"),'new draft');
  await input('#chat-input','탭 간 초안');
  await width(320);
  const rail = await evaluate(`(() => {
    const list = document.querySelector('#crew-tab-list');
    const [first, second] = list.querySelectorAll('button');
    const add = document.querySelector('#crew-add-work-tab').getBoundingClientRect();
    const actions = document.querySelector('#crew-work-tab-actions').getBoundingClientRect();
    return { gap: second.getBoundingClientRect().left - first.getBoundingClientRect().right,
      controls: [add.width, add.height, actions.width, actions.height], actionGap: actions.left - add.right,
      rightPad: innerWidth - actions.right, pageWidth: document.documentElement.scrollWidth,
      viewWidth: innerWidth, scroll: getComputedStyle(list).overflowX };
  })()`);
  assert.ok(rail.gap >= 4 && rail.actionGap >= 4 && rail.rightPad >= 8, JSON.stringify(rail));
  assert.ok(rail.controls.every(value => value >= 44), JSON.stringify(rail));
  assert.equal(rail.scroll, 'auto'); assert.equal(rail.pageWidth, rail.viewWidth);
  console.log('RAIL 320px ' + JSON.stringify(rail));
  await width(390);
  const selectTab=async (position)=>sel('#crew-tab-list > button:nth-child('+position+')');
  await selectTab(1); await expect('작업 완료'); await selectTab(2);
  await until(()=>evaluate("document.querySelector('#chat-input').value==='탭 간 초안'"),'tab draft not discarded');
  await input('#chat-input','');
  await sel('#crew-work-tab-actions');
  await input('#crew-tab-menu input','별도 탭');
  await click('이름 저장');
  await until(()=>evaluate("document.querySelector('#crew-tab-list button[aria-current=page]').textContent.includes('별도 탭')"),'rename');
  await sel('#crew-work-tab-actions'); await click('고정');
  await sel('#crew-work-tab-actions'); assert.equal(await evaluate("Array.from(document.querySelectorAll('#crew-tab-menu button')).find(x=>x.textContent==='탭 닫기').disabled"),true);
  await sel('#crew-tab-menu-close');
  await selectTab(1);

  await sel('#files-tab'); await sel('.mfiles-entry .mfiles-row'); await expect('원본 텍스트');
  await sel('#actions-open');
  const backState = () => evaluate("({url:location.pathname, historyLength:history.length,state:history.state, open:document.querySelector('#actions')?.open, file:!!document.querySelector('.mfiles-highlight')})");
  const appBackBefore = await backState();
  await evaluate('history.back()');
  await sleep(150);
  console.log('BACK '+JSON.stringify({before:appBackBefore,after:await backState()}));
  await until(()=>evaluate("!document.querySelector('#actions').open && Boolean(document.querySelector('.mfiles-highlight'))"),'browser Back dismisses overlay first');
  await sel('#crew-back');
  await until(()=>evaluate("!document.querySelector('.mfiles-highlight') && Boolean(document.querySelector('.mfiles-row'))"),'Back from file to folder');
  await sel('#crew-back');
  await expect('작업 완료');

  const before = await evaluate("Promise.all([caches.open('bddevcrew-mobile-static-v1'),caches.open('other-application-fixture'),navigator.serviceWorker.register('/unrelated/sw.js',{scope:'/unrelated/'}),navigator.serviceWorker.ready]).then(()=>true)");
  assert.equal(before,true);
  await sel('#actions-open'); await sel('#crew-settings-open');
  await sel('#crew-reset-cache');
  await until(()=>evaluate("document.documentElement.dataset.crewTheme==='dark' && document.querySelector('#drawer-open')?.hidden===false && !document.querySelector('#crew-settings').open"),'cache refresh reload and session',20000);
  const footprint=await evaluate("Promise.all([caches.keys(),navigator.serviceWorker.getRegistrations(),fetch('/mobile/api/status',{cache:'no-store'}).then(x=>x.json())]).then(([keys,regs,status])=>({keys,scopes:regs.map(x=>new URL(x.scope).pathname),status}))");
  assert.ok(footprint.keys.includes('other-application-fixture'));
  assert.ok(!footprint.keys.includes('bddevcrew-mobile-static-v1'));
  assert.ok(footprint.scopes.includes('/unrelated/'));
  assert.equal(footprint.status.paired,true);
  await cdp('Page.navigate',{url:origin+'/outside'}); await expect('다른 테스트 앱');
  await cdp('Page.navigate',{url:start});
  await until(()=>evaluate("document.querySelector('#drawer-open').hidden===false"),'paired root in browser mode');
  assert.equal(await evaluate("matchMedia('(display-mode:standalone)').matches"),false);
  await sel('#drawer-close');
  await trustedButton('프로젝트 열기');
  await sel('#drawer-close');
  await evaluate('history.back()');
  await expect('다른 테스트 앱');
  console.log('PASS 390px Windows Chromium: theme and version, search palette, independent draft/rename/pin, Back dismisses overlay then file then prior workspace, ordinary browser can leave, scoped static cache/worker and auth survive reset');
})().catch(err=>{ console.error(err);process.exitCode=1; }).finally(async()=>{
 socket?.close();browser?.kill();server.closeAllConnections();
 await new Promise(resolve=>server.close(resolve));await sleep(250);
 try{fs.rmSync(profile,{recursive:true,force:true});}catch{}
});
