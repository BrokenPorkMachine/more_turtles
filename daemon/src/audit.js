import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { redactSecrets } from './redaction.js';

function outputHash(result) {
  const payload = `${result.stdout || ''}\n${result.stderr || ''}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export class AuditLog {
  constructor(logPath) {
    this.logPath = logPath;
    this.maxBytes = 10 * 1024 * 1024;
    this.failures = 0;
    this.lastError = null;
    this.lastFailureAt = null;
    // Replaceable so tests can capture the line instead of writing to stderr.
    this.logger = (line) => console.error(line);
  }

  append(event) {
    const entry = {
      ts: new Date().toISOString(),
      ...event,
    };
    const dir = path.dirname(this.logPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {
      // Best-effort permission hardening; append still reports any real I/O failure.
    }
    if (fs.existsSync(this.logPath)) {
      const stat = fs.statSync(this.logPath);
      try { fs.chmodSync(this.logPath, 0o600); } catch {
        // Best-effort permission hardening; the active log may be externally managed.
      }
      if (stat.size >= this.maxBytes) {
        fs.rmSync(`${this.logPath}.1`, { force: true });
        fs.renameSync(this.logPath, `${this.logPath}.1`);
      }
    }
    fs.appendFileSync(this.logPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    try { fs.chmodSync(this.logPath, 0o600); } catch {
      // Best-effort permission hardening; append already succeeded.
    }
    return entry;
  }

  recordExecution(result) {
    return this.append({
      type: 'exec',
      sessionId: result.sessionId,
      runId: result.runId,
      command: redactSecrets(result.command || '').text,
      cwd: result.cwd,
      status: result.status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      safety: result.safety || null,
      redaction: result.redaction || null,
      checkpointId: result.checkpointId || null,
      turnId: result.turnId || null,
      seq: result.seq ?? null,
      idempotencyKey: result.idempotencyKey || null,
      outputHash: outputHash(result),
    });
  }

  read({ sessionId = null, limit = 200 } = {}) {
    if (!fs.existsSync(this.logPath)) return [];
    const maxEntries = Math.max(1, Math.min(1000, Number(limit) || 200));
    const fd = fs.openSync(this.logPath, 'r');
    const entries = [];
    const chunkSize = 64 * 1024;
    let position = fs.fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    const addLine = (line) => {
      if (!line.length || entries.length >= maxEntries) return;
      try {
        const entry = JSON.parse(line.toString('utf8'));
        if (!sessionId || entry.sessionId === sessionId) entries.push(entry);
      } catch {
        // Skip partial/corrupt lines from an interrupted write.
      }
    };
    try {
      while (position > 0 && entries.length < maxEntries) {
        const size = Math.min(chunkSize, position);
        position -= size;
        const buffer = Buffer.alloc(size);
        fs.readSync(fd, buffer, 0, size, position);
        const combined = Buffer.concat([buffer, carry]);
        let end = combined.length;
        let start = combined.lastIndexOf(0x0a, end - 1);
        while (start >= 0 && entries.length < maxEntries) {
          addLine(combined.subarray(start + 1, end));
          end = start;
          start = combined.lastIndexOf(0x0a, end - 1);
        }
        carry = combined.subarray(0, end);
      }
      if (position === 0 && carry.length) addLine(carry);
    } finally {
      fs.closeSync(fd);
    }
    return entries;
  }

  /**
   * Audit failures never stop a command from running (the daemon stays fail-open),
   * but they must never be silent: they are counted, exposed through getHealth(),
   * and the first one, then every 10th, 100th and 1000th, is written to stderr.
   */
  recordFailure(error) {
    this.failures += 1;
    this.lastFailureAt = new Date().toISOString();
    const message = error && error.message ? String(error.message) : String(error);
    this.lastError = message.slice(0, 300);
    if (this.failures === 1 || this.failures === 10 || this.failures === 100 || this.failures % 1000 === 0) {
      this.logger(`[turtles] audit log write failed (${this.failures} so far): ${this.lastError}`);
    }
  }

  getHealth() {
    return { failures: this.failures, lastError: this.lastError, lastFailureAt: this.lastFailureAt };
  }

  exportPath() {
    return this.logPath;
  }
}
