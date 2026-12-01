const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSync } = require('esbuild');
const root = path.join(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ux5-'));
const bundle = path.join(temp, 'bundle.cjs');
buildSync({ stdin: { contents: [
  "export * from './electron/services/translateThinking';",
  "export * from './src/shared/crewTitle';",
  "export * from './Daemon/turnInventory';",
].join('\n'), resolveDir: root }, platform: 'node', format: 'cjs', bundle: true, outfile: bundle });
const m = require(bundle);
fs.rmSync(temp, { recursive: true, force: true });

test('splitChunks preserves sentence boundaries on long reasoning text', () => {
  const text = 'First sentence about daemon architecture. Second sentence about SQLite locking. '.repeat(20);
  const chunks = m.splitChunks(text, 750);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.length <= 750));
  assert.ok(chunks.every((c) => c.trim().endsWith('.')));
  assert.equal(chunks.join(''), text);
});

test('crewTitle handles markdown-wrapped titles, post-tool-call titles, and ignores fenced code blocks', async () => {
  const bold = m.readLeadingCrewTitle('**<title>볼드 제목 테스트</title>**\n본문입니다', true);
  assert.equal(bold.kind, 'title');
  assert.equal(bold.title, '볼드 제목 테스트');

  const fence = m.extractStandaloneCrewTitle('```html\n<title>코드예시</title>\n```\n일반 본문');
  assert.equal(fence, null);

  const events = [];
  const saved = [];
  const inv = m.createTurnInventory((_t, e) => events.push(e), (_a, _c, t) => saved.push(t));
  const sid = 'post-tool-title';
  await inv.invoke(() => ({ ok: true }), 'agent-agy', {
    tabSessionId: sid, requestCrewTitle: true, prompt: m.prependCrewTitleDirective('코드 점검해줘')
  }, {});
  inv.emit('agent:event', { type: 'session_init', tabSessionId: sid, adapterId: 'agent-agy', agyConversationId: 'conv-1' });
  inv.emit('agent:event', { type: 'text_delta', tabSessionId: sid, adapterId: 'agent-agy', delta: '먼저 파일을 확인하겠습니다.\n' });
  inv.emit('agent:event', { type: 'text_delta', tabSessionId: sid, adapterId: 'agent-agy', delta: '<title>코드 점검 ' });
  inv.emit('agent:event', { type: 'text_delta', tabSessionId: sid, adapterId: 'agent-agy', delta: '요약</title>\n\n점검 결과입니다.' });
  inv.emit('agent:event', { type: 'done', tabSessionId: sid, adapterId: 'agent-agy', exitCode: 0 });

  assert.ok(events.some((e) => e.type === 'session_title' && e.title === '코드 점검 요약' && e.crewGenerated === true));
  const visible = events.filter((e) => e.type === 'text_delta').map((e) => e.delta).join('');
  assert.ok(!visible.includes('<title>'));
  assert.ok(visible.includes('점검 결과입니다.'));
  assert.equal(saved.at(-1), '코드 점검 요약');
});
