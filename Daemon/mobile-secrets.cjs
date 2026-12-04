const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { constants, createPublicKey, publicEncrypt, randomBytes } = require('node:crypto');

const profile = process.env.BDDEVCREW_HOME || path.join(os.homedir(), '.BDDevCrew');
const file = path.join(profile, 'mobile-secrets.dpapi');
const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const fresh = () => randomBytes(32).toString('base64url');

function dpapi(protect, value) {
  if (process.platform !== 'win32') throw Error('Mobile provisioning currently requires the Home Windows account.');
  // Pass secrets on stdin, never in an argument, environment, or tool result.
  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -AssemblyName System.Security',
    '$bytes=[Convert]::FromBase64String([Console]::In.ReadToEnd())',
    '$entropy=[Text.Encoding]::UTF8.GetBytes("BDDevCrew mobile auth v1")',
    '$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser',
    '$result=[Security.Cryptography.ProtectedData]::' + (protect ? 'Protect' : 'Unprotect') + '($bytes,$entropy,$scope)',
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join(';');
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const output = execFileSync(powershell, [
      '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
    ], { input: value, encoding: 'utf8', timeout: 7000, windowsHide: true, maxBuffer: 32_768, stdio: ['pipe', 'pipe', 'pipe'] }).trim();
    if (!/^[A-Za-z0-9+/]+=*$/.test(output)) throw Error('No DPAPI output');
    return output;
  } catch {
    throw Error('Cannot process the local Windows-protected mobile credentials.');
  }
}

function readMobileSecrets() {
  let ciphertext;
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > 16_384) throw Error('Invalid mobile credential file');
    ciphertext = fs.readFileSync(file, 'utf8').trim();
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const record = JSON.parse(Buffer.from(dpapi(false, ciphertext), 'base64').toString('utf8'));
    if (!valid(record.pairing) || !valid(record.proxyToken) || record.pairing === record.proxyToken) throw Error();
    if (record.interactivePairing !== undefined && (!valid(record.interactivePairing) ||
        record.interactivePairing === record.pairing || record.interactivePairing === record.proxyToken)) throw Error();
    return { pairing: record.pairing, proxyToken: record.proxyToken,
      ...(record.interactivePairing ? { interactivePairing: record.interactivePairing } : {}) };
  } catch {
    throw Error('Cannot read the local Windows-protected mobile credentials.');
  }
}

function writeMobileSecrets(record, create) {
  const sealed = dpapi(true, Buffer.from(JSON.stringify(record), 'utf8').toString('base64'));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (create) {
    fs.writeFileSync(file, sealed + '\n', { mode: 0o600, flag: 'wx' });
    return;
  }
  const temporary = file + '.' + randomBytes(8).toString('hex');
  try {
    fs.writeFileSync(temporary, sealed + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

module.exports = { readMobileSecrets };

if (require.main === module) {
  try {
    const [action, publicPem] = process.argv.slice(2);
    if (action === 'provision') {
      writeMobileSecrets({ pairing: fresh(), proxyToken: fresh() }, true);
      console.log('Mobile credentials provisioned for this Windows user. Enable at the trusted HTTPS edge and restart the daemon.');
    } else {
      const current = readMobileSecrets();
      if (!current) throw Error('Run provision first.');
      if (action === 'rotate-pairing') {
        writeMobileSecrets({ ...current, pairing: fresh() }, false);
        console.log('New mobile pairing credential saved. Restart the daemon to apply and invalidate legacy signed cookies; device tokens stay valid.');
      } else if (action === 'enable-interactive' || action === 'rotate-interactive') {
        if (action === 'enable-interactive' && current.interactivePairing) throw Error('Interactive code already provisioned.');
        writeMobileSecrets({ ...current, interactivePairing: fresh() }, false);
        console.log('Independent interactive mobile credential saved. Restart the daemon to apply.');
      } else if (action === 'disable-interactive') {
        const { interactivePairing: _old, ...readOnly } = current;
        writeMobileSecrets(readOnly, false);
        console.log('Interactive mobile pairing removed. Restart the daemon to apply and invalidate legacy signed cookies; device tokens stay valid.');
      } else if (action === 'export-pairing' || action === 'export-edge' || action === 'export-interactive') {
        const secret = action === 'export-edge' ? current.proxyToken : action === 'export-interactive' ? current.interactivePairing : current.pairing;
        if (!secret) throw Error('Interactive pairing is not enabled.');
        if (!publicPem || publicPem.length > 4096 || !/^[A-Za-z0-9+/]+=*$/.test(publicPem)) throw Error('Pass a base64-encoded RSA public PEM.');
        const key = createPublicKey(Buffer.from(publicPem, 'base64'));
        if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength || 0) < 2048) throw Error('Use an RSA public key, 2048 bits or more.');
        const ciphertext = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
          Buffer.from(secret, 'ascii'));
        console.log(ciphertext.toString('base64url'));
      } else {
        throw Error('Expected provision, rotate-pairing, export-pairing, or export-edge.');
      }
    }
  } catch {
    console.error('Mobile credential command failed. Check the action, protected profile and recipient public key.');
    process.exitCode = 1;
  }
}
