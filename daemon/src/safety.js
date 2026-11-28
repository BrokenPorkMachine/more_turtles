import path from 'node:path';
import os from 'node:os';
import { analyzeShell } from './shell-view.js';

const BLOCK_RULES = [
  {
    id: 'rm-root-or-home',
    pattern: /\brm\s+(?:-[a-zA-Z]*[rR][a-zA-Z]*\s+|-[a-zA-Z]*[fF][a-zA-Z]*\s+)*(\/\*?|"\/\*?"|'\/\*?'|~\/\*?|"\$HOME(?:\/\*)?"|\$HOME(?:\/\*?)?)(?:\s|$|;|&|\|)/,
    reason: 'Refusing recursive or forced deletion targeting root (/) or home (~/$HOME).',
  },
  {
    id: 'disk-format-mkfs',
    pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/,
    reason: 'Refusing filesystem format command (mkfs).',
  },
  {
    id: 'dd-to-device',
    pattern: /\bdd\b[^;&|\n]*\bof=\/dev\/(?:r?disk|sd|nvme|hd|vd)[a-z0-9]*/i,
    reason: 'Refusing raw disk write via dd.',
  },
  {
    id: 'redirect-to-device',
    pattern: />\s*\/dev\/(?:r?disk|sd|nvme|hd|vd)[a-z0-9]*/i,
    reason: 'Refusing direct redirection to block device.',
  },
  {
    id: 'fork-bomb',
    pattern: /:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:[^}]*&\s*\}/,
    reason: 'Refusing shell fork bomb.',
  },
  {
    id: 'chmod-chown-root',
    pattern: /\b(?:chmod|chown)\s+-R\b[^;&|\n]*\s+\/(?:\s|$|;|&|\|)/,
    reason: 'Refusing recursive permission/ownership change on root (/).',
  },
  {
    id: 'system-power',
    pattern: /(?:^|[;&|\s])(?:[^\s;&|]*\/)?(?:shutdown|reboot|halt|poweroff|init\s+[06])(?:\s|$|;|&|\|)/,
    reason: 'Refusing system shutdown/reboot command.',
    // Only an executed command (or interpreter/heredoc body) counts, not a
    // data word passed to printf/echo/etc.
    scanSource: 'command',
  },
  {
    id: 'windows-disk-format',
    pattern: /\b(?:format|diskpart)\b/i,
    reason: 'Refusing Windows disk formatting or partition management.',
    scanSource: 'command',
    platforms: ['win32'],
  },
  {
    id: 'windows-root-delete',
    pattern: /\b(?:rd|rmdir)\b[^;&|\n]*\/s[^;&|\n]*\/q[^;&|\n]*(?:[a-z]:[\\/]|\\\\)(?:\s|$|;|&|\|)/i,
    reason: 'Refusing recursive forced deletion of a Windows drive or UNC root.',
    platforms: ['win32'],
  },
];

