import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  DEFAULT_IDEMPOTENCY_TTL_MS,
} from '../src/config.js';
import {
  effectCount,
  executionBody,
  readAuditEntries,
  readJson,
  readLedgerEntry,
  req,
  sideEffectCommand,
  startIsolatedDaemon,
  tempDir,
  testConfig,
  waitFor,
  waitForFile,
} from './helpers/isolated-daemon.mjs';

// Abrupt single-process termination is a POSIX fault-injection primitive.
const abruptTest = process.platform === 'win32' ? test.skip : test;

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function retainedRunId(config) {
  const snapshot = readJson(config.resultStorePath);
  assert.equal(snapshot?.entries?.length, 1, 'one durable result should be retained');
  const runId = snapshot.entries[0].result?.runId;
  assert.ok(typeof runId === 'string' && runId, 'durable result must carry its original runId');
  return runId;
}

abruptTest('backend crash and reconnect replays the original identity without a second subprocess', async () => {
  const { dir, effectPath } = tempDir('turtles-abrupt-before-complete-');
  const config = testConfig(dir);
  const body = executionBody(sideEffectCommand(effectPath), 'key-before-complete', 'exec-before-complete');
  let daemon = await startIsolatedDaemon(config, 'before-complete');
  try {
    const pending = req('POST', `${daemon.baseUrl}/api/exec`, body).catch(() => null);
    await waitForFile(config.__beforeCompleteReady);

    assert.equal(effectCount(effectPath), 1, 'the side effect must be real and complete before the crash');
    const runId = retainedRunId(config);
    const beforeCrash = readLedgerEntry(config, body);
    assert.equal(beforeCrash?.status, 'running');
    assert.equal(beforeCrash.pid, daemon.pid);

    await daemon.killAbruptly();
    await pending;

    daemon = await startIsolatedDaemon(config);
    const afterRestart = readLedgerEntry(config, body);
    assert.equal(afterRestart?.status, 'uncertain', 'a stale previous-process claim becomes uncertain on restart');
    assert.equal(afterRestart.reason, 'previous_process');

    const automatic = await req('POST', `${daemon.baseUrl}/api/exec`, body);
    assert.equal(automatic.status, 409);
    assert.equal(automatic.body.status, 'reconciliation_required');

    const reconciled = await req('POST', `${daemon.baseUrl}/api/exec/reconcile`, {
      ...body,
      authorizeUncertain: true,
    });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.idempotencyReplay, true);
    assert.equal(reconciled.body.runId, runId);
    assert.equal(effectCount(effectPath), 1, 'reconciliation must replay the retained result, not execute again');
    assert.equal(readLedgerEntry(config, body)?.status, 'completed');
  } finally {
    await daemon.killAbruptly();
    cleanup(dir);
  }
});

abruptTest('an abrupt SIGKILL after a durable claim leaves no subprocess and requires authorization', async () => {
  const { dir, effectPath } = tempDir('turtles-abrupt-pre-spawn-');
  const config = testConfig(dir);
  const body = executionBody(sideEffectCommand(effectPath), 'key-pre-spawn', 'exec-pre-spawn');
  let daemon = await startIsolatedDaemon(config, 'pre-spawn');
  try {
    const pending = req('POST', `${daemon.baseUrl}/api/exec`, body).catch(() => null);
    await waitForFile(config.__preSpawnReady);

    const claimed = readLedgerEntry(config, body);
    assert.equal(claimed?.status, 'running', 'the claim must be durable before any subprocess');
    assert.equal(claimed.pid, daemon.pid);
    assert.equal(effectCount(effectPath), 0, 'no subprocess was created before the crash');
    assert.equal(readAuditEntries(config).filter((entry) => entry.type === 'exec').length, 0);

    await daemon.killAbruptly();
    await pending;

    daemon = await startIsolatedDaemon(config);
    assert.equal(readLedgerEntry(config, body)?.status, 'uncertain');

    const automatic = await req('POST', `${daemon.baseUrl}/api/exec`, body);
    assert.equal(automatic.status, 409);
    assert.equal(automatic.body.status, 'reconciliation_required');
    assert.equal(effectCount(effectPath), 0);

    const unauthorized = await req('POST', `${daemon.baseUrl}/api/exec/reconcile`, body);
    assert.equal(unauthorized.status, 403);
    assert.equal(unauthorized.body.status, 'authorization_required');

    const authorized = await req('POST', `${daemon.baseUrl}/api/exec/reconcile`, {
      ...body,
      authorizeUncertain: true,
    });
    assert.equal(authorized.status, 200);
    assert.equal(authorized.body.status, 'completed');
    assert.equal(effectCount(effectPath), 1, 'explicit authorization may run the never-started command once');
    assert.equal(readLedgerEntry(config, body)?.status, 'completed');
  } finally {
    await daemon.killAbruptly();
    cleanup(dir);
  }
});

