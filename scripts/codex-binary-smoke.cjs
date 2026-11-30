// node scripts/codex-binary-smoke.cjs [--live-quota]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');

const windows = process.platform === 'win32';
const pathKey = Object.keys(process.env).find((key) => windows ? key.toUpperCase() === 'PATH' : key === 'PATH') ?? 'PATH';
const originalPath = process.env[pathKey];
const originalLocalAppData = process.env.LOCALAPPDATA;

function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function main() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'bddevcrew-codex-'));
  try {
    const bundle = path.join(fixture, 'rpcClient.cjs');
    buildSync({
      absWorkingDir: path.resolve(__dirname, '..'),
      entryPoints: ['electron/plugins/agent-codex/rpcClient.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outfile: bundle,
    });
    const { resolveCodexBinary, buildCodexSpawnEnv, detectCodexCliVersion, CodexAppServerClient } = require(bundle);

    const custom = path.join(fixture, windows ? 'custom codex.exe' : 'custom codex');
    fs.writeFileSync(custom, '');
    if (windows) {
      process.env.LOCALAPPDATA = path.join(fixture, 'Local AppData');
      const standard = path.join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
      fs.mkdirSync(path.dirname(standard), { recursive: true });
      fs.writeFileSync(standard, '');

      // Electron may inherit "Path", not "PATH". Drive colons must survive.
      delete process.env[pathKey];
      process.env.Path = 'C:\\Program Files\\Example;D:\\Tools;c:\\program files\\example';
      const env = buildCodexSpawnEnv({});
      assert.deepEqual(Object.keys(env).filter((key) => key.toUpperCase() === 'PATH'), ['PATH']);
      assert.equal(env.PATH, 'C:\\Program Files\\Example;D:\\Tools');
      assert.equal(resolveCodexBinary(''), standard);
      assert.equal(resolveCodexBinary(custom), custom);
      fs.rmSync(standard);
      assert.equal(resolveCodexBinary(''), 'codex.exe');
      console.log('PASS: Windows standard install, configured override, PATH fallback and drive separators');
    } else {
      process.env.PATH = '/tmp/bddevcrew-codex-one:/tmp/bddevcrew-codex-two';
      const entries = buildCodexSpawnEnv({}).PATH.split(path.delimiter);
      assert.equal(entries[0], path.join(os.homedir(), '.local', 'bin'));
      assert.deepEqual(entries.slice(-2), ['/tmp/bddevcrew-codex-one', '/tmp/bddevcrew-codex-two']);
      assert.equal(resolveCodexBinary(custom), custom);
      console.log('PASS: POSIX search PATH and configured override');
    }

    if (!process.argv.includes('--live-quota')) return;
    assert.ok(windows, '--live-quota checks the Windows standard installation');
    restoreEnv('LOCALAPPDATA', originalLocalAppData);
    const systemPath = path.join(process.env.SystemRoot, 'System32');
    process.env.Path = systemPath;
    const standard = resolveCodexBinary('');
    assert.ok(path.isAbsolute(standard), 'standard install not found with an empty configured path and no Codex directory in PATH');
    assert.match(detectCodexCliVersion(''), /^codex-cli\s/);
    const client = new CodexAppServerClient({ onNotification() {}, async onServerRequest() {} });
    try {
      await client.ensureStarted();
      const account = await client.request('account/read', { refreshToken: false }, 10000);
      assert.ok(account?.account?.type === 'chatgpt', 'app-server did not see the ChatGPT login');
      const quota = await client.request('account/rateLimits/read', null, 15000);
      const rates = quota?.rateLimitsByLimitId?.codex ?? quota?.rateLimits;
      const windowCount = [rates?.primary, rates?.secondary].filter((window) => Number.isFinite(window?.usedPercent)).length;
      assert.ok(windowCount > 0, 'quota response had no usable windows');
      console.log('PASS: live account/rateLimits/read (numeric windows: ' + windowCount + '), without a configured path or a Codex PATH entry');
    } finally {
      client.dispose();
    }

    process.env.LOCALAPPDATA = path.join(fixture, 'Missing Local AppData');
    process.env.Path = [path.dirname(standard), systemPath].join(path.delimiter);
    assert.equal(resolveCodexBinary(''), 'codex.exe');
    assert.match(detectCodexCliVersion(''), /^codex-cli\s/);
    console.log('PASS: executable on PATH only');
  } finally {
    if (windows) delete process.env.Path;
    restoreEnv(pathKey, originalPath);
    restoreEnv('LOCALAPPDATA', originalLocalAppData);
    fs.rmSync(fixture, { force: true, recursive: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
