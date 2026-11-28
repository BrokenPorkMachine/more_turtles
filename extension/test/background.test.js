import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { commandCorrelation, resultMatchesCommand } from '../shared/protocol.js';
import { ExecutionLedger } from '../shared/execution-ledger.js';
import { approvalKeyFor } from '../shared/approval.js';
import { createDaemonServer } from '../../daemon/src/server.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKGROUND_SOURCE = fs.readFileSync(path.join(HERE, '..', 'background.js'), 'utf8');
// The VM harness injects this module dependency directly.
const BACKGROUND = BACKGROUND_SOURCE
  .replace(/^import .* from '\.\/shared\/protocol\.js';\n/m, '')
  .replace(/^import .* from '\.\/shared\/execution-ledger\.js';\n/m, '');
const MANIFEST = JSON.parse(
  fs.readFileSync(path.join(HERE, '..', 'manifest.json'), 'utf8'),
);

function createHarness({
  stored = {},
  connectNative = null,
  chatTabs = [],
  tabSendMessage = null,
  injected = [],
  fetchImpl = null,
  realTimers = false,
} = {}) {
  const store = /** @type {Record<string, unknown>} */ ({ ...stored });
  const listeners = { onMessage: [] };
  const tabEvents = { onActivated: [], onUpdated: [] };
  const messages = [];
  const fetchCalls = [];

  const chrome = {
    storage: {
      local: {
        get: async (keys) => Object.fromEntries(keys.map((k) => [k, store[k]])),
        set: async (patch) => { Object.assign(store, patch); },
      },
    },
    runtime: {
      connectNative: connectNative || (() => { throw new Error('Native host not installed'); }),
      sendMessage: (msg) => { messages.push(msg); return Promise.resolve(); },
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      lastError: undefined,
    },
    tabs: {
      query: (query, cb) => {
        const result = query?.active ? chatTabs.filter((tab) => tab.active !== false) : chatTabs;
        if (typeof cb === 'function') { cb(result); return undefined; }
        return Promise.resolve(result);
      },
      sendMessage: tabSendMessage || (() => Promise.resolve({ ok: true })),
      onActivated: { addListener: (fn) => tabEvents.onActivated.push(fn) },
      onUpdated: { addListener: (fn) => tabEvents.onUpdated.push(fn) },
    },
    scripting: {
      executeScript: async (args) => { injected.push(args); },
      insertCSS: async () => {},
    },
    sidePanel: { open: async () => {} },
  };

  const timers = [];
  let timerId = 0;
  const setTimeoutFake = (fn, ms) => {
    timerId += 1;
    timers.push({ id: timerId, fn, ms, cleared: false });
    if (realTimers) return setTimeout(fn, ms);
    // Short retry delays must elapse naturally so sendToChatTab's retry loop
    // can complete inside the test; long reconnect timers stay manual (tick).
    if (ms <= 500) setTimeout(fn, 0);
    return timerId;
  };
  const clearTimeoutFake = (id) => {
    const timer = timers.find((t) => t.id === id);
    if (timer) timer.cleared = true;
    if (realTimers) clearTimeout(id);
  };

  class FakeWebSocket {
    static instances = [];
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      /** @type {(() => void) | null} */
      this.onopen = null;
      FakeWebSocket.instances.push(this);
    }
    close() { this.readyState = 3; }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
  }
  FakeWebSocket.OPEN = 1;

  class TrackingAbortController extends AbortController {
    static last = null;
    constructor() {
      super();
      TrackingAbortController.last = this;
    }
  }

  const defaultFetch = async (url, options = {}) => {
    if (url.endsWith('/api/exec')) {
      const body = JSON.parse(options.body);
      const correlation = commandCorrelation(body, body.idempotencyKey);
      return {
        ok: true,
        json: async () => ({
          status: 'completed', exitCode: 0, stdout: 'ok', cwd: '/tmp',
          sessionId: body.sessionId, ...correlation,
        }),
      };
    }
    return { ok: true, json: async () => ({ cwd: '/tmp', busy: false }) };
  };
  const sandbox = {
    chrome,
    WebSocket: FakeWebSocket,
    AbortController: TrackingAbortController,
    commandCorrelation,
    resultMatchesCommand,
    ExecutionLedger,
    fetch: async (url, options = {}) => {
      fetchCalls.push({ url, options });
      return fetchImpl ? fetchImpl(url, options) : defaultFetch(url, options);
    },
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    console,
  };
  vm.runInNewContext(BACKGROUND, sandbox, { filename: 'background.js' });

  async function send(message, sender = {}) {
    return new Promise((resolve) => {
      for (const listener of listeners.onMessage) {
        listener(message, sender, resolve);
      }
    });
  }

  async function tick(ms) {
    const due = timers.filter((t) => !t.cleared && t.ms <= ms);
    for (const t of due) t.cleared = true;
    await Promise.all(due.map((t) => t.fn()));
  }

  return {
    store, messages, chrome, send, tick, timers, injected, FakeWebSocket, fetchCalls,
    TrackingAbortController, tabEvents,
  };
}

