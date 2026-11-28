import { makeId } from './envelope.js';
import { commandIdentity } from './protocol.js';

function workIdentity(command) {
  return JSON.stringify([
    commandIdentity(command), command.cwd || null,
    command.turnId || null, command.seq ?? null,
  ]);
}

/**
 * Command queue with idempotency, exponential-backoff retries and a turn
 * budget. Used by the chat adapters to avoid re-running commands after a DOM
 * re-render or a transient daemon failure.
 */
export class CommandQueue {
  constructor({
    maxRetries = 2,
    baseDelayMs = 1000,
    maxDelayMs = 30_000,
    maxTurns = 20,
    maxItems = 500,
    maxClaims = 2000,
  } = {}) {
    this.maxRetries = maxRetries;
    this.baseDelayMs = baseDelayMs;
    this.maxDelayMs = maxDelayMs;
    this.maxTurns = maxTurns;
    this.maxItems = maxItems;
    this.maxClaims = maxClaims;
    this.items = new Map();
    // DOM keys can change when chat UIs re-render. Claim by command content so
    // a re-detected command is never dispatched a second time.
    this.claimedIdentities = new Set();
    this.claimedKeys = new Map();
    this.claimCount = 0;
    this.duplicateClaims = 0;
    this.turnCount = 0;
    this.currentTurnId = null;
  }

  /**
   * Claims a command for execution. Returns false if this exact command was
   * already claimed, regardless of which DOM message/node it came from.
   */
  claimCommandDetailed(command = {}) {
    const id = commandIdentity(command);
    const key = command.idempotencyKey || command.id || null;
    const workId = workIdentity(command);
    if (key && this.claimedKeys.has(key) && this.claimedKeys.get(key) !== workId) {
      this.duplicateClaims += 1;
      return { claimed: false, reason: 'idempotency_conflict', existingIdentity: this.claimedKeys.get(key) };
    }
    if (this.claimedIdentities.has(id)) {
      this.duplicateClaims += 1;
      return { claimed: false, reason: 'duplicate' };
    }
    this.claimedIdentities.add(id);
    if (key) this.claimedKeys.set(key, workId);
    this.claimCount += 1;
    if (this.claimedIdentities.size > this.maxClaims) {
      this.claimedIdentities.delete(this.claimedIdentities.values().next().value);
    }
    if (this.claimedKeys.size > this.maxClaims) {
      this.claimedKeys.delete(this.claimedKeys.keys().next().value);
    }
    return { claimed: true };
  }

  claimCommand(command = {}) {
    return this.claimCommandDetailed(command).claimed;
  }

  enqueue(command = {}) {
    const key = command.idempotencyKey || command.id || makeId('cmd');
    const existing = this.items.get(key);
    if (existing) {
      // Same command seen again (e.g. DOM re-render): keep the original state.
      // Reusing a key for different work is a conflict, never a deduplication.
      if (workIdentity(existing.command) !== workIdentity(command)) {
        return { item: existing, duplicate: false, conflict: true };
      }
      return { item: existing, duplicate: true };
    }
    if (this.items.size >= this.maxItems) {
      const oldest = [...this.items.values()].find((candidate) => ['acked', 'failed'].includes(candidate.status))
        || this.items.keys().next().value;
      this.items.delete(oldest);
    }
    const item = {
      key,
      command,
      turnId: command.turnId || this.currentTurnId || null,
      seq: Number.isFinite(command.seq) ? command.seq : null,
      attempts: 0,
      status: 'queued',
      nextAttemptAt: 0,
      lastError: null,
      createdAt: Date.now(),
    };
    this.items.set(key, item);
    return { item, duplicate: false };
  }

  markSent(key) {
    const item = this.items.get(key);
    if (!item) return null;
    item.status = 'sent';
    item.lastError = null;
    return item;
  }

  markAcked(key) {
    const item = this.items.get(key);
    if (!item) return null;
    item.status = 'acked';
    item.nextAttemptAt = 0;
    return item;
  }

  markRejected(key, error = 'Rejected') {
    const item = this.items.get(key);
    if (!item || item.status === 'acked') return null;
    item.status = 'failed';
    item.lastError = String(error);
    item.nextAttemptAt = 0;
    return item;
  }

  markFailed(key, error = 'Unknown error', now = Date.now()) {
    const item = this.items.get(key);
    if (!item || item.status === 'acked' || item.status === 'failed') return null;
    item.attempts += 1;
    item.lastError = String(error);
    if (item.attempts > this.maxRetries) {
      item.status = 'failed';
      item.nextAttemptAt = 0;
    } else {
      item.status = 'retry';
      const delay = Math.min(this.baseDelayMs * (2 ** (item.attempts - 1)), this.maxDelayMs);
      item.nextAttemptAt = now + delay;
    }
    return item;
  }

  retryDue(now = Date.now()) {
    return [...this.items.values()].filter(
      (item) => item.status === 'retry' && item.nextAttemptAt <= now,
    );
  }

  pending() {
    return [...this.items.values()].filter(
      (item) => item.status === 'queued' || item.status === 'retry',
    );
  }

  get(key) {
    return this.items.get(key) || null;
  }

  beginTurn() {
    this.currentTurnId = makeId('turn');
    return this.currentTurnId;
  }

  endTurn() {
    this.currentTurnId = null;
  }

  canExecute() {
    return this.turnCount < this.maxTurns;
  }

  consumeTurn() {
    if (!this.canExecute()) return false;
    if (!this.currentTurnId) this.beginTurn();
    this.turnCount += 1;
    return true;
  }

  resetTurns() {
    this.turnCount = 0;
    this.currentTurnId = null;
  }

  clear() {
    this.items.clear();
    this.claimedIdentities.clear();
    this.claimedKeys.clear();
    this.claimCount = 0;
    this.duplicateClaims = 0;
    this.resetTurns();
  }
}
