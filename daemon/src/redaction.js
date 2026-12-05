// Secret redaction applied to command output before it is persisted or sent
// back to a chat UI. Patterns are intentionally conservative: false positives
// only hide text; false negatives leak secrets.

const REDACTED = '[REDACTED]';
const REDACTED_PRIVATE_KEY = '[REDACTED PRIVATE KEY]';

const PATTERNS = [
  {
    kind: 'private-key',
    regex: /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,
    replacement: REDACTED_PRIVATE_KEY,
  },
  {
    // A stream can end in the middle of a key. Treat the rest of the text as
    // key material rather than emitting an unterminated BEGIN block.
    kind: 'private-key',
    regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*$/g,
    replacement: REDACTED_PRIVATE_KEY,
  },
  { kind: 'aws-key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: '[REDACTED AWS KEY]' },
  {
    kind: 'github-token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: '[REDACTED GITHUB TOKEN]',
  },
  { kind: 'openai-key', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g, replacement: '[REDACTED API KEY]' },
  { kind: 'slack-token', regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[REDACTED SLACK TOKEN]' },
  {
    kind: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED JWT]',
  },
  {
    kind: 'bearer',
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: '$1[REDACTED]',
  },
];

// Match assignment keys in shell snippets, JSON objects and YAML mappings.
// Values are parsed separately so quotes, escapes and whitespace can be
// handled without brittle nested regular expressions.
const ASSIGNMENT_START_RE = /(?:^|(?<=[;&|{}[\s,(]))((?:export[ \t]+)?)((?:--)?(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[A-Za-z_][A-Za-z0-9_.-]*))([ \t]*[:=][ \t]*)/gim;
const SECRET_KEY_RE = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

function isSensitiveKey(key) {
  let normalized = key;
  if (
    normalized.length >= 2
    && ((normalized[0] === '"' && normalized.at(-1) === '"')
      || (normalized[0] === "'" && normalized.at(-1) === "'"))
  ) {
    normalized = normalized.slice(1, -1);
  }
  normalized = normalized.replace(/^--/, '');
  return SECRET_KEY_RE.test(normalized);
}

function isShellValueDelimiter(char) {
  return !char || /[\s;|&<>]/.test(char);
}

// Shell words can concatenate quoted and unquoted segments. Consume the whole
// word so a quote or escaped space cannot leave part of a credential behind.
function parseShellValue(text, start) {
  // Specific token patterns use markers containing spaces. Keep the whole
  // marker together so the generic assignment pass leaves it idempotent.
  if (text.startsWith('[REDACTED', start)) {
    const markerEnd = text.indexOf(']', start);
    if (markerEnd >= 0) {
      return { end: markerEnd + 1, closed: true, escaped: false, quote: null };
    }
  }

  let quote = null;
  let escaped = false;
  let index = start;

  while (index < text.length) {
    const char = text[index];
    if (quote) {
      if (escaped) {
        escaped = false;
        index += 1;
        continue;
      }
      if (char === '\\') {
        escaped = true;
        index += 1;
        continue;
      }
      if (char === quote) {
        // YAML-style doubled quotes and shell-adjacent quoted segments are
        // both part of the same logical value for redaction purposes.
        if (text[index + 1] === quote) {
          index += 2;
          continue;
        }
        // Common shell spelling for a single quote inside a single-quoted
        // value: 'value'\''continuation'.
        if (quote === "'" && text.slice(index + 1, index + 4) === "\\''") {
          index += 3;
          continue;
        }
        quote = null;
        index += 1;
        continue;
      }
      index += 1;
      continue;
    }

    if (escaped) {
      escaped = false;
      index += 1;
      continue;
    }
    if (isShellValueDelimiter(char)) break;
    if (char === '\\') {
      escaped = true;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      index += 1;
      continue;
    }
    index += 1;
  }

  return {
    end: index,
    closed: quote === null,
    escaped,
    quote: text[start] === '"' || text[start] === "'" ? text[start] : null,
  };
}

function parseStructuredValue(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") {
    let end = start;
    while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1;
    return { end, closed: true, escaped: false, quote: null };
  }

  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char !== quote) continue;
    if (text[index + 1] === quote) {
      index += 1;
      continue;
    }
    return { end: index + 1, closed: true, escaped: false, quote };
  }

  return { end: text.length, closed: false, escaped, quote };
}

