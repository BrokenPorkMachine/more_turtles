import test from 'node:test';
import assert from 'node:assert/strict';
import { CommandQueue } from '../shared/queue.js';

test('enqueue deduplicates by idempotency key and preserves state', () => {
  const q = new CommandQueue();
  const first = q.enqueue({ cmd: 'pwd', idempotencyKey: 'key-1' });
  assert.equal(first.duplicate, false);
  q.markSent('key-1');
  const second = q.enqueue({ cmd: 'pwd', idempotencyKey: 'key-1' });
  assert.equal(second.duplicate, true);
  assert.equal(second.item.status, 'sent');
  assert.equal(q.pending().length, 0);
});

test('claimCommand blocks re-dispatch after a DOM re-render changes the message key', () => {
  const q = new CommandQueue();
  const cmd = { cmd: 'echo turtle-010', idempotencyKey: 'test-010', reason: 'Test 010' };

  // Same command detected twice from different DOM nodes / positions.
  assert.equal(q.claimCommand(cmd), true);
  assert.equal(q.claimCommand({ ...cmd, domKey: 'msg-7-abc' }), false);

  // A genuinely different command is still allowed.
  assert.equal(q.claimCommand({ ...cmd, cmd: 'echo turtle-011', idempotencyKey: 'test-011' }), true);
  assert.equal(q.claimCount, 2);
  assert.equal(q.duplicateClaims, 1);

  q.clear();
  assert.equal(q.claimCount, 0);
  assert.equal(q.duplicateClaims, 0);
  assert.equal(q.claimCommand(cmd), true);
  assert.equal(q.claimCount, 1);
});

test('an idempotency key cannot claim different command work', () => {
  const q = new CommandQueue();
  assert.equal(q.claimCommand({ cmd: 'echo first', idempotencyKey: 'same-key' }), true);
  assert.equal(q.claimCommand({ cmd: 'echo second', idempotencyKey: 'same-key' }), false);
  assert.equal(q.claimCount, 1);
  assert.equal(q.duplicateClaims, 1);

  q.enqueue({ cmd: 'echo first', idempotencyKey: 'queue-key' });
  const conflict = q.enqueue({ cmd: 'echo second', idempotencyKey: 'queue-key' });
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.duplicate, false);
});

test('non-retryable failures become terminal without scheduling retries', () => {
  const q = new CommandQueue();
  q.enqueue({ cmd: 'echo hi', idempotencyKey: 'reject-key' });
  q.markSent('reject-key');
  const item = q.markRejected('reject-key', 'idempotency conflict');
  assert.equal(item.status, 'failed');
  assert.equal(item.lastError, 'idempotency conflict');
  assert.equal(q.retryDue(Number.MAX_SAFE_INTEGER).length, 0);
});

test('failed commands retry with exponential backoff then give up', () => {
  const q = new CommandQueue({ maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 5000 });
  q.enqueue({ cmd: 'flaky', idempotencyKey: 'key-1' });
  q.markSent('key-1');
  q.markFailed('key-1', 'network error', 1000);
  assert.equal(q.retryDue(1000).length, 0);
  assert.equal(q.retryDue(2000).length, 1);
  assert.equal(q.get('key-1').attempts, 1);

  q.markSent('key-1');
  q.markFailed('key-1', 'network error', 2000);
  assert.equal(q.get('key-1').nextAttemptAt, 4000);
  assert.equal(q.retryDue(3999).length, 0);
  assert.equal(q.retryDue(4000).length, 1);

  q.markSent('key-1');
  q.markFailed('key-1', 'network error', 4000);
  assert.equal(q.get('key-1').status, 'failed');
  assert.equal(q.retryDue(999_999).length, 0);
});

test('acks stop retries and keep the queue clear', () => {
  const q = new CommandQueue();
  q.enqueue({ cmd: 'echo hi', idempotencyKey: 'k' });
  q.markSent('k');
  q.markAcked('k');
  q.markFailed('k', 'late error', 0);
  assert.equal(q.retryDue(Number.MAX_SAFE_INTEGER).length, 0);
});

test('turn budget is enforced and resettable', () => {
  const q = new CommandQueue({ maxTurns: 2 });
  assert.equal(q.canExecute(), true);
  assert.equal(q.consumeTurn(), true);
  assert.equal(q.consumeTurn(), true);
  assert.equal(q.canExecute(), false);
  assert.equal(q.consumeTurn(), false);
  assert.ok(q.currentTurnId);
  q.resetTurns();
  assert.equal(q.turnCount, 0);
  assert.equal(q.currentTurnId, null);
  assert.equal(q.canExecute(), true);
});

test('clear removes all queued commands', () => {
  const q = new CommandQueue();
  q.enqueue({ idempotencyKey: 'a' });
  q.enqueue({ idempotencyKey: 'b' });
  q.clear();
  assert.equal(q.pending().length, 0);
});
