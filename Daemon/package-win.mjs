import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'release', 'win-x64');
const app = path.join(output, 'resources', 'app');
const electron = path.join(root, 'node_modules', 'electron', 'dist');
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Build this package on Windows x64');
if (!fs.existsSync(path.join(root, 'dist-electron', 'daemon.cjs'))) throw new Error('Run npm run build first');
if (fs.existsSync(output)) throw new Error('Move the existing release/win-x64 folder before packaging again');

fs.cpSync(electron, output, { recursive: true });
fs.renameSync(path.join(output, 'electron.exe'), path.join(output, 'BDDevCrew.exe'));
fs.mkdirSync(app, { recursive: true });
for (const item of ['dist', 'dist-electron', 'assets', 'bundled-plugins', 'package.json', 'LICENSE']) {
  const from = path.join(root, item);
  fs.cpSync(from, path.join(app, item), { recursive: true, filter: (p) => !p.endsWith('.map') });
}
const metadata = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
const done = new Set();
function copyDependency(name, from, optional = false) {
  let dir = from;
  let found;
  while (dir.startsWith(root)) {
    const candidate = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(candidate, 'package.json'))) { found = candidate; break; }
    dir = path.dirname(dir);
  }
  if (!found) {
    if (!optional) throw new Error('Missing runtime dependency: '+name);
    return;
  }
  if (done.has(found)) return;
  done.add(found);
  fs.cpSync(found, path.join(app, path.relative(root, found)), {
    recursive: true, filter: (p) => p === found || path.basename(p) !== 'node_modules',
  });
  const pkg = metadata(found);
  for (const key of Object.keys(pkg.dependencies || {})) {
    copyDependency(key, found, key in (pkg.optionalDependencies || {}));
  }
  for (const key of Object.keys(pkg.optionalDependencies || {})) copyDependency(key, found, true);
}
for (const key of [...Object.keys(metadata(root).dependencies), 'esbuild']) copyDependency(key, root);

fs.copyFileSync(path.join(root, 'Daemon', 'README.md'), path.join(output, 'Daemon-README.md'));
console.log(path.join(output, 'BDDevCrew.exe'));
