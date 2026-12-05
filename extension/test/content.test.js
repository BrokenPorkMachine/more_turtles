import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import * as protocol from '../shared/protocol.js';
import * as adapters from '../shared/adapters.js';
import { CommandQueue } from '../shared/queue.js';
import { ExecutionLedger, commandFingerprint, commandHash } from '../shared/execution-ledger.js';
import * as approval from '../shared/approval.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = fs.readFileSync(path.join(HERE, '..', 'content.js'), 'utf8')
  .replace(/await import\(\s*chrome\.runtime\.getURL\('([^']+)'\)\s*\)/g, "await __importTurtles('$1')")
  .replace(/\n\}\)\(\);\s*$/, '\nwindow.__turtlesTest = { process: processLatestAssistantMessage, state, noteScanFailure, noteScanSuccess, scheduleScan, isExtensionContextInvalidated };\n})();\n');

/**
 * @typedef {object} ContentHarnessOptions
 * @property {string} [conversation]
 * @property {boolean} [deliveryConfirmed]
 * @property {boolean} [streaming]
 * @property {(request: {
 *   sessionId: string,
 *   turnId: string | null,
 *   seq: number | null,
 *   idempotencyKey: string | null,
 * }) => Record<string, unknown> | Promise<Record<string, unknown>>} [execImpl]
 */

function element(tagName = 'div') {
  const el = {
    tagName: tagName.toUpperCase(),
    style: {},
    children: [],
    textContent: '',
    value: '',
    className: '',
    isConnected: true,
    classList: { toggle() {}, add() {}, remove() {} },
    appendChild(child) { this.children.push(child); return child; },
    remove() { this.isConnected = false; },
    addEventListener() {},
    dispatchEvent() { return true; },
    focus() {},
    getAttribute() { return null; },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    insertAdjacentElement(_position, child) { this.children.push(child); return child; },
    scrollTop: 0,
    scrollHeight: 0,
  };
  return el;
}

