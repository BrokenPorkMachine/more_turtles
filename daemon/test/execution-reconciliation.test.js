import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemonServer } from '../src/server.js';
import { TerminalExecutor } from '../src/executor.js';
import { ExecutionLedger } from '../src/execution-ledger.js';
import { AuditLog } from '../src/audit.js';

const TEST_TOKEN = 'test-secret-token-00112233445566778899aabbccddeeff';

function req(method, url, body = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const request = http.request({
      method,
      host: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_TOKEN}`,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
      });
    });
    request.on('error', reject);
    if (body !== null) request.write(JSON.stringify(body));
    request.end();
  });
}

function testConfig(dir, overrides = {}) {
  return {
    host: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    workspaceRoot: dir,
    defaultTimeoutMs: 10_000,
    maxOutputBytes: 32_768,
    checkpointsEnabled: false,
    resultStorePath: path.join(dir, 'results.json'),
    executionLedgerPath: path.join(dir, 'execution-ledger.json'),
    auditLogPath: path.join(dir, 'audit.jsonl'),
    ...overrides,
  };
}

async function start(config, executor = null) {
  const daemon = executor ? createDaemonServer(config, executor) : createDaemonServer(config);
  const addr = await daemon.listen();
  return {
    daemon,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => daemon.close(),
  };
}

function effectCount(effectPath) {
  if (!fs.existsSync(effectPath)) return 0;
  return fs.readFileSync(effectPath, 'utf8').length;
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, effectPath: path.join(dir, 'side-effects.txt') };
}

function sideEffectCommand(effectPath) {
  return `printf x >> '${effectPath}'`;
}

function executionBody(command, idempotencyKey, executionId) {
  return {
    command,
    sessionId: 'reconciliation-session',
    turnId: 'turn-1',
    seq: 1,
    idempotencyKey,
    executionId,
  };
}

test('backend crash and reconnect replays the original identity without a second subprocess', async () => {
  const { dir, effectPath } = tempDir('turtles-backend-crash-');
  const config = testConfig(dir);
  const body = executionBody(sideEffectCommand(effectPath), 'key-backend-crash', 'exec-backend-crash');

  /** @type {string | undefined} */
  let expectedRunId;
  const first = await start(config);
  try {
    const initial = await req('POST', `${first.baseUrl}/api/exec`, body);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.status, 'completed');
    assert.equal(initial.body.executionId, 'exec-backend-crash');
    expectedRunId = initial.body.runId;
    assert.equal(effectCount(effectPath), 1, 'the original request must run exactly one subprocess');
  } finally {
    await first.close();
  }

  const reconnected = await start(config);
  try {
    const replay = await req('POST', `${reconnected.baseUrl}/api/exec`, body);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotencyReplay, true);
    assert.equal(replay.body.executionId, 'exec-backend-crash');
    assert.equal(replay.body.runId, expectedRunId);
    assert.equal(effectCount(effectPath), 1, 'reconnect must not start a second subprocess');
  } finally {
    await reconnected.close();
  }
});

test('a lost acknowledgement is UNCERTAIN, never auto-retried, and requires explicit reconciliation', async () => {
  const { dir, effectPath } = tempDir('turtles-lost-ack-');
  const config = testConfig(dir);
  const body = executionBody(sideEffectCommand(effectPath), 'key-lost-ack', 'exec-lost-ack');

  const executor = new TerminalExecutor({ ...config, audit: new AuditLog(config.auditLogPath) });
  const originalExecute = executor.execute.bind(executor);
  let claimWasPersistedBeforeSubprocess = false;
  executor.execute = async (...args) => {
    const ledgerRaw = fs.readFileSync(config.executionLedgerPath, 'utf8');
    claimWasPersistedBeforeSubprocess = ledgerRaw.includes('"status":"running"')
      && ledgerRaw.includes('exec-lost-ack');
    return originalExecute(...args);
  };

  const server = await start(config, executor);
  try {
    const initial = await req('POST', `${server.baseUrl}/api/exec`, body);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.status, 'completed');
    assert.equal(effectCount(effectPath), 1, 'initial execution must have one real subprocess side effect');
    assert.equal(claimWasPersistedBeforeSubprocess, true, 'claim must be durable before the subprocess starts');

    await server.daemon.executionLedger.markUncertain(
      ExecutionLedger.key(body),
      'ack_lost_after_execution',
    );

    const automaticRetry = await req('POST', `${server.baseUrl}/api/exec`, body);
    assert.equal(automaticRetry.status, 409);
    assert.equal(automaticRetry.body.status, 'reconciliation_required');
    assert.equal(effectCount(effectPath), 1, 'an uncertain identity must never auto-retry');

    const unauthorized = await req('POST', `${server.baseUrl}/api/exec/reconcile`, body);
    assert.equal(unauthorized.status, 403);
    assert.equal(unauthorized.body.status, 'authorization_required');
    assert.equal(effectCount(effectPath), 1);

    const reconciled = await req('POST', `${server.baseUrl}/api/exec/reconcile`, {
      ...body,
      authorizeUncertain: true,
    });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.idempotencyReplay, true);
    assert.equal(reconciled.body.runId, initial.body.runId);
    assert.equal(reconciled.body.executionId, 'exec-lost-ack');
    assert.equal(effectCount(effectPath), 1, 'reconciliation must retrieve the stored result, not re-execute');

    const entries = fs.readFileSync(config.auditLogPath, 'utf8')
      .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(entries.some((entry) => entry.type === 'execution_reconciliation_required'));
    assert.ok(entries.some((entry) => entry.type === 'uncertain_reconciliation_authorized'));
    const reconciliationEvents = entries.filter((entry) => entry.type.includes('reconcil'));
    for (const event of reconciliationEvents) {
      assert.ok(!('command' in event), 'reconciliation audit events must not contain command text');
      assert.ok(!('stdout' in event), 'reconciliation audit events must not contain output');
      assert.ok(!('stderr' in event), 'reconciliation audit events must not contain output');
      assert.ok(!('token' in event), 'reconciliation audit events must not contain credentials');
    }
  } finally {
    await server.close();
  }
});
