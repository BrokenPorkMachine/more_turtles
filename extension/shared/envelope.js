// Structured Turtles protocol (v2).
//
// The original `turtle-cmd` markdown block is still supported. This layer adds
// explicit turn IDs, sequence numbers and idempotency keys so commands can be
// deduplicated, retried, and correlated with their results. It is plain JSON in
// a fenced block, which works in every chat UI that can render markdown.

export const PROTOCOL_VERSION = 2;
export const ENVELOPE_LANGUAGE = 'turtles-v2';
export const DONE_LANGUAGES = new Set(['turtle-done', 'turtles-done']);
export const ENVELOPE_TYPES = new Set(['cmd', 'result', 'done', 'error']);

export function makeId(prefix = 't') {
  let random;
  if (globalThis.crypto?.randomUUID) {
    random = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  } else {
    random = `${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
  }
  return `${prefix}-${random}`;
}

/**
 * @param {{
 *   cmd?: string,
 *   command?: string,
 *   reason?: string,
 *   cwd?: string | null,
 *   timeoutMs?: number | null,
 *   turnId?: string | null,
 *   seq?: number | null,
 *   idempotencyKey?: string | null,
 * }} [options]
 */
export function makeCommandEnvelope({
  cmd,
  command,
  reason = '',
  cwd = null,
  timeoutMs = null,
  turnId = null,
  seq = null,
  idempotencyKey = null,
} = {}) {
  const commandText = typeof cmd === 'string' ? cmd : (typeof command === 'string' ? command : '');
  if (!commandText.trim()) return null;
  return {
    v: PROTOCOL_VERSION,
    type: 'cmd',
    id: idempotencyKey || makeId('cmd'),
    turnId: turnId || makeId('turn'),
    seq: Number.isFinite(seq) ? seq : 1,
    ts: new Date().toISOString(),
    payload: {
      cmd: commandText.trim(),
      reason: typeof reason === 'string' ? reason : '',
      cwd: typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null,
      timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : null,
    },
  };
}

export function makeResultEnvelope(result = {}, opts = {}) {
  return {
    v: PROTOCOL_VERSION,
    type: 'result',
    id: opts.idempotencyKey || result.idempotencyKey || result.runId || makeId('res'),
    turnId: opts.turnId ?? result.turnId ?? null,
    seq: opts.seq ?? result.seq ?? null,
    ts: new Date().toISOString(),
    payload: {
      status: result.status || 'completed',
      exitCode: result.exitCode ?? null,
      cwd: result.cwd || null,
      stdout: result.stdout || '',
      stderr: result.stderr || '',
      error: result.error || null,
      durationMs: result.durationMs ?? 0,
      truncated: Boolean(result.truncated),
      checkpointId: result.checkpointId || null,
      redaction: result.redaction || null,
    },
  };
}

export function makeDoneEnvelope({ turnId = null, summary = '', ok = true } = {}) {
  return {
    v: PROTOCOL_VERSION,
    type: 'done',
    id: makeId('done'),
    turnId,
    seq: null,
    ts: new Date().toISOString(),
    payload: { ok: Boolean(ok), summary: summary || '' },
  };
}

export function validateEnvelope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.v !== PROTOCOL_VERSION || !ENVELOPE_TYPES.has(value.type)) return null;
  const payload = value.payload && typeof value.payload === 'object' && !Array.isArray(value.payload)
    ? value.payload
    : {};
  return {
    v: PROTOCOL_VERSION,
    type: value.type,
    id: typeof value.id === 'string' && value.id ? value.id.slice(0, 200) : makeId('msg'),
    turnId: typeof value.turnId === 'string' && value.turnId ? value.turnId : null,
    seq: Number.isFinite(value.seq) ? value.seq : null,
    ts: typeof value.ts === 'string' ? value.ts : null,
    payload,
  };
}

export function encodeEnvelope(envelope, language = ENVELOPE_LANGUAGE) {
  return [`\`\`\`${language}`, JSON.stringify(envelope), '```'].join('\n');
}

/**
 * Decodes `turtles-v2` JSON envelopes and `turtle-done` fences from markdown.
 */
export function decodeEnvelopes(text) {
  if (typeof text !== 'string') return [];
  const results = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\s*\n([\s\S]*?)```/g;
  let match;
  while ((match = fenceRegex.exec(text)) !== null) {
    const lang = (match[1] || '').toLowerCase().trim();
    const body = (match[2] || '').trim();
    if (DONE_LANGUAGES.has(lang)) {
      results.push({
        v: PROTOCOL_VERSION,
        type: 'done',
        id: makeId('done'),
        turnId: null,
        seq: null,
        ts: null,
        payload: { ok: true, summary: body },
      });
      continue;
    }
    if (lang !== ENVELOPE_LANGUAGE) continue;
    try {
      const parsed = validateEnvelope(JSON.parse(body));
      if (parsed) results.push(parsed);
    } catch {
      // Ignore malformed envelopes.
    }
  }
  return results;
}

export function isDoneSignal(text) {
  if (decodeEnvelopes(text).some((env) => env.type === 'done')) return true;
  if (typeof text !== 'string') return false;
  try {
    const parsed = validateEnvelope(JSON.parse(text.trim()));
    return parsed?.type === 'done';
  } catch {
    return false;
  }
}

/** Converts a `cmd` envelope into the command shape used by protocol.js. */
export function envelopeToCommand(envelope) {
  const validated = validateEnvelope(envelope);
  if (!validated || validated.type !== 'cmd') return null;
  const cmd = typeof validated.payload.cmd === 'string' ? validated.payload.cmd.trim() : '';
  if (!cmd) return null;
  return {
    cmd,
    reason: typeof validated.payload.reason === 'string' ? validated.payload.reason : '',
    cwd: typeof validated.payload.cwd === 'string' && validated.payload.cwd.trim()
      ? validated.payload.cwd.trim()
      : null,
    timeoutMs: Number.isFinite(validated.payload.timeoutMs) ? validated.payload.timeoutMs : null,
    turnId: validated.turnId,
    seq: validated.seq,
    idempotencyKey: validated.id,
  };
}
