import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAgentSystemPrompt,
  parseCommandPayload,
  extractCommandsFromMarkdown,
  extractCommandsFromMessageDom,
  formatToolResult,
  extractBareJsonCommands,
  COMMAND_LANGUAGES,
  commandCorrelation,
  resultMatchesCommand,
} from '../../extension/shared/protocol.js';

test('COMMAND_LANGUAGES contains expected tags', () => {
  assert.ok(COMMAND_LANGUAGES.has('turtle-cmd'));
  assert.ok(COMMAND_LANGUAGES.has('turtles-exec'));
  assert.ok(COMMAND_LANGUAGES.has('turtle-tool'));
});

test('buildAgentSystemPrompt returns non-empty string', () => {
  const prompt = buildAgentSystemPrompt({ platform: 'darwin', shell: '/bin/zsh', cwd: '/tmp/app' });
  assert.ok(prompt.includes('turtle-cmd'));
  assert.ok(prompt.includes('/tmp/app'));
});

test('agent prompt establishes direct operation and no connector discovery', () => {
  const prompt = buildAgentSystemPrompt({ platform: 'linux', shell: '/bin/bash', cwd: '/workspace' });
  assert.match(prompt, /issue `turtle-cmd` commands directly/);
  assert.match(prompt, /automatically returns its `turtle-result`/);
  assert.match(prompt, /No connector, MCP, plugin or tool discovery\/setup is needed/);
  assert.match(prompt, /human intervenes only for authorization, direction or exceptional recovery/);
  assert.match(prompt, /literal executable names such as `node`, `npm` and `go`/);
});

test('result correlation requires exact session, turn, sequence and idempotency key', () => {
  const command = { turnId: 'turn-7', seq: 3, idempotencyKey: 'step-3' };
  const correlation = commandCorrelation(command);
  assert.deepEqual(correlation, { turnId: 'turn-7', seq: 3, idempotencyKey: 'step-3' });
  const result = { sessionId: 'tab-7', ...correlation, status: 'completed' };
  assert.equal(resultMatchesCommand(result, command, 'step-3', 'tab-7'), true);
  assert.equal(resultMatchesCommand({ ...result, sessionId: 'tab-8' }, command, 'step-3', 'tab-7'), false);
  assert.equal(resultMatchesCommand({ ...result, turnId: 'turn-6' }, command, 'step-3', 'tab-7'), false);
  assert.equal(resultMatchesCommand({ ...result, seq: 2 }, command, 'step-3', 'tab-7'), false);
  assert.equal(resultMatchesCommand({ ...result, idempotencyKey: 'step-2' }, command, 'step-3', 'tab-7'), false);
  assert.equal(resultMatchesCommand({ sessionId: 'tab-7', status: 'completed' }, command, 'step-3', 'tab-7'), false);
});

test('parseCommandPayload parses valid JSON object with cmd', () => {
  const result = parseCommandPayload(JSON.stringify({ cmd: 'ls -la', cwd: 'src', reason: 'inspect' }));
  assert.deepEqual(result, {
    cmd: 'ls -la',
    cwd: 'src',
    timeoutMs: null,
    reason: 'inspect',
    turnId: null,
    seq: null,
    idempotencyKey: null,
  });
});

test('parseCommandPayload handles "command" alias', () => {
  const result = parseCommandPayload(JSON.stringify({ command: 'pwd' }));
  assert.ok(result);
  assert.equal(result.cmd, 'pwd');
});

test('parseCommandPayload returns null for missing cmd', () => {
  assert.equal(parseCommandPayload('{"foo": "bar"}'), null);
});

test('parseCommandPayload returns null for empty string', () => {
  assert.equal(parseCommandPayload(''), null);
});

test('extractCommandsFromMarkdown finds turtle-cmd blocks', () => {
  const md = [
    'Here is a command:',
    '```turtle-cmd',
    '{"cmd": "npm test", "reason": "run tests"}',
    '```',
    'Some more text.',
  ].join('\n');
  const cmds = extractCommandsFromMarkdown(md);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].cmd, 'npm test');
  assert.equal(cmds[0].reason, 'run tests');
  assert.equal(cmds[0].lang, 'turtle-cmd');
});

test('extractCommandsFromMarkdown finds turtles-exec blocks', () => {
  const md = '```turtles-exec\n{"cmd": "echo hello"}\n```';
  const cmds = extractCommandsFromMarkdown(md);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].cmd, 'echo hello');
});

test('extractCommandsFromMarkdown returns empty for no turtle blocks', () => {
  const md = '```bash\necho hello\n```';
  const cmds = extractCommandsFromMarkdown(md);
  assert.equal(cmds.length, 0);
});

function fakePre(rawCode, opts = {}) {
  const codeEl = {
    className: opts.codeClass || '',
    textContent: rawCode,
    getAttribute: () => null,
  };
  return {
    className: opts.preClass || '',
    parentElement: { className: opts.parentClass || '', getAttribute: () => null },
    getAttribute: (name) => (name === 'data-language' ? opts.dataLanguage || null : null),
    querySelector: (selector) => {
      if (selector === 'code') return codeEl;
      if (selector === '[data-testid="code-language"]' || selector === 'header') {
        return opts.headerText ? { textContent: opts.headerText } : null;
      }
      return null;
    },
  };
}

