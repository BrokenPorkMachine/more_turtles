import { hashString } from './protocol.js';

export const EXECUTION_LEDGER_KEY = 'turtlesExecutionLedger';
export const EMERGENCY_STOP_KEY = 'turtlesEmergencyStop';
export const MAX_LEDGER_RECORDS = 500;
export const SUBMISSION_WINDOW_MS = 10_000;
export const SUBMISSION_LIMIT = 12;
export const CIRCUIT_BREAKER_MS = 60_000;

/**
 * Immutable identity for one assistant-issued command block.
 *
 * The chat site rewrites message attributes whenever a result is injected, so
 * a DOM key is not an execution identity. Here the identity is derived from
 * data that is stable for the original block: the conversation, the block's
 * own payload, and the occurrence of that payload among assistant messages.
 * An explicit assistant-supplied key is honoured, but the command hash stays
 * in the fingerprint so key reuse with different work is still a conflict.
 */
export function commandFingerprint({
  conversationKey = '',
  messageSignature = '',
  messageOrdinal = -1,
  blockIndex = -1,
  occurrence = 0,
  command = '',
  cwd = null,
  turnId = null,
  seq = null,
  explicitKey = null,
} = {}) {
  const parts = [
    'v2',
    String(conversationKey || ''),
    String(messageSignature || ''),
    Number.isInteger(messageOrdinal) ? messageOrdinal : -1,
    Number.isInteger(blockIndex) ? blockIndex : -1,
    Number.isInteger(occurrence) ? occurrence : 0,
    String(command || ''),
    String(cwd || ''),
    String(turnId || ''),
    seq ?? null,
    explicitKey ? `key:${String(explicitKey).slice(0, 200)}` : 'derived',
  ];
  return `exec-${hashString(JSON.stringify(parts))}`;
}

export function commandHash(command = '') {
  return hashString(String(command || ''));
}

function emptyLedger() {
  return { version: 1, records: {}, keyOwners: {}, watermarks: {}, submissions: [], audit: [] };
}

function normalizeStored(value) {
  if (!value || typeof value !== 'object' || value.version !== 1) return emptyLedger();
  return {
    version: 1,
    records: value.records && typeof value.records === 'object' ? value.records : {},
    keyOwners: value.keyOwners && typeof value.keyOwners === 'object' ? value.keyOwners : {},
    watermarks: value.watermarks && typeof value.watermarks === 'object' ? value.watermarks : {},
    submissions: Array.isArray(value.submissions) ? value.submissions : [],
    audit: Array.isArray(value.audit) ? value.audit.slice(-100) : [],
  };
}

function auditEvent(ledger, type, fields = {}) {
  // Never persist command text, output, tokens or other secret-bearing values.
  ledger.audit.push({ ts: Date.now(), type, ...fields });
  if (ledger.audit.length > 100) ledger.audit.splice(0, ledger.audit.length - 100);
}

/**
 * Browser-side persistent execution ledger. All mutations are serialized by
 * the background service worker so two simultaneous claims cannot both win.
 */
export class ExecutionLedger {
  constructor(storage = globalThis.chrome?.storage?.local) {
    if (!storage || typeof storage.get !== 'function' || typeof storage.set !== 'function') {
      throw new Error('ExecutionLedger requires chrome.storage.local');
    }
    this.storage = storage;
    this.mutation = Promise.resolve();
  }

  async _load() {
    const stored = await this.storage.get([EXECUTION_LEDGER_KEY, EMERGENCY_STOP_KEY]);
    return {
      ledger: normalizeStored(stored[EXECUTION_LEDGER_KEY]),
      emergencyStop: stored[EMERGENCY_STOP_KEY] === true,
    };
  }

  /** @param {() => any} chain @returns {Promise<any>} */
  _serialize(chain) {
    /** @type {Promise<any>} */
    const next = this.mutation.then(() => chain());
    this.mutation = next.then(() => undefined, () => undefined);
    return next;
  }

  /** @param {(state: {ledger: Record<string, any>, emergencyStop: boolean}) => any} fn @returns {Promise<any>} */
  async _mutate(fn) {
    return this._serialize(async () => {
      const state = await this._load();
      const outcome = await fn(state);
      await this.storage.set({
        [EXECUTION_LEDGER_KEY]: state.ledger,
        [EMERGENCY_STOP_KEY]: state.emergencyStop,
      });
      return outcome;
    });
  }

  isEmergencyStopped() {
    return this._load().then((state) => state.emergencyStop);
  }

  setEmergencyStop(enabled, reason = 'unknown') {
    const active = enabled === true;
    return this._mutate(async (state) => {
      if (state.emergencyStop !== active) {
        state.emergencyStop = active;
        auditEvent(state.ledger, active ? 'emergency_stop_on' : 'emergency_stop_off', { reason });
      }
      return { ok: true, active };
    });
  }

  getWatermark(conversationKey = '') {
    return this._load().then((state) => state.ledger.watermarks[String(conversationKey || '')] ?? -1);
  }

  setWatermark(conversationKey, ordinal) {
    const key = String(conversationKey || '');
    const value = Number.isInteger(ordinal) ? ordinal : -1;
    return this._mutate(async (state) => {
      const previous = state.ledger.watermarks[key] ?? -1;
      if (value > previous) state.ledger.watermarks[key] = value;
      return { ok: true, watermark: state.ledger.watermarks[key] };
    });
  }

  get(fingerprint) {
    return this._load().then((state) => state.ledger.records[String(fingerprint || '')] || null);
  }

  records() {
    return this._load().then((state) => ({ ...state.ledger.records }));
  }

