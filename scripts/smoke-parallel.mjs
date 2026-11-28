// Parallel-session smoke check.
//
// Default mode starts a throwaway daemon (the real daemon/src/cli.js) inside a
// temporary sandbox on a free loopback port, runs two overlapping commands in
// separate sessions, then stops the daemon and deletes the sandbox. It never
// reads ~/.turtles-agent and never contacts a running daemon.
//
// --live runs the same checks against an already running daemon instead. It reads
// ~/.turtles-agent/config.json (or TURTLES_CONFIG_PATH) and honours TURTLES_URL.
// That daemon must have been started with --no-checkpoints.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const live = process.argv.includes('--live');
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const daemonCli = path.join(repoRoot, 'daemon', 'src', 'cli.js');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function quoteShell(value) {
  if (process.platform === 'win32') return `"${value.replaceAll('"', '""')}"`;
  // POSIX: close the quote, add an escaped quote, reopen the quote.
  return `'${value.replaceAll("'", "'\\''")}'`;
}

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

function makeApi(baseUrl, bearer) {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` };

  async function healthCheck() {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Daemon health check failed: HTTP ${res.status}`);
    const status = await fetch(`${baseUrl}/api/status`, { headers, signal: AbortSignal.timeout(5000) });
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

  return { healthCheck, run, cleanupSession };
}

function loadLiveTarget() {
  const configPath = process.env.TURTLES_CONFIG_PATH
    || process.env.TURTLES_CONFIG
    || path.join(os.homedir(), '.turtles-agent', 'config.json');
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (error) {
    throw new Error(`Unable to read daemon config at ${configPath}: ${error.message}`, { cause: error });
  }
  let baseUrl = process.env.TURTLES_URL || `http://127.0.0.1:${config.port || 47391}`;
  while (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, -1);
  const bearer = process.env.TURTLES_TOKEN || config.token;
  if (!bearer || typeof bearer !== 'string') throw new Error(`No daemon token found in ${configPath}`);
  return { baseUrl, bearer };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (!address || typeof address === 'string') {
        probe.close();
        reject(new Error('Port probe did not return a TCP address'));
        return;
      }
      probe.close((error) => (error ? reject(error) : resolve(address.port)));
    });
  });
}

async function waitForHealth(baseUrl, hasExited, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (hasExited()) return false;
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return true;
    } catch {
      // not listening yet
    }
    await sleep(100);
  }
  return false;
}

async function stopChild(child) {
  const exited = new Promise((resolve) => child.once('exit', resolve));
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(force);
}

// Starts the real daemon entrypoint with HOME, the config path, workspace, audit log
// and checkpoint dir all inside root. Retries on a lost port race.
async function startSandboxDaemon(root) {
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const configPath = path.join(home, '.turtles-agent', 'config.json');
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, HOME: home, USERPROFILE: home, TURTLES_CONFIG_PATH: configPath };
  delete env.TURTLES_URL;
  delete env.TURTLES_CONFIG;

  let lastFailure = 'unknown';
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const port = await freePort();
    // stdout is ignored on purpose: the daemon prints its pairing credential there.
    const child = spawn(process.execPath, [
      daemonCli,
      '--port', String(port),
      '--workspace', workspace,
      '--no-checkpoints',
      '--audit-log', path.join(root, 'audit.jsonl'),
      '--checkpoint-dir', path.join(root, 'checkpoints'),
    ], { env, cwd: workspace, stdio: ['ignore', 'ignore', 'pipe'] });

    let stderr = '';
    let exit = null;
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-2000); });
    child.once('exit', (code, signal) => { exit = `code ${code}, signal ${signal}`; });

    const baseUrl = `http://127.0.0.1:${port}`;
    if (await waitForHealth(baseUrl, () => exit !== null)) {
      try {
        const persisted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return { baseUrl, bearer: persisted.token, workspace, stop: () => stopChild(child) };
      } catch (error) {
        lastFailure = `attempt ${attempt} on port ${port}: daemon config unreadable: ${error.message}`;
        await stopChild(child);
        continue;
      }
    }
    lastFailure = `attempt ${attempt} on port ${port}: ${exit ? `daemon exited (${exit})` : 'no /health within 10s'}${stderr ? `; stderr: ${stderr.trim()}` : ''}`;
    await stopChild(child);
  }
  throw new Error(`Could not start a sandbox daemon (${lastFailure})`);
}

async function main() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-smoke-')));
  let sandbox = null;
  try {
    sandbox = live ? null : await startSandboxDaemon(root);
    const target = sandbox || loadLiveTarget();
    const api = makeApi(target.baseUrl, target.bearer);
    await api.healthCheck();

    const suffix = crypto.randomUUID().slice(0, 8);
    const sessionA = `smoke-a-${suffix}`;
    const sessionB = `smoke-b-${suffix}`;
    // In sandbox mode the script lives inside the daemon workspace so workspace
    // confinement cannot interfere with the check.
    const scratch = sandbox ? sandbox.workspace : root;
    const delayScript = path.join(scratch, 'delay.mjs');
    fs.writeFileSync(delayScript, 'setTimeout(() => {}, 1000);', { mode: 0o600 });
    const delay = `${quoteShell(process.execPath)} ${quoteShell(delayScript)}`;
    const startedAt = Date.now();

    let outcomes;
    try {
      outcomes = await Promise.allSettled([
        api.run(`${delay} && echo PARALLEL-A`, sessionA),
        api.run(`${delay} && echo PARALLEL-B`, sessionB),
      ]);
    } finally {
      await Promise.allSettled([api.cleanupSession(sessionA), api.cleanupSession(sessionB)]);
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
      console.log(`Parallel smoke passed in ${Date.now() - startedAt}ms (${live ? 'live' : 'sandbox'} daemon; ${sessionA}, ${sessionB})`);
    }
  } finally {
    if (sandbox) await sandbox.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`Parallel smoke FAILED: ${error.message}`);
  process.exitCode = 1;
});