abruptTest('an abrupt SIGKILL during a harmless subprocess is never automatically re-executed', { timeout: 30_000 }, async () => {
  const { dir, effectPath } = tempDir('turtles-abrupt-subprocess-');
  const config = testConfig(dir, { defaultTimeoutMs: 20_000 });
  const body = executionBody(
    `printf r >> '${effectPath}'; sleep 5`,
    'key-subprocess',
    'exec-subprocess',
  );
  let daemon = await startIsolatedDaemon(config, 'subprocess-running');
  try {
    const pending = req('POST', `${daemon.baseUrl}/api/exec`, body).catch(() => null);
    await waitForFile(config.__subprocessStarted);
    await waitFor(() => effectCount(effectPath) === 1, 5_000, 'one real subprocess side effect');

    const running = readLedgerEntry(config, body);
    assert.equal(running?.status, 'running');
    assert.equal(running.pid, daemon.pid);

    await daemon.killAbruptly();
    await pending;

    daemon = await startIsolatedDaemon(config);
    assert.equal(readLedgerEntry(config, body)?.status, 'uncertain');

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const automatic = await req('POST', `${daemon.baseUrl}/api/exec`, body);
      assert.equal(automatic.status, 409);
      assert.equal(automatic.body.status, 'reconciliation_required');
    }
    assert.equal(effectCount(effectPath), 1, 'automatic retries after a kill must never create a second effect');

    const authorized = await req('POST', `${daemon.baseUrl}/api/exec/reconcile`, {
      ...body,
      authorizeUncertain: true,
    });
    assert.equal(authorized.status, 200);
    assert.equal(effectCount(effectPath), 2, 'explicit authorization re-runs a command whose result was never durable');
    assert.equal(readLedgerEntry(config, body)?.status, 'completed');
  } finally {
    await daemon.killAbruptly();
    cleanup(dir);
  }
});

abruptTest('twelve concurrent reconciliations after restart produce one completed identity and one side effect', async () => {
  const { dir, effectPath } = tempDir('turtles-abrupt-concurrent-reconcile-');
  const config = testConfig(dir);
  const body = executionBody(sideEffectCommand(effectPath), 'key-concurrent', 'exec-concurrent');
  let daemon = await startIsolatedDaemon(config, 'before-complete');
  try {
    const pending = req('POST', `${daemon.baseUrl}/api/exec`, body).catch(() => null);
    await waitForFile(config.__beforeCompleteReady);
    const runId = retainedRunId(config);
    await daemon.killAbruptly();
    await pending;

    daemon = await startIsolatedDaemon(config);
    const responses = await Promise.all(Array.from({ length: 12 }, () => req(
      'POST',
      `${daemon.baseUrl}/api/exec/reconcile`,
      { ...body, authorizeUncertain: true },
    )));
    assert.equal(responses.filter((response) => response.status === 200).length, 12);
    assert.equal(new Set(responses.map((response) => response.body.runId)).size, 1);
    assert.ok(responses.every((response) => response.body.runId === runId));
    assert.ok(responses.every((response) => response.body.idempotencyReplay === true));
    assert.equal(effectCount(effectPath), 1);
    assert.equal(readAuditEntries(config).filter((entry) => entry.type === 'exec').length, 1);
  } finally {
    await daemon.killAbruptly();
    cleanup(dir);
  }
});

