import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fsyncDirectory } from './fs-utils.js';

const STORE_VERSION = 2;
const DEFAULT_MAX_STORE_BYTES = 25 * 1024 * 1024;
const EMPTY_STORE_BYTES = Buffer.byteLength(JSON.stringify({ version: STORE_VERSION, entries: [] }));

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
    executionId: typeof input.executionId === 'string' && input.executionId.trim()
      ? input.executionId.trim().slice(0, 200)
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
    executionId: request.executionId ?? null,
  };
}

export function executionFingerprint(request) {
  return crypto.createHash('sha256').update(JSON.stringify({
    command: request.command,
    cwd: request.cwd,
    turnId: request.turnId,
    seq: request.seq,
    executionId: request.executionId ?? null,
  })).digest('hex');
}

function fingerprint(request) {
  return executionFingerprint(request);
}

function isReplayable(result) {
  return !['busy', 'confirmation_required'].includes(result?.status);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSerializedKey(key) {
  try {
    const parsed = JSON.parse(key);
    return Array.isArray(parsed)
      && parsed.length === 2
      && typeof parsed[0] === 'string'
      && parsed[0].length > 0
      && typeof parsed[1] === 'string'
      && parsed[1].length > 0;
  } catch {
    return false;
  }
}

function isPersistableResult(result) {
  return isRecord(result) && typeof result.status === 'string' && isReplayable(result);
}

function boundedInteger(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

/**
 * Per-daemon/handler idempotency store. Completed results and in-flight work are
 * scoped to a session and bound to the full command correlation fingerprint.
 *
 * resultStorePath opts into a versioned JSON snapshot. The executor must supply
 * an already-redacted, JSON-serializable result: it is stored unchanged in the
 * snapshot's `result` field, without any additional redaction or decoration.
 * Oversized or non-JSON results remain replayable in memory only. Persistence is
 * fail-open; getHealth() exposes write failures for daemon status reporting.
 */
export class IdempotencyStore {
  constructor({
    ttlMs = 5 * 60 * 1000,
    maxEntries = 500,
    maxStoreBytes = DEFAULT_MAX_STORE_BYTES,
    resultStorePath = null,
    resolveRequest = null,
  } = {}) {
    this.ttlMs = ttlMs;
    this.maxEntries = boundedInteger(maxEntries, 500);
    this.maxStoreBytes = boundedInteger(maxStoreBytes, DEFAULT_MAX_STORE_BYTES);
    this.resultStorePath = resultStorePath ? path.resolve(resultStorePath) : null;
    this.resolveRequest = resolveRequest;
    this.completed = new Map();
    this.inFlight = new Map();
    this.completedBytes = 0;
    this.persistedEntries = 0;
    this.failures = 0;
    this.lastError = null;
    this.lastFailureAt = null;
    // Replaceable so tests and embedders can capture persistence diagnostics.
    this.logger = (line) => console.error(line);
    this._load();
  }

  _key(request) {
    const identity = request.idempotencyKey || request.executionId || null;
    return identity ? JSON.stringify([request.sessionId, identity]) : null;
  }

  _conflict(message, request) {
    return correlateExecutionResult({ status: 'idempotency_conflict' }, request);
  }

  _serializedEntry(key, entry) {
    return JSON.stringify({
      key,
      fingerprint: entry.fingerprint,
      result: entry.result,
      expiresAt: entry.expiresAt,
    });
  }

  _storeBytes() {
    return EMPTY_STORE_BYTES
      + this.completedBytes
      + Math.max(0, this.persistedEntries - 1);
  }

  _remove(key) {
    const entry = this.completed.get(key);
    if (!entry) return;
    if (typeof entry.bytes === 'number') {
      this.completedBytes -= entry.bytes;
      this.persistedEntries -= 1;
    }
    this.completed.delete(key);
  }

  _enforceLimits() {
    while (this.completed.size > this.maxEntries || this._storeBytes() > this.maxStoreBytes) {
      const oldestKey = this.completed.keys().next().value;
      if (oldestKey === undefined) break;
      this._remove(oldestKey);
    }
  }

  _isValidLoadedEntry(entry, now) {
    return isRecord(entry)
      && typeof entry.key === 'string'
      && isSerializedKey(entry.key)
      && typeof entry.fingerprint === 'string'
      && /^[a-f0-9]{64}$/.test(entry.fingerprint)
      && isPersistableResult(entry.result)
      && typeof entry.expiresAt === 'number'
      && Number.isFinite(entry.expiresAt)
      && now <= entry.expiresAt;
  }

  _load() {
    if (!this.resultStorePath) return;
    try {
      const stat = fs.statSync(this.resultStorePath);
      if (!stat.isFile() || stat.size > this.maxStoreBytes) return;
      const snapshot = JSON.parse(fs.readFileSync(this.resultStorePath, 'utf8'));
      if (!isRecord(snapshot)
        || snapshot.version !== STORE_VERSION
        || !Array.isArray(snapshot.entries)) return;

      const now = Date.now();
      for (const entry of snapshot.entries) {
        if (!this._isValidLoadedEntry(entry, now) || this.completed.has(entry.key)) continue;
        const serialized = this._serializedEntry(entry.key, entry);
        const bytes = Buffer.byteLength(serialized);
        // An entry that cannot fit by itself must not evict useful older data.
        if (this.maxEntries === 0 || EMPTY_STORE_BYTES + bytes > this.maxStoreBytes) continue;
        this.completed.set(entry.key, {
          fingerprint: entry.fingerprint,
          result: entry.result,
          expiresAt: entry.expiresAt,
          bytes,
        });
        this.completedBytes += bytes;
        this.persistedEntries += 1;
        this._enforceLimits();
      }
    } catch {
      // Missing, unreadable, malformed and unsupported snapshots are cache misses.
    }
  }

  /**
   * Persistence failures never invalidate an executed command or its in-memory
   * replay entry. They are counted, exposed through getHealth(), and the first,
   * tenth, hundredth and every thousandth failure is written to stderr.
   */
  _recordFailure(error) {
    this.failures += 1;
    this.lastFailureAt = new Date().toISOString();
    let message = 'Unknown idempotency persistence failure';
    try {
      message = error && error.message ? String(error.message) : String(error);
    } catch {
      // Keep diagnostics best-effort and fail-open even for unusual thrown values.
    }
    this.lastError = message.slice(0, 300);
    if (this.failures === 1 || this.failures === 10 || this.failures === 100 || this.failures % 1000 === 0) {
      try {
        this.logger(`[turtles] idempotency result store write failed (${this.failures} so far): ${this.lastError}`);
      } catch {
        // A reporting failure must not turn a completed execution into an error.
      }
    }
  }

  getHealth() {
    return {
      failures: this.failures,
      lastError: this.lastError,
      lastFailureAt: this.lastFailureAt,
    };
  }

  _persist() {
    if (!this.resultStorePath) return;
    let tempPath;
    let fd;
    try {
      const entries = [];
      for (const [key, entry] of this.completed) {
        // Oversized and non-JSON results remain replayable only in memory.
        if (typeof entry.bytes !== 'number') continue;
        entries.push({
          key,
          fingerprint: entry.fingerprint,
          result: entry.result,
          expiresAt: entry.expiresAt,
        });
      }
      const payload = JSON.stringify({ version: STORE_VERSION, entries });
      if (Buffer.byteLength(payload) > this.maxStoreBytes) {
        throw new Error('Idempotency result snapshot exceeds maxStoreBytes');
      }

      const directory = path.dirname(this.resultStorePath);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      tempPath = `${this.resultStorePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`;
      fd = fs.openSync(tempPath, 'wx', 0o600);
      fs.fchmodSync(fd, 0o600);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tempPath, this.resultStorePath);
      fsyncDirectory(directory);
    } catch (error) {
      this._recordFailure(error);
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* Best-effort cleanup. */ }
      }
      if (tempPath) {
        try { fs.rmSync(tempPath, { force: true }); } catch { /* Best-effort cleanup. */ }
      }
    }
  }

  _remember(key, requestFingerprint, result) {
    if (!this.resultStorePath || this.maxEntries === 0) return;
    const persistedBefore = this.persistedEntries;
    const entry = {
      fingerprint: requestFingerprint,
      result,
      expiresAt: Date.now() + this.ttlMs,
      bytes: null,
    };
    if (isPersistableResult(result)) {
      try {
        const serialized = this._serializedEntry(key, entry);
        const bytes = Buffer.byteLength(serialized);
        // An individually oversized result stays memory-only and evicts nothing.
        if (EMPTY_STORE_BYTES + bytes <= this.maxStoreBytes) entry.bytes = bytes;
      } catch {
        // Non-JSON results stay memory-only rather than failing the execution.
      }
    }

    if (this.completed.has(key)) this._remove(key);
    this.completed.set(key, entry);
    if (typeof entry.bytes === 'number') {
      this.completedBytes += entry.bytes;
      this.persistedEntries += 1;
    }
    this._enforceLimits();
    // Persist new disk entries or removals caused by the total in-memory bound.
    // Synchronous atomic replacement completes before run() returns to HTTP callers.
    if (typeof entry.bytes === 'number' || this.persistedEntries !== persistedBefore) this._persist();
  }

  get(sessionId, idempotencyKey) {
    const request = normalizeExecutionRequest({ sessionId, idempotencyKey });
    const key = this._key(request);
    if (!key) return null;
    const cached = this.completed.get(key);
    if (!cached) return null;
    if (Date.now() > cached.expiresAt) {
      this._remove(key);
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
        this._remove(key);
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
      if (this.resultStorePath) {
        this._remember(key, requestFingerprint, result);
      } else {
        this.completed.set(key, {
          fingerprint: requestFingerprint,
          result,
          expiresAt: Date.now() + this.ttlMs,
        });
        if (this.completed.size > this.maxEntries) {
          this.completed.delete(this.completed.keys().next().value);
        }
      }
    }
    return { result, replayed: false };
  }
}
