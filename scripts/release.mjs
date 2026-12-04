import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const repo = 'badung2/BDDevCrew';
const v083Baseline = 'bf4fd477a5879e428e5010d82cea60c9444204dd9a99aeae7820b6ce7cf181f6';
const releaseDir = path.join(root, 'release');
const packagePath = path.join(root, 'package.json');
const lockPath = path.join(root, 'package-lock.json');
const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const step = (message) => console.log('[release] ' + message);
const ensure = (condition, message) => { if (!condition) throw new Error(message); };

function run(command, args, cwd = root) {
  try {
    return execFileSync(command, args, { cwd, encoding: 'utf8', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
  } catch (error) {
    const detail = (error.stderr || error.stdout || '').trim().split(/\r?\n/).slice(-8).join('\n');
    throw new Error(command + ' failed (' + (error.status ?? error.code) + ')' + (detail ? ':\n' + detail : ''));
  }
}
const git = (...args) => run('git', args);
const list = (output) => output.split('\0').filter(Boolean);
const excluded = (name) => /^ARCHITECTURE\.md$|^mixdog(?:\/|$)/i.test(name);
const pathspec = ['.', ':(exclude,icase)ARCHITECTURE.md', ':(exclude,icase)mixdog'];
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function jsonBytes(value, original) {
  const text = JSON.stringify(value, null, 2) + '\n';
  return Buffer.from(original.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text);
}

function assertPublishReady(tag) {
  const branch = git('branch', '--show-current').trim();
  ensure(branch, '--publish does not support detached HEAD.');
  for (const url of git('remote', 'get-url', '--push', '--all', 'origin').trim().split(/\r?\n/)) {
    ensure(/^(?:https:\/\/github\.com\/|git@github\.com:)badung2\/BDDevCrew(?:\.git)?$/i.test(url),
      'Unexpected origin push destination.');
  }
  ensure(!git('diff', '--cached', '--name-only').trim(), 'Review and commit or unstage the existing index before publishing.');
  const head = git('rev-parse', 'HEAD').trim();
  const branches = [...new Set(['refs/heads/main', 'refs/heads/' + branch])];
  const tagRef = 'refs/tags/' + tag;
  const refs = new Map(git('ls-remote', '--refs', 'origin', ...branches, tagRef).trim().split(/\r?\n/)
    .filter(Boolean).map((line) => line.split('\t').reverse()));
  ensure(!refs.has(tagRef), 'Remote tag already exists: ' + tag);
  ensure(refs.has('refs/heads/main'), 'origin/main does not exist.');
  for (const ref of branches) {
    if (!refs.has(ref)) continue;
    try { git('merge-base', '--is-ancestor', refs.get(ref), head); }
    catch { throw new Error('Cannot fast-forward origin/' + ref.slice('refs/heads/'.length) + '; fetch origin and integrate its changes before publishing.'); }
  }
  ensure(!git('tag', '--list', tag).trim(), 'Local tag already exists: ' + tag);
  run('gh', ['auth', 'status', '--hostname', 'github.com']);
  return { branch, head };
}

function main() {
  const { values: opts } = parseArgs({ options: {
    patch: { type: 'boolean' }, full: { type: 'boolean' }, version: { type: 'string' },
    'dry-run': { type: 'boolean' }, 'pack-only': { type: 'boolean' }, publish: { type: 'boolean' },
    notes: { type: 'string' }, 'notes-file': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (opts.help) {
    console.log([
      'Usage: node scripts/release.mjs [--patch | --full] [--version X.Y.Z]',
      '  [--dry-run | --pack-only | --publish] [--notes TEXT | --notes-file PATH]',
      '  --patch (default) preserves package-lock.json; --full bumps both version files.',
      '  --dry-run builds, signs and verifies in a temporary checkout, then removes it.',
      '  --pack-only keeps verified artifacts under release/ without bumping source versions.',
      '  Default: keep artifacts and bump versions locally; --publish also commits, pushes, tags and releases.',
      '  --publish requires an attached branch and fast-forwardable origin branches; review changes before publishing.',
      '  BDDEVCREW_PATCH_BASELINE can select a trusted installed baseline after a full release (default: v0.1.83).',
    ].join('\n'));
    return;
  }
  ensure(!(opts.patch && opts.full), 'Choose only one release mode.');
  ensure([opts['dry-run'], opts['pack-only'], opts.publish].filter(Boolean).length <= 1, 'Choose only one execution option.');
  ensure(opts.notes === undefined || opts['notes-file'] === undefined, 'Choose only one notes option.');
  const dry = opts['dry-run'];
  const originalPackage = fs.readFileSync(packagePath);
  const originalLock = fs.readFileSync(lockPath);
  const pkg = JSON.parse(originalPackage);
  const lock = JSON.parse(originalLock);
  const locked = lock.packages?.[''];
  ensure(pkg.name === 'bddevcrew' && locked?.name === pkg.name && lock.name === pkg.name &&
    versionPattern.test(pkg.version) && versionPattern.test(lock.version) && lock.version === locked.version,
  'Invalid package/lock name or version metadata.');
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    ensure(isDeepStrictEqual(pkg[field] ?? {}, locked[field] ?? {}), field + ' do not match package-lock.json.');
  }
  const parts = (version) => version.split('.').map(BigInt);
  const compare = (a, b) => parts(a).map((n, i) => n - parts(b)[i]).find((n) => n !== 0n) ?? 0n;
  ensure(compare(pkg.version, lock.version) >= 0n, 'package.json is older than the lockfile.');
  const [major, minor, patch] = parts(pkg.version);
  const version = opts.version ?? [major, minor, patch + 1n].join('.');
  ensure(versionPattern.test(version) && compare(version, pkg.version) > 0n, 'Version must be X.Y.Z and newer than package.json.');
  const notes = opts['notes-file'] !== undefined ? fs.readFileSync(opts['notes-file'], 'utf8') : opts.notes ?? 'Release v' + version;
  const runtime = lock.packages['node_modules/electron']?.version;
  ensure(versionPattern.test(runtime), 'Invalid pinned Electron version.');
  if (opts.full) ensure(process.platform === 'win32' && process.arch === 'x64', 'Full releases require Windows x64.');
  const keyFile = fs.realpathSync(path.join(os.homedir(), '.BDDevCrew', 'release-signing', 'patch.ed25519.pem'));
  const relative = path.relative(fs.realpathSync(root), keyFile);
  ensure(relative.startsWith('..' + path.sep) || path.isAbsolute(relative), 'Signing key must be outside the checkout.');
  const privateKey = createPrivateKey(fs.readFileSync(keyFile));
  ensure(privateKey.asymmetricKeyType === 'ed25519', 'Expected an Ed25519 signing key.');
  const publicKey = createPublicKey(privateKey);
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64');
  const asset = 'electron-v' + runtime + '-win32-x64.zip';
  const sums = run(process.platform === 'win32' ? 'curl.exe' : 'curl', ['-fsSL', '--max-time', '30',
    'https://github.com/electron/electron/releases/download/v' + runtime + '/SHASUMS256.txt']);
  const digest = sums.split(/\r?\n/).map((line) => line.match(/^([a-f0-9]{64})\s+\*?(\S+)$/))
    .find((match) => match?.[2] === asset)?.[1];
  ensure(digest, 'Official Electron win32-x64 SHA-256 missing.');
  const nextPackage = jsonBytes({ ...pkg, version }, originalPackage);
  const nextLock = opts.full ? jsonBytes({ ...lock, version, packages: { ...lock.packages, '': { ...locked, version } } }, originalLock) : originalLock;
  const baseline = createHash('sha256').update(nextLock).update(digest).update(pub).update('portable-base-layout-2').digest('hex');
  if (!opts.full) {
    const expected = process.env.BDDEVCREW_PATCH_BASELINE ?? v083Baseline;
    ensure(baseline === expected, 'Patch baseline mismatch: computed ' + baseline + ', expected ' + expected + '. Use the matching lockfile and key or build a full release.');
  }
  step((opts.full ? 'full' : 'patch') + ' v' + version + ': baseline verified (' + baseline + ')');
  const tag = 'v' + version;
  const publish = opts.publish ? assertPublishReady(tag) : undefined;
  const patchFolder = 'patch-' + version;
  const portable = 'BDDevCrew-portable-' + version + '-win-x64.zip';
  const outputs = opts.full ? [patchFolder, portable] : [patchFolder];
  if (!dry) for (const output of outputs) ensure(!fs.existsSync(path.join(releaseDir, output)), 'Release output already exists: ' + output);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'bddc-release-'));
  try {
    const inputs = list(git('ls-files', '--cached', '--others', '--exclude-standard', '-z'));
    for (const name of new Set(inputs)) {
      if (excluded(name)) continue;
      const source = path.join(root, name);
      if (!fs.existsSync(source)) continue;
      ensure(fs.lstatSync(source).isFile() && fs.realpathSync(source).startsWith(fs.realpathSync(root) + path.sep), 'Not a regular checkout file: ' + name);
      const target = path.join(stage, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(source, target);
    }
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(stage, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(path.join(stage, 'package.json'), nextPackage);
    fs.writeFileSync(path.join(stage, 'package-lock.json'), nextLock);
    run(process.execPath, ['scripts/build-electron.mjs'], stage);
    run(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], stage);
    step('Electron and web builds complete');
    if (opts.full) {
      const result = JSON.parse(run(process.execPath, ['Daemon/pack-portable.mjs', version, digest], stage));
      ensure(result.baseline === baseline, 'Portable packer returned a different baseline.');
      step('Portable ZIP created');
    }
    run(process.execPath, ['Daemon/pack-patch.mjs', version, baseline, keyFile], stage);
    const app = 'BDDevCrew-app-' + version + '.zip';
    const manifestFile = path.join(patchFolder, 'bddevcrew-patch.json');
    const sigFile = path.join(patchFolder, 'bddevcrew-patch.sig');
    const appFile = path.join(patchFolder, app);
    const stageRelease = path.join(stage, 'release');
    const bytes = (file) => fs.readFileSync(path.join(stageRelease, file));
    const manifestBytes = bytes(manifestFile);
    const manifest = JSON.parse(manifestBytes);
    const zip = bytes(appFile);
    ensure(verify(null, manifestBytes, publicKey, Buffer.from(bytes(sigFile).toString().trim(), 'base64')) &&
      isDeepStrictEqual(manifest, { schema: 1, version, baseline, asset: app, bytes: zip.length, sha256: sha256(zip) }),
    'Patch signature or manifest verification failed.');
    step('Patch ZIP, manifest and Ed25519 signature verified');
    const files = [appFile, manifestFile, sigFile, ...(opts.full ? [portable] : [])];
    const artifacts = files.map((file) => ({ path: path.join(releaseDir, file), sha256: sha256(bytes(file)) }));
    if (!dry) {
      ensure(fs.readFileSync(packagePath).equals(originalPackage) && fs.readFileSync(lockPath).equals(originalLock), 'Version files changed during packaging.');
      if (publish) ensure(isDeepStrictEqual(assertPublishReady(tag), publish), 'Branch or HEAD changed during packaging.');
      fs.mkdirSync(releaseDir, { recursive: true });
      const created = [];
      try {
        for (const output of outputs) {
          const dest = path.join(releaseDir, output);
          if (output === patchFolder) {
            fs.mkdirSync(dest);
            created.push(dest);
            for (const file of [appFile, manifestFile, sigFile]) fs.copyFileSync(path.join(stageRelease, file), path.join(releaseDir, file), fs.constants.COPYFILE_EXCL);
          } else {
            fs.copyFileSync(path.join(stageRelease, output), dest, fs.constants.COPYFILE_EXCL);
            created.push(dest);
          }
        }
        if (!opts['pack-only']) {
          fs.writeFileSync(packagePath, nextPackage);
          try { if (opts.full) fs.writeFileSync(lockPath, nextLock); }
          catch (error) { fs.writeFileSync(packagePath, originalPackage); fs.writeFileSync(lockPath, originalLock); throw error; }
          step('Source versions updated');
        }
      } catch (error) {
        for (const dest of created) fs.rmSync(dest, { recursive: true, force: true });
        throw error;
      }
    }
    console.log(JSON.stringify({ version, baseline, dryRun: Boolean(dry), retained: !dry, artifacts }));
    if (publish) {
      git('add', '-A', '--', ...pathspec, ...(opts.full ? [] : [':!package-lock.json']));
      git('commit', '-m', 'chore: release ' + tag);
      git('tag', tag);
      const branchRefs = [...new Set(['HEAD:refs/heads/' + publish.branch, 'HEAD:refs/heads/main'])];
      git('push', '--atomic', 'origin', ...branchRefs, 'refs/tags/' + tag);
      step('Current branch, main and tag pushed');
      const notesPath = path.join(stage, 'release-notes.md');
      fs.writeFileSync(notesPath, notes);
      run('gh', ['release', 'create', tag, ...artifacts.map((item) => item.path), '--repo', repo, '--verify-tag', '--title', tag, '--notes-file', notesPath]);
      step('GitHub release published');
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

try { main(); }
catch (error) { console.error('[release] ' + error.message); process.exitCode = 1; }
