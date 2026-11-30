import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [version, baseline, keyFile, launcherElectronSha] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !/^[a-f0-9]{64}$/.test(baseline ?? '') || !keyFile) {
  throw new Error('Usage: node Daemon/pack-patch.mjs <patch X.Y.Z> <baseline SHA-256> <Ed25519 private key file> [Electron official ZIP SHA256 to include launcher]');
}
const rootKey = path.relative(root, fs.realpathSync(keyFile));
if (!path.isAbsolute(rootKey) && !rootKey.startsWith('..' + path.sep)) throw new Error('Keep the signing key outside the checkout.');
const key = createPrivateKey(fs.readFileSync(keyFile));
if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 signing key.');

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
function builtFiles(dir) {
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const file = dir + '/' + entry.name;
    if (!/^[A-Za-z0-9_./-]+$/.test(file) || entry.isSymbolicLink()) throw new Error('Invalid built file: ' + file);
    if (entry.isDirectory()) return builtFiles(file);
    return entry.isFile() && !file.endsWith('.map') ? [file] : [];
  });
}
const files = [...builtFiles('dist'), ...builtFiles('dist-electron')]
  .filter((file) => file.startsWith('dist/') || /^dist-electron\/(?:[A-Za-z0-9_-]+\.cjs|pty_helper\.py)$/.test(file)).sort();
for (const file of ['dist/index.html', 'dist-electron/main.cjs', 'dist-electron/preload.cjs', 'dist-electron/daemon.cjs', 'dist-electron/bootstrap.cjs']) {
  if (!files.includes(file)) throw new Error('Run npm run build first; missing ' + file);
}
const folder = path.join(root, 'release', 'patch-' + version);
fs.mkdirSync(path.dirname(folder), { recursive: true });
fs.mkdirSync(folder);
try {
  const asset = 'BDDevCrew-app-' + version + '.zip';
  const archive = path.join(folder, asset);
  const launcherDir = path.join(folder, 'launcher-stage');
  const launcherArgs = [];
  if (launcherElectronSha !== undefined) {
    if (process.platform !== 'win32' || process.arch !== 'x64' || !/^[a-f0-9]{64}$/.test(launcherElectronSha)) {
      throw new Error('Launcher patches require Windows x64 and an official Electron SHA-256.');
    }
    const lock = fs.readFileSync(path.join(root, 'package-lock.json'));
    const runtime = JSON.parse(lock).packages['node_modules/electron'].version;
    const pub = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url').toString('base64');
    const expected = createHash('sha256').update(lock).update(launcherElectronSha).update(pub).update('portable-base-layout-2').digest('hex');
    if (expected !== baseline) throw new Error('Launcher and portable baseline do not match.');
    fs.mkdirSync(launcherDir);
    const exe = path.join(launcherDir, 'crew-launcher.exe');
    execFileSync('go.exe', ['build', '-trimpath', '-ldflags',
      `-H=windowsgui -s -w -X main.publicKey=${pub} -X main.electronVersion=${runtime} -X main.electronSHA=${launcherElectronSha}`, '-o', exe, '.'],
      { cwd: path.join(root, 'Daemon', 'portable'), env: { ...process.env, CGO_ENABLED: '0' }, stdio: 'inherit' });
    const signed = Buffer.concat([Buffer.from('BDDevCrew Windows x64 launcher v1\n'), fs.readFileSync(exe)]);
    fs.writeFileSync(path.join(launcherDir, 'crew-launcher.sig'), sign(null, signed, key).toString('base64') + '\n');
    launcherArgs.push('-C', launcherDir, 'crew-launcher.exe', 'crew-launcher.sig');
  }
  if (process.platform === 'win32') {
    execFileSync('tar.exe', ['--format', 'zip', '-cf', archive, '-C', root, ...files, ...launcherArgs], { cwd: root });
  } else {
    execFileSync('zip', ['-q', archive, ...files], { cwd: root });
  }
  if (launcherArgs.length) fs.rmSync(launcherDir, { recursive: true });
  const zip = fs.readFileSync(archive);
  const manifest = Buffer.from(JSON.stringify({
    schema: 1, version, baseline, asset, bytes: zip.length, sha256: hash(zip),
  }) + '\n');
  fs.writeFileSync(path.join(folder, 'bddevcrew-patch.json'), manifest);
  fs.writeFileSync(path.join(folder, 'bddevcrew-patch.sig'), sign(null, manifest, key).toString('base64') + '\n');
  console.log(JSON.stringify({ version, files: files.length, archiveBytes: zip.length }));
} catch (error) {
  fs.rmSync(folder, { recursive: true, force: true });
  throw error;
}
