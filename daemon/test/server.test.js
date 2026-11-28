import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemonServer } from '../src/server.js';
import { decodeFrames } from '../src/ws.js';
import { AuditLog } from '../src/audit.js';
import { CheckpointManager } from '../src/checkpoints.js';

const TEST_TOKEN = 'test-secret-token-00112233445566778899aabbccddeeff';

async function withServer(fn) {
  const config = {
    host: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    defaultTimeoutMs: 10_000,
    maxOutputBytes: 32_768,
  };
  const daemon = createDaemonServer(config);
  const addr = await daemon.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl, addr.port, daemon);
  } finally {
    await daemon.close();
  }
}

function req(method, url, body = null, token = TEST_TOKEN) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const opts = {
      method,
      host: parsed.hostname,
      port: parseInt(parsed.port),
      path: parsed.pathname + parsed.search,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    };
    const reqObj = http.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
      });
    });
    reqObj.on('error', reject);
    if (body !== null) {
      reqObj.write(JSON.stringify(body));
    }
    reqObj.end();
  });
}

test('GET /health returns 200 without auth', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('GET', `${baseUrl}/health`, null, '');
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
  });
});

test('GET /api/status returns 401 without token', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('GET', `${baseUrl}/api/status`, null, '');
    assert.equal(res.status, 401);
  });
});

test('GET /api/status returns 401 for wrong token', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('GET', `${baseUrl}/api/status`, null, 'wrong-token');
    assert.equal(res.status, 401);
  });
});

test('GET /api/status returns session info', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('GET', `${baseUrl}/api/status`);
    assert.equal(res.status, 200);
    assert.ok(typeof res.body.cwd === 'string');
    assert.equal(res.body.busy, false);
    assert.equal(res.body.audit, null, 'status works when no audit log is configured');
    assert.deepEqual(res.body.resultStore, {
      failures: 0, lastError: null, lastFailureAt: null,
    }, 'status includes in-memory result-store health');
  });
});

test('POST /api/exec runs a command', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('POST', `${baseUrl}/api/exec`, {
      command: 'echo server-integration-test',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'completed');
    assert.equal(res.body.exitCode, 0);
    assert.ok(res.body.stdout.includes('server-integration-test'));
  });
});

test('POST /api/exec blocks dangerous commands', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('POST', `${baseUrl}/api/exec`, { command: 'rm -rf /' });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'blocked');
    assert.equal(res.body.exitCode, 126);
  });
});

test('POST /api/exec requires confirmation for sudo without confirmed', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('POST', `${baseUrl}/api/exec`, { command: 'sudo whoami' });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'confirmation_required');
  });
});

test('POST /api/exec 400 for missing command field', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('POST', `${baseUrl}/api/exec`, { cmd: 'echo hi' });
    assert.equal(res.status, 400);
  });
});

test('POST /api/exec 400 for a non-object JSON body', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('POST', `${baseUrl}/api/exec`, 'null');
    assert.equal(res.status, 400);
    assert.match(res.body.error, /object/);
  });
});

test('oversized JSON bodies receive 413 without destroying the response socket', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('POST', `${baseUrl}/api/exec`, { command: 'x'.repeat(300 * 1024) });
    assert.equal(res.status, 413);
    assert.match(res.body.error, /too large/);
  });
});

test('POST /api/kill returns ok even when nothing running', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('POST', `${baseUrl}/api/kill`, {});
    assert.equal(res.status, 200);
    assert.equal(res.body.killed, false);
  });
});

test('POST /api/session/reset resets the session', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('POST', `${baseUrl}/api/session/reset`, { cwd: '/tmp' });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.ok(res.body.cwd.startsWith('/tmp') || res.body.cwd.startsWith('/private/tmp'));
  });
});

test('GET /api/history returns history array', async () => {
  await withServer(async (baseUrl) => {
    await req('POST', `${baseUrl}/api/exec`, { command: 'echo hist1' });
    const res = await req('GET', `${baseUrl}/api/history`);
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.history));
    assert.ok(res.body.history.length >= 1);
  });
});

test('GET /unknown returns 404', async () => {
  await withServer(async (baseUrl) => {
    const res = await req('GET', `${baseUrl}/api/does-not-exist`);
    assert.equal(res.status, 404);
  });
});