function parseAssignmentValue(text, start, separator) {
  return separator.includes('=')
    ? parseShellValue(text, start)
    : parseStructuredValue(text, start);
}

function scanSecretAssignments(text, visit) {
  ASSIGNMENT_START_RE.lastIndex = 0;
  try {
    for (;;) {
      const match = ASSIGNMENT_START_RE.exec(text);
      if (!match) break;
      if (!isSensitiveKey(match[2])) {
        // Guarantee forward progress even if a future edit to
        // ASSIGNMENT_START_RE allows a zero-length match.
        const matchEnd = match.index + match[0].length;
        if (ASSIGNMENT_START_RE.lastIndex <= matchEnd) ASSIGNMENT_START_RE.lastIndex = matchEnd + (match[0].length ? 0 : 1);
        continue;
      }

      const valueStart = match.index + match[0].length;
      const value = parseAssignmentValue(text, valueStart, match[3]);
      const assignment = {
        ...value,
        start: match.index,
        valueStart,
        value: text.slice(valueStart, value.end),
      };
      if (visit(assignment) === false) break;
      ASSIGNMENT_START_RE.lastIndex = Math.max(value.end, valueStart);
    }
  } finally {
    ASSIGNMENT_START_RE.lastIndex = 0;
  }
}

function isRedactedValue(value) {
  let inner = value;
  if (
    inner.length >= 2
    && ((inner[0] === '"' && inner.at(-1) === '"')
      || (inner[0] === "'" && inner.at(-1) === "'"))
  ) {
    inner = inner.slice(1, -1);
  }
  return /^\[REDACTED(?: [A-Z]+)*\]$/.test(inner.trim());
}

function redactAssignments(text) {
  let output = '';
  let cursor = 0;
  let changed = false;

  scanSecretAssignments(text, (assignment) => {
    if (assignment.end <= assignment.valueStart || isRedactedValue(assignment.value)) return;
    output += text.slice(cursor, assignment.valueStart);
    output += assignment.quote
      ? `${assignment.quote}${REDACTED}${assignment.quote}`
      : REDACTED;
    cursor = assignment.end;
    changed = true;
  });

  if (!changed) return text;
  output += text.slice(cursor);
  return output;
}

function unterminatedSecretQuote(text) {
  let quote = null;
  scanSecretAssignments(text, (assignment) => {
    if (!assignment.quote || assignment.closed) return;
    quote = assignment.quote;
    return false;
  });
  return quote;
}

function hasMultilineSecretWithoutTrailingNewline(text) {
  let blocked = false;
  scanSecretAssignments(text, (assignment) => {
    if (!assignment.quote || !assignment.value.includes('\n')) return;
    if (text.indexOf('\n', assignment.end) < 0) blocked = true;
  });
  return blocked;
}

export function redactSecrets(text) {
  if (typeof text !== 'string' || !text) {
    return { text: text || '', redacted: false, kinds: [] };
  }
  let output = text;
  const kinds = new Set();
  for (const pattern of PATTERNS) {
    pattern.regex.lastIndex = 0;
    const previous = output;
    output = output.replace(pattern.regex, pattern.replacement);
    if (output !== previous) kinds.add(pattern.kind);
    pattern.regex.lastIndex = 0;
  }

  const assignmentRedacted = redactAssignments(output);
  if (assignmentRedacted !== output) kinds.add('secret-assignment');
  output = assignmentRedacted;
  return { text: output, redacted: output !== text, kinds: [...kinds] };
}

