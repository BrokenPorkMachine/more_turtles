// Conservative helpers for autonomous-mode approval decisions.
// These never override daemon safety: they only decide whether the extension
// sends `confirmed: true` for an action the daemon has already classified.


const READ_ONLY_VERBS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'file', 'stat', 'tree',
  'find', 'grep', 'rg', 'sed', 'git',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'blame',
]);

const SENSITIVE_PATTERN = /(?:~\/\.ssh|\$HOME\/\.ssh|\/etc\/|\/System\/|\/Library\/Launch)/i;
const SHELL_OPERATORS = /[\n;&|`$<>]/;

// Only exact standalone tokens count. Avoids rejecting a harmless file named
// `sh.js` while still refusing an executable passed as an argument.
const NON_BASIC_TOKENS = new Set([
  'sudo', 'doas', 'su', 'rm', 'curl', 'wget', 'ssh', 'xargs', 'osascript',
  'launchctl', 'python', 'python2', 'python3', 'node', 'bash', 'sh', 'zsh',
  'perl', 'ruby',
]);

function stripQuotes(value) {
  const text = String(value || '').trim();
  if ((text.startsWith('"') && text.endsWith('"'))
    || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

function simpleTokens(command) {
  return String(command || '').trim().split(/\s+/).map(stripQuotes).filter(Boolean);
}

function normalizePosixPath(value, root) {
  const normalizedRoot = normalizeAbsolute(root);
  const normalized = normalizeAbsolute(value);
  if (!normalizedRoot || !normalized) return null;
  return (normalized === normalizedRoot
    || normalized.startsWith(normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`))
    ? normalized
    : null;
}

function normalizeAbsolute(value) {
  if (typeof value !== 'string') return null;
  const windows = /^[A-Za-z]:[\\/]/.test(value);
  if (!value.startsWith('/') && !windows && !value.startsWith('\\\\')) return null;
  let text = value.replace(/\\/g, '/');
  if (windows) text = text.toLowerCase();
  const parts = [];
  for (const part of text.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  if (windows) {
    const normalized = parts.join('/');
    return normalized.endsWith(':') ? `${normalized}/` : normalized;
  }
  return `/${parts.join('/')}`;
}

/**
 * Stable identity for a potentially confirm-required action in one session.
 * Grouping is deliberately narrow: approving one destructive git operation
 * must not silently approve a different one.
 */
export function approvalKeyFor(command = '', env = {}) {
  const raw = String(command || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase().replace(/\s+/g, ' ');
  const tokens = simpleTokens(raw);
  let category = 'command';

  const privilege = lower.match(/^(sudo|doas)\b\s*([\w./-]+)?/);
  if (privilege) category = `privilege:${privilege[1]}:${privilege[2] || ''}`;
  else if (/^su\b/.test(lower)) category = 'privilege:su';
  else if (/\brm\s+-[a-z]*r/i.test(lower)) category = 'rm-recursive';
  else if (/\bgit\s+push\b.*(?:--force|-[a-z]*f\b)/.test(lower)) category = 'git-push-force';
  else if (/\bgit\s+reset\s+--hard\b/.test(lower)) category = 'git-reset-hard';
  else if (/\bgit\s+clean\b.*-[a-z]*f\b/.test(lower)) category = 'git-clean-force';
  else if (/\b(?:npm|yarn|pnpm)\s+publish\b/.test(lower)) category = 'package-publish';
  else if (/\b(?:curl|wget)\b[^|]*\|\s*(?:bash|zsh|dash|ksh|sh|python[23]?|perl|ruby|node)/i.test(lower)) category = 'remote-pipe-shell';
  else if (/\b(?:pkill\s+-9|killall\s+-9|kill\s+-9\s+-1)\b/.test(lower)) category = 'mass-kill';

  const system = lower.match(/\b(osascript|launchctl)\b/);
  if (system) category = `system:${system[1]}`;
  const sensitive = raw.match(/(?:~\/\.ssh|\$HOME\/\.ssh|\/etc\/|\/System\/|\/Library\/Launch)[^\s'";|&]*/i);
  if (sensitive) category = `sensitive:${sensitive[0].toLowerCase()}`;

  // Remember only the exact canonical argv and cwd. Approving one rm target,
  // remote URL, privileged argv or git branch must not authorize another.
  const cwd = typeof env.cwd === 'string' ? env.cwd.trim() : '';
  const canonical = `${cwd}\u0000${tokens.join(' ')}`;
  // Do not rely on a short non-cryptographic hash for authorization identity.
  // Very long commands simply are not eligible for remembered approval.
  if (canonical.length > 4096) return null;
  return `${category}:${encodeURIComponent(canonical)}`;
}

/**
 * True only for obviously read-only commands confined to the project scope.
 * Anything ambiguous fails closed and goes through the normal approval flow.
 */
export function isBasicProjectRead(command = '', env = {}) {
  const raw = String(command || '').trim();
  if (!raw || SHELL_OPERATORS.test(raw) || SENSITIVE_PATTERN.test(raw)) return false;

  const tokens = simpleTokens(raw);
  const verb = (tokens[0] || '').toLowerCase();
  if (!READ_ONLY_VERBS.has(verb)) return false;
  if (verb === 'git' && !READ_ONLY_GIT_SUBCOMMANDS.has((tokens[1] || '').toLowerCase())) {
    return false;
  }
  if (verb === 'find' && tokens.some((token) => (
    ['-exec', '-execdir', '-ok', '-okdir', '-delete'].includes(token.toLowerCase())
  ))) return false;
  if (tokens.some((token) => token === '-i' || token.startsWith('-i='))) return false;

  // Executable-bearing interpreters and remote/network tools are never "basic".
  if (tokens.slice(1).some((token) => NON_BASIC_TOKENS.has(token.toLowerCase()))) {
    return false;
  }

  const root = normalizeAbsolute(env.workspaceRoot || env.cwd);
  if (!root) return false;

  for (const token of tokens.slice(1)) {
    if (token.startsWith('-') || !token.includes('/')) continue;
    if (token.includes('..') || normaliseTokenFailure(token, root)) return false;
  }
  return true;
}

function normaliseTokenFailure(token, root) {
  if (token.startsWith('~') || token.includes('$')) return true;
  if (token.startsWith('/')) return normalizePosixPath(token, root) === null;
  // Relative paths resolve inside the session cwd; relative traversal was
  // rejected above, and the daemon independently enforces workspaceRoot.
  return false;
}

/** Detects obvious path-operand escapes for a local approval prompt. */
export function isWorkspaceEscapeCommand(command = '', env = {}) {
  const root = normalizeAbsolute(env.workspaceRoot || '');
  if (!root) return false;
  const raw = String(command || '').trim();
  if (!raw) return false;
  if (SENSITIVE_PATTERN.test(raw)) return true;
  const tokens = simpleTokens(raw);
  for (const token of tokens.slice(1)) {
    if (token.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(token)) continue;
    if (!token.includes('/') && !token.includes('\\') && token !== '~' && !token.includes('$')) continue;
    if (token.includes('..') || token.startsWith('~') || token.includes('$')) return true;
    if (token.startsWith('/') && normalizePosixPath(token, root) === null) return true;
    if (platformNeutralAbsolute(token) && normalizePosixPath(token, root) === null) return true;
  }
  return false;
}

function platformNeutralAbsolute(token) {
  return /^[A-Za-z]:[\\/]/.test(token) || token.startsWith('\\\\');
}
