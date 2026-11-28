import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  IdempotencyConflictError,
  IdempotencyStore,
  normalizeExecutionRequest,
} from '../src/idempotency.js';

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-idempotency-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function executionRequest(idempotencyKey, overrides = {}) {
  return normalizeExecutionRequest({
    command: `echo ${idempotencyKey}`,
    sessionId: 'session-a',
    turnId: 'turn-a',
    seq: 1,
    idempotencyKey,
    ...overrides,
  });
}

function completedResult(request, overrides = {}) {
  return {
    status: 'completed',
    command: request.command,
    stdout: '[REDACTED]',
    stderr: '',
    exitCode: 0,
    runId: `run-${request.idempotencyKey}`,
    sessionId: request.sessionId,
    turnId: request.turnId,
    seq: request.seq,
    idempotencyKey: request.idempotencyKey,
    ...overrides,
  };
}

function readSnapshot(storePath) {
  return JSON.parse(fs.readFileSync(storePath, 'utf8'));
}

test('omitting resultStorePath preserves in-memory get/run replay behavior', async () => {
  const store = new IdempotencyStore();
  const request = executionRequest('memory-only');
  const result = completedResult(request);
  let executions = 0;
  const execute = async () => {
    executions += 1;
    return result;
  };

  assert.equal(store.resultStorePath, null);
  assert.equal(store.maxStoreBytes, 25 * 1024 * 1024);
  assert.deepEqual(store.getHealth(), { failures: 0, lastError: null, lastFailureAt: null });
  const first = await store.run(request, execute);
  const second = await store.run(request, execute);

  assert.equal(first.result, result);
  assert.equal(first.replayed, false);
  assert.equal(Object.hasOwn(first.result, 'idempotencyReplay'), false);
  assert.equal(second.replayed, true);
  assert.equal(second.result.idempotencyReplay, true);
  assert.equal(executions, 1);
  assert.deepEqual(store.get(request.sessionId, request.idempotencyKey), result);
  assert.equal(Object.hasOwn(store.get(request.sessionId, request.idempotencyKey), 'idempotencyReplay'), false);
});

test('completed results are synchronously persisted and replay after recreation', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const request = executionRequest('restart-key');
  const result = completedResult(request, { details: { redacted: true } });
  const store = new IdempotencyStore({ resultStorePath: storePath });

  assert.equal(fs.existsSync(storePath), false);
  const first = await store.run(request, async () => result);

  assert.equal(first.result, result);
  const snapshot = readSnapshot(storePath);
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.entries.length, 1);
  assert.equal(snapshot.entries[0].key, JSON.stringify([request.sessionId, request.idempotencyKey]));
  assert.deepEqual(snapshot.entries[0].result, result);
  assert.equal(Object.hasOwn(snapshot.entries[0], 'promise'), false);

  const recreated = new IdempotencyStore({ resultStorePath: storePath });
  assert.deepEqual(recreated.get(request.sessionId, request.idempotencyKey), result);
  const replay = await recreated.run(request, async () => {
    assert.fail('a persisted result must not execute again');
  });

  assert.equal(replay.replayed, true);
  assert.equal(replay.result.idempotencyReplay, true);
  assert.equal(replay.result.runId, result.runId);
  assert.deepEqual(recreated.get(request.sessionId, request.idempotencyKey), result);
});

test('persisted fingerprints still reject conflicting key reuse after recreation', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const request = executionRequest('conflict-key');
  const store = new IdempotencyStore({ resultStorePath: storePath });
  const result = completedResult(request);
  await store.run(request, async () => result);

  const recreated = new IdempotencyStore({ resultStorePath: storePath });
  for (const override of [
    { command: 'echo changed' },
    { cwd: '/different' },
    { turnId: 'different-turn' },
    { seq: request.seq + 1 },
  ]) {
    await assert.rejects(
      recreated.run(executionRequest(request.idempotencyKey, override), async () => {
        assert.fail('conflicting work must not execute');
      }),
      (error) => error instanceof IdempotencyConflictError
        && error.code === 'idempotency_conflict'
        && error.status === 409,
    );
  }
  assert.deepEqual(recreated.get(request.sessionId, request.idempotencyKey), result);

  const afterReset = executionRequest(request.idempotencyKey, { cwdEpoch: request.cwdEpoch + 1 });
  const replay = await recreated.run(afterReset, async () => {
    assert.fail('a process-local cwd epoch must not invalidate durable replay');
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.runId, result.runId);
});