const CONFIRM_RULES = [
  {
    id: 'privilege-escalation',
    pattern: /(?:^|[;&|\s])(?:[^\s;&|"']*\/)?(?:sudo|doas|su)(?=\s|$)/,
    reason: 'Privilege escalation (sudo/doas/su) requires explicit user confirmation.',
  },
  {
    id: 'recursive-rm',
    pattern: /\brm\s+-[a-zA-Z]*[rR]/,
    reason: 'Recursive rm command requires explicit user confirmation.',
  },
  {
    id: 'remote-pipe-shell',
    pattern: /\b(?:curl|wget)\b[^|\n]*\|\s*(?:[^\s;&|"']*\/)?(?:bash|zsh|dash|ksh|tcsh|csh|sh|python(?:[23])?|perl|ruby|node(?:js)?|php|lua)\b/i,
    reason: 'Piping a remote download into a shell or interpreter requires explicit user confirmation.',
  },
  {
    id: 'git-destructive',
    pattern: /\bgit\s+(?:push\b[^\n]*(?:--[ \t]*(?:force|force-with-lease)\b|\s-[ \t]*f(?:\s|$))|reset\s+--[ \t]*hard\b|clean\s+-[a-zA-Z]*[ \t]*f)/,
    reason: 'Destructive git operation (force push / hard reset / clean -f) requires confirmation.',
  },
  {
    id: 'npm-publish',
    pattern: /\b(?:npm|yarn|pnpm)\s+publish\b/,
    reason: 'Publishing packages requires explicit user confirmation.',
  },
  {
    id: 'mass-kill',
    pattern: /\b(?:kill\s+-9\s+-1|pkill\s+-9|killall\s+-9)\b/,
    reason: 'Force-killing processes requires explicit user confirmation.',
  },
  {
    id: 'sensitive-paths',
    pattern: /(?:~\/\.ssh|\$HOME\/\.ssh|\/etc\/|\/System\/|\/Library\/Launch)/,
    reason: 'Accessing or modifying sensitive system/SSH paths requires confirmation.',
    // Paths remain meaningful when quoted (e.g. cat "$HOME/.ssh/id_rsa").
    scanOriginal: true,
  },
  {
    id: 'macos-automation',
    pattern: /\b(?:osascript|launchctl)\b/,
    reason: 'System automation/service control (osascript/launchctl) requires confirmation.',
  },
  {
    id: 'windows-recursive-delete',
    pattern: /\b(?:rd|rmdir)\b[^;&|\n]*\/s\b|\b(?:del|erase)\b[^;&|\n]*\/s\b|\bRemove-Item\b[^;\n]*-Recurse\b/i,
    reason: 'Recursive Windows deletion requires explicit user confirmation.',
    platforms: ['win32'],
  },
  {
    id: 'windows-system-destructive',
    pattern: /\b(?:reg\s+delete|sc\s+delete|vssadmin\s+delete|bcdedit\b[^;\n]*(?:delete|set))|(?:\btaskkill\b[^;\n]*\/f\b)/i,
    reason: 'Windows registry, service, shadow-copy, boot or forced process changes require confirmation.',
    platforms: ['win32'],
  },
];

function shellTokens(command) {
  const tokens = [];
  let current = '';
  let currentStart = 0;
  let currentEnd = 0;
  let currentStarted = false;
  let quote = null;
  let escaping = false;

  const flush = () => {
    if (current) tokens.push({ value: current, start: currentStart, end: currentEnd });
    current = '';
    currentStarted = false;
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (escaping) {
      if (!currentStarted) {
        currentStart = i - 1;
        currentStarted = true;
      }
      current += ch;
      currentEnd = i + 1;
      escaping = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else {
        if (!currentStarted) {
          currentStart = i;
          currentStarted = true;
        }
        current += ch;
        currentEnd = i + 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (!currentStarted) {
        currentStart = i;
        currentStarted = true;
      }
      quote = ch;
      continue;
    }
    if (/\s|[;&|><]/.test(ch)) {
      flush();
      if (';&|><'.includes(ch)) tokens.push({ value: ch, start: i, end: i + 1 });
      continue;
    }
    if (!currentStarted) {
      currentStart = i;
      currentStarted = true;
    }
    current += ch;
    currentEnd = i + 1;
  }
  flush();
  return tokens;
}

/**
 * Locates `rm` targets that resolve to the filesystem root or the user's home
 * directory, including forms the regex rules can miss:
 *   rm -rf ~   rm -rf "$HOME"   rm -rf //   rm -rf /var/../   rm -rf ~/.
 * Returns a source span for diagnostics, or null.
 */
export function locateRmRootOrHome(command, scan = null) {
  const tokens = shellTokens(command);
  const executable = scan || analyzeShell(command);
  const home = path.resolve(os.homedir());
  const root = path.parse(home).root;
  const operators = new Set([';', '&', '|', '>', '<']);

  for (let i = 0; i < tokens.length; i += 1) {
    if (!/(?:^|\/)rm$/.test(tokens[i].value)) continue;
    // Only treat it as a command when the syntax-aware view agrees. This keeps
    // `printf 'rm -rf /'` from being mistaken for a deletion.
    const rmView = executable.commandView.slice(tokens[i].start, tokens[i].end).trim();
    if (!/(?:^|\/)rm$/i.test(rmView)) continue;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const token = tokens[j];
      if (operators.has(token.value)) break;
      if (token.value.startsWith('-')) continue;

      let target = token.value;
      if (target === '~' || target === '$HOME' || target === '${HOME}') {
        target = home;
      } else if (target.startsWith('~/')) {
        target = path.join(home, target.slice(2));
      } else if (target.startsWith('$HOME/')) {
        target = path.join(home, target.slice(6));
      } else if (target.startsWith('${HOME}/')) {
        target = path.join(home, target.slice(8));
      }

      if (target.endsWith('/*')) {
        target = target.slice(0, -2) || root;
      }
      if (!target) continue;

      const resolved = path.resolve(target);
      if (resolved === root || resolved === home) {
        return { offset: tokens[i].start, length: token.end - tokens[i].start };
      }
    }
  }
  return null;
}

/**
 * Locates recursive chmod/chown commands whose target resolves to filesystem
 * root, including `//` and `/var/..` forms that a literal regex would miss.
 */
export function locateChmodChownRoot(command, scan = null) {
  const tokens = shellTokens(command);
  const executable = scan || analyzeShell(command);
  const root = path.parse(path.resolve(os.homedir())).root;
  const operators = new Set([';', '&', '|', '>', '<']);

  for (let i = 0; i < tokens.length; i += 1) {
    const commandToken = tokens[i];
    if (!/(?:^|\/)(?:chmod|chown)$/i.test(commandToken.value)) continue;
    const commandView = executable.commandView.slice(commandToken.start, commandToken.end).trim();
    if (!/(?:^|\/)(?:chmod|chown)$/i.test(commandView)) continue;

    let recursive = false;
    for (let j = i + 1; j < tokens.length; j += 1) {
      const token = tokens[j];
      if (operators.has(token.value)) break;
      if (token.value.startsWith('-')) {
        if (/^-[a-zA-Z]*[rR][a-zA-Z]*$/i.test(token.value)
          || /^--recursive$/i.test(token.value)) recursive = true;
        continue;
      }
      if (!recursive || !token.value) continue;
      if (path.resolve(token.value) === root) {
        return { offset: commandToken.start, length: token.end - commandToken.start };
      }
    }
  }
  return null;
}

export function rmTargetsRootOrHome(command) {
  return Boolean(locateRmRootOrHome(command));
}

function describeSource(command, span) {
  if (!span) return null;
  const offset = Math.max(0, Math.min(span.offset, command.length));
  const before = command.slice(0, offset);
  const line = before.split('\n').length;
  const lastNewline = before.lastIndexOf('\n');
  const column = offset - lastNewline;
  let text = command.slice(offset, offset + Math.max(1, span.length || 1));
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 120) text = `${text.slice(0, 117)}...`;
  return { offset, line, column, length: Math.max(1, span.length || 1), text };
}

function decision(decisionValue, ruleId, reason, command, span) {
  const source = describeSource(command, span);
  const location = source ? ` at line ${source.line}, column ${source.column}: "${source.text}"` : '';
  return { decision: decisionValue, ruleId, reason: `${reason}${location}`, source };
}

export function isPathInsideRoot(targetPath, rootPath) {
  const resolvedRoot = path.resolve(rootPath);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedRoot) return true;
  const relative = path.relative(resolvedRoot, resolvedTarget);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function matchRule(rule, command, scan, platform = process.platform) {
  if (rule.platforms && !rule.platforms.includes(platform)) return null;
  // Path rules intentionally scan the original text: quoted paths are still
  // paths. Command rules scan the executable view so quoted data is ignored.
  if (rule.scanOriginal) {
    const match = command.match(rule.pattern);
    return match ? { match, offsets: null } : null;
  }
  if (rule.scanSource === 'command') {
    const match = scan.commandView.match(rule.pattern);
    return match ? { match, offsets: scan.commandViewOffsets } : null;
  }
  const match = scan.view.match(rule.pattern);
  return match ? { match, offsets: scan.viewOffsets } : null;
}

function sourceOffset(offsets, index, fallback) {
  if (!offsets) return fallback;
  if (offsets[index] >= 0) return offsets[index];
  for (let i = index; i >= 0; i -= 1) {
    if (offsets[i] >= 0) return offsets[i];
  }
  for (let i = index + 1; i < offsets.length; i += 1) {
    if (offsets[i] >= 0) return offsets[i];
  }
  return fallback;
}

function matchSpan(result) {
  const { match, offsets } = result;
  // Regexes include a leading separator for context; point diagnostics at the
  // command token itself rather than the preceding space/operator.
  const leading = match[0].match(/^[;&|\s]+/);
  const skip = leading ? leading[0].length : 0;
  const start = sourceOffset(offsets, match.index + skip, match.index + skip);
  const endIndex = match.index + Math.max(1, match[0].length);
  const end = sourceOffset(offsets, endIndex - 1, endIndex - 1) + 1;
  return { offset: start, length: Math.max(1, end - start) };
}

/**
 * Evaluates a shell command against safety rules and workspace bounds.
 * Returns { decision, ruleId?, reason?, source? } where `source` identifies the
 * offending line/column in the original command.
 *
 * Regex rules run against a syntax-aware executable view: quoted data,
 * comments and escaped separators are not mistaken for commands, while quoted
 * command names, interpreter arguments, `find -exec` payloads, security-critical
 * quoted arguments and dynamic expansions remain covered (or fail closed).
 */
export function evaluateCommandSafety(command, options = {}) {
  if (typeof command !== 'string' || !command.trim()) {
    return {
      decision: 'block',
      ruleId: 'empty-command',
      reason: 'Command must be a non-empty string.',
    };
  }

  const platform = options.platform || process.platform;
  let scan;
  try {
    // The shared lexer is POSIX-oriented. Preserve Windows path separators as
    // ordinary characters during analysis, then restore them in both views.
    const analysisCommand = platform === 'win32' ? command.replace(/\\/g, '\uE000') : command;
    scan = analyzeShell(analysisCommand);
    if (platform === 'win32') {
      scan.view = scan.view.replace(/\uE000/g, '\\');
      scan.commandView = scan.commandView.replace(/\uE000/g, '\\');
      if (/%[^%\s]+%|%[A-Za-z_][A-Za-z0-9_]*|![^!\s]+!|\^/.test(scan.commandView)) {
        return decision('block', 'unresolved-windows-syntax',
          'Cannot validate computed or escaped Windows command names.',
          command, { offset: 0, length: 1 });
      }
    }
  } catch (error) {
    return decision(
      'block',
      'unresolved-shell-syntax',
      `Cannot validate shell command: ${error.message}`,
      command,
      { offset: 0, length: 1 },
    );
  }

  const rmMatch = locateRmRootOrHome(command, scan);
  if (rmMatch) {
    return decision(
      'block',
      'rm-root-or-home',
      'Refusing recursive deletion targeting root (/) or home (~/$HOME).',
      command,
      rmMatch,
    );
  }

  const chmodMatch = locateChmodChownRoot(command, scan);
  if (chmodMatch) {
    return decision(
      'block',
      'chmod-chown-root',
      'Refusing recursive permission/ownership change targeting filesystem root.',
      command,
      chmodMatch,
    );
  }

  for (const rule of BLOCK_RULES) {
    const match = matchRule(rule, command, scan, options.platform || process.platform);
    if (match) {
      return decision('block', rule.id, rule.reason, command, matchSpan(match));
    }
  }

  if (scan.issues.length) {
    const issue = scan.issues[0];
    return decision(
      'block',
      'unresolved-shell-syntax',
      `Cannot validate shell command: ${issue.reason}`,
      command,
      issue,
    );
  }

  if (options.workspaceRoot && options.cwd) {
    if (!isPathInsideRoot(options.cwd, options.workspaceRoot)) {
      return {
        decision: 'confirm',
        ruleId: 'outside-workspace',
        reason: `Working directory "${options.cwd}" is outside workspaceRoot "${options.workspaceRoot}".`,
      };
    }
  }

  for (const rule of CONFIRM_RULES) {
    const match = matchRule(rule, command, scan, options.platform || process.platform);
    if (match) {
      return decision('confirm', rule.id, rule.reason, command, matchSpan(match));
    }
  }

  return { decision: 'allow' };
}