test('extractCommandsFromMessageDom detects turtle tags on ancestors and headers', () => {
  const pre = fakePre('{"cmd": "pwd"}', { parentClass: 'code-block language-turtle-cmd' });
  const msg = { querySelectorAll: () => [pre] };
  const cmds = extractCommandsFromMessageDom(msg);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].cmd, 'pwd');

  const headerPre = fakePre('{"cmd": "whoami"}', { headerText: 'turtles-exec' });
  const cmds2 = extractCommandsFromMessageDom({ querySelectorAll: () => [headerPre] });
  assert.equal(cmds2.length, 1);
  assert.equal(cmds2[0].lang, 'turtles-exec');
});

test('id attributes on rendered code fences do not break detection', () => {
  const pre = fakePre('{"cmd":"pwd"}', { codeClass: 'language-turtle-cmd' });
  pre.id = 'code-block-42';
  pre.setAttribute = (name) => (name === 'id' ? 'code-block-42' : null);
  const cmds = extractCommandsFromMessageDom({ querySelectorAll: () => [pre] });
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].cmd, 'pwd');
  assert.equal(cmds[0].lang, 'turtle-cmd');
});

test('extractCommandsFromMessageDom ignores ordinary JSON with a cmd key', () => {
  const pre = fakePre('{"cmd": "echo hello", "other": 1}');
  assert.deepEqual(extractCommandsFromMessageDom({ querySelectorAll: () => [pre] }), []);
});

test('extractCommandsFromMessageDom accepts untagged JSON with a turtles marker', () => {
  const pre = fakePre('{"cmd": "echo hello", "reason": "say hello"}');
  const cmds = extractCommandsFromMessageDom({ querySelectorAll: () => [pre] });
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].reason, 'say hello');
});

test('extractCommandsFromMarkdown finds bare JSON when the model ignores the fence', () => {
  const md = '{"cmd":"echo TURTLES_EXECUTION_SUCCESS; hostname","reason":"verify","cwd":"/tmp","timeoutMs":10000,"turnId":"t-2","seq":1,"idempotencyKey":"t-2-1"}';
  const cmds = extractCommandsFromMarkdown(md);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].cmd, 'echo TURTLES_EXECUTION_SUCCESS; hostname');
  assert.equal(cmds[0].idempotencyKey, 't-2-1');
});

test('extractBareJsonCommands ignores ordinary and prose-wrapped JSON', () => {
  assert.deepEqual(extractBareJsonCommands('{"cmd":"echo hi","other":1}'), []);
  assert.deepEqual(extractBareJsonCommands('{"cmd":"echo hi","type":"request"}'), []);
  assert.deepEqual(extractBareJsonCommands('{"cmd":"echo hi","payload":{}}'), []);
  assert.deepEqual(extractBareJsonCommands('{"cmd":"echo hi","v":2}'), []);
  assert.deepEqual(extractBareJsonCommands('{"foo":"bar"}'), []);
  assert.deepEqual(extractBareJsonCommands(
    'Example: {"cmd":"echo hi","reason":"do not execute examples"}',
  ), []);

  const cmds = extractBareJsonCommands('{"cmd":"echo \\"{oops}\\"","reason":"nested braces"}');
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].cmd, 'echo "{oops}"');
});

test('extractCommandsFromMessageDom finds bare JSON only when it is the whole message', () => {
  const msgEl = {
    querySelectorAll: () => [],
    textContent: ' {"cmd":"pwd","reason":"check cwd"} ',
    isConnected: true,
  };
  const cmds = extractCommandsFromMessageDom(msgEl);
  assert.equal(cmds.length, 1);
  assert.equal(cmds[0].cmd, 'pwd');
  assert.equal(cmds[0].anchorEl, msgEl);

  msgEl.textContent = 'Sure — {"cmd":"pwd","reason":"check cwd"}';
  assert.deepEqual(extractCommandsFromMessageDom(msgEl), []);
});

test('extractCommandsFromMarkdown deduplicates fenced and bare copies', () => {
  const payload = '{"cmd":"echo once","reason":"single execution"}';
  const md = `\`\`\`turtle-cmd\n${payload}\n\`\`\`\n${payload}`;
  assert.equal(extractCommandsFromMarkdown(md).length, 1);
});

test('formatToolResult includes expected fields for successful run', () => {
  const result = formatToolResult({
    status: 'completed',
    exitCode: 0,
    cwd: '/tmp/app',
    durationMs: 142,
    stdout: 'hello world',
    stderr: '',
  });
  assert.ok(result.includes('status: completed'));
  assert.ok(result.includes('exit_code: 0'));
  assert.ok(result.includes('cwd: /tmp/app'));
  assert.ok(result.includes('hello world'));
  assert.ok(result.startsWith('```turtle-result'));
  assert.ok(result.endsWith('```'));
});

test('formatToolResult includes stderr for failed run', () => {
  const result = formatToolResult({
    status: 'completed',
    exitCode: 1,
    cwd: '/tmp',
    durationMs: 10,
    stdout: '',
    stderr: 'command not found: foobar',
  });
  assert.ok(result.includes('exit_code: 1'));
  assert.ok(result.includes('command not found: foobar'));
});

test('formatToolResult extends the fence when output contains backticks', () => {
  const result = formatToolResult({
    status: 'completed',
    exitCode: 0,
    stdout: 'saved:\n```js\nconsole.log(1)\n```',
  });
  assert.ok(result.startsWith('````turtle-result'));
  assert.ok(result.endsWith('````'));
  assert.ok(result.includes('```js'));
});

test('formatToolResult marks truncated output', () => {
  const result = formatToolResult({
    status: 'completed',
    exitCode: 0,
    cwd: '/tmp',
    durationMs: 5,
    stdout: 'ok',
    stderr: '',
    truncated: true,
  });
  assert.ok(result.includes('truncated: true'));
});
