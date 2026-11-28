import { decodeEnvelopes, envelopeToCommand, isDoneSignal as decodeDoneSignal } from './envelope.js';

export const COMMAND_LANGUAGES = new Set(['turtle-cmd', 'turtles-exec', 'turtle-tool']);
export { isDoneSignal } from './envelope.js';

export function buildAgentSystemPrompt(env = {}) {
  const platform = env.platform || 'unknown';
  const shell = env.shell || (platform === 'win32' ? 'cmd.exe' : platform === 'linux' ? '/bin/bash' : '/bin/zsh');
  const cwd = env.cwd || '(unknown)';
  const workspaceNote = env.workspaceRoot
    ? `\n- Workspace Root: ${env.workspaceRoot} (do not leave this directory without explicit human authorization)`
    : '';

  return [
    'You have access to the user\'s local terminal via the Turtles Terminal Bridge.',
    'You are the assistant operating this interface: issue `turtle-cmd` commands directly, then stop and wait.',
    'Turtles executes each command and automatically returns its `turtle-result`; do not ask the user to operate Turtles for you.',
    'No connector, MCP, plugin or tool discovery/setup is needed. The human intervenes only for authorization, direction or exceptional recovery.',
    '',
    'Current environment:',
    `- Platform: ${platform}`,
    `- Shell: ${shell}`,
    `- Working Directory: ${cwd}${workspaceNote}`,
    '',
    'To execute a command, output ONE fenced code block tagged `turtle-cmd` containing valid JSON:',
    '```turtle-cmd',
    '{"cmd": "ls -la", "reason": "Inspect workspace files"}',
    '```',
    '',
    'Required JSON fields: "cmd" (shell command) and "reason" (short explanation).',
    'Optional JSON fields:',
    '- "cwd": relative or absolute working directory (directory changes via `cd` persist automatically across steps)',
    '- "timeoutMs": timeout in milliseconds (default 60000, max 600000)',
    '- "turnId": a stable ID for this task; echo it on every command in the same task',
    '- "seq": monotonically increasing step number within the turn',
    '- "idempotencyKey": unique key for this step so retries never run it twice',
    '',
    'Agent rules:',
    '1. Emit at most ONE `turtle-cmd` block per response, then stop and wait for the `turtle-result` reply.',
    '   The fenced block is REQUIRED — do not output the JSON as bare text or wrapped in prose.',
    '2. Prefer non-interactive flags (e.g., `-y`, `--yes`, `PAGER=cat`) and inspect files before modifying them.',
    '   Use literal executable names such as `node`, `npm` and `go`; standard toolchain paths are provided. Computed command names and inline non-shell interpreter code fail closed for safety.',
    '3. If a command fails or is denied, read stderr/reason and adapt your plan.',
    '4. When the task is finished or you need user clarification, reply with a `turtle-done` block:',
    '```turtle-done',
    '{"ok": true, "summary": "What was accomplished"}',
    '```',
    `5. Stay within the ${Number(env.maxTurns) || 20}-turn budget; each command counts as one turn.`,
    '6. After emitting a command block, STOP. Do not continue the response.',
  ].join('\n');
}

export function parseCommandPayload(rawText) {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Allow JSON object directly
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      const cmd = typeof obj.cmd === 'string'
        ? obj.cmd
        : (typeof obj.command === 'string' ? obj.command : null);
      if (!cmd || !cmd.trim()) return null;
      return {
        cmd: cmd.trim(),
        cwd: typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : null,
        timeoutMs: typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs) ? obj.timeoutMs : null,
        reason: typeof obj.reason === 'string' ? obj.reason.trim() : '',
        turnId: typeof obj.turnId === 'string' && obj.turnId.trim() ? obj.turnId.trim().slice(0, 200) : null,
        seq: typeof obj.seq === 'number' && Number.isFinite(obj.seq) ? obj.seq : null,
        idempotencyKey: typeof obj.idempotencyKey === 'string' && obj.idempotencyKey.trim()
          ? obj.idempotencyKey.trim().slice(0, 200)
          : null,
      };
    } catch {
      return null;
    }
  }

  return null;
}

// A bare JSON object is only treated as a command when it carries at least one
// Turtles-specific field alongside `cmd`. This prevents ordinary JSON snippets
// (config files, API examples) from being executed by accident.
const BARE_JSON_MARKERS = new Set([
  'reason', 'cwd', 'timeoutMs', 'turnId', 'seq', 'idempotencyKey',
]);

/**
 * Stable identity for a command, independent of where it appears in the DOM.
 * Used to prevent the same command being dispatched twice when a chat UI
 * re-renders and its message keys change after an inline card is inserted.
 */