test('session and idempotency key tuples cannot collide through embedded NULs', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const store = new IdempotencyStore({ resultStorePath: storePath });
  const first = executionRequest('b\u0000c', { sessionId: 'a', command: 'echo same' });
  const second = executionRequest('c', { sessionId: 'a\u0000b', command: 'echo same' });
  const firstResult = completedResult(first, { runId: 'first-run' });
  const secondResult = completedResult(second, { runId: 'second-run' });

  await store.run(first, async () => firstResult);
  const secondRun = await store.run(second, async () => secondResult);
  assert.equal(secondRun.replayed, false);
  assert.equal(secondRun.result.runId, 'second-run');

  const recreated = new IdempotencyStore({ resultStorePath: storePath });
  assert.equal(recreated.get(first.sessionId, first.idempotencyKey).runId, 'first-run');
  assert.equal(recreated.get(second.sessionId, second.idempotencyKey).runId, 'second-run');
});

test('expired entries are ignored on get and after recreation', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const request = executionRequest('expired-key');
  const result = completedResult(request);
  const store = new IdempotencyStore({ resultStorePath: storePath });
  await store.run(request, async () => result);

  const snapshot = readSnapshot(storePath);
  snapshot.entries[0].expiresAt = Date.now() - 1;
  fs.writeFileSync(storePath, JSON.stringify(snapshot));

  const recreated = new IdempotencyStore({ resultStorePath: storePath });
  assert.equal(recreated.get(request.sessionId, request.idempotencyKey), null);
  assert.equal(recreated.completed.size, 0);
  let executions = 0;
  const fresh = await recreated.run(request, async () => {
    executions += 1;
    return completedResult(request, { stdout: 'fresh' });
  });
  assert.equal(fresh.replayed, false);
  assert.equal(executions, 1);
  assert.equal(recreated.get(request.sessionId, request.idempotencyKey).stdout, 'fresh');

  const immediatelyExpired = new IdempotencyStore({
    resultStorePath: path.join(path.dirname(storePath), 'already-expired.json'),
    ttlMs: -1,
  });
  await immediatelyExpired.run(request, async () => result);
  assert.equal(immediatelyExpired.get(request.sessionId, request.idempotencyKey), null);
  assert.equal(new IdempotencyStore({
    resultStorePath: immediatelyExpired.resultStorePath,
  }).get(request.sessionId, request.idempotencyKey), null);
});

test('corrupt snapshots and invalid entries are ignored without losing valid entries', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const request = executionRequest('corrupt-key');
  const result = completedResult(request);
  fs.writeFileSync(storePath, '{"version":1,"entries":[');

  const store = new IdempotencyStore({ resultStorePath: storePath });
  assert.equal(store.get(request.sessionId, request.idempotencyKey), null);
  await store.run(request, async () => result);
  assert.equal(readSnapshot(storePath).version, 2);

  const validEntry = readSnapshot(storePath).entries[0];
  fs.writeFileSync(storePath, JSON.stringify({
    version: 2,
    entries: [
      null,
      [],
      {},
      { ...validEntry, key: 'missing-separator' },
      { ...validEntry, fingerprint: 'not-a-fingerprint' },
      { ...validEntry, expiresAt: 'later' },
      { ...validEntry, result: null },
      { ...validEntry, result: { status: 'busy' } },
      validEntry,
    ],
  }));
  const recovered = new IdempotencyStore({ resultStorePath: storePath });
  assert.deepEqual(recovered.get(request.sessionId, request.idempotencyKey), result);
  assert.equal(recovered.completed.size, 1);

  fs.writeFileSync(storePath, JSON.stringify({ version: 999, entries: [validEntry] }));
  assert.equal(new IdempotencyStore({ resultStorePath: storePath })
    .get(request.sessionId, request.idempotencyKey), null);
});

test('atomic snapshots use owner-only permissions where supported', { skip: process.platform === 'win32' }, async (t) => {
  const directory = tempDirectory(t);
  const storePath = path.join(directory, 'nested', 'results.json');
  const firstRequest = executionRequest('permissions-one');
  const store = new IdempotencyStore({ resultStorePath: storePath });
  await store.run(firstRequest, async () => completedResult(firstRequest));

  assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(storePath)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(path.dirname(storePath)), ['results.json']);

  fs.chmodSync(storePath, 0o644);
  const secondRequest = executionRequest('permissions-two');
  const recreated = new IdempotencyStore({ resultStorePath: storePath });
  await recreated.run(secondRequest, async () => completedResult(secondRequest));
  assert.equal(fs.statSync(storePath).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(storePath)), ['results.json']);
});

