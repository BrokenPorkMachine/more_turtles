import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog } from '../src/audit.js';
import { createDaemonServer } from '../src/server.js';

// A regular file where a directory is needed makes every append fail with ENOTDIR.
function brokenLogPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-audit-fail-'));
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'a file where a directory is needed');
  return { dir, file: path.join(blocker, 'sub', 'audit.jsonl') };
}

test('recordFailure counts failures and logs only the first one', () => {
  const log = new AuditLog(path.join(os.tmpdir(), 'turtles-audit-unused.jsonl'));
  const lines = [];
  log.logger = (line) => lines.push(line);
  assert.deepEqual(log.getHealth(), { failures: 0, lastError: null, lastFailureAt: null });
  log.recordFailure(new Error('disk full'));
  log.recordFailure(new Error('disk still full'));
  const health = log.getHealth();
  assert.equal(health.failures, 2);
  assert.equal(health.lastError, 'disk still full');
  assert.ok(health.lastFailureAt);
  assert.equal(lines.length, 1, 'only the first failure is written to stderr');
  assert.match(lines[0], /disk full/);
});

test('a broken audit log does not block execution and the failure is counted', async (t) => {
  const { dir, file } = brokenLogPath();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const audit = new AuditLog(file);
  const lines = [];
  audit.logger = (line) => lines.push(line);
  assert.throws(() => audit.append({ type: 'probe' }), 'the broken path must really fail');
  assert.equal(audit.getHealth().failures, 0, 'append throws; counting is the caller job');

  const pairing = 'audit-failure-test-credential';
  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    token: pairing,
    defaultTimeoutMs: 10_000,
    maxOutputBytes: 32_768,
    audit,
  });
  const addr = await daemon.listen();
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairing}` },
      body: JSON.stringify({ command: 'echo audit-still-runs', sessionId: 'audit-failure' }),
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.status, 'completed');
    assert.match(body.stdout, /audit-still-runs/);
    const health = audit.getHealth();
    assert.ok(health.failures >= 1, 'the swallowed audit failure must be counted');
    assert.ok(health.lastError, 'the last error is retained');
    assert.ok(lines.length >= 1 && /audit log write failed/.test(lines[0]), 'the first failure is logged');

    const statusResponse = await fetch(`http://127.0.0.1:${addr.port}/api/status`, {
      headers: { Authorization: `Bearer ${pairing}` },
      signal: AbortSignal.timeout(5000),
    });
    const statusBody = await statusResponse.json();
    assert.equal(statusResponse.status, 200);
    assert.deepEqual(statusBody.audit, audit.getHealth(), 'status exposes current audit health');
  } finally {
    await daemon.close();
  }
});