// WebSocket handshake test
test('WebSocket /ws rejects without token', async () => {
  await withServer(async (_baseUrl, port) => {
    const net = await import('node:net');
    const socket = await new Promise((resolve, reject) => {
      const s = net.default.createConnection({ host: '127.0.0.1', port }, () => resolve(s));
      s.on('error', reject);
    });

    const key = Buffer.from('turtles-test-ws-key-1234').toString('base64');
    socket.write([
      'GET /ws HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n'));

    await new Promise((resolve, reject) => {
      let responseData = '';
      socket.on('data', (chunk) => {
        responseData += chunk.toString();
        if (responseData.includes('\r\n\r\n') || responseData.includes('HTTP/')) {
          const statusLine = responseData.split('\r\n')[0];
          socket.destroy();
          if (!statusLine.includes('401')) {
            reject(new Error(`Expected 401, got: ${statusLine}`));
          } else {
            resolve();
          }
        }
      });
      socket.on('error', reject);
      socket.on('close', () => resolve());
    });
  });
});

test('WebSocket /ws accepts with valid token and broadcasts exec events', async () => {
  await withServer(async (_baseUrl, port, daemon) => {
    const net = await import('node:net');
    const socket = await new Promise((resolve, reject) => {
      const s = net.default.createConnection({ host: '127.0.0.1', port }, () => resolve(s));
      s.on('error', reject);
    });

    const rawKey = 'dGhlIHNhbXBsZSBub25jZQ==';
    socket.write([
      `GET /ws?token=${encodeURIComponent(TEST_TOKEN)} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${rawKey}`,
      'Sec-WebSocket-Version: 13',
      '',
      '',
    ].join('\r\n'));

    await new Promise((resolve, reject) => {
      let handshakeDone = false;
      let rxBuffer = Buffer.alloc(0);
      let gotExecStart = false;
      let finished = false;

      const finish = (err) => {
        if (finished) return;
        finished = true;
        socket.destroy();
        err ? reject(err) : resolve();
      };

      socket.on('data', (chunk) => {
        if (!handshakeDone) {
          const str = chunk.toString('utf8');
          if (str.includes('101 Switching Protocols')) {
            handshakeDone = true;
            // Find where WS body starts after headers
            const delimBuf = Buffer.from('\r\n\r\n');
            const idx = chunk.indexOf(delimBuf);
            if (idx >= 0 && idx + 4 < chunk.length) {
              rxBuffer = Buffer.concat([rxBuffer, chunk.subarray(idx + 4)]);
            }
            // Trigger a command
            setTimeout(() => {
              daemon.executor
                .execute({ command: 'echo ws-event-test', sessionId: 'ws-test' })
                .catch(finish);
            }, 50);
          }
          return;
        }
        rxBuffer = Buffer.concat([rxBuffer, chunk]);
        const { frames, remaining } = decodeFrames(rxBuffer);
        rxBuffer = remaining;
        for (const frame of frames) {
          if (frame.opcode === 0x1) {
            try {
              const msg = JSON.parse(frame.payload.toString('utf8'));
              if (msg.type === 'exec:start' || msg.type === 'exec:output') {
                gotExecStart = true;
              }
              if (msg.type === 'exec:end' && gotExecStart) {
                finish(null);
              }
            } catch {
              // Ignore non-text or malformed WebSocket frames.
            }
          }
        }
      });
      socket.on('error', finish);

      // Timeout guard
      setTimeout(() => finish(new Error('WS test timed out after 5s')), 5000);
    });
  });
});

async function withTrustedServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-server-trust-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    workspaceRoot: dir,
    defaultTimeoutMs: 10_000,
    maxOutputBytes: 32_768,
    checkpointsEnabled: true,
    auditLogPath: path.join(dir, 'audit.jsonl'),
    maxCheckpointBytes: 1024 * 1024,
    maxCheckpoints: 5,
  };
  config.audit = new AuditLog(config.auditLogPath);
  config.checkpoints = new CheckpointManager({
    rootDir: path.join(dir, 'checkpoints'),
    maxBytes: config.maxCheckpointBytes,
    maxCheckpoints: config.maxCheckpoints,
  });
  const daemon = createDaemonServer(config);
  const addr = await daemon.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl, daemon, dir);
  } finally {
    await daemon.close();
  }
}

