import test from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, redactResult, StreamRedactor } from '../src/redaction.js';

function collectStream(stream, chunks) {
  return chunks.map((chunk) => stream.push(chunk).text).join('') + stream.flush().text;
}

function assertHidden(text, secrets) {
  for (const secret of secrets) {
    assert.equal(text.includes(secret), false, 'a synthetic credential was exposed');
  }
}

test('redacts common credential formats', () => {
  const awsKey = 'AKIAIOSFODNN7EXAMPLE';
  const githubToken = 'ghp_abcdefghijklmnopqrstuvwxyz1234567890';
  const bearer = 'abcdefghijklmnopqrstuvwxyz123456';
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.abcdefghijklmnop';
  const input = [
    `AWS_KEY=${awsKey}`,
    `token: ${githubToken}`,
    `Authorization: Bearer ${bearer}`,
    `JWT: ${jwt}`,
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'AAAA',
    '-----END OPENSSH PRIVATE KEY-----',
  ].join('\n');
  const result = redactSecrets(input);
  assert.equal(result.redacted, true);
  assertHidden(result.text, [awsKey, githubToken, bearer, jwt, 'AAAA']);
  assert.ok(result.text.includes('[REDACTED PRIVATE KEY]'));
  assert.ok(result.kinds.includes('aws-key'));
  assert.ok(result.kinds.includes('github-token'));
  assert.ok(result.kinds.includes('bearer'));
  assert.ok(result.kinds.includes('jwt'));
  assert.ok(result.kinds.includes('private-key'));
});

test('leaves ordinary output untouched and is idempotent', () => {
  const plain = 'Build succeeded\n2 files changed\n';
  assert.deepEqual(redactSecrets(plain), { text: plain, redacted: false, kinds: [] });
  const once = redactSecrets('API_KEY=supersecret123');
  const twice = redactSecrets(once.text);
  assert.equal(twice.text, once.text);
  assert.deepEqual(twice.kinds, []);
});

test('redacts exported secret assignments', () => {
  const result = redactSecrets('export AWS_SECRET_ACCESS_KEY=supersecret123');
  assert.equal(result.redacted, true);
  assertHidden(result.text, ['supersecret123']);
  assert.match(result.text, /AWS_SECRET_ACCESS_KEY=\[REDACTED\]/);
  assert.deepEqual(result.kinds, ['secret-assignment']);
});

test('redacts quoted shell assignments without exposing spaces or quotes', () => {
  const secret = 'synthetic quoted value 123';
  const cases = [
    [`export API_KEY="${secret}"`, 'API_KEY="[REDACTED]"'],
    [`PASSWORD='${secret}'`, "PASSWORD='[REDACTED]'"],
    [`export API_KEY = "${secret}"`, 'API_KEY = "[REDACTED]"'],
    [`printf '%s' API_KEY="${secret}"`, 'API_KEY="[REDACTED]"'],
  ];
  for (const [input, expected] of cases) {
    const result = redactSecrets(input);
    assert.equal(result.redacted, true);
    assertHidden(result.text, [secret]);
    assert.ok(result.text.includes(expected));
    assert.ok(result.kinds.includes('secret-assignment'));
  }
});

test('redacts quoted JSON and YAML keys while preserving mapping syntax', () => {
  const cases = [
    ['{"api_key":"synthetic-json-value"}', '"api_key":"[REDACTED]"'],
    ['{"nested":{"api_key": "synthetic-json-value"}}', '"api_key": "[REDACTED]"'],
    ['api_key: "synthetic yaml value"', 'api_key: "[REDACTED]"'],
    ["api-key: 'synthetic yaml value'", "api-key: '[REDACTED]'"],
    ['- password: "synthetic yaml value"', 'password: "[REDACTED]"'],
    ['--api-key=synthetic-cli-value', '--api-key=[REDACTED]'],
  ];
  for (const [input, expected] of cases) {
    const result = redactSecrets(input);
    assert.equal(result.redacted, true);
    assertHidden(result.text, ['synthetic-json-value', 'synthetic yaml value', 'synthetic-cli-value']);
    assert.ok(result.text.includes(expected));
  }
});

