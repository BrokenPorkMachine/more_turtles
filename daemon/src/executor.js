import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateCommandSafety } from './safety.js';
import { redactResult, redactSecrets, StreamRedactor } from './redaction.js';

const MAX_BUFFER_BYTES = 512 * 1024;
const MAX_HISTORY_PER_SESSION = 100;
const MAX_SESSIONS = 1000;

// Safety reasons include a snippet of the original command, so they can carry
// the same secrets as the command itself. Redact them before returning,
// broadcasting or auditing a decision.
function redactSafety(safety) {
  if (!safety) return safety;
  const result = { ...safety };
  if (typeof result.reason === 'string') {
    result.reason = redactSecrets(result.reason).text;
  }
  if (result.source && typeof result.source.text === 'string') {
    result.source = {
      ...result.source,
      text: redactSecrets(result.source.text).text,
    };
  }
  return result;
}

export function truncateOutput(text, maxBytes) {
  if (!text) return { text: '', truncated: false };
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  const headBytes = Math.floor(maxBytes * 0.45);
  const tailBytes = Math.floor(maxBytes * 0.45);
  const head = buf.subarray(0, headBytes).toString('utf8');
  const tail = buf.subarray(buf.length - tailBytes).toString('utf8');
  const omitted = buf.length - headBytes - tailBytes;
  return {
    text: `${head}\n\n... [truncated ${omitted} bytes] ...\n\n${tail}`,
    truncated: true,
  };
}

function isExecutableFile(file) {
  try {
    return fs.statSync(file).isFile() && fs.accessSync(file, fs.constants.X_OK) === undefined;
  } catch {
    return false;
  }
}

function defaultShell(env = process.env, platform = process.platform) {
  if (platform === 'win32') return env.COMSPEC || 'cmd.exe';
  if (env.SHELL && isExecutableFile(env.SHELL)) return env.SHELL;
  const fallbacks = platform === 'darwin' ? ['/bin/zsh', '/bin/sh'] : ['/bin/bash', '/bin/sh'];
  return fallbacks.find(isExecutableFile) || '/bin/sh';
}

/**
 * Builds a deterministic PATH for non-login command shells. The daemon may be
 * launched from a minimal GUI/SSH environment, so inheriting PATH alone can hide
 * Homebrew and user-installed development tools. Only well-known directories
 * that actually exist are added; shell startup files are never sourced.
 */
export function buildExecutionEnvironment(env = process.env, {
  platform = process.platform,
  execPath = process.execPath,
  homeDir = os.homedir(),
  isDirectory = (candidate) => {
    try { return fs.statSync(candidate).isDirectory(); } catch { return false; }
  },
} = {}) {
  const output = { ...env };
  const pathApi = platform === 'win32' ? path.win32 : path;
  const pathKeys = platform === 'win32'
    ? Object.keys(output).filter((key) => key.toUpperCase() === 'PATH')
    : ['PATH'];
  const pathKey = pathKeys[0] || 'PATH';
  for (const key of pathKeys) {
    if (key !== pathKey) delete output[key];
  }
  // Never source arbitrary shell startup files from a non-login execution.
  delete output.BASH_ENV;
  delete output.ENV;
  delete output.ZDOTDIR;
  const candidates = [pathApi.dirname(execPath)];

  if (platform === 'darwin') {
    candidates.push(
      '/opt/homebrew/bin', '/opt/homebrew/sbin',
      '/usr/local/bin', '/usr/local/sbin',
      '/usr/local/go/bin',
    );
  } else if (platform === 'linux') {
    candidates.push(
      '/home/linuxbrew/.linuxbrew/bin', '/home/linuxbrew/.linuxbrew/sbin',
      '/usr/local/bin', '/usr/local/sbin',
      '/usr/local/go/bin',
    );
  } else if (platform === 'win32') {
    if (env.ProgramFiles) candidates.push(pathApi.join(env.ProgramFiles, 'nodejs'), pathApi.join(env.ProgramFiles, 'Go', 'bin'));
    if (env.ProgramW6432) candidates.push(pathApi.join(env.ProgramW6432, 'nodejs'), pathApi.join(env.ProgramW6432, 'Go', 'bin'));
    if (env.APPDATA) candidates.push(pathApi.join(env.APPDATA, 'npm'));
    if (env.GOROOT) candidates.push(pathApi.join(env.GOROOT, 'bin'));
    if (env.GOPATH) {
      for (const entry of String(env.GOPATH).split(';')) {
        if (entry.trim()) candidates.push(pathApi.join(entry.trim(), 'bin'));
      }
    }
    candidates.push('C:\\Go\\bin');
  }

  candidates.push(pathApi.join(homeDir, '.local', 'bin'), pathApi.join(homeDir, 'go', 'bin'));
  const discovered = [];
  const seen = new Set();
  const normalize = (entry) => platform === 'win32'
    ? pathApi.normalize(entry).replace(/[\\/]+$/, '').toLowerCase()
    : pathApi.normalize(entry).replace(/\/+$/, '') || '/';
  for (const candidate of candidates) {
    if (!candidate || !pathApi.isAbsolute(candidate) || !isDirectory(candidate)) continue;
    const identity = normalize(candidate);
    if (seen.has(identity)) continue;
    seen.add(identity);
    discovered.push(candidate);
  }

  const inherited = [];
  for (const entry of String(output[pathKey] || '').split(pathApi.delimiter)) {
    if (!entry || !pathApi.isAbsolute(entry)) continue;
    const identity = normalize(entry);
    if (seen.has(identity)) continue;
    seen.add(identity);
    inherited.push(entry);
  }
  output[pathKey] = [...discovered, ...inherited].join(pathApi.delimiter);
  return output;
}

