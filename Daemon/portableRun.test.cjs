const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const root = path.join(__dirname, '..');
function bundle(entry, requireOverride = require) {
  const { text } = require('esbuild').buildSync({ absWorkingDir: root, entryPoints: [entry],
    bundle: true, format: 'cjs', platform: 'node', write: false, external: ['electron'] }).outputFiles[0];
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', text)(requireOverride, mod, mod.exports);
  return mod.exports;
}


test('portable and standalone legacy server keys remain valid; new stores use a private ACL', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-portable-keys-'));
  const env = { BDDEVCREW_HOME: profile, BDDEVCREW_PORTABLE_ROOT: path.join(profile, 'portable'), BDDEVCREW_PORTABLE_MODE: 'serv' };
  const previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const { protectPairingPath, portableServerPairing } = bundle('Daemon/portableRun.ts');
    const dir = path.join(profile, 'pairing');
    fs.mkdirSync(dir);
    protectPairingPath(dir, true);
    const legacy = randomBytes(32).toString('base64url');
    fs.writeFileSync(path.join(dir, 'server.key'), legacy, { mode: 0o600 });
    const keys = portableServerPairing();
    assert.equal(keys.length, 2);
    assert.equal(keys[0], legacy);
    const hash = createHash('sha256').update(path.resolve(env.BDDEVCREW_PORTABLE_ROOT).toLowerCase()).digest('hex');
    const file = path.join(dir, hash + '.key');
    assert.equal(fs.readFileSync(file, 'utf8'), keys[1]);
    assert.deepEqual(bundle('Daemon/portableRun.ts').portableServerPairing(), keys);
    if (process.platform === 'win32') {
      const script = "$ErrorActionPreference='Stop'; $sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; foreach($p in @($env:TEST_DIR,$env:TEST_FILE)){ $rules=(Get-Acl -LiteralPath $p).GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]); if($rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid){ throw 'Unexpected pairing ACL' } }";
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], {
        env: { ...process.env, TEST_DIR: dir, TEST_FILE: file }, timeout: 10000, stdio: 'pipe',
      });
    } else {
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