// Redaction for live output streams. Complete lines are redacted before they
// are emitted; incomplete lines and open constructs are held so a secret split
// across chunks is never partially redacted. Private-key blocks are held until
// their END line. Buffers are bounded so a command emitting one enormous line
// cannot grow the daemon without limit.
const KEY_END_RE = /-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
const KEY_MARKER_RE = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;
const KEY_BEGIN_MARKERS = [
  '-----BEGIN PRIVATE KEY-----',
  '-----BEGIN RSA PRIVATE KEY-----',
  '-----BEGIN EC PRIVATE KEY-----',
  '-----BEGIN DSA PRIVATE KEY-----',
  '-----BEGIN OPENSSH PRIVATE KEY-----',
  '-----BEGIN PGP PRIVATE KEY-----',
  '-----BEGIN ENCRYPTED PRIVATE KEY-----',
  '-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----',
];
const MAX_STREAM_PENDING_CHARS = 64 * 1024;
const KEY_MARKER_TAIL_CHARS = 128;
const TRAILING_SECRET_PREFIX_RES = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{0,15}(?![\s\S])/,
  /\bgh[pousr]_[A-Za-z0-9_]{0,}(?![\s\S])/,
  /\bgithub_pat_[A-Za-z0-9_]{0,}(?![\s\S])/,
  /\bsk-[A-Za-z0-9_-]{0,}(?![\s\S])/,
  /\bxox[baprs]-[A-Za-z0-9-]{0,}(?![\s\S])/,
  /\beyJ[A-Za-z0-9_-]{0,}(?:\.[A-Za-z0-9_-]{0,}){0,2}(?![\s\S])/,
  /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{0,}(?![\s\S])/i,
];

function combineRedactions(results) {
  return {
    text: results.map((result) => result.text).join(''),
    redacted: results.some((result) => result.redacted),
    kinds: [...new Set(results.flatMap((result) => result.kinds))],
  };
}

function findOpenPrivateKey(text) {
  KEY_MARKER_RE.lastIndex = 0;
  let open = null;
  try {
    for (;;) {
      const match = KEY_MARKER_RE.exec(text);
      if (!match) break;
      if (match[0].startsWith('-----BEGIN')) {
        open = { index: match.index, length: match[0].length };
      } else {
        open = null;
      }
    }
  } finally {
    KEY_MARKER_RE.lastIndex = 0;
  }
  return open;
}

function partialPrivateKeyStart(text) {
  const tail = text.slice(-KEY_MARKER_TAIL_CHARS);
  let earliest = null;
  // Labels are deliberately extensible. Once the literal BEGIN token is
  // visible, retain the whole suffix rather than guessing which label follows.
  const beginIndex = tail.lastIndexOf('-----BEGIN');
  if (beginIndex >= 0) earliest = text.length - tail.length + beginIndex;
  for (const marker of KEY_BEGIN_MARKERS) {
    const maxLength = Math.min(marker.length, tail.length);
    for (let length = 1; length <= maxLength; length += 1) {
      if (!tail.endsWith(marker.slice(0, length))) continue;
      const start = text.length - length;
      if (earliest === null || start < earliest) earliest = start;
    }
  }
  return earliest;
}

// Return the earliest unfinished credential that reaches the end of pending
// text. An overflow may emit only the prefix before this point; keeping or
// suppressing the suffix prevents two emitted chunks from reconstructing it.
function trailingSecretStart(text) {
  let earliest = partialPrivateKeyStart(text);
  const openKey = findOpenPrivateKey(text);
  if (openKey && (earliest === null || openKey.index < earliest)) earliest = openKey.index;

  scanSecretAssignments(text, (assignment) => {
    if (assignment.end !== text.length || assignment.end < assignment.valueStart) return;
    if (earliest === null || assignment.start < earliest) earliest = assignment.start;
  });

  for (const regex of TRAILING_SECRET_PREFIX_RES) {
    const match = regex.exec(text);
    if (match && (earliest === null || match.index < earliest)) earliest = match.index;
  }
  return earliest;
}