test('confirmation_required is not replayed so Approve & Run can execute', async () => {
  await withServer(async (baseUrl) => {
    const body = { command: 'sudo whoami', idempotencyKey: 'approval-flow-key' };
    const first = await req('POST', `${baseUrl}/api/exec`, body);
    assert.equal(first.body.status, 'confirmation_required');

    // Same key, confirmed: true — must re-evaluate, not replay the prompt.
    const second = await req('POST', `${baseUrl}/api/exec`, { ...body, confirmed: true });
    assert.notEqual(second.body.status, 'confirmation_required');
    assert.notEqual(second.body.idempotencyReplay, true);
  });
});

test('POST /api/exec replays requests with the same idempotency key', async () => {
  await withTrustedServer(async (baseUrl) => {
    const body = { command: 'echo replay-test', idempotencyKey: 'server-replay-key' };
    const first = await req('POST', `${baseUrl}/api/exec`, body);
    const second = await req('POST', `${baseUrl}/api/exec`, body);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.runId, second.body.runId);
    assert.equal(second.body.idempotencyReplay, true);
  });
});

test('POST /api/exec scopes idempotency keys to their session', async () => {
  await withTrustedServer(async (baseUrl) => {
    const first = await req('POST', `${baseUrl}/api/exec`, {
      command: 'echo session-one',
      sessionId: 'idem-one',
      idempotencyKey: 'shared-key',
    });
    const second = await req('POST', `${baseUrl}/api/exec`, {
      command: 'echo session-two',
      sessionId: 'idem-two',
      idempotencyKey: 'shared-key',
    });

    assert.equal(first.body.status, 'completed');
    assert.equal(second.body.status, 'completed');
    assert.notEqual(first.body.runId, second.body.runId);
    assert.notEqual(second.body.idempotencyReplay, true);
    assert.match(first.body.stdout, /session-one/);
    assert.match(second.body.stdout, /session-two/);
  });
});