abruptTest('a restarted daemon preserves ledger entries and authorization metadata byte-for-byte', async () => {
  const { dir, effectPath } = tempDir('turtles-abrupt-ledger-restart-');
  const config = testConfig(dir);
  const body = executionBody(sideEffectCommand(effectPath), 'key-ledger-restart', 'exec-ledger-restart');
  let daemon = await startIsolatedDaemon(config);
  try {
    const initial = await req('POST', `${daemon.baseUrl}/api/exec`, body);
    assert.equal(initial.status, 200);
    assert.equal(effectCount(effectPath), 1);

    await daemon.killAbruptly();
    const beforeRaw = fs.readFileSync(config.executionLedgerPath, 'utf8');
    const before = readJson(config.executionLedgerPath);

    daemon = await startIsolatedDaemon(config);
    assert.equal(fs.readFileSync(config.executionLedgerPath, 'utf8'), beforeRaw);
    assert.deepEqual(readJson(config.executionLedgerPath).entries, before.entries);

    const replay = await req('POST', `${daemon.baseUrl}/api/exec`, body);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotencyReplay, true);
    assert.equal(effectCount(effectPath), 1);

    const authorizedEntry = readLedgerEntry(config, body);
    assert.ok(authorizedEntry.updatedAt > 0);
    assert.equal(authorizedEntry.status, 'completed');
    assert.equal(authorizedEntry.resultStatus, 'completed');
  } finally {
    await daemon.killAbruptly();
    cleanup(dir);
  }
});

abruptTest('a completed identity rediscovered after the real result TTL expires never re-executes', { timeout: 15_000 }, async () => {
  const { dir, effectPath } = tempDir('turtles-abrupt-ttl-');
  const config = testConfig(dir, { idempotencyTtlMs: 1_000 });
  const body = executionBody(sideEffectCommand(effectPath), 'key-ttl', 'exec-ttl');
  let daemon = await startIsolatedDaemon(config);
  try {
    assert.equal(DEFAULT_IDEMPOTENCY_TTL_MS, 5 * 60 * 1000, 'production result TTL is five minutes');
    const initial = await req('POST', `${daemon.baseUrl}/api/exec`, body);
    assert.equal(initial.status, 200);
    assert.equal(effectCount(effectPath), 1);

    await daemon.killAbruptly();
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    daemon = await startIsolatedDaemon(config);

    const result = await req('GET', `${daemon.baseUrl}/api/exec/result?sessionId=${body.sessionId}&idempotencyKey=${body.idempotencyKey}`);
    assert.equal(result.status, 404);
    assert.equal(result.body.status, 'not_ready');

    const automatic = await req('POST', `${daemon.baseUrl}/api/exec`, body);
    assert.equal(automatic.status, 409);
    assert.equal(automatic.body.status, 'reconciliation_required');

    const reconcile = await req('POST', `${daemon.baseUrl}/api/exec/reconcile`, {
      ...body,
      authorizeUncertain: true,
    });
    assert.equal(reconcile.status, 409);
    assert.equal(reconcile.body.status, 'reconciliation_required');
    assert.match(reconcile.body.error, /expired/i);
    assert.equal(effectCount(effectPath), 1, 'an expired retained result must never trigger re-execution');
    assert.equal(readLedgerEntry(config, body)?.status, 'completed');

    const reissued = executionBody(sideEffectCommand(effectPath), 'key-ttl-reissued', 'exec-ttl-reissued');
    const fresh = await req('POST', `${daemon.baseUrl}/api/exec`, reissued);
    assert.equal(fresh.status, 200);
    assert.equal(effectCount(effectPath), 2, 'only a new authorized identity may execute again');
  } finally {
    await daemon.killAbruptly();
    cleanup(dir);
  }
});
