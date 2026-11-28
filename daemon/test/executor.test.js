import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TerminalExecutor, buildExecutionEnvironment, truncateOutput } from '../src/executor.js';

test('truncateOutput returns unchanged text when within limit', () => {
  const { text, truncated } = truncateOutput('hello world', 500);
  assert.equal(text, 'hello world');
  assert.equal(truncated, false);
});

test('truncateOutput truncates and indicates when over limit', () => {
  const big = 'A'.repeat(1000);
  const { text, truncated } = truncateOutput(big, 100);
  assert.equal(truncated, true);
  assert.ok(text.includes('[truncated'));
});

test('truncateOutput handles null/undefined gracefully', () => {
  assert.deepEqual(truncateOutput(null, 100), { text: '', truncated: false });
  assert.deepEqual(truncateOutput(undefined, 100), { text: '', truncated: false });
});

test('execution environment discovers known toolchain directories without startup scripts', () => {
  const directories = new Set([
    '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin',
    '/usr/local/go/bin', '/Users/test/.local/bin', '/Users/test/go/bin',
  ]);
  const env = buildExecutionEnvironment({ PATH: '/inherited/bin:/opt/homebrew/bin' }, {
    platform: 'darwin',
    execPath: '/opt/homebrew/bin/node',
    homeDir: '/Users/test',
    isDirectory: (candidate) => directories.has(candidate),
  });
  assert.deepEqual(env.PATH.split(':'), [
    '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin',
    '/usr/local/go/bin', '/Users/test/.local/bin', '/Users/test/go/bin',
    '/inherited/bin',
  ]);
});

test('execution environment preserves Windows PATH key casing', () => {
  const env = buildExecutionEnvironment({ Path: 'C:\\inherited' }, {
    platform: 'win32',
    execPath: 'C:\\node\\node.exe',
    homeDir: 'C:\\Users\\test',
    isDirectory: (candidate) => candidate === 'C:\\node',
  });
  assert.ok(env.Path.startsWith('C:\\node'));
  assert.ok(env.Path.endsWith('C:\\inherited'));
  assert.equal(env.PATH, undefined);
});

test('Windows discovery includes Node, npm and Go locations without duplicate PATH keys', () => {
  const directories = new Set([
    'C:\\node', 'C:\\Program Files\\nodejs', 'C:\\Program Files\\Go\\bin',
    'C:\\Users\\test\\AppData\\Roaming\\npm', 'C:\\goroot\\bin', 'C:\\gopath\\bin',
  ]);
  const env = buildExecutionEnvironment({
    PATH: 'relative; C:\\inherited; c:\\NODE',
    Path: 'C:\\other',
    ProgramFiles: 'C:\\Program Files',
    APPDATA: 'C:\\Users\\test\\AppData\\Roaming',
    GOROOT: 'C:\\goroot',
    GOPATH: 'C:\\gopath',
  }, {
    platform: 'win32', execPath: 'C:\\node\\node.exe', homeDir: 'C:\\Users\\test',
    isDirectory: (candidate) => directories.has(candidate),
  });
  assert.equal(env.Path, undefined);
  assert.ok(env.PATH.includes('C:\\Program Files\\nodejs'));
  assert.ok(env.PATH.includes('C:\\Program Files\\Go\\bin'));
  assert.ok(env.PATH.includes('C:\\Users\\test\\AppData\\Roaming\\npm'));
  assert.ok(!env.PATH.includes('relative'));
  assert.equal(env.PATH.toLowerCase().split(';').filter((entry) => entry === 'c:\\node').length, 1);
});

test('non-login shells do not source BASH_ENV startup files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-no-startup-'));
  const marker = path.join(dir, 'startup-ran');
  const startup = path.join(dir, 'startup.sh');
  fs.writeFileSync(startup, `touch "${marker}"\n`);
  const previous = process.env.BASH_ENV;
  process.env.BASH_ENV = startup;
  try {
    const exec = new TerminalExecutor({ shell: '/bin/bash', defaultTimeoutMs: 10_000 });
    const result = await exec.execute({ command: 'echo ok', sessionId: 'no-startup' });
    assert.equal(result.status, 'completed');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    if (previous === undefined) delete process.env.BASH_ENV;
    else process.env.BASH_ENV = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('commands can find the daemon Node executable from a minimal PATH', async () => {
  const previousPath = process.env.PATH;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-path-test-'));
  const script = path.join(dir, 'node-path.js');
  fs.writeFileSync(script, 'process.stdout.write(process.execPath);\n');
  process.env.PATH = '';
  try {
    const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000 });
    const result = await exec.execute({
      command: `node "${script}"`,
      sessionId: 'path-discovery-test',
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.stdout, process.execPath);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executor runs a simple echo command', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const result = await exec.execute({ command: 'echo turtles-test-output' });
  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 0);
  assert.ok(result.stdout.includes('turtles-test-output'));
});

