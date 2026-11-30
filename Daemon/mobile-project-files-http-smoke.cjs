const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { buildSync } = require('esbuild');
const root=path.resolve(__dirname,'..');
const scratch=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'crew-parity-routes-')));
const random=()=>randomBytes(32).toString('base64url');
const pair=random(), work=random(), marker=random(), origin=new URL('https://crew-parity-fixture.invalid');
let server;
function projectAt(name){const target=path.join(scratch,name);fs.mkdirSync(target);fs.writeFileSync(path.join(target,'README.md'),name);return target;}
async function main(){
  process.env.BDDEVCREW_HOME=scratch;
  const all=path.join(scratch,'routes.cjs');
  buildSync({stdin:{resolveDir:root,loader:'ts',contents:[
    "export {createMobileHttp} from './Daemon/mobileHttp';",
    "export {registerProjects} from './Daemon/projects';",
    "export {registerFileExplorer} from './Daemon/fileExplorer';",
  ].join('\n')},bundle:true,platform:'node',format:'cjs',outfile:all});
  const {createMobileHttp,registerProjects,registerFileExplorer}=require(all);
  const active=projectAt('Existing'), candidate=projectAt('Approved'), forbidden=projectAt('Not approved');
  const alias=path.join(scratch,'Alias');
  fs.symlinkSync(forbidden,alias,process.platform==='win32'?'junction':'dir');
  process.env.BDCREW_MOBILE_PROJECT_CANDIDATES=JSON.stringify([candidate,alias]);
  const methods=new Map();
  const set=(name,fn)=>methods.set(name,fn);
  const mobileCatalog=registerProjects(set);
  registerFileExplorer(set);
  methods.get('daemon-projects:create')({path:active});
  const [primary]=methods.get('daemon-projects:list')();
  const assets=Object.fromEntries(['index.html','app.js','app.css','manifest.webmanifest','sw.js','icon-192.png','icon-512.png','icon-maskable.png'].map(name=>[name,'YQ==']));
  const handler=createMobileHttp({origin,pairing:pair,interactivePairing:work,proxyToken:marker,
    mobileCatalog,assets,invoke:async(method,params,caller)=>{assert.equal(caller.trustedLocal,false);return methods.get(method)(params,caller);}});
  server=http.createServer((req,res)=>void handler(req,res));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  function request(endpoint,params,cookie){
    const body=JSON.stringify(params);
    return new Promise((resolve,reject)=>{
      const req=http.request({host:'127.0.0.1',port:server.address().port,path:'/mobile/api/'+endpoint,method:'POST',headers:{
        Host:origin.host,Origin:origin.origin,'Sec-Fetch-Site':'same-origin','X-Forwarded-Proto':'https','X-BDDevCrew-Mobile-Proxy':marker,
        'Content-Type':'application/json','Content-Length':Buffer.byteLength(body),...(cookie?{Cookie:cookie}:{})
      }},res=>{
        let raw='';res.setEncoding('utf8');res.on('data',v=>raw+=v);
        res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]?.split(';')[0]}));
      });req.on('error',reject);req.end(body);
    });
  }
  const readonly=await request('pair',{code:pair}), editor=await request('pair',{code:work});
  assert.equal(readonly.status,200);assert.equal(editor.status,200);
  const read=(method,params={})=>request('rpc',{method,params},readonly.cookie);
  const rpc=(method,params={})=>request('rpc',{method,params},editor.cookie);
  assert.deepEqual((await read('projects.list')).body.result,[{id:primary.id,name:'Existing'}]);
  assert.equal((await read('projects.candidates')).status,403);
  assert.equal((await read('projects.update',{projectId:primary.id,name:'Must not change'})).status,403);
  const candidates=await rpc('projects.candidates');
  assert.equal(candidates.status,200);
  assert.equal(candidates.body.result.length,1);
  const [allowed]=candidates.body.result;
  assert.deepEqual(Object.keys(allowed).sort(),['id','name']);
  assert.equal(allowed.name,'Approved');
  assert.equal((await rpc('projects.create',{candidateId:allowed.id,path:forbidden})).status,400);
  assert.equal((await rpc('projects.create',{candidateId:'1'.repeat(64)})).status,403);
  assert.equal((await rpc('projects.create',{candidateId:allowed.id})).status,200);
  assert.deepEqual((await rpc('projects.candidates')).body.result,[]);
  const [old,added]=(await rpc('projects.list')).body.result;
  assert.equal(old.id,primary.id);
  assert.equal((await rpc('projects.update',{projectId:added.id,name:'Renamed',collapsed:true,showHidden:true})).status,200);
  assert.equal((await rpc('projects.move',{projectId:added.id,direction:-1})).status,200);
  assert.deepEqual((await rpc('projects.list')).body.result[0],{id:added.id,name:'Renamed',collapsed:true,showHidden:true});
  assert.equal((await rpc('sessions.list',{projectId:added.id,limit:9})).status,400);
  assert.equal((await rpc('sessions.list',{projectId:added.id,limit:10})).status,200);
  const requestFile={projectId:added.id,path:'README.md'};
  const file=(await rpc('files.read',requestFile)).body.result;
  assert.equal(file.text,'Approved');
  assert.equal((await read('files.write',{...requestFile,text:'readonly',revision:file.revision})).status,403);
  assert.equal((await rpc('files.read',{...requestFile,path:'../Not approved/README.md'})).status,403);
  fs.writeFileSync(path.join(candidate,'README.md'),'changed elsewhere');
  const conflict=await rpc('files.write',{...requestFile,text:'new unsaved',revision:file.revision});
  assert.equal(conflict.status,409);assert.equal(conflict.body.error.code,'FILE_CONFLICT');
  assert.equal(fs.readFileSync(path.join(candidate,'README.md'),'utf8'),'changed elsewhere');
  const latest=(await rpc('files.read',requestFile)).body.result;
  assert.equal((await rpc('files.write',{...requestFile,text:'saved in fixture',revision:latest.revision})).status,200);
  assert.equal((await rpc('projects.remove',{projectId:added.id})).status,200);
  assert.equal(fs.readFileSync(path.join(candidate,'README.md'),'utf8'),'saved in fixture');
  assert.equal((await rpc('files.read',requestFile)).status,403);
  console.log('PASS actual HTTP handlers: paired scopes, allowlisted root without path exposure or junction, rename/reorder/remove, limits, folder confinement, 409 preserves existing bytes and fresh UTF-8 save');
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>{server?.close();fs.rmSync(scratch,{recursive:true,force:true});});
