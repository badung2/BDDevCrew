import path from 'node:path';
import { fork } from 'node:child_process';
import { writeError } from './log';
import { markPortableReady } from './portableRun';
import { crewProfile } from './profile';

process.env.BDDEVCREW_HOME = crewProfile;

if (process.argv.includes('--serv')) {
  const child = fork(path.join(__dirname, 'daemon.cjs'), [], {
    execPath: process.execPath,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BDDEVCREW_SERVER_MODE: '1' },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  const stop = () => { if (child.connected) child.disconnect(); };
  child.on('message', (message) => { if (message === 'portable-serv-ready') markPortableReady(stop); });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  child.on('exit', (code) => process.exit(code ?? 1));
  child.on('error', (err) => { writeError('daemon', 'bootstrap', err); process.exit(1); });
} else {
  require(path.join(__dirname, 'main.cjs'));
}
