import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isPathInsideRoot } from './safety.js';
import { redactSecrets } from './redaction.js';

const DEFAULT_EXCLUDE = new Set(['.git', 'node_modules', '.turtles-agent', 'dist', 'build']);
const CHECKPOINT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/**
 * @typedef {object} CheckpointOptions
 * @property {string} [base]
 * @property {string} [sessionId]
 * @property {string | null} [runId]
 * @property {string} [command]
 * @property {string | null} [cwd]
 */

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

function isMissing(error) {
  return error?.code === 'ENOENT';
}

export class CheckpointManager {
  constructor(options = {}) {
    this.rootDir = path.resolve(options.rootDir);
    this.maxCheckpoints = options.maxCheckpoints ?? 10;
    this.maxBytes = options.maxBytes ?? 25 * 1024 * 1024;
    this.maxFileBytes = options.maxFileBytes ?? 2 * 1024 * 1024;
    this.exclude = new Set([
      ...DEFAULT_EXCLUDE,
      path.basename(this.rootDir),
      ...(options.exclude || []),
    ]);
    this.pruneTail = Promise.resolve();
    this.pruning = false;
  }

  _checkpointDir(id) {
    const value = String(id || '');
    if (!CHECKPOINT_ID_PATTERN.test(value)) return null;
    return path.join(this.rootDir, value);
  }

  _safeRelativePath(root, rel) {
    if (typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
    const normalized = path.normalize(rel);
    if (path.isAbsolute(normalized) || normalized === '..' || normalized.startsWith(`..${path.sep}`)) {
      return null;
    }
    const full = path.resolve(root, normalized);
    return isPathInsideRoot(full, root) ? full : null;
  }

  _realPathInside(rootReal, candidate) {
    try {
      return isPathInsideRoot(fs.realpathSync(candidate), rootReal);
    } catch {
      return false;
    }
  }

  _walk(base, { enforceLimits = true } = {}) {
    const files = [];
    let totalBytes = 0;
    let truncated = false;
    const visit = (dir) => {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (this.exclude.has(entry.name) || entry.name.startsWith('.turtles-rollback-')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          visit(full);
          continue;
        }
        if (!entry.isFile()) continue;
        const stat = fs.statSync(full);
        if (enforceLimits && stat.size > this.maxFileBytes) {
          truncated = true;
          continue;
        }
        if (enforceLimits && totalBytes + stat.size > this.maxBytes) {
          truncated = true;
          continue;
        }
        files.push({ rel: path.relative(base, full), size: stat.size });
        totalBytes += stat.size;
      }
    };
    visit(base);
    return { files, totalBytes, truncated };
  }

  _manifest(base, id, files, totalBytes, truncated, metadata) {
    return {
      id,
      createdAt: new Date().toISOString(),
      base,
      sessionId: metadata.sessionId || 'default',
      runId: metadata.runId || null,
      command: redactSecrets(metadata.command || '').text,
      cwd: metadata.cwd || null,
      files,
      bytes: totalBytes,
      truncated,
    };
  }

  _result(id, files, totalBytes, truncated, base) {
    return { ok: true, id, fileCount: files.length, bytes: totalBytes, truncated, base };
  }

