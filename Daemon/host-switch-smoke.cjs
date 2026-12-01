const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const {createRequire} = require('node:module');
const net = require('node:net');
const root = process.cwd();
const WS = createRequire(path.join(root, 'package.json'))('ws');
const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'crew-host-smoke-'));
const packaged = process.argv.includes('--packaged');
const exe = packaged ? path.join(root,'release','win-x64','BDDevCrew.exe') : path.join(root,'node_modules','electron','dist','electron.exe');
const children = [], sockets = [];
const delay = (n) => new Promise(r=>setTimeout(r,n));
const problems = [];
function start(args, prof, env = {}) {
 const p = cp.spawn(exe, packaged ? args.slice(1) : args, {cwd:root, env:{...process.env,BDDEVCREW_HOME:prof,...env}, windowsHide:true,stdio:['ignore','pipe','pipe']});
 children.push(p);
 p.stderr.on('data', d => {problems.push(d.toString().split('\n')[0]);});
 return p;
}
function writeProfile(label, effort) {
 const directory = path.join(temp,label);
 const configDir = path.join(directory,'claude');
 const sessions = path.join(configDir,'projects','fixture');
 fs.mkdirSync(sessions,{recursive:true});
 fs.writeFileSync(path.join(sessions,crypto.randomUUID()+'.jsonl'),JSON.stringify({type:'user',cwd:directory,message:{content:'Crew QA History '+label}})+'\n');
 const prefs = path.join(directory,'.gemini','antigravity');
 fs.mkdirSync(prefs,{recursive:true});
 fs.writeFileSync(path.join(prefs,'agy-desk-plugins.json'),JSON.stringify({schemaVersion:1,mounts:[],slots:{},plugins:{
   'agent-claude':{config:{configDir,defaultEffort:effort}},
   'theme-appearance':{config:{theme:label==='Client'?'gray':'light'}},
   'pane-chat':{config:{sendKey:label==='Client'?'cmd-enter':'enter'}},
   'sidebar-workspace':{config:{projectFolders:[directory]}},
   'notify-feedback':{config:{soundEnabled:label!=='Client'}}
 }}));
 return directory;
}
async function until(get, ms=22000){const end=Date.now()+ms;while(Date.now()<end){try {const v=await get();if(v)return v;} catch {} await delay(125);} throw Error('Timed out');}
async function free(){
 const s = net.createServer();
 await new Promise((res,rej)=>{s.once('error',rej);s.listen(0,'127.0.0.1',res)});
 const port=s.address().port;await new Promise(r=>s.close(r));return port;
}
async function daemon(label, effort){
 const profile=writeProfile(label,effort);
 const port=await free();
 const p=start(['.','--serv'],profile,{BDDEVCREW_PORT:String(port),BDDEVCREW_PUBLIC_URL:''});
 let logs='';p.stdout.on('data',d=>logs+=d);
 const code=await until(()=>logs.match(/([A-Za-z0-9_-]{43})\s*$/m)?.[1]);
 return {name:label, url:'ws://127.0.0.1:'+port+'/bddevcrew', pairingCode:code, process:p, profile};
}
async function page(debug, exclude){
 const t=await until(async()=>{const r=await fetch('http://127.0.0.1:'+debug+'/json/list');return (await r.json()).find(x=>x.type==='page'&&x.url.includes('desk-app')&&x.id!==exclude);});
 const ws=new WS(t.webSocketDebuggerUrl);sockets.push(ws);
 await new Promise((res,rej)=>{ws.on('open',res);ws.on('error',rej)});
 let id=0;
 const evalJS=(expression)=>new Promise((res,rej)=>{
  const rid=++id;const f=(data)=>{const m=JSON.parse(data);if(m.id!==rid)return;ws.off('message',f);clearTimeout(timer);if(m.error||m.result?.exceptionDetails)rej(Error(m.result?.exceptionDetails?.exception?.description||m.error?.message||'evaluation error'));else res(m.result?.result?.value);};
  const timer=setTimeout(()=>{ws.off('message',f);rej(Error('eval timeout'));},22000);
  ws.on('message',f);ws.send(JSON.stringify({id:rid,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}),err=>{if(err){clearTimeout(timer);ws.off('message',f);rej(err)}});
 });
 await until(()=>evalJS('Boolean(window.deskKernel && document.querySelector("#root")?.children.length)'));
 return {id:t.id,evalJS,rpc:(method,payload)=>evalJS('window.deskKernel.rpc.invoke('+JSON.stringify(method)+','+(JSON.stringify(payload)??'undefined')+')')};
}
const verify = async (p,label,profile,effort) => {
 const state = await p.rpc('daemon-connection:get');
 const boot = await p.evalJS('window.deskKernel.plugins.getBootstrap()');
 const config = id=>boot.plugins.find(x=>x.id===id).config;
 assert.equal(config('theme-appearance').theme,'gray');
 assert.equal(config('pane-chat').sendKey,'cmd-enter');
 assert.equal(config('notify-feedback').soundEnabled,false);
 assert.deepEqual(config('sidebar-workspace').projectFolders,[profile]);
 assert.equal(config('agent-claude').defaultEffort,effort);
 if(label!=='Client') {
  const projects=await p.rpc('daemon-projects:list',{hostId:state.activeId});
  assert.deepEqual(projects.map(x=>x.name),[label]);
  assert.ok(!projects.some(x=>x.path===profile),'local registry path leaked');
  await until(()=>p.evalJS(`Boolean(document.querySelector('button[aria-label="${label}에서 새 대화"]'))`));
  assert.equal(await p.evalJS(`Boolean(document.querySelector('button[aria-label="Client에서 새 대화"]'))`),false);
  const folders=await p.rpc('daemon-projects:browse',{hostId:state.activeId,path:projects[0].path});
  assert.ok(folders.entries.some(x=>x.kind==='directory'&&x.name==='claude'));
 }

 const list = await p.rpc('agent-claude:sessions.list',{limit:15});
 assert.ok(list.some(x=>Object.values(x).includes('Crew QA History '+label)));
 assert.ok(!list.some(x=>/Crew QA History (A|B|Client)/.test(JSON.stringify(x))&&!JSON.stringify(x).includes('Crew QA History '+label)));
 return state;
};
(async()=>{
 const a=await daemon('A','low'), b=await daemon('B','high'); console.log('two daemon fixtures ready');
 const upgradeStatus=(headers)=>new Promise((resolve,reject)=>{
  const url=new URL(a.url);
  const req=require('node:http').request({hostname:url.hostname,port:url.port,path:url.pathname,headers:{
   ...headers,Connection:'Upgrade',Upgrade:'websocket','Sec-WebSocket-Version':'13',
   'Sec-WebSocket-Key':crypto.randomBytes(16).toString('base64')
  },timeout:4000},(res)=>{res.resume();resolve(res.statusCode);});
  req.on('upgrade',(res,socket)=>{socket.destroy();resolve(res.statusCode);});
  req.on('timeout',()=>req.destroy(new Error('upgrade timeout')));
  req.on('error',reject);req.end();
 });
 assert.equal(await upgradeStatus({}),401);
 assert.equal(await upgradeStatus({Authorization:'Bearer '+a.pairingCode}),101);
 console.log('daemon rejects a missing code and accepts pairing-only authentication');
 const local=writeProfile('Client','medium'), debug=await free();
 const ui=start(['.','--remote-debugging-port='+debug],local,{BDDEVCREW_PORT:String(await free())});
 let p=await page(debug); console.log('client ready');
 const title=await until(()=>p.evalJS("Array.from(document.querySelectorAll('span')).some(x=>x.textContent==='BDDevCrew - '+window.deskKernel.env.appVersion)"));
 assert.equal(title,true);
 await p.evalJS("Array.from(document.querySelectorAll('button')).find(x=>x.innerText.trim()==='새 대화')?.click(); true");
 await until(()=>p.evalJS("Boolean(document.querySelector('[title^=\"새 채팅 (더블클릭\"]'))"));
 await until(()=>p.evalJS("Boolean(document.querySelector('button[aria-label=\"Client에서 새 대화\"]'))"));
 await p.evalJS("document.querySelector('button[aria-label=\"Client에서 새 대화\"]')?.click();true");
 await until(()=>p.evalJS("Array.from(document.querySelectorAll('span')).filter(x=>x.textContent==='새 채팅 - Client').length >= 2"));
 console.log('version breadcrumb and project chat titles verified');
 assert.equal((await verify(p,'Client',local,'medium')).activeId,'local');
 const pid=(await p.rpc('daemon:status')).pid;
 const beforeSave=await p.rpc('daemon-connection:get');
 const localCatalog=path.join(local,'connection.json');
 const original=fs.existsSync(localCatalog)?fs.readFileSync(localCatalog,'utf8'):null;
 const wrongCode=(a.pairingCode[0]==='A'?'B':'A')+a.pairingCode.slice(1);
 await assert.rejects(p.rpc('daemon-connection:set',{action:'save',name:'wrong',url:a.url,pairingCode:wrongCode}),/인증이 거부|연결하지 못|HTTP 401|HTTP 403/);
 assert.deepEqual(await p.rpc('daemon-connection:get'),beforeSave,'failed probe changed visible catalog');
 assert.equal(fs.existsSync(localCatalog)?fs.readFileSync(localCatalog,'utf8'):null,original,'failed probe changed disk');
 for(const host of [a,b]) {
  const {name,url,pairingCode}=host; const saved=await p.rpc('daemon-connection:set',{action:'save',name,url,pairingCode});
  assert.ok(!JSON.stringify(saved).includes(pairingCode));
 }
 const pairedCatalog=fs.readFileSync(localCatalog,'utf8');
 await assert.rejects(p.rpc('daemon-connection:set',{action:'save',name:'bad replacement',url:a.url,pairingCode:wrongCode}));
 assert.equal(fs.readFileSync(localCatalog,'utf8'),pairedCatalog,'failed edit replaced working credential');
 const renamed=await p.rpc('daemon-connection:set',{action:'save',name:'A',url:a.url,pairingCode:''});
 assert.equal(renamed.servers.length,2);
 console.log('pair before save: rejected new and replacement; existing code revalidated');
 await p.evalJS("[...document.querySelectorAll('button')].find(x => x.textContent.trim()==='설정' || x.title.includes('설정') || x.getAttribute('aria-label')==='설정')?.click(); true");
 if(!await p.evalJS('Boolean(document.querySelector(\'button[aria-label="작업 데몬 선택"]\'))')) {
  await p.evalJS("document.dispatchEvent(new KeyboardEvent('keydown',{key:',',ctrlKey:true,bubbles:true}));true");
 }
 await until(()=>p.evalJS('Boolean(document.querySelector(\'button[aria-label="작업 데몬 선택"]\'))'));
 await p.evalJS('document.querySelector(\'button[aria-label="작업 데몬 선택"]\').click(); true');
 await p.evalJS("[...document.querySelectorAll('button')].find(x => x.textContent.trim()==='A')?.click(); true");
 p=await page(debug,p.id);
 await verify(p,'A',local,'low'); console.log('header switch succeeded');
 assert.equal(ui.exitCode,null);
 const apid=(await p.rpc('daemon:status')).pid;
 console.log('A pid checked');
 await p.rpc('kernel:config:update',{pluginId:'agent-claude',patch:{defaultEffort:'high'}});
 console.log('A config updated');
 await p.rpc('pane-terminal:create',{terminalId:'qa-switch',cwd:a.profile,cols:80,rows:24});
 console.log('A terminal created');
 await p.evalJS("window.deskKernel.rpc.notify('pane-terminal:write',"+ JSON.stringify({terminalId:'qa-switch',data:"Write-Output 'crew-host-a-retained'\r"}) +"); true");
 console.log('A terminal input sent');
 const idb=(await p.rpc('daemon-connection:get')).servers.find(x=>x.name==='B').id;
 const switchTo=async (id)=>{const old=p.id;await p.evalJS("window.deskKernel.rpc.invoke('daemon-connection:set',"+JSON.stringify({action:'select',id})+").catch(console.error); true");p=await page(debug,old);};
 await switchTo(idb);
 await verify(p,'B',local,'high'); console.log('host B verified');
 assert.notEqual((await p.rpc('daemon:status')).pid,apid);
 await switchTo('local'); console.log('same local window restored');
 assert.equal((await p.rpc('daemon:status')).pid,pid);
 let state=await verify(p,'Client',local,'medium');
 await switchTo(state.servers.find(x=>x.name==='A').id);
 await verify(p,'A',local,'high'); console.log('restored A');
 assert.equal((await p.rpc('daemon:status')).pid,apid);
 const reused=await p.rpc('pane-terminal:create',{terminalId:'qa-switch',cwd:a.profile,cols:80,rows:24});
 assert.match(reused.replay,/crew-host-a-retained/);
 await p.rpc('pane-terminal:kill',{terminalId:'qa-switch'});
 const deadPort = await free();
 const beforeOffline = fs.readFileSync(localCatalog,'utf8');
 await assert.rejects(p.rpc('daemon-connection:set',{action:'save',name:'offline',url:'ws://127.0.0.1:'+deadPort+'/bddevcrew',pairingCode:'Q'.repeat(43)}));
 assert.equal(fs.readFileSync(localCatalog,'utf8'),beforeOffline,'unreachable server was saved');
 assert.ok(!(await p.rpc('daemon-connection:get')).servers.some(x=>x.name==='offline'));
 await verify(p,'A',local,'high');
 assert.equal(ui.exitCode,null);
 console.log(JSON.stringify({verified:['settings-header switch','multiple remote daemons','same UI process','same local daemon','server-specific harness settings and session histories','local appearance input alerts projects','remote config write','remote terminal survives workspace switching','unreachable target is not saved and preserves active host','no credential in renderer result']}));
})().catch(e=>{console.error(e.message);console.error(problems.slice(-12).join('\n'));process.exitCode=1;}).finally(async()=>{
 for(const ws of sockets) ws.terminate();
 for(const child of children) if(child.exitCode===null) cp.spawnSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,stdio:'ignore'});
 await delay(400);
 fs.rmSync(temp, {recursive:true,force:true,maxRetries:5,retryDelay:250});
});