export function commandIdentity(cmd) {
  return `${cmd.cmd || ''}|${cmd.idempotencyKey || ''}`;
}

/** Normalizes the correlation fields shared by requests and daemon results. */
export function commandCorrelation(command = {}, idempotencyKey = null) {
  const turnId = typeof command.turnId === 'string' && command.turnId.trim()
    ? command.turnId.trim().slice(0, 200)
    : null;
  return {
    turnId,
    seq: typeof command.seq === 'number' && Number.isFinite(command.seq) ? command.seq : null,
    idempotencyKey: typeof idempotencyKey === 'string' && idempotencyKey.trim()
      ? idempotencyKey.trim().slice(0, 200)
      : (typeof command.idempotencyKey === 'string' && command.idempotencyKey.trim()
        ? command.idempotencyKey.trim().slice(0, 200)
        : null),
  };
}

/**
 * A result is deliverable only when every correlation field matches the exact
 * request. Missing fields are treated as mismatches rather than filled in from
 * current UI state, which is how stale results used to masquerade as new ones.
 */
export function resultMatchesCommand(result, command = {}, idempotencyKey = null, sessionId = null) {
  if (!result || typeof result !== 'object') return false;
  const expected = commandCorrelation(command, idempotencyKey);
  if ((result.turnId ?? null) !== expected.turnId) return false;
  if ((result.seq ?? null) !== expected.seq) return false;
  if ((result.idempotencyKey ?? null) !== expected.idempotencyKey) return false;
  if (sessionId && result.sessionId !== sessionId) return false;
  return true;
}

/**
 * Finds JSON command objects in plain chat text (not just fenced code blocks).
 * Some models ignore the fencing instruction and emit the payload directly.
 *
 * Uses a brace-balanced scanner that respects quoted strings, so JSON nested
 * inside strings or surrounding prose is handled correctly.
 */
export function extractBareJsonCommands(text) {
  if (typeof text !== 'string' || !text.includes('{')) return [];
  const results = [];
  const seen = new Set();

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== '{') continue;

    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = i; j < text.length; j += 1) {
      const ch = text[j];
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (ch === '\\') { escaped = true; continue; }
        if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = j; break; }
      }
    }
    if (end === -1) continue;

    const candidate = text.slice(i, end + 1);
    i = end;

    let obj;
    try { obj = JSON.parse(candidate); } catch { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;

    // Bare v2 envelope.
    if (obj.v === 2 && obj.type !== 'done' && obj.type !== 'result') {
      const fromEnvelope = envelopeToCommand(obj);
      if (fromEnvelope && !seen.has(commandIdentity(fromEnvelope))) {
        seen.add(commandIdentity(fromEnvelope));
        results.push(fromEnvelope);
      }
      continue;
    }

    if (!Object.keys(obj).some((key) => BARE_JSON_MARKERS.has(key))) continue;
    const parsed = parseCommandPayload(candidate);
    if (!parsed || seen.has(commandIdentity(parsed))) continue;
    seen.add(commandIdentity(parsed));
    results.push(parsed);
  }

  return results;
}

/**
 * Extracts turtle-cmd blocks from raw markdown text.
 */
export function extractCommandsFromMarkdown(markdown) {
  if (typeof markdown !== 'string') return [];
  const results = [];
  for (const envelope of decodeEnvelopes(markdown)) {
    const command = envelopeToCommand(envelope);
    if (command) results.push(command);
  }
  const fenceRegex = /```([a-zA-Z0-9_-]*)\s*\n([\s\S]*?)```/g;
  let match;
  while ((match = fenceRegex.exec(markdown)) !== null) {
    const lang = (match[1] || '').toLowerCase().trim();
    const body = match[2] || '';
    const parsed = parseCommandPayload(body);
    if (!parsed) continue;
    const hasTurtleShape = Boolean(parsed.reason || parsed.cwd || parsed.timeoutMs !== null);
    if (COMMAND_LANGUAGES.has(lang) || hasTurtleShape) {
      results.push({ lang: lang || 'json', ...parsed });
    }
  }
  for (const bare of extractBareJsonCommands(markdown)) {
    if (results.some((r) => commandIdentity(r) === commandIdentity(bare))) continue;
    results.push({ lang: 'json', ...bare });
  }

  return results;
}

/**
 * Extracts turtle-cmd payloads from rendered <pre> elements inside a ChatGPT assistant message DOM node.
 */
