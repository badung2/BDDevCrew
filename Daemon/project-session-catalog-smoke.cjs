const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');
const { randomUUID, createHash } = require('node:crypto');

test('registered paths import native provider records before limits and retain metadata across a daemon registry restart', async () => {
  const root = path.join(__dirname, '..');
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-catalog-'));
  const previousProfile = process.env.BDDEVCREW_HOME;
  process.env.BDDEVCREW_HOME = path.join(sandbox, 'crew-profile');
  const catalogs = [];
  try {
    const moduleStub = { exports: {} };
    const bundle = buildSync({ stdin: {
      resolveDir: root,
      contents: [
        "export * from './Daemon/projects';",
        "export * from './Daemon/sessionTitles';",
        "export * from './src/shared/projectProtocol';",
        "export * from './electron/plugins/agent-agy/projectCatalog';",
        "export {listRecentClaudeSessions} from './electron/plugins/agent-claude/transcript';",
        "export * from './electron/plugins/agent-codex/projectCatalog';",
      ].join('\n'),
    }, platform: 'node', format: 'cjs', bundle: true, write: false, external: ['electron'] }).outputFiles[0];
    new Function('require', 'module', 'exports', bundle.text)(require, moduleStub, moduleStub.exports);
    const { registerProjects, recordCrewTitle, PROJECT_RPC, listAntigravityProjectSessions,
      listRecentClaudeSessions, listCodexProjectSessions, readCodexProfileActivity } = moduleStub.exports;

    const etc = path.join(sandbox, 'ETC');
    const nested = path.join(etc, 'nested');
    const sibling = path.join(sandbox, 'ETC-other');
    const cli = path.join(sandbox, 'home', '.gemini', 'antigravity-cli');
    const claudeProject = path.join(sandbox, 'claude', 'projects', 'fixture');
    const catalogFile = path.join(sandbox, 'project-store', 'projects.json');
    for (const p of [nested, sibling, cli, claudeProject]) fs.mkdirSync(p, { recursive: true });

    const staleId = randomUUID();
    const agyId = randomUUID(), nestedId = randomUUID(), outsideAgy = randomUUID();
    const agyDb = path.join(cli, 'conversation_summaries.db');
    const db = new DatabaseSync(agyDb);
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT,title TEXT,preview TEXT,workspace_uris TEXT,last_modified_time TEXT,last_user_input_time TEXT,parent_conversation_id TEXT,nesting_depth INTEGER,killed INTEGER,source TEXT,project_id TEXT)');
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const fixtureEpoch = Date.now() - 60 * 60 * 1000;
    const dated = (seconds) => new Date(fixtureEpoch + seconds * 1000).toISOString();
    for (const [id, title, dir, secs] of [[agyId, 'Native AGY', etc, 350], [nestedId, 'Nested AGY', nested, 250], [outsideAgy, 'Outside AGY', sibling, 400]]) {
      ins.run(id, title, title, JSON.stringify([pathToFileURL(dir).href]), dated(secs + 60), dated(secs), '', 0, 0, '', 'default-cli-project');
    }
    ins.run(staleId, 'Recent response, old request', '', JSON.stringify([pathToFileURL(etc).href]), dated(500), dated(-4 * 86400), '', 0, 0, '', 'default-cli-project');
    db.close();

    const claudeId = randomUUID(), claudePath = path.join(claudeProject, claudeId + '.jsonl');
    const preamble = [
      { type: 'attachment', text: 'x'.repeat(44_000) },
      { type: 'attachment', text: 'x'.repeat(1_050_000) },
    ];
    const user = { type: 'user', cwd: etc, timestamp: dated(300), message: { content: '반갑' } };
    const assistant = { type: 'assistant', cwd: etc, timestamp: dated(301), message: { model: 'fixture-claude', content: 'fixture', usage: { input_tokens: 4 } } };
    fs.writeFileSync(claudePath, [...preamble, user, assistant].map((r) => JSON.stringify(r)).join('\n') + '\n');
    fs.utimesSync(claudePath, new Date(dated(0)), new Date(dated(0)));
    for (let i = 0; i < 181; i++) {
      fs.writeFileSync(path.join(claudeProject, randomUUID() + '.jsonl'), JSON.stringify({ ...user, cwd: sibling }) + '\n');
    }

    const codexId = randomUUID(), oldCodexId = randomUUID();
    const codexHome = path.join(sandbox, 'codex');
    const codexDate = path.join(codexHome, 'sessions', '2023', '11', '14');
    fs.mkdirSync(codexDate, { recursive: true });
    const codexRollout = path.join(codexDate, 'rollout-2023-11-14T22-16-40-' + codexId + '.jsonl');
    const writeCodex = (file, id, dir, label, seconds) => fs.writeFileSync(file, [
      { timestamp: dated(seconds), type: 'session_meta', payload: { id, cwd: dir, source: 'cli' } },
      { timestamp: dated(seconds), type: 'event_msg', payload: { type: 'user_message', message: label } },
      { timestamp: new Date(Date.parse(dated(seconds + 1)) + 321).toISOString(), type: 'event_msg', payload: { type: 'agent_message', message: 'fixture', phase: 'final_answer' } },
    ].map((r) => JSON.stringify(r)).join('\n') + '\n');
    writeCodex(codexRollout, codexId, etc, 'Native Codex', 200);
    for (let i = 0; i < 75; i++) {
      const id = randomUUID();
      writeCodex(path.join(codexDate, 'rollout-2023-11-14T22-20-00-' + id + '.jsonl'), id, sibling, 'Unrelated', 400 + i);
    }
    const indexDb = path.join(codexHome, 'state_5.sqlite');
    const indexed = new DatabaseSync(indexDb);
    indexed.exec('CREATE TABLE threads (id TEXT,cwd TEXT,rollout_path TEXT,title TEXT,updated_at INTEGER,archived INTEGER,source TEXT)');
    indexed.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?)").run(oldCodexId,etc,'','Archived fixture',1700000500,1,'cli');
    indexed.close();
    const fingerprint = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const rawDigests = [agyDb, claudePath, indexDb, codexRollout].map(fingerprint);
    const names = ['agent-agy', 'agent-claude', 'agent-codex'];
    const sources = [
      { adapterId: names[0], scope: 'a', scan: (roots) => listAntigravityProjectSessions(roots, path.join(sandbox, 'home')) },
      { adapterId: names[1], scope: 'b', scan: (roots) => listRecentClaudeSessions(0, path.join(sandbox, 'claude'), roots) },
      { adapterId: names[2], scope: 'c', scan: (roots) => listCodexProjectSessions(roots, codexHome) },
    ];
    function handlers(sessionSources) {
      const h = new Map();
      catalogs.push(registerProjects((name, fn) => h.set(name, fn), { filename: catalogFile, sessionSources }));
      return (method, payload = {}) => h.get(PROJECT_RPC[method])(payload);
    }
    let call = handlers(() => sources);
    assert.throws(() => call('sessions', { projectId: 'unregistered' }), /등록되지 않은/);
    const [project] = call('create', { path: etc, name: 'ETC' });
    const rows = await call('sessions', { projectId: project.id });
    assert.deepEqual(rows.map((x) => x.conversationId), [agyId, claudeId, nestedId, codexId]);
    const sessionDb = new DatabaseSync(catalogFile + '.sessions.sqlite');
    assert.equal(sessionDb.prepare('SELECT 1 FROM session_index WHERE id = ?').get(staleId), undefined);
    sessionDb.close();
    assert.equal(rows[1].title, '반갑');
    assert.ok(rows.every((r) => r.projectId === project.id));
    assert.equal(rows[3].latestAssistantResponseAt, Date.parse(dated(201)) + 321);
    assert.equal(readCodexProfileActivity(codexHome, codexRollout, 'fixture').latestAssistantResponseAt, Date.parse(dated(201)) + 321);
    assert.equal(readCodexProfileActivity(codexHome, codexRollout, 'not visible').latestAssistantResponseAt, undefined);
    assert.deepEqual(readCodexProfileActivity(codexHome, claudePath, 'fixture'), {});
    assert.ok(!rows.some((row) => row.conversationId === oldCodexId));

    const registered = call('create', { path: nested, name: 'Deeper' });
    const deeper = registered[1].id;
    assert.deepEqual((await call('sessions', { projectId: deeper })).map((r) => r.conversationId), [nestedId]);
    assert.deepEqual((await call('sessions', { projectId: project.id })).map((r) => r.conversationId), [agyId, claudeId, codexId]);

    call('sessionVisibility', { adapterId: names[0], conversationId: agyId, visibility: 'hidden' });
    assert.deepEqual((await call('sessions', { projectId: project.id, limit: 1 })).map((r) => r.conversationId), [claudeId]);
    call('update', { id: project.id, showHidden: true });
    assert.deepEqual((await call('sessions', { projectId: project.id, limit: 1 })).map((r) => r.conversationId), [agyId]);
    call('sessionVisibility', { adapterId: names[0], conversationId: agyId, visibility: 'removed' });
    recordCrewTitle(names[1], claudeId, null);
    assert.equal((await call('sessions', { projectId: project.id }))[0].title, '새 채팅');
    recordCrewTitle(names[1], claudeId, '회귀 테스트 제목');
    recordCrewTitle(names[1], claudeId, null);
    assert.ok(fs.existsSync(catalogFile + '.sessions.sqlite'));

    let scans = 0;
    const failed = sources.map((s) => ({ ...s, scan: () => { scans++; throw new Error('simulated provider temporarily offline'); } }));
    call = handlers(() => failed);
    const persisted = await call('sessions', { projectId: project.id });
    assert.deepEqual(persisted.map((r) => r.conversationId), [claudeId, codexId]);
    assert.equal(persisted[0].title, '회귀 테스트 제목');
    assert.equal(scans, 0);
    const catalog = catalogs.at(-1);
    const newId = randomUUID();
    catalog.record(names[1], { ...persisted[0], conversationId: newId, transcriptPath: claudePath, latestUserRequestAt: Date.now() });
    assert.equal(catalog.sessionPath(names[1], newId), claudePath);
    assert.equal((await call('sessions', { projectId: project.id }))[0].conversationId, newId);
    assert.equal((await call('sessions', { projectId: project.id }))[0].transcriptPath, undefined);
    call = handlers(() => failed.map((s) => ({ ...s, scope: s.scope + '-changed-profile' })));
    assert.deepEqual(await call('sessions', { projectId: project.id }), []);
    assert.deepEqual([agyDb, claudePath, indexDb, codexRollout].map(fingerprint), rawDigests, 'metadata imports did not write provider originals');

    const originalAgy = fs.readFileSync(agyDb);
    fs.writeFileSync(agyDb, 'deliberately invalid disposable fixture database');
    call = handlers(() => sources);
    assert.deepEqual((await call('sessions', { projectId: deeper })).map((r) => r.conversationId), [nestedId]);
    fs.writeFileSync(agyDb, originalAgy);
    assert.deepEqual((await call('sessions', { projectId: deeper })).map((r) => r.conversationId), [nestedId]);
  } finally {
    if (previousProfile === undefined) delete process.env.BDDEVCREW_HOME;
    else process.env.BDDEVCREW_HOME = previousProfile;
    catalogs.forEach(catalog => catalog.close());
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});
