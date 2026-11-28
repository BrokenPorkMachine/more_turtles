import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fsyncDirectory } from './fs-utils.js';
import { IdempotencyConflictError, normalizeSessionId } from './idempotency.js';

const LEDGER_VERSION = 1;
const MAX_ENTRIES = 1000;

function safeText(value, max = 200) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

/**
 * Durable execution-identity ledger.
 *
 * This is deliberately separate from the completed-result cache: it records
 * the state of an identity even when the outcome is unknown. A claim made by
 * a previous daemon process is never retried automatically; the caller must
 * pass explicit authorization through the reconciliation endpoint.
 */
export class ExecutionLedger {
  constructor({ ledgerPath = null } = {}) {
    this.ledgerPath = ledgerPath ? path.resolve(ledgerPath) : null;
    this.entries = new Map();
    this.mutation = Promise.resolve();
    this.failures = 0;
    this.lastError = null;
    this._load();
    this._reconcileStaleEntries();
  }

  /**
   * A claim left by another process has an unknown outcome after an abrupt
   * stop. Converting it to uncertain on startup is fail-closed: automatic
   * retries cannot silently re-execute it, but explicit reconciliation can.
   */
  _reconcileStaleEntries() {
    let changed = false;
    for (const entry of this.entries.values()) {
      if (!['claimed', 'running'].includes(entry.status) || entry.pid === process.pid) continue;
      entry.status = 'uncertain';
      entry.resultStatus = 'reconciliation_required';
      entry.reason = 'previous_process';
      entry.updatedAt = Date.now();
      changed = true;
    }
    if (changed) this._persist();
  }

  static key(request) {
    const sessionId = normalizeSessionId(request?.sessionId);
    const id = safeText(request?.executionId) || safeText(request?.idempotencyKey);
    return id ? JSON.stringify([sessionId, id]) : null;
  }

  _load() {
    if (!this.ledgerPath) return;
    try {
      const snapshot = JSON.parse(fs.readFileSync(this.ledgerPath, 'utf8'));
      if (!snapshot || snapshot.version !== LEDGER_VERSION || !Array.isArray(snapshot.entries)) return;
      for (const entry of snapshot.entries) {
        if (!entry || typeof entry.key !== 'string' || typeof entry.fingerprint !== 'string') continue;
        this.entries.set(entry.key, {
          key: entry.key,
          fingerprint: entry.fingerprint,
          status: ['claimed', 'running', 'completed', 'uncertain'].includes(entry.status) ? entry.status : 'uncertain',
          pid: Number.isInteger(entry.pid) ? entry.pid : null,
          resultStatus: safeText(entry.resultStatus, 64),
          reason: safeText(entry.reason, 120),
          createdAt: Number(entry.createdAt) || Date.now(),
          updatedAt: Number(entry.updatedAt) || Date.now(),
          authorizedAt: Number.isFinite(entry.authorizedAt) ? entry.authorizedAt : null,
        });
      }
    } catch {
      // A missing or malformed ledger is an empty ledger; never block startup.
    }
  }

  _persist() {
    if (!this.ledgerPath) return;
    let fd;
    let tempPath;
    try {
      const directory = path.dirname(this.ledgerPath);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      tempPath = `${this.ledgerPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      fd = fs.openSync(tempPath, 'wx', 0o600);
      const entries = [...this.entries.values()].slice(-MAX_ENTRIES);
      fs.writeFileSync(fd, JSON.stringify({ version: LEDGER_VERSION, entries }), 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(tempPath, this.ledgerPath);
      fsyncDirectory(directory);
    } catch (error) {
      this.failures += 1;
      this.lastError = String(error?.message || error).slice(0, 300);
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch { /* Best-effort cleanup. */ }
      }
      if (tempPath) {
        try { fs.rmSync(tempPath, { force: true }); } catch { /* Best-effort cleanup. */ }
      }
    }
  }

  /** @param {() => any} operation @returns {Promise<any>} */
  _serialize(operation) {
    /** @type {Promise<any>} */
    const next = this.mutation.then(() => operation());
    this.mutation = next.then(() => undefined, () => undefined);
    return next;
  }

  getHealth() {
    return { failures: this.failures, lastError: this.lastError };
  }

  get(request) {
    const key = ExecutionLedger.key(request);
    const entry = key ? this.entries.get(key) : null;
    return entry ? { ...entry } : null;
  }

  /**
   * Atomically claims an identity. Same-process in-flight work returns
   * 'in_progress' so the idempotency store can coalesce the duplicate request.
   * A claim from another process requires explicit reconciliation.
   */
  claim(request, fingerprint) {
    const key = ExecutionLedger.key(request);
    if (!key) return Promise.resolve({ status: 'untracked', key: null });
    return this._serialize(async () => {
      const existing = this.entries.get(key);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new IdempotencyConflictError(
            'Execution identity was already claimed for a different command, cwd, turn or sequence.',
          );
        }
        if (existing.status === 'completed') return { status: 'completed', key, entry: { ...existing } };
        if (existing.status === 'uncertain' || existing.pid !== process.pid) {
          return { status: 'reconciliation_required', key, entry: { ...existing } };
        }
        return { status: 'in_progress', key, entry: { ...existing } };
      }
      const entry = {
        key,
        fingerprint,
        status: 'claimed',
        pid: process.pid,
        resultStatus: null,
        reason: null,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        authorizedAt: null,
      };
      this.entries.set(key, entry);
      this._persist();
      return { status: 'claimed', key, entry: { ...entry } };
    });
  }

  markRunning(key) {
    return this._serialize(async () => {
      const entry = this.entries.get(key);
      if (!entry) return null;
      entry.status = 'running';
      entry.pid = process.pid;
      entry.updatedAt = Date.now();
      this._persist();
      return { ...entry };
    });
  }

  complete(key, result = {}) {
    return this._serialize(async () => {
      const entry = this.entries.get(key);
      if (!entry) return null;
      entry.status = result?.status === 'reconciliation_required' ? 'uncertain' : 'completed';
      entry.resultStatus = safeText(result?.status, 64);
      entry.reason = null;
      entry.updatedAt = Date.now();
      this._persist();
      return { ...entry };
    });
  }

  markUncertain(key, reason = 'unknown') {
    return this._serialize(async () => {
      const entry = this.entries.get(key);
      if (!entry) return null;
      entry.status = 'uncertain';
      entry.resultStatus = 'reconciliation_required';
      entry.reason = safeText(reason, 120);
      entry.updatedAt = Date.now();
      this._persist();
      return { ...entry };
    });
  }

  /** Re-arms an uncertain identity only after a caller supplies explicit authorization. */
  authorizeUncertain(request, fingerprint) {
    const key = ExecutionLedger.key(request);
    if (!key) return Promise.resolve(null);
    return this._serialize(async () => {
      const entry = this.entries.get(key);
      if (!entry) return null;
      if (entry.fingerprint !== fingerprint) {
        throw new IdempotencyConflictError('Execution identity does not match the original command.');
      }
      entry.status = 'claimed';
      entry.pid = process.pid;
      entry.authorizedAt = Date.now();
      entry.reason = 'explicit_authorization';
      entry.updatedAt = Date.now();
      this._persist();
      return { ...entry };
    });
  }
}
