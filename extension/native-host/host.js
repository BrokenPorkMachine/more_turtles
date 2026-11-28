#!/usr/bin/env node
/**
 * Turtles Native Messaging Host
 *
 * Chrome/Edge calls this script via chrome.runtime.connectNative("com.turtles.agent").
 * It reads Chrome Native Messaging framed JSON from stdin, starts (or reuses) the
 * HTTP daemon, and writes framed JSON replies back to stdout.
 *
 * Protocol (all messages are JSON objects):
 *   Extension → Host  { type: "start", port?: number, workspaceRoot?: string }
 *                     { type: "stop" }
 *                     { type: "ping" }
 *   Host → Extension  { type: "ready", port: number, token: string, pid: number }
 *                     { type: "already_running", port: number, token: string, pid: number }
 *                     { type: "error", error: string }
 *                     { type: "pong" }
 *                     { type: "stopped" }
 */

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';

// ── Resolve daemon src relative to this file ──────────────────────────────────
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const daemonSrcDir = path.resolve(__dirname, '..', '..', 'daemon', 'src');

const { loadOrCreateConfig } = await import(path.join(daemonSrcDir, 'config.js'));
const { createDaemonServer } = await import(path.join(daemonSrcDir, 'server.js'));
const { AuditLog } = await import(path.join(daemonSrcDir, 'audit.js'));
const { CheckpointManager } = await import(path.join(daemonSrcDir, 'checkpoints.js'));

// ── Native Messaging framing ──────────────────────────────────────────────────
// Chrome sends: 4-byte LE uint32 length prefix + UTF-8 JSON
// Chrome reads: same format from stdout

function writeMessage(obj) {
  const json = JSON.stringify(obj);
  const len = Buffer.byteLength(json, 'utf8');
  const buf = Buffer.alloc(4 + len);
  buf.writeUInt32LE(len, 0);
  buf.write(json, 4, 'utf8');
  process.stdout.write(buf);
}

function readMessages(onMessage) {
  const maxMessageBytes = 1024 * 1024;
  let rxBuf = Buffer.alloc(0);
  let queue = Promise.resolve();
  process.stdin.on('data', (chunk) => {
    rxBuf = Buffer.concat([rxBuf, chunk]);
    if (rxBuf.length > maxMessageBytes + 4) {
      writeMessage({ type: 'error', error: 'Native message too large' });
      rxBuf = Buffer.alloc(0);
      return;
    }
    while (rxBuf.length >= 4) {
      const msgLen = rxBuf.readUInt32LE(0);
      if (msgLen > maxMessageBytes) {
        writeMessage({ type: 'error', error: 'Native message too large' });
        rxBuf = Buffer.alloc(0);
        return;
      }
      if (rxBuf.length < 4 + msgLen) break;
      const json = rxBuf.subarray(4, 4 + msgLen).toString('utf8');
      rxBuf = rxBuf.subarray(4 + msgLen);
      let message;
      try {
        message = JSON.parse(json);
      } catch {
        writeMessage({ type: 'error', error: 'Invalid JSON from extension' });
        continue;
      }
      // Serialize lifecycle messages so a ping cannot overtake an in-progress
      // start and report readiness before the daemon/token are available.
      queue = queue.then(() => onMessage(message)).catch((error) => {
        writeMessage({ type: 'error', error: error.message || String(error) });
      });
    }
  });
}

// ── Daemon lifecycle ──────────────────────────────────────────────────────────
let daemonInstance = null;
let daemonConfig = null;

async function probeExistingDaemon(port, token) {
  return new Promise((resolve) => {
    const req = http.request(
      { method: 'GET', host: '127.0.0.1', port, path: '/api/status',
        headers: { Authorization: `Bearer ${token}` } },
      (res) => {
        resolve(res.statusCode === 200);
        res.resume();
      },
    );
    req.setTimeout(1000, () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

async function startDaemon(options = {}) {
  const config = loadOrCreateConfig({
    port: options.port,
    workspaceRoot: options.workspaceRoot,
  });

  // Check if daemon is already running (e.g. started by launchd/systemd)
  const alreadyUp = await probeExistingDaemon(config.port, config.token);
  if (alreadyUp) {
    daemonConfig = config;
    return { reused: true, port: config.port, token: config.token };
  }

  config.audit = new AuditLog(config.auditLogPath);
  config.checkpoints = new CheckpointManager({
    rootDir: config.checkpointRoot,
    maxBytes: config.maxCheckpointBytes,
    maxCheckpoints: config.maxCheckpoints,
  });
  const daemon = createDaemonServer(config);
  const addr = await daemon.listen();

  daemonInstance = daemon;
  daemonConfig = config;

  return { reused: false, port: addr.port, token: config.token };
}

async function stopDaemon() {
  if (daemonInstance) {
    await daemonInstance.close();
    daemonInstance = null;
    daemonConfig = null;
  }
}

// ── Message handler ───────────────────────────────────────────────────────────
readMessages(async (msg) => {
  switch (msg?.type) {
    case 'start': {
      try {
        const result = await startDaemon({
          port: msg.port,
          workspaceRoot: msg.workspaceRoot,
        });
        writeMessage({
          type: result.reused ? 'already_running' : 'ready',
          port: result.port,
          token: result.token,
          pid: process.pid,
        });
      } catch (err) {
        writeMessage({ type: 'error', error: err.message });
      }
      return;
    }

    case 'stop': {
      await stopDaemon();
      writeMessage({ type: 'stopped' });
      setTimeout(() => process.exit(0), 100);
      return;
    }

    case 'ping': {
      // The extension pings on reconnect. If the daemon lived in this process
      // and has stopped, bring it back before answering.
      if (daemonConfig) {
        const alive = await probeExistingDaemon(daemonConfig.port, daemonConfig.token);
        if (!alive) {
          try {
            if (daemonInstance) await stopDaemon();
            await startDaemon();
          } catch (err) {
            writeMessage({ type: 'error', error: `Daemon restart failed: ${err.message}` });
          }
        }
      }
      writeMessage({ type: 'pong', pid: process.pid, uptime: process.uptime() });
      return;
    }

    default:
      writeMessage({ type: 'error', error: `Unknown message type: ${msg?.type}` });
  }
});

// Chrome closes stdin when the extension disconnects. A daemon running inside
// this host process exits with it; a separately installed launchd/systemd
// service is unaffected and is reused via probeExistingDaemon on next connect.
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopDaemon();
  process.exit(0);
}

process.stdin.on('end', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