  /** @param {CheckpointOptions} [options] */
  create({ base, sessionId = 'default', runId = null, command = '', cwd = null } = {}) {
    const resolvedBase = path.resolve(base || cwd || process.cwd());
    try {
      if (!fs.statSync(resolvedBase).isDirectory()) throw new Error('not a directory');
    } catch {
      return { ok: false, error: `Checkpoint base does not exist: ${resolvedBase}` };
    }

    const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const stage = path.join(this.rootDir, `.stage-${id}`);
    const dir = path.join(this.rootDir, id);
    try {
      const { files, totalBytes, truncated } = this._walk(resolvedBase);
      fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
      for (const file of files) {
        const dest = path.join(stage, file.rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.copyFileSync(path.join(resolvedBase, file.rel), dest);
      }
      const manifest = this._manifest(resolvedBase, id, files, totalBytes, truncated, {
        sessionId, runId, command, cwd,
      });
      fs.writeFileSync(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
      fs.renameSync(stage, dir);
      this._prune();
      return this._result(id, files, totalBytes, truncated, resolvedBase);
    } catch (error) {
      try {
        fs.rmSync(stage, { recursive: true, force: true });
      } catch {
        // Best-effort staging cleanup must not hide the original creation error.
      }
      return { ok: false, error: `Checkpoint creation failed: ${error.message}` };
    }
  }

  async _walkAsync(base) {
    const collect = async (dir) => {
      let entries;
      try {
        entries = (await fs.promises.readdir(dir, { withFileTypes: true }))
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        return { files: [], localTruncated: true };
      }
      const dirs = [];
      const candidates = [];
      for (const entry of entries) {
        if (this.exclude.has(entry.name) || entry.name.startsWith('.turtles-rollback-')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) dirs.push(full);
        else if (entry.isFile()) candidates.push({ full, rel: path.relative(base, full) });
      }
      const stats = await mapLimit(candidates, 16, async (candidate) => {
        try {
          const stat = await fs.promises.stat(candidate.full);
          if (stat.size > this.maxFileBytes) return { tooLarge: true };
          return { rel: candidate.rel, size: stat.size };
        } catch {
          return { unreadable: true };
        }
      });
      const children = await mapLimit(dirs, 8, collect);
      return {
        files: [
          ...stats.filter((item) => item && !item.tooLarge && !item.unreadable),
          ...children.flatMap((child) => child.files),
        ],
        localTruncated: stats.some((item) => item?.tooLarge || item?.unreadable)
          || children.some((child) => child.localTruncated),
      };
    };
    const collected = await collect(base);
    const files = [];
    let totalBytes = 0;
    let truncated = collected.localTruncated;
    for (const file of collected.files) {
      if (totalBytes + file.size > this.maxBytes) {
        truncated = true;
        continue;
      }
      files.push(file);
      totalBytes += file.size;
    }
    return { files, totalBytes, truncated };
  }

  /** @param {CheckpointOptions} [options] */
  async createAsync({ base, sessionId = 'default', runId = null, command = '', cwd = null } = {}) {
    const resolvedBase = path.resolve(base || cwd || process.cwd());
    try {
      if (!(await fs.promises.stat(resolvedBase)).isDirectory()) throw new Error('not a directory');
    } catch {
      return { ok: false, error: `Checkpoint base does not exist: ${resolvedBase}` };
    }

    const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const stage = path.join(this.rootDir, `.stage-${id}`);
    const dir = path.join(this.rootDir, id);
    try {
      const { files, totalBytes, truncated } = await this._walkAsync(resolvedBase);
      await fs.promises.mkdir(stage, { recursive: true, mode: 0o700 });
      const copies = await mapLimit(files, 8, async (file) => {
        try {
          const dest = path.join(stage, file.rel);
          await fs.promises.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
          await fs.promises.copyFile(path.join(resolvedBase, file.rel), dest);
          return null;
        } catch (error) {
          return error;
        }
      });
      const copyError = copies.find(Boolean);
      if (copyError) throw copyError;
      const manifest = this._manifest(resolvedBase, id, files, totalBytes, truncated, {
        sessionId, runId, command, cwd,
      });
      await fs.promises.writeFile(
        path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 },
      );
      await fs.promises.rename(stage, dir);
      await this._pruneAsync();
      return this._result(id, files, totalBytes, truncated, resolvedBase);
    } catch (error) {
      await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
      return { ok: false, error: `Checkpoint creation failed: ${error.message}` };
    }
  }

  list({ sessionId = null, limit = 20 } = {}) {
    if (!fs.existsSync(this.rootDir)) return [];
    const result = [];
    for (const name of fs.readdirSync(this.rootDir)) {
      if (!CHECKPOINT_ID_PATTERN.test(name)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(path.join(this.rootDir, name, 'manifest.json'), 'utf8'));
        if (manifest.id !== name) continue;
        if (!sessionId || manifest.sessionId === sessionId) result.push(manifest);
      } catch {
        // Ignore incomplete or concurrently removed checkpoints.
      }
    }
    result.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return result.slice(0, limit);
  }

