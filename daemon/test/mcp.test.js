import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createMcpHandler, buildMcpExecutor } from '../src/mcp.js';
import { loadOrCreateConfig } from '../src/config.js';

const MCP_PATH = fileURLToPath(new URL('../src/mcp.js', import.meta.url));

async function runMcpStdio(chunks, expectedResponses) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-mcp-stdio-'));
  const child = spawn(process.execPath, [MCP_PATH], {
    env: { ...process.env, TURTLES_CONFIG_PATH: path.join(dir, 'config.json') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let stdout = '';
  let stderr = '';
  let timer;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
    if (stdout.split('\n').length - 1 >= expectedResponses) child.kill('SIGTERM');
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.on('error', () => {});

  try {
    for (let i = 0; i < chunks.length; i += 1) {
      child.stdin.write(chunks[i]);
      if (i + 1 < chunks.length) await new Promise((resolve) => setImmediate(resolve));
    }
    child.stdin.end();

    const result = await new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`MCP stdio timed out waiting for ${expectedResponses} responses: ${stderr}`));
      }, 5_000);
      closed.then(([code, signal]) => {
        const responses = stdout.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
        if (responses.length >= expectedResponses) {
          resolve({ responses, code, signal, stderr });
        } else {
          reject(new Error(`MCP exited with ${code}/${signal} after ${responses.length} responses: ${stderr}`));
        }
      }, reject);
    });
    return result;
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await closed;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function fakeHandler() {
  const calls = [];
  const executor = {
    execute: async (args) => {
      calls.push(args);
      return {
        status: 'completed',
        command: args.command,
        stdout: 'ok',
        sessionId: args.sessionId,
        turnId: args.turnId,
        seq: args.seq,
        idempotencyKey: args.idempotencyKey,
      };
    },
    getStatus: () => ({ cwd: '/tmp', busy: false }),
    killSession: () => ({ killed: false }),
    resetSession: () => ({ ok: true }),
    getHistory: () => [{ cmd: 'echo hi' }],
    audit: { read: () => [{ type: 'exec' }] },
    listCheckpoints: () => [{ id: 'cp-1' }],
    rollbackCheckpoint: (id, opts) => ({ ok: Boolean(opts.confirmed), id }),
  };
  const handler = createMcpHandler({ executor });
  handler.calls = calls;
  return handler;
}

test('MCP initialize and tools/list expose the guarded executor', async () => {
  const handler = fakeHandler();
  const init = await handler({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.serverInfo.name, 'turtles-terminal');
  assert.equal(init.result.serverInfo.version, '0.3.1');
  assert.equal(init.result.capabilities.tools !== undefined, true);

  const listed = await handler({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = listed.result.tools.map((t) => t.name);
  for (const expected of ['exec', 'status', 'kill', 'reset', 'history', 'audit', 'checkpoints', 'rollback']) {
    assert.ok(names.includes(expected), `Missing tool: ${expected}`);
  }
});

test('MCP tools/call executes, deduplicates and rejects invalid calls', async () => {
  const handler = fakeHandler();
  const request = {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'pwd', idempotencyKey: 'mcp-key-1' } },
  };
  const first = await handler(request);
  assert.equal(first.result.isError, false);
  assert.equal(JSON.parse(first.result.content[0].text).stdout, 'ok');

  const replay = await handler(request);
  const replayed = JSON.parse(replay.result.content[0].text);
  assert.equal(replayed.idempotencyReplay, true);

  const bad = await handler({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'exec', arguments: { command: '' } },
  });
  assert.equal(bad.result.isError, true);

  const missing = await handler({ jsonrpc: '2.0', id: 5, method: 'no/such/method' });
  assert.equal(missing.error.code, -32601);

  const notification = await handler({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notification, null);
});

test('MCP scopes idempotency by session and rejects changed command correlation', async () => {
  const handler = fakeHandler();
  const call = (id, args) => handler({
    jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'exec', arguments: args },
  });
  const first = await call(20, {
    command: 'echo first', sessionId: 'mcp-a', turnId: 'turn-a', seq: 1, idempotencyKey: 'shared',
  });
  assert.equal(JSON.parse(first.result.content[0].text).sessionId, 'mcp-a');

  const otherSession = await call(21, {
    command: 'echo other', sessionId: 'mcp-b', turnId: 'turn-b', seq: 1, idempotencyKey: 'shared',
  });
  assert.equal(otherSession.result.isError, false);
  assert.equal(JSON.parse(otherSession.result.content[0].text).sessionId, 'mcp-b');

  const conflict = await call(22, {
    command: 'echo changed', sessionId: 'mcp-a', turnId: 'turn-a', seq: 2, idempotencyKey: 'shared',
  });
  assert.equal(conflict.result.isError, true);
  assert.match(conflict.result.content[0].text, /different command/);
  assert.equal(handler.calls.length, 2);
});

