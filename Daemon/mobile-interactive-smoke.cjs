const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, randomBytes } = require('node:crypto');
const { buildSync } = require('esbuild');
const { setTimeout: pause } = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-interactive-'));
const previous = process.env.BDDEVCREW_HOME;
const code = () => randomBytes(32).toString('base64url');
const pairing = code(), interactivePairing = code(), proxyToken = code();
const origin = new URL('https://crew-interactive-fixture.invalid');
const adapterId = 'agent-claude';
const known = randomUUID();
let server, chat;

async function until(check) {
  for (let n = 0; n < 100; n++) {
    const item = await check();
    if (item) return item;
    await pause(30);
  }
  throw Error('Timed out with fixture');
}
async function main() {
  process.env.BDDEVCREW_HOME = profile;
  const file = path.join(profile, 'bundle.cjs');
  buildSync({ stdin: { resolveDir: root, loader: 'ts', contents: [
    "export { createMobileHttp } from './Daemon/mobileHttp';",
    "export { createMobileTurns } from './Daemon/mobileTurns';",
    "export { registerProjects } from './Daemon/projects';",
    "export { registerFileExplorer } from './Daemon/fileExplorer';",
    "export { createTurnInventory } from './Daemon/turnInventory';",
    "export { runMobileClaude } from './Daemon/mobileClaude';",
    "export { normalizeMobileHistory } from './Daemon/mobileHistory';",
  ].join('\n') }, bundle: true, format: 'cjs', platform: 'node', outfile: file });
  const { createMobileHttp, createMobileTurns, registerProjects, registerFileExplorer, createTurnInventory, runMobileClaude, normalizeMobileHistory } = require(file);
  const fixture = fs.realpathSync.native(profile);
  const project = path.join(fixture, 'project'), other = path.join(fixture, 'other');
  fs.mkdirSync(project); fs.mkdirSync(other);
  const readFile = path.join(project, 'README.md'); fs.writeFileSync(readFile, 'approved text');
  const png = Buffer.alloc(24); Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(png); png.write('IHDR',12);
  fs.writeFileSync(path.join(project,'raster.png'),png);
  const table = new Map();
  const calls = [];
  const add = (method, fn) => table.set(method, fn);
  const native = [{ conversationId: known, title:'Fixture conversation', cwd:project, updatedAt:100 }];
  const codexOwned = new Map();
  const codexCalls = [];
  let codexEnabled = false;
  const catalog = registerProjects(add,{sessionSources:()=>[{adapterId,scope:'fixture',scan:()=>native}],
    mobileOnlySessions:projectId=>[...codexOwned.values()].filter(s=>s.projectId===projectId)});
  const inventory = createTurnInventory(()=>{});
  registerFileExplorer(add);
  table.get('daemon-projects:create')({path:project,name:'Fixture'});
  table.get('daemon-projects:create')({path:other,name:'Other'});
  const [p1,p2] = table.get('daemon-projects:list')();
  add('agent-claude:models.catalog', () => ({source:'live',models:[{value:'fixture-model',label:'Fixture',supportedEfforts:['low'],effortAvailability:'reported'}]}));
  const history = [{id:'reply',role:'assistant',text:'old fixture',createdAt:100}];
  add('agent-claude:sessions.load', () => ({messages:history}));
  const invoke = async (method, params, caller) => {
    assert.equal(caller.trustedLocal,false);
    calls.push([method,params]);
    return table.get(method)(params);
  };
  const sdkProbe = (scenario, log) => ({
    tool(name,description,schema,handler) { return {name,handler}; },
    createSdkMcpServer(o) { return o; },
    query({prompt,options}) {
      log.options=options;
      const sdk = {
        initializationResult: async()=>({hooks_applied: scenario !== 'fail-hooks',hook_on_failure_supported:true}),
        mcpServerStatus: async()=>[{name:'bdcrew_mobile',status:'connected'}],
        close() { log.closed=true; },
        async *[Symbol.asyncIterator]() {
          const id=options.resume||options.sessionId;
          log.nativeId=id;
          for await(const item of prompt) log.prompt=item.message.content;
          yield {type:'system',subtype:'init',session_id:id,permissionMode:'default',
            tools:['mcp__bdcrew_mobile__read_project_text'],mcp_servers:[{name:'bdcrew_mobile'}],plugins:[],skills:[],cwd:options.cwd};
          if (scenario === 'wrong-id') {
            yield {type:'assistant',session_id:randomUUID(),message:{content:[{type:'text',text:'wrong'}]}};
          } else {
            const read=options.mcpServers.bdcrew_mobile.tools[0].handler;
            log.blocked = await read({path:'../other/no.txt'});
            log.approved=await read({path:'README.md'});
            if(options.abortController.signal.aborted) return;
            yield {type:'stream_event',session_id:id,event:{type:'content_block_delta',delta:{type:'text_delta',text:options.resume?'continued':'<title>모바일 제목</title>\nnew answer'}}};
            yield {type:'result',subtype:'success',session_id:id};
          }
        },
      };
      return sdk;
    },
  });
  const executions = [];
  chat = createMobileTurns({invoke,config:()=>({defaultModel:'fixture-model'}),sessions:catalog.list,reserve:inventory.reserve,
    codex:{
      options:()=>codexEnabled?{model:'codex-fixture',efforts:['default','low']}:null,
      canResume:(projectId,conversationId)=>codexOwned.get(conversationId)?.projectId===projectId,
      async run(turn){
        assert.equal(turn.abort.aborted,false);
        const conversationId=turn.nativeId||randomUUID();
        if(turn.resume)assert.equal(codexOwned.get(conversationId)?.projectId,turn.projectId);
        codexCalls.push({resume:turn.resume,conversationId,projectId:turn.projectId});
        codexOwned.set(conversationId,{projectId:turn.projectId,conversationId,adapterId:'agent-codex',title:'fixture',updatedAt:Date.now()});
        turn.onSession(conversationId);
        turn.onText(turn.resume?'continued Codex':'<title>코덱스 제목</title>\nnew Codex');
      },
    },runner:async turn => {
    const log={};executions.push(log);
    return runMobileClaude(turn,sdkProbe(turn.prompt.includes('negative provider')?'fail-hooks':'normal',log));
  }});
  const assets=Object.fromEntries(['index.html','app.js','app.css','manifest.webmanifest','sw.js','icon-192.png','icon-512.png','icon-maskable.png'].map(n=>[n,Buffer.from(n).toString('base64')]));
  const handle=createMobileHttp({origin,assets,pairing,interactivePairing,proxyToken,invoke,chat,mobileCatalog:catalog});
  server=http.createServer((req,res)=>void handle(req,res));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const post=(route,body,cookie) => new Promise((resolve,reject) => {
    const encoded=JSON.stringify(body);
    const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:'/mobile/api/'+route,method:'POST',headers:{
      Host:origin.host,'X-Forwarded-Proto':'https','X-BDDevCrew-Mobile-Proxy':proxyToken,Origin:origin.origin,
      'Content-Type':'application/json','Content-Length':Buffer.byteLength(encoded),...(cookie?{Cookie:cookie}:{}) }},res=>{
      let data='';res.setEncoding('utf8');res.on('data',part=>data+=part);res.on('end',()=>{
        try {resolve({status:res.statusCode,headers:new Headers(res.headers),body:JSON.parse(data)});}
        catch {reject(Error('No test JSON at '+route+': '+res.statusCode));}
      });
    });
    req.on('error',reject);req.end(encoded);
  });
  const pair=async (value,scope) => {const r=await post('pair',{code:value});assert.equal(r.status,200);assert.equal(r.body.scope,scope);
    return r.headers.get('set-cookie').split(';')[0];};
  const read = await pair(pairing,'read'), act = await pair(interactivePairing,'interactive'), another = await pair(interactivePairing,'interactive');
  const rpc=(method,params={},owner=act)=>post('rpc',{method,params},owner);
  const base={projectId:p1.id,adapterId,requestId:randomUUID(),prompt:'test mobile',model:'fixture-model',effort:'low',
    phoneFiles:[{name:'note.txt',mime:'text/plain',text:'phone marker'}],a2ui:true};
  const target={projectId:p1.id,adapterId,conversationId:known};
  const api=await rpc('chat.capabilities');
  assert.equal(api.body.result.scope,'interactive');
  const capability=api.body.result.adapters.find(x=>x.id===adapterId);
  assert.deepEqual(capability.models[0].efforts,['low']);
  assert.equal(capability.models[0].source,'live');
  assert.equal(api.body.result.queueMax,3);
  assert.deepEqual(api.body.result.attachments.image.adapters,[adapterId]);
  await rpc('chat.capabilities',{force:true},read);
  await rpc('chat.capabilities',{force:true});
  await rpc('chat.capabilities',{force:true});
  assert.equal(calls.filter(([method,params])=>method==='agent-claude:models.catalog' && params.force).length,1);
  assert.equal(api.body.result.adapters.find(x=>x.id==='agent-codex').enabled,false);
  assert.equal((await rpc('chat.capabilities',{},read)).body.result.adapters[0].enabled,false);
  for(const [method,params] of [['chat.send',base],['chat.approve',{turnId:randomUUID(),requestId:randomUUID(),decision:'allow'}],
     ['sessions.visibility',{...target,action:'hide'}],['sessions.visibility',{...target,action:'remove'}],['files.write',{projectId:p1.id,path:'README.md',text:'no',revision:'a'.repeat(64)}]]) {
    assert.equal((await rpc(method,params,read)).status,403);
  }
  assert.equal((await rpc('chat.send',{...base,prompt:'/shell'})).status,400);
  assert.equal((await rpc('chat.send',{...base,effort:'max'})).status,400);
  assert.equal((await rpc('chat.send',{...base,phoneFiles:[{name:'x.png',mime:'image/png',text:'zzz'}]})).status,400);
  assert.equal((await rpc('chat.send',{...base,attachments:['../other/a.txt']})).status,400);
  assert.equal((await rpc('chat.send',{...base,mode:'turbo'})).status,400);
  assert.equal((await rpc('chat.send',{...base,adapterId:'agent-codex'})).status,409);
  const one=await rpc('chat.send',base);
  assert.equal(one.status,200);const {turnId}=one.body.result;
  assert.deepEqual((await rpc('chat.send',base)).body.result,{turnId});
  assert.equal((await rpc('chat.send',{...base,prompt:'different request'})).status,409);
  assert.equal((await rpc('chat.events',{turnId},another)).status,404);
  const wait=async id=>until(async()=>{const x=(await rpc('chat.events',{turnId:id})).body.result;return x?.pendingPermissions[0] || (x?.state !== 'running' ? x : null);});
  const pending=await wait(turnId);
  assert.equal(pending.summary,'README.md');
  const queued=await rpc('chat.send',{...base,requestId:randomUUID(),prompt:'cancel this queued fixture'});
  const queuedId=queued.body.result.turnId;
  assert.equal((await rpc('chat.events',{turnId:queuedId})).body.result.state,'queued');
  assert.equal((await rpc('chat.events',{turnId:queuedId},another)).status,404);
  await rpc('chat.cancel',{turnId:queuedId});
  assert.equal((await rpc('chat.events',{turnId:queuedId})).body.result.state,'cancelled');
  const pngImage={name:'pixel.png',mime:'image/png',dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7aKFcAAAAASUVORK5CYII='};
  assert.equal((await rpc('chat.send',{...base,requestId:randomUUID(),phoneImages:[{...pngImage,dataUrl:'data:image/png;base64,PHN2Zy8+'}]})).status,400);
  const queuedImage=await rpc('chat.send',{...base,requestId:randomUUID(),prompt:'image fixture',phoneImages:[pngImage]});
  const imageTurnId=queuedImage.body.result.turnId;
  assert.equal((await rpc('chat.events',{turnId:imageTurnId})).body.result.state,'queued');
  assert.equal(calls.filter(([m])=>m==='file-explorer:read').length,0,'no file content read before explicit grant');
  assert.equal((await rpc('chat.approve',{turnId,requestId:pending.requestId,decision:'allow'},another)).status,404);
  assert.equal((await rpc('chat.approve',{turnId,requestId:pending.requestId,decision:'allow'})).status,200);
  assert.equal((await rpc('chat.approve',{turnId,requestId:pending.requestId,decision:'allow'})).status,409);
  const final=await until(async()=>{const x=(await rpc('chat.events',{turnId})).body.result;return x.state==='complete'?x:null;});
  assert.equal(final.text,'new answer');
  assert.deepEqual(final.events.filter(ev=>ev.type==='tool').map(ev=>ev.status),['awaiting','running','complete']);
  assert.equal(executions[0].nativeId,final.conversationId);
  assert.match(executions[0].prompt,/phone marker/);
  const recorded = executions[0].prompt;
  const similar = 'written by the user\n\n[BDDevCrew/mobile-context-v1:not-a-generated-id]\nkeep this';
  history.push({id:'augmented',role:'user',text:recorded,createdAt:200,
    blocks:[{type:'text',text:recorded.slice(0,800)},{type:'text',text:recorded.slice(800)}]});
  history.push({id:'raw',role:'user',text:similar,createdAt:300});
  const reload = (await rpc('chat.load',target)).body.result.messages;
  assert.equal(reload.find(x=>x.id==='raw').text,similar);
  assert.match(reload.find(x=>x.id==='augmented').text,/test mobile\s+\[첨부 파일: note\.txt\]$/u);
  assert.doesNotMatch(JSON.stringify(reload),/phone marker|BDDevCrew\/mobile-context-v1:[0-9a-f]{8}|A2UI DIRECT JSON/);
  const clean = normalizeMobileHistory(history);
  assert.equal(clean[1].text,reload.find(x=>x.id==='augmented').text);
  assert.deepEqual(clean[1].blocks,[{type:'text',text:clean[1].text}]);
  assert.equal(history[1].text,recorded,'native data must not change');
  assert.equal(normalizeMobileHistory(clean),clean,'normalization is idempotent');
  assert.ok(executions[0].blocked.isError);assert.equal(executions[0].approved.content[0].text,'approved text');
  const opts=executions[0].options;
  assert.deepEqual(opts.tools,[]);assert.equal(opts.strictMcpConfig,true);assert.deepEqual(opts.settingSources,[]);
  assert.equal(opts.permissionMode,'default');assert.equal(opts.allowDangerouslySkipPermissions,false);
  assert.equal((await opts.canUseTool('Bash',{},{})).behavior,'deny');
  assert.equal((await opts.hooks.PreToolUse[0].hooks[0]({hook_event_name:'PreToolUse',tool_name:'Bash'})).hookSpecificOutput.permissionDecision,'deny');
  assert.equal(opts.hooks.PreToolUse[0].onFailure,'block');

  const imagePermission=await wait(imageTurnId);
  assert.equal(imagePermission.summary,'README.md');
  await rpc('chat.approve',{turnId:imageTurnId,requestId:imagePermission.requestId,decision:'deny'});
  const endedImage=await until(async()=>{const x=(await rpc('chat.events',{turnId:imageTurnId})).body.result;return x.state==='complete'?x:null;});
  assert.ok(endedImage.events.some(ev=>ev.type==='tool' && ev.status==='denied'));
  const imageBlock=executions[1].prompt.find(block=>block.type==='image');
  assert.equal(imageBlock.source.media_type,'image/png');
  assert.equal(imageBlock.source.data,pngImage.dataUrl.split(',')[1]);
  assert.equal(executions.length,2,'cancelled queued request must not reach SDK');

  const retry=await rpc('chat.send',{...base,requestId:randomUUID(),conversationId:known,prompt:'resume'});
  const rturn=retry.body.result.turnId;const req=await wait(rturn);
  assert.equal(executions.at(-1).options.resume,known);
  await rpc('chat.cancel',{turnId:rturn});
  const cancelled=await rpc('chat.events',{turnId:rturn});assert.equal(cancelled.body.result.state,'cancelled');
  assert.equal((await rpc('chat.approve',{turnId:rturn,requestId:req.requestId,decision:'allow'})).status,409);

  const failed=await rpc('chat.send',{...base,requestId:randomUUID(),prompt:'negative provider'});
  const closed=await wait(failed.body.result.turnId);
  assert.equal(closed.state,'failed');
  assert.equal(executions.at(-1).prompt,undefined);

  const sl=()=>rpc('sessions.list',{projectId:p1.id});
  await until(async()=>(await sl()).body.result.length);
  assert.equal((await rpc('sessions.visibility',{...target,projectId:p2.id,action:'hide'})).status,403);
  assert.equal((await rpc('sessions.visibility',{...target,action:'hide'})).status,200);
  assert.equal((await sl()).body.result.length,0);
  assert.equal((await rpc('sessions.list',{projectId:p1.id,showHidden:true})).body.result[0].visibility,'hidden');
  assert.equal((await rpc('sessions.visibility',{...target,action:'unhide'})).status,200);
  assert.equal((await sl()).body.result.length,1);
  assert.equal((await rpc('sessions.visibility',{...target,action:'remove'})).status,200);
  assert.equal((await rpc('sessions.list',{projectId:p1.id,showHidden:true})).body.result.length,0);
  assert.equal(native[0].conversationId,known);
  const ref={projectId:p1.id,path:'README.md'};
  const revision=(await rpc('files.read',ref)).body.result.revision;
  assert.equal((await rpc('files.write',{...ref,revision,text:'approved edit'})).status,200);
  assert.equal(fs.readFileSync(readFile,'utf8'),'approved edit');
  assert.equal((await rpc('files.write',{...ref,revision,text:'stale'})).status,409);
  assert.equal((await rpc('files.read',{projectId:p1.id,path:'raster.png'},read)).status,403);
  assert.equal((await rpc('files.read',{projectId:p1.id,path:'raster.png'})).body.result.kind,'image');
  codexEnabled=true;
  const codexBase={projectId:p1.id,adapterId:'agent-codex',prompt:'Codex fixture',requestId:randomUUID(),model:'codex-fixture',effort:'low'};
  const report=async (p={})=>(await rpc('chat.capabilities',p)).body.result.adapters.find(x=>x.id==='agent-codex');
  assert.equal((await report()).enabled,true);
  assert.deepEqual((await report()).models[0].efforts,['low']);
  assert.equal((await report({projectId:p1.id,conversationId:known})).canResumeConversation,false);
  assert.equal((await rpc('chat.send',{...codexBase,conversationId:known})).status,409);
  const startCodex=await rpc('chat.send',codexBase);
  assert.equal(startCodex.status,200);
  const initialCodex=await wait(startCodex.body.result.turnId);
  assert.equal(initialCodex.state,'complete');
  assert.equal(initialCodex.text,'new Codex');
  assert.equal((await report({projectId:p1.id,conversationId:initialCodex.conversationId})).canResumeConversation,true);
  assert.equal((await report({projectId:p2.id,conversationId:initialCodex.conversationId})).canResumeConversation,false);
  const codexList=(await sl()).body.result.find(row=>row.adapterId==='agent-codex');
  assert.equal(codexList.title,'코덱스 제목');
  assert.equal(codexList.conversationId,initialCodex.conversationId);
  const follow=await rpc('chat.send',{...codexBase,conversationId:initialCodex.conversationId,requestId:randomUUID()});
  assert.equal(follow.status,200);
  const resumed=await wait(follow.body.result.turnId);
  assert.equal(resumed.state,'complete');
  assert.equal(resumed.text,'continued Codex');
  assert.equal(resumed.conversationId,initialCodex.conversationId);
  assert.equal((await rpc('chat.send',{...codexBase,projectId:p2.id,conversationId:resumed.conversationId,requestId:randomUUID()})).status,409);
  assert.equal((await rpc('sessions.visibility',{projectId:p1.id,adapterId:'agent-codex',conversationId:resumed.conversationId,action:'hide'})).status,200);
  assert.equal((await sl()).body.result.some(row=>row.adapterId==='agent-codex'),false);
  assert.equal(codexCalls.length,2);
  console.log('PASS Codex manager isolated positive capability/start/resume/title/visibility and rejected foreign thread');
  console.log('PASS separate auth migration, strict hook/startup gates and no hosted model call, exact approval, replay isolation, same ID, cancel');
  console.log('PASS registered-only hide/unhide/list removal, revision-checked edit, old read-only denied, FIFO queue, guarded progress, reported effort and image blocks');
}

main().catch(e=>{console.error(e.stack);process.exitCode=1;}).finally(()=>{
  chat?.dispose();server?.closeAllConnections();server?.close();
  if(previous===undefined)delete process.env.BDDEVCREW_HOME;else process.env.BDDEVCREW_HOME=previous;
  fs.rmSync(profile,{recursive:true,force:true});
});
