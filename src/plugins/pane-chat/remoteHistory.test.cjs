const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { join } = require('node:path');
const api = { exports: {} };
const { outputFiles } = buildSync({ entryPoints: [join(__dirname, 'remoteHistory.ts')], bundle: true, write: false, platform: 'node', format: 'cjs' });
new Function('module', 'exports', 'require', outputFiles[0].text)(api, api.exports, require);
const { parseTaskNotifications, stripInternalUserPrefixes } = api.exports;

test('reads both plain and truncated completion results', () => {
  for (const attrs of ['', ' truncated="true" total_chars="4001"']) {
    const notification = '<task-notification><task-id>1</task-id><agent>worker</agent><status>done</status><result' + attrs + '>report\nread more</result></task-notification>';
    assert.equal(parseTaskNotifications(notification)?.[0].result, 'report\nread more');
  }
});

test('strips framed deltas and anchors without swallowing dividers or attachments', () => {
  const user = 'question\n\n---\n\nmore';
  const attachment = '[첨부 파일: note.txt]\n\n';
  const delta = '[projectInstructions 갱신]\nfirst\n\n---\n\nsecond';
  const anchor = 'conductor: reminder';
  for (const prefix of [delta, anchor, delta + '\n\n' + anchor]) {
    const prompt = '[lead-instructions lines=' + prefix.split('\n').length + ']\n' + prefix + '\n\n---\n\n' + user;
    assert.equal(stripInternalUserPrefixes(attachment + prompt), attachment + user);
    assert.equal(stripInternalUserPrefixes(prompt.replace(/\n/g, '\r\n')), user.replace(/\n/g, '\r\n'));
  }
  for (const malformed of ['[lead-instructions lines=999]\n' + user, '[projectInstructions 갱신]\n' + user]) {
    assert.equal(stripInternalUserPrefixes(malformed), malformed);
  }
});
