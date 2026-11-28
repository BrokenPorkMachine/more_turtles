#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { loadOrCreateConfig, generateToken, getDefaultConfigPath } from './config.js';
import { createDaemonServer } from './server.js';
import { AuditLog } from './audit.js';
import { CheckpointManager } from './checkpoints.js';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      opts.port = Number(argv[++i]);
    } else if (arg === '--workspace' && argv[i + 1]) {
      opts.workspaceRoot = path.resolve(argv[++i]);
    } else if (arg === '--token' && argv[i + 1]) {
      opts.token = argv[++i];
    } else if (arg === '--rotate-token') {
      opts.rotateToken = true;
    } else if (arg === '--no-checkpoints') {
      opts.checkpointsEnabled = false;
    } else if (arg === '--checkpoints') {
      opts.checkpointsEnabled = true;
    } else if (arg === '--audit-log' && argv[i + 1]) {
      opts.auditLogPath = path.resolve(argv[++i]);
    } else if (arg === '--checkpoint-dir' && argv[i + 1]) {
      opts.checkpointRoot = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    }
  }
  return opts;
}

const args = parseArgs(process.argv.slice(2));
if (args.port !== undefined && (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535)) {
  console.error(`Invalid --port: ${args.port} (expected 1-65535)`);
  process.exit(1);
}
if (args.help) {
  console.log(`Turtles Terminal Daemon (ChatGPT Chrome Extension Bridge)

Usage:
  node daemon/src/cli.js [options]

Options:
  --port <number>       Local port to bind on 127.0.0.1 (default: 47391)
  --workspace <path>    Restrict default cwd and flag commands outside this folder
  --token <string>      Override bearer token for this session
  --rotate-token        Generate and save a fresh bearer token
  --no-checkpoints      Disable automatic pre-command snapshots
  --checkpoints         Enable snapshots (default)
  --audit-log <path>    Override the JSONL audit log location
  --checkpoint-dir <p>  Override the checkpoint storage directory
  -h, --help            Show help
`);
  process.exit(0);
}

if (args.rotateToken) {
  const cfgPath = getDefaultConfigPath();
  if (fs.existsSync(cfgPath)) {
    let existing = {};
    try {
      existing = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      existing = {};
    }
    existing.token = generateToken();
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cfgPath, JSON.stringify(existing, null, 2), { mode: 0o600 });
  }
}

const config = loadOrCreateConfig({
  port: args.port,
  workspaceRoot: args.workspaceRoot,
  token: args.token,
  checkpointsEnabled: args.checkpointsEnabled,
  auditLogPath: args.auditLogPath,
  checkpointRoot: args.checkpointRoot,
});
config.audit = new AuditLog(config.auditLogPath);
config.checkpoints = new CheckpointManager({
  rootDir: config.checkpointRoot,
  maxBytes: config.maxCheckpointBytes,
  maxCheckpoints: config.maxCheckpoints,
});

const daemon = createDaemonServer(config);

await daemon.listen();

console.log('');
console.log('============================================================');
console.log('  Turtles Terminal Daemon running');
console.log(`  Endpoint : http://${config.host}:${config.port}`);
console.log(`  WebSocket: ws://${config.host}:${config.port}/ws`);
console.log(`  Workspace: ${config.workspaceRoot || '(unrestricted — defaults to current dir)'}`);
console.log(`  Config   : ${config.configPath}`);
console.log(`  Checkpoints: ${config.checkpointsEnabled ? 'on' : 'off'}`);
console.log('------------------------------------------------------------');
console.log(`  Pairing Token (paste into Chrome Extension):`);
console.log(`  ${config.token}`);
console.log('============================================================');
console.log('Press Ctrl+C to stop.');
console.log('');

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nShutting down Turtles daemon...');
  try {
    await daemon.close();
    process.exitCode = 0;
  } catch (error) {
    console.error(`Shutdown failed: ${error.message}`);
    process.exitCode = 1;
  }
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
