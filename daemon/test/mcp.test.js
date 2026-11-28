import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpHandler, buildMcpExecutor } from '../src/mcp.js';
import { loadOrCreateConfig } from '../src/config.js';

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