export function extractCommandsFromMessageDom(messageEl) {
  if (!messageEl) return [];
  const preNodes = Array.from(messageEl.querySelectorAll('pre'));
  const commands = [];

  for (let i = 0; i < preNodes.length; i += 1) {
    const pre = preNodes[i];
    const codeEl = pre.querySelector('code');
    const rawCode = (codeEl ? codeEl.textContent : pre.textContent) || '';

    // ChatGPT's code-block header can live on <code>, <pre>, an ancestor, or a
    // header span. Check all of them before falling back to the JSON shape.
    const langSources = [
      codeEl?.className,
      pre.className,
      pre.parentElement?.className,
      codeEl?.getAttribute('data-language'),
      pre.getAttribute('data-language'),
      pre.parentElement?.getAttribute('data-language'),
      pre.querySelector('[data-testid="code-language"]')?.textContent,
      pre.querySelector('header')?.textContent,
    ];
    let detectedLang = '';
    for (const source of langSources) {
      if (typeof source !== 'string') continue;
      const explicit = source.toLowerCase().trim();
      if (COMMAND_LANGUAGES.has(explicit)) {
        detectedLang = explicit;
        break;
      }
      const match = source.match(/language-([a-zA-Z0-9_-]+)/i);
      if (match && COMMAND_LANGUAGES.has(match[1].toLowerCase())) {
        detectedLang = match[1].toLowerCase();
        break;
      }
    }

    for (const envelope of decodeEnvelopes(rawCode)) {
      const fromEnvelope = envelopeToCommand(envelope);
      if (fromEnvelope) {
        commands.push({ index: i, lang: 'turtles-v2', preEl: pre, ...fromEnvelope });
      }
    }

    const parsed = parseCommandPayload(rawCode);
    if (parsed) {
      // Untagged JSON is only treated as a command when it carries a Turtles
      // marker field, so ordinary JSON snippets containing "cmd" are not executed.
      const hasTurtleTag = Boolean(detectedLang);
      const hasTurtleShape = Boolean(parsed.reason || parsed.cwd || parsed.timeoutMs !== null);
      if (hasTurtleTag || hasTurtleShape) {
        commands.push({
          index: i,
          lang: detectedLang || 'json',
          preEl: pre,
          ...parsed,
        });
      }
    }
  }

  // Fallback: some models emit the JSON directly instead of in a code block.
  // Only accept objects carrying Turtles marker fields (see above).
  const bareCommands = extractBareJsonCommands(messageEl.textContent || '');
  for (const bare of bareCommands) {
    if (commands.some((c) => commandIdentity(c) === commandIdentity(bare))) continue;
    commands.push({
      index: `json-${commands.length}`,
      lang: 'json',
      preEl: null,
      anchorEl: messageEl,
      ...bare,
    });
  }

  return commands;
}

export function formatToolResult(result) {
  const status = result.status || 'completed';
  // Command output may itself contain fenced markdown. Use a fence longer than
  // any backtick run in the payload so the result block can't be broken out of.
  const payload = [result.stdout, result.stderr, result.error]
    .filter(Boolean)
    .join('\n');
  let longestRun = 0;
  for (const run of payload.match(/`+/g) || []) {
    longestRun = Math.max(longestRun, run.length);
  }
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  const lines = [
    `${fence}turtle-result`,
    `status: ${status}`,
    `exit_code: ${result.exitCode ?? (status === 'denied' ? 1 : 0)}`,
    `cwd: ${result.cwd || '(unknown)'}`,
    `duration_ms: ${result.durationMs ?? 0}`,
  ];

  if (result.turnId) lines.push(`turn_id: ${result.turnId}`);
  if (result.seq !== null && result.seq !== undefined) lines.push(`seq: ${result.seq}`);
  if (result.idempotencyKey) lines.push(`idempotency_key: ${result.idempotencyKey}`);
  if (result.checkpointId) lines.push(`checkpoint_id: ${result.checkpointId}`);
  if (result.redaction?.redacted) {
    lines.push(`redacted: ${result.redaction.kinds.join(', ') || 'true'}`);
  }
  if (result.truncated) {
    lines.push('truncated: true');
  }
  if (result.error && !result.stderr) {
    lines.push(`error: ${result.error}`);
  }
  if (result.stdout) {
    lines.push('--- stdout ---');
    lines.push(result.stdout.replace(/\s+$/, ''));
  }
  if (result.stderr) {
    lines.push('--- stderr ---');
    lines.push(result.stderr.replace(/\s+$/, ''));
  }
  if (!result.stdout && !result.stderr && !result.error) {
    lines.push('--- stdout ---');
    lines.push('(no output)');
  }
  lines.push(fence);
  return lines.join('\n');
}

export function hashString(str) {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}
