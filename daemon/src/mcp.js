#!/usr/bin/env node
// Minimal MCP stdio server exposing the guarded Turtles executor as tools.
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout.

import { pathToFileURL } from 'node:url';
import { TerminalExecutor } from './executor.js';
import { loadOrCreateConfig, DEFAULT_IDEMPOTENCY_TTL_MS } from './config.js';
import {
  IdempotencyStore,
  correlateExecutionResult,
  normalizeExecutionRequest,
} from './idempotency.js';
import { AuditLog } from './audit.js';
import { CheckpointManager } from './checkpoints.js';

const SERVER_INFO = { name: 'turtles-terminal', version: '0.3.1' };
const PROTOCOL_VERSION = '2024-11-05';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);

const TOOLS = [
  {
    name: 'exec',
    description: 'Run a shell command with Turtles safety guardrails, redaction and checkpoints.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        sessionId: { type: 'string' },
        cwd: { type: 'string' },
        timeoutMs: { type: 'number' },
        turnId: { type: 'string' },
        seq: { type: 'number' },
        idempotencyKey: { type: 'string' },
      },
      required: ['command'],
    },
  },
  {
    name: 'status',
    description: 'Get session status, cwd and busy flag.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } },
  },
  {
    name: 'kill',
    description: 'Kill the running command in a session.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } },
  },
  {
    name: 'reset',
    description: 'Reset a session cwd and history.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, cwd: { type: 'string' } } },
  },
  {
    name: 'history',
    description: 'List recent commands for a session.',
    inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } } },
  },
  {
    name: 'audit',
    description: 'Read the local audit log.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, limit: { type: 'number' } },
    },
  },
  {
    name: 'checkpoints',
    description: 'List available rollback checkpoints.',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string' }, limit: { type: 'number' } },
    },
  },
  {
    name: 'rollback',
    description: 'Rollback requires a trusted operator request; MCP cannot self-confirm destructive restoration.',
    inputSchema: {
      type: 'object',
      properties: {
        checkpointId: { type: 'string' },
        cwd: { type: 'string' },
      },
      required: ['checkpointId'],
    },
  },
];

function okResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function errorResult(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolPayload(value) {
  const isError = value?.ok === false
    || ['blocked', 'error', 'timeout', 'killed', 'busy', 'idempotency_conflict'].includes(value?.status);
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }], isError };
}

export function createMcpHandler({ executor }) {
  const idempotency = new IdempotencyStore({
    ttlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
    resolveRequest: (request) => executor.prepareExecutionRequest?.(request) || request,
  });
  const activeCalls = new Map();

  const callTool = async (name, args = {}) => {
    switch (name) {
      case 'exec': {
        if (typeof args.command !== 'string' || !args.command.trim()) {
          throw new Error('command must be a non-empty string');
        }
        const request = normalizeExecutionRequest({
          ...args,
          // A model-controlled boolean is not human authorization. Confirmation
          // tier commands must be approved through the trusted extension UI.
          confirmed: false,
        });
        const { result } = await idempotency.run(request, async () => (
          correlateExecutionResult(await executor.execute(request), request)
        ));
        return result;
      }
      case 'status':
        return executor.getStatus(args.sessionId || 'default');
      case 'kill':
        return executor.killSession(args.sessionId || 'default');
      case 'reset':
        return executor.resetSession(args.sessionId || 'default', args.cwd || null);
      case 'history':
        return { history: executor.getHistory(args.sessionId || 'default') };
      case 'audit':
        return {
          entries: executor.audit
            ? executor.audit.read({
              sessionId: args.sessionId || null,
              limit: Math.max(1, Math.min(1000, Number(args.limit) || 200)),
            })
            : [],
        };
      case 'checkpoints':
        return { checkpoints: executor.listCheckpoints({ sessionId: args.sessionId || 'default' }) };
      case 'rollback':
        throw new Error('Rollback requires a trusted operator request; MCP cannot self-confirm.');
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  };

  return async function handle(message) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return errorResult(null, -32600, 'Invalid JSON-RPC request.');
    }
    const { id, method } = message;
    const isNotification = !Object.hasOwn(message, 'id');
    if ((!isNotification && !['string', 'number'].includes(typeof id)) || id === null) {
      return errorResult(null, -32600, 'Invalid JSON-RPC request id.');
    }
    if (message.params !== undefined && (!message.params || typeof message.params !== 'object' || Array.isArray(message.params))) {
      return isNotification ? null : errorResult(id, -32602, 'Params must be an object.');
    }
    const params = message.params || {};

    if (method === 'notifications/cancelled') {
      const call = activeCalls.get(params.requestId);
      if (call) executor.killSession(call);
      return null;
    }
    if (method.startsWith('notifications/')) return null;
    if (method === 'ping') return isNotification ? null : okResult(id, {});
    if (method === 'initialize') {
      const requested = params.protocolVersion;
      return isNotification ? null : okResult(id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }
    if (method === 'tools/list') return isNotification ? null : okResult(id, { tools: TOOLS });
    if (method === 'tools/call') {
      if (typeof params.name !== 'string' || !params.name) {
        return isNotification ? null : errorResult(id, -32602, 'Tool name must be a non-empty string.');
      }
      if (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
        return isNotification ? null : errorResult(id, -32602, 'Tool arguments must be an object.');
      }
      const args = params.arguments || {};
      const callId = isNotification ? null : id;
      if (params.name === 'exec' && callId !== null) activeCalls.set(callId, args.sessionId || 'default');
      try {
        const value = await callTool(params.name, args);
        return isNotification ? null : okResult(id, toolPayload(value));
      } catch (err) {
        return isNotification ? null : okResult(id, {
          content: [{ type: 'text', text: err?.message || String(err) }],
          isError: true,
        });
      } finally {
        if (callId !== null) activeCalls.delete(callId);
      }
    }
    return isNotification ? null : errorResult(id, -32601, `Method not found: ${method}`);
  };
}

export function buildMcpExecutor(config) {
  config.audit = new AuditLog(config.auditLogPath);
  config.checkpoints = new CheckpointManager({
    rootDir: config.checkpointRoot,
    maxBytes: config.maxCheckpointBytes,
    maxCheckpoints: config.maxCheckpoints,
  });
  return new TerminalExecutor(config);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const config = loadOrCreateConfig();
  const executor = buildMcpExecutor(config);
  const handler = createMcpHandler({ executor });
  const maxLineBytes = 1024 * 1024;
  let buffer = '';
  let discardingOversizedLine = false;

  const handleLine = async (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify(errorResult(null, -32700, 'Parse error'))}\n`);
      return;
    }
    const response = await handler(message);
    if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (discardingOversizedLine) {
      const newline = chunk.indexOf('\n');
      if (newline < 0) return;
      chunk = chunk.slice(newline + 1);
      discardingOversizedLine = false;
    }

    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
        process.stdout.write(`${JSON.stringify(errorResult(null, -32700, 'Input line too large'))}\n`);
        continue;
      }
      void handleLine(line).catch((error) => {
        process.stdout.write(`${JSON.stringify(errorResult(null, -32603, error.message || String(error)))}\n`);
      });
    }

    if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes) {
      process.stdout.write(`${JSON.stringify(errorResult(null, -32700, 'Input line too large'))}\n`);
      buffer = '';
      discardingOversizedLine = true;
    }
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await executor.stopAll();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