test('executor redacts secrets in live output events', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const chunks = [];
  exec.on('exec:output', (event) => chunks.push(event.chunk));
  const result = await exec.execute({
    command: "printf 'AKIAIOSFODNN7EXAMPLE\\n'",
  });

  assert.equal(result.status, 'completed');
  const live = chunks.join('');
  assert.ok(!live.includes('AKIAIOSFODNN7EXAMPLE'), 'raw secret leaked over exec:output');
  assert.match(live, /\[REDACTED AWS KEY\]/);
});

test('executor redacts secrets in safety diagnostics', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const result = await exec.execute({
    command: 'git push origin AWS_SECRET_ACCESS_KEY=supersecret123 --force',
  });

  assert.equal(result.status, 'confirmation_required');
  assert.ok(!JSON.stringify(result).includes('supersecret123'), 'raw secret leaked in safety result');
  assert.match(result.safety.reason, /AWS_SECRET_ACCESS_KEY=\[REDACTED\]/);
});

test('getStatus redacts secrets in the active command', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const runPromise = exec.execute({
    command: 'export AWS_SECRET_ACCESS_KEY=supersecret123; sleep 1',
    sessionId: 'status-redaction-test',
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const status = exec.getStatus('status-redaction-test');
  exec.killSession('status-redaction-test');
  await runPromise;

  assert.ok(status.activeRun, 'expected an active run');
  assert.ok(!JSON.stringify(status).includes('supersecret123'), 'raw secret leaked in status');
  assert.match(status.activeRun.command, /AWS_SECRET_ACCESS_KEY=\[REDACTED\]/);
});

test('UTF-8 characters split across output chunks are decoded correctly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-utf8-'));
  const script = path.join(dir, 'split-utf8.js');
  fs.writeFileSync(script, [
    "process.stdout.write(Buffer.from([0xe2, 0x82]));",
    "setTimeout(() => process.stdout.write(Buffer.from([0xac])), 50);",
    '',
  ].join('\n'));
  try {
    const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000 });
    const result = await exec.execute({ command: `node "${script}"`, sessionId: 'utf8-split' });
    assert.equal(result.status, 'completed');
    assert.equal(result.stdout, '€');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executor captures exit code for failing commands', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const result = await exec.execute({ command: 'exit 42' });
  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 42);
});

test('executor tracks cwd changes via cd command', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const result = await exec.execute({ command: 'cd /tmp && pwd' });
  assert.equal(result.exitCode, 0);
  assert.ok(result.stdout.includes('/tmp') || result.cwd === '/tmp' || result.cwd.startsWith('/private/tmp'));
});

test('executor blocks catastrophic commands', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const result = await exec.execute({ command: 'rm -rf /' });
  assert.equal(result.status, 'blocked');
  assert.equal(result.exitCode, 126);
});

test('executor requires confirmation for sudo without confirmed flag', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const result = await exec.execute({ command: 'sudo ls' });
  assert.equal(result.status, 'confirmation_required');
});

test('executor handles concurrent session busy state', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  // Start a sleep in the background (don't await)
  const longRun = exec.execute({ command: 'sleep 10', sessionId: 'busy-test' });
  // Give it a moment to register as active
  await new Promise((r) => setTimeout(r, 50));
  const result = await exec.execute({ command: 'echo hi', sessionId: 'busy-test' });
  assert.equal(result.status, 'busy');
  // Clean up
  exec.killSession('busy-test');
  await longRun;
});

