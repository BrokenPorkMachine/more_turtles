import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditLog } from '../src/audit.js';

function tempLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-audit-'));
  return path.join(dir, 'audit.jsonl');
}

test('audit log records executions with redacted-safe metadata', () => {
  const log = new AuditLog(tempLog());
  log.recordExecution({
    runId: 'run-1',
    sessionId: 'default',
    command: 'echo hi',
    cwd: '/tmp',
    status: 'completed',
    exitCode: 0,
    durationMs: 12,
    stdout: 'hello',
    stderr: '',
    redaction: { redacted: false, kinds: [] },
    checkpointId: 'cp-1',
  });
  const entries = log.read();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].runId, 'run-1');
  assert.equal(entries[0].outputHash.length, 64);
  assert.equal(entries[0].checkpointId, 'cp-1');
  assert.equal(entries[0].stdout, undefined);
});

test('audit log redacts secrets in command text', () => {
  const log = new AuditLog(tempLog());
  log.recordExecution({
    sessionId: 'default',
    command: 'export AWS_SECRET_ACCESS_KEY=supersecret123 && echo ok',
    status: 'completed',
    stdout: 'ok',
    stderr: '',
  });
  const [entry] = log.read();
  assert.ok(!entry.command.includes('supersecret123'));
  assert.match(entry.command, /AWS_SECRET_ACCESS_KEY=\[REDACTED\]/);
});

test('audit log filters by session and respects limit', () => {
  const log = new AuditLog(tempLog());
  for (let i = 0; i < 5; i += 1) {
    log.append({ type: 'exec', sessionId: i % 2 ? 'a' : 'b', command: `cmd-${i}` });
  }
  assert.equal(log.read({ sessionId: 'a' }).length, 2);
  assert.equal(log.read({ limit: 2 }).length, 2);
  assert.equal(log.read()[0].command, 'cmd-4');
});

test('audit reads remain correct across chunk boundaries and UTF-8 text', () => {
  const log = new AuditLog(tempLog());
  for (let index = 0; index < 40; index += 1) {
    log.append({ type: 'exec', sessionId: 'unicode', command: `${index}-${'龟🐢'.repeat(5000)}` });
  }
  const entries = log.read({ sessionId: 'unicode', limit: 40 });
  assert.equal(entries.length, 40);
  assert.equal(entries[0].command, `39-${'龟🐢'.repeat(5000)}`);
  assert.equal(entries.at(-1).command, `0-${'龟🐢'.repeat(5000)}`);
});

test('audit rotation is bounded and retains one previous segment', () => {
  const file = tempLog();
  const log = new AuditLog(file);
  log.maxBytes = 1024;
  for (let index = 0; index < 20; index += 1) {
    log.append({ type: 'exec', sessionId: 'rotation', command: `entry-${index}-${'x'.repeat(200)}` });
  }
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(fs.statSync(file).size < 2048);
  assert.ok(log.read({ sessionId: 'rotation' }).length >= 1);
});

test('audit log tolerates missing or corrupt lines', () => {
  const file = tempLog();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{"type":"exec","sessionId":"x"}\nnot json\n');
  const log = new AuditLog(file);
  assert.equal(log.read().length, 1);
});
