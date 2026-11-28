import { decodeEnvelopes, envelopeToCommand } from './envelope.js';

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
 * Accepts one bare command object only when it is the entire trimmed reply.
 * Prose, multiple objects, and fenced examples are never execution candidates.
 * Legacy objects need a non-empty reason so ordinary JSON with a `cmd` field
 * cannot run accidentally; structured v2 envelopes carry their own `type`.
 */
export function extractBareJsonCommands(text) {
  if (typeof text !== 'string') return [];
  // A Markdown fence means this is not a bare JSON reply. Include longer
  // backtick fences and tilde fences so none can leak into the fallback.
  if (/(?:^|[\r\n]) {0,3}(?:`{3,}|~{3,})/.test(text)) return [];

  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return [];

  let obj;
  try { obj = JSON.parse(trimmed); } catch { return []; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];

  if (obj.v === 2) {
    const command = envelopeToCommand(obj);
    return command ? [command] : [];
  }

  if (typeof obj.reason !== 'string' || !obj.reason.trim()) return [];
  const parsed = parseCommandPayload(trimmed);
  return parsed ? [parsed] : [];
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
    if (!COMMAND_LANGUAGES.has(lang)) continue;
    const parsed = parseCommandPayload(body);
    if (!parsed) continue;
    results.push({ lang, ...parsed });
  }
  for (const bare of extractBareJsonCommands(markdown)) {
    if (results.some((r) => commandIdentity(r) === commandIdentity(bare))) continue;
    results.push({ lang: 'json', ...bare });
  }

  return results;
}

function detectTurtleLanguage(sources) {
  for (const source of sources) {
    if (typeof source !== 'string') continue;
    const explicit = source.toLowerCase().trim();
    if (COMMAND_LANGUAGES.has(explicit)) return explicit;
    const match = source.match(/language-([a-zA-Z0-9_-]+)/i);
    if (match && COMMAND_LANGUAGES.has(match[1].toLowerCase())) {
      return match[1].toLowerCase();
    }
  }
  return '';
}

/**
 * @typedef {object} RenderedCodeBlock
 * @property {number} index
 * @property {HTMLElement} preEl
 * @property {HTMLElement} [anchorEl]
 * @property {string} rawCode
 * @property {Array<string | null | undefined>} langSources
 */

/** @param {Element} messageEl @returns {RenderedCodeBlock[]} */
function renderedCodeBlocks(messageEl) {
  const preNodes = Array.from(messageEl.querySelectorAll('pre'));
  const blocks = /** @type {RenderedCodeBlock[]} */ (preNodes.map((pre, index) => {
    const codeEl = pre.querySelector('code');
    return {
      index,
      preEl: pre,
      rawCode: (codeEl ? codeEl.textContent : pre.textContent) || '',
      // ChatGPT's code-block header can live on <code>, <pre>, an ancestor, or a
      // header span. Check all of them before falling back to the JSON shape.
      langSources: [
        codeEl?.className,
        pre.className,
        pre.parentElement?.className,
        codeEl?.getAttribute('data-language'),
        pre.getAttribute('data-language'),
        pre.parentElement?.getAttribute('data-language'),
        pre.querySelector('[data-testid="code-language"]')?.textContent,
        pre.querySelector('header')?.textContent,
      ],
    };
  }));

  // Current ChatGPT renders code with CodeMirror 6 instead of <pre><code>.
  // Keep the editor as the card anchor because its DOM can be virtualized and
  // re-rendered while a command is running.
  const editors = Array.from(messageEl.querySelectorAll('.cm-editor'));
  for (let i = 0; i < editors.length; i += 1) {
    const editor = /** @type {HTMLElement} */ (editors[i]);
    // Some themes retain a <pre> wrapper around CodeMirror. Do not execute the
    // same rendered block twice when both representations are present.
    if (preNodes.some((pre) => pre === editor
      || pre.contains?.(editor)
      || editor.closest?.('pre') === pre)) continue;
    const content = editor.querySelector('.cm-content[data-language]');
    if (!content) continue;
    const rawCode = Array.from(content.querySelectorAll('.cm-line'))
      .map((line) => (line.textContent || '').replace(/\u200B/g, ''))
      .join('\n');
    blocks.push({
      index: preNodes.length + i,
      preEl: editor,
      anchorEl: editor,
      rawCode,
      langSources: [
        content.getAttribute('data-language'),
        content.className,
        editor.getAttribute('data-language'),
        editor.className,
      ],
    });
  }
  // Some current ChatGPT themes use a custom code wrapper with an inner <code>
  // or data-composer-markdown node instead of <pre> or CodeMirror. Parse that
  // node directly so headers and copy controls cannot leak into the JSON.
  const codeNodes = [
    'code', '[data-composer-markdown]', '[data-testid^="code-block"]', '[data-code-block]',
  ].flatMap((selector) => Array.from(messageEl.querySelectorAll(selector)));
  for (let i = 0; i < codeNodes.length; i += 1) {
    const code = /** @type {HTMLElement} */ (codeNodes[i]);
    if (preNodes.some((pre) => pre === code || pre.contains?.(code))
      || editors.some((editor) => editor === code || editor.contains?.(code))) continue;
    const rawCode = (code.textContent || '').replace(/[\u200B-\u200D\u00AD\uFEFF]/g, '');
    if (!rawCode.trim()) continue;
    const langSources = [];
    for (let node = code, depth = 0; node && depth < 4; node = node.parentElement, depth += 1) {
      langSources.push(node.getAttribute?.('data-language'), node.className);
      langSources.push(node.querySelector?.('header')?.textContent);
    }
    blocks.push({
      index: preNodes.length + editors.length + i,
      preEl: code,
      anchorEl: code,
      rawCode,
      langSources,
    });
  }
  return blocks;
}

/**
 * Extracts turtle-cmd payloads from rendered code blocks inside a ChatGPT
 * assistant message DOM node, including CodeMirror 6 editors.
 */
export function extractCommandsFromMessageDom(messageEl) {
  if (!messageEl) return [];
  const commands = [];
  const identities = new Set();
  const addCommand = (command) => {
    const identity = commandIdentity(command);
    if (identities.has(identity)) return;
    identities.add(identity);
    commands.push(command);
  };

  for (const block of renderedCodeBlocks(messageEl)) {
    const { index, preEl, anchorEl, rawCode } = block;
    if (!rawCode.trim()) continue;
    const detectedLang = detectTurtleLanguage(block.langSources);

    for (const envelope of decodeEnvelopes(rawCode)) {
      const fromEnvelope = envelopeToCommand(envelope);
      if (fromEnvelope) {
        addCommand({
          index,
          lang: 'turtles-v2',
          preEl,
          ...(anchorEl ? { anchorEl } : {}),
          ...fromEnvelope,
        });
      }
    }

    const parsed = parseCommandPayload(rawCode);
    if (parsed) {
      // Keep untagged-block compatibility, but require an explicit reason so
      // ordinary JSON snippets containing "cmd" are not executed.
      const hasTurtleTag = Boolean(detectedLang);
      const hasReason = Boolean(parsed.reason);
      if (hasTurtleTag || hasReason) {
        addCommand({
          index,
          lang: detectedLang || 'json',
          preEl,
          ...(anchorEl ? { anchorEl } : {}),
          ...parsed,
        });
      }
    }
  }

  // Fallback: some models emit one JSON object as the entire plain-text reply.
  // Current ChatGPT keeps screen-reader role headings beside the response body;
  // parse the body itself so those labels do not make a bare reply look like prose.
  const body = (messageEl.matches?.('[data-markdown-text-style="assistant-message"]')
    ? messageEl
    : messageEl.querySelector?.('[data-markdown-text-style="assistant-message"]'))
    || messageEl.querySelector?.('[data-response-body]')
    || messageEl;
  const normalizeBodyText = (text) => String(text || '')
    .replace(/[\u200B-\u200D\u00AD\uFEFF]/g, '');
  const bodyTexts = [normalizeBodyText(body.textContent)];
  if (typeof body.innerText === 'string' && body.innerText !== body.textContent) {
    bodyTexts.push(normalizeBodyText(body.innerText));
  }
  let bareCommands = [];
  for (const bodyText of bodyTexts) {
    bareCommands = extractBareJsonCommands(bodyText);
    if (bareCommands.length) break;
    // Current ChatGPT may render a fenced block without <pre>: its text content
    // is the language label immediately followed by JSON. Strip only an explicit
    // Turtles command tag; ordinary prose and JSON examples remain rejected.
    const withoutTag = bodyText
      .replace(/^\s*(?:turtle-cmd|turtles-exec|turtle-tool)\s*/i, '')
      .replace(/\s*(?:Copy(?: code)?)\s*$/i, '');
    if (withoutTag !== bodyText) {
      bareCommands = extractBareJsonCommands(withoutTag);
      if (bareCommands.length) break;
    }
  }
  for (const bare of bareCommands) {
    addCommand({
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