function fakePort() {
  const messageListeners = [];
  const disconnectListeners = [];
  return {
    sent: [],
    onMessage: { addListener: (fn) => messageListeners.push(fn) },
    onDisconnect: { addListener: (fn) => disconnectListeners.push(fn) },
    postMessage(msg) {
      this.sent.push(msg);
      if (msg.type === 'start') {
        setTimeout(() => messageListeners.forEach((fn) => fn({
          type: 'ready', port: 47391, token: 'native-token',
        })), 0);
      } else if (msg.type === 'ping') {
        setTimeout(() => messageListeners.forEach((fn) => fn({ type: 'pong' })), 0);
      }
    },
    disconnect() { disconnectListeners.forEach((fn) => fn()); },
  };
}

test('manifest declares nativeMessaging and scripting permissions', () => {
  assert.ok(MANIFEST.permissions.includes('nativeMessaging'));
  assert.ok(MANIFEST.permissions.includes('scripting'));
});

test('repeated native host connects resolve on pong instead of hanging', async () => {
  const port = fakePort();
  const h = createHarness({ connectNative: () => port });

  const first = await h.send({ type: 'CONNECT_NATIVE_HOST' });
  assert.equal(first.ok, true);
  assert.equal(port.sent[0].type, 'start');

  const second = await Promise.race([
    h.send({ type: 'CONNECT_NATIVE_HOST' }),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: 'hung' }), 250)),
  ]);
  assert.equal(second.ok, true, second.error || 'connectNativeHost hung on ping');
  assert.equal(port.sent[1].type, 'ping');
});

test('native startup persists credentials before resolving and never broadcasts the token', async () => {
  const port = fakePort();
  const h = createHarness({ connectNative: () => port });
  const result = await h.send({ type: 'CONNECT_NATIVE_HOST' });
  assert.equal(result.ok, true);
  assert.equal(h.store.token, 'native-token');
  const ready = h.messages.find((message) => message.type === 'NATIVE_HOST_READY');
  assert.ok(ready);
  assert.equal(Object.hasOwn(ready, 'token'), false);
});