/** @param {ContentHarnessOptions} [options] */
async function createContentHarness({
  execImpl,
  claimImpl,
  conversation = 'one',
  deliveryConfirmed = true,
  storageValues = {},
  storedResultsMap = new Map(),
  streaming: streamingInit = false,
} = {}) {
  let conversationKey = conversation;
  let streaming = streamingInit;
  const submissions = [];
  const execCalls = [];
  const listeners = [];
  const storedResults = storedResultsMap;
  const composer = element('textarea');
  const code = element('code');
  const pre = element('pre');
  pre.querySelector = (selector) => selector === 'code' ? code : null;
  pre.parentElement = element('div');
  let messageKey = 'assistant-1';
  const assistant = element('article');
  assistant.textContent = '';
  assistant.querySelectorAll = (selector) => selector === 'pre' ? [pre] : [];
  assistant.getAttribute = (name) => name === 'data-message-id' ? messageKey : null;
  assistant.closest = () => null;
  const extraAssistants = [];
  function addPlainAssistant(text, key) {
    const extraCode = element('code');
    extraCode.textContent = text;
    const extraPre = element('pre');
    extraPre.querySelector = (selector) => selector === 'code' ? extraCode : null;
    extraPre.parentElement = element('div');
    const article = element('article');
    article.textContent = text;
    article.querySelectorAll = (selector) => selector === 'pre' ? [extraPre] : [];
    article.getAttribute = (name) => name === 'data-message-id' ? key : null;
    article.closest = () => null;
    extraAssistants.push(article);
    return { article, code: extraCode, pre: extraPre };
  }

  function addAssistant(command, key, payload = {}) {
    const extraCode = element('code');
    extraCode.textContent = JSON.stringify({ cmd: command, reason: 'test command', ...payload });
    const extraPre = element('pre');
    extraPre.querySelector = (selector) => selector === 'code' ? extraCode : null;
    extraPre.parentElement = element('div');
    const article = element('article');
    article.textContent = extraCode.textContent;
    article.querySelectorAll = (selector) => selector === 'pre' ? [extraPre] : [];
    article.getAttribute = (name) => name === 'data-message-id' ? key : null;
    article.closest = () => null;
    extraAssistants.push(article);
    return { article, code: extraCode, pre: extraPre };
  }

  const cardElements = new Map();
  const storage = storageValues;
  const executionLedger = new ExecutionLedger({
    get: async (keys) => Object.fromEntries(keys.map((key) => [key, storage[key]])),
    set: async (patch) => { Object.assign(storage, patch); },
  });
  const hud = element('div');
  hud.querySelectorAll = () => [];
  const statusLine = element('div');
  const document = {
    body: element('body'),
    title: 'Chat',
    getElementById: (id) => (id === 'turtles-hud' ? hud : id === 'turtles-status-line' ? statusLine : null),
    querySelector: (selector) => selector === '#prompt-textarea' ? composer : null,
    querySelectorAll: (selector) => {
      if (selector === '[data-message-author-role="assistant"]') return [assistant, ...extraAssistants];
      if (streaming && selector === '[data-testid="stop-button"]') return [element('button')];
      return [];
    },
    createElement(tagName) {
      const el = element(tagName);
      if (tagName === 'div') {
        const status = element('span');
        const command = element('code');
        const reason = element('div');
        const output = element('pre');
        const actions = element('div');
        cardElements.set(el, { status, command, reason, output, actions });
        el.querySelector = (selector) => ({
          '.turtles-card-status': status,
          '.turtles-card-cmd code': command,
          '.turtles-card-reason': reason,
          '.turtles-card-output': output,
          '.turtles-card-actions': actions,
        })[selector] || null;
      }
      return el;
    },
  };

  const chrome = {
    runtime: {
      getURL: (file) => file,
      lastError: null,
      onMessage: { addListener: (listener) => listeners.push(listener) },
      sendMessage: (message, callback) => {
        const response = (async () => {
        switch (message.type) {
          case 'GET_SESSION_ID': return { ok: true, sessionId: 'tab-1' };
          case 'GET_SETTINGS': return {
            ok: true, sessionId: 'tab-1',
            settings: { mode: 'autonomous', maxTurns: 20, turnCount: 0, token: '', daemonUrl: 'http://127.0.0.1' },
          };
          case 'CHECK_STATUS': return {
            ok: true, sessionId: 'tab-1',
            status: { cwd: '/tmp', platform: 'darwin', shell: '/bin/zsh', workspaceRoot: null, busy: false },
          };
          case 'IS_ACTION_APPROVED': return { ok: true, approved: false };
          case 'APPROVE_ACTION': return { ok: true, approved: true };
          case 'EXECUTION_CLAIM': {
            if (claimImpl) return { ok: true, ...await claimImpl(message.input || {}) };
            return { ok: true, ...await executionLedger.claim(message.input || {}) };
          }
          case 'EXECUTION_GET': return { ok: true, record: await executionLedger.get(message.executionId) };
          case 'EXECUTION_COMPLETE': return { ok: true, record: await executionLedger.complete(message.executionId, message.result || {}) };
          case 'GET_EXEC_RESULT': {
            const result = storedResults.get(message.idempotencyKey) || null;
            return result ? { ok: true, result, sessionId: 'tab-1' } : { ok: true, result: null };
          }
          case 'EXECUTION_GET_WATERMARK': return {
            ok: true, watermark: await executionLedger.getWatermark(message.conversationKey),
          };
          case 'EXECUTION_SET_WATERMARK': return {
            ok: true, ...await executionLedger.setWatermark(message.conversationKey, message.ordinal),
          };
          case 'ACTIVATE_EMERGENCY_STOP': return {
            ok: true, ...await executionLedger.setEmergencyStop(true, message.reason || 'test'),
          };
          case 'SAVE_SETTINGS': return { ok: true, settings: { mode: 'autonomous', maxTurns: 20, turnCount: 0 } };
          case 'EXEC_COMMAND': {
            execCalls.push(message);
            const result = execImpl
              ? await execImpl(message)
              : {
                status: 'completed', exitCode: 0, stdout: 'ok', cwd: '/tmp', durationMs: 1,
                runId: 'run-1', sessionId: message.sessionId,
                turnId: message.turnId, seq: message.seq, idempotencyKey: message.idempotencyKey,
              };
            return { ok: true, sessionId: message.sessionId, result };
          }
          default: return { ok: true };
        }
        })().then(
          (value) => { if (callback) callback(value); return value; },
          (error) => {
            const failure = { ok: false, error: error?.message || String(error), ...(error?.code ? { code: error.code } : {}) };
            if (callback) callback(failure);
            return failure;
          },
        );
        return response;
      },
    },
  };

  const adapterModule = {
    ...adapters,
    getConversationKey: () => conversationKey,
    submitText: async (_adapter, _win, _doc, text) => {
      submissions.push(text);
      composer.value = deliveryConfirmed ? '' : text;
      return { submitted: true, deliveryConfirmed };
    },
  };
  const modules = {
    'shared/protocol.js': protocol,
    'shared/adapters.js': adapterModule,
    'shared/queue.js': { CommandQueue },
    'shared/execution-ledger.js': { commandFingerprint, commandHash },
    'shared/approval.js': approval,
  };
  const window = { addEventListener() {} };
  const sandbox = {
    window, document, chrome, console,
    location: { href: 'https://chatgpt.com/c/one' },
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    MutationObserver: class { observe() {} },
    __importTurtles: async (file) => modules[file],
  };
  await vm.runInNewContext(SOURCE, sandbox, { filename: 'content.js' });
  return {
    state: window.__turtlesTest.state,
    process: window.__turtlesTest.process,
    noteScanFailure: window.__turtlesTest.noteScanFailure,
    noteScanSuccess: window.__turtlesTest.noteScanSuccess,
    scheduleScan: window.__turtlesTest.scheduleScan,
    assistant, pre, code, composer, statusLine, submissions, execCalls, listeners, cardElements, executionLedger, storage,
    setStoredResult(key, result) { storedResults.set(key, result); },
    setMessageKey(key) { messageKey = key; },
    addAssistant,
    addPlainAssistant,
    setCommand(command, payload = {}) {
      code.textContent = JSON.stringify({ cmd: command, reason: 'test command', ...payload });
      assistant.textContent = code.textContent;
    },
    navigate(key) { conversationKey = key; },
    setStreaming(value) { streaming = value; },
  };
}