test('handles escaped quotes, backslashes and concatenated quoted values', () => {
  const doubleSecret = 'synthetic \\"quoted\\" \\\\ value';
  const doubleResult = redactSecrets(`API_KEY="${doubleSecret}"`);
  assertHidden(doubleResult.text, [doubleSecret, 'quoted', 'synthetic']);
  assert.equal(doubleResult.text, 'API_KEY="[REDACTED]"');

  const singleSecret = "synthetic \\'quoted\\' value";
  const singleResult = redactSecrets(`PASSWORD='${singleSecret}'`);
  assertHidden(singleResult.text, [singleSecret, 'quoted', 'synthetic']);
  assert.equal(singleResult.text, "PASSWORD='[REDACTED]'");

  const yamlResult = redactSecrets("password: 'synthetic ''quoted'' value'");
  assertHidden(yamlResult.text, ['synthetic', 'quoted']);
  assert.equal(yamlResult.text, "password: '[REDACTED]'");

  const shellResult = redactSecrets("PASSWORD='synthetic'\\''continuation'");
  assertHidden(shellResult.text, ['synthetic', 'continuation']);
  assert.equal(shellResult.text, "PASSWORD='[REDACTED]'");
});

test('redacts unquoted values with separator spaces and YAML scalar spaces', () => {
  const shell = redactSecrets('export API_KEY = synthetic-value --flag');
  assert.equal(shell.text, 'export API_KEY = [REDACTED] --flag');
  assertHidden(shell.text, ['synthetic-value']);

  const yaml = redactSecrets('password: synthetic value with spaces # comment');
  assert.equal(yaml.text, 'password: [REDACTED]');
  assertHidden(yaml.text, ['synthetic', 'spaces']);
});

test('redacts unterminated quoted assignments and private keys', () => {
  const assignment = redactSecrets('API_KEY="synthetic unterminated value');
  assert.equal(assignment.text, 'API_KEY="[REDACTED]"');
  assertHidden(assignment.text, ['synthetic', 'unterminated']);

  const key = redactSecrets([
    '-----BEGIN RSA PRIVATE KEY-----',
    'synthetic-key-material',
    '-----END OPENSSH PRIVATE KEY-----',
  ].join('\n'));
  assert.equal(key.text, '[REDACTED PRIVATE KEY]');
  assertHidden(key.text, ['synthetic-key-material']);
  assert.deepEqual(key.kinds, ['private-key']);
});

test('does not treat ordinary JSON or YAML as secret assignments', () => {
  const plain = '{"name":"turtles","count":2}\nstatus: ready\n';
  assert.deepEqual(redactSecrets(plain), { text: plain, redacted: false, kinds: [] });
});

test('redactResult replaces secrets in stdout, stderr and error', () => {
  const result = redactResult({
    stdout: 'API_KEY="synthetic-stdout-value"',
    stderr: "PASSWORD='synthetic-stderr-value'",
    error: 'Bearer synthetic-error-token-123456',
    cwd: '/tmp',
  });
  assertHidden(`${result.stdout}\n${result.stderr}\n${result.error}`, [
    'synthetic-stdout-value',
    'synthetic-stderr-value',
    'synthetic-error-token-123456',
  ]);
  assert.equal(result.cwd, '/tmp');
  assert.equal(result.redaction.redacted, true);
  assert.ok(result.redaction.kinds.includes('secret-assignment'));
  assert.ok(result.redaction.kinds.includes('bearer'));
});