test('concurrent native startup callers share one connection and wait for ready', async () => {
  const port = fakePort();
  let connections = 0;
  const h = createHarness({ connectNative: () => { connections += 1; return port; } });
  const [first, second] = await Promise.all([
    h.send({ type: 'CONNECT_NATIVE_HOST' }),
    h.send({ type: 'CONNECT_NATIVE_HOST' }),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(connections, 1);
  assert.equal(port.sent.filter((message) => message.type === 'start').length, 1);
  assert.equal(h.store.token, 'native-token');
});

test('CHECK_STATUS surfaces native startup errors instead of masking them as a missing token', async () => {
  const h = createHarness({
    stored: { nativeHostAvailable: true, token: '' },
    connectNative: () => { throw new Error('Native host not installed'); },
  });
  const result = await h.send({ type: 'CHECK_STATUS' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Native host connection failed: Native host not installed/);
});

test('content scripts cannot invoke privileged native or rollback actions', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  const native = await h.send({ type: 'CONNECT_NATIVE_HOST' }, { tab: { id: 1 } });
  const rollback = await h.send({
    type: 'ROLLBACK', checkpointId: 'cp-1', confirmed: true,
  }, { tab: { id: 1 } });
  assert.equal(native.ok, false);
  assert.equal(rollback.ok, false);
  assert.match(rollback.error, /extension page/);
});

test('resolved launch target aborts if the active tab changes', async () => {
  const chatTabs = [
    { id: 101, url: 'https://chatgpt.com/c/one', active: true, windowId: 1 },
    { id: 102, url: 'https://claude.ai/chat/two', active: false, windowId: 1 },
  ];
  const h = createHarness({ stored: { token: 'test-token' }, chatTabs });
  const resolved = await h.send({ type: 'RESOLVE_TARGET', tabId: 101, windowId: 1 });
  assert.equal(resolved.ok, true);
  chatTabs[0].active = false;
  chatTabs[1].active = true;
  const sent = await h.send({
    type: 'SEND_TO_CHATGPT_TAB', target: resolved.target, text: 'task', autoSubmit: true,
  });
  assert.equal(sent.ok, false);
  assert.match(sent.error, /target chat changed/);
});

test('websocket reconnects in manual pairing mode after daemon restart', async () => {
  const h = createHarness({
    stored: { token: 'manual-token', nativeHostAvailable: false },
  });
  await h.send({ type: 'SAVE_SETTINGS', patch: { token: 'manual-token' } });
  await new Promise((r) => setImmediate(r));
  assert.equal(h.FakeWebSocket.instances.length, 1);

  h.FakeWebSocket.instances[0].onclose();
  await h.tick(3000);
  await new Promise((r) => setImmediate(r));
  assert.equal(h.FakeWebSocket.instances.length, 2);
  assert.ok(h.FakeWebSocket.instances[1].url.includes('token=manual-token'));
});

test('launching a task injects the content script if the tab has no listener', async () => {
  const injected = [];
  let calls = 0;
  const h = createHarness({
    stored: { token: 'test-token', nativeHostAvailable: false },
    chatTabs: [{ id: 42, url: 'https://chatgpt.com/c/123' }],
    tabSendMessage: async () => {
      calls += 1;
      if (calls === 1) throw new Error('Could not establish connection. Receiving end does not exist.');
      return { ok: true, submitted: true };
    },
    injected,
  });

  const res = await h.send({
    type: 'SEND_TO_CHATGPT_TAB',
    text: 'test the turtles extension',
    autoSubmit: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.reply.submitted, true);
  assert.equal(calls, 2);
  assert.equal(injected.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(injected[0])), {
    target: { tabId: 42 },
    files: ['content.js'],
  });
});

test('launching a task reports a clear error when no chat tab is open', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  const res = await h.send({ type: 'SEND_TO_CHATGPT_TAB', text: 'hi', autoSubmit: true });
  assert.equal(res.ok, false);
  assert.match(res.error, /No active chat tab found/);
});

test('GET_SESSION_ID derives one daemon session per chat tab', async () => {
  const h = createHarness({ stored: { sessionId: 'default' } });
  const first = await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 11 } });
  const second = await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 12 } });

  assert.equal(first.ok, true);
  assert.equal(first.sessionId, 'tab-11');
  assert.equal(second.sessionId, 'tab-12');
});

test('chat tab requests use the tab session instead of the shared default', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  const sender = { tab: { id: 42, url: 'https://chatgpt.com/c/123' } };

  await h.send({ type: 'CHECK_STATUS' }, sender);
  assert.match(h.fetchCalls[0].url, /sessionId=tab-42/);

  const execRes = await h.send({ type: 'EXEC_COMMAND', command: 'echo hi' }, sender);
  assert.equal(execRes.ok, true, execRes.error);
  const execCall = h.fetchCalls.find((call) => call.url.endsWith('/api/exec'));
  const execBody = JSON.parse(execCall.options.body);
  assert.equal(execBody.sessionId, 'tab-42');

  await h.send({ type: 'ROLLBACK', checkpointId: 'cp-1', confirmed: true, sessionId: 'tab-42' });
  const rollbackCall = h.fetchCalls.find((call) => call.url.endsWith('/api/rollback'));
  const rollbackBody = JSON.parse(rollbackCall.options.body);
  assert.equal(rollbackBody.sessionId, 'tab-42');
});

test('extension pages inherit the active chat tab session', async () => {
  const h = createHarness({
    stored: { token: 'test-token' },
    chatTabs: [{ id: 77, url: 'https://chatgpt.com/c/active' }],
  });
  const res = await h.send({ type: 'GET_SESSION_ID' });
  assert.equal(res.sessionId, 'tab-77');

  const explicit = await h.send({
    type: 'GET_SESSION_ID',
    sessionId: 'custom-session',
  }, { tab: { id: 77 } });
  assert.equal(explicit.sessionId, 'custom-session');
});