test('failed atomic replacement is fail-open and keeps the completed result replayable', async (t) => {
  const directory = tempDirectory(t);
  const storePath = path.join(directory, 'results.json');
  const firstRequest = executionRequest('atomic-one');
  const store = new IdempotencyStore({ resultStorePath: storePath });
  await store.run(firstRequest, async () => completedResult(firstRequest));
  const before = fs.readFileSync(storePath, 'utf8');
  const diagnostics = [];
  store.logger = (line) => diagnostics.push(line);

  t.mock.method(fs, 'renameSync', () => {
    throw new Error('simulated rename failure');
  });
  const secondRequest = executionRequest('atomic-two');
  const result = completedResult(secondRequest);
  const second = await store.run(secondRequest, async () => result);

  assert.equal(second.replayed, false);
  assert.equal(second.result, result);
  assert.equal(store.get(secondRequest.sessionId, secondRequest.idempotencyKey), result);
  const replay = await store.run(secondRequest, async () => {
    assert.fail('a completed result must replay after a persistence failure');
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.idempotencyReplay, true);
  assert.equal(fs.readFileSync(storePath, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(directory), ['results.json']);
  const health = store.getHealth();
  assert.equal(health.failures, 1);
  assert.match(health.lastError, /simulated rename failure/);
  assert.equal(Number.isNaN(Date.parse(health.lastFailureAt)), false);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /idempotency result store write failed \(1 so far\)/);
});

test('a broken store path returns completed results and rate-limits visible diagnostics', async (t) => {
  const directory = tempDirectory(t);
  const blocker = path.join(directory, 'not-a-directory');
  fs.writeFileSync(blocker, 'blocked');
  const storePath = path.join(blocker, 'results.json');
  const store = new IdempotencyStore({ resultStorePath: storePath });
  const diagnostics = [];
  store.logger = (line) => diagnostics.push(line);
  const request = executionRequest('broken-store');
  const result = completedResult(request);
  let executions = 0;
  const execute = async () => {
    executions += 1;
    return result;
  };

  const first = await store.run(request, execute);
  assert.equal(first.replayed, false);
  assert.equal(first.result, result);
  assert.equal(store.get(request.sessionId, request.idempotencyKey), result);
  const replay = await store.run(request, execute);
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.idempotencyReplay, true);
  assert.equal(executions, 1);
  assert.equal(fs.existsSync(storePath), false);

  for (let index = 1; index < 10; index += 1) {
    const nextRequest = executionRequest(`broken-store-${index}`);
    await store.run(nextRequest, async () => completedResult(nextRequest));
  }
  const health = store.getHealth();
  assert.equal(health.failures, 10);
  assert.match(health.lastError, /EEXIST|ENOTDIR/);
  assert.equal(Number.isNaN(Date.parse(health.lastFailureAt)), false);
  assert.equal(diagnostics.length, 2);
  assert.match(diagnostics[0], /\(1 so far\)/);
  assert.match(diagnostics[1], /\(10 so far\)/);
});

test('maxEntries evicts the oldest result in memory and on disk', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const firstRequest = executionRequest('entries-one');
  const secondRequest = executionRequest('entries-two');
  const thirdRequest = executionRequest('entries-three');
  const store = new IdempotencyStore({ resultStorePath: storePath, maxEntries: 2 });
  await store.run(firstRequest, async () => completedResult(firstRequest));
  await store.run(secondRequest, async () => completedResult(secondRequest));

  const recreated = new IdempotencyStore({ resultStorePath: storePath, maxEntries: 2 });
  const replay = await recreated.run(firstRequest, async () => {
    assert.fail('the oldest retained entry should still replay');
  });
  assert.equal(replay.replayed, true);
  await recreated.run(thirdRequest, async () => completedResult(thirdRequest));

  assert.equal(recreated.get(firstRequest.sessionId, firstRequest.idempotencyKey), null);
  assert.equal(recreated.get(secondRequest.sessionId, secondRequest.idempotencyKey).runId,
    `run-${secondRequest.idempotencyKey}`);
  assert.equal(recreated.get(thirdRequest.sessionId, thirdRequest.idempotencyKey).runId,
    `run-${thirdRequest.idempotencyKey}`);
  assert.deepEqual(readSnapshot(storePath).entries.map((entry) => entry.key), [
    JSON.stringify([secondRequest.sessionId, secondRequest.idempotencyKey]),
    JSON.stringify([thirdRequest.sessionId, thirdRequest.idempotencyKey]),
  ]);
});

