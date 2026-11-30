const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { buildSync } = require('esbuild');

const cli = process.argv[2];
assert.ok(cli && path.isAbsolute(cli));
const scratch = fs.mkdtempSync(path.join(os.tmpdir(),'crew-mobile-codex-test-'));
const root = path.join(scratch, 'crew');
fs.mkdirSync(root);
const observed = [];
const canned = 'fixture reply';
let inputCount = 0;
const fakeKey = 'fixture-test-only-key-not-valid';
const server = http.createServer((req, res) => {
  let text = '';
  req.on('data', b => text += b);
  req.on('end', () => {
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer ' + fakeKey) {
      observed.push({unexpected: req.url, validAuthorization: req.headers.authorization === 'Bearer ' + fakeKey});
      res.writeHead(403).end();
      return;
    }
    const body = JSON.parse(text);
    inputCount += 1;
    observed.push({ model: body.model, tools: body.tools.map(tool => tool.name ?? tool.type) });
    const response = { id: 'resp_local_fixture_' + inputCount, created_at: 1, object: 'response', model: body.model, status: 'completed', output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2, input_tokens_details: {cached_tokens:0}, output_tokens_details: {reasoning_tokens:0} }};
    const message = { id: 'msg_local_fixture_' + inputCount, type: 'message', role: 'assistant', status: 'completed',
      content: [{ type:'output_text', text:canned, annotations:[] }] };
    res.writeHead(200, {'content-type':'text/event-stream','connection':'close'});
    for (const event of [
      { type:'response.created', response:{...response,status:'in_progress'} },
      { type:'response.output_item.added', output_index:0, item:{...message,status:'in_progress',content:[]} },
      { type:'response.output_text.delta', output_index:0, content_index:0, item_id:message.id, delta:canned },
      { type:'response.output_item.done', output_index:0, item:message },
      { type:'response.completed', response:{...response,output:[message]} },
    ]) res.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    res.end();
  });
});
async function main() {
  await new Promise((yes,no) => { server.once('error',no); server.listen(0,'127.0.0.1',yes); });
  const input = fs.readFileSync(path.join(__dirname,'mobileCodex.ts'),'utf8');
  const literal = "'https://api.openai.com/v1'";
  assert.equal(input.split(literal).length,2);
  const contents = input.replace(literal, "'http://127.0.0.1:"+server.address().port+"/v1'");
  const bundle = path.join(scratch,'adapter.cjs');
  buildSync({stdin:{contents,sourcefile:'mobileCodex.test.ts',resolveDir:__dirname,loader:'ts'},
    platform:'node',format:'cjs',bundle:true,outfile:bundle});
  process.env.BDDEVCREW_HOME = root;
  process.env.BDDEVCREW_MOBILE_CODEX_CLI = cli;
  process.env.BDDEVCREW_MOBILE_CODEX_MODEL = 'gpt-5';
  process.env.BDDEVCREW_MOBILE_CODEX_EFFORT = 'medium';
  delete process.env.BDDEVCREW_MOBILE_CODEX_ENABLE;
  delete process.env.BDDEVCREW_MOBILE_CODEX_API_KEY;
  const api = require(bundle);
  assert.equal(api.mobileCodexOptions(),null);
  const p1 = randomUUID(), p2 = randomUUID(), unowned = randomUUID();
  process.env.BDDEVCREW_MOBILE_CODEX_ENABLE = '1';
  assert.equal(api.mobileCodexOptions(),null);
  process.env.BDDEVCREW_MOBILE_CODEX_API_KEY = fakeKey;
  assert.deepEqual(api.mobileCodexOptions(),{model:'gpt-5',efforts:['default','medium']});
  assert.equal(api.canResumeMobileCodex(p1, unowned), false);
  const base = { projectId:p1,prompt:'synthetic control',model:'gpt-5',effort:'medium',
    resume:false,abort:new AbortController().signal,onSession:()=>{},onText:()=>{} };
  await assert.rejects(api.runMobileCodex({...base,resume:true,nativeId:unowned}),/not verified/);
  await assert.rejects(api.runMobileCodex({...base,model:'gpt-unapproved'}),/unavailable/);
  await assert.rejects(api.runMobileCodex({...base,effort:'high'}),/unavailable/);
  assert.equal(inputCount,0);

  let nativeId, text='';
  await api.runMobileCodex({...base,onSession:id=>{nativeId=id},onText:delta=>text+=delta});
  assert.equal(text, canned);
  assert.match(nativeId,/^[a-f0-9-]{36}$/);
  assert.equal(api.canResumeMobileCodex(p1,nativeId),true);
  assert.equal(api.canResumeMobileCodex(p2,nativeId),false);
  assert.equal(await api.loadMobileCodexSession(p2,nativeId),null);
  await assert.rejects(api.runMobileCodex({...base,projectId:p2,resume:true,nativeId}),/not verified/);
  assert.equal(api.listMobileCodexSessions(p1)[0].conversationId,nativeId);
  assert.deepEqual(api.listMobileCodexSessions(p2),[]);
  delete require.cache[bundle];
  const restarted = require(bundle);
  let confirmed, resumed='';
  await restarted.runMobileCodex({...base,resume:true,nativeId,prompt:'second synthetic control',
    onSession:id=>{confirmed=id},onText:delta=>resumed+=delta});
  assert.equal(confirmed,nativeId);
  assert.equal(resumed,canned);
  assert.deepEqual(observed,[{model:'gpt-5',tools:['request_user_input']},{model:'gpt-5',tools:['request_user_input']}]);

  delete process.env.BDDEVCREW_MOBILE_CODEX_API_KEY;
  assert.equal(restarted.mobileCodexOptions(),null);
  const history = await restarted.loadMobileCodexSession(p1,nativeId);
  assert.ok(history);
  assert.deepEqual(history.messages.map(x=>[x.role,x.text]), [['user','synthetic control'],['assistant',canned],
    ['user','second synthetic control'],['assistant',canned]]);
  assert.equal(inputCount,2);
  assert.ok(history.messages.every(x=>!x.tools && !x.thinking && !x.images));
  process.env.BDDEVCREW_MOBILE_CODEX_API_KEY = fakeKey;
  const config = path.join(root,'mobile-codex-v1','codex-home','config.toml');
  fs.appendFileSync(config,'\n# unexpected configuration change\n');
  await assert.rejects(restarted.runMobileCodex({...base,resume:true,nativeId}),/not verified/);
  assert.equal(inputCount,2);
  console.log(JSON.stringify({ newAndSameIdResume:true, noOtherProjectOrDesktop:true, persistedHistoryWithoutCredential:true,
    noEnabledByDefault:true, wrongModelAndEffortDenied:true, unexpectedConfigDenied:true, capturedTools:observed }));
}
main().catch(error=>{console.error(error); const home=path.join(root,'mobile-codex-v1','codex-home'); if(fs.existsSync(home)) console.error(JSON.stringify(fs.readdirSync(home,{withFileTypes:true}).map(d=>({name:d.name,kind:d.isDirectory()?'dir':d.isFile()?'file':'other',links:fs.lstatSync(path.join(home,d.name)).nlink})))); process.exitCode=1;}).finally(()=>{
  server.closeAllConnections();server.close();
  fs.rmSync(scratch,{recursive:true,force:true});
});
