import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateConfig } from '../src/config.js';

test('config tolerates null and validates persisted numeric limits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-config-null-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, 'null');
  try {
    const config = loadOrCreateConfig({ configPath });
    assert.match(config.token, /^[a-f0-9]{64}$/);
    assert.equal(config.port, 47391);

    fs.writeFileSync(configPath, JSON.stringify({
      token: config.token,
      port: 0,
      defaultTimeoutMs: -1,
      maxOutputBytes: Number.MAX_SAFE_INTEGER,
      maxCheckpoints: 0,
      auditLogPath: '~/audit.jsonl',
    }));
    const validated = loadOrCreateConfig({ configPath });
    assert.equal(validated.port, 47391);
    assert.equal(validated.defaultTimeoutMs, 60_000);
    assert.equal(validated.maxOutputBytes, 32_768);
    assert.equal(validated.maxCheckpoints, 10);
    assert.equal(validated.auditLogPath, path.join(os.homedir(), 'audit.jsonl'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config writes atomically with owner-only permissions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-config-mode-'));
  const configPath = path.join(dir, 'nested', 'config.json');
  try {
    loadOrCreateConfig({ configPath });
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(configPath)).mode & 0o777, 0o700);
    assert.deepEqual(fs.readdirSync(path.dirname(configPath)), ['config.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