test('MCP never accepts model-controlled confirmation or caches approval prompts', async () => {
  const calls = [];
  const executor = {
    execute: async (args) => {
      calls.push(args);
      return {
        status: args.confirmed ? 'completed' : 'confirmation_required',
        sessionId: args.sessionId,
        turnId: args.turnId,
        seq: args.seq,
        idempotencyKey: args.idempotencyKey,
      };
    },
  };
  const handler = createMcpHandler({ executor });
  const request = {
    jsonrpc: '2.0', id: 30, method: 'tools/call',
    params: {
      name: 'exec',
      arguments: {
        command: 'sudo whoami', confirmed: true, sessionId: 'mcp-approval',
        turnId: 'turn-approval', seq: 1, idempotencyKey: 'approval-key',
      },
    },
  };
  const first = await handler(request);
  const second = await handler(request);
  assert.equal(JSON.parse(first.result.content[0].text).status, 'confirmation_required');
  assert.equal(JSON.parse(second.result.content[0].text).status, 'confirmation_required');
  assert.equal(calls.length, 2);
  assert.ok(calls.every((call) => call.confirmed === false));
});

test('MCP idempotency stores are isolated per handler', async () => {
  const first = fakeHandler();
  const second = fakeHandler();
  const request = {
    jsonrpc: '2.0', id: 40, method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'pwd', idempotencyKey: 'isolated-key' } },
  };
  await first(request);
  await second(request);
  assert.equal(first.calls.length, 1);
  assert.equal(second.calls.length, 1);
});

test('MCP cancellation notification kills the active tool session', async () => {
  let finish;
  const killed = [];
  const handler = createMcpHandler({
    executor: {
      execute: () => new Promise((resolve) => { finish = resolve; }),
      killSession: (sessionId) => { killed.push(sessionId); return { killed: true }; },
    },
  });
  const pending = handler({
    jsonrpc: '2.0', id: 'cancel-me', method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'sleep 60', sessionId: 'cancel-session' } },
  });
  await new Promise((resolve) => setImmediate(resolve));
  await handler({
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'cancel-me' },
  });
  assert.deepEqual(killed, ['cancel-session']);
  finish({ status: 'killed', sessionId: 'cancel-session' });
  const response = await pending;
  assert.equal(response.result.isError, true);
});

test('MCP executor integrates real redaction, audit and checkpoints', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-mcp-'));
  const config = loadOrCreateConfig({
    configPath: path.join(dir, 'config.json'),
    workspaceRoot: dir,
    maxCheckpointBytes: 1024,
  });
  const executor = buildMcpExecutor(config);
  const handler = createMcpHandler({ executor });

  const exec = await handler({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'echo AWS_KEY=AKIAIOSFODNN7EXAMPLE' } },
  });
  const value = JSON.parse(exec.result.content[0].text);
  assert.equal(value.status, 'completed');
  assert.ok(!value.stdout.includes('AKIAIOSFODNN7EXAMPLE'));
  assert.equal(value.redaction.redacted, true);
  assert.ok(value.checkpointId);

  const audit = await handler({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'audit', arguments: {} },
  });
  assert.equal(JSON.parse(audit.result.content[0].text).entries.length, 1);
});

test('MCP validates request envelopes, IDs, params and rejects batch arrays', async () => {
  const handler = fakeHandler();
  const invalidRequests = [
    [null, -32600, null],
    [{}, -32600, null],
    [{ jsonrpc: '1.0', id: 1, method: 'ping' }, -32600, null],
    [{ jsonrpc: '2.0', id: 1, method: 42 }, -32600, null],
    [{ jsonrpc: '2.0', id: null, method: 'ping' }, -32600, null],
    [{ jsonrpc: '2.0', id: true, method: 'ping' }, -32600, null],
    [{ jsonrpc: '2.0', id: {}, method: 'ping' }, -32600, null],
    [{ jsonrpc: '2.0', id: 1, method: 'ping', params: null }, -32602, 1],
    [{ jsonrpc: '2.0', id: 1, method: 'ping', params: [] }, -32602, 1],
    [{ jsonrpc: '2.0', id: 1, method: 'ping', params: 'bad' }, -32602, 1],
    [[{ jsonrpc: '2.0', id: 2, method: 'ping' }], -32600, null],
  ];

  for (const [request, code, id] of invalidRequests) {
    const response = await handler(request);
    assert.deepEqual(response, {
      jsonrpc: '2.0', id, error: { code, message: response.error.message },
    });
  }

  const invalidToolCalls = [
    {},
    { name: '' },
    { name: 1 },
    { name: 'status', arguments: null },
    { name: 'status', arguments: [] },
    { name: 'status', arguments: 'bad' },
  ];
  for (const params of invalidToolCalls) {
    const response = await handler({ jsonrpc: '2.0', id: 50, method: 'tools/call', params });
    assert.equal(response.id, 50);
    assert.equal(response.error.code, -32602);
  }
});