test('redactResult can truncate only after redaction and retains metadata', () => {
  let truncationInput = '';
  const result = redactResult({
    stdout: 'API_KEY="synthetic-truncation-value"',
    stderr: 'ordinary stderr',
  }, {
    truncate(text) {
      truncationInput = text;
      return { text: text.slice(0, 8), truncated: true };
    },
  });
  assertHidden(truncationInput, ['synthetic-truncation-value']);
  assertHidden(result.stdout, ['synthetic-truncation-value']);
  assert.equal(result.truncated, true);
  assert.equal(result.redaction.redacted, true);
  assert.ok(result.redaction.kinds.includes('secret-assignment'));
});

test('redactResult defensively redacts text returned by the truncator', () => {
  const result = redactResult({ stdout: 'ordinary' }, {
    truncate: () => ({ text: 'PASSWORD="synthetic-injected-value"', truncated: false }),
  });
  assertHidden(result.stdout, ['synthetic-injected-value']);
  assert.equal(result.redaction.redacted, true);
  assert.ok(result.redaction.kinds.includes('secret-assignment'));
  assert.equal(result.truncated, false);
});

test('StreamRedactor redacts secrets split across chunks', () => {
  const stream = new StreamRedactor();
  const first = stream.push('AWS_KEY=AKIA');
  const second = stream.push('IOSFODNN7EXAMPLE done\n');
  const rest = stream.flush();
  const combined = `${first.text}${second.text}${rest.text}`;
  assertHidden(combined, ['AKIAIOSFODNN7EXAMPLE']);
  assert.match(combined, /\[REDACTED AWS KEY\]/);
});

test('StreamRedactor handles every two-chunk split of credential lines', () => {
  const cases = [
    {
      input: 'export API_KEY="synthetic quoted stream value"\n',
      secrets: ['synthetic quoted stream value'],
    },
    {
      input: '{"api_key":"synthetic-json-stream-value"}\n',
      secrets: ['synthetic-json-stream-value'],
    },
    {
      input: "PASSWORD='synthetic \\'escaped\\' stream value'\n",
      secrets: ['synthetic', 'escaped', 'stream value'],
    },
    {
      input: 'Authorization: Bearer synthetic-stream-token-123456\n',
      secrets: ['synthetic-stream-token-123456'],
    },
  ];
  for (const { input, secrets } of cases) {
    for (let split = 1; split < input.length; split += 1) {
      const stream = new StreamRedactor();
      const combined = collectStream(stream, [input.slice(0, split), input.slice(split)]);
      assertHidden(combined, secrets);
    }
  }
});

test('StreamRedactor handles one-character chunks and multiple lines', () => {
  const input = [
    'API_KEY="synthetic first value"',
    '{"password":"synthetic-second-value"}',
    'ordinary line',
    '',
  ].join('\n');
  const stream = new StreamRedactor();
  const combined = collectStream(stream, [...input]);
  assertHidden(combined, ['synthetic first value', 'synthetic-second-value']);
  assert.ok(combined.includes('ordinary line'));
});

test('StreamRedactor handles multiline quoted values at every split and bound', () => {
  const input = [
    'API_KEY="synthetic first line',
    'synthetic second line"',
    'normal',
    '',
  ].join('\n');
  for (const maxPendingChars of [16, 64]) {
    for (let split = 1; split < input.length; split += 1) {
      const stream = new StreamRedactor(maxPendingChars);
      const combined = collectStream(stream, [input.slice(0, split), input.slice(split)]);
      assertHidden(combined, ['synthetic first line', 'synthetic second line']);
      assert.ok(combined.includes('normal'));
      assert.ok(stream.pending.length <= stream.maxPendingChars);
    }
  }
});

test('StreamRedactor holds private key blocks until the END line', () => {
  const stream = new StreamRedactor();
  const first = stream.push('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n');
  assert.equal(first.text, '');
  const second = stream.push('-----END OPENSSH PRIVATE KEY-----\n');
  const combined = `${first.text}${second.text}${stream.flush().text}`;
  assert.match(combined, /\[REDACTED PRIVATE KEY\]/);
  assert.ok(!combined.includes('AAAA'));
});

