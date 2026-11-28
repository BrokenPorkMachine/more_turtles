// Conservative shell lexer used by the safety validator.
//
// It produces an "executable view" of a command: a same-length string where
// text that cannot be executed (quoted data, comments, escaped separators) is
// replaced with spaces. Regex rules are matched against that view; parallel
// offset arrays map matches back to the original command for diagnostics.
//
// The lexer deliberately does not try to be a complete shell parser. Anything
// whose executable behaviour cannot be determined statically (dynamic command
// names, unterminated constructs) is reported as an issue so callers fail
// closed instead of silently allowing it.

import path from 'node:path';

const OPERATORS = new Set([';', '&', '|', '(', ')', '<', '>', '\n']);

// Reserved words are only keywords in particular grammatical positions. For
// example, `if` starts a condition command, while `if` in `echo if` is data.
const COMMAND_PREFIX_KEYWORDS = new Set(['!']);
const COMMAND_INTRODUCERS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '{']);
const COMMAND_TERMINATORS = new Set(['fi', 'done', 'esac', '}']);
const LOOP_KEYWORDS = new Set(['for', 'select']);

const SHELL_INTERPRETERS = new Set([
  'sh', 'bash', 'dash', 'zsh', 'ksh', 'ksh93', 'ash', 'fish', 'csh', 'tcsh',
]);

// Wrappers consume options/assignments and then execute one command. Only that
// nested command slot is command-bearing; ordinary wrapper arguments are data.
const WRAPPER_COMMANDS = new Set([
  'sudo', 'doas', 'env', 'nice', 'nohup', 'time', 'xargs', 'busybox',
  'command', 'exec',
]);

// Commands whose quoted arguments can still be security-critical (for example
// `dd ... "of=/dev/disk0"` or `npm "publish"`). Their arguments are kept in
// the executable view but not the command-only view, so text printed as data
// is not mistaken for an executed command.
const SECURITY_ARG_COMMANDS = new Set([
  'dd', 'chmod', 'chown', 'git', 'npm', 'yarn', 'pnpm', 'rm',
  'rd', 'rmdir', 'del', 'erase', 'remove-item', 'reg', 'sc', 'taskkill',
  'format', 'diskpart', 'vssadmin', 'bcdedit',
]);

// For languages other than shell, inline code cannot be validated by the
// shell lexer. Fail closed when such an interpreter is given a code flag.
const NON_SHELL_INTERPRETER_FLAGS = new Map([
  ['python', 'c'], ['python2', 'c'], ['python3', 'c'],
  ['node', 'ep'], ['nodejs', 'ep'],
  ['perl', 'e'], ['ruby', 'e'], ['lua', 'e'],
  ['php', 'r'], ['osascript', 'e'],
  ['cmd', 'c'], ['cmd.exe', 'c'],
  ['powershell', 'c'], ['powershell.exe', 'c'], ['pwsh', 'c'], ['pwsh.exe', 'c'],
]);

const NON_SHELL_INTERPRETER_LONG_FLAGS = new Map([
  ['node', new Set(['--eval', '--print'])],
  ['nodejs', new Set(['--eval', '--print'])],
  ['powershell', new Set(['-command', '-c'])],
  ['powershell.exe', new Set(['-command', '-c'])],
  ['pwsh', new Set(['-command', '-c'])],
  ['pwsh.exe', new Set(['-command', '-c'])],
]);

function isOperator(ch) {
  return OPERATORS.has(ch);
}

function isBoundary(command, i) {
  const ch = command[i];
  if (/\s/.test(ch)) return true;
  // Process substitutions (<(...), >(...)) and escaped newlines are part of
  // the surrounding word; the newline itself contributes no character.
  if ((ch === '<' || ch === '>') && command[i + 1] === '(') return false;
  return isOperator(ch);
}

function isPartBoundary(command, i) {
  const ch = command[i];
  if (isBoundary(command, i)) return true;
  return ch === '\\' || ch === "'" || ch === '"' || ch === '`' || ch === '$';
}

function isVarStart(ch) {
  if (!ch) return false;
  return /[A-Za-z0-9_]/.test(ch) || '$@#?$!*-'.includes(ch);
}

function skipQuote(text, i) {
  const quote = text[i];
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === '\\' && quote === '"') {
      j += 2;
      continue;
    }
    if (text[j] === quote) return j + 1;
    j += 1;
  }
  return -1;
}

function skipBacktick(text, i) {
  let j = i + 1;
  while (j < text.length) {
    if (text[j] === '\\') {
      j += 2;
      continue;
    }
    if (text[j] === '`') return j + 1;
    j += 1;
  }
  return -1;
}