export class TerminalExecutor extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = config;
    this.sessions = new Map();
    this.workspaceRoot = config.workspaceRoot ? fs.realpathSync(config.workspaceRoot) : null;
    this.shell = config.shell || defaultShell();
    this.checkpoints = config.checkpoints || null;
    this.audit = config.audit || null;
  }

  normalizeSessionId(sessionId = 'default') {
    return String(sessionId || 'default').trim().slice(0, 128) || 'default';
  }

  _preSpawnFailure(run, session, error, checkpoint = null, status = 'error', exitCode = 1) {
    if (session.activeRun === run) session.activeRun = null;
    run.finalized = true;
    const message = error?.message || String(error);
    const record = {
      runId: run.runId,
      sessionId: session.id,
      command: redactSecrets(run.command).text,
      status,
      exitCode,
      signal: null,
      cwd: run.cwd,
      stdout: '',
      stderr: `${redactSecrets(message).text}\n`,
      redaction: redactSecrets(message).redaction,
      truncated: false,
      turnId: run.turnId ?? null,
      seq: run.seq ?? null,
      idempotencyKey: run.idempotencyKey ?? null,
      checkpointId: checkpoint?.ok ? checkpoint.id : null,
      durationMs: Date.now() - run.startedAt,
      startedAt: run.startedAt,
      finishedAt: Date.now(),
    };
    try { this.audit?.recordExecution(record); } catch (error) { this._auditFailed(error); }
    if (run.cwdEpoch === (session.cwdEpoch || 0)) {
      session.history.push({
        runId: run.runId, command: record.command, status: record.status,
        exitCode, cwd: record.cwd, durationMs: record.durationMs, startedAt: run.startedAt,
      });
      if (session.history.length > MAX_HISTORY_PER_SESSION) session.history.shift();
    }
    this.emit('exec:end', record);
    run.complete?.(record);
    return record;
  }

  /** Audit failures never block execution, but they are recorded, not silent. */
  _auditFailed(error) {
    this.audit?.recordFailure?.(error);
  }

  _auditDecision(result) {
    if (!this.audit) return;
    try {
      this.audit.append({
        type: 'exec',
        sessionId: result.sessionId || 'default',
        runId: result.runId || null,
        command: redactSecrets(result.command || '').text,
        cwd: result.cwd || null,
        status: result.status,
        safety: result.decision
          ? {
            decision: result.decision,
            ruleId: result.ruleId,
            reason: redactSecrets(result.reason || '').text,
          }
          : redactSafety(result.safety),
        exitCode: result.exitCode ?? null,
        durationMs: 0,
        turnId: result.turnId || null,
        seq: result.seq ?? null,
        idempotencyKey: result.idempotencyKey || null,
      });
    } catch (error) { this._auditFailed(error); }
  }

  listCheckpoints({ sessionId = 'default', limit = 20 } = {}) {
    if (!this.checkpoints) return [];
    return this.checkpoints.list({ sessionId, limit });
  }

  rollbackCheckpoint(id, options = {}) {
    if (!this.checkpoints) return { ok: false, error: 'Checkpoints are disabled.' };
    if (options.sessionId && this.getStatus(options.sessionId).busy) {
      return { ok: false, error: 'Cannot roll back a session while a command is running.' };
    }
    return this.checkpoints.rollback(id, options);
  }

  getOrCreateSession(sessionId = 'default') {
    const id = this.normalizeSessionId(sessionId);
    let session = this.sessions.get(id);
    if (!session) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const idle = [...this.sessions.values()]
          .filter((candidate) => !candidate.activeRun)
          .sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (!idle) throw new Error('Session limit reached; all existing sessions are busy.');
        this.sessions.delete(idle.id);
      }
      session = {
        id,
        cwd: this.workspaceRoot || process.cwd(),
        activeRun: null,
        history: [],
        lastUsed: Date.now(),
      };
      this.sessions.set(id, session);
    }
    session.lastUsed = Date.now();
    return session;
  }

  getSession(sessionId = 'default') {
    const session = this.sessions.get(this.normalizeSessionId(sessionId));
    if (session) session.lastUsed = Date.now();
    return session || null;
  }

  prepareExecutionRequest(request) {
    const session = this.getSession(request.sessionId);
    const baseCwd = session?.cwd || this.workspaceRoot || process.cwd();
    let cwd = request.cwd ? path.resolve(baseCwd, request.cwd) : baseCwd;
    try {
      if (fs.statSync(cwd).isDirectory()) cwd = fs.realpathSync(cwd);
    } catch {
      // execute() returns the structured missing-directory result.
    }
    return { ...request, cwd, cwdEpoch: session?.cwdEpoch || 0 };
  }

  deleteSession(sessionId = 'default') {
    const id = this.normalizeSessionId(sessionId);
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: 'Session not found.', sessionId: id };
    if (session.activeRun) return { ok: false, error: 'Cannot delete a busy session.', sessionId: id };
    this.sessions.delete(id);
    return { ok: true, sessionId: id };
  }

  resetSession(sessionId = 'default', newCwd = null) {
    const session = this.getOrCreateSession(sessionId);
    const requestedCwd = newCwd
      ? path.resolve(session.cwd, newCwd)
      : (this.workspaceRoot || process.cwd());
    let targetCwd;
    try {
      if (!fs.statSync(requestedCwd).isDirectory()) throw new Error('not a directory');
      targetCwd = fs.realpathSync(requestedCwd);
    } catch {
      return { ok: false, error: `Directory does not exist: ${requestedCwd}` };
    }

    // Validate before killing: an invalid reset must not stop valid work.
    if (session.activeRun) this.killSession(session.id);
    // Bump the epoch before the killed run's async finalizer can resume so it
    // cannot overwrite cwd or repopulate the freshly cleared history.
    session.cwdEpoch = (session.cwdEpoch || 0) + 1;
    session.cwd = targetCwd;
    session.history = [];
    this.emit('session:reset', { sessionId: session.id, cwd: session.cwd });
    return { ok: true, sessionId: session.id, cwd: session.cwd };
  }

  getStatus(sessionId = 'default') {
    const id = this.normalizeSessionId(sessionId);
    const session = this.getSession(id);
    return {
      sessionId: id,
      cwd: session?.cwd || this.workspaceRoot || process.cwd(),
      shell: this.shell,
      platform: process.platform,
      workspaceRoot: this.workspaceRoot,
      defaultTimeoutMs: Math.max(1_000, Math.min(Number(this.config.defaultTimeoutMs) || 60_000, 600_000)),
      maxTimeoutMs: 600_000,
      checkpointsEnabled: Boolean(this.checkpoints && this.config.checkpointsEnabled !== false),
      busy: Boolean(session?.activeRun),
      activeRun: session?.activeRun
        ? {
            runId: session.activeRun.runId,
            command: redactSecrets(session.activeRun.command || '').text,
            startedAt: session.activeRun.startedAt,
            cwd: session.activeRun.cwd,
            turnId: session.activeRun.turnId ?? null,
            seq: session.activeRun.seq ?? null,
            idempotencyKey: session.activeRun.idempotencyKey ?? null,
          }
        : null,
    };
  }

  getHistory(sessionId = 'default') {
    const session = this.getSession(sessionId);
    return session ? [...session.history] : [];
  }

  killSession(sessionId = 'default') {
    const session = this.sessions.get(this.normalizeSessionId(sessionId));
    if (!session || !session.activeRun) {
      return { killed: false, reason: 'No active command running in session.', sessionId: this.normalizeSessionId(sessionId) };
    }

    const run = session.activeRun;
    run.killed = true;
    if (run.timer) {
      clearTimeout(run.timer);
      run.timer = null;
    }

    const pid = run.child?.pid;
    if (pid) this._terminateProcessTree(pid, run.child, run);

    try {
      this.audit?.append({
        type: 'kill', sessionId: session.id, runId: run.runId,
        turnId: run.turnId ?? null, seq: run.seq ?? null, idempotencyKey: run.idempotencyKey ?? null,
      });
    } catch (error) { this._auditFailed(error); }
    this.emit('exec:kill', {
      sessionId: session.id,
      runId: run.runId,
      command: redactSecrets(run.command || '').text,
      turnId: run.turnId ?? null,
      seq: run.seq ?? null,
      idempotencyKey: run.idempotencyKey ?? null,
    });
    return { killed: true, runId: run.runId, sessionId: session.id };
  }

  _terminateProcessTree(pid, child, run = null) {
    if (process.platform === 'win32') {
      // cmd.exe child.kill() does not terminate descendants. taskkill is the
      // built-in tree-kill fallback until Windows Job Objects are introduced.
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore',
      }).on('error', () => {
        // Best-effort tree kill; the direct child signal below is the fallback.
      });
      try {
        child.kill('SIGTERM');
      } catch {
        // The child may already have exited.
      }
      return;
    }
    const sendSignal = (sig) => {
      if (sig === 'SIGKILL') {
        // The shell may have exited while descendants ignore SIGTERM. Signal
        // the group only if it still exists, reducing PID-reuse risk.
        try {
          process.kill(-pid, 0);
          process.kill(-pid, sig);
        } catch {
          // The process group may already be gone.
        }
        return;
      }
      if (run?.finalized || child?.exitCode !== null && child?.exitCode !== undefined) return;
      try {
        process.kill(-pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // The child may have exited between the group and direct signals.
        }
      }
    };

    sendSignal('SIGTERM');
    if (run) {
      if (run.forceTimer) clearTimeout(run.forceTimer);
      run.forceTimer = setTimeout(() => {
        run.forceTimer = null;
        sendSignal('SIGKILL');
      }, 1200);
      run.forceTimer.unref?.();
    }
  }

  killAllSessions() {
    return [...this.sessions.values()]
      .filter((session) => session.activeRun)
      .map((session) => this.killSession(session.id));
  }

  async stopAll({ graceMs = 2000 } = {}) {
    const runs = [...this.sessions.values()].filter((session) => session.activeRun).map((session) => session.activeRun);
    this.killAllSessions();
    if (!runs.length) return;
    let timer;
    await Promise.race([
      Promise.all(runs.map((run) => run.completion).filter(Boolean)),
      new Promise((resolve) => { timer = setTimeout(resolve, graceMs); }),
    ]);
    if (timer) clearTimeout(timer);
    for (const run of runs) {
      if (!run.finalized && run.child?.pid) this._terminateProcessTree(run.child.pid, run.child, run);
    }
  }

  async execute({
    command,
    sessionId = 'default',
    cwd = null,
    timeoutMs = null,
    confirmed = false,
    turnId = null,
    seq = null,
    idempotencyKey = null,
  }) {
    const session = this.getOrCreateSession(sessionId);
    if (session.activeRun) {
      return {
        status: 'busy',
        error: 'Session already has a running command. Wait for completion or trigger kill switch.',
        runId: session.activeRun.runId,
        cwd: session.cwd,
      };
    }

    const requestedCwd = cwd ? path.resolve(session.cwd, cwd) : session.cwd;
    let effectiveCwd;
    try {
      if (!fs.statSync(requestedCwd).isDirectory()) throw new Error('not a directory');
      effectiveCwd = fs.realpathSync(requestedCwd);
    } catch {
      return {
        status: 'error',
        error: `Working directory does not exist: ${requestedCwd}`,
        exitCode: 1,
        cwd: session.cwd,
        stdout: '',
        stderr: `Working directory does not exist: ${requestedCwd}\n`,
        durationMs: 0,
      };
    }

    const safety = evaluateCommandSafety(command, {
      workspaceRoot: this.workspaceRoot,
      cwd: effectiveCwd,
      platform: process.platform,
    });

    const safeSafety = redactSafety(safety);
    if (safety.decision === 'block') {
      this._auditDecision({
        ...safeSafety, status: 'blocked', command, cwd: effectiveCwd, sessionId: session.id,
        turnId, seq, idempotencyKey,
      });
      return {
        status: 'blocked',
        safety: safeSafety,
        error: safeSafety.reason,
        exitCode: 126,
        cwd: effectiveCwd,
        stdout: '',
        stderr: `[BLOCKED] ${safeSafety.reason}\n`,
        durationMs: 0,
      };
    }

    if (safety.decision === 'confirm' && !confirmed) {
      this._auditDecision({
        ...safeSafety, status: 'confirmation_required', command, cwd: effectiveCwd, sessionId: session.id,
        turnId, seq, idempotencyKey,
      });
      return {
        status: 'confirmation_required',
        safety: safeSafety,
        cwd: effectiveCwd,
        command: redactSecrets(command).text,
      };
    }

    const runId = crypto.randomUUID();
    const startedAt = Date.now();
    // Reserve the session before asynchronous checkpoint I/O. Without this,
    // two same-session requests can both pass the busy check while snapshotting
    // and then overwrite each other's activeRun when they spawn.
    /** @type {(record: unknown) => void} */
    let completeRun;
    // Promise executors run synchronously, so the resolver is ready before this run is used.
    const run = {
      runId,
      command,
      cwd: effectiveCwd,
      startedAt,
      turnId,
      seq,
      idempotencyKey,
      child: null,
      killed: false,
      timer: null,
      finalized: false,
      forceTimer: null,
      cwdEpoch: session.cwdEpoch || 0,
      completion: new Promise((resolve) => { completeRun = resolve; }),
      complete: completeRun,
    };
    session.activeRun = run;

    let checkpoint = null;
    try {
      if (this.checkpoints && this.config.checkpointsEnabled !== false) {
        // Snapshot before spawning so a command cannot race its own rollback
        // point. createAsync yields between file operations, letting independent
        // sessions snapshot concurrently without blocking the event loop.
        const createCheckpoint = this.checkpoints.createAsync || this.checkpoints.create;
        checkpoint = await createCheckpoint.call(this.checkpoints, {
          base: this.workspaceRoot || effectiveCwd,
          sessionId: session.id,
          runId,
          command,
          cwd: effectiveCwd,
        });
      }
    } catch (error) {
      return this._preSpawnFailure(run, session, error);
    }

    // A kill/reset may arrive while the snapshot is in progress. Never spawn a
    // command that the user already cancelled.
    if (run.killed || session.activeRun !== run) {
      const record = {
        runId,
        sessionId: session.id,
        command: redactSecrets(command).text,
        status: 'killed',
        exitCode: 137,
        signal: 'SIGTERM',
        cwd: effectiveCwd,
        stdout: '',
        stderr: '[KILLED] Command terminated by user kill switch.\n',
        redaction: { redacted: false, kinds: [] },
        truncated: false,
        turnId,
        seq,
        idempotencyKey,
        checkpointId: checkpoint?.ok ? checkpoint.id : null,
        durationMs: Date.now() - startedAt,
        startedAt,
        finishedAt: Date.now(),
      };
      if (session.activeRun === run) session.activeRun = null;
      try { this.audit?.recordExecution(record); } catch (error) { this._auditFailed(error); }
      if (run.cwdEpoch === (session.cwdEpoch || 0)) {
        session.history.push({
          runId,
          command: record.command,
          status: record.status,
          exitCode: record.exitCode,
          cwd: record.cwd,
          durationMs: record.durationMs,
          startedAt,
        });
        if (session.history.length > MAX_HISTORY_PER_SESSION) session.history.shift();
      }
      this.emit('exec:end', record);
      run.complete(record);
      return record;
    }

    const effectiveTimeout = Math.max(
      1000,
      Math.min(Number(timeoutMs) || this.config.defaultTimeoutMs || 60_000, 600_000),
    );
    const elapsedBeforeSpawn = Date.now() - startedAt;
    if (elapsedBeforeSpawn >= effectiveTimeout) {
      return this._preSpawnFailure(
        run, session,
        new Error(`[TIMEOUT] Command exceeded ${effectiveTimeout}ms before spawning.`),
        checkpoint, 'timeout', 137,
      );
    }
    const remainingTimeoutMs = effectiveTimeout - elapsedBeforeSpawn;
    const maxOutputBytes = this.config.maxOutputBytes || 32_768;
    const stdoutRedactor = new StreamRedactor();
    const stderrRedactor = new StreamRedactor();

    const tmpPrefix = path.join(os.tmpdir(), `turtle-${runId}`);
    const scriptPath = `${tmpPrefix}.sh`;
    const cwdFilePath = `${tmpPrefix}.cwd`;

    const shellName = path.basename(this.shell).toLowerCase().replace(/\.exe$/, '');
    const isFish = process.platform !== 'win32' && shellName === 'fish';
    const windowsScript = `${command}\r\nset "TURTLES_EXIT=%ERRORLEVEL%"\r\ncd > "%TURTLE_CWD_FILE%"\r\nexit /b %TURTLES_EXIT%`;
    const wrappedScript = process.platform === 'win32'
      ? windowsScript
      : isFish
        ? `function __turtles_record_cwd --on-event fish_exit\n  pwd > "$TURTLE_CWD_FILE"\nend\n${command}\n`
        : `trap 'printf "%s" "$PWD" > "$TURTLE_CWD_FILE"' EXIT\n${command}\n`;

    if (process.platform !== 'win32') {
      try {
        fs.writeFileSync(scriptPath, wrappedScript, { mode: 0o600 });
      } catch (error) {
        try {
          fs.rmSync(scriptPath, { force: true });
        } catch {
          // Best-effort cleanup must not hide the original write failure.
        }
        return this._preSpawnFailure(run, session, error, checkpoint);
      }
    }

    let spawnArgs;
    if (process.platform === 'win32') {
      spawnArgs = ['/d', '/s', '/c', windowsScript];
    } else if (shellName === 'zsh') {
      spawnArgs = ['-f', scriptPath];
    } else if (shellName === 'bash') {
      spawnArgs = ['--noprofile', '--norc', scriptPath];
    } else if (isFish) {
      spawnArgs = ['--no-config', scriptPath];
    } else {
      spawnArgs = [scriptPath];
    }

    return new Promise((resolve) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let timedOut = false;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');

      let child;
      try {
        child = spawn(this.shell, spawnArgs, {
          cwd: effectiveCwd,
          detached: process.platform !== 'win32',
          env: {
            ...buildExecutionEnvironment(),
            TURTLE_CWD_FILE: cwdFilePath,
            TERM: process.env.TERM || 'xterm-256color',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        try {
          fs.rmSync(scriptPath, { force: true });
        } catch {
          // Best-effort cleanup must not hide the original spawn failure.
        }
        resolve(this._preSpawnFailure(run, session, error, checkpoint));
        return;
      }
      run.child = child;

      this.emit('exec:start', {
        sessionId: session.id,
        runId,
        command: redactSecrets(command).text,
        cwd: effectiveCwd,
        startedAt,
        turnId,
        seq,
        idempotencyKey,
      });

      run.timer = setTimeout(() => {
        timedOut = true;
        this._terminateProcessTree(child.pid, child, run);
      }, remainingTimeoutMs);

      const emitOutput = (streamName, redacted) => {
        if (!redacted.text) return;
        this.emit('exec:output', {
          sessionId: session.id,
          runId,
          stream: streamName,
          chunk: redacted.text,
          redaction: { redacted: redacted.redacted, kinds: redacted.kinds },
        });
      };

      const appendChunk = (streamName, chunk) => {
        const text = streamName === 'stdout'
          ? stdoutDecoder.write(chunk)
          : stderrDecoder.write(chunk);
        const bytes = Buffer.byteLength(text, 'utf8');
        if (streamName === 'stdout') {
          if (stdoutBytes < MAX_BUFFER_BYTES) {
            stdoutBuf += text;
            stdoutBytes += bytes;
          }
          emitOutput('stdout', stdoutRedactor.push(text));
        } else if (stderrBytes < MAX_BUFFER_BYTES) {
          stderrBuf += text;
          stderrBytes += bytes;
          emitOutput('stderr', stderrRedactor.push(text));
        }
      };

      child.stdout?.on('data', (chunk) => appendChunk('stdout', chunk));
      child.stderr?.on('data', (chunk) => appendChunk('stderr', chunk));

      const finalize = (code, signal, spawnError = null) => {
        // On spawn failure Node emits both 'error' and 'close'; only settle once.
        if (run.finalized) return;
        run.finalized = true;
        if (run.timer) {
          clearTimeout(run.timer);
          run.timer = null;
        }
        if (run.forceTimer && !run.killed && !timedOut) {
          clearTimeout(run.forceTimer);
          run.forceTimer = null;
        }
        if (session.activeRun === run) session.activeRun = null;

        let nextCwd = effectiveCwd;
        try {
          if (fs.existsSync(cwdFilePath)) {
            const recorded = fs.readFileSync(cwdFilePath, 'utf8').trim();
            if (recorded && fs.existsSync(recorded) && fs.statSync(recorded).isDirectory()) {
              nextCwd = fs.realpathSync(recorded);
            }
          }
        } catch {
          // Ignore cwd read errors
        }

        try {
          fs.rmSync(scriptPath, { force: true });
        } catch {
          // Temporary-file cleanup is best effort after the command has ended.
        }
        try {
          fs.rmSync(cwdFilePath, { force: true });
        } catch {
          // Temporary-file cleanup is best effort after the command has ended.
        }

        if (run.cwdEpoch === (session.cwdEpoch || 0)) {
          session.cwd = nextCwd;
        }
        const durationMs = Date.now() - startedAt;

        if (spawnError) {
          stderrBuf += `${spawnError.message}\n`;
        }
        if (timedOut) {
          stderrBuf += `\n[TIMEOUT] Command exceeded ${effectiveTimeout}ms and was terminated.\n`;
        } else if (run.killed) {
          stderrBuf += '\n[KILLED] Command terminated by user kill switch.\n';
        }

        const stdoutTail = stdoutDecoder.end();
        const stderrTail = stderrDecoder.end();
        if (stdoutTail && stdoutBytes < MAX_BUFFER_BYTES) {
          stdoutBuf += stdoutTail;
          stdoutBytes += Buffer.byteLength(stdoutTail, 'utf8');
          emitOutput('stdout', stdoutRedactor.push(stdoutTail));
        }
        if (stderrTail && stderrBytes < MAX_BUFFER_BYTES) {
          stderrBuf += stderrTail;
          stderrBytes += Buffer.byteLength(stderrTail, 'utf8');
          emitOutput('stderr', stderrRedactor.push(stderrTail));
        }
        // Emit any held-back stream tails only after redaction.
        emitOutput('stdout', stdoutRedactor.flush());
        emitOutput('stderr', stderrRedactor.flush());

        // Redact the complete capture before truncation so a credential crossing
        // the omitted middle cannot leave a recognizable prefix or suffix.
        const redacted = redactResult({ stdout: stdoutBuf, stderr: stderrBuf });
        const outResult = truncateOutput(redacted.stdout, maxOutputBytes);
        const errResult = truncateOutput(redacted.stderr, maxOutputBytes);
        const exitCode = typeof code === 'number' ? code : (run.killed || timedOut ? 137 : 1);
        const status = run.killed
          ? 'killed'
          : timedOut
            ? 'timeout'
            : (spawnError ? 'error' : 'completed');

        const safeCommand = redactSecrets(command).text;
        const record = {
          runId,
          sessionId: session.id,
          command: safeCommand,
          status,
          exitCode,
          signal: signal || null,
          cwd: nextCwd,
          stdout: redacted.stdout,
          stderr: redacted.stderr,
          redaction: redacted.redaction,
          truncated: outResult.truncated || errResult.truncated,
          turnId,
          seq,
          idempotencyKey,
          checkpointId: checkpoint?.ok ? checkpoint.id : null,
          durationMs,
          startedAt,
          finishedAt: Date.now(),
        };

        if (this.audit) {
          try { this.audit.recordExecution(record); } catch (error) { this._auditFailed(error); }
        }

        if (run.cwdEpoch === (session.cwdEpoch || 0)) {
          session.history.push({
            runId,
            command: safeCommand,
            status,
            exitCode,
            cwd: nextCwd,
            durationMs,
            startedAt,
          });
          if (session.history.length > MAX_HISTORY_PER_SESSION) session.history.shift();
        }

        this.emit('exec:end', record);
        run.complete(record);
        resolve(record);
      };

      child.on('error', (err) => finalize(1, null, err));
      child.on('close', (code, signal) => finalize(code, signal));
    });
  }
}