  _assertSafeTarget(realBase, target) {
    const relative = path.relative(realBase, target);
    let current = realBase;
    for (const part of relative.split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      let stat;
      try { stat = fs.lstatSync(current); } catch (error) { if (isMissing(error)) continue; throw error; }
      if (stat.isSymbolicLink()) throw new Error(`Unsafe symlink in rollback path: ${current}`);
    }
  }

  rollback(id, { base = null, confirmed = false, sessionId = null } = {}) {
    if (!confirmed) return { ok: false, error: 'Rollback requires confirmed: true.' };
    const dir = this._checkpointDir(id);
    if (!dir) return { ok: false, error: 'Invalid checkpoint id.' };
    let manifest;
    let checkpointReal;
    let manifestReal;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      checkpointReal = fs.realpathSync(dir);
      manifestReal = fs.realpathSync(manifest.base);
    } catch {
      return { ok: false, error: 'Checkpoint manifest is invalid or its base no longer exists.' };
    }
    if (!manifest || !Array.isArray(manifest.files) || manifest.id !== id) {
      return { ok: false, error: 'Checkpoint manifest is invalid.' };
    }
    if (sessionId && manifest.sessionId !== sessionId) {
      return { ok: false, error: 'Checkpoint belongs to a different session.' };
    }

    let targetBase = manifest.base;
    if (base) {
      const requested = path.resolve(base);
      try {
        if (!fs.statSync(requested).isDirectory() || fs.realpathSync(requested) !== manifestReal) {
          return { ok: false, error: 'Rollback target must match the checkpoint base.' };
        }
      } catch {
        return { ok: false, error: 'Rollback target must match the checkpoint base.' };
      }
      targetBase = requested;
    }
    let realTargetBase;
    try { realTargetBase = fs.realpathSync(targetBase); } catch {
      return { ok: false, error: 'Rollback target base no longer exists.' };
    }
    if (realTargetBase !== manifestReal) {
      return { ok: false, error: 'Rollback target must match the checkpoint base.' };
    }
    // Operate on the canonical path so /var -> /private/var style symlinks in
    // the base itself are not mistaken for unsafe nested symlinks.
    targetBase = realTargetBase;

    const known = new Set();
    const restoreFiles = [];
    try {
      for (const file of manifest.files) {
        if (!file || typeof file.rel !== 'string' || path.normalize(file.rel) === 'manifest.json'
          || !this._safeRelativePath(dir, file.rel) || !this._safeRelativePath(targetBase, file.rel)) {
          throw new Error('Checkpoint contains an unsafe path.');
        }
        known.add(path.normalize(file.rel));
        const source = this._safeRelativePath(dir, file.rel);
        const target = this._safeRelativePath(targetBase, file.rel);
        if (!fs.existsSync(source) || !fs.statSync(source).isFile()
          || !this._realPathInside(checkpointReal, source)) {
          throw new Error(`Checkpoint source is missing or unsafe: ${file.rel}`);
        }
        this._assertSafeTarget(realTargetBase, target);
        if (fs.existsSync(target) && !fs.statSync(target).isFile()) {
          throw new Error(`Rollback target is not a regular file: ${file.rel}`);
        }
        restoreFiles.push({ rel: file.rel, source, target });
      }

      // Scan every non-excluded file, not only snapshot-sized files. Large new
      // files must not survive a rollback that reports success.
      const current = this._walk(realTargetBase, { enforceLimits: false }).files;
      const removeFiles = [];
      for (const file of current) {
        const rel = path.normalize(file.rel);
        if (known.has(rel)) continue;
        const target = this._safeRelativePath(realTargetBase, rel);
        if (!target) throw new Error('Current workspace contains an unsafe path.');
        this._assertSafeTarget(realTargetBase, target);
        removeFiles.push({ rel, target });
      }
      // Refuse to guess when unclassified symlinks are present in live paths.
      const inspectLinks = (dirPath) => {
        for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
          if (this.exclude.has(entry.name) || entry.name.startsWith('.turtles-rollback-')) continue;
          const full = path.join(dirPath, entry.name);
          if (entry.isSymbolicLink()) throw new Error(`Workspace contains a symlink that rollback cannot classify: ${full}`);
          if (entry.isDirectory()) inspectLinks(full);
        }
      };
      inspectLinks(realTargetBase);

