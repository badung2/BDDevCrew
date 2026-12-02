import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readCodexRolloutMetrics } from './rolloutMetrics.ts';

test('restores rollout token usage and avoids counting cached input twice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codex-rollout-'));
  try {
    const file = join(dir, 'rollout-test.jsonl');
    assert.equal(await readCodexRolloutMetrics(file), null);
    const event = (input, cached, output, total, window = 475000) => ({
      timestamp: '2026-12-02T13:46:08.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: { total_token_usage: total, model_context_window: window, last_token_usage: usage(input, cached, output) },
      },
    });
    const usage = (input, cached, output) => ({
      input_tokens: input, cached_input_tokens: cached, output_tokens: output, total_tokens: input + output,
    });
    const save = (events) => writeFile(file, events.map((entry) => JSON.stringify(entry)).join('\r\n') + '\r\n{"type":"token_count"');
    await save([{ type: 'event_msg', payload: { type: 'token_count', info: null } }]);
    assert.equal(await readCodexRolloutMetrics(file), null);

    const first = event(12463, 0, 25, usage(12463, 0, 25));
    const next = event(12512, 12416, 21, usage(24975, 12416, 46));
    await save([first, next, next]);
    const metrics = await readCodexRolloutMetrics(file);
    assert.equal(metrics.currentContext, 12533);
    assert.equal(metrics.contextWindow, 475000);
    assert.equal(metrics.usedPct, 2.6);
    assert.equal(metrics.invocations, 2);
    assert.equal(metrics.lastInputTokens, 96);
    assert.equal(metrics.lastCacheRead, 12416);
    assert.equal(metrics.lastCacheHitPct, 99.2);
    assert.equal(metrics.lastTurnTokens, 117);
    assert.equal(metrics.lastTurnOutput, 21);
    assert.equal(metrics.sessionCumulative, 12605);
    assert.equal(metrics.overallCacheHitPct, 49.7);
    assert.deepEqual(metrics.recentTurns.map((turn) => turn.invocation), [2, 1]);

    // Counter reset: use the last call, clamping cached tokens to its input.
    await save([first, next, event(100, 110, 5, usage(100, 110, 5), null)]);
    const reset = await readCodexRolloutMetrics(file);
    assert.equal(reset.contextWindow, 475000);
    assert.equal(reset.lastInputTokens, 0);
    assert.equal(reset.lastCacheRead, 100);
    assert.equal(reset.sessionCumulative, 12610);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
