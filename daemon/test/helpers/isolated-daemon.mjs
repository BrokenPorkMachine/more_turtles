import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ExecutionLedger } from '../../src/execution-ledger.js';
import { DEFAULT_IDEMPOTENCY_TTL_MS } from '../../src/config.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.join(HERE, 'isolated-daemon-entry.mjs');

export const TEST_TOKEN = 'test-secret-token-00112233445566778899aabbccddeeff';

export function effectCount(effectPath) {
  if (!fs.existsSync(effectPath)) return 0;
  return fs.readFileSync(effectPath, 'utf8').length;
}

export function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, effectPath: path.join(dir, 'side-effects.txt') };
}

export function testConfig(dir, overrides = {}) {
  return {
    host: '127.0.0.1',
    port: 0,
    token: TEST_TOKEN,
    workspaceRoot: dir,
    defaultTimeoutMs: 10_000,
    maxOutputBytes: 32_768,
    checkpointsEnabled: false,
    resultStorePath: path.join(dir, 'results.json'),
    executionLedgerPath: path.join(dir, 'execution-ledger.json'),
    auditLogPath: path.join(dir, 'audit.jsonl'),
    idempotencyTtlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
    __portFile: path.join(dir, 'port'),
    __logPath: path.join(dir, 'daemon.log'),
    __preSpawnReady: path.join(dir, 'pre-spawn-ready'),
    __subprocessStarted: path.join(dir, 'subprocess-started'),
    __beforeCompleteReady: path.join(dir, 'before-complete-ready'),
    ...overrides,
  };
}

export function sideEffectCommand(effectPath) {
  return `printf x >> '${effectPath}'`;
}

export function executionBody(command, idempotencyKey, executionId, overrides = {}) {
  return {
    command,
    sessionId: 'reconciliation-session',
    turnId: 'turn-1',
    seq: 1,
    idempotencyKey,
    executionId,
    ...overrides,
  };
}

export function req(method, url, body = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const request = http.request({
      method,
      host: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TEST_TOKEN}`,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : {} });
      });
    });
    request.on('error', reject);
    if (body !== null) request.write(JSON.stringify(body));
    request.end();
  });
}

export async function waitForFile(filePath, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

export async function waitFor(predicate, timeoutMs = 5_000, description = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

export function readJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export function readLedgerEntry(config, request) {
  const snapshot = readJson(config.executionLedgerPath);
  const key = ExecutionLedger.key(request);
  return snapshot?.entries?.find((entry) => entry.key === key) || null;
}

export function readAuditEntries(config) {
  if (!fs.existsSync(config.auditLogPath)) return [];
  return fs.readFileSync(config.auditLogPath, 'utf8')
    .trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function isAlive(child) {
  return child.exitCode === null && child.signalCode === null;
}

function logTail(config, bytes = 2_000) {
  if (!fs.existsSync(config.__logPath)) return '';
  return fs.readFileSync(config.__logPath, 'utf8').slice(-bytes);
}

export async function startIsolatedDaemon(config, hook = null) {
  for (const file of [
    config.__portFile,
    config.__preSpawnReady,
    config.__subprocessStarted,
    config.__beforeCompleteReady,
  ]) {
    fs.rmSync(file, { force: true });
  }

  const logFd = fs.openSync(config.__logPath, 'a');
  const child = spawn(process.execPath, [ENTRY], {
    cwd: config.workspaceRoot,
    env: {
      ...process.env,
      TURTLES_TEST_CONFIG: JSON.stringify(config),
      TURTLES_TEST_HOOK: hook || '',
    },
    stdio: ['ignore', logFd, logFd],
  });
  fs.closeSync(logFd);

  const killAbruptly = async () => {
    if (!isAlive(child)) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    const [, signal] = await exited;
    assert.equal(signal, 'SIGKILL', 'isolated daemon must be terminated abruptly');
  };

  try {
    await waitForFile(config.__portFile);
    const port = Number(fs.readFileSync(config.__portFile, 'utf8').trim());
    assert.ok(Number.isInteger(port) && port > 0, `invalid isolated daemon port: ${port}`);
    const baseUrl = `http://127.0.0.1:${port}`;
    await waitFor(async () => {
      if (!isAlive(child)) throw new Error(`isolated daemon exited early: ${logTail(config)}`);
      try {
        const response = await fetch(`${baseUrl}/health`);
        return response.ok;
      } catch {
        return false;
      }
    }, 5_000, 'isolated daemon health');
    return {
      child,
      config,
      baseUrl,
      pid: child.pid,
      killAbruptly,
      closeQuietly: killAbruptly,
    };
  } catch (error) {
    await killAbruptly();
    throw new Error(`${error.message}\n${logTail(config)}`, { cause: error });
  }
}
