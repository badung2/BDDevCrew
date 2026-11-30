const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {createServer} = require('node:http');
const {buildSync} = require('esbuild');
const root = path.resolve(__dirname,'..');
const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].find(fs.existsSync);
assert.ok(chrome,'Chrome is required for the Windows browser verification');
const profile = fs.mkdtempSync(path.join(os.tmpdir(),'crew-parity-files-'));
const rule=fs.readFileSync(path.join(root,'Daemon/mobileHttp.ts'),'utf8').match(/const rule = "([^"]+)";/)?.[1];
assert.ok(rule,'exact shipping Content-Security-Policy missing');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/b4sAAAAASUVORK5CYII=','base64');
const ico=Buffer.alloc(22); ico.writeUInt16LE(1,2);ico.writeUInt16LE(1,4);ico[6]=1;ico[7]=1;ico.writeUInt16LE(1,10);ico.writeUInt16LE(32,12);ico.writeUInt32LE(png.length,14);ico.writeUInt32LE(22,18);
const icoUrl='data:image/x-icon;base64,'+Buffer.concat([ico,png]).toString('base64');
const fixture=`
import React from 'react';
import {createRoot} from 'react-dom/client';
import {MobileFiles} from './Daemon/mobile-web/MobileFiles';
const docs={
 'pkg/a.ts':{kind:'text',path:'pkg/a.ts',text:'const original = true;',revision:'original'},
 'pkg/layout.html':{kind:'text',path:'pkg/layout.html',text:'<h1>HTML sample</h1><script>window.top.__unsafe=1</script><img src="/no-network" alt="x">',revision:'html'},
 'pkg/read.md':{kind:'text',path:'pkg/read.md',text:'# Markdown sample\\n\\n**bold** <script>window.top.__unsafe=1</script>',revision:'md'},
 'pkg/a.ico':{kind:'image',path:'pkg/a.ico',dataUrl:'${icoUrl}'},
};
const rpc=async (method,p)=>{
 if(method==='files.list') return {path:p.path,truncated:false,entries:p.path==='pkg'?
   Object.keys(docs).map(path=>({path,name:path.split('/').at(-1),kind:'file',openable:true,size:42})):
   [{path:'pkg',name:'pkg',kind:'directory',openable:true}]};
 if(method==='files.read') return docs[p.path];
 if(method==='files.write') throw Object.assign(Error('write conflict'),{status:409});
 throw Error(method);
};
const no=()=>{};
createRoot(document.getElementById('root')).render(<MobileFiles project={{id:'fixture',name:'Fixture'}}
 workspaceKey='tab1' interactive={true} refresh={0} rpc={rpc} onDraft={no} onLocation={no}/>);
`;
const outputs=buildSync({absWorkingDir:root,stdin:{contents:fixture,loader:'tsx',resolveDir:root},bundle:true,platform:'browser',
  outdir:'fixture-only',write:false,define:{'process.env.NODE_ENV':'"production"'}}).outputFiles;
const assets=Object.fromEntries(outputs.map(item=>[path.extname(item.path),item.contents]));
assert.ok(assets['.js']&&assets['.css']);
let unexpected=0;
const server=createServer((req,res)=>{
 if(req.url==='/') return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':rule}).end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/bundle.css"><div id="root"></div><script src="/bundle.js" defer></script>');
 if(req.url==='/bundle.js') return res.writeHead(200,{'Content-Type':'text/javascript'}).end(assets['.js']);
 if(req.url==='/bundle.css') return res.writeHead(200,{'Content-Type':'text/css'}).end(assets['.css']);
 if(req.url==='/no-network') unexpected++;
 res.writeHead(404).end();
});
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(func,reason){
 for(let i=0;i<120;i++){try{const result=await func();if(result)return result;}catch{} await sleep(100);}
 throw Error('Timed out: '+reason);
}
(async()=>{
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const url='http://127.0.0.1:'+server.address().port+'/';
 const proc=spawn(chrome,['--headless=new','--no-first-run','--disable-extensions','--disable-background-networking',
  '--remote-debugging-port=0','--window-size=390,780','--user-data-dir='+profile,url],{stdio:'ignore',windowsHide:true});
 let ws;
 try{
  const port=await until(()=>fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split(/\r?\n/)[0],'isolated Chrome');
  const tab=await until(async()=> (await (await fetch('http://127.0.0.1:'+port+'/json/list')).json()).find(x=>x.type==='page'&&x.url===url),'fixture page');
  ws=new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
  let seq=0;
  const pending=new Map();
  ws.addEventListener('message',e=>{const row=JSON.parse(e.data);if(row.id&&pending.has(row.id)){const done=pending.get(row.id);pending.delete(row.id);row.error?done.reject(Error(row.error.message)):done.resolve(row.result);}});
  const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;pending.set(id,{resolve,reject});ws.send(JSON.stringify({id,method,params}));});
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:780,deviceScaleFactor:1,mobile:true});
  const evaluate=async(expression,contextId)=>{const {result,exceptionDetails}=await send('Runtime.evaluate',{expression,...(contextId?{contextId}:{}),returnByValue:true});if(exceptionDetails)throw Error(result.description);return result.value;};
  const click=label=>until(()=>evaluate('Array.from(document.querySelectorAll("button")).find(e=> !e.disabled && e.offsetParent && e.textContent.trim()==='+JSON.stringify(label)+')?.click()===undefined && Array.from(document.querySelectorAll("button")).some(e=> e.textContent.trim()==='+JSON.stringify(label)+')'),label);
  const has=(selector)=>until(()=>evaluate('Boolean(document.querySelector('+JSON.stringify(selector)+'))'),selector);
  await click('pkg');
  for(const name of ['layout.html','read.md']){
    await click(name+'42 B');
    await click('미리보기');
    const want=name==='layout.html'?'HTML sample':'Markdown sample';
    await until(()=>evaluate('document.querySelector(".mfiles-preview h1")?.textContent==='+JSON.stringify(want)),want+' renders under shipping CSP');
    assert.equal(await evaluate('Boolean(window.__unsafe)'),false);
    assert.equal(await evaluate('Boolean(document.querySelector(".mfiles-preview script, .mfiles-preview [src], .mfiles-preview [href]"))'), false);
    await click('뒤로');
  }
  await click('a.ico42 B');
  await until(()=>evaluate('document.querySelector("img.mfiles-image")?.naturalWidth===1'),'ICO actually renders');
  await click('뒤로');
  await click('a.ts42 B');
  await has('.mfiles-token-accent'); await click('편집');
  await evaluate('(()=>{const t=document.querySelector("textarea");const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set; setter.call(t,"const changed = false;");t.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await click('저장');
  await until(()=>evaluate('document.querySelector("[role=alert]")?.textContent.includes("다른 곳에서")'), 'conflict status');
  assert.match(await evaluate('document.querySelector("textarea").value'),/changed/);
  assert.equal(await evaluate('document.documentElement.scrollWidth<=window.innerWidth'),true);
  assert.equal(unexpected,0);
  console.log('PASS 390px browser: nested tree, HTML/Markdown under shipping CSP without network/scripts, ICO, syntax, 409 preserves draft, no horizontal overflow');
 } finally{ws?.close();proc.kill();server.close();for(let i=0;i<12;i++){try{fs.rmSync(profile,{recursive:true,force:true});break;}catch{await sleep(150);}}}
})().catch(error=>{console.error(error);process.exitCode=1;});