test('MCP initialize negotiates supported protocol versions and falls back safely', async () => {
  const handler = fakeHandler();
  for (const protocolVersion of ['2024-11-05', '2025-03-26', '2025-06-18']) {
    const response = await handler({
      jsonrpc: '2.0', id: protocolVersion, method: 'initialize', params: { protocolVersion },
    });
    assert.equal(response.result.protocolVersion, protocolVersion);
  }

  for (const protocolVersion of [undefined, '1999-01-01', 42]) {
    const response = await handler({
      jsonrpc: '2.0', id: 'fallback', method: 'initialize', params: { protocolVersion },
    });
    assert.equal(response.result.protocolVersion, '2024-11-05');
  }
});

test('MCP request notifications execute without producing responses', async () => {
  let statusCalls = 0;
  const handler = createMcpHandler({
    executor: { getStatus: () => { statusCalls += 1; return { busy: false }; } },
  });
  const notifications = [
    { jsonrpc: '2.0', method: 'initialize', params: {} },
    { jsonrpc: '2.0', method: 'tools/list' },
    { jsonrpc: '2.0', method: 'ping' },
    { jsonrpc: '2.0', method: 'tools/call', params: { name: 'status' } },
    { jsonrpc: '2.0', method: 'unknown/method' },
  ];

  for (const notification of notifications) {
    assert.equal(await handler(notification), null, notification.method);
  }
  assert.equal(statusCalls, 1);
});

test('MCP invalid notification params and tool calls remain response-free', async () => {
  const handler = fakeHandler();
  const notifications = [
    { jsonrpc: '2.0', method: 'ping', params: [] },
    { jsonrpc: '2.0', method: 'tools/call', params: {} },
    { jsonrpc: '2.0', method: 'tools/call', params: { name: 'status', arguments: [] } },
  ];

  for (const notification of notifications) {
    assert.equal(await handler(notification), null);
  }
});

test('MCP cancellation distinguishes numeric and string request IDs', async () => {
  const finish = new Map();
  const killed = [];
  const handler = createMcpHandler({
    executor: {
      execute: ({ sessionId }) => new Promise((resolve) => finish.set(sessionId, resolve)),
      killSession: (sessionId) => { killed.push(sessionId); return { killed: true }; },
    },
  });
  const numeric = handler({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'sleep 60', sessionId: 'numeric' } },
  });
  const string = handler({
    jsonrpc: '2.0', id: '1', method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'sleep 60', sessionId: 'string' } },
  });
  await new Promise((resolve) => setImmediate(resolve));

  await handler({
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 },
  });
  assert.deepEqual(killed, ['numeric']);
  finish.get('numeric')({ status: 'killed', sessionId: 'numeric' });
  assert.equal((await numeric).id, 1);

  await handler({
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: '1' },
  });
  assert.deepEqual(killed, ['numeric', 'string']);
  finish.get('string')({ status: 'completed', sessionId: 'string' });
  assert.equal((await string).id, '1');
});

test('MCP cancellation ignores unknown IDs and cannot target notification executions', async () => {
  let finish;
  const killed = [];
  const handler = createMcpHandler({
    executor: {
      execute: () => new Promise((resolve) => { finish = resolve; }),
      killSession: (sessionId) => { killed.push(sessionId); return { killed: true }; },
    },
  });
  const pending = handler({
    jsonrpc: '2.0', method: 'tools/call',
    params: { name: 'exec', arguments: { command: 'sleep 60', sessionId: 'notification-session' } },
  });
  await new Promise((resolve) => setImmediate(resolve));

  await handler({ jsonrpc: '2.0', method: 'notifications/cancelled' });
  await handler({
    jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'missing' },
  });
  assert.deepEqual(killed, []);

  finish({ status: 'completed', sessionId: 'notification-session' });
  assert.equal(await pending, null);
});

test('MCP marks guarded and failed tool statuses as content errors', async () => {
  let value;
  const handler = createMcpHandler({ executor: { getStatus: () => value } });
  const statuses = ['completed', 'blocked', 'error', 'timeout', 'killed', 'busy', 'idempotency_conflict'];

  for (const [index, status] of statuses.entries()) {
    value = { status };
    const response = await handler({
      jsonrpc: '2.0', id: index, method: 'tools/call', params: { name: 'status' },
    });
    assert.equal(response.result.isError, status !== 'completed', status);
    assert.deepEqual(JSON.parse(response.result.content[0].text), { status });
  }

  value = { ok: false, reason: 'denied' };
  const response = await handler({
    jsonrpc: '2.0', id: 'ok-false', method: 'tools/call', params: { name: 'status' },
  });
  assert.equal(response.result.isError, true);
});

