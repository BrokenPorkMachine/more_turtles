import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ENVELOPE_LANGUAGE,
  PROTOCOL_VERSION,
  decodeEnvelopes,
  encodeEnvelope,
  envelopeToCommand,
  isDoneSignal,
  makeCommandEnvelope,
  makeDoneEnvelope,
  makeResultEnvelope,
  validateEnvelope,
} from '../shared/envelope.js';
import {
  extractCommandsFromMarkdown,
  formatToolResult,
} from '../shared/protocol.js';

test('command envelope encodes and decodes with all structured fields', () => {
  const env = makeCommandEnvelope({
    cmd: 'pwd',
    reason: 'show cwd',
    turnId: 'turn-1',
    seq: 3,
    idempotencyKey: 'step-3',
  });
  assert.equal(env.v, PROTOCOL_VERSION);
  assert.equal(env.type, 'cmd');

  const decoded = decodeEnvelopes(encodeEnvelope(env));
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0], env);

  const cmd = envelopeToCommand(decoded[0]);
  assert.equal(cmd.cmd, 'pwd');
  assert.equal(cmd.turnId, 'turn-1');
  assert.equal(cmd.seq, 3);
  assert.equal(cmd.idempotencyKey, 'step-3');
});

test('decodeEnvelopes ignores malformed and unsupported blocks', () => {
  const text = [
    '```turtles-v2',
    '{not json}',
    '```',
    '```turtles-v2',
    JSON.stringify({ v: 99, type: 'cmd' }),
    '```',
    '```javascript',
    'console.log(1)',
    '```',
  ].join('\n');
  assert.deepEqual(decodeEnvelopes(text), []);
});

test('done and result envelopes are recognised', () => {
  const done = makeDoneEnvelope({ turnId: 'turn-1', summary: 'all done' });
  assert.equal(isDoneSignal(encodeEnvelope(done)), true);
  assert.equal(isDoneSignal('```turtle-done\n{"ok": true}\n```'), true);
  assert.equal(isDoneSignal(JSON.stringify(makeDoneEnvelope({ summary: 'bare done' }))), true);
  assert.equal(isDoneSignal('Nothing to do here.'), false);

  const result = makeResultEnvelope({ status: 'completed', stdout: 'ok', exitCode: 0 }, {
    turnId: 'turn-1',
    idempotencyKey: 'step-3',
  });
  assert.equal(validateEnvelope(result).type, 'result');
  assert.equal(decodeEnvelopes(encodeEnvelope(result))[0].turnId, 'turn-1');
});

test('markdown extraction accepts structured v2 command envelopes', () => {
  const env = makeCommandEnvelope({ cmd: 'echo v2', reason: 'verify', seq: 1 });
  const commands = extractCommandsFromMarkdown(`Before\n${encodeEnvelope(env)}\nAfter`);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'echo v2');
  assert.equal(commands[0].seq, 1);
  assert.ok(commands[0].idempotencyKey);
});

test('formatToolResult includes structured correlation fields', () => {
  const out = formatToolResult({
    status: 'completed',
    exitCode: 0,
    stdout: 'done',
    turnId: 'turn-7',
    seq: 4,
    idempotencyKey: 'step-4',
    checkpointId: 'cp-1',
    redaction: { redacted: true, kinds: ['aws-key'] },
  });
  assert.match(out, /turn_id: turn-7/);
  assert.match(out, /seq: 4/);
  assert.match(out, /idempotency_key: step-4/);
  assert.match(out, /checkpoint_id: cp-1/);
  assert.match(out, /redacted: aws-key/);
});

test('legacy turtle-cmd blocks still parse structured fields', () => {
  const md = '```turtle-cmd\n{"cmd":"ls","reason":"list","turnId":"t9","seq":2,"idempotencyKey":"k2"}\n```';
  const [cmd] = extractCommandsFromMarkdown(md);
  assert.equal(cmd.turnId, 't9');
  assert.equal(cmd.seq, 2);
  assert.equal(cmd.idempotencyKey, 'k2');
});

test('ENVELOPE_LANGUAGE is exported for adapters', () => {
  assert.equal(ENVELOPE_LANGUAGE, 'turtles-v2');
});
