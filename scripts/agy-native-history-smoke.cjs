// node scripts/agy-native-history-smoke.cjs [real conversation UUID ...]
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');

const root = path.resolve(__dirname, '..');
const userHome = os.homedir();
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'bdcrew-agy-history-'));
const envBackup = Object.fromEntries(['USERPROFILE', 'HOME', 'BDDEVCREW_HOME'].map(k => [k, process.env[k]]));
const id = '11111111-1111-4111-8111-111111111111';
const otherId = '22222222-2222-4222-8222-222222222222';

function varint(n) {
  const bytes = [];
  while (n >= 128) { bytes.push(n % 128 + 128); n = Math.floor(n / 128); }
  return Buffer.from([...bytes, n]);
}

function scalar(field, value) {
  return Buffer.concat([varint(field * 8), varint(value)]);
}

function blob(field, value) {
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(field * 8 + 2), varint(bytes.length), bytes]);
}

function restoreEnv() {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function main() {
  try {
    buildSync({
      absWorkingDir: root,
      entryPoints: ['nativeTranscript', 'transcript', 'bridge'].map(name => 'electron/plugins/agent-agy/' + name + '.ts'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      outdir: fixture,
    });
    process.env.USERPROFILE = process.env.HOME = process.env.BDDEVCREW_HOME = fixture;
    const { AgyPluginBridge } = require(path.join(fixture, 'bridge.js'));
    const { loadTranscriptMessages } = require(path.join(fixture, 'transcript.js'));
    const { readNativeAgySteps } = require(path.join(fixture, 'nativeTranscript.js'));
    const appDir = path.join(fixture, '.gemini', 'antigravity-cli');
    const dbDir = path.join(appDir, 'conversations');
    fs.mkdirSync(dbDir, { recursive: true });
    const file = path.join(dbDir, id + '.db');
    const db = new DatabaseSync(file);
    try {
      db.exec('CREATE TABLE trajectory_meta(cascade_id TEXT); CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB)');
      db.prepare('INSERT INTO trajectory_meta VALUES (?)').run(id);
      const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
      const metadata = blob(1, Buffer.concat([scalar(1, 1700000000), scalar(2, 123000000)]));
      insert.run(0, 14, metadata, Buffer.concat([scalar(1, 14), blob(19, blob(2, '<USER_REQUEST>fixture question</USER_REQUEST>'))]));
      insert.run(1, 101, metadata, Buffer.concat([scalar(1, 101), blob(19, blob(2, 'private-system-fixture'))]));
      insert.run(2, 15, metadata, Buffer.concat([
        scalar(1, 15),
        blob(20, Buffer.concat([blob(1, 'fixture reply'), blob(2, 'private-thinking-fixture'), blob(7, Buffer.concat([blob(1, 'call-id'), blob(2, 'view_file'), blob(3, '{"secret":"private-arg-fixture"}')]))])),
      ]));
      insert.run(3, 15, metadata, Buffer.from([0x80]));
    } finally {
      db.close();
    }
    const originalBytes = fs.readFileSync(file);
    const native = readNativeAgySteps(id, fixture);
    assert.deepEqual(native.map(s => [s.type, s.step_index]), [['USER_INPUT', 0], ['PLANNER_RESPONSE', 2]]);
    assert.equal(native[0].created_at, '2023-11-14T22:13:20.123Z');
    assert.doesNotMatch(JSON.stringify(native), /private-/);
    assert.deepEqual(fs.readFileSync(file), originalBytes);
    fs.copyFileSync(file, path.join(dbDir, otherId + '.db'));
    assert.deepEqual(readNativeAgySteps(otherId, fixture), []);
    assert.deepEqual(readNativeAgySteps('../../unrelated', fixture), []);
    assert.deepEqual(loadTranscriptMessages(id).map(s => s.text), ['fixture question', 'fixture reply']);

    const logs = path.join(appDir, 'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(path.join(logs, 'transcript_full.jsonl'), JSON.stringify({
      type: 'USER_INPUT', step_index: 0, content: 'authoritative display log question',
    }));
    assert.deepEqual(loadTranscriptMessages(id).map(s => s.text), ['authoritative display log question', 'fixture reply']);
    console.log('PASS: SQLite restore, stale JSONL supplement without duplicates, UUID scope and private field exclusion');

    const invocations = [];
    const emitted = [];
    const bridge = new AgyPluginBridge({
      getConfig: () => ({}),
      quota: { getCachedSnapshot: () => ({ buckets: [], updatedAt: null }) },
      emit: ev => emitted.push(ev),
    });
    bridge.ensureDaemon = async () => ({});
    bridge.ensureWatcher = () => {};
    let resumeReply;
    bridge.sendRequest = async (_daemon, method, params) => {
      invocations.push([method, params.sessionId]);
      assert.notEqual(method, 'session/new');
      if (method === 'session/resume') {
        if (resumeReply === null) throw Error('native resume failed');
        return resumeReply;
      }
      return {};
    };
    const message = { prompt: 'fixture prompt (no model call)', cwd: fixture, agyConversationId: id };
    resumeReply = { sessionId: id };
    assert.equal((await bridge.sendPrompt({ ...message, tabSessionId: 'fixture-success' })).ok, true);
    assert.ok(invocations.some(([method, sid]) => method === 'session/prompt' && sid === id));
    assert.ok(emitted.some(ev => ev.type === 'session_init' && ev.agyConversationId === id));
    for (const reply of [null, { sessionId: otherId }]) {
      resumeReply = reply;
      invocations.length = 0;
      assert.equal((await bridge.sendPrompt({ ...message, tabSessionId: 'fixture-reject' })).ok, false);
      assert.deepEqual(invocations, [['session/resume', id]]);
    }
    bridge.dispose();
    console.log('PASS: same-ID ACP resume; no new session or model request on resume failure/mismatch (mocked transport)');

    restoreEnv();
    delete require.cache[require.resolve(path.join(fixture, 'transcript.js'))];
    const { loadTranscriptMessages: loadRealTranscript } = require(path.join(fixture, 'transcript.js'));
    for (const sample of process.argv.slice(2)) {
      const nativeRows = readNativeAgySteps(sample, userHome);
      const visible = loadRealTranscript(sample);
      assert.ok(nativeRows.some(row => row.type === 'USER_INPUT' && row.content));
      assert.ok(nativeRows.some(row => row.type === 'PLANNER_RESPONSE' && row.content));
      assert.ok(visible.some(row => row.role === 'user') && visible.some(row => row.role === 'assistant'));
      console.log('PASS: Home sample (' + nativeRows.length + ' decoded native steps, ' + visible.length + ' rendered messages)');
    }
  } finally {
    restoreEnv();
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