  /**
   * Atomically claims one command. A rediscovery of an existing block returns
   * its original record (including turnId, seq and idempotencyKey) and never
   * allocates fresh correlation values.
   */
  claim(input = {}, now = Date.now()) {
    const fingerprint = String(input.fingerprint || '');
    const idempotencyKey = typeof input.idempotencyKey === 'string' && input.idempotencyKey.trim()
      ? input.idempotencyKey.trim().slice(0, 200)
      : fingerprint;
    const workHash = String(input.workHash || commandHash(input.command));
    if (!fingerprint) throw new Error('A command fingerprint is required to claim execution.');

    return this._mutate(async (state) => {
      const ledger = state.ledger;
      if (state.emergencyStop) {
        auditEvent(ledger, 'claim_blocked_emergency_stop', { fingerprint });
        return { status: 'emergency_stop', record: null };
      }

      ledger.submissions = ledger.submissions.filter((ts) => Number.isFinite(ts) && now - ts < SUBMISSION_WINDOW_MS);
      if (ledger.openUntil && now < ledger.openUntil) {
        auditEvent(ledger, 'claim_blocked_circuit', { fingerprint });
        return { status: 'circuit_open', record: null, openUntil: ledger.openUntil };
      }
      if (ledger.submissions.length >= SUBMISSION_LIMIT) {
        ledger.openUntil = now + CIRCUIT_BREAKER_MS;
        ledger.submissions = [];
        auditEvent(ledger, 'circuit_opened', { count: SUBMISSION_LIMIT });
        return { status: 'circuit_open', record: null, openUntil: ledger.openUntil };
      }

      const keyOwner = ledger.keyOwners[idempotencyKey];
      // Render-position fields (messageOrdinal/messageSignature/occurrence/
      // blockIndex) must not turn an identical re-emitted command into a
      // conflict. `keyOwners` stores `{ fingerprint, workHash }`; a reused
      // key is only a conflict when the actual WORK differs (workHash).
      const ownerWorkHash = keyOwner && typeof keyOwner === 'object' ? keyOwner.workHash : null;
      if (keyOwner && ownerWorkHash !== null && ownerWorkHash !== workHash) {
        auditEvent(ledger, 'idempotency_conflict', { idempotencyKey, fingerprint });
        return { status: 'conflict', conflictKind: 'keyOwner', record: null };
      }

      const existing = ledger.records[fingerprint];
      if (existing) {
        if (existing.workHash !== workHash) {
          auditEvent(ledger, 'fingerprint_conflict', { fingerprint });
          return { status: 'conflict', conflictKind: 'workHash', record: null };
        }
        if (existing.status === 'uncertain') {
          return { status: 'uncertain', record: { ...existing } };
        }
        auditEvent(ledger, 'duplicate_claim', { fingerprint });
        return { status: 'duplicate', record: { ...existing } };
      }

      const record = {
        fingerprint,
        executionId: fingerprint,
        idempotencyKey,
        workHash,
        turnId: input.turnId ?? null,
        seq: Number.isFinite(input.seq) ? input.seq : null,
        sessionId: input.sessionId || null,
        conversationKey: input.conversationKey || '',
        messageOrdinal: Number.isInteger(input.messageOrdinal) ? input.messageOrdinal : -1,
        status: 'claimed',
        createdAt: now,
        updatedAt: now,
      };
      ledger.records[fingerprint] = record;
      ledger.keyOwners[idempotencyKey] = { fingerprint, workHash };
      ledger.submissions.push(now);
      const keys = Object.keys(ledger.records);
      if (keys.length > MAX_LEDGER_RECORDS) {
        for (const stale of keys.slice(0, keys.length - MAX_LEDGER_RECORDS)) {
          const staleRecord = ledger.records[stale];
          if (staleRecord.status === 'completed' || staleRecord.status === 'conflict') {
            if (ledger.keyOwners[staleRecord.idempotencyKey]?.fingerprint === stale) delete ledger.keyOwners[staleRecord.idempotencyKey];
            delete ledger.records[stale];
          }
        }
      }
      auditEvent(ledger, 'command_claimed', { fingerprint });
      return { status: 'claimed', record: { ...record } };
    });
  }

  markRunning(executionId) {
    return this._mutate(async (state) => {
      const record = state.ledger.records[String(executionId || '')];
      if (!record) return null;
      record.status = 'running';
      record.updatedAt = Date.now();
      return { ...record };
    });
  }

  complete(executionId, result = {}) {
    return this._mutate(async (state) => {
      const record = state.ledger.records[String(executionId || '')];
      if (!record) return null;
      // Keep only correlation metadata and status: results may contain secrets.
      record.status = result.status === 'uncertain' ? 'uncertain' : 'completed';
      record.resultStatus = typeof result.status === 'string' ? result.status.slice(0, 64) : null;
      record.runId = typeof result.runId === 'string' ? result.runId.slice(0, 128) : null;
      delete record.reason;
      record.updatedAt = Date.now();
      auditEvent(state.ledger, record.status === 'uncertain' ? 'execution_uncertain' : 'execution_completed', {
        fingerprint: record.fingerprint,
        resultStatus: record.resultStatus,
      });
      return { ...record };
    });
  }

  markUncertain(executionId, reason = 'unknown') {
    return this._mutate(async (state) => {
      const record = state.ledger.records[String(executionId || '')];
      if (!record) return null;
      record.status = 'uncertain';
      record.reason = String(reason).slice(0, 120);
      record.updatedAt = Date.now();
      auditEvent(state.ledger, 'execution_uncertain', {
        fingerprint: record.fingerprint,
        reason: String(reason).slice(0, 120),
      });
      return { ...record };
    });
  }

  getAudit() {
    return this._load().then((state) => state.ledger.audit.map((event) => ({ ...event })));
  }
}