test('StreamRedactor handles every split point in a private key block', () => {
  const input = [
    'before',
    '-----BEGIN OPENSSH PRIVATE KEY-----',
    'synthetic-key-body',
    '-----END OPENSSH PRIVATE KEY-----',
    'after',
    '',
  ].join('\n');
  for (let split = 1; split < input.length; split += 1) {
    const stream = new StreamRedactor();
    const combined = collectStream(stream, [input.slice(0, split), input.slice(split)]);
    assertHidden(combined, ['synthetic-key-body']);
    assert.ok(combined.includes('before'));
    assert.ok(combined.includes('after'));
    assert.match(combined, /\[REDACTED PRIVATE KEY\]/);
  }
});

test('StreamRedactor redacts an unterminated private key on flush', () => {
  const stream = new StreamRedactor();
  const first = stream.push('-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n');
  assert.equal(first.text, '');
  const flushed = stream.flush();
  assert.match(flushed.text, /\[REDACTED PRIVATE KEY\]/);
  assert.ok(!flushed.text.includes('AAAA'));
});

test('StreamRedactor bounds pending text without leaking secrets', () => {
  const stream = new StreamRedactor(128);
  const parts = [
    stream.push(`${'x'.repeat(200)} AKIA`),
    stream.push('IOSFODNN7EXAMPLE\n'),
    stream.flush(),
  ];
  const combined = parts.map((part) => part.text).join('');
  assertHidden(combined, ['AKIAIOSFODNN7EXAMPLE']);
  assert.match(combined, /\[REDACTED AWS KEY\]/);
  assert.ok(stream.pending.length <= stream.maxPendingChars);
});

