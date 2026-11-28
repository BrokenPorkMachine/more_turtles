import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDaemonServer } from '../../daemon/src/server.js';
import { effectCount } from '../../daemon/test/helpers/isolated-daemon.mjs';
import { approvalKeyFor } from '../shared/approval.js';
import { ExecutionLedger } from '../shared/execution-ledger.js';
import { createHarness } from './helpers/background-harness.mjs';
import {
  createDisposableConversationFixture,
  loadDisposableConversation,
  rotateMessageKeys,
  withInjectedResult,
} from './helpers/conversation-fixture.mjs';
import { createRoutedContentHarness } from './helpers/routed-content-harness.mjs';

function storageAdapter(values) {
  return {
    get: async (keys) => Object.fromEntries(keys.map((key) => [key, values[key]])),
    set: async (patch) => { Object.assign(values, patch); },
  };
}

test('a disposable conversation survives browser reload and extension restart with one real subprocess', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-fixture-recovery-'));
  const effectPath = path.join(dir, 'side-effects.txt');
  const daemon = createDaemonServer({
    host: '127.0.0.1',
    port: 0,
    token: 'fixture-token',
    workspaceRoot: dir,
    defaultTimeoutMs: 10_000,
    checkpointsEnabled: false,
    resultStorePath: path.join(dir, 'results.json'),
    executionLedgerPath: path.join(dir, 'execution-ledger.json'),
    auditLogPath: path.join(dir, 'audit.jsonl'),
  });
  const addr = await daemon.listen();
  const fixture = await createDisposableConversationFixture({ effectPath });
  const storeRef = {};
  const broadcastListeners = [];
  let execSubmissions = 0;

  const makeBackground = () => createHarness({
    storeRef,
    stored: {
      token: 'fixture-token',
      daemonUrl: `http://127.0.0.1:${addr.port}`,
      nativeHostAvailable: false,
      mode: 'autonomous',
      maxTurns: 20,
      turnCount: 0,
    },
    realTimers: true,
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/exec')) execSubmissions += 1;
      return fetch(url, options);
    },
    runtimeSendMessage: (message) => {
      for (const listener of [...broadcastListeners]) listener(message);
      return Promise.resolve();
    },
    tabSendMessage: (_tabId, message) => {
      for (const listener of [...broadcastListeners]) listener(message);
      return Promise.resolve({ ok: true });
    },
  });

  let background = makeBackground();
  try {
    const conversation = await loadDisposableConversation(fixture.sourceUrl);
    // The command is rendered after the content script boots, matching a real
    // assistant turn arriving after page load rather than a fabricated claim.
    const first = await createRoutedContentHarness({
      background,
      conversation: { ...conversation, messages: [] },
      broadcastListeners,
    });
    first.setMessages(conversation);
    // The fixture's harmless write is authorized for this tab before the
    // assistant turn is dispatched; the daemon still performs the execution.
    const actionKey = approvalKeyFor(
      JSON.parse(conversation.messages[1].code).cmd,
      { cwd: first.state.daemonStatus.cwd },
    );
    assert.ok(actionKey, 'fixture command must have an approval identity');
    const approval = await background.send(
      { type: 'APPROVE_ACTION', actionKey },
      { tab: { id: 42 } },
    );
    assert.equal(approval.ok, true);
    await first.process();

    assert.equal(effectCount(effectPath), 1, 'the fixture command must create one real subprocess effect');
    assert.equal(execSubmissions, 1, 'only one EXEC_COMMAND was submitted to the daemon');
    assert.equal(first.submissions.length, 1, 'the completed result was injected once');
    assert.equal(daemon.executor.getHistory('tab-42').length, 1);

    const rotated = withInjectedResult(
      rotateMessageKeys(conversation),
      'turtle-result: fixture command completed',
    );
    broadcastListeners.length = 0;
    const reloaded = await createRoutedContentHarness({
      background,
      conversation: { ...rotated, messages: [] },
      broadcastListeners,
    });
    reloaded.setMessages(rotated);
    await reloaded.process();

    assert.equal(effectCount(effectPath), 1, 'browser reload must not execute the fixture again');
    assert.equal(execSubmissions, 1, 'browser reload must not submit another EXEC_COMMAND');
    assert.equal(reloaded.submissions.length, 1, 'the stored result is replayed once after reload');

    broadcastListeners.length = 0;
    background = makeBackground();
    const restarted = await createRoutedContentHarness({
      background,
      conversation: { ...rotated, messages: [] },
      broadcastListeners,
    });
    restarted.setMessages(rotated);
    await restarted.process();

    assert.equal(effectCount(effectPath), 1, 'extension restart must not execute the fixture again');
    assert.equal(execSubmissions, 1, 'extension restart must not submit another EXEC_COMMAND');
    assert.equal(restarted.submissions.length, 1, 'the stored result is replayed once after restart');

    const records = Object.values(await new ExecutionLedger(storageAdapter(storeRef)).records());
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'completed');
    assert.equal(records[0].idempotencyKey, 'fixture-key');

    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'execution-ledger.json'), 'utf8'));
    assert.equal(ledger.entries.length, 1);
    assert.equal(ledger.entries[0].status, 'completed');
  } finally {
    await daemon.close();
    await fixture.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