test('maxStoreBytes evicts oldest entries and survives recreation within the bound', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const maxStoreBytes = 1024;
  const firstRequest = executionRequest('bytes-one');
  const secondRequest = executionRequest('bytes-two');
  const thirdRequest = executionRequest('bytes-three');
  const store = new IdempotencyStore({ resultStorePath: storePath, maxStoreBytes });
  await store.run(firstRequest, async () => completedResult(firstRequest, { stdout: 'a'.repeat(500) }));
  await store.run(secondRequest, async () => completedResult(secondRequest, { stdout: 'b'.repeat(500) }));

  assert.ok(fs.statSync(storePath).size <= maxStoreBytes);
  assert.equal(store.get(firstRequest.sessionId, firstRequest.idempotencyKey), null);
  assert.equal(store.get(secondRequest.sessionId, secondRequest.idempotencyKey).stdout, 'b'.repeat(500));

  const recreated = new IdempotencyStore({ resultStorePath: storePath, maxStoreBytes });
  assert.equal(recreated.get(firstRequest.sessionId, firstRequest.idempotencyKey), null);
  assert.equal(recreated.get(secondRequest.sessionId, secondRequest.idempotencyKey).stdout, 'b'.repeat(500));
  await recreated.run(thirdRequest, async () => completedResult(thirdRequest, { stdout: 'c'.repeat(500) }));

  assert.ok(fs.statSync(storePath).size <= maxStoreBytes);
  const finalStore = new IdempotencyStore({ resultStorePath: storePath, maxStoreBytes });
  assert.equal(finalStore.get(secondRequest.sessionId, secondRequest.idempotencyKey), null);
  assert.equal(finalStore.get(thirdRequest.sessionId, thirdRequest.idempotencyKey).stdout, 'c'.repeat(500));
});

test('an individually oversized result replays in memory without affecting disk accounting', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const maxStoreBytes = 1024;
  const smallRequest = executionRequest('oversized-small');
  const hugeRequest = executionRequest('oversized-huge');
  const store = new IdempotencyStore({ resultStorePath: storePath, maxStoreBytes });
  await store.run(smallRequest, async () => completedResult(smallRequest, { stdout: 'small' }));
  const before = fs.readFileSync(storePath, 'utf8');
  const persistedBytes = store.completedBytes;
  const persistedEntries = store.persistedEntries;
  const hugeResult = completedResult(hugeRequest, { stdout: 'x'.repeat(maxStoreBytes * 4) });

  const huge = await store.run(hugeRequest, async () => hugeResult);
  assert.equal(huge.replayed, false);
  assert.equal(huge.result, hugeResult);
  assert.equal(store.get(hugeRequest.sessionId, hugeRequest.idempotencyKey), hugeResult);
  assert.equal(store.completedBytes, persistedBytes);
  assert.equal(store.persistedEntries, persistedEntries);
  assert.equal(fs.readFileSync(storePath, 'utf8'), before);
  assert.ok(fs.statSync(storePath).size <= maxStoreBytes);
  const replay = await store.run(hugeRequest, async () => {
    assert.fail('an oversized completed result must remain replayable in memory');
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.idempotencyReplay, true);

  const recreated = new IdempotencyStore({ resultStorePath: storePath, maxStoreBytes });
  assert.equal(recreated.get(smallRequest.sessionId, smallRequest.idempotencyKey).stdout, 'small');
  assert.equal(recreated.get(hugeRequest.sessionId, hugeRequest.idempotencyKey), null);
});

test('non-JSON results replay in memory but are omitted from every snapshot', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const maxStoreBytes = 1024;
  const smallRequest = executionRequest('non-json-small');
  const circularRequest = executionRequest('non-json-circular');
  const store = new IdempotencyStore({ resultStorePath: storePath, maxStoreBytes });
  await store.run(smallRequest, async () => completedResult(smallRequest, { stdout: 'small' }));
  const before = fs.readFileSync(storePath, 'utf8');
  const persistedBytes = store.completedBytes;
  const persistedEntries = store.persistedEntries;
  const circularResult = completedResult(circularRequest);
  circularResult.self = circularResult;

  const first = await store.run(circularRequest, async () => circularResult);
  assert.equal(first.result, circularResult);
  assert.equal(store.get(circularRequest.sessionId, circularRequest.idempotencyKey), circularResult);
  assert.equal(store.completedBytes, persistedBytes);
  assert.equal(store.persistedEntries, persistedEntries);
  assert.equal(fs.readFileSync(storePath, 'utf8'), before);

  const thirdRequest = executionRequest('non-json-later');
  await store.run(thirdRequest, async () => completedResult(thirdRequest));
  assert.deepEqual(readSnapshot(storePath).entries.map((entry) => entry.key), [
    JSON.stringify([smallRequest.sessionId, smallRequest.idempotencyKey]),
    JSON.stringify([thirdRequest.sessionId, thirdRequest.idempotencyKey]),
  ]);
  const replay = await store.run(circularRequest, async () => {
    assert.fail('a non-JSON completed result must remain replayable in memory');
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.idempotencyReplay, true);
  assert.equal(replay.result.self, circularResult);

  const recreated = new IdempotencyStore({ resultStorePath: storePath, maxStoreBytes });
  assert.equal(recreated.get(circularRequest.sessionId, circularRequest.idempotencyKey), null);
  assert.equal(recreated.get(thirdRequest.sessionId, thirdRequest.idempotencyKey).runId,
    `run-${thirdRequest.idempotencyKey}`);
});