test('executor runs commands in separate sessions in parallel', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const started = Date.now();
  const first = exec.execute({
    command: 'sleep 0.5 && echo first',
    sessionId: 'parallel-first',
  });
  const second = exec.execute({
    command: 'sleep 0.5 && echo second',
    sessionId: 'parallel-second',
  });

  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(exec.getStatus('parallel-first').busy, true);
  assert.equal(exec.getStatus('parallel-second').busy, true);

  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.status, 'completed');
  assert.equal(secondResult.status, 'completed');
  assert.match(firstResult.stdout, /first/);
  assert.match(secondResult.stdout, /second/);

  const elapsed = Date.now() - started;
  assert.ok(elapsed < 900, `sessions ran sequentially (${elapsed}ms)`);
});

test('session is reserved during asynchronous checkpoint creation', async () => {
  let releaseSnapshot;
  let snapshotStarted;
  const started = new Promise((resolve) => { snapshotStarted = resolve; });
  const gate = new Promise((resolve) => { releaseSnapshot = resolve; });
  const exec = new TerminalExecutor({
    defaultTimeoutMs: 10_000,
    checkpointsEnabled: true,
    checkpoints: {
      createAsync: async () => {
        snapshotStarted();
        await gate;
        return { ok: false };
      },
    },
  });

  const first = exec.execute({ command: 'echo first', sessionId: 'snapshot-race' });
  await started;
  const second = await exec.execute({ command: 'echo second', sessionId: 'snapshot-race' });
  assert.equal(second.status, 'busy');
  releaseSnapshot();
  const firstResult = await first;
  assert.equal(firstResult.status, 'completed');
  assert.equal(exec.getHistory('snapshot-race').length, 1);
});

test('kill switch cancels a command waiting for its checkpoint', async () => {
  let releaseSnapshot;
  let snapshotStarted;
  const started = new Promise((resolve) => { snapshotStarted = resolve; });
  const gate = new Promise((resolve) => { releaseSnapshot = resolve; });
  const exec = new TerminalExecutor({
    defaultTimeoutMs: 10_000,
    checkpointsEnabled: true,
    checkpoints: {
      createAsync: async () => {
        snapshotStarted();
        await gate;
        return { ok: false };
      },
    },
  });

  const running = exec.execute({ command: 'echo should-not-run', sessionId: 'snapshot-kill' });
  await started;
  assert.equal(exec.killSession('snapshot-kill').killed, true);
  releaseSnapshot();
  const result = await running;
  assert.equal(result.status, 'killed');
  assert.equal(exec.getHistory('snapshot-kill').length, 1);
});

test('executor kill switch terminates running command', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const runPromise = exec.execute({ command: 'sleep 60', sessionId: 'kill-test' });
  await new Promise((r) => setTimeout(r, 100));
  const killResult = exec.killSession('kill-test');
  assert.equal(killResult.killed, true);
  const result = await runPromise;
  assert.equal(result.status, 'killed');
});

test('kill switch force-terminates descendants that ignore SIGTERM', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-descendant-kill-'));
  const pidFile = path.join(dir, 'child.pid');
  const exec = new TerminalExecutor({ defaultTimeoutMs: 60_000 });
  const running = exec.execute({
    command: `sh -c 'trap "" TERM; sleep 30' & echo $! > "${pidFile}"; wait`,
    sessionId: 'descendant-kill',
  });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(exec.killSession('descendant-kill').killed, true);
  await running;
  const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  await new Promise((resolve) => setTimeout(resolve, 1400));
  try {
    process.kill(childPid, 0);
    assert.fail('descendant process survived the kill switch');
  } catch (error) {
    assert.equal(error.code, 'ESRCH');
  } finally {
    try {
      process.kill(childPid, 'SIGKILL');
    } catch {
      // Best-effort cleanup: the process may already have exited.
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('executor times out long commands', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 500, maxOutputBytes: 32_768 });
  const result = await exec.execute({ command: 'sleep 60', sessionId: 'timeout-test', timeoutMs: 500 });
  assert.equal(result.status, 'timeout');
});

test('getStatus returns correct session info', () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const status = exec.getStatus('status-test');
  assert.equal(status.sessionId, 'status-test');
  assert.equal(status.busy, false);
  assert.ok(typeof status.cwd === 'string');
});