test('mode and turn counter are stored per chat session', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  const first = { tab: { id: 11 } };
  const second = { tab: { id: 12 } };

  await h.send({ type: 'SAVE_SETTINGS', patch: { mode: 'manual', turnCount: 3 } }, first);
  await h.send({ type: 'SAVE_SETTINGS', patch: { mode: 'paused', turnCount: 9 } }, second);

  const firstSettings = await h.send({ type: 'GET_SETTINGS' }, first);
  const secondSettings = await h.send({ type: 'GET_SETTINGS' }, second);
  assert.equal(firstSettings.settings.mode, 'manual');
  assert.equal(firstSettings.settings.turnCount, 3);
  assert.equal(secondSettings.settings.mode, 'paused');
  assert.equal(secondSettings.settings.turnCount, 9);
});

test('each chat session gets its own filtered WebSocket', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 21 } });
  await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 22 } });

  assert.equal(h.FakeWebSocket.instances.length, 2);
  assert.match(h.FakeWebSocket.instances[0].url, /sessionId=tab-21/);
  assert.match(h.FakeWebSocket.instances[1].url, /sessionId=tab-22/);
});

test('session-scoped setting updates only reach that chat tab', async () => {
  const tabMessages = [];
  const h = createHarness({
    stored: { token: 'test-token' },
    chatTabs: [
      { id: 31, url: 'https://chatgpt.com/c/one' },
      { id: 32, url: 'https://chatgpt.com/c/two' },
    ],
    tabSendMessage: async (tabId, message) => { tabMessages.push({ tabId, message }); },
  });
  await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 31 } });
  await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 32 } });
  tabMessages.length = 0;

  await h.send({ type: 'SAVE_SETTINGS', patch: { mode: 'manual' } }, { tab: { id: 31 } });
  const updates = tabMessages.filter(({ message }) => message.type === 'SETTINGS_UPDATED');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].tabId, 31);
  assert.equal(updates[0].message.sessionId, 'tab-31');
});

test('daemon HTTP requests time out instead of hanging a chat tab', async () => {
  let pendingSignal = null;
  const h = createHarness({
    stored: { token: 'test-token' },
    fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      pendingSignal = options.signal;
      pendingSignal.addEventListener('abort', () => reject(new Error('aborted')));
    }),
  });

  const request = h.send({ type: 'CHECK_STATUS' }, { tab: { id: 41 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(pendingSignal, 'daemon fetch did not receive an AbortSignal');
  h.TrackingAbortController.last.abort();

  const res = await request;
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/);
});