test('StreamRedactor suppresses an overlong quoted credential without reconstruction', () => {
  const stream = new StreamRedactor(32);
  const secret = 'synthetic-overflow-value-that-exceeds-the-pending-limit';
  const chunks = [
    'ordinary prefix ',
    'API_KEY="',
    ...secret.match(/.{1,5}/g),
    '"\n',
    'ordinary suffix\n',
  ];
  const outputs = [];
  for (const chunk of chunks) {
    outputs.push(stream.push(chunk));
    assert.ok(stream.pending.length <= stream.maxPendingChars);
  }
  outputs.push(stream.flush());
  const combined = outputs.map((output) => output.text).join('');
  assertHidden(combined, [secret, 'synthetic-overflow', 'exceeds-the-pending']);
  assert.ok(combined.includes('ordinary suffix'));
  assert.match(combined, /\[REDACTED/);
});

test('StreamRedactor overflow cannot split a credential across emitted chunks', () => {
  const stream = new StreamRedactor(24);
  const secret = 'synthetic-reconstruction-value-123456789';
  const firstHalf = secret.slice(0, 18);
  const secondHalf = secret.slice(18);
  const first = stream.push(`${'x'.repeat(40)} API_KEY=${firstHalf}`);
  const second = stream.push(`${secondHalf}\n`);
  const combined = `${first.text}${second.text}${stream.flush().text}`;
  assertHidden(combined, [secret, firstHalf, secondHalf]);
  assert.ok(stream.pending.length <= stream.maxPendingChars);
});

test('StreamRedactor bounds and suppresses an overflowing private key', () => {
  const stream = new StreamRedactor(48);
  const body = 'synthetic-private-key-body'.repeat(20);
  const chunks = [
    '-----BEGIN OPENSSH PRIVATE KEY-----\n',
    ...body.match(/.{1,17}/g),
    '-----END OPENSSH PRIVATE KEY-----\n',
    'ordinary after key\n',
  ];
  const outputs = [];
  for (const chunk of chunks) {
    outputs.push(stream.push(chunk));
    assert.ok(stream.pending.length <= stream.maxPendingChars);
  }
  outputs.push(stream.flush());
  const combined = outputs.map((output) => output.text).join('');
  assertHidden(combined, ['synthetic-private-key-body', 'synthetic-private']);
  assert.ok(combined.includes('ordinary after key'));
  assert.equal(combined.match(/\[REDACTED PRIVATE KEY\]/g)?.length, 1);
});

test('StreamRedactor handles every private-key split with a tiny pending bound', () => {
  for (const label of ['OPENSSH', 'SYNTHETIC']) {
    const input = [
      `-----BEGIN ${label} PRIVATE KEY-----`,
      'synthetic-key-body',
      `-----END ${label} PRIVATE KEY-----`,
      'normal',
      '',
    ].join('\n');
    for (let split = 1; split < input.length; split += 1) {
      const stream = new StreamRedactor(16);
      const combined = collectStream(stream, [input.slice(0, split), input.slice(split)]);
      assertHidden(combined, ['synthetic-key-body']);
      assert.ok(combined.includes('normal'));
      assert.ok(stream.pending.length <= stream.maxPendingChars);
    }
  }
});

test('StreamRedactor detects a private key END marker split after overflow', () => {
  const stream = new StreamRedactor(32);
  let combined = stream.push(`-----BEGIN RSA PRIVATE KEY-----\n${'synthetic-body'.repeat(20)}`).text;
  assert.match(combined, /\[REDACTED PRIVATE KEY\]/);
  for (const char of '-----END RSA PRIVATE KEY-----') {
    combined += stream.push(char).text;
    assert.ok(stream.pending.length <= stream.maxPendingChars);
  }
  combined += stream.push('\nordinary after split end\n').text;
  combined += stream.flush().text;
  assertHidden(combined, ['synthetic-body']);
  assert.ok(combined.includes('ordinary after split end'));
  assert.equal(combined.match(/\[REDACTED PRIVATE KEY\]/g)?.length, 1);
});

test('StreamRedactor watches for a BEGIN marker split by overflow draining', () => {
  const stream = new StreamRedactor(16);
  let combined = stream.push(`${'x'.repeat(40)}-----BEGIN OPENSSH`).text;
  combined += stream.push(' PRIVATE KEY-----\nsynthetic-hidden-body\n-----END OPENSSH PRIVATE KEY-----\n').text;
  combined += stream.push('ordinary after partial key\n').text;
  combined += stream.flush().text;
  assertHidden(combined, ['synthetic-hidden-body']);
  assert.ok(combined.includes('ordinary after partial key'));
  assert.equal(combined.match(/\[REDACTED PRIVATE KEY\]/g)?.length, 1);
});

test('StreamRedactor preserves escape state when draining an unterminated quote', () => {
  const stream = new StreamRedactor(32);
  const first = stream.push(`API_KEY="${'synthetic'.repeat(12)}\\`);
  const second = stream.push('"still-hidden"\nordinary after quote\n');
  const combined = `${first.text}${second.text}${stream.flush().text}`;
  assertHidden(combined, ['synthetic', 'still-hidden']);
  assert.ok(combined.includes('ordinary after quote'));
  assert.ok(stream.pending.length <= stream.maxPendingChars);
});

test('StreamRedactor flush resets all state and the instance can be reused', () => {
  const stream = new StreamRedactor(24);
  const first = collectStream(stream, ['API_KEY="synthetic-first-value"']);
  assertHidden(first, ['synthetic-first-value']);
  assert.equal(stream.pending, '');
  assert.equal(stream.inKey, false);
  assert.equal(stream.discardLine, false);
  assert.equal(stream.discardQuote, null);

  const second = collectStream(stream, ['ordinary second line\n']);
  assert.equal(second, 'ordinary second line\n');
});

test('StreamRedactor rejects non-string chunks without changing state', () => {
  const stream = new StreamRedactor();
  assert.deepEqual(stream.push(null), { text: '', redacted: false, kinds: [] });
  assert.deepEqual(stream.push(undefined), { text: '', redacted: false, kinds: [] });
  assert.equal(stream.pending, '');
});