test('content delivers one correlated result and ignores duplicate WebSocket completion', async () => {
  const h = await createContentHarness();
  h.setCommand('echo hello');
  await h.process();
  assert.equal(h.execCalls.length, 1);
  assert.equal(h.submissions.length, 1);
  assert.match(h.submissions[0], /idempotency_key:/);
  const card = [...h.state.cardsByKey.values()][0];
  const listener = h.listeners[0];
  listener({ type: 'DAEMON_EVENT', event: { type: 'exec:end', payload: h.execCalls[0] && {
    sessionId: 'tab-1', runId: 'run-1', status: 'completed', exitCode: 0,
    turnId: h.execCalls[0].turnId, seq: h.execCalls[0].seq,
    idempotencyKey: h.execCalls[0].idempotencyKey,
  } } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(card.done, true);
  assert.equal(card.deliveryStatus, 'sent');
  assert.equal(h.submissions.length, 1);
});

test('content does not automatically resend an unconfirmed result delivery', async () => {
  const h = await createContentHarness({ deliveryConfirmed: false });
  h.setCommand('echo unconfirmed');
  await h.process();

  const card = [...h.state.cardsByKey.values()][0];
  assert.equal(h.execCalls.length, 1);
  assert.equal(h.submissions.length, 1);
  assert.equal(card.done, true);
  assert.equal(card.autoSubmitted, true);
  assert.equal(card.deliveryStatus, 'unconfirmed');

  h.listeners[0]({ type: 'DAEMON_EVENT', event: { type: 'exec:end', payload: {
    sessionId: 'tab-1', runId: 'run-1', status: 'completed', exitCode: 0,
    turnId: h.execCalls[0].turnId, seq: h.execCalls[0].seq,
    idempotencyKey: h.execCalls[0].idempotencyKey,
  } } });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(h.submissions.length, 1);
  assert.equal(card.deliveryStatus, 'unconfirmed');
});

test('content rejects stale correlation without injecting a result', async () => {
  const h = await createContentHarness({
    execImpl: async (request) => ({
      status: 'completed', exitCode: 0, stdout: 'stale', runId: 'old-run',
      sessionId: request.sessionId, turnId: request.turnId,
      seq: (request.seq ?? 0) + 1, idempotencyKey: request.idempotencyKey,
    }),
  });
  h.setCommand('echo current');
  await h.process();
  assert.equal(h.submissions.length, 0);
  const card = [...h.state.cardsByKey.values()][0];
  assert.equal(card.done, false);
  assert.match(card.outputEl.textContent, /does not match/);
});

test('a pending result is not injected after conversation navigation', async () => {
  /** @type {((result: Record<string, unknown>) => void) | undefined} */
  let finish;
  const h = await createContentHarness({
    execImpl: () => new Promise((resolve) => { finish = resolve; }),
  });
  h.setCommand('echo pending');
  const pending = h.process();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.execCalls.length, 1);
  h.navigate('different-conversation');
  assert.ok(finish, 'command completion resolver was not initialized');
  finish({
    status: 'completed', exitCode: 0, stdout: 'done', runId: 'pending-run',
    sessionId: 'tab-1', turnId: h.execCalls[0].turnId,
    seq: h.execCalls[0].seq, idempotencyKey: h.execCalls[0].idempotencyKey,
  });
  await pending;
  assert.equal(h.submissions.length, 0);
});

test('a turtle-cmd streaming in during the conversation-key settling window is not marked pre-seen', async () => {
  const h = await createContentHarness();
  h.navigate('two');              // SPA key change starts the 1200ms settling window
  await h.process();              // scan during key change, no command rendered yet
  assert.equal(h.execCalls.length, 0);
  h.setCommand('printf turtle-e2e-ok');
  h.setStreaming(true);           // model is streaming the command in
  await h.process();              // scan inside settling window with command present
  h.setStreaming(false);          // streaming ended; stop button cleared
  h.state.conversationReadyAt = 0; // settling window elapsed
  await h.process();
  // The just-streamed command must not have been marked "already seen"; it runs.
  assert.equal(h.execCalls.length, 1);
  assert.equal(h.execCalls[0].command, 'printf turtle-e2e-ok');
});

test('a persisted watermark never silently drops a command that was never claimed', async () => {
  const h = await createContentHarness();
  h.state.eligibleWatermark = 5;   // monotonic persisted ordinal, beyond current message count
  h.state.conversationReadyAt = 0; // not inside the settling window
  h.setCommand('printf fresh-work');
  await h.process();
  // idx <= watermark must not strand a never-claimed command; EXECUTION_CLAIM is the real dedup.
  assert.equal(h.execCalls.length, 1);
  assert.equal(h.execCalls[0].command, 'printf fresh-work');
});

test('historical commands rendering during the settling window stay pre-seen (no auto-run)', async () => {
  const h = await createContentHarness();
  h.navigate('existing');         // navigate INTO an existing conversation
  await h.process();              // key change; history not rendered yet
  h.setCommand('printf SHOULD-NOT-AUTO-RUN');
  await h.process();              // history renders inside settling window, not streaming
  h.state.conversationReadyAt = 0;
  await h.process();
  assert.equal(h.execCalls.length, 0);
});

test('automatic result delivery preserves drafts and invalidates on SPA navigation', async () => {
  const draft = await createContentHarness();
  draft.composer.value = 'unfinished user draft';
  draft.setCommand('pwd');
  await draft.process();
  assert.equal(draft.submissions.length, 0);
  assert.equal(draft.composer.value, 'unfinished user draft');
  assert.equal([...draft.state.cardsByKey.values()][0].deliveryStatus, 'delivery_blocked');

  const navigation = await createContentHarness();
  navigation.setCommand('echo first');
  await navigation.process();
  assert.equal(navigation.submissions.length, 1);
  navigation.navigate('old-conversation');
  navigation.setCommand('echo historical');
  await navigation.process();
  navigation.state.conversationReadyAt = 0;
  await navigation.process();
  assert.equal(navigation.execCalls.length, 1);
  assert.equal(navigation.submissions.length, 1);
});

// ── Mandatory command-replay regressions ──────────────────────────────────────

function memoryAdapter(values) {
  return {
    get: async (keys) => Object.fromEntries(keys.map((key) => [key, values[key]])),
    set: async (patch) => { Object.assign(values, patch); },
  };
}

function storedResultFor(record, runId, stdout = 'ok') {
  return {
    status: 'completed',
    exitCode: 0,
    stdout,
    cwd: '/tmp',
    durationMs: 1,
    runId,
    sessionId: 'tab-1',
    turnId: record.turnId,
    seq: record.seq,
    idempotencyKey: record.idempotencyKey,
    executionId: record.executionId,
  };
}

async function onlyRecord(storage) {
  const records = Object.values(await new ExecutionLedger(memoryAdapter(storage)).records());
  assert.equal(records.length, 1);
  return records[0];
}

test('100 rediscoveries of one block with changing DOM keys execute it once', async () => {
  const storage = {};
  const results = new Map();
  const h = await createContentHarness({ storageValues: storage, storedResultsMap: results });
  h.setCommand('echo replay-once');

  for (let i = 0; i < 100; i += 1) {
    h.setMessageKey(`rendered-key-${i}`);
    await h.process();
  }

  assert.equal(h.execCalls.length, 1);
  assert.equal(h.submissions.length, 1);
  const record = await onlyRecord(storage);
  assert.equal(record.status, 'claimed');
  assert.equal(record.messageOrdinal, 0);
});

test('an injected assistant result never makes the earlier command eligible again', async () => {
  const h = await createContentHarness();
  h.setCommand('echo before-injection');
  await h.process();
  assert.equal(h.execCalls.length, 1);

  h.addPlainAssistant('turtle-result: echo before-injection completed', 'result-injection');
  await h.process();
  await h.process();

  assert.equal(h.execCalls.length, 1);
  assert.equal(h.state.eligibleWatermark, 0);
});

test('a refresh during execution preserves identity and recovers the stored result exactly once', async () => {
  const storage = {};
  const results = new Map();
  const first = await createContentHarness({
    storageValues: storage,
    storedResultsMap: results,
    execImpl: async () => {
      throw Object.assign(new Error('connection reset after daemon execution'), { code: 'transport_failure' });
    },
  });
  first.setCommand('echo refresh-in-flight');
  await first.process();
  assert.equal(first.execCalls.length, 1);

  const record = await onlyRecord(storage);
  await new ExecutionLedger(memoryAdapter(storage)).complete(record.executionId, { status: 'completed' });
  results.set(record.idempotencyKey, storedResultFor(record, 'run-after-refresh'));

  const refreshed = await createContentHarness({
    storageValues: storage,
    storedResultsMap: results,
  });
  refreshed.setCommand('echo refresh-in-flight');
  await refreshed.process();

  assert.equal(refreshed.execCalls.length, 0, 'refresh must never submit the same identity again');
  assert.equal(refreshed.submissions.length, 1, 'stored result should be delivered exactly once');
  assert.equal(refreshed.state.eligibleWatermark, 0);
});

test('a simulated extension restart after completion returns the stored result without executing', async () => {
  const storage = {};
  const results = new Map();
  const first = await createContentHarness({ storageValues: storage, storedResultsMap: results });
  first.setCommand('echo restart-safe');
  await first.process();
  assert.equal(first.execCalls.length, 1);

  const record = await onlyRecord(storage);
  await new ExecutionLedger(memoryAdapter(storage)).complete(record.executionId, { status: 'completed' });
  results.set(record.idempotencyKey, storedResultFor(record, 'run-before-restart', 'restart-safe'));

  const restarted = await createContentHarness({ storageValues: storage, storedResultsMap: results });
  restarted.setCommand('echo restart-safe');
  await restarted.process();

  assert.equal(restarted.execCalls.length, 0);
  assert.equal(restarted.submissions.length, 1);
  const replayed = [...restarted.state.cardsByKey.values()][0];
  assert.equal(replayed.done, true);
  assert.match(replayed.outputEl.textContent, /restart-safe/);
});

test('simultaneous claims for one identity produce exactly one execution claim', async () => {
  const ledger = new ExecutionLedger(memoryAdapter({}));
  const input = {
    fingerprint: 'exec-simultaneous',
    idempotencyKey: 'exec-simultaneous',
    workHash: 'work-hash',
    turnId: 'turn-simultaneous',
    seq: 1,
  };
  const outcomes = await Promise.all(Array.from({ length: 12 }, () => ledger.claim(input)));

  assert.equal(outcomes.filter((outcome) => outcome.status === 'claimed').length, 1);
  assert.equal(outcomes.filter((outcome) => outcome.status === 'duplicate').length, 11);
  assert.equal(new Set(outcomes.map((outcome) => outcome.record.executionId)).size, 1);
});

test('reusing an idempotency key for different work is rejected without execution', async () => {
  const ledger = new ExecutionLedger(memoryAdapter({}));
  const first = await ledger.claim({
    fingerprint: 'exec-original',
    idempotencyKey: 'shared-key',
    workHash: 'hash-original',
  });
  const second = await ledger.claim({
    fingerprint: 'exec-different',
    idempotencyKey: 'shared-key',
    workHash: 'hash-different',
  });

  assert.equal(first.status, 'claimed');
  assert.equal(second.status, 'conflict');
  assert.equal(second.record, null);
});

test('emergency stop persists across restarts and blocks a pending command', async () => {
  const storage = {};
  const ledger = new ExecutionLedger(memoryAdapter(storage));
  await ledger.setEmergencyStop(true, 'test');

  const restarted = new ExecutionLedger(memoryAdapter(storage));
  assert.equal(await restarted.isEmergencyStopped(), true);
  const claim = await restarted.claim({
    fingerprint: 'exec-blocked',
    idempotencyKey: 'exec-blocked',
    workHash: 'hash-blocked',
  });
  assert.equal(claim.status, 'emergency_stop');

  const h = await createContentHarness({ storageValues: storage });
  h.setCommand('echo must-not-run');
  await h.process();

  assert.equal(h.execCalls.length, 0);
  assert.equal(h.state.cardsByKey.size, 0);
});

test('identical command text issued twice as distinct authorized commands executes twice', async () => {
  const h = await createContentHarness();
  h.setCommand('echo identical-text', { idempotencyKey: 'same-text-run-1' });
  await h.process();
  assert.equal(h.execCalls.length, 1);

  h.addAssistant('echo identical-text', 'assistant-second', { idempotencyKey: 'same-text-run-2' });
  await h.process();

  assert.equal(h.execCalls.length, 2);
  assert.notEqual(h.execCalls[0].idempotencyKey, h.execCalls[1].idempotencyKey);
  assert.notEqual(h.execCalls[0].executionId, h.execCalls[1].executionId);
  assert.equal(h.execCalls[0].command, h.execCalls[1].command);
});

test('scan failures back off instead of hot-looping, and invalidated context disables scanning', async () => {
  const h = await createContentHarness({
    claimImpl: async () => { throw new Error('Extension context invalidated.'); },
  });
  h.setCommand('echo hi');
  await assert.rejects(() => h.process(), /Extension context invalidated/);
  h.noteScanFailure(new Error('Extension context invalidated.'));
  assert.equal(h.state.disabledReason, 'Extension connection was lost.');
  assert.match(h.statusLine.textContent, /Extension connection was lost/);

  const transient = await createContentHarness({
    claimImpl: async () => { throw new Error('background unavailable'); },
  });
  transient.setCommand('echo hi');
  await assert.rejects(() => transient.process(), /background unavailable/);
  transient.noteScanFailure(new Error('background unavailable'));
  assert.equal(transient.state.disabledReason, null);
  assert.equal(transient.state.scanBackoffMs, 2000);
  assert.match(transient.statusLine.textContent, /background unavailable/);
  transient.noteScanFailure(new Error('background unavailable'));
  assert.equal(transient.state.scanBackoffMs, 4000);
});