test('a genuine long command recovers after HTTP abort without duplicate side effects', { timeout: 20_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-long-recovery-'));
  const script = path.join(dir, 'long-command.mjs');
  const sideEffect = path.join(dir, 'executed.txt');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    "setTimeout(() => fs.appendFileSync(process.argv[2], 'once\\n'), 10500);",
    '',
  ].join('\n'));
  const daemon = createDaemonServer({
    host: '127.0.0.1', port: 0, token: 'long-command-token',
    workspaceRoot: dir, defaultTimeoutMs: 20_000, checkpointsEnabled: false,
  });
  const addr = await daemon.listen();
  let attempts = 0;
  const h = createHarness({
    stored: {
      token: 'long-command-token',
      daemonUrl: `http://127.0.0.1:${addr.port}`,
      nativeHostAvailable: false,
    },
    realTimers: true,
    fetchImpl: async (url, options = {}) => {
      if (url.endsWith('/api/exec')) {
        attempts += 1;
        if (attempts === 1) {
          const controller = new AbortController();
          setTimeout(() => controller.abort(), 100);
          return fetch(url, { ...options, signal: controller.signal });
        }
      }
      return fetch(url, options);
    },
  });
  const request = {
    type: 'EXEC_COMMAND',
    command: `"${process.execPath}" "${script}" "${sideEffect}"`,
    sessionId: 'long-recovery',
    turnId: 'long-turn',
    seq: 1,
    idempotencyKey: 'long-step-1',
    timeoutMs: 20_000,
  };
  const startedAt = Date.now();
  try {
    const aborted = await h.send(request, { tab: { id: 91 } });
    assert.equal(aborted.ok, false);

    const recovered = await h.send(request, { tab: { id: 91 } });
    assert.equal(recovered.ok, true, recovered.error);
    assert.equal(recovered.result.status, 'completed');
    assert.equal(recovered.result.idempotencyReplay, true);
    assert.equal(recovered.result.sessionId, 'long-recovery');
    assert.ok(Date.now() - startedAt >= 10_000, 'test did not exercise a real command over 10 seconds');
    assert.equal(fs.readFileSync(sideEffect, 'utf8'), 'once\n');
    assert.equal(daemon.executor.getHistory('long-recovery').length, 1);
  } finally {
    await daemon.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autonomous approvals are remembered per session and base command', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  const tabA = { tab: { id: 51 } };
  const tabB = { tab: { id: 52 } };

  const before = await h.send({ type: 'IS_ACTION_APPROVED', actionKey: 'git-push-force' }, tabA);
  assert.equal(before.approved, false);
  assert.equal(before.sessionId, 'tab-51');

  const approved = await h.send({ type: 'APPROVE_ACTION', actionKey: 'git-push-force' }, tabA);
  assert.equal(approved.ok, true);

  const after = await h.send({ type: 'IS_ACTION_APPROVED', actionKey: 'git-push-force' }, tabA);
  assert.equal(after.approved, true);

  const otherTab = await h.send({ type: 'IS_ACTION_APPROVED', actionKey: 'git-push-force' }, tabB);
  assert.equal(otherTab.approved, false);
  assert.equal(otherTab.sessionId, 'tab-52');

  const otherAction = await h.send({ type: 'IS_ACTION_APPROVED', actionKey: 'rm-recursive' }, tabA);
  assert.equal(otherAction.approved, false);
});

test('resetting one session clears only its remembered approvals', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  const tabA = { tab: { id: 61 } };
  const tabB = { tab: { id: 62 } };

  const actionKey = approvalKeyFor('npm publish', { cwd: '/tmp' });
  await h.send({ type: 'APPROVE_ACTION', actionKey }, tabA);
  await h.send({ type: 'APPROVE_ACTION', actionKey }, tabB);
  await h.send({ type: 'RESET_SESSION', sessionId: 'tab-61' });

  const reset = await h.send({ type: 'IS_ACTION_APPROVED', actionKey }, tabA);
  const untouched = await h.send({ type: 'IS_ACTION_APPROVED', actionKey }, tabB);
  assert.equal(reset.approved, false);
  assert.equal(untouched.approved, true);
});

test('socket status broadcasts are scoped to their session', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 71 } });
  h.FakeWebSocket.instances[0].open();
  await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 72 } });
  h.FakeWebSocket.instances[1].open();

  const statuses = h.messages.filter((m) => m.type === 'WS_STATUS');
  assert.deepEqual(
    statuses.map((m) => m.sessionId),
    ['tab-71', 'tab-72'],
  );
});

test('reported websocket status describes the requested session', async () => {
  const h = createHarness({ stored: { token: 'test-token' } });
  await h.send({ type: 'GET_SESSION_ID' }, { tab: { id: 71 } });
  h.FakeWebSocket.instances[0].open();
  const first = await h.send({ type: 'GET_SETTINGS' }, { tab: { id: 71 } });
  const second = await h.send({ type: 'GET_SETTINGS' }, { tab: { id: 72 } });

  assert.equal(first.sessionId, 'tab-71');
  assert.equal(second.sessionId, 'tab-72');
  assert.equal(first.wsConnected, true);
  assert.equal(second.wsConnected, false);
});

test('switching the active chat tab publishes the new session', async () => {
  const chatTabs = [
    { id: 81, url: 'https://chatgpt.com/c/one', active: true, windowId: 1 },
    { id: 82, url: 'https://chatgpt.com/c/two', active: false, windowId: 1 },
  ];
  const h = createHarness({ stored: { token: 'test-token' }, chatTabs });

  chatTabs[0].active = false;
  chatTabs[1].active = true;
  for (const listener of h.tabEvents.onActivated) {
    await listener({ tabId: 82, windowId: 1 });
  }

  const changes = h.messages.filter((m) => m.type === 'ACTIVE_SESSION_CHANGED');
  assert.equal(changes.at(-1)?.sessionId, 'tab-82');
});
