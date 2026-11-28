import crypto from 'node:crypto';

export class IdempotencyConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IdempotencyConflictError';
    this.code = 'idempotency_conflict';
    this.status = 409;
  }
}

export function normalizeSessionId(value) {
  return String(value || 'default').trim().slice(0, 128) || 'default';
}

export function normalizeExecutionRequest(input = {}) {
  return {
    command: input.command,
    sessionId: normalizeSessionId(input.sessionId),
    cwd: typeof input.cwd === 'string' && input.cwd ? input.cwd : null,
    cwdEpoch: Number.isInteger(input.cwdEpoch) ? input.cwdEpoch : 0,
    timeoutMs: input.timeoutMs ?? null,
    confirmed: input.confirmed === true,
    turnId: typeof input.turnId === 'string' && input.turnId.trim()
      ? input.turnId.trim().slice(0, 200)
      : null,
    seq: typeof input.seq === 'number' && Number.isFinite(input.seq) ? input.seq : null,
    idempotencyKey: typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim().slice(0, 200)
      : null,
  };
}

export function correlateExecutionResult(result, request) {
  return {
    ...result,
    sessionId: request.sessionId,
    turnId: request.turnId,
    seq: request.seq,
    idempotencyKey: request.idempotencyKey,
  };
}

function fingerprint(request) {
  return crypto.createHash('sha256').update(JSON.stringify({
    command: request.command,
    cwd: request.cwd,
    cwdEpoch: request.cwdEpoch,
    turnId: request.turnId,
    seq: request.seq,
  })).digest('hex');
}

function isReplayable(result) {
  return !['busy', 'confirmation_required'].includes(result?.status);
}

/**
 * Per-daemon/handler idempotency store. Completed results and in-flight work are
 * scoped to a session and bound to the full command correlation fingerprint.
 */
export class IdempotencyStore {
  constructor({ ttlMs = 5 * 60 * 1000, maxEntries = 500, resolveRequest = null } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.resolveRequest = resolveRequest;
    this.completed = new Map();
    this.inFlight = new Map();
  }

  _key(request) {
    return request.idempotencyKey
      ? `${request.sessionId}\u0000${request.idempotencyKey}`
      : null;
  }

  _conflict(message, request) {
    return correlateExecutionResult({ status: 'idempotency_conflict' }, request);
  }

  get(sessionId, idempotencyKey) {
    const request = normalizeExecutionRequest({ sessionId, idempotencyKey });
    const key = this._key(request);
    if (!key) return null;
    const cached = this.completed.get(key);
    if (!cached) return null;
    if (Date.now() > cached.expiresAt) {
      this.completed.delete(key);
      return null;
    }
    return cached.result;
  }

  async run(request, execute) {
    if (this.resolveRequest) request = this.resolveRequest(request);
    const key = this._key(request);
    if (!key) return { result: await execute(), replayed: false };

    const requestFingerprint = fingerprint(request);
    const cached = this.completed.get(key);
    if (cached) {
      if (Date.now() > cached.expiresAt) {
        this.completed.delete(key);
      } else if (cached.fingerprint !== requestFingerprint) {
        throw new IdempotencyConflictError(
          'Idempotency key was already used for a different command, cwd, turn or sequence.',
        );
      } else {
        return {
          result: correlateExecutionResult({ ...cached.result, idempotencyReplay: true }, request),
          replayed: true,
        };
      }
    }

    const pending = this.inFlight.get(key);
    if (pending) {
      if (pending.fingerprint !== requestFingerprint) {
        throw new IdempotencyConflictError(
          'Idempotency key is already running a different command, cwd, turn or sequence.',
        );
      }
      const result = await pending.promise;
      return {
        result: correlateExecutionResult({ ...result, idempotencyReplay: true }, request),
        replayed: true,
      };
    }

    // Deferring one microtask ensures the in-flight entry exists before execute
    // can yield for checkpoint I/O or spawn a child process.
    const promise = Promise.resolve().then(execute);
    this.inFlight.set(key, { fingerprint: requestFingerprint, promise });
    let result;
    try {
      result = await promise;
    } finally {
      if (this.inFlight.get(key)?.promise === promise) this.inFlight.delete(key);
    }

    if (isReplayable(result)) {
      this.completed.set(key, {
        fingerprint: requestFingerprint,
        result,
        expiresAt: Date.now() + this.ttlMs,
      });
      if (this.completed.size > this.maxEntries) {
        this.completed.delete(this.completed.keys().next().value);
      }
    }
    return { result, replayed: false };
  }
}
