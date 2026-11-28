import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { commandCorrelation, resultMatchesCommand } from '../../shared/protocol.js';
import { ExecutionLedger } from '../../shared/execution-ledger.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKGROUND_SOURCE = fs.readFileSync(path.join(HERE, '..', '..', 'background.js'), 'utf8');
// The VM harness injects this module dependency directly.
const BACKGROUND = BACKGROUND_SOURCE
  .replace(/^import .* from '\.\/shared\/protocol\.js';\n/m, '')
  .replace(/^import .* from '\.\/shared\/execution-ledger\.js';\n/m, '');

/**
 * Creates an isolated background service-worker harness. Passing `storeRef`
 * makes chrome.storage.local shared across simulated extension restarts.
 */
export function createHarness({
  stored = {},
  storeRef = null,
  connectNative = null,
  chatTabs = [],
  tabSendMessage = null,
  injected = [],
  fetchImpl = null,
  realTimers = false,
  runtimeSendMessage = null,
} = {}) {
  const store = storeRef || /** @type {Record<string, unknown>} */ ({ ...stored });
  if (storeRef) Object.assign(store, stored);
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
      sendMessage: (msg) => {
        messages.push(msg);
        if (runtimeSendMessage) return runtimeSendMessage(msg);
        return Promise.resolve();
      },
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
