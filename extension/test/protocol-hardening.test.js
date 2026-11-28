import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCommandEnvelope } from '../shared/envelope.js';
import {
  COMMAND_LANGUAGES,
  extractBareJsonCommands,
  extractCommandsFromMarkdown,
  extractCommandsFromMessageDom,
  parseCommandPayload,
} from '../shared/protocol.js';

function legacyPayload(cmd = 'echo ok', extra = {}) {
  return JSON.stringify({ cmd, reason: 'verify behavior', ...extra });
}

function fakePre(rawCode, options = {}) {
  const code = {
    className: options.codeClass || '',
    textContent: rawCode,
    getAttribute: () => null,
  };
  return {
    className: options.preClass || '',
    parentElement: { className: options.parentClass || '', getAttribute: () => null },
    getAttribute: (name) => (name === 'data-language' ? options.dataLanguage || null : null),
    querySelector: (selector) => {
      if (selector === 'code') return code;
      if (selector === '[data-testid="code-language"]' || selector === 'header') {
        return options.headerText ? { textContent: options.headerText } : null;
      }
      return null;
    },
  };
}

function fakeMessage(preNodes, textContent) {
  return {
    querySelectorAll: (selector) => (selector === 'pre' ? preNodes : []),
    textContent,
  };
}

test('bare legacy JSON is accepted only as the entire trimmed reply', () => {
  const payload = legacyPayload('pwd');
  const commands = extractBareJsonCommands(` \n${payload}\n `);

  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'pwd');
  assert.equal(commands[0].reason, 'verify behavior');
  assert.deepEqual(extractCommandsFromMarkdown(`\n${payload}\n`), [
    { lang: 'json', ...commands[0] },
  ]);
});

test('prose-wrapped legacy examples are never execution candidates', () => {
  const payload = legacyPayload('rm -rf build');
  const examples = [
    `For example:\n${payload}`,
    `${payload}\nThis is only an example.`,
    `Sure — ${payload}`,
  ];

  for (const example of examples) {
    assert.deepEqual(extractBareJsonCommands(example), [], example);
    assert.deepEqual(extractCommandsFromMarkdown(example), [], example);
  }
});

test('multiple bare JSON objects are rejected', () => {
  const first = legacyPayload('echo first');
  const second = legacyPayload('echo second');

  assert.deepEqual(extractBareJsonCommands(`${first}\n${second}`), []);
  assert.deepEqual(extractBareJsonCommands(`${first}${second}`), []);
  assert.deepEqual(extractCommandsFromMarkdown(`${first}\n${second}`), []);
});

test('bare legacy JSON requires a non-empty reason rather than correlation markers', () => {
  const insufficient = [
    { cmd: 'pwd' },
    { cmd: 'pwd', cwd: '/tmp' },
    { cmd: 'pwd', timeoutMs: 1000 },
    { cmd: 'pwd', turnId: 'turn-1' },
    { cmd: 'pwd', seq: 1 },
    { cmd: 'pwd', idempotencyKey: 'step-1' },
    { cmd: 'pwd', reason: '   ' },
  ];

  for (const payload of insufficient) {
    assert.deepEqual(extractBareJsonCommands(JSON.stringify(payload)), []);
  }
});

test('untagged JSON fences do not execute in raw markdown', () => {
  const payload = legacyPayload('echo untagged');
  const fences = [
    `\`\`\`json\n${payload}\n\`\`\``,
    `\`\`\`\n${payload}\n\`\`\``,
    `~~~json\n${payload}\n~~~`,
  ];

  for (const fence of fences) {
    assert.deepEqual(extractCommandsFromMarkdown(fence), []);
  }
});

test('explicit legacy command fences remain supported without a reason', () => {
  for (const lang of COMMAND_LANGUAGES) {
    const commands = extractCommandsFromMarkdown(`\`\`\`${lang}\n{"cmd":"pwd"}\n\`\`\``);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].cmd, 'pwd');
    assert.equal(commands[0].lang, lang);
  }
});

test('all fenced regions are excluded from the bare fallback', () => {
  const explicit = `\`\`\`turtle-cmd\n${legacyPayload('echo explicit')}\n\`\`\``;
  const untagged = `\`\`\`json\n${legacyPayload('echo untagged')}\n\`\`\``;
  const bare = legacyPayload('echo bare');

  const commands = extractCommandsFromMarkdown(`${explicit}\n${untagged}\n${bare}`);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'echo explicit');
});

test('whole-message v2 envelopes execute but prose and multiples do not', () => {
  const envelope = makeCommandEnvelope({ cmd: 'echo v2', reason: 'verify structured command' });
  const payload = JSON.stringify(envelope);

  const commands = extractBareJsonCommands(`\n${payload}\n`);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'echo v2');
  assert.deepEqual(extractBareJsonCommands(`Here is an envelope:\n${payload}`), []);
  assert.deepEqual(extractBareJsonCommands(`${payload}\n${payload}`), []);
});

test('DOM untagged pre fallback requires a reason while explicit tags do not', () => {
  const untagged = fakeMessage([
    fakePre(JSON.stringify({ cmd: 'pwd', cwd: '/tmp' })),
  ]);
  assert.deepEqual(extractCommandsFromMessageDom(untagged), []);

  const compatible = fakeMessage([
    fakePre(legacyPayload('pwd')),
  ]);
  const compatibleCommands = extractCommandsFromMessageDom(compatible);
  assert.equal(compatibleCommands.length, 1);
  assert.equal(compatibleCommands[0].lang, 'json');

  const explicit = fakeMessage([
    fakePre('{"cmd":"pwd"}', { codeClass: 'language-turtle-cmd' }),
  ]);
  const explicitCommands = extractCommandsFromMessageDom(explicit);
  assert.equal(explicitCommands.length, 1);
  assert.equal(explicitCommands[0].lang, 'turtle-cmd');
});

test('DOM plain-text fallback obeys the whole-message rule', () => {
  const payload = legacyPayload('pwd');
  const whole = fakeMessage([], ` \n${payload}\n `);
  const commands = extractCommandsFromMessageDom(whole);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].preEl, null);
  assert.ok('anchorEl' in commands[0]);
  assert.equal(commands[0].anchorEl, whole);

  assert.deepEqual(extractCommandsFromMessageDom(fakeMessage([], `Sure — ${payload}`)), []);
  assert.deepEqual(extractCommandsFromMessageDom(fakeMessage([], `${payload}\n${payload}`)), []);
});

test('fenced and bare copies of the same command are deduplicated', () => {
  const payload = legacyPayload('echo once');
  const markdown = `\`\`\`turtle-cmd\n${payload}\n\`\`\`\n${payload}`;
  assert.equal(extractCommandsFromMarkdown(markdown).length, 1);

  const pre = fakePre(payload);
  const message = fakeMessage([pre], payload);
  const commands = extractCommandsFromMessageDom(message);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].preEl, pre);
});

test('explicit Run JSON payload parsing remains permissive', () => {
  const raw = JSON.stringify({ command: 'pwd', cwd: '/tmp' });
  const parsed = parseCommandPayload(raw) || extractBareJsonCommands(raw)[0];

  assert.ok(parsed);
  assert.equal(parsed.cmd, 'pwd');
  assert.equal(parsed.cwd, '/tmp');
  assert.equal(parsed.reason, '');
});
