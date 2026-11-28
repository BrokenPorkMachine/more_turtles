import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const DEFAULT_PORT = 47391;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 32_768;
export const DEFAULT_MAX_CHECKPOINT_BYTES = 25 * 1024 * 1024;
export const DEFAULT_MAX_CHECKPOINTS = 10;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;

export function getDefaultConfigPath() {
  return process.env.TURTLES_CONFIG_PATH
    ? path.resolve(process.env.TURTLES_CONFIG_PATH)
    : path.join(os.homedir(), '.turtles-agent', 'config.json');
}

export function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

function boundedInteger(value, fallback, min, max) {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}

function resolveStoredPath(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const expanded = value === '~'
    ? os.homedir()
    : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  return path.resolve(expanded);
}

export function loadOrCreateConfig(overrides = {}) {
  const configPath = overrides.configPath
    ? path.resolve(overrides.configPath)
    : getDefaultConfigPath();
  const dir = path.dirname(configPath);

  let persisted = {};
  if (fs.existsSync(configPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) persisted = parsed;
    } catch {
      persisted = {};
    }
  }

  let dirty = false;
  if (!persisted.token || typeof persisted.token !== 'string') {
    persisted.token = generateToken();
    dirty = true;
  }

  const config = {
    host: DEFAULT_HOST,
    port: overrides.port ?? boundedInteger(persisted.port, DEFAULT_PORT, 1, 65535),
    token: overrides.token ?? persisted.token,
    workspaceRoot: overrides.workspaceRoot !== undefined
      ? (overrides.workspaceRoot ? path.resolve(overrides.workspaceRoot) : null)
      : (typeof persisted.workspaceRoot === 'string' && persisted.workspaceRoot
        ? path.resolve(persisted.workspaceRoot)
        : null),
    defaultTimeoutMs: overrides.defaultTimeoutMs
      ?? boundedInteger(persisted.defaultTimeoutMs, DEFAULT_TIMEOUT_MS, 1000, 600_000),
    maxOutputBytes: overrides.maxOutputBytes
      ?? boundedInteger(persisted.maxOutputBytes, DEFAULT_MAX_OUTPUT_BYTES, 1024, 10 * 1024 * 1024),
    checkpointsEnabled: overrides.checkpointsEnabled
      ?? (typeof persisted.checkpointsEnabled === 'boolean' ? persisted.checkpointsEnabled : true),
    maxCheckpointBytes: overrides.maxCheckpointBytes
      ?? boundedInteger(persisted.maxCheckpointBytes, DEFAULT_MAX_CHECKPOINT_BYTES, 1024, 1024 * 1024 * 1024),
    maxCheckpoints: overrides.maxCheckpoints
      ?? boundedInteger(persisted.maxCheckpoints, DEFAULT_MAX_CHECKPOINTS, 1, 100),
    auditLogPath: overrides.auditLogPath
      ?? resolveStoredPath(persisted.auditLogPath, path.join(dir, 'audit.jsonl')),
    checkpointRoot: overrides.checkpointRoot
      ?? resolveStoredPath(persisted.checkpointRoot, path.join(dir, 'checkpoints')),
    configPath,
  };

  if ((dirty || !fs.existsSync(configPath)) && !overrides.noPersist) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
    const tempPath = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, JSON.stringify({
      token: persisted.token,
      port: config.port,
      workspaceRoot: config.workspaceRoot,
      defaultTimeoutMs: config.defaultTimeoutMs,
      maxOutputBytes: config.maxOutputBytes,
      checkpointsEnabled: config.checkpointsEnabled,
      maxCheckpointBytes: config.maxCheckpointBytes,
      maxCheckpoints: config.maxCheckpoints,
      auditLogPath: config.auditLogPath,
      checkpointRoot: config.checkpointRoot,
    }, null, 2), { mode: 0o600 });
    fs.renameSync(tempPath, configPath);
    try { fs.chmodSync(configPath, 0o600); } catch {}
  }

  return config;
}