/** Finds the closing delimiter for an opening bracket, skipping quotes/nesting. */
function findMatching(text, openIndex, openChar, closeChar, targetDepth = 1) {
  let depth = 0;
  let i = openIndex;
  while (i < text.length) {
    const ch = text[i];
    if (ch === openChar) {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = skipQuote(text, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const end = skipBacktick(text, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      const nestedDepth = text[i + 2] === '(' ? 2 : 1;
      const end = findMatching(text, i + 1, '(', ')', nestedDepth);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

function analyzeSubstring(text, offset, issues) {
  const result = analyzeShell(text);
  for (const issue of result.issues) {
    issues.push({ ...issue, offset: issue.offset + offset });
  }
  return result;
}

function nestedPart(command, start, end, innerStart, innerEnd, issues) {
  const inner = analyzeSubstring(command.slice(innerStart, innerEnd), innerStart, issues);
  const segment = Array(end - start).fill(' ');
  const commandSegment = Array(end - start).fill(' ');
  const segmentOffsets = Array(end - start).fill(-1);
  const commandSegmentOffsets = Array(end - start).fill(-1);
  const prefix = innerStart - start;
  for (let i = 0; i < inner.view.length; i += 1) {
    segment[prefix + i] = inner.view[i];
    commandSegment[prefix + i] = inner.commandView[i];
    if (inner.viewOffsets[i] >= 0) segmentOffsets[prefix + i] = innerStart + inner.viewOffsets[i];
    if (inner.commandViewOffsets[i] >= 0) {
      commandSegmentOffsets[prefix + i] = innerStart + inner.commandViewOffsets[i];
    }
  }
  return {
    type: 'nested', start, end, segment, commandSegment,
    segmentOffsets, commandSegmentOffsets, dynamic: true,
  };
}

function blankNestedPart(command, i, reason, issues) {
  issues.push({ offset: i, length: command.length - i, reason });
  const length = command.length - i;
  return {
    type: 'nested',
    start: i,
    end: command.length,
    segment: Array(length).fill(' '),
    commandSegment: Array(length).fill(' '),
    segmentOffsets: Array(length).fill(-1),
    commandSegmentOffsets: Array(length).fill(-1),
    dynamic: true,
  };
}

function parseDollarParen(command, i, issues) {
  const arithmetic = command[i + 2] === '(';
  const openIndex = arithmetic ? i + 2 : i + 1;
  const close = findMatching(command, openIndex, '(', ')', arithmetic ? 2 : 1);
  if (close < 0) {
    return {
      part: blankNestedPart(command, i, 'Unterminated $( expansion.', issues),
      end: command.length,
    };
  }
  const innerStart = arithmetic ? i + 3 : i + 2;
  const innerEnd = arithmetic ? close - 1 : close;
  return {
    part: nestedPart(command, i, close + 1, innerStart, innerEnd, issues),
    end: close + 1,
  };
}

function collectNestedExpansionParts(parts, out) {
  for (const part of parts) {
    if (part.type === 'nested' || part.type === 'parameter') out.push(part);
    else if (part.type === 'quoted') collectNestedExpansionParts(part.innerParts, out);
  }
}

// Parameter expansion text is not itself shell syntax. Only substitutions in
// the expansion execute commands and belong in the executable views.
function scanParameterExpansions(command, start, end, issues) {
  const parts = [];
  let i = start;
  while (i < end) {
    const ch = command[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = command.indexOf("'", i + 1);
      i = close >= 0 && close < end ? close + 1 : end;
      continue;
    }
    if (ch === '"') {
      const parsed = parseDoubleQuote(command, i, issues);
      collectNestedExpansionParts(parsed.part.innerParts, parts);
      i = Math.min(end, parsed.end);
      continue;
    }
    if (ch === '$') {
      const parsed = parseDollar(command, i, issues);
      if (parsed.part.type === 'nested' || parsed.part.type === 'parameter') parts.push(parsed.part);
      i = Math.min(end, parsed.end);
      continue;
    }
    if (ch === '`') {
      const parsed = parseBacktick(command, i, issues);
      parts.push(parsed.part);
      i = Math.min(end, parsed.end);
      continue;
    }
    if ((ch === '<' || ch === '>') && command[i + 1] === '(') {
      const parsed = parseProcessSubstitution(command, i, issues);
      parts.push(parsed.part);
      i = Math.min(end, parsed.end);
      continue;
    }
    i += 1;
  }
  return parts;
}

function parseDollarBrace(command, i, issues) {
  const close = findMatching(command, i + 1, '{', '}', 1);
  if (close < 0) {
    return {
      part: blankNestedPart(command, i, 'Unterminated ${ expansion.', issues),
      end: command.length,
    };
  }
  return {
    part: {
      type: 'parameter',
      start: i,
      end: close + 1,
      nestedParts: scanParameterExpansions(command, i + 2, close, issues),
    },
    end: close + 1,
  };
}

function parseDollar(command, i, issues) {
  if (command[i + 1] === '(') return parseDollarParen(command, i, issues);
  if (command[i + 1] === '{') return parseDollarBrace(command, i, issues);
  let end = i + 1;
  if (/[A-Za-z_]/.test(command[i + 1] || '')) {
    end = i + 2;
    while (/[A-Za-z0-9_]/.test(command[end] || '')) end += 1;
  } else if (isVarStart(command[i + 1])) {
    end = i + 2;
  }
  return { part: { type: 'opaque', start: i, end }, end };
}

function parseBacktick(command, i, issues) {
  let close = -1;
  let j = i + 1;
  while (j < command.length) {
    if (command[j] === '\\') {
      j += 2;
      continue;
    }
    if (command[j] === '`') {
      close = j;
      break;
    }
    j += 1;
  }
  if (close < 0) {
    return {
      part: blankNestedPart(command, i, 'Unterminated backtick command substitution.', issues),
      end: command.length,
    };
  }
  return {
    part: nestedPart(command, i, close + 1, i + 1, close, issues),
    end: close + 1,
  };
}

function parseProcessSubstitution(command, i, issues) {
  const close = findMatching(command, i + 1, '(', ')', 1);
  if (close < 0) {
    return {
      part: blankNestedPart(command, i, 'Unterminated process substitution.', issues),
      end: command.length,
    };
  }
  return {
    part: nestedPart(command, i, close + 1, i + 2, close, issues),
    end: close + 1,
  };
}

function parseDoubleQuote(command, i, issues) {
  const parts = [];
  let j = i + 1;
  let inertStart = j;

  const flushInert = (end) => {
    if (end > inertStart) parts.push({ type: 'inert', start: inertStart, end });
  };

  while (j < command.length) {
    const ch = command[j];
    if (ch === '"') {
      flushInert(j);
      return {
        part: { type: 'quoted', start: i, end: j + 1, innerParts: parts },
        end: j + 1,
      };
    }
    if (ch === '\\' && '"\\$`\n'.includes(command[j + 1] || '')) {
      flushInert(j);
      if (command[j + 1] === '\n') {
        parts.push({ type: 'escaped', start: j, end: j + 2, charStart: j + 1, charEnd: j + 1 });
      } else {
        parts.push({ type: 'escaped', start: j, end: j + 2, charStart: j + 1, charEnd: j + 2 });
      }
      j += 2;
      inertStart = j;
      continue;
    }
    if (ch === '$') {
      flushInert(j);
      const parsed = parseDollar(command, j, issues);
      parts.push(parsed.part);
      j = parsed.end;
      inertStart = j;
      continue;
    }
    if (ch === '`') {
      flushInert(j);
      const parsed = parseBacktick(command, j, issues);
      parts.push(parsed.part);
      j = parsed.end;
      inertStart = j;
      continue;
    }
    j += 1;
  }

  issues.push({
    offset: i,
    length: command.length - i,
    reason: 'Unterminated double quote.',
  });
  flushInert(command.length);
  return {
    part: { type: 'quoted', start: i, end: command.length, innerParts: parts },
    end: command.length,
  };
}

function parsePart(command, i, parts, issues) {
  const ch = command[i];
  if (ch === '\\' && command[i + 1] === '\n') {
    parts.push({ type: 'continuation', start: i, end: i + 2 });
    return i + 2;
  }
  if (ch === '\\') {
    parts.push({
      type: 'escaped',
      start: i,
      end: i + 2 > command.length ? command.length : i + 2,
      charStart: i + 1,
      charEnd: i + 2 > command.length ? command.length : i + 2,
    });
    return Math.min(command.length, i + 2);
  }
  if (ch === "'") {
    const close = command.indexOf("'", i + 1);
    if (close < 0) {
      issues.push({
        offset: i,
        length: command.length - i,
        reason: 'Unterminated single quote.',
      });
      parts.push({
        type: 'literal',
        start: i,
        end: command.length,
        innerStart: i + 1,
        innerEnd: command.length,
      });
      return command.length;
    }
    parts.push({
      type: 'literal',
      start: i,
      end: close + 1,
      innerStart: i + 1,
      innerEnd: close,
    });
    return close + 1;
  }
  if (ch === '"') {
    const parsed = parseDoubleQuote(command, i, issues);
    parts.push(parsed.part);
    return parsed.end;
  }
  if (ch === '$') {
    const parsed = parseDollar(command, i, issues);
    parts.push(parsed.part);
    return parsed.end;
  }
  if (ch === '`') {
    const parsed = parseBacktick(command, i, issues);
    parts.push(parsed.part);
    return parsed.end;
  }
  if ((ch === '<' || ch === '>') && command[i + 1] === '(') {
    const parsed = parseProcessSubstitution(command, i, issues);
    parts.push(parsed.part);
    return parsed.end;
  }

  let j = i + 1;
  while (j < command.length && !isPartBoundary(command, j)) j += 1;
  parts.push({ type: 'code', start: i, end: j });
  return j;
}

function stripHereDocDelimiter(raw) {
  return raw.replace(/\\(.)/g, '$1').replace(/['"]/g, '');
}

function parseHereDoc(command, i, issues) {
  const start = i;
  let j = i + 2;
  let stripTabs = false;
  if (command[j] === '-') {
    stripTabs = true;
    j += 1;
  }
  while (command[j] === ' ' || command[j] === '\t') j += 1;

  const delimiterStart = j;
  let quote = null;
  while (j < command.length && command[j] !== '\n') {
    const ch = command[j];
    if (ch === '\\') {
      j += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      if (quote === ch) quote = null;
      else if (!quote) quote = ch;
    } else if (!quote && isOperator(ch)) {
      break;
    }
    j += 1;
  }
  const delimiter = stripHereDocDelimiter(command.slice(delimiterStart, j));

  while (j < command.length && command[j] !== '\n') j += 1;
  if (j < command.length) j += 1;

  const bodyStart = j;
  let bodyEnd = -1;
  while (j < command.length) {
    const lineStart = j;
    while (j < command.length && command[j] !== '\n') j += 1;
    let line = command.slice(lineStart, j);
    if (stripTabs) line = line.replace(/^\t+/, '');
    if (line.trim() === delimiter) {
      bodyEnd = j < command.length ? j + 1 : j;
      break;
    }
    if (j < command.length) j += 1;
  }

  if (bodyEnd < 0) {
    issues.push({
      offset: start,
      length: command.length - start,
      reason: 'Unterminated here-document.',
    });
    bodyEnd = command.length;
  }

  return { token: { type: 'heredoc', start, end: bodyEnd }, end: bodyEnd, bodyStart };
}

function tokenize(command, issues) {
  const tokens = [];
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (ch === '\n') {
      tokens.push({ type: 'operator', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      const start = i;
      while (i < command.length && /\s/.test(command[i]) && command[i] !== '\n') i += 1;
      tokens.push({ type: 'whitespace', start, end: i });
      continue;
    }
    if (ch === '\\' && command[i + 1] === '\n') {
      tokens.push({ type: 'continuation', start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if (ch === '#') {
      const start = i;
      while (i < command.length && command[i] !== '\n') i += 1;
      tokens.push({ type: 'comment', start, end: i });
      continue;
    }
    if (ch === '<' && command[i + 1] === '<'
      && command[i + 2] !== '<' && command[i + 2] !== undefined) {
      const parsed = parseHereDoc(command, i, issues);
      tokens.push(parsed.token);
      i = parsed.end;
      continue;
    }
    if (isOperator(ch) && !((ch === '<' || ch === '>') && command[i + 1] === '(')) {
      tokens.push({ type: 'operator', value: ch, start: i, end: i + 1 });
      i += 1;
      continue;
    }

    const start = i;
    const parts = [];
    while (i < command.length && !isBoundary(command, i)) {
      i = parsePart(command, i, parts, issues);
    }
    if (parts.length) tokens.push({ type: 'word', parts, start, end: i });
    else i += 1;
  }
  return tokens;
}

function collectTextEntries(part, command, out) {
  if (part.type === 'code') {
    for (let i = part.start; i < part.end; i += 1) out.push({ char: command[i], offset: i });
  } else if (part.type === 'escaped') {
    for (let i = part.charStart; i < part.charEnd; i += 1) {
      out.push({ char: command[i], offset: i });
    }
  } else if (part.type === 'literal') {
    for (let i = part.innerStart; i < part.innerEnd; i += 1) {
      out.push({ char: command[i], offset: i });
    }
  } else if (part.type === 'quoted') {
    for (const inner of part.innerParts) collectTextEntries(inner, command, out);
  } else if (part.type === 'inert') {
    for (let i = part.start; i < part.end; i += 1) out.push({ char: command[i], offset: i });
  }
}

function tokenTextEntries(token, command) {
  const entries = [];
  for (const part of token.parts) collectTextEntries(part, command, entries);
  return entries;
}

function tokenText(token, command) {
  return tokenTextEntries(token, command).map((entry) => entry.char).join('');
}

function hasDynamicName(part) {
  if (part.type === 'nested' || part.type === 'opaque' || part.type === 'parameter') return true;
  if (part.type === 'quoted') return part.innerParts.some(hasDynamicName);
  return false;
}

function hasTopLevelBraceExpansion(token, command) {
  const text = tokenText(token, command);
  if (!/[{}]/.test(text) || (!text.includes(',') && !text.includes('..'))) return false;
  return token.parts.some((part) => part.type === 'code'
    && /[{}]/.test(command.slice(part.start, part.end)));
}

function hasTopLevelGlob(token, command) {
  return token.parts.some((part) => part.type === 'code'
    && /[*?]|\[[^\]]*\]/.test(command.slice(part.start, part.end)));
}

function hasEqualsExpansion(token, command) {
  return token.parts.some((part) => part.type === 'code' && part.start === token.start
    && command[part.start] === '=');
}

function findNestedSubstitution(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === '`' || (ch === '$' && text[i + 1] === '(')) return i;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '`' || (ch === '$' && text[i + 1] === '(')) return i;
    if ((ch === '<' || ch === '>') && text[i + 1] === '(') return i;
  }
  return -1;
}

function findBraceExpansion(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch !== '{') continue;

    let depth = 1;
    let innerQuote = null;
    let alternative = false;
    for (let j = i + 1; j < text.length; j += 1) {
      const inner = text[j];
      if (innerQuote === "'") {
        if (inner === "'") innerQuote = null;
        continue;
      }
      if (inner === '\\') {
        j += 1;
        continue;
      }
      if (innerQuote === '"') {
        if (inner === '"') innerQuote = null;
        continue;
      }
      if (inner === "'" || inner === '"') {
        innerQuote = inner;
        continue;
      }
      if (inner === '{') depth += 1;
      else if (inner === '}') {
        depth -= 1;
        if (depth === 0) {
          if (alternative) return i;
          break;
        }
      } else if (depth === 1 && (inner === ',' || (inner === '.' && text[j + 1] === '.'))) {
        alternative = true;
      }
    }
  }
  return -1;
}

function normalizeCommandName(name) {
  return path.basename(name).toLowerCase().replace(/\.exe$/, '');
}

function modeForCommand(name) {
  if (SHELL_INTERPRETERS.has(name)) return 'shell';
  if (name === 'eval') return 'eval';
  if (name === 'source' || name === '.') return 'source';
  if (WRAPPER_COMMANDS.has(name)) return 'wrapper';
  if (NON_SHELL_INTERPRETER_FLAGS.has(name)) return 'interpreter';
  if (name === 'find') return 'find';
  if (SECURITY_ARG_COMMANDS.has(name)) return 'security';
  return 'default';
}

function newCommandContext(name) {
  return {
    kind: modeForCommand(name),
    name,
    expectCommand: false,
    options: true,
    expectCode: false,
    codeSeen: false,
    sourceSeen: false,
    query: false,
    skipOptionValue: false,
    evalTokens: [],
    findExec: null,
  };
}

function addTokenIssue(issues, token, reason) {
  issues.push({ offset: token.start, length: token.end - token.start, reason });
}

function mappedOffset(entries, index, fallback) {
  if (entries[index] && entries[index].offset >= 0) return entries[index].offset;
  for (let i = index; i >= 0; i -= 1) {
    if (entries[i] && entries[i].offset >= 0) return entries[i].offset;
  }
  for (let i = index + 1; i < entries.length; i += 1) {
    if (entries[i] && entries[i].offset >= 0) return entries[i].offset;
  }
  return fallback;
}

function analyzeCodeText(text, entries, start, end, issues) {
  const inner = analyzeShell(text);
  const segment = Array(end - start).fill(' ');
  const commandSegment = Array(end - start).fill(' ');
  const segmentOffsets = Array(end - start).fill(-1);
  const commandSegmentOffsets = Array(end - start).fill(-1);
  for (let i = 0; i < inner.view.length; i += 1) {
    segment[i] = inner.view[i];
    commandSegment[i] = inner.commandView[i];
    const viewOffset = inner.viewOffsets[i];
    const commandOffset = inner.commandViewOffsets[i];
    if (viewOffset >= 0) segmentOffsets[i] = mappedOffset(entries, viewOffset, start);
    if (commandOffset >= 0) commandSegmentOffsets[i] = mappedOffset(entries, commandOffset, start);
  }
  for (const issue of inner.issues) {
    const offset = mappedOffset(entries, issue.offset, start);
    const issueEnd = mappedOffset(entries, issue.offset + Math.max(1, issue.length), offset + 1);
    issues.push({ ...issue, offset, length: Math.max(1, issueEnd - offset) });
  }

  const substitution = findNestedSubstitution(text);
  if (substitution >= 0) {
    const offset = mappedOffset(entries, substitution, start);
    issues.push({
      offset,
      length: Math.max(1, mappedOffset(entries, substitution + 1, offset + 1) - offset),
      reason: 'Interpreter code contains a nested command substitution and cannot be validated statically.',
    });
  }
  const brace = findBraceExpansion(text);
  if (brace >= 0) {
    const offset = mappedOffset(entries, brace, start);
    issues.push({
      offset,
      length: Math.max(1, mappedOffset(entries, brace + 1, offset + 1) - offset),
      reason: 'Interpreter code contains brace expansion and cannot be validated statically.',
    });
  }

  return {
    type: 'analyzedCode', start, end, segment, commandSegment,
    segmentOffsets, commandSegmentOffsets,
  };
}

function markInterpreterCode(token, command, issues) {
  if (token.parts.some(hasDynamicName)) {
    addTokenIssue(
      issues,
      token,
      'Argument to a command interpreter is computed dynamically and cannot be validated statically.',
    );
    token.promote = true;
    token.promoteCommand = true;
    return;
  }
  const entries = tokenTextEntries(token, command);
  token.analyzedCode = analyzeCodeText(
    entries.map((entry) => entry.char).join(''),
    entries,
    token.start,
    token.end,
    issues,
  );
}

function finalizeEval(context, command, issues) {
  if (context.kind !== 'eval' || !context.evalTokens.length) return;
  if (context.evalTokens.some((token) => token.parts.some(hasDynamicName))) return;
  const entries = [];
  context.evalTokens.forEach((token, index) => {
    if (index) entries.push({ char: ' ', offset: context.evalTokens[index - 1].end });
    entries.push(...tokenTextEntries(token, command));
  });
  const first = context.evalTokens[0];
  const last = context.evalTokens[context.evalTokens.length - 1];
  first.evalPart = analyzeCodeText(
    entries.map((entry) => entry.char).join(''),
    entries,
    first.start,
    last.end,
    issues,
  );
}

function finalizeContext(context, command, issues) {
  if (!context) return;
  finalizeContext(context.findExec, command, issues);
  finalizeEval(context, command, issues);
}

function beginCommand(token, name, command, issues, label = 'Command name') {
  if (token.parts.some(hasDynamicName)) {
    addTokenIssue(issues, token, `${label} is computed dynamically and cannot be validated statically.`);
  }
  if (hasTopLevelBraceExpansion(token, command)) {
    addTokenIssue(issues, token, `${label} contains brace expansion and cannot be validated statically.`);
  }
  if (hasTopLevelGlob(token, command)) {
    addTokenIssue(issues, token, `${label} contains pathname expansion and cannot be validated statically.`);
  }
  if (hasEqualsExpansion(token, command)) {
    addTokenIssue(issues, token, `${label} contains command-path expansion and cannot be validated statically.`);
  }
  token.commandWord = true;
  token.promote = true;
  token.promoteCommand = true;
  return newCommandContext(normalizeCommandName(name));
}

const WRAPPER_OPTIONS_WITH_VALUES = new Map([
  ['sudo', new Set(['-u', '--user', '-g', '--group', '-h', '--host', '-p', '--prompt',
    '-C', '--close-from', '-R', '--chroot', '-T', '--command-timeout', '-r', '--role', '-t', '--type'])],
  ['doas', new Set(['-u', '--user', '-C', '--config'])],
  ['env', new Set(['-u', '--unset', '-C', '--chdir'])],
  ['nice', new Set(['-n', '--adjustment'])],
  ['exec', new Set(['-a'])],
  ['xargs', new Set(['-a', '--arg-file', '-I', '-L', '-l', '-n', '-P', '-s', '-E', '-e', '-d',
    '--replace', '--max-lines', '--max-args', '--max-procs', '--max-chars', '--eof', '--delimiter'])],
  ['time', new Set(['-f', '--format', '-o', '--output'])],
]);

const SHELL_OPTIONS_WITH_VALUES = new Set(['-O', '-o', '--init-file', '--rcfile']);
const INTERPRETER_OPTIONS_WITH_VALUES = new Map([
  ['python', new Set(['-m', '-W', '-X', '--check-hash-based-pycs'])],
  ['python2', new Set(['-m', '-W', '-X', '--check-hash-based-pycs'])],
  ['python3', new Set(['-m', '-W', '-X', '--check-hash-based-pycs'])],
  ['node', new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions'])],
  ['nodejs', new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--conditions'])],
]);

function processWrapperArgument(context, token, name, command, issues) {
  if (context.query) return context;
  if (context.skipOptionValue) {
    context.skipOptionValue = false;
    return context;
  }
  if (name === '--') {
    context.options = false;
    return context;
  }
  if (context.name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(name)) {
    // Environment values are data. Command substitutions still render through
    // their nested parts, but an ordinary dynamic value does not name a tool.
    return context;
  }
  if (context.options && name.startsWith('-') && name !== '-') {
    if ((context.name === 'command' && (name === '-v' || name === '-V'))
      || (context.name === 'busybox' && (name === '--list' || name === '--list-full'))) {
      context.query = true;
      return context;
    }
    if (context.name === 'env' && (name === '-S' || name.startsWith('-S')
      || name === '--split-string' || name.startsWith('--split-string='))) {
      addTokenIssue(issues, token, 'A split env command string cannot be validated statically.');
      return context;
    }
    if (WRAPPER_OPTIONS_WITH_VALUES.get(context.name)?.has(name)) context.skipOptionValue = true;
    return context;
  }
  return beginCommand(token, name, command, issues, 'Wrapped command name');
}

function processShellArgument(context, token, name, command, issues) {
  if (context.skipOptionValue) {
    context.skipOptionValue = false;
    token.promote = true;
    return context;
  }
  if (context.expectCode) {
    context.expectCode = false;
    context.codeSeen = true;
    markInterpreterCode(token, command, issues);
    return context;
  }
  if (context.options && !context.codeSeen) {
    if (name === '--') {
      context.options = false;
      token.promote = true;
      return context;
    }
    if (name.startsWith('-') && name !== '-') {
      token.promote = true;
      if (SHELL_OPTIONS_WITH_VALUES.has(name)) context.skipOptionValue = true;
      else if (/^-[A-Za-z]*c[A-Za-z]*$/.test(name)) context.expectCode = true;
      return context;
    }
    context.options = false;
  }
  return context;
}

function processInterpreterArgument(context, token, name, command, issues) {
  if (context.skipOptionValue) {
    context.skipOptionValue = false;
    token.promote = true;
    return context;
  }
  if (context.expectCode) {
    context.expectCode = false;
    context.codeSeen = true;
    addTokenIssue(issues, token, 'Inline code passed to a non-shell interpreter cannot be validated statically.');
    token.promote = true;
    token.promoteCommand = true;
    return context;
  }
  if (context.options && !context.codeSeen) {
    if (name === '--') {
      context.options = false;
      token.promote = true;
      return context;
    }
    const shortFlags = NON_SHELL_INTERPRETER_FLAGS.get(context.name) || '';
    const longFlags = NON_SHELL_INTERPRETER_LONG_FLAGS.get(context.name);
    if ((context.name === 'cmd' || context.name === 'cmd.exe') && /^\/[ck]$/i.test(name)) {
      addTokenIssue(issues, token, 'Inline code passed to a non-shell interpreter cannot be validated statically.');
      token.promote = true;
      token.promoteCommand = true;
      return context;
    }
    if (longFlags?.has(name.toLowerCase())) {
      context.expectCode = true;
      token.promote = true;
      return context;
    }
    if (longFlags?.has(name.split('=')[0].toLowerCase()) && name.includes('=')) {
      addTokenIssue(issues, token, 'Inline code passed to a non-shell interpreter cannot be validated statically.');
      token.promote = true;
      token.promoteCommand = true;
      return context;
    }
    if (name.startsWith('-') && !name.startsWith('--') && name.length > 2
      && name.slice(1).split('').some((flag) => shortFlags.includes(flag))) {
      addTokenIssue(issues, token, 'Inline code passed to a non-shell interpreter cannot be validated statically.');
      token.promote = true;
      token.promoteCommand = true;
      return context;
    }
    if (name.startsWith('-') && name !== '-') {
      token.promote = true;
      if (INTERPRETER_OPTIONS_WITH_VALUES.get(context.name)?.has(name)) context.skipOptionValue = true;
      else if (/^-[A-Za-z]$/.test(name) && shortFlags.includes(name[1])) context.expectCode = true;
      return context;
    }
    context.options = false;
  }
  return context;
}

function processCommandArgument(context, token, name, command, issues) {
  if (context.kind === 'wrapper') return processWrapperArgument(context, token, name, command, issues);
  if (context.kind === 'shell') return processShellArgument(context, token, name, command, issues);
  if (context.kind === 'interpreter') return processInterpreterArgument(context, token, name, command, issues);
  if (context.kind === 'eval') {
    if (token.parts.some(hasDynamicName)) {
      addTokenIssue(
        issues,
        token,
        'Argument to eval is computed dynamically and cannot be validated statically.',
      );
      token.promote = true;
      token.promoteCommand = true;
    } else {
      context.evalTokens.push(token);
    }
    return context;
  }
  if (context.kind === 'source') {
    if (!context.sourceSeen) {
      context.sourceSeen = true;
      if (token.parts.some(hasDynamicName) || hasTopLevelBraceExpansion(token, command)) {
        addTokenIssue(issues, token, 'Source target is computed dynamically and cannot be validated statically.');
        token.promote = true;
        token.promoteCommand = true;
      }
    }
    return context;
  }
  if (context.kind === 'find') {
    if (/^-(?:exec|execdir|ok|okdir)$/.test(name)) {
      token.promote = true;
      context.findExec = { ...newCommandContext(name), expectCommand: true, kind: null };
    }
    return context;
  }
  if (context.kind === 'security') token.promote = true;
  // The power rule needs init's numeric argument, but ordinary arguments to
  // other commands must stay out of the command-only view.
  if (context.name === 'init') token.promoteCommand = true;
  return context;
}

function processFindPayloadArgument(context, token, name, command, issues) {
  if (!context.expectCommand && (name === ';' || name === '+')) {
    finalizeContext(context, command, issues);
    token.promote = true;
    return null;
  }
  if (context.expectCommand) {
    return beginCommand(token, name, command, issues, 'Command name passed to find -exec');
  }
  return processCommandArgument(context, token, name, command, issues);
}

function markCommandPositions(tokens, command, issues) {
  let expectCommand = true;
  let redirectTarget = false;
  let current = null;
  let control = null;

  const markKeyword = (token) => {
    token.keyword = true;
    token.promote = true;
    token.promoteCommand = true;
  };
  const finishCommand = () => {
    finalizeContext(current, command, issues);
    current = null;
  };

  for (const token of tokens) {
    if (token.type === 'word') {
      if (redirectTarget) {
        // Redirection targets are data, but a quoted device/path target is
        // still security-critical and must remain in the executable view.
        token.promote = true;
        token.promoteCommand = false;
        redirectTarget = false;
        continue;
      }
      const raw = command.slice(token.start, token.end);
      if (expectCommand && /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
        // Assignment values are data. Nested substitutions still render on
        // their own because they execute while the assignment is evaluated.
        token.assignment = true;
        continue;
      }

      const name = tokenText(token, command);
      const isKeyword = (word) => raw === word;

      if (control?.kind === 'loop' && !expectCommand) {
        if (control.stage === 'name') {
          if (isKeyword('in')) {
            markKeyword(token);
            control.stage = 'values';
          } else {
            control.stage = 'afterName';
          }
          continue;
        }
        if (control.stage === 'afterName') {
          if (isKeyword('in')) {
            markKeyword(token);
            control.stage = 'values';
            continue;
          }
          control.stage = 'body';
          expectCommand = true;
        }
        if (control.stage === 'values') continue;
      }

      if (control?.kind === 'case' && !expectCommand) {
        if (control.stage === 'subject') {
          control.stage = 'in';
          continue;
        }
        if (control.stage === 'in') {
          if (isKeyword('in')) {
            markKeyword(token);
            control.stage = 'patterns';
          }
          continue;
        }
        if (control.stage === 'patterns') {
          if (isKeyword('esac')) {
            markKeyword(token);
            control = null;
            continue;
          }
          continue;
        }
      }

      if (control?.kind === 'function' && !expectCommand) {
        control = null;
        expectCommand = true;
        continue;
      }

      if (expectCommand) {
        if (COMMAND_PREFIX_KEYWORDS.has(name) && isKeyword(name)) {
          markKeyword(token);
          continue;
        }
        if (COMMAND_INTRODUCERS.has(name) && isKeyword(name)) {
          markKeyword(token);
          expectCommand = true;
          continue;
        }
        if (COMMAND_TERMINATORS.has(name) && isKeyword(name)) {
          markKeyword(token);
          expectCommand = false;
          if (name === 'fi' || name === 'done' || name === 'esac') control = null;
          continue;
        }
        if (LOOP_KEYWORDS.has(name) && isKeyword(name)) {
          markKeyword(token);
          control = { kind: 'loop', stage: 'name' };
          expectCommand = false;
          continue;
        }
        if (name === 'case' && isKeyword(name)) {
          markKeyword(token);
          control = { kind: 'case', stage: 'subject' };
          expectCommand = false;
          continue;
        }
        if (name === 'function' && isKeyword(name)) {
          markKeyword(token);
          control = { kind: 'function', stage: 'name' };
          expectCommand = false;
          continue;
        }
        current = beginCommand(token, name, command, issues);
        expectCommand = false;
        continue;
      }

      if (current?.findExec) {
        current.findExec = processFindPayloadArgument(current.findExec, token, name, command, issues);
      } else if (current) {
        current = processCommandArgument(current, token, name, command, issues);
      }
      continue;
    }

    if (token.type !== 'operator') continue;
    if (token.value === '<' || token.value === '>') {
      // The next word is a redirection target, not the next command word.
      redirectTarget = true;
      continue;
    }
    if (control?.kind === 'case' && control.stage === 'patterns') {
      if (token.value === ')') {
        control.stage = 'body';
        expectCommand = true;
      } else {
        expectCommand = false;
      }
      continue;
    }

    finishCommand();
    redirectTarget = false;
    expectCommand = true;
    if (control?.kind === 'loop' && ['name', 'afterName', 'values'].includes(control.stage)) {
      control.stage = 'body';
    } else if (control?.kind === 'case' && control.stage === 'body') {
      control.stage = 'patterns';
      expectCommand = false;
    }
  }
  finishCommand();
}

function copyRange(view, offsets, command, start, end) {
  for (let i = start; i < end; i += 1) {
    view[i] = command[i];
    offsets[i] = i;
  }
}

function renderFrozenPart(state, part) {
  for (let i = 0; i < part.segment.length; i += 1) {
    state.view[part.start + i] = part.segment[i];
    state.commandView[part.start + i] = part.commandSegment[i];
    state.viewOffsets[part.start + i] = part.segmentOffsets[i];
    state.commandViewOffsets[part.start + i] = part.commandSegmentOffsets[i];
  }
}

function renderPart(state, command, part, promoteView, promoteCommand) {
  switch (part.type) {
    case 'nested':
    case 'analyzedCode':
      // Substitutions execute even when their result is used as data.
      renderFrozenPart(state, part);
      break;
    case 'parameter':
      for (const nested of part.nestedParts) renderPart(state, command, nested, false, false);
      break;
    case 'quoted':
      for (const inner of part.innerParts) {
        renderPart(state, command, inner, promoteView, promoteCommand);
      }
      break;
    default:
      break;
  }
}

function flattenWordParts(parts, out = []) {
  for (const part of parts) {
    if (part.type === 'quoted') flattenWordParts(part.innerParts, out);
    else out.push(part);
  }
  return out;
}

function renderWord(state, command, token) {
  if (token.evalPart) {
    renderFrozenPart(state, token.evalPart);
    return;
  }
  if (token.analyzedCode) {
    renderFrozenPart(state, token.analyzedCode);
    return;
  }

  let run = [];
  let runStart = token.start;
  let nextRunStart = token.start;
  const flushRun = () => {
    if (!run.length) return;
    const entries = [];
    for (const part of run) collectTextEntries(part, command, entries);
    let cursor = runStart;
    const end = run[run.length - 1].end;
    for (const entry of entries) {
      if (cursor >= end) break;
      if (token.promote) {
        state.view[cursor] = entry.char;
        state.viewOffsets[cursor] = entry.offset;
      }
      if (token.promoteCommand) {
        state.commandView[cursor] = entry.char;
        state.commandViewOffsets[cursor] = entry.offset;
      }
      cursor += 1;
    }
    run = [];
  };

  for (const part of flattenWordParts(token.parts)) {
    if (part.type === 'nested' || part.type === 'parameter' || part.type === 'analyzedCode') {
      flushRun();
      renderPart(state, command, part, false, false);
      nextRunStart = part.end;
    } else if (part.type === 'opaque') {
      // Keep unknown expansions from joining the literal text around them.
      flushRun();
      nextRunStart = part.end;
    } else {
      if (!run.length) runStart = nextRunStart ?? part.start;
      nextRunStart = null;
      run.push(part);
    }
  }
  flushRun();
}

function render(tokens, command, state) {
  const deferred = [];
  for (const token of tokens) {
    if (token.type === 'word') {
      // Eval code spans several tokens. Render it after ordinary whitespace so
      // compacting escaped/quoted pieces cannot be overwritten mid-command.
      if (token.evalPart) deferred.push(token.evalPart);
      else renderWord(state, command, token);
    } else if (token.type === 'operator' || token.type === 'whitespace' || token.type === 'heredoc') {
      // Heredoc bodies are kept executable so the validator fails closed.
      copyRange(state.view, state.viewOffsets, command, token.start, token.end);
      copyRange(state.commandView, state.commandViewOffsets, command, token.start, token.end);
    }
  }
  for (const part of deferred) renderFrozenPart(state, part);
}

/**
 * Returns both executable views, their source-offset arrays, and issues.
 * Both views have
 * the same length as the input; inert text is replaced by spaces.
 *
 * - `view` keeps executable text and quoted arguments to
 *   security-critical commands/redirections (needed by rules such as
 *   `git push --force` or `dd of=/dev/disk0`).
 * - `commandView` keeps only command words, code-bearing interpreter arguments
 *   and heredoc bodies (used by rules about commands being executed, e.g.
 *   system-power). Quoted data printed by printf/echo stays blank here.
 *
 * `issues` is a list of { offset, length, reason } fail-closed conditions.
 */
export function analyzeShell(command) {
  const issues = [];
  const tokens = tokenize(command, issues);
  markCommandPositions(tokens, command, issues);
  const view = Array(command.length).fill(' ');
  const commandView = Array(command.length).fill(' ');
  const viewOffsets = Array(command.length).fill(-1);
  const commandViewOffsets = Array(command.length).fill(-1);
  render(tokens, command, { view, commandView, viewOffsets, commandViewOffsets });
  return {
    view: view.join(''),
    commandView: commandView.join(''),
    viewOffsets,
    commandViewOffsets,
    issues,
  };
}