test('memory-only results count toward maxEntries and can evict the oldest disk entry', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const firstRequest = executionRequest('memory-bound-one');
  const memoryRequest = executionRequest('memory-bound-memory');
  const thirdRequest = executionRequest('memory-bound-three');
  const store = new IdempotencyStore({ resultStorePath: storePath, maxEntries: 2, maxStoreBytes: 1024 });
  await store.run(firstRequest, async () => completedResult(firstRequest));
  const memoryResult = completedResult(memoryRequest, { stdout: 'x'.repeat(4096) });
  await store.run(memoryRequest, async () => memoryResult);
  assert.deepEqual(readSnapshot(storePath).entries.map((entry) => entry.key), [
    JSON.stringify([firstRequest.sessionId, firstRequest.idempotencyKey]),
  ]);

  await store.run(thirdRequest, async () => completedResult(thirdRequest));
  assert.equal(store.completed.size, 2);
  assert.equal(store.get(firstRequest.sessionId, firstRequest.idempotencyKey), null);
  assert.equal(store.get(memoryRequest.sessionId, memoryRequest.idempotencyKey), memoryResult);
  assert.equal(store.get(thirdRequest.sessionId, thirdRequest.idempotencyKey).runId,
    `run-${thirdRequest.idempotencyKey}`);
  assert.deepEqual(readSnapshot(storePath).entries.map((entry) => entry.key), [
    JSON.stringify([thirdRequest.sessionId, thirdRequest.idempotencyKey]),
  ]);
});

test('in-flight promises never appear in the durable snapshot', async (t) => {
  const storePath = path.join(tempDirectory(t), 'results.json');
  const completedRequest = executionRequest('inflight-completed');
  const pendingRequest = executionRequest('inflight-pending');
  const store = new IdempotencyStore({ resultStorePath: storePath });
  await store.run(completedRequest, async () => completedResult(completedRequest));
  const before = fs.readFileSync(storePath, 'utf8');

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let executions = 0;
  const execute = async () => {
    executions += 1;
    await gate;
    return completedResult(pendingRequest);
  };
  const running = store.run(pendingRequest, execute);
  const joined = store.run(pendingRequest, async () => {
    assert.fail('an in-flight duplicate must share the original promise');
  });
  await Promise.resolve();

  assert.equal(fs.readFileSync(storePath, 'utf8'), before);
  const during = new IdempotencyStore({ resultStorePath: storePath });
  assert.equal(during.get(pendingRequest.sessionId, pendingRequest.idempotencyKey), null);
  assert.equal(during.completed.size, 1);

  release();
  const [first, second] = await Promise.all([running, joined]);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.result.idempotencyReplay, true);
  assert.equal(second.result.runId, first.result.runId);
  assert.equal(executions, 1);

  const snapshot = readSnapshot(storePath);
  assert.equal(snapshot.entries.length, 2);
  assert.equal(snapshot.entries.some((entry) => Object.hasOwn(entry, 'promise')), false);
  assert.equal(new IdempotencyStore({ resultStorePath: storePath })
    .get(pendingRequest.sessionId, pendingRequest.idempotencyKey).runId, first.result.runId);
});

test('busy and confirmation-required results are not persisted or replayed', async (t) => {
  const directory = tempDirectory(t);
  for (const status of ['busy', 'confirmation_required']) {
    const storePath = path.join(directory, `${status}.json`);
    const request = executionRequest(status);
    const store = new IdempotencyStore({ resultStorePath: storePath });
    let executions = 0;
    const execute = async () => {
      executions += 1;
      return { status };
    };

    assert.equal((await store.run(request, execute)).replayed, false);
    assert.equal((await store.run(request, execute)).replayed, false);
    assert.equal(executions, 2);
    assert.equal(store.get(request.sessionId, request.idempotencyKey), null);
    assert.equal(fs.existsSync(storePath), false);
  }
});
