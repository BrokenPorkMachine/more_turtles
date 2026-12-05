import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { URL } from 'node:url';
import { TerminalExecutor } from './executor.js';
import { WebSocketHub } from './ws.js';
import { DEFAULT_IDEMPOTENCY_TTL_MS } from './config.js';
import {
  IdempotencyStore,
  correlateExecutionResult,
  executionFingerprint,
  normalizeExecutionRequest,
  normalizeSessionId,
} from './idempotency.js';
import { ExecutionLedger } from './execution-ledger.js';

const MAX_BODY_BYTES = 256 * 1024;

function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (origin.startsWith('chrome-extension://')) return true;
  if (['https://chatgpt.com', 'https://chat.openai.com', 'https://claude.ai', 'https://gemini.google.com'].includes(origin)) {
    return true;
  }
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(origin)) return true;
  return false;
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractBearerToken(req, urlObj, allowQueryToken = false) {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  const queryToken = allowQueryToken ? urlObj?.searchParams.get('token') : null;
  if (queryToken) return queryToken.trim();
  return '';
}

function sendJson(res, statusCode, payload, origin = null) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  res.writeHead(statusCode, headers);
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('JSON body must be an object'));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

export function createDaemonServer(config, executor = new TerminalExecutor(config)) {
  const wsHub = new WebSocketHub();
  const idempotency = new IdempotencyStore({
    ttlMs: config.idempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS,
    resultStorePath: config.resultStorePath || null,
    maxStoreBytes: config.maxResultStoreBytes,
    resolveRequest: (request) => executor.prepareExecutionRequest(request),
  });
  const ledgerPath = config.executionLedgerPath
    || (config.resultStorePath
      ? path.join(path.dirname(config.resultStorePath), 'execution-ledger.json')
      : (config.configPath ? path.join(path.dirname(config.configPath), 'execution-ledger.json') : null));
  const executionLedger = new ExecutionLedger({ ledgerPath });

  const auditExecutionEvent = (type, request, fields = {}) => {
    if (!executor.audit) return;
    try {
      executor.audit.append({
        type,
        sessionId: request?.sessionId || null,
        turnId: request?.turnId ?? null,
        seq: request?.seq ?? null,
        executionId: request?.executionId ?? null,
        idempotencyKey: request?.idempotencyKey ?? null,
        ...fields,
      });
    } catch (error) { executor.audit?.recordFailure?.(error); }
  };

  async function runExecution(request, { reconciled = false } = {}) {
    const prepared = executor.prepareExecutionRequest(request);
    const fingerprint = executionFingerprint(prepared);
    if (reconciled) {
      const entry = executionLedger.get(request);
      const retained = idempotency.get(
        request.sessionId,
        request.idempotencyKey || request.executionId,
      );
      if (entry?.status === 'completed' && !retained) {
        auditExecutionEvent('completed_result_expired', request, { reconciliation: true });
        return {
          statusCode: 409,
          payload: correlateExecutionResult({
            status: 'reconciliation_required',
            error: 'This execution identity completed but its retained result has expired. Reissue this command with a new execution identity.',
          }, request),
        };
      }
      await executionLedger.authorizeUncertain(request, fingerprint);
      auditExecutionEvent('uncertain_reconciliation_authorized', request);
    } else {
      const claim = await executionLedger.claim(request, fingerprint);
      if (claim.status === 'reconciliation_required') {
        auditExecutionEvent('execution_reconciliation_required', request, {
          previousStatus: claim.entry?.status || null,
        });
        return {
          statusCode: 409,
          payload: correlateExecutionResult({
            status: 'reconciliation_required',
            error: 'This execution identity has an uncertain or previous-process outcome. Explicit reconciliation is required.',
          }, request),
        };
      }
      if (claim.status === 'completed') {
        const cached = idempotency.get(request.sessionId, request.idempotencyKey || request.executionId);
        if (cached) {
          auditExecutionEvent('completed_result_replayed', request);
          return {
            statusCode: 200,
            payload: correlateExecutionResult({ ...cached, idempotencyReplay: true }, request),
          };
        }
        auditExecutionEvent('completed_result_expired', request);
        return {
          statusCode: 409,
          payload: correlateExecutionResult({
            status: 'reconciliation_required',
            error: 'This execution identity completed but its retained result has expired. Explicit reconciliation is required.',
          }, request),
        };
      }
      if (claim.status === 'claimed') await executionLedger.markRunning(claim.key);
    }

    try {
      const { result } = await idempotency.run(request, async () => (
        correlateExecutionResult(await executor.execute(request), request)
      ));
      const key = ExecutionLedger.key(request);
      if (key) await executionLedger.complete(key, result);
      if (result.status === 'reconciliation_required') {
        return { statusCode: 409, payload: correlateExecutionResult(result, request) };
      }
      return {
        statusCode: result.status === 'busy' ? 409 : 200,
        payload: correlateExecutionResult(result, request),
      };
    } catch (error) {
      const code = error?.code || 'execution_error';
      if (code !== 'idempotency_conflict') {
        const key = ExecutionLedger.key(request);
        if (key) await executionLedger.markUncertain(key, code);
        auditExecutionEvent('execution_uncertain', request, { reason: code });
      }
      throw error;
    }
  }

  const forwardEvent = (eventName) => (payload) => {
    wsHub.broadcast(eventName, payload);
  };
  for (const eventName of ['exec:start', 'exec:output', 'exec:end', 'exec:kill', 'session:reset']) {
    executor.on(eventName, forwardEvent(eventName));
  }

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin || null;
    if (origin && !isAllowedOrigin(origin)) {
      sendJson(res, 403, { error: 'Origin not allowed' });
      return;
    }

    if (req.method === 'OPTIONS') {
      const headers = {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
      };
      if (origin && isAllowedOrigin(origin)) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Vary'] = 'Origin';
      }
      res.writeHead(204, headers);
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${config.host || '127.0.0.1'}:${config.port || 47391}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      sendJson(res, 200, { ok: true, service: 'turtles-daemon' }, origin);
      return;
    }

    const token = extractBearerToken(req, urlObj);
    if (!constantTimeEquals(token, config.token)) {
      sendJson(res, 401, { error: 'Unauthorized: invalid or missing bearer token' }, origin);
      return;
    }

    const sessionId = normalizeSessionId(urlObj.searchParams.get('sessionId'));
    let executionRequest = null;

    try {
      if (req.method === 'DELETE' && pathname === '/api/session') {
        const result = executor.deleteSession(sessionId);
        if (result.ok) {
          try { executor.audit?.append({ type: 'session_delete', sessionId }); } catch (error) { executor.audit?.recordFailure?.(error); }
        }
        sendJson(res, result.ok ? 200 : 409, result, origin);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/exec/result') {
        const idempotencyKey = urlObj.searchParams.get('idempotencyKey');
        if (!idempotencyKey) {
          sendJson(res, 400, { error: 'Missing required idempotencyKey' }, origin);
          return;
        }
        const result = idempotency.get(sessionId, idempotencyKey);
        if (!result) {
          sendJson(res, 404, {
            status: 'not_ready', sessionId, idempotencyKey,
            error: 'No retained terminal result for this idempotency key.',
          }, origin);
          return;
        }
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, {
          ...executor.getStatus(sessionId),
          audit: executor.audit?.getHealth?.() ?? null,
          resultStore: idempotency.getHealth(),
          executionLedger: executionLedger.getHealth(),
        }, origin);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/history') {
        sendJson(res, 200, { history: executor.getHistory(sessionId) }, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/exec') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.command !== 'string') {
          sendJson(res, 400, { error: 'Missing required string field: command' }, origin);
          return;
        }
        const request = normalizeExecutionRequest({
          ...body,
          sessionId: body.sessionId || sessionId,
        });
        executionRequest = request;
        const completed = await runExecution(request);
        sendJson(res, completed.statusCode, completed.payload, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/exec/reconcile') {
        const body = await readJsonBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.command !== 'string') {
          sendJson(res, 400, { error: 'Missing required string field: command' }, origin);
          return;
        }
        if (body.authorizeUncertain !== true) {
          sendJson(res, 403, {
            status: 'authorization_required',
            error: 'Retrying an uncertain execution requires authorizeUncertain: true.',
          }, origin);
          return;
        }
        const request = normalizeExecutionRequest({
          ...body,
          sessionId: body.sessionId || sessionId,
        });
        executionRequest = request;
        const reconciled = await runExecution(request, { reconciled: true });
        sendJson(res, reconciled.statusCode, reconciled.payload, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/kill') {
        const body = await readJsonBody(req);
        const effectiveSessionId = normalizeSessionId(body.sessionId || sessionId);
        const result = executor.killSession(effectiveSessionId);
        sendJson(res, 200, result, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/session/reset') {
        const body = await readJsonBody(req);
        const result = executor.resetSession(normalizeSessionId(body.sessionId || sessionId), body.cwd || null);
        sendJson(res, result.ok ? 200 : 400, result, origin);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/audit') {
        const limit = Math.max(1, Math.min(1000, Number(urlObj.searchParams.get('limit')) || 200));
        const entries = executor.audit
          ? executor.audit.read({ sessionId: sessionId || null, limit })
          : [];
        sendJson(res, 200, { entries }, origin);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/checkpoints') {
        const limit = Math.max(1, Math.min(100, Number(urlObj.searchParams.get('limit')) || 20));
        sendJson(res, 200, { checkpoints: executor.listCheckpoints({ sessionId, limit }) }, origin);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/rollback') {
        const body = await readJsonBody(req);
        const effectiveSessionId = normalizeSessionId(body.sessionId || sessionId);
        const result = executor.rollbackCheckpoint(body.checkpointId, {
          confirmed: body.confirmed === true,
          base: body.cwd || null,
          sessionId: effectiveSessionId,
        });
        if (executor.audit) {
          try {
            executor.audit.append({
              type: 'rollback',
              sessionId: effectiveSessionId,
              checkpointId: body.checkpointId || null,
              ok: Boolean(result.ok),
            });
          } catch (error) { executor.audit?.recordFailure?.(error); }
        }
        sendJson(res, result.ok ? 200 : 400, result, origin);
        return;
      }

      sendJson(res, 404, { error: 'Not found' }, origin);
    } catch (err) {
      const error = /** @type {Error & { code?: string, status?: number }} */ (err);
      if (error.code === 'idempotency_conflict') {
        sendJson(res, 409, {
          ...(executionRequest
            ? correlateExecutionResult({ status: error.code }, executionRequest)
            : { status: error.code }),
          error: error.message,
        }, origin);
        return;
      }
      const code = error.status || (error.message === 'Invalid JSON body' || error.message === 'JSON body must be an object' ? 400 : 500);
      const payload = { error: error.message };
      if (code >= 500) {
        payload.status = 'error';
        payload.code = 'internal_error';
      } else if (error.code) {
        payload.status = error.code;
        payload.code = error.code;
      }
      sendJson(res, code, payload, origin);
    }
  });

  server.on('upgrade', (req, socket) => {
    const origin = req.headers.origin || null;
    if (origin && !isAllowedOrigin(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${config.host || '127.0.0.1'}:${config.port || 47391}`);
    if (urlObj.pathname !== '/ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const token = extractBearerToken(req, urlObj, true);
    if (!constantTimeEquals(token, config.token)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const requestedSessionId = urlObj.searchParams.get('sessionId');
    const watchedSessionId = requestedSessionId
      && !['all', '*'].includes(requestedSessionId.toLowerCase())
      ? requestedSessionId.trim().slice(0, 128) || 'default'
      : null;

    const client = wsHub.handleUpgrade(req, socket, (msg) => {
      if (msg?.type === 'kill') {
        const effectiveSessionId = normalizeSessionId(msg.sessionId || client?.sessionId || 'default');
        executor.killSession(effectiveSessionId);
      } else if (msg?.type === 'ping') {
        client?.send({ type: 'pong', ts: Date.now() });
      }
    });

    if (client) {
      client.sessionId = watchedSessionId;
      client.send({
        type: 'hello',
        payload: executor.getStatus(watchedSessionId || 'default'),
        ts: Date.now(),
      });
    }
  });

  return {
    server,
    executor,
    wsHub,
    idempotency,
    executionLedger,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host || '127.0.0.1', () => {
          server.removeListener('error', reject);
          resolve(server.address());
        });
      }),
    close: async () => {
      const closed = new Promise((resolve) => server.close(resolve));
      await executor.stopAll();
      wsHub.closeAll();
      await closed;
    },
  };
}