test('idempotency state is isolated between daemon instances', async () => {
  const make = (token) => createDaemonServer({
    host: '127.0.0.1', port: 0, token, defaultTimeoutMs: 10_000,
  });
  const first = make('daemon-one-token');
  const second = make('daemon-two-token');
  const firstAddr = await first.listen();
  const secondAddr = await second.listen();
  try {
    const body = {
      command: 'echo isolated', sessionId: 'same-session',
      turnId: 'same-turn', seq: 1, idempotencyKey: 'same-key',
    };
    const a = await req('POST', `http://127.0.0.1:${firstAddr.port}/api/exec`, body, 'daemon-one-token');
    const b = await req('POST', `http://127.0.0.1:${secondAddr.port}/api/exec`, body, 'daemon-two-token');
    assert.equal(a.body.status, 'completed');
    assert.equal(b.body.status, 'completed');
    assert.notEqual(a.body.runId, b.body.runId);
    assert.notEqual(b.body.idempotencyReplay, true);
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test('non-executed results still echo exact request correlation', async () => {
  await withServer(async (baseUrl) => {
    const correlation = {
      sessionId: 'correlation-blocked',
      turnId: 'turn-blocked',
      seq: 4,
      idempotencyKey: 'blocked-step-4',
    };
    const blocked = await req('POST', `${baseUrl}/api/exec`, {
      ...correlation,
      command: 'rm -rf /',
    });
    assert.equal(blocked.body.status, 'blocked');
    assert.equal(blocked.body.sessionId, correlation.sessionId);
    assert.equal(blocked.body.turnId, correlation.turnId);
    assert.equal(blocked.body.seq, correlation.seq);
    assert.equal(blocked.body.idempotencyKey, correlation.idempotencyKey);

    const recoveredBlocked = await req('GET',
      `${baseUrl}/api/exec/result?sessionId=correlation-blocked&idempotencyKey=blocked-step-4`);
    assert.equal(recoveredBlocked.status, 200);
    assert.equal(recoveredBlocked.body.sessionId, correlation.sessionId);
    assert.equal(recoveredBlocked.body.turnId, correlation.turnId);
    assert.equal(recoveredBlocked.body.seq, correlation.seq);
    assert.equal(recoveredBlocked.body.idempotencyKey, correlation.idempotencyKey);

    const approval = await req('POST', `${baseUrl}/api/exec`, {
      sessionId: 'correlation-approval',
      turnId: 'turn-approval',
      seq: 5,
      idempotencyKey: 'approval-step-5',
      command: 'sudo whoami',
    });
    assert.equal(approval.body.status, 'confirmation_required');
    assert.equal(approval.body.sessionId, 'correlation-approval');
    assert.equal(approval.body.turnId, 'turn-approval');
    assert.equal(approval.body.seq, 5);
    assert.equal(approval.body.idempotencyKey, 'approval-step-5');
  });
});

test('idempotency key reuse for different work returns conflict, never a stale result', async () => {
  await withServer(async (baseUrl, _port, daemon) => {
    const body = {
      sessionId: 'idem-conflict',
      turnId: 'turn-1',
      seq: 1,
      idempotencyKey: 'conflict-key',
      command: 'echo original-result',
    };
    const first = await req('POST', `${baseUrl}/api/exec`, body);
    assert.equal(first.body.status, 'completed');

    const conflict = await req('POST', `${baseUrl}/api/exec`, {
      ...body,
      command: 'echo different-command',
      seq: 2,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.status, 'idempotency_conflict');
    assert.equal(conflict.body.seq, 2);
    assert.equal(conflict.body.stdout, undefined);
    assert.equal(daemon.executor.getHistory(body.sessionId).length, 1);
  });
});

test('concurrent requests with the same idempotency key share one execution', async () => {
  await withServer(async (baseUrl, _port, daemon) => {
    const body = {
      sessionId: 'idem-inflight',
      turnId: 'turn-inflight',
      seq: 1,
      idempotencyKey: 'inflight-key',
      command: 'sleep 0.2 && echo once',
    };
    const [first, second] = await Promise.all([
      req('POST', `${baseUrl}/api/exec`, body),
      req('POST', `${baseUrl}/api/exec`, body),
    ]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(first.body.runId, second.body.runId);
    assert.equal(second.body.idempotencyReplay, true);
    assert.match(first.body.stdout, /once/);
    assert.equal(daemon.executor.getHistory(body.sessionId).length, 1);
  });
});

test('an in-flight idempotency key rejects a different command', async () => {
  await withServer(async (baseUrl, _port, daemon) => {
    const body = {
      sessionId: 'idem-inflight-conflict',
      turnId: 'turn-inflight',
      seq: 1,
      idempotencyKey: 'inflight-conflict-key',
      command: 'sleep 0.3 && echo original',
    };
    const running = req('POST', `${baseUrl}/api/exec`, body);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const conflict = await req('POST', `${baseUrl}/api/exec`, {
      ...body,
      command: 'echo replacement',
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.status, 'idempotency_conflict');
    const first = await running;
    assert.equal(first.body.status, 'completed');
    assert.equal(daemon.executor.getHistory(body.sessionId).length, 1);
  });
});

test('terminal results can be recovered by session and idempotency key', async () => {
  await withServer(async (baseUrl) => {
    const body = {
      command: 'echo recoverable', sessionId: 'recoverable', turnId: 'recover-turn',
      seq: 2, idempotencyKey: 'recover-key',
    };
    const executed = await req('POST', `${baseUrl}/api/exec`, body);
    const recovered = await req('GET',
      `${baseUrl}/api/exec/result?sessionId=recoverable&idempotencyKey=recover-key`);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.runId, executed.body.runId);
    assert.equal(recovered.body.turnId, 'recover-turn');
    assert.equal(recovered.body.seq, 2);
    assert.match(recovered.body.stdout, /recoverable/);
  });
});

test('completed idempotent results survive a session reset and daemon restart without re-executing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-result-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = {
    host: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    workspaceRoot: dir,
    defaultTimeoutMs: 10_000,
    maxOutputBytes: 32_768,
    checkpointsEnabled: false,
    resultStorePath: path.join(dir, 'results.json'),
  };
  const body = {
    command: 'echo persisted >> result-runs.txt',
    sessionId: 'restart-recovery',
    turnId: 'restart-turn',
    seq: 1,
    idempotencyKey: 'restart-key',
  };

  let daemon = createDaemonServer(config);
  let addr = await daemon.listen();
  let executed;
  try {
    const reset = await req('POST', `http://127.0.0.1:${addr.port}/api/session/reset`, {
      sessionId: body.sessionId, cwd: dir,
    });
    assert.equal(reset.status, 200);
    executed = await req('POST', `http://127.0.0.1:${addr.port}/api/exec`, body);
    assert.equal(executed.body.status, 'completed');
    assert.equal(executed.body.exitCode, 0);
  } finally {
    await daemon.close();
  }

  daemon = createDaemonServer(config);
  addr = await daemon.listen();
  try {
    const recovered = await req('GET',
      `http://127.0.0.1:${addr.port}/api/exec/result?sessionId=restart-recovery&idempotencyKey=restart-key`);
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.runId, executed.body.runId);

    const replayed = await req('POST', `http://127.0.0.1:${addr.port}/api/exec`, body);
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.idempotencyReplay, true);
    assert.equal(replayed.body.runId, executed.body.runId);
    assert.equal(fs.readFileSync(path.join(dir, 'result-runs.txt'), 'utf8').trim(), 'persisted');
  } finally {
    await daemon.close();
  }
});

test('result-store failures stay fail-open and retain in-memory replay', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-result-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'a file where the result-store directory should be');
  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    workspaceRoot: dir,
    defaultTimeoutMs: 10_000,
    checkpointsEnabled: false,
    resultStorePath: path.join(blocker, 'results.json'),
  });
  if (typeof daemon.idempotency.logger === 'function') daemon.idempotency.logger = () => {};
  const addr = await daemon.listen();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    const body = {
      command: 'echo result-store-survives', sessionId: 'result-store-failure',
      idempotencyKey: 'failure-key',
    };
    const executed = await req('POST', `${baseUrl}/api/exec`, body);
    assert.equal(executed.status, 200);
    assert.equal(executed.body.status, 'completed');
    assert.match(executed.body.stdout, /result-store-survives/);

    const replayed = await req('POST', `${baseUrl}/api/exec`, body);
    assert.equal(replayed.body.idempotencyReplay, true);
    assert.equal(replayed.body.runId, executed.body.runId);
    assert.equal(daemon.executor.getHistory(body.sessionId).length, 1);

    const status = await req('GET', `${baseUrl}/api/status`);
    assert.ok(status.body.resultStore.failures >= 1);
    assert.ok(status.body.resultStore.lastError);
  } finally {
    await daemon.close();
  }
});

