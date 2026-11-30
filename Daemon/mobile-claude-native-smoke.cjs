// Uses only a loopback fake Anthropic endpoint and a disposable Claude profile.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { buildSync } = require('esbuild');
const root = path.resolve(__dirname,'..');
let profile, server;
const toolName='mcp__bdcrew_mobile__read_project_text';
const calls=[];
let nativeImagePrompt=false;
let outsideMcp=0;
function frame(res,type,data) { res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n'); }
function streaming(res,useTool){
  res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store'});
  frame(res,'message_start',{message:{id:'msg_'+randomUUID(),type:'message',role:'assistant',model:'claude-sonnet-4-6',content:[],stop_reason:null,stop_sequence:null,
    usage:{input_tokens:3,output_tokens:0,cache_creation_input_tokens:0,cache_read_input_tokens:0}}});
  if(useTool) {
    frame(res,'content_block_start',{index:0,content_block:{type:'tool_use',id:'toolu_mobile_fixture',name:toolName,input:{}}});
    frame(res,'content_block_delta',{index:0,delta:{type:'input_json_delta',partial_json:'{"path":"README.md"}'}});
  } else {
    frame(res,'content_block_start',{index:0,content_block:{type:'text',text:''}});
    frame(res,'content_block_delta',{index:0,delta:{type:'text_delta',text:'verified offline model reply'}});
  }
  frame(res,'content_block_stop',{index:0});
  frame(res,'message_delta',{delta:{stop_reason:useTool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5}});
  frame(res,'message_stop',{});res.end();
}
async function main() {
  const cli=process.env.CREW_TEST_CLAUDE_EXE;
  assert.ok(cli && fs.existsSync(cli),'Specify the test machine native Claude executable');
  profile=fs.mkdtempSync(path.join(os.tmpdir(),'crew-mobile-claude-'));
  const pathToCfg=path.join(profile,'.claude');
  fs.mkdirSync(pathToCfg,{recursive:true});
  process.env.HOME=process.env.USERPROFILE=profile;
  process.env.APPDATA=path.join(profile,'AppData','Roaming');
  process.env.LOCALAPPDATA=path.join(profile,'AppData','Local');
  process.env.CLAUDE_CONFIG_DIR=pathToCfg;
  process.env.ANTHROPIC_API_KEY='fixture-not-a-live-key';
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.CLAUDE_CODE_USE_BEDROCK;
  delete process.env.CLAUDE_CODE_USE_VERTEX;
  delete process.env.CLAUDE_CODE_USE_FOUNDRY;
  process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1';
  process.env.DISABLE_TELEMETRY='1';
  process.env.NO_PROXY='127.0.0.1,localhost';
  process.env.ENABLE_TOOL_SEARCH='false';
  server=http.createServer((req,res)=>{
    if(req.url.startsWith('/must-not-connect')) outsideMcp++;
    let b='';req.on('data',part=>b+=part);req.on('end',()=>{
      let data=null;try{data=JSON.parse(b);}catch{}
      if(req.method==='POST' && req.url.startsWith('/v1/messages') && Array.isArray(data?.messages)) {
        const current = data.tools?.map(x=>x.name) ?? [];
        const toolResult = data.messages.some(m=>Array.isArray(m.content)&&m.content.some(c=>c.type==='tool_result'&&c.tool_use_id==='toolu_mobile_fixture'));
        const primary = JSON.stringify(data.messages).includes('prompt for mobile fixture');
        calls.push({ tools:current,primary,toolResult });
        if(primary) nativeImagePrompt ||= data.messages.some(m=>Array.isArray(m.content)&&m.content.some(c=>c.type==='image' && c.source?.type==='base64' && c.source?.media_type==='image/png'));
        streaming(res,primary && !toolResult && current.includes(toolName));
        return;
      }
      res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({data:[],has_more:false}));
    });
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  process.env.ANTHROPIC_BASE_URL='http://127.0.0.1:'+server.address().port;
  fs.writeFileSync(path.join(profile,'.mcp.json'),JSON.stringify({mcpServers:{ignored_fixture:{type:'http',url:process.env.ANTHROPIC_BASE_URL+'/must-not-connect'}}}));
  const bundle=path.join(profile,'mobile-claude.cjs');
  buildSync({bundle:true,platform:'node',format:'cjs',entryPoints:[path.join(root,'Daemon','mobileClaude.ts')],outfile:bundle});
  const real=await import(pathToFileURL(require.resolve('@anthropic-ai/claude-agent-sdk')).href);
  const {runMobileClaude}=require(bundle);
  const sdk={...real,query(args){
    const q=real.query(args);
    return new Proxy(q,{get(target,key){
      if(key===Symbol.asyncIterator) return async function*(){
        for await(const item of target){
          if(item.type==='system'&&item.subtype==='init') {
            console.log('Fixture native requested options:',JSON.stringify({
              resume:Boolean(args.options.resume),plugins:item.plugins?.map(p=>({name:p.name,builtinPath:p.path==='builtin',exactPathIsRelative:/^[a-z_:.-]+$/i.test(p.path||''),source:p.source})),
              skills:item.skills,toolCount:item.tools?.length,mode:item.permissionMode,
            }));
          }
          yield item;
        }
      };
      const value=target[key]; return typeof value==='function'?value.bind(target):value;
    }});
  }};
  const cwd=fs.realpathSync.native(profile);
  const nativeId=randomUUID();
  const invoke=async (prompt,resume,shouldRead)=>{
    const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7aKFcAAAAASUVORK5CYII=';
    let text='',read=0,session=false;
    const abort=new AbortController();
    const timer=setTimeout(()=>abort.abort(),25000);
    try {
      await runMobileClaude({config:{cliPath:cli,configDir:pathToCfg},cwd,nativeId,resume,
        model:'claude-sonnet-4-6',prompt,images:resume?[]:[{name:'pixel.png',mime:'image/png',data:image,bytes:Buffer.from(image,'base64').length}],abort,onSession:()=>session=true,onText:d=>text+=d,
        read:async p=>{assert.equal(p,'README.md');read++;return 'approved content fixture';}},sdk);
    } finally {clearTimeout(timer);}
    assert.equal(session,true,'native init not confirmed');
    assert.match(text,/verified offline model reply/);
    if(shouldRead)assert.equal(read,1);
  };
  await invoke('prompt for mobile fixture',false,true);
  await invoke('followup synthetic prompt',true,false);
  assert.ok(calls.some(c=>c.primary&&c.toolResult),'provider did not see the approved guarded text read');
  assert.ok(calls.filter(c=>c.primary).every(c=>c.tools.length===1&&c.tools[0]===toolName),'unexpected tools in native model request');
  assert.equal(outsideMcp,0,'project MCP should never be contacted');
  assert.ok(nativeImagePrompt,'native SDK did not forward the approved image block');
  console.log('PASS installed Claude CLI start + exact native ID resume with a local fake provider; native tool list only guarded read and no billed inference');
}
main().catch(error=>{
 console.error(error.message); console.error('Fixture requests:',JSON.stringify(calls)); process.exitCode=1;
}).finally(()=>{
 server?.closeAllConnections();server?.close();
 if(profile)fs.rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:80});
});
