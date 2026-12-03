import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentMessageStreamGuard } from './agentMessageStreamGuard.ts';

test('suppresses exact duplicate consecutive agentMessage items before tool call', () => {
  const guard = new AgentMessageStreamGuard();
  const paragraph =
    '터보는 화면에서 모든 도구 자동 실행으로 표시되지만, Codex에 등록하는 MCP 서버에는 그 설정이 전달되지 않습니다.';

  let out = '';
  out += guard.onDelta('msg-1', paragraph.slice(0, 24));
  out += guard.onDelta('msg-1', paragraph.slice(24));
  out += guard.onCompleted('msg-1', paragraph);

  out += guard.onDelta('msg-2', paragraph.slice(0, 15));
  out += guard.onDelta('msg-2', paragraph.slice(15));
  out += guard.onCompleted('msg-2', paragraph);

  assert.equal(out, paragraph);
});

test('preserves shorter, extended, or diverged distinct consecutive agentMessages without truncation', () => {
  // Shorter distinct item matching prefix of previous item
  const g1 = new AgentMessageStreamGuard();
  let o1 = '';
  o1 += g1.onDelta('m1', '확인 완료.');
  o1 += g1.onCompleted('m1', '확인 완료.');
  o1 += g1.onDelta('m2', '확인');
  o1 += g1.onCompleted('m2', '확인');
  assert.equal(o1, '확인 완료.\n\n확인');

  // Extended distinct item starting with previous text (not a retry)
  const g2 = new AgentMessageStreamGuard();
  let o2 = '';
  o2 += g2.onDelta('m1', '확인 완료.');
  o2 += g2.onCompleted('m1', '확인 완료.');
  o2 += g2.onDelta('m2', '확인 완료. 다음 단계입니다.');
  o2 += g2.onCompleted('m2', '확인 완료. 다음 단계입니다.');
  assert.equal(o2, '확인 완료.\n\n확인 완료. 다음 단계입니다.');

  // Held prefix whose completion snapshot diverges
  const g3 = new AgentMessageStreamGuard();
  let o3 = '';
  o3 += g3.onDelta('m1', '확인 완료.');
  o3 += g3.onCompleted('m1', '확인 완료.');
  o3 += g3.onDelta('m2', '확인');
  o3 += g3.onCompleted('m2', '확인 필요.');
  assert.equal(o3, '확인 완료.\n\n확인 필요.');

  // Held non-duplicate text flushed at tool boundary without loss
  const g4 = new AgentMessageStreamGuard();
  let o4 = '';
  o4 += g4.onDelta('m1', '검사 완료.');
  o4 += g4.onCompleted('m1', '검사 완료.');
  o4 += g4.onDelta('m2', '검사');
  o4 += g4.onToolBoundary();
  assert.equal(o4, '검사 완료.\n\n검사');
});

test('ignores late or replayed deltas for an already-completed itemId', () => {
  const guard = new AgentMessageStreamGuard();
  let out = '';
  out += guard.onDelta('msg-1', 'hello world');
  out += guard.onCompleted('msg-1', 'hello world');
  out += guard.onDelta('msg-1', 'hello world');
  assert.equal(out, 'hello world');
});

test('deduplicates already-emitted prefix after willRetry stream error and emits new suffix', () => {
  const guard = new AgentMessageStreamGuard();
  let out = '';
  out += guard.onDelta('msg-1', '터보는 화면에서 ');
  guard.onRetryError();
  out += guard.onDelta('msg-2', '터보는 ');
  out += guard.onDelta('msg-2', '화면에서 모든 도구 자동 실행으로 표시됩니다.');
  out += guard.onCompleted('msg-2', '터보는 화면에서 모든 도구 자동 실행으로 표시됩니다.');
  assert.equal(out, '터보는 화면에서 모든 도구 자동 실행으로 표시됩니다.');
});

test('separates two distinct consecutive agentMessages with blank line instead of gluing', () => {
  const guard = new AgentMessageStreamGuard();
  let out = '';
  out += guard.onDelta('msg-1', '첫 번째 문단입니다.');
  out += guard.onCompleted('msg-1', '첫 번째 문단입니다.');
  out += guard.onDelta('msg-2', '두 번째 문단입니다.');
  out += guard.onCompleted('msg-2', '두 번째 문단입니다.');
  assert.equal(out, '첫 번째 문단입니다.\n\n두 번째 문단입니다.');
});

test('allows intentionally repeated text after a tool boundary', () => {
  const guard = new AgentMessageStreamGuard();
  let out1 = '';
  out1 += guard.onDelta('msg-1', '확인 완료.');
  out1 += guard.onCompleted('msg-1', '확인 완료.');
  out1 += guard.onToolBoundary();
  let out2 = '';
  out2 += guard.onDelta('msg-2', '확인 완료.');
  out2 += guard.onCompleted('msg-2', '확인 완료.');
  assert.equal(out1, '확인 완료.');
  assert.equal(out2, '확인 완료.');
});