test('getHistory starts empty and grows', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  assert.deepEqual(exec.getHistory('hist-test'), []);
  await exec.execute({ command: 'echo one', sessionId: 'hist-test' });
  await exec.execute({ command: 'echo two', sessionId: 'hist-test' });
  const history = exec.getHistory('hist-test');
  assert.equal(history.length, 2);
  assert.equal(history[0].command, 'echo one');
  assert.equal(history[1].command, 'echo two');
});

test('spawn failure emits one result and one history entry', async () => {
  const exec = new TerminalExecutor({ shell: '/definitely/not/a/shell', defaultTimeoutMs: 10_000 });
  let endEvents = 0;
  exec.on('exec:end', () => { endEvents += 1; });
  const result = await exec.execute({ command: 'echo hi', sessionId: 'spawn-error-test' });
  assert.equal(result.status, 'error');
  assert.ok(result.stderr.includes('not a shell') || result.stderr.length > 0);
  assert.equal(endEvents, 1);
  assert.equal(exec.getHistory('spawn-error-test').length, 1);
});

test('resetSession while a command runs keeps the reset cwd', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  const run = exec.execute({ command: 'cd /tmp && sleep 0.5 && pwd', sessionId: 'reset-race-test' });
  await new Promise((r) => setTimeout(r, 50));
  const reset = exec.resetSession('reset-race-test', '/');
  assert.equal(reset.ok, true);
  await run;
  assert.equal(exec.getStatus('reset-race-test').cwd, reset.cwd);
});

test('invalid reset does not kill active work', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000 });
  const running = exec.execute({ command: 'sleep 2', sessionId: 'invalid-reset' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const result = exec.resetSession('invalid-reset', '/definitely/missing/turtles/path');
  assert.equal(result.ok, false);
  assert.equal(exec.getStatus('invalid-reset').busy, true);
  exec.killSession('invalid-reset');
  await running;
});

test('reset keeps history empty after a killed run finalizes', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000 });
  const running = exec.execute({ command: 'sleep 2', sessionId: 'reset-history' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(exec.resetSession('reset-history', '/tmp').ok, true);
  await running;
  assert.deepEqual(exec.getHistory('reset-history'), []);
});

test('pre-spawn write failures return an error and do not wedge the session', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000 });
  const originalWrite = fs.writeFileSync;
  fs.writeFileSync = (file, ...args) => {
    if (String(file).endsWith('.sh')) throw new Error('injected script write failure');
    return originalWrite(file, ...args);
  };
  let failed;
  try {
    failed = await exec.execute({ command: 'echo first', sessionId: 'write-failure' });
  } finally {
    fs.writeFileSync = originalWrite;
  }
  assert.equal(failed.status, 'error');
  assert.match(failed.stderr, /injected script write failure/);
  const next = await exec.execute({ command: 'echo next', sessionId: 'write-failure' });
  assert.equal(next.status, 'completed');
});

test('stopAll terminates commands in every session', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 60_000 });
  const first = exec.execute({ command: 'sleep 60', sessionId: 'stop-a' });
  const second = exec.execute({ command: 'sleep 60', sessionId: 'stop-b' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await exec.stopAll();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 'killed');
  assert.equal(b.status, 'killed');
  assert.equal(exec.getStatus('stop-a').busy, false);
  assert.equal(exec.getStatus('stop-b').busy, false);
});

test('workspace cwd is canonicalized so symlink escapes require confirmation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-workspace-link-'));
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(workspace, 'link'));
  try {
    const exec = new TerminalExecutor({ workspaceRoot: workspace, defaultTimeoutMs: 10_000 });
    const result = await exec.execute({ command: 'pwd', cwd: 'link', sessionId: 'link-test' });
    assert.equal(result.status, 'confirmation_required');
    assert.equal(result.safety.ruleId, 'outside-workspace');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resetSession resets history and cwd', async () => {
  const exec = new TerminalExecutor({ defaultTimeoutMs: 10_000, maxOutputBytes: 32_768 });
  await exec.execute({ command: 'echo hi', sessionId: 'reset-test' });
  assert.equal(exec.getHistory('reset-test').length, 1);
  const r = exec.resetSession('reset-test', '/tmp');
  assert.equal(r.ok, true);
  assert.ok(r.cwd.startsWith('/tmp') || r.cwd.startsWith('/private/tmp'));
  assert.deepEqual(exec.getHistory('reset-test'), []);
});
