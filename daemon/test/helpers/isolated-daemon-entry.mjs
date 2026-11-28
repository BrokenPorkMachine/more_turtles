import fs from 'node:fs';
import { createDaemonServer } from '../../src/server.js';
import { TerminalExecutor } from '../../src/executor.js';
import { AuditLog } from '../../src/audit.js';

const config = JSON.parse(process.env.TURTLES_TEST_CONFIG);
const hook = process.env.TURTLES_TEST_HOOK || '';
config.audit = new AuditLog(config.auditLogPath);

const executor = new TerminalExecutor(config);
const hangUntilKilled = () => new Promise(() => {});

// If a parent assertion fails, never leave a suspended isolated daemon behind.
const failSafe = setTimeout(() => process.kill(process.pid, 'SIGKILL'), 15_000);
failSafe.unref();

if (hook === 'pre-spawn') {
  // runExecution has already claimed and marked the identity running here.
  executor.execute = async () => {
    fs.writeFileSync(config.__preSpawnReady, '1');
    return hangUntilKilled();
  };
}

if (hook === 'subprocess-running') {
  executor.on('exec:start', (event) => {
    fs.writeFileSync(config.__subprocessStarted, JSON.stringify(event));
  });
}

const daemon = createDaemonServer(config, executor);

if (hook === 'before-complete') {
  // The side effect and result snapshot are durable, but the ledger is still
  // running. This is the crash boundary that must replay, not re-execute.
  const complete = daemon.executionLedger.complete.bind(daemon.executionLedger);
  daemon.executionLedger.complete = async (...args) => {
    fs.writeFileSync(config.__beforeCompleteReady, '1');
    await hangUntilKilled();
    return complete(...args);
  };
}

const address = await daemon.listen();
fs.writeFileSync(config.__portFile, String(address.port));