export class StreamRedactor {
  constructor(maxPendingChars = MAX_STREAM_PENDING_CHARS) {
    const configured = Number(maxPendingChars);
    this.maxPendingChars = Number.isFinite(configured)
      ? Math.max(16, Math.floor(configured))
      : MAX_STREAM_PENDING_CHARS;
    this.pending = '';
    this.inKey = false;
    this.keySuppressed = false;
    this.keyTail = '';
    this.discardLine = false;
    this.discardQuote = null;
    this.discardEscaped = false;
    this.discardTail = '';
  }

  _empty() {
    return { text: '', redacted: false, kinds: [] };
  }

  _keyResult() {
    return { text: REDACTED_PRIVATE_KEY, redacted: true, kinds: ['private-key'] };
  }

  _redact(text) {
    if (!text) return this._empty();
    return redactSecrets(text);
  }

  _emitKeyMarker(emitted) {
    if (this.keySuppressed) return;
    emitted.push(this._keyResult());
    this.keySuppressed = true;
  }

  _discardKey(text) {
    const combined = this.keyTail + text;
    KEY_END_RE.lastIndex = 0;
    const match = KEY_END_RE.exec(combined);
    if (!match) {
      this.keyTail = combined.slice(-KEY_MARKER_TAIL_CHARS);
      return '';
    }
    this.inKey = false;
    this.keySuppressed = false;
    this.keyTail = '';
    return combined.slice(match.index + match[0].length);
  }

  _discardUnsafe(text, emitted) {
    let index = 0;
    if (this.discardQuote) {
      while (index < text.length) {
        const char = text[index];
        if (this.discardEscaped) {
          this.discardEscaped = false;
          index += 1;
          continue;
        }
        if (char === '\\') {
          this.discardEscaped = true;
          index += 1;
          continue;
        }
        if (char === this.discardQuote) {
          this.discardQuote = null;
          this.discardLine = true;
          index += 1;
          break;
        }
        index += 1;
      }
      if (index >= text.length) return '';
    }

    const newline = text.indexOf('\n', index);
    const end = newline < 0 ? text.length : newline;
    const segment = text.slice(index, end);
    const combined = this.discardTail + segment;
    const openKey = findOpenPrivateKey(combined);
    if (openKey) {
      // A key marker was split by the overflow boundary. Suppress its body as
      // key material, but continue discarding the current line afterwards.
      this._emitKeyMarker(emitted);
      this.inKey = true;
      this.keyTail = '';
      const markerEnd = openKey.index + openKey.length;
      const consumedFromSegment = Math.max(0, markerEnd - this.discardTail.length);
      this.discardTail = '';
      return segment.slice(consumedFromSegment) + text.slice(end);
    }

    this.discardTail = combined.slice(-KEY_MARKER_TAIL_CHARS);
    if (newline < 0) return '';
    emitted.push({ text: '\n', redacted: false, kinds: [] });
    this.discardLine = false;
    this.discardTail = '';
    return text.slice(newline + 1);
  }