test('idempotency fingerprints canonical cwd across session cwd changes', async () => {
  await withServer(async (baseUrl) => {
    const body = {
      command: 'pwd', sessionId: 'cwd-fingerprint', turnId: 'cwd-turn',
      seq: 1, idempotencyKey: 'cwd-key', cwd: '.',
    };
    const first = await req('POST', `${baseUrl}/api/exec`, body);
    const equivalent = await req('POST', `${baseUrl}/api/exec`, { ...body, cwd: null });
    assert.equal(equivalent.body.idempotencyReplay, true);
    assert.equal(equivalent.body.runId, first.body.runId);

    const subdir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-cwd-epoch-'));
    try {
      await req('POST', `${baseUrl}/api/exec`, {
        command: `cd "${subdir}"`, sessionId: body.sessionId,
      });
      const changed = await req('POST', `${baseUrl}/api/exec`, body);
      assert.equal(changed.status, 409);
      assert.equal(changed.body.status, 'idempotency_conflict');
    } finally {
      fs.rmSync(subdir, { recursive: true, force: true });
    }
  });
});

test('status reads do not create sessions and idle sessions can be deleted', async () => {
  await withServer(async (baseUrl, _port, daemon) => {
    await req('GET', `${baseUrl}/api/status?sessionId=read-only`);
    assert.equal(daemon.executor.sessions.size, 0);
    await req('POST', `${baseUrl}/api/exec`, { command: 'pwd', sessionId: 'delete-me' });
    const removed = await req('DELETE', `${baseUrl}/api/session?sessionId=delete-me`);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.ok, true);
    assert.deepEqual(await req('GET', `${baseUrl}/api/history?sessionId=delete-me`), {
      status: 200, body: { history: [] },
    });
  });
});

test('GET /api/audit and /api/checkpoints expose trust data', async () => {
  await withTrustedServer(async (baseUrl, _daemon, dir) => {
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'before');
    const exec = await req('POST', `${baseUrl}/api/exec`, {
      command: 'echo audit-test',
      idempotencyKey: 'server-audit-key',
    });
    assert.equal(exec.body.status, 'completed');
    assert.ok(exec.body.checkpointId);

    const audit = await req('GET', `${baseUrl}/api/audit`);
    assert.equal(audit.status, 200);
    assert.equal(audit.body.entries.length, 1);
    assert.equal(audit.body.entries[0].command, 'echo audit-test');
    assert.equal(audit.body.entries[0].outputHash.length, 64);

    const checkpoints = await req('GET', `${baseUrl}/api/checkpoints`);
    assert.equal(checkpoints.status, 200);
    assert.ok(checkpoints.body.checkpoints.length >= 1);
  });
});