test('MCP converts non-Error executor rejections into tool content errors', async () => {
  for (const rejection of [undefined, null, 'executor failed', new Error('executor failed')]) {
    const handler = createMcpHandler({
      executor: { execute: () => Promise.reject(rejection) },
    });
    const response = await handler({
      jsonrpc: '2.0', id: 'rejection', method: 'tools/call',
      params: { name: 'exec', arguments: { command: 'pwd' } },
    });
    assert.equal(response.result.isError, true);
    assert.equal(response.result.content[0].type, 'text');
    assert.equal(response.result.content[0].text, rejection instanceof Error ? rejection.message : String(rejection));
  }
});

test('MCP converts unserializable tool results into content errors', async () => {
  const circular = {};
  circular.self = circular;
  const handler = createMcpHandler({ executor: { getStatus: () => circular } });

  const response = await handler({
    jsonrpc: '2.0', id: 60, method: 'tools/call', params: { name: 'status' },
  });
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /circular/i);
});

test('MCP reports unknown and self-confirmed rollback tools as content errors', async () => {
  const handler = fakeHandler();
  const calls = [
    ['missing/tool', {}, /Unknown tool/],
    ['rollback', { checkpointId: 'cp-1', confirmed: true }, /trusted operator request/],
  ];

  for (const [id, [name, args, message]] of calls.entries()) {
    const response = await handler({
      jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
    });
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, true);
    assert.match(response.result.content[0].text, message);
  }
});

test('MCP stdio handles partial input, CRLF, malformed JSON, batches and notifications', { timeout: 10_000 }, async () => {
  const initialize = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}';
  const { responses, stderr } = await runMcpStdio([
    '\n \r\nnot-json\r\n',
    initialize.slice(0, 20),
    `${initialize.slice(20)}\n`,
    '[{"jsonrpc":"2.0","id":2,"method":"ping"}]\n',
    '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    '{"jsonrpc":"2.0","id":3,"method":"ping"}\r\n',
  ], 4);

  assert.equal(stderr, '');
  assert.deepEqual(responses.map((response) => response.id), [null, 1, null, 3]);
  assert.equal(responses[0].error.code, -32700);
  assert.equal(responses[1].result.serverInfo.name, 'turtles-terminal');
  assert.equal(responses[2].error.code, -32600);
  assert.deepEqual(responses[3].result, {});
});

test('MCP stdio applies the line limit per message rather than per input chunk', { timeout: 10_000 }, async () => {
  const padding = 'x'.repeat(600_000);
  const line = (id) => `${JSON.stringify({
    jsonrpc: '2.0', id, method: 'initialize', params: { protocolVersion: '2025-06-18', padding },
  })}\n`;
  const { responses } = await runMcpStdio([`${line(4)}${line(5)}`], 2);

  assert.deepEqual(responses.map((response) => response.id), [4, 5]);
  assert.ok(responses.every((response) => response.result.protocolVersion === '2025-06-18'));
});

test('MCP stdio rejects one oversized line without dropping the next message', { timeout: 10_000 }, async () => {
  const oversized = `${JSON.stringify({
    jsonrpc: '2.0', id: 6, method: 'ping', params: { padding: 'x'.repeat(1024 * 1024) },
  })}\n`;
  const ping = '{"jsonrpc":"2.0","id":7,"method":"ping"}\n';
  const { responses } = await runMcpStdio([`${oversized}${ping}`], 2);

  assert.deepEqual(responses.map((response) => response.id), [null, 7]);
  assert.equal(responses[0].error.code, -32700);
  assert.match(responses[0].error.message, /too large/);
  assert.deepEqual(responses[1].result, {});
});

test('MCP stdio discards the remainder of an oversized line before resuming', { timeout: 10_000 }, async () => {
  const oversizedPrefix = ' '.repeat(1024 * 1024 + 1);
  const continuation = '{"jsonrpc":"2.0","id":8,"method":"ping"}\n';
  const next = '{"jsonrpc":"2.0","id":9,"method":"ping"}\n';
  const { responses } = await runMcpStdio([oversizedPrefix, `${continuation}${next}`], 2);

  assert.deepEqual(responses.map((response) => response.id), [null, 9]);
  assert.equal(responses[0].error.code, -32700);
  assert.match(responses[0].error.message, /too large/);
  assert.deepEqual(responses[1].result, {});
});
