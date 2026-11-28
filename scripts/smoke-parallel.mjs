// Live smoke check for parallel chat sessions.
// Reads ~/.turtles-agent/config.json (or TURTLES_CONFIG_PATH) and runs two short
// commands in different daemon sessions at the same time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const configPath = process.env.TURTLES_CONFIG_PATH
  || process.env.TURTLES_CONFIG
  || path.join(os.homedir(), '.turtles-agent', 'config.json');

let config;
try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch (error) {
  throw new Error(`Unable to read daemon config at ${configPath}: ${error.message}`, {
    cause: error,
  });
}

const baseUrl = (process.env.TURTLES_URL || `http://127.0.0.1:${config.port || 47391}`)
  .replace(/\/+$/, '');
const token = process.env.TURTLES_TOKEN || config.token;

if (!token || typeof token !== 'string') {
  throw new Error(`No daemon token found in ${configPath}`);
}

const headers = {
  'Content-Type': 'application/json',
  Authorization: `Bearer ${token}`,
};

async function readJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Daemon returned invalid JSON (HTTP ${response.status}): ${text.slice(0, 200)}`, {
      cause: error,
    });
  }
}

async function healthCheck() {
  const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Daemon health check failed: HTTP ${res.status}`);
  const status = await fetch(`${baseUrl}/api/status`, {
    headers,
    signal: AbortSignal.timeout(5000),
  });
  const body = await readJson(status);
  if (!status.ok) throw new Error(body.error || `Status check failed: HTTP ${status.status}`);
  if (body.checkpointsEnabled !== false) {
    throw new Error('Start the smoke daemon with --no-checkpoints to avoid creating or pruning real checkpoints.');
  }
}

async function run(command, sessionId) {
  const res = await fetch(`${baseUrl}/api/exec`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ command, sessionId }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await readJson(res);
  if (!res.ok) throw new Error(`Exec failed: ${body.error || res.status}`);
  return body;
}

async function cleanupSession(sessionId) {
  await fetch(`${baseUrl}/api/kill`, {
    method: 'POST', headers, body: JSON.stringify({ sessionId }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
  const res = await fetch(`${baseUrl}/api/session?sessionId=${encodeURIComponent(sessionId)}`, {
    method: 'DELETE', headers, signal: AbortSignal.timeout(5000),
  }).catch(() => null);
  if (res && !res.ok && res.status !== 404) {
    const body = await readJson(res).catch(() => ({}));
    throw new Error(body.error || `Session cleanup failed: HTTP ${res.status}`);
  }
}

function quoteShell(value) {
  return process.platform === 'win32'
    ? `"${value.replace(/"/g, '""')}"`
    : `'${value.replace(/'/g, `'\\''`)}'`;
}

await healthCheck();

const suffix = crypto.randomUUID().slice(0, 8);
const sessionA = `smoke-a-${suffix}`;
const sessionB = `smoke-b-${suffix}`;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-smoke-'));
const delayScript = path.join(tempDir, 'delay.mjs');
fs.writeFileSync(delayScript, 'setTimeout(() => {}, 1000);\n', { mode: 0o600 });
const delay = `${quoteShell(process.execPath)} ${quoteShell(delayScript)}`;
const startedAt = Date.now();

let outcomes;
try {
  outcomes = await Promise.allSettled([
    run(`${delay} && echo PARALLEL-A`, sessionA),
    run(`${delay} && echo PARALLEL-B`, sessionB),
  ]);
} finally {
  await Promise.allSettled([cleanupSession(sessionA), cleanupSession(sessionB)]);
  fs.rmSync(tempDir, { recursive: true, force: true });
}

const failures = [];
const values = [];
for (const [index, outcome] of outcomes.entries()) {
  const label = index === 0 ? 'A' : 'B';
  if (outcome.status === 'rejected') {
    failures.push(`session ${label}: ${outcome.reason?.message || outcome.reason}`);
    continue;
  }
  const value = outcome.value;
  values.push(value);
  if (value.status !== 'completed') failures.push(`session ${label}: ${value.status}`);
  if (!value.stdout?.includes(`PARALLEL-${label}`)) failures.push(`session ${label} output missing`);
  const expectedSession = index === 0 ? sessionA : sessionB;
  if (value.sessionId !== expectedSession) failures.push(`session ${label} ID not echoed`);
}
if (values.length === 2) {
  const [a, b] = values;
  if (!a.runId || !b.runId || a.runId === b.runId) failures.push('run IDs are missing or shared');
  const overlapMs = Math.min(a.finishedAt, b.finishedAt) - Math.max(a.startedAt, b.startedAt);
  if (overlapMs < 500) failures.push(`commands did not overlap (${overlapMs}ms)`);
}

if (failures.length) {
  console.error(`Parallel smoke FAILED: ${failures.join('; ')}`);
  process.exitCode = 1;
} else {
  console.log(`Parallel smoke passed in ${Date.now() - startedAt}ms (${sessionA}, ${sessionB})`);
}