test('POST /api/rollback requires confirmation', async () => {
  await withTrustedServer(async (baseUrl, _daemon, dir) => {
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'before');
    await req('POST', `${baseUrl}/api/exec`, { command: 'echo tracked', idempotencyKey: 'server-rollback-key' });
    const list = await req('GET', `${baseUrl}/api/checkpoints`);
    const id = list.body.checkpoints[0].id;

    const denied = await req('POST', `${baseUrl}/api/rollback`, { checkpointId: id });
    assert.equal(denied.status, 400);
    assert.equal(denied.body.ok, false);

    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'after');
    const restored = await req('POST', `${baseUrl}/api/rollback`, { checkpointId: id, confirmed: true });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.ok, true);
    assert.equal(fs.readFileSync(path.join(dir, 'tracked.txt'), 'utf8'), 'before');
  });
});

test('POST /api/rollback rejects a caller-supplied base outside the checkpoint', async () => {
  await withTrustedServer(async (baseUrl, _daemon, dir) => {
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'before');
    await req('POST', `${baseUrl}/api/exec`, {
      command: 'echo tracked',
      idempotencyKey: 'server-rollback-base-key',
    });
    const list = await req('GET', `${baseUrl}/api/checkpoints`);
    const id = list.body.checkpoints[0].id;

    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-rollback-other-'));
    try {
      fs.writeFileSync(path.join(other, 'tracked.txt'), 'untouched');
      const denied = await req('POST', `${baseUrl}/api/rollback`, {
        checkpointId: id,
        confirmed: true,
        cwd: other,
      });
      assert.equal(denied.status, 400);
      assert.equal(denied.body.ok, false);
      assert.match(denied.body.error, /checkpoint base/);
      assert.equal(fs.readFileSync(path.join(other, 'tracked.txt'), 'utf8'), 'untouched');
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

test('rollback is refused while the owning session is busy', async () => {
  await withTrustedServer(async (baseUrl, daemon, dir) => {
    fs.writeFileSync(path.join(dir, 'busy.txt'), 'before');
    await req('POST', `${baseUrl}/api/exec`, {
      command: 'echo snapshot', sessionId: 'busy-rollback', idempotencyKey: 'busy-rollback-key',
    });
    const list = await req('GET', `${baseUrl}/api/checkpoints?sessionId=busy-rollback`);
    const running = daemon.executor.execute({ command: 'sleep 2', sessionId: 'busy-rollback' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const denied = await req('POST', `${baseUrl}/api/rollback`, {
      checkpointId: list.body.checkpoints[0].id, confirmed: true, sessionId: 'busy-rollback',
    });
    assert.equal(denied.body.ok, false);
    assert.match(denied.body.error, /while a command is running/);
    daemon.executor.killSession('busy-rollback');
    await running;
  });
});

test('kill and rollback audit entries use the request session id', async () => {
  await withTrustedServer(async (baseUrl, daemon, dir) => {
    fs.writeFileSync(path.join(dir, 'tracked.txt'), 'before');
    const sessionId = 'trust-session';
    await req('POST', `${baseUrl}/api/exec`, {
      command: 'echo tracked',
      sessionId,
      idempotencyKey: 'server-trust-session-key',
    });
    const list = await req('GET', `${baseUrl}/api/checkpoints?sessionId=${sessionId}`);
    const id = list.body.checkpoints[0].id;

    await req('POST', `${baseUrl}/api/rollback`, {
      checkpointId: id,
      confirmed: true,
      sessionId,
    });

    const running = daemon.executor.execute({ command: 'sleep 2', sessionId, cwd: dir });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await req('POST', `${baseUrl}/api/kill`, { sessionId });
    await running;

    const audit = await req('GET', `${baseUrl}/api/audit?sessionId=${sessionId}`);
    assert.equal(audit.status, 200);
    assert.ok(audit.body.entries.some((entry) => entry.type === 'rollback'));
    assert.ok(audit.body.entries.some((entry) => entry.type === 'kill'));
  });
});
