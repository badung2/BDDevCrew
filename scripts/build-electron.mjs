import * as esbuild from 'esbuild';
import { build as viteBuild } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist-electron');
fs.mkdirSync(outDir, { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['electron', 'esbuild', '@anthropic-ai/claude-agent-sdk', 'node-pty', 'ws'],
  loader: { '.png': 'dataurl' },
  sourcemap: true,
};

const buildTimeKst = new Date(Date.now() + 9 * 60 * 60 * 1000)
  .toISOString()
  .replace('T', ' ')
  .slice(0, 19) + ' KST';

await Promise.all([
  ...['daemon', 'bootstrap'].map((name) => esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'Daemon', name === 'daemon' ? 'main.ts' : 'bootstrap.ts')],
    outfile: path.join(outDir, name + '.cjs'),
    define: { __BUILD_TIME__: JSON.stringify(buildTimeKst) },
  })),
  esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'electron/main.ts')],
    outfile: path.join(outDir, 'main.cjs'),
  }),
  esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'electron/preload.ts')],
    outfile: path.join(outDir, 'preload.cjs'),
  }),
]);

fs.copyFileSync(path.join(root, 'electron/pty_helper.py'), path.join(outDir, 'pty_helper.py'));

const mobileDir = path.join(root, 'Daemon', 'mobile-web');
const mobileOut = path.join(outDir, 'mobile-assets.cjs');
if (fs.existsSync(mobileDir)) {
  const mobile = await viteBuild({
    root, configFile: false, plugins: [react(), tailwindcss()],
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: {
      write: false, minify: 'esbuild', target: 'es2020', assetsInlineLimit: 1024 * 1024,
      lib: { entry: path.join(mobileDir, 'app.tsx'), name: 'CrewMobile', formats: ['iife'], fileName: () => 'app.js', cssFileName: 'app' },
      rollupOptions: { output: { inlineDynamicImports: true } },
      reportCompressedSize: false,
    },
  });
  const output = (Array.isArray(mobile) ? mobile[0] : mobile).output;
  const script = output.find((item) => item.type === 'chunk' && item.fileName === 'app.js');
  const stylesheet = output.find((item) => item.type === 'asset' && item.fileName === 'app.css');
  if (!script || !stylesheet) throw new Error('Unexpected mobile bundle outputs');
  const compiled = { 'app.js': Buffer.from(script.code), 'app.css': Buffer.from(stylesheet.source) };
  const names = ['index.html', 'app.js', 'app.css', 'manifest.webmanifest', 'sw.js',
    'icon-192.png', 'icon-512.png', 'icon-maskable.png'];
  const assets = Object.fromEntries(names.map((name) => {
    const filename = path.join(mobileDir, name);
    const data = compiled[name] ?? fs.readFileSync(filename);
    if (data.length < 1 || data.length > 8 * 1024 * 1024) throw new Error('Invalid mobile asset: ' + name + ' (' + data.length + ')');
    return [name, data.toString('base64')];
  }));
  fs.writeFileSync(mobileOut, 'module.exports = ' + JSON.stringify(assets) + ';\n');
} else {
  fs.rmSync(mobileOut, { force: true });
}

console.log('[build:electron] built dist-electron/main.cjs, preload.cjs & pty_helper.py');
