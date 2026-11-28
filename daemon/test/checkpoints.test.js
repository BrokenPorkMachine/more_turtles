import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CheckpointManager } from '../src/checkpoints.js';

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-checkpoint-'));
  return {
    root,
    workspace: fs.mkdirSync(path.join(root, 'workspace'), { recursive: true }) || path.join(root, 'workspace'),
    checkpoints: path.join(root, 'checkpoints'),
  };
}

test('checkpoint can be created, listed, rolled back and deleted', () => {
  const { workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  fs.mkdirSync(path.join(workspace, 'sub'));
  fs.writeFileSync(path.join(workspace, 'sub', 'b.txt'), 'nested');

  const manager = new CheckpointManager({ rootDir: checkpoints });
  const created = manager.create({ base: workspace, sessionId: 's1', command: 'edit files' });
  assert.equal(created.ok, true);
  assert.equal(created.fileCount, 2);

  fs.writeFileSync(path.join(workspace, 'a.txt'), 'changed');
  fs.writeFileSync(path.join(workspace, 'new.txt'), 'added later');

  const listed = manager.list({ sessionId: 's1' });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].command, 'edit files');

  const denied = manager.rollback(created.id);
  assert.equal(denied.ok, false);
  assert.match(denied.error, /confirmed/);

  const restored = manager.rollback(created.id, { confirmed: true });
  assert.equal(restored.ok, true);
  assert.equal(restored.restored, 2);
  assert.equal(restored.removed, 1);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'original');
  assert.equal(fs.existsSync(path.join(workspace, 'new.txt')), false);

  assert.equal(manager.delete(created.id).ok, true);
  assert.equal(manager.list().length, 0);
});

test('createAsync produces a rollback-ready checkpoint', async () => {
  const { workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints });

  const created = await manager.createAsync({ base: workspace, sessionId: 'async', command: 'edit' });
  assert.equal(created.ok, true);
  assert.equal(created.fileCount, 1);
  assert.equal(manager.list({ sessionId: 'async' }).length, 1);

  fs.writeFileSync(path.join(workspace, 'a.txt'), 'changed');
  const restored = manager.rollback(created.id, { confirmed: true });
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'original');
});

test('checkpoint manifests redact command text', () => {
  const { workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints });
  const created = manager.create({
    base: workspace,
    command: 'export AWS_SECRET_ACCESS_KEY=supersecret123 && echo ok',
  });
  assert.equal(created.ok, true);
  const [manifest] = manager.list();
  assert.ok(!manifest.command.includes('supersecret123'));
  assert.match(manifest.command, /AWS_SECRET_ACCESS_KEY=\[REDACTED\]/);
});

test('rollback refuses mismatched bases and unsafe checkpoint ids', () => {
  const { root, workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints });
  const created = manager.create({ base: workspace, command: 'edit' });
  const other = path.join(root, 'other');
  fs.mkdirSync(other);

  const mismatched = manager.rollback(created.id, { confirmed: true, base: other });
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.error, /checkpoint base/);

  assert.equal(manager.rollback('..', { confirmed: true }).ok, false);
});

test('rollback rejects unsafe manifest paths', () => {
  const { root, workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints });
  const created = manager.create({ base: workspace, command: 'edit' });

  const manifestPath = path.join(checkpoints, created.id, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.files = [{ rel: '../outside.txt', size: 0 }];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));

  const outside = path.join(root, 'outside.txt');
  fs.writeFileSync(outside, 'untouched');
  const result = manager.rollback(created.id, { confirmed: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /unsafe path/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'untouched');
});

test('checkpoints are pruned to the configured maximum', () => {
  const { workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'f.txt'), 'x');
  const manager = new CheckpointManager({ rootDir: checkpoints, maxCheckpoints: 2 });
  for (const cmd of ['one', 'two', 'three']) {
    assert.equal(manager.create({ base: workspace, command: cmd }).ok, true);
  }
  assert.equal(manager.list().length, 2);
});

test('rollback removes large new files instead of reporting false success', () => {
  const { workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints, maxFileBytes: 1024 });
  const created = manager.create({ base: workspace });
  const large = path.join(workspace, 'large-new.bin');
  fs.writeFileSync(large, Buffer.alloc(4096, 1));
  const result = manager.rollback(created.id, { confirmed: true });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(large), false);
});

test('rollback preflights missing snapshot sources before changing the workspace', () => {
  const { workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints });
  const created = manager.create({ base: workspace });
  fs.rmSync(path.join(checkpoints, created.id, 'a.txt'));
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'changed');
  fs.writeFileSync(path.join(workspace, 'new.txt'), 'new');
  const result = manager.rollback(created.id, { confirmed: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /source is missing/);
  assert.equal(fs.readFileSync(path.join(workspace, 'a.txt'), 'utf8'), 'changed');
  assert.equal(fs.readFileSync(path.join(workspace, 'new.txt'), 'utf8'), 'new');
});

test('rollback refuses unclassified symlinks before mutation', () => {
  const { root, workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints });
  const created = manager.create({ base: workspace });
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(workspace, 'link'));
  const result = manager.rollback(created.id, { confirmed: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /symlink/);
  assert.equal(fs.readlinkSync(path.join(workspace, 'link')), outside);
});

test('concurrent checkpoint creation cannot prune an in-progress snapshot', async () => {
  const { workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints, maxCheckpoints: 1 });
  const results = await Promise.all(Array.from({ length: 8 }, (_, index) => manager.createAsync({
    base: workspace, sessionId: `concurrent-${index}`, command: `edit ${index}`,
  })));
  assert.ok(results.every((result) => result.ok), JSON.stringify(results));
  assert.equal(manager.list().length, 1);
});

test('rollback enforces checkpoint session ownership when provided', () => {
  const { workspace, checkpoints } = tempDirs();
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'original');
  const manager = new CheckpointManager({ rootDir: checkpoints });
  const created = manager.create({ base: workspace, sessionId: 'owner' });
  const result = manager.rollback(created.id, { confirmed: true, sessionId: 'other' });
  assert.equal(result.ok, false);
  assert.match(result.error, /different session/);
});

test('checkpoint creation rejects a missing base directory', () => {
  const { root, checkpoints } = tempDirs();
  const manager = new CheckpointManager({ rootDir: checkpoints });
  const result = manager.create({ base: path.join(root, 'missing') });
  assert.equal(result.ok, false);
  assert.match(result.error, /does not exist/);
});
