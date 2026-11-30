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
 const directory=path.join(temp,label);
 const configDir=path.join(directory,'claude');
 const sessions=path.join(configDir,'projects','fixture');
 fs.mkdirSync(sessions,{recursive:true});
 for (const project of ['One','Two','Unregistered']) fs.mkdirSync(path.join(directory,project),{recursive:true});
 const twoHours=2*60*60*1000, now=Date.now();
 const session=(name,project,promptTime,modTime)=>{
  const file=path.join(sessions,crypto.randomUUID()+'.jsonl'), cwd=path.join(directory,project);
  fs.writeFileSync(file,JSON.stringify({type:'user',timestamp:new Date(promptTime).toISOString(),cwd,message:{content:label+' '+name}})+'\n');
  fs.utimesSync(file,new Date(modTime),new Date(modTime));
 };
 session('OLDER','One',now-2*twoHours,now-1);
 session('NEWER','One',now-twoHours,now-10000);
 session('TWO','Two',now-twoHours,now-5000);
 session('UNREGISTERED','Unregistered',now-500,now-500);
 const prefs=path.join(directory,'.gemini','antigravity');
 fs.mkdirSync(prefs,{recursive:true});
 fs.writeFileSync(path.join(prefs,'agy-desk-plugins.json'),JSON.stringify({schemaVersion:1,mounts:[],slots:{},plugins:{
  'agent-claude':{config:{configDir,defaultEffort:effort}},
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
 return {name:label, url:'ws://127.0.0.1:'+port+'/bddevcrew', pairingCode:code, process:p, profile, logs:()=>logs};
}
async function page(debug, exclude){
 const t=await until(async()=>{const r=await fetch('http://127.0.0.1:'+debug+'/json/list');return (await r.json()).find(x=>x.type==='page'&&x.url.includes('desk-app')&&x.id!==exclude);});
 const ws=new WS(t.webSocketDebuggerUrl);sockets.push(ws);
 await new Promise((res,rej)=>{ws.on('open',res);ws.on('error',rej)});
 let id=0;
 const cdp=(method,params)=>new Promise((res,rej)=>{
  const rid=++id;const f=(data)=>{const m=JSON.parse(data);if(m.id!==rid)return;ws.off('message',f);clearTimeout(timer);if(m.error||m.result?.exceptionDetails)rej(Error(m.result?.exceptionDetails?.exception?.description||m.error?.message||'evaluation error'));else res(m.result);};
  const timer=setTimeout(()=>{ws.off('message',f);rej(Error('eval timeout'));},22000);
  ws.on('message',f);ws.send(JSON.stringify({id:rid,method,params}),err=>{if(err){clearTimeout(timer);ws.off('message',f);rej(err)}});
 });
 const evalJS=async(expression)=>(await cdp('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true})).result?.value;
 await until(()=>evalJS('Boolean(window.deskKernel && document.querySelector("#root")?.children.length)'));
 return {id:t.id,evalJS,cdp,rpc:(method,payload)=>evalJS('window.deskKernel.rpc.invoke('+JSON.stringify(method)+','+(JSON.stringify(payload)??'undefined')+')')};
}
(async()=>{
 const a=await daemon('A','low'),b=await daemon('B','medium');
 const local=writeProfile('Local','high'), debug=await free();
 start(['.','--remote-debugging-port='+debug],local,{BDDEVCREW_PORT:String(await free())});
 let p=await page(debug);
 const click=(type,label)=>p.evalJS(`(()=>{const x=[...document.querySelectorAll(${JSON.stringify(type)})].find(x=>x.textContent.trim()===${JSON.stringify(label)});if(!x)return false;x.click();return true})()`);
 const project=(tag,action='click')=>p.evalJS(`(()=>{const x=[...document.querySelectorAll('button[aria-expanded]')].find(x=>x.textContent.trim()===${JSON.stringify(tag)});if(!x)return false;${action==='context'?'x.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true,clientX:130,clientY:125}));':'x.click();'}return true})()`);
 const row=(name)=>p.evalJS(`[...document.querySelectorAll('[title]')].some(e=>e.title.endsWith(' '+${JSON.stringify(name)}))`);
 const context=(name)=>p.evalJS(`(()=>{const x=[...document.querySelectorAll('[title]')].find(e=>e.title.endsWith(' '+${JSON.stringify(name)}));if(!x)return false;x.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:130,clientY:140}));return true})()`);
 const within=(name)=>p.evalJS(`(()=>{const x=[...document.querySelectorAll('button[aria-expanded]')].find(x=>x.textContent.trim()===${JSON.stringify(name)});return x?.parentElement?.parentElement?.innerText||''})()`);
 const where=(state)=>state.activeId||'local';
 const switchTo=async(id)=>{
  const old=p.id;
  await p.evalJS("window.deskKernel.rpc.invoke('daemon-connection:set',"+JSON.stringify({action:'select',id})+").catch(console.error);true");
  p=await page(debug,old);
 };
 const rpc=(method,hostId,payload={})=>p.rpc('daemon-projects:'+method,{...payload,hostId});
 const register=async (host,dir,name)=>await rpc('create',host,{path:path.join(dir,name),name});
 for(const host of [a,b]) await p.rpc('daemon-connection:set',{action:'save',name:host.name,url:host.url,pairingCode:host.pairingCode});
 const mapping=(await p.rpc('daemon-connection:get')).servers;
 const idA=mapping.find(x=>x.name==='A').id,idB=mapping.find(x=>x.name==='B').id;
 const localEntries=await register('local',local,'One');
 assert.ok(localEntries.find(v=>v.name==='One'));
 console.log('Local catalog ready');
 const localRows=await p.rpc('agent-claude:sessions.list',{limit:20});
 assert.ok(localRows.find(x=>x.title==='Local NEWER'),'local Claude history missing fixture');
 console.log(JSON.stringify({localProject:localEntries.find(x=>x.name==='One').path,sessionRoot:localRows.find(x=>x.title==='Local NEWER').cwd}));
 await p.evalJS("document.querySelector('button[title=새로고침]')?.click();true");
 await until(()=>row('Local NEWER')).catch(async err=>{console.log((await p.evalJS('document.body.innerText')).slice(0,1800));throw err});
 console.log('Local sidebar rendered');
 assert.equal(await row('Local UNREGISTERED'),false);
 await switchTo(idA);
 assert.equal(where(await p.rpc('daemon-connection:get')),idA);
 assert.equal((await rpc('list',idA)).length,0);
 assert.equal(await row('A NEWER'),false);
 const [one]=await register(idA,a.profile,'One');
 await register(idA,a.profile,'Two');
 await p.evalJS("document.querySelector('button[title=새로고침]')?.click();true");
 await until(()=>row('A TWO'));
 const visible=await within('One');
 assert.match(visible,/A NEWER[\s\S]*A OLDER/);
 assert.equal(await row('A UNREGISTERED'),false);
 assert.equal(await row('Local NEWER'),false);
 const fixtureDir=path.join(a.profile,'claude','projects','fixture');
 const fixture=fs.readdirSync(fixtureDir).map(name=>path.join(fixtureDir,name)).find(file=>JSON.parse(fs.readFileSync(file,'utf8').trim()).message.content==='A NEWER');
 assert.ok(fixture);
 const qa = require('../tests/fixtures/a2ui-card-fixture.cjs').answer;
 const appendAnswer=(text)=>fs.appendFileSync(fixture,JSON.stringify({type:'assistant',timestamp:new Date().toISOString(),cwd:path.join(a.profile,'One'),message:{model:'fixture',role:'assistant',content:[{type:'text',text}]}})+'\n');
 appendAnswer(qa);
 const currentRow=(body)=>p.evalJS(`(()=>{const x=[...document.querySelectorAll('[title]')].find(e=>e.title.endsWith(' A NEWER'));if(!x)return false;${body}})()`);
 await until(()=>currentRow("return Boolean(x.querySelector('[data-session-unread]'));"),30000);
 assert.ok(await currentRow("const dot=x.querySelector('[data-session-unread]'), logo=x.querySelector('[data-session-cli-icon=agent-claude]'); if(!dot||!logo)return false;const [r,g,b]=getComputedStyle(dot).backgroundColor.match(/[0-9]+/g).map(Number);return r>g&&r>b&&dot.getBoundingClientRect().right<=logo.getBoundingClientRect().left;"));
 assert.ok(await currentRow('x.click();return true;'));
 await until(()=>currentRow("return !x.querySelector('[data-session-unread]');"));
 const card = '[aria-label="A2UI 응답"]';
 await until(()=>p.evalJS('Boolean(document.querySelector('+JSON.stringify(card)+'))'));
 if(process.argv.includes('--a2ui-interactions')) {
  await require('../tests/fixtures/a2ui-card-fixture.cjs').verify(p, path.basename(fixture,'.jsonl'), () => a.logs());
 }

 assert.match(await within('One'),/A NEWER[\s\S]*A OLDER/);
 console.log('PASS remote unread red dot before CLI logo, visible reply clears, request order unchanged, historical A2UI renders');
 assert.ok(await project('One'));
 await until(async()=>!(await row('A NEWER')));
 assert.equal((await rpc('list',idA)).find(x=>x.id===one.id).collapsed,true);
 await project('One');
 await until(()=>row('A NEWER'));
 assert.ok(await context('A NEWER'));
 assert.ok(await click('button','세션 숨기기'));
 await until(async()=>!(await row('A NEWER')));
 await project('One','context');
 assert.ok(await click('button','숨긴 세션 표시'));
 await until(()=>row('A NEWER'));
 assert.ok(await context('A NEWER'));
 assert.ok(await click('button','세션 숨기기 해제'));
 await project('One','context');
 assert.ok(await click('button','숨긴 세션 표시 끄기'));
 await until(()=>row('A NEWER'));
 await context('A OLDER');
 assert.ok(await click('button','크루 목록에서 삭제'));
 await until(()=>p.evalJS("Boolean(document.querySelector('[role=alertdialog]'))"));
 assert.ok(await click('[role=alertdialog] button','취소'));
 assert.equal(await row('A OLDER'),true);
 await context('A OLDER'); await click('button','크루 목록에서 삭제');
 assert.ok(await click('[role=alertdialog] button','목록에서 삭제'));
 await until(async()=>!(await row('A OLDER')));
 await project('One','context'); await click('button','숨긴 세션 표시');
 const drag=await p.evalJS(`(async()=>{const row=k=>[...document.querySelectorAll('button[aria-expanded]')].find(b=>b.textContent.trim()===k)?.parentElement;
 const src=row('Two'),dest=row('One'),handle=src?.querySelector('[draggable=true]');if(!handle||!dest)return false;
 const dataTransfer=new DataTransfer();const fire=(el,type)=>el.dispatchEvent(new DragEvent(type,{bubbles:true,cancelable:true,dataTransfer,clientY:dest.getBoundingClientRect().top+1}));
 fire(handle,'dragstart');await new Promise(r=>setTimeout(r,120));fire(dest,'dragover');await new Promise(r=>setTimeout(r,120));fire(dest,'drop');return true})()`);
 assert.ok(drag);
 await until(async()=> (await rpc('list',idA))[0].name==='Two');
 await project('One');
 await until(async()=> (await rpc('list',idA))[1].collapsed===true);
 await switchTo(idB);
 assert.deepEqual(await rpc('list',idB),[]);
 await register(idB,b.profile,'One');
 await p.evalJS("document.querySelector('button[title=새로고침]')?.click();true");
 await until(()=>row('B NEWER'));
 assert.equal(await row('A NEWER'),false);
 await switchTo('local');
 await until(()=>row('Local NEWER'));
 assert.deepEqual((await rpc('list','local')).map(p=>p.name),['One']);
 await switchTo(idA);
 assert.deepEqual((await rpc('list',idA)).map(p=>p.name),['Two','One']);
 assert.equal((await rpc('list',idA))[1].collapsed,true);
 await project('One');
 await until(()=>row('A NEWER'));
 assert.equal(await row('A OLDER'),false);
 assert.equal(fs.readdirSync(path.join(a.profile,'claude','projects','fixture')).length,4);
 if(process.argv.includes('--explorer')) {
  const folder=path.join(a.profile,'One'), files=path.join(folder,'src');
  fs.mkdirSync(files,{recursive:true});
  fs.writeFileSync(path.join(files,'main.py'),'def old():\n    return 0\n');
  fs.writeFileSync(path.join(folder,'page.html'),'<meta http-equiv="refresh" content="0;url=https://invalid.test/"><h1>Preview</h1><script>throw 1</script>');
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKMAAAAAASUVORK5CYII=';
  fs.writeFileSync(path.join(folder,'icon.png'),Buffer.from(png,'base64'));
  const fileRPC=(method,path,more={})=>p.rpc('file-explorer:'+method,{hostId:idA,projectId:one.id,path,...more});
  assert.ok((await fileRPC('list','')).entries.some(x=>x.name==='src'));
  await assert.rejects(fileRPC('read','../Two/not-local.txt'));
  await assert.rejects(fileRPC('list','',{hostId:idB}));
  const confirm=await p.evalJS("Boolean(document.querySelector('button[aria-label=\"One 파일 탐색기\"]')?.click() ?? document.querySelector('button[aria-label=\"One 파일 탐색기\"]'))");
  assert.equal(confirm,true);
  const edit="document.querySelector('textarea[aria-label=\"소스 편집기\"]')";
  await until(()=>click('[aria-label="프로젝트 폴더 트리"] button','src'));
  await until(()=>click('[aria-label="프로젝트 폴더 트리"] button','main.py'));
  await until(()=>p.evalJS(edit+"?.value.startsWith('def old')"));
  assert.ok(await p.evalJS("Boolean(document.querySelector('pre[aria-hidden] span'))"));
  const samplePython=JSON.stringify(['def verified():','    return 1',''].join(String.fromCharCode(10)));
  await p.evalJS('(()=>{const x='+edit+'; const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set; setter.call(x,'+samplePython+');x.dispatchEvent(new Event("input",{bubbles:true}));return true})()');
  await until(()=>click('button','저장'));
  await until(()=>fs.readFileSync(path.join(files,'main.py'),'utf8').includes('def verified'));
  await until(()=>click('[aria-label="프로젝트 폴더 트리"] button','icon.png'));
  await until(()=>p.evalJS("Boolean(document.querySelector('img[alt=\"icon.png\"]')?.naturalWidth)"));
  await until(()=>click('[aria-label="프로젝트 폴더 트리"] button','page.html'));
  await until(()=>click('button','미리보기'));
  assert.ok(await p.evalJS(`(()=>{const x=document.querySelector('iframe[title="HTML 정적 미리보기"]');return x?.hasAttribute('sandbox')&&x.srcdoc.includes('Preview')&&!x.srcdoc.includes('http-equiv="refresh"')&&!x.srcdoc.includes('<script>')})()`));
  console.log('PASS Windows Explorer: selected remote project, scoped listing, Python editable/highlighted and saved on server, PNG and static HTML in sandbox');
 }
 console.log('PASS Windows UI: registered-only nesting, prompt order, fold, hide/reveal/unhide, cancel/remove without deleting transcript, drag, local/remote persistence');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{
 for(const ws of sockets)ws.terminate();
 for(const child of children)if(child.exitCode===null)child.kill();
 await delay(300);
 try{fs.rmSync(temp,{recursive:true,force:true,maxRetries:4,retryDelay:75})}catch{}
 process.exit(process.exitCode||0);
});