  push(text) {
    if (typeof text !== 'string' || !text) return this._empty();
    const emitted = [];
    let input = text;

    for (;;) {
      if (this.inKey && this.keySuppressed) {
        input = this._discardKey(input);
        if (!input) break;
      }

      if (this.discardLine || this.discardQuote) {
        input = this._discardUnsafe(input, emitted);
        if (!input) break;
        if (this.inKey && this.keySuppressed) continue;
      }

      if (this.inKey) {
        this.pending += input;
        input = '';
        KEY_END_RE.lastIndex = 0;
        const end = KEY_END_RE.exec(this.pending);
        if (end) {
          const newline = this.pending.indexOf('\n', end.index + end[0].length);
          if (newline >= 0) {
            const complete = this.pending.slice(0, newline + 1);
            this.pending = this.pending.slice(newline + 1);
            emitted.push(this._redact(complete));
            this.inKey = false;
            this.keySuppressed = false;
            this.keyTail = '';
            continue;
          }
        }

        if (this.pending.length > this.maxPendingChars) {
          this._emitKeyMarker(emitted);
          const buffered = this.pending;
          this.pending = '';
          input = buffered;
          continue;
        }
        break;
      }

      this.pending += input;
      input = '';

      // Drain all complete lines together. This lets a quoted value or private
      // key span lines without emitting the first line prematurely.
      if (
        this.pending.includes('\n')
        && !unterminatedSecretQuote(this.pending)
        && !hasMultilineSecretWithoutTrailingNewline(this.pending)
      ) {
        const newline = this.pending.lastIndexOf('\n');
        const complete = this.pending.slice(0, newline + 1);
        this.pending = this.pending.slice(newline + 1);
        if (findOpenPrivateKey(complete)) {
          this.inKey = true;
          this.keySuppressed = false;
          this.keyTail = '';
          this.pending = complete + this.pending;
          continue;
        }
        emitted.push(this._redact(complete));
        continue;
      }

      if (this.pending.length <= this.maxPendingChars) break;

      const buffered = this.pending;
      const secretStart = trailingSecretStart(buffered);
      if (secretStart !== null && buffered.length - secretStart <= this.maxPendingChars) {
        emitted.push(this._redact(buffered.slice(0, secretStart)));
        this.pending = buffered.slice(secretStart);
        break;
      }

      this.pending = '';
      if (findOpenPrivateKey(buffered)) {
        this._emitKeyMarker(emitted);
        this.inKey = true;
        this.keyTail = '';
        input = buffered;
      } else {
        emitted.push({ text: REDACTED, redacted: true, kinds: ['secret-assignment'] });
        const quote = unterminatedSecretQuote(buffered);
        if (quote) {
          let escaped = false;
          for (let index = buffered.length - 1; index >= 0 && buffered[index] === '\\'; index -= 1) {
            escaped = !escaped;
          }
          this.discardQuote = quote;
          this.discardEscaped = escaped;
        } else {
          this.discardLine = true;
          this.discardTail = buffered.slice(-KEY_MARKER_TAIL_CHARS);
        }
        // The buffered text has already been suppressed. Feeding it through
        // the quote scanner again would mistake its opening quote for a close.
        input = '';
      }
    }

    return combineRedactions(emitted);
  }

  flush() {
    const emitted = [];
    if (this.inKey) {
      if (!this.keySuppressed) emitted.push(this._redact(this.pending));
    } else if (this.pending) {
      emitted.push(this._redact(this.pending));
    }
    this.pending = '';
    this.inKey = false;
    this.keySuppressed = false;
    this.keyTail = '';
    this.discardLine = false;
    this.discardQuote = null;
    this.discardEscaped = false;
    this.discardTail = '';
    return combineRedactions(emitted);
  }
}

/**
 * Redact a result before it is persisted or returned. Callers that need to
 * limit output size may pass `{ truncate }`; the callback receives redacted
 * stdout/stderr and must return `{ text, truncated }`. Redaction metadata is
 * retained even when truncation removes the evidence, and the truncated text
 * is redacted once more defensively.
 *
 * @param {{ truncate?: (text: string) => { text: string, truncated: boolean } }} [options]
 */
export function redactResult(result, options = {}) {
  const { truncate } = options;
  const redactField = (value, allowTruncation) => {
    const redacted = redactSecrets(value || '');
    if (!allowTruncation || typeof truncate !== 'function') {
      return { ...redacted, truncated: false };
    }
    const limited = truncate(redacted.text);
    const final = redactSecrets(limited?.text || '');
    return {
      text: final.text,
      redacted: redacted.redacted || final.redacted,
      kinds: [...new Set([...redacted.kinds, ...final.kinds])],
      truncated: Boolean(limited?.truncated),
    };
  };

  const stdout = redactField(result.stdout, true);
  const stderr = redactField(result.stderr, true);
  const error = redactField(result.error, false);
  const kinds = [...new Set([...stdout.kinds, ...stderr.kinds, ...error.kinds])];
  const output = {
    ...result,
    stdout: stdout.text,
    stderr: stderr.text,
    error: error.text || undefined,
    redaction: {
      redacted: stdout.redacted || stderr.redacted || error.redacted,
      kinds,
    },
  };
  if (typeof truncate === 'function') {
    output.truncated = stdout.truncated || stderr.truncated;
  }
  return output;
}
