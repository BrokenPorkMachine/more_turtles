import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadOrCreateConfig, rotateConfigToken, DEFAULT_MAX_RESULT_STORE_BYTES } from '../src/config.js';

test('config tolerates null and validates persisted numeric limits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-config-null-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, 'null');
  try {
    const config = loadOrCreateConfig({ configPath });
    assert.match(config.token, /^[a-f0-9]{64}$/);
    assert.equal(config.port, 47391);
    assert.equal(config.resultStorePath, path.join(dir, 'results.json'));
    assert.equal(config.maxResultStoreBytes, DEFAULT_MAX_RESULT_STORE_BYTES);

    fs.writeFileSync(configPath, JSON.stringify({
      token: config.token,
      port: 0,
      defaultTimeoutMs: -1,
      maxOutputBytes: Number.MAX_SAFE_INTEGER,
      maxCheckpoints: 0,
      auditLogPath: '~/audit.jsonl',
      resultStorePath: '~/completed-results.json',
      maxResultStoreBytes: 64 * 1024 - 1,
    }));
    const validated = loadOrCreateConfig({ configPath });
    assert.equal(validated.port, 47391);
    assert.equal(validated.defaultTimeoutMs, 60_000);
    assert.equal(validated.maxOutputBytes, 32_768);
    assert.equal(validated.maxCheckpoints, 10);
    assert.equal(validated.auditLogPath, path.join(os.homedir(), 'audit.jsonl'));
    assert.equal(validated.resultStorePath, path.join(os.homedir(), 'completed-results.json'));
    assert.equal(validated.maxResultStoreBytes, DEFAULT_MAX_RESULT_STORE_BYTES);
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

test('config resolves and persists custom or disabled result stores', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-config-results-'));
  const customConfigPath = path.join(dir, 'custom.json');
  const disabledConfigPath = path.join(dir, 'disabled.json');
  try {
    const custom = loadOrCreateConfig({
      configPath: customConfigPath,
      resultStorePath: 'custom-results.json',
      maxResultStoreBytes: 128 * 1024,
    });
    assert.equal(custom.resultStorePath, path.resolve('custom-results.json'));
    assert.equal(custom.maxResultStoreBytes, 128 * 1024);

    const persisted = JSON.parse(fs.readFileSync(customConfigPath, 'utf8'));
    assert.equal(persisted.token, custom.token);
    assert.equal(persisted.resultStorePath, custom.resultStorePath);
    assert.equal(persisted.maxResultStoreBytes, custom.maxResultStoreBytes);
    assert.equal(fs.statSync(customConfigPath).mode & 0o777, 0o600);

    const reloaded = loadOrCreateConfig({ configPath: customConfigPath });
    assert.equal(reloaded.resultStorePath, custom.resultStorePath);
    assert.equal(reloaded.maxResultStoreBytes, custom.maxResultStoreBytes);

    const disabled = loadOrCreateConfig({
      configPath: disabledConfigPath,
      resultStorePath: null,
      maxResultStoreBytes: 64 * 1024,
    });
    assert.equal(disabled.resultStorePath, null);
    assert.equal(disabled.maxResultStoreBytes, 64 * 1024);

    const persistedDisabled = JSON.parse(fs.readFileSync(disabledConfigPath, 'utf8'));
    assert.equal(persistedDisabled.resultStorePath, null);
    assert.equal(persistedDisabled.maxResultStoreBytes, 64 * 1024);
    assert.equal(loadOrCreateConfig({ configPath: disabledConfigPath }).resultStorePath, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('token rotation is atomic, owner-only, and preserves existing configuration', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-token-rotate-'));
  const configPath = path.join(dir, 'config.json');
  try {
    fs.writeFileSync(configPath, JSON.stringify({
      token: 'a'.repeat(64), port: 47392, workspaceRoot: '/workspace', custom: { keep: true },
    }));
    const rotated = rotateConfigToken(configPath);
    assert.match(rotated, /^[a-f0-9]{64}$/);
    assert.notEqual(rotated, 'a'.repeat(64));
    const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(persisted.token, rotated);
    assert.equal(persisted.port, 47392);
    assert.equal(persisted.workspaceRoot, '/workspace');
    assert.deepEqual(persisted.custom, { keep: true });
    assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dir), ['config.json'], 'no temporary rotation file remains');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('token rotation repairs null or invalid config without throwing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-token-repair-'));
  try {
    for (const [name, contents] of [['null', 'null'], ['invalid', '{not json']]) {
      const configPath = path.join(dir, `${name}.json`);
      fs.writeFileSync(configPath, contents);
      const rotated = rotateConfigToken(configPath);
      assert.match(rotated, /^[a-f0-9]{64}$/);
      assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), { token: rotated });
    }
    assert.equal(rotateConfigToken(path.join(dir, 'missing.json')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config validates durable result store size limits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-config-result-limits-'));
  const configPath = path.join(dir, 'config.json');
  try {
    const initial = loadOrCreateConfig({ configPath });
    const writeLimit = (value) => {
      fs.writeFileSync(configPath, JSON.stringify({
        token: initial.token,
        maxResultStoreBytes: value,
      }));
    };

    for (const invalid of [0, 64 * 1024 - 1, 1024 * 1024 * 1024 + 1, 1.5, 'invalid', null]) {
      writeLimit(invalid);
      assert.equal(
        loadOrCreateConfig({ configPath }).maxResultStoreBytes,
        DEFAULT_MAX_RESULT_STORE_BYTES,
      );
    }

    for (const [stored, expected] of [
      [64 * 1024, 64 * 1024],
      [1024 * 1024 * 1024, 1024 * 1024 * 1024],
      ['131072', 131072],
    ]) {
      writeLimit(stored);
      assert.equal(loadOrCreateConfig({ configPath }).maxResultStoreBytes, expected);
    }

    assert.equal(
      loadOrCreateConfig({ configPath, maxResultStoreBytes: 1 }).maxResultStoreBytes,
      DEFAULT_MAX_RESULT_STORE_BYTES,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