      const staging = fs.mkdtempSync(path.join(realTargetBase, '.turtles-rollback-'));
      const operations = [];
      try {
        for (const file of removeFiles) {
          const backup = path.join(staging, 'backup', file.rel);
          fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
          fs.renameSync(file.target, backup);
          operations.push({ ...file, backup, kind: 'remove', applied: true });
        }
        for (const file of restoreFiles) {
          const backup = path.join(staging, 'backup', file.rel);
          fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
          let hadOriginal = false;
          if (fs.existsSync(file.target)) {
            fs.renameSync(file.target, backup);
            hadOriginal = true;
          }
          const operation = { ...file, backup, kind: 'restore', hadOriginal, applied: false };
          operations.push(operation);
          const stagedRestore = path.join(staging, 'restore', file.rel);
          fs.mkdirSync(path.dirname(stagedRestore), { recursive: true, mode: 0o700 });
          fs.copyFileSync(file.source, stagedRestore);
          fs.renameSync(stagedRestore, file.target);
          operation.applied = true;
        }
      } catch (error) {
        let recoveryError = null;
        for (const operation of operations.reverse()) {
          try {
            if (operation.applied) fs.rmSync(operation.target, { force: true });
            if (fs.existsSync(operation.backup)) fs.renameSync(operation.backup, operation.target);
          } catch (reverseError) {
            recoveryError ||= reverseError;
          }
        }
        if (recoveryError) {
          return {
            ok: false,
            error: `Rollback failed and recovery was incomplete: ${error.message}; backups retained at ${staging}`,
          };
        }
        fs.rmSync(staging, { recursive: true, force: true });
        return { ok: false, error: `Rollback failed without changes: ${error.message}` };
      }
      let warning = null;
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch (error) {
        warning = `Rollback completed but backup cleanup failed: ${error.message}`;
      }
      return {
        ok: true, id, restored: restoreFiles.length, removed: removeFiles.length,
        base: targetBase, ...(warning ? { warning } : {}),
      };
    } catch (error) {
      return { ok: false, error: `Rollback preflight failed: ${error.message}` };
    }
  }

  delete(id) {
    const dir = this._checkpointDir(id);
    if (!dir || !fs.existsSync(dir)) return { ok: false, error: 'Checkpoint not found.' };
    fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true, id };
  }

  _prune() {
    if (this.pruning) {
      this.pruneTail.then(() => this._prune()).catch(() => {});
      return;
    }
    this._pruneNow();
  }

  _pruneNow() {
    if (!fs.existsSync(this.rootDir)) return;
    const dirs = [];
    for (const name of fs.readdirSync(this.rootDir)) {
      if (!CHECKPOINT_ID_PATTERN.test(name)) continue;
      try {
        const stat = fs.statSync(path.join(this.rootDir, name));
        if (stat.isDirectory()) dirs.push({ name, mtimeMs: stat.mtimeMs });
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const entry of dirs.slice(this.maxCheckpoints)) {
      try { fs.rmSync(path.join(this.rootDir, entry.name), { recursive: true, force: true }); } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  }

  async _pruneAsync() {
    const task = this.pruneTail.then(() => {
      this.pruning = true;
      try { this._pruneNow(); } finally { this.pruning = false; }
    });
    this.pruneTail = task.catch(() => {});
    return task;
  }
}
