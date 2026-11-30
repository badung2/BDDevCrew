import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [version, runtimeDigest] = process.argv.slice(2);
if (process.platform !== 'win32' || process.arch !== 'x64' || !/^\d+\.\d+\.\d+$/.test(version ?? '') ||
    !/^[a-f0-9]{64}$/.test(runtimeDigest ?? '')) {
  throw new Error('Usage (Windows x64): node Daemon/pack-portable.mjs <version> <Electron official ZIP SHA256>');
}
const type = JSON.parse(fs.readFileSync(path.join(root,'package-lock.json')));
const runtime = type.packages['node_modules/electron'].version;
const keyFolder = path.join(os.homedir(), '.BDDevCrew', 'release-signing');
const keyFile = path.join(keyFolder, 'patch.ed25519.pem');
fs.mkdirSync(keyFolder, { recursive: true, mode: 0o700 });
if (!fs.existsSync(keyFile)) {
  const { privateKey } = generateKeyPairSync('ed25519');
  fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag:'wx', mode: 0o600 });
}
const key = createPrivateKey(fs.readFileSync(keyFile));
if(key.asymmetricKeyType!=='ed25519') throw new Error('Invalid signing key');
const pub = Buffer.from(createPublicKey(key).export({ format:'jwk' }).x, 'base64url').toString('base64');
const baseline = createHash('sha256').update(fs.readFileSync(path.join(root,'package-lock.json')))
  .update(runtimeDigest).update(pub).update('portable-base-layout-2').digest('hex');
const releases = path.join(root,'release');
fs.mkdirSync(releases,{recursive:true});
const stage = fs.mkdtempSync(path.join(releases,'.portable-build-'));
const output = path.join(releases,'BDDevCrew-portable-' + version + '-win-x64.zip');
try {
  if(fs.existsSync(output)) throw new Error('Archive already exists: '+output);
  const app = path.join(stage,'app');
  const seed = path.join(app,'seed');
  const initial = path.join(app,'versions',version);
  fs.mkdirSync(initial,{recursive:true});
  fs.mkdirSync(seed,{recursive:true});
  fs.writeFileSync(path.join(app,'baseline.txt'),baseline+'\n');
  fs.writeFileSync(path.join(app,'current.txt'),version+'\n');
  const packageJson = {name:'bddevcrew', productName:'BDDevCrew', version, main:'dist-electron/bootstrap.cjs'};
  for(const dir of [seed,initial]){
    fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify(packageJson)+'\n');
    for(const n of ['assets','bundled-plugins']) fs.cpSync(path.join(root,n),path.join(dir,n),{recursive:true,filter:p=>!p.endsWith('.map')});
  }
  fs.copyFileSync(path.join(root,'LICENSE'),path.join(stage,'LICENSE'));
  fs.copyFileSync(path.join(root,'Daemon','README.md'),path.join(stage,'README.md'));
  fs.writeFileSync(path.join(stage,'start_serv.bat'),'@echo off\r\nchcp 65001 >nul\r\nstart "" /b /wait "%~dp0BDDevCrew.exe" --serv %*\r\n');
  for(const n of ['dist','dist-electron'])fs.cpSync(path.join(root,n),path.join(initial,n),{recursive:true,filter:p=>!p.endsWith('.map')});

  const done=new Set();
  function dep(name,parent,optional=false) {
    if(name.startsWith('@anthropic-ai/claude-agent-sdk-')) return;
    let base=parent, found;
    while(base===root||base.startsWith(root+path.sep)){
      const candidate=path.join(base,'node_modules',name);
      if(fs.existsSync(path.join(candidate,'package.json'))){found=candidate; break}
      base=path.dirname(base);
    }
    if(!found){if(optional)return; throw new Error('Missing dependency '+name)}
    if(done.has(found))return;done.add(found);
    const meta=JSON.parse(fs.readFileSync(path.join(found,'package.json')));
    fs.cpSync(found,path.join(app,path.relative(root,found)), {recursive:true, filter:p=>{
      if(p===found)return true;
      const relative=path.relative(found,p).replaceAll('\\','/');
      return !relative.endsWith('.pdb')&&!relative.endsWith('.map')&&path.basename(p)!=='node_modules'&&
        (name!=='node-pty'||!/^prebuilds\/(?!win32-x64(?:\/|$))/.test(relative));
    }});
    for(const n of Object.keys(meta.dependencies||{}))dep(n,found,n in (meta.optionalDependencies||{}));
    for(const n of Object.keys(meta.optionalDependencies||{}))dep(n,found,true);
  }
  const full=JSON.parse(fs.readFileSync(path.join(root,'package.json')));
  for(const n of [...Object.keys(full.dependencies),'esbuild'])dep(n,root);
  execFileSync('go.exe',['build','-trimpath','-ldflags',`-H=windowsgui -s -w -X main.publicKey=${pub} -X main.electronVersion=${runtime} -X main.electronSHA=${runtimeDigest}`,'-o',path.join(stage,'BDDevCrew.exe'),'.'],
    {cwd:path.join(root,'Daemon','portable'), env:{...process.env,CGO_ENABLED:'0'},stdio:'inherit'});
  const temporary=path.join(stage,'portable.zip');
  execFileSync('tar.exe',['--format','zip','-cf',temporary,'-C',stage,'BDDevCrew.exe','start_serv.bat','LICENSE','README.md','app']);
  fs.renameSync(temporary,output);
  console.log(JSON.stringify({version,runtime,baseline,output,zipBytes:fs.statSync(output).size}));
} finally {fs.rmSync(stage,{recursive:true,force:true});}
