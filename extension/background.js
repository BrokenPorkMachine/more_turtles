import { commandCorrelation, resultMatchesCommand } from './shared/protocol.js';
import { ExecutionLedger } from './shared/execution-ledger.js';

// Single arbiter for durable command claims. Content scripts ask the service
// worker to claim; two tabs or two refreshes cannot both win the same identity.
const executionLedger = new ExecutionLedger(chrome.storage.local);

// =============================================================================
// Turtles Background Service Worker
// =============================================================================
// Priority connection order:
//   1. Native Messaging Host (auto-start, zero-config after install.sh)
//   2. Stored token + daemon URL (manual pairing fallback)
// =============================================================================

const NATIVE_HOST_ID = 'com.turtles.agent';

/** @typedef {{ approvedAt: number }} SessionApproval */
/** @typedef {Record<string, Record<string, SessionApproval>>} SessionApprovals */

const DEFAULT_SETTINGS = {
  daemonUrl: 'http://127.0.0.1:47391',
  token: '',
  mode: 'autonomous',   // 'autonomous' | 'manual' | 'paused'
  maxTurns: 20,
  sessionId: 'default',
  turnCount: 0,
  useNativeHost: null,  // null = auto-detect, true = forced, false = disabled
  nativeHostAvailable: false,
  sessionSettings: {},  // { [sessionId]: { mode, turnCount } }
  sessionApprovals: {}, // { [sessionId]: { [actionKey]: { approvedAt } } }
};

const SESSION_SETTING_KEYS = new Set(['mode', 'turnCount']);

// ── Settings ──────────────────────────────────────────────────────────────────
async function getSettings(sessionId = null) {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const base = { ...DEFAULT_SETTINGS, ...stored };
  if (!sessionId) return base;
  const override = base.sessionSettings?.[sessionId];
  return {
    ...base,
    ...(override || { mode: base.mode, turnCount: 0 }),
    sessionId,
  };
}

async function saveSettings(patch = {}, sessionId = null) {
  const current = await getSettings();
  const sessionPatch = {};
  const globalPatch = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SESSION_SETTING_KEYS.has(key)) sessionPatch[key] = value;
    else globalPatch[key] = value;
  }

  const effectiveSessionId = normalizeSessionId(sessionId || current.sessionId);
  let scopedSessionId = null;
  if (Object.keys(sessionPatch).length) {
    const map = { ...(current.sessionSettings || {}) };
    const previous = map[effectiveSessionId] || { mode: current.mode, turnCount: 0 };
    const updated = { ...previous, ...sessionPatch };
    if ('turnCount' in sessionPatch) {
      updated.turnCount = Math.max(0, Number(sessionPatch.turnCount) || 0);
    }
    map[effectiveSessionId] = updated;
    await chrome.storage.local.set({ sessionSettings: map });
    scopedSessionId = effectiveSessionId;
  }
  if (Object.keys(globalPatch).length) {
    await chrome.storage.local.set(globalPatch);
  }

  // Send the patch alongside the merged settings so each tab can keep its own
  // mode/turn counter when a global setting changes.
  broadcastExtensionEvent({
    type: 'SETTINGS_UPDATED',
    patch,
    settings: await getSettings(effectiveSessionId),
    sessionId: scopedSessionId,
  });
  if (globalPatch.daemonUrl !== undefined || globalPatch.token !== undefined) {
    reconnectWebSocket();
  }
  return getSettings(effectiveSessionId);
}

// ── Per-session action approvals ─────────────────────────────────────────────
const MAX_APPROVED_ACTIONS_PER_SESSION = 100;

async function getSessionApprovals(sessionId) {
  const id = normalizeSessionId(sessionId);
  const stored = await chrome.storage.local.get(['sessionApprovals']);
  return (stored.sessionApprovals || {})[id] || {};
}

async function isActionApproved(sessionId, actionKey) {
  if (typeof actionKey !== 'string' || !actionKey) return false;
  const approvals = await getSessionApprovals(sessionId);
  return Boolean(approvals[actionKey]);
}

async function approveAction(sessionId, actionKey) {
  const id = normalizeSessionId(sessionId);
  if (typeof actionKey !== 'string' || !actionKey) return false;
  const stored = await chrome.storage.local.get(['sessionApprovals']);
  const all = { .../** @type {SessionApprovals} */ (stored.sessionApprovals || {}) };
  const current = { ...(all[id] || {}) };
  delete current[actionKey];
  current[actionKey] = { approvedAt: Date.now() };
  const keys = Object.keys(current);
  if (keys.length > MAX_APPROVED_ACTIONS_PER_SESSION) {
    for (const key of keys.slice(0, keys.length - MAX_APPROVED_ACTIONS_PER_SESSION)) {
      delete current[key];
    }
  }
  all[id] = current;
  await chrome.storage.local.set({ sessionApprovals: all });
  return true;
}

async function clearSessionApprovals(sessionId) {
  const id = normalizeSessionId(sessionId);
  const stored = await chrome.storage.local.get(['sessionApprovals']);
  const all = { .../** @type {SessionApprovals} */ (stored.sessionApprovals || {}) };
  if (!all[id]) return;
  delete all[id];
  await chrome.storage.local.set({ sessionApprovals: all });
}

// ── Broadcast helpers ─────────────────────────────────────────────────────────
const CHAT_URL_PATTERNS = [
  'https://chatgpt.com/*',
  'https://chat.openai.com/*',
  'https://claude.ai/*',
  'https://gemini.google.com/*',
];

function isChatUrl(url = '') {
  return CHAT_URL_PATTERNS.some((pattern) => {
    const host = pattern.replace('https://', '').replace('/*', '');
    return url.startsWith(`https://${host}`);
  });
}

function normalizeSessionId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return id ? id.slice(0, 128) : 'default';
}

function tabSessionId(tabId) {
  return tabId ? `tab-${tabId}` : null;
}

/**
 * Each chat tab gets its own daemon session so independent conversations can
 * run at the same time. Extension pages (popup/side panel) inherit the active
 * chat tab's session. An explicit sessionId always wins.
 */
async function resolveSessionId(message, sender, settings) {
  if (message?.sessionId) {
    const explicit = normalizeSessionId(message.sessionId);
    if (sender?.tab?.id) tabSessions.set(sender.tab.id, explicit);
    return explicit;
  }
  const senderTabId = sender?.tab?.id;
  const senderSession = tabSessionId(senderTabId);
  if (senderSession) {
    tabSessions.set(senderTabId, senderSession);
    return senderSession;
  }

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const chatTab = (tabs || []).find((tab) => isChatUrl(tab.url));
  const activeSession = tabSessionId(chatTab?.id);
  if (activeSession) tabSessions.set(chatTab.id, activeSession);
  return activeSession || normalizeSessionId(settings?.sessionId);
}

// tabId -> sessionId, used to avoid sending session-scoped UI updates to the
// wrong chat window.
const tabSessions = new Map();

function broadcastExtensionEvent(message) {
  chrome.runtime.sendMessage(message).catch(() => {
    // No extension page may be listening for this broadcast.
  });
  chrome.tabs.query({ url: CHAT_URL_PATTERNS }, (tabs) => {
    for (const tab of tabs || []) {
      if (!tab.id) continue;
      const knownSession = tabSessions.get(tab.id);
      if (message.sessionId && knownSession && knownSession !== message.sessionId) continue;
      chrome.tabs.sendMessage(tab.id, message).catch(() => {
        // The chat tab may not have a content script listening.
      });
    }
  });
}

// Popup and side panel stay open while the active chat tab changes. Publish
// the active session per window so those pages can re-scope immediately instead
// of continuing to display the session they resolved when first opened.
const windowActiveSessions = new Map();

async function activeSessionForWindow(windowId) {
  const tabs = await chrome.tabs.query({ active: true, windowId });
  const chatTab = (tabs || []).find((tab) => isChatUrl(tab.url));
  if (chatTab?.id) return tabSessionId(chatTab.id);
  const settings = await getSettings();
  return normalizeSessionId(settings.sessionId);
}

async function notifyActiveSessionChange(windowId) {
  const sessionId = await activeSessionForWindow(windowId);
  if (windowActiveSessions.get(windowId) === sessionId) return;
  windowActiveSessions.set(windowId, sessionId);
  chrome.runtime.sendMessage({
    type: 'ACTIVE_SESSION_CHANGED',
    sessionId,
    windowId,
  }).catch(() => {
    // Active-session broadcasts are best-effort when no extension page is open.
  });
}

if (chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(({ windowId }) => (
    notifyActiveSessionChange(windowId).catch(() => {
      // Tab activation notifications are best-effort.
    })
  ));
}
if (chrome.tabs?.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!changeInfo?.url || !tab?.active) return;
    return notifyActiveSessionChange(tab.windowId).catch(() => {
      // URL update notifications are best-effort.
    });
  });
}

if (chrome.tabs?.onRemoved) {
  chrome.tabs.onRemoved.addListener((tabId) => {
    const sessionId = tabSessions.get(tabId);
    tabSessions.delete(tabId);
    if (sessionId) {
      clearSessionReconnect(sessionId);
      const entry = sessionSockets.get(sessionId);
      sessionSockets.delete(sessionId);
      try {
        entry?.socket?.close();
      } catch {
        // Closing an already-disconnected socket is best-effort during tab cleanup.
      }
    }
    void (async () => {
      const stored = await chrome.storage.local.get(['sessionSettings', 'sessionApprovals']);
      const settings = { .../** @type {Record<string, unknown>} */ (stored.sessionSettings || {}) };
      const approvals = { .../** @type {SessionApprovals} */ (stored.sessionApprovals || {}) };
      if (sessionId) {
        delete settings[sessionId];
        delete approvals[sessionId];
        await chrome.storage.local.set({ sessionSettings: settings, sessionApprovals: approvals });
        // Never kill work just because its tab closed. Remove only idle daemon
        // sessions; busy sessions remain isolated and finish independently.
        try {
          const status = await daemonFetch(`/api/status?sessionId=${encodeURIComponent(sessionId)}`);
          if (!status.busy) {
            await daemonFetch(`/api/session?sessionId=${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
          }
        } catch {
          // Idle-session cleanup is best-effort if the daemon is already offline.
        }
      }
    })().catch(() => {
      // Local settings cleanup must not surface an unhandled tab-removal error.
    });
  });
}

function isMissingContentScript(error) {
  const text = error?.message || String(error || '');
  return /Receiving end does not exist|Could not establish connection/i.test(text);
}

/**
 * Sends a message to a chat tab. If the page was opened before the extension
 * was loaded (or the service worker restarted), its content script may be
 * missing — inject it on demand and retry rather than surfacing Chrome's
 * cryptic "Receiving end does not exist" error.
 */
async function sendToChatTab(tabId, payload) {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch (err) {
    if (!isMissingContentScript(err)) throw err;
  }

  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
  } catch (injectErr) {
    throw new Error(
      `Could not reach the chat page (${injectErr.message || 'injection failed'}). ` +
      'Refresh the tab and try again.',
      { cause: injectErr },
    );
  }

  // content.js awaits a few module imports before registering its listener.
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    try {
      return await chrome.tabs.sendMessage(tabId, payload);
    } catch (err) {
      if (!isMissingContentScript(err)) throw err;
    }
  }
  throw new Error('The chat page did not respond. Refresh the tab and try again.');
}

// ── Native Messaging ──────────────────────────────────────────────────────────
let nativePort = null;
let nativeConnected = false;
let nativeConnecting = false;
let pendingNativeResolvers = [];
const NATIVE_HOST_TIMEOUT_MS = 5000;

function resolvePendingNative(value) {
  const resolvers = pendingNativeResolvers;
  pendingNativeResolvers = [];
  for (const resolve of resolvers) resolve(value);
}

async function onNativeMessage(msg) {
  if (!msg?.type) return;

  if (msg.type === 'ready' || msg.type === 'already_running') {
    // Persist credentials before resolving startup callers. Chat content
    // scripts never need the bearer token, so do not broadcast it.
    await chrome.storage.local.set({
      daemonUrl: `http://127.0.0.1:${msg.port}`,
      token: msg.token,
      nativeHostAvailable: true,
    });
    broadcastExtensionEvent({
      type: 'NATIVE_HOST_READY',
      port: msg.port,
      reused: msg.type === 'already_running',
    });
    nativeConnected = true;
    nativeConnecting = false;
    reconnectWebSocket();
    resolvePendingNative({ ok: true, msg });
    return;
  }

  // The host answers keep-alive pings from connectNativeHost() with 'pong'.
  // Without this branch, any reconnect after the first one hangs forever.
  if (msg.type === 'pong') {
    resolvePendingNative({ ok: true, msg });
    return;
  }

  if (msg.type === 'error') {
    nativeConnecting = false;
    resolvePendingNative({ ok: false, error: msg.error });
    broadcastExtensionEvent({ type: 'NATIVE_HOST_ERROR', error: msg.error });
    return;
  }
}

function requestNative(message, timeoutMs = NATIVE_HOST_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let entry = null;
    const timer = setTimeout(() => {
      pendingNativeResolvers = pendingNativeResolvers.filter((r) => r !== entry);
      resolve({ ok: false, error: 'Timed out waiting for the native host.' });
    }, timeoutMs);
    entry = (value) => { clearTimeout(timer); resolve(value); };
    pendingNativeResolvers.push(entry);
    try {
      nativePort.postMessage(message);
    } catch (err) {
      clearTimeout(timer);
      pendingNativeResolvers = pendingNativeResolvers.filter((r) => r !== entry);
      resolve({ ok: false, error: err.message || String(err) });
    }
  });
}

async function connectNativeHost(options = {}) {
  // Already connected and running — verify with a ping instead of restarting.
  if (nativeConnected && nativePort) {
    return requestNative({ type: 'ping' });
  }

  if (nativeConnecting) {
    return new Promise((resolve) => pendingNativeResolvers.push(resolve));
  }

  nativeConnecting = true;

  return new Promise((resolve) => {
    let port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_ID);
    } catch (err) {
      nativeConnecting = false;
      resolve({ ok: false, error: `Native host not installed: ${err.message}` });
      return;
    }

    nativePort = port;

    const timer = setTimeout(() => {
      resolvePendingNative({ ok: false, error: 'Timed out waiting for the native host to start.' });
      try {
        port.disconnect();
      } catch {
        // The native port may already be disconnected when startup times out.
      }
    }, NATIVE_HOST_TIMEOUT_MS);
    pendingNativeResolvers.push((value) => { clearTimeout(timer); resolve(value); });

    port.onMessage.addListener(onNativeMessage);

    port.onDisconnect.addListener(() => {
      if (nativePort === port) {
        nativePort = null;
        nativeConnected = false;
      }
      nativeConnecting = false;
      const err = chrome.runtime.lastError?.message || 'Native host disconnected';
      broadcastExtensionEvent({ type: 'NATIVE_HOST_STATUS', connected: false });
      chrome.storage.local.set({ nativeHostAvailable: false });

      // Resolve any still-pending callers as failed
      resolvePendingNative({ ok: false, error: err });
    });

    // Keep nativeConnecting true until ready/already_running has durably
    // stored the token, so concurrent callers join startup instead of opening
    // a second native port or pinging before the daemon exists.
    try {
      port.postMessage({ type: 'start', ...options });
    } catch (error) {
      nativeConnecting = false;
      clearTimeout(timer);
      resolve({ ok: false, error: error.message || String(error) });
      try {
        port.disconnect();
      } catch {
        // Cleanup after a failed postMessage is best-effort.
      }
    }
  });
}

// ── WebSocket ─────────────────────────────────────────────────────────────────
// One socket per daemon session. The daemon filters events by the sessionId in
// the upgrade URL, so a busy chat cannot leak or delay another chat's stream.
const sessionSockets = new Map(); // sessionId -> { socket }
const sessionReconnectTimers = new Map(); // sessionId -> timer

function clearSessionReconnect(sessionId) {
  const timer = sessionReconnectTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  sessionReconnectTimers.delete(sessionId);
}

function hasOpenWebSocket() {
  for (const entry of sessionSockets.values()) {
    if (entry.socket?.readyState === WebSocket.OPEN) return true;
  }
  return false;
}

// UI status must describe the session being displayed, not whichever socket
// happened to connect last. No sessionId means "any socket" for legacy callers.
function webSocketConnected(sessionId = null) {
  if (!sessionId) return hasOpenWebSocket();
  return sessionSockets.get(normalizeSessionId(sessionId))?.socket?.readyState === WebSocket.OPEN;
}

async function ensureWebSocket(sessionId) {
  const id = normalizeSessionId(sessionId);
  if (sessionSockets.has(id)) return;
  await openSessionSocket(id);
}

async function openSessionSocket(sessionId) {
  const id = normalizeSessionId(sessionId);
  clearSessionReconnect(id);
  const settings = await getSettings(id);
  if (!settings.token) {
    broadcastExtensionEvent({ type: 'WS_STATUS', sessionId: id, connected: false });
    return;
  }

  const baseUrl = (settings.daemonUrl || DEFAULT_SETTINGS.daemonUrl).replace(/\/+$/, '');
  const wsUrl = baseUrl.replace(/^http/, 'ws')
    + `/ws?token=${encodeURIComponent(settings.token)}&sessionId=${encodeURIComponent(id)}`;

  let socket;
  try {
    socket = new WebSocket(wsUrl);
  } catch {
    broadcastExtensionEvent({ type: 'WS_STATUS', sessionId: id, connected: false });
    return;
  }

  const entry = { socket };
  sessionSockets.set(id, entry);

  socket.onopen = () => {
    clearSessionReconnect(id);
    if (sessionSockets.get(id) === entry) {
      broadcastExtensionEvent({ type: 'WS_STATUS', sessionId: id, connected: true });
    }
  };

  socket.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      broadcastExtensionEvent({
        type: 'DAEMON_EVENT',
        event: msg,
        sessionId: id,
      });
    } catch {
      // Ignore malformed daemon events rather than interrupting the socket.
    }
  };

  socket.onclose = () => {
    // Ignore the close event of a socket we already replaced.
    if (sessionSockets.get(id) !== entry) return;
    sessionSockets.delete(id);
    broadcastExtensionEvent({ type: 'WS_STATUS', sessionId: id, connected: false });
    scheduleSessionSocketReconnect(id);
  };
}

function scheduleSessionSocketReconnect(sessionId, delayMs = 3000) {
  const id = normalizeSessionId(sessionId);
  clearSessionReconnect(id);

  const timer = setTimeout(async () => {
    if (sessionReconnectTimers.get(id) === timer) sessionReconnectTimers.delete(id);
    if (sessionSockets.has(id)) return;

    const settings = await getSettings(id);
    // A ready/pong reply also reconnects; this covers a daemon restart where
    // the native host is still alive but its child process is not.
    if (settings.nativeHostAvailable) await connectNativeHost();
    if (!sessionSockets.has(id)) await openSessionSocket(id);
  }, delayMs);

  sessionReconnectTimers.set(id, timer);
}

async function reconnectWebSocket(sessionId = null) {
  if (sessionId) {
    const id = normalizeSessionId(sessionId);
    clearSessionReconnect(id);
    const entry = sessionSockets.get(id);
    if (entry?.socket) {
      try {
        entry.socket.close();
      } catch {
        // Reconnect cleanup is best-effort if the socket is already closed.
      }
    }
    sessionSockets.delete(id);
    await openSessionSocket(id);
    return;
  }

  const ids = sessionSockets.size
    ? [...sessionSockets.keys()]
    : [normalizeSessionId((await getSettings()).sessionId)];
  for (const id of ids) {
    clearSessionReconnect(id);
    const entry = sessionSockets.get(id);
    if (entry?.socket) {
      try {
        entry.socket.close();
      } catch {
        // Reconnect cleanup is best-effort if the socket is already closed.
      }
    }
    sessionSockets.delete(id);
  }
  for (const id of ids) await openSessionSocket(id);
}


const DAEMON_FETCH_TIMEOUT_MS = 10_000;
const DAEMON_MAX_COMMAND_TIMEOUT_MS = 600_000;
const DAEMON_EXEC_TIMEOUT_GRACE_MS = 5_000;

function executionTransportTimeout(timeoutMs) {
  const requested = Number(timeoutMs);
  const commandTimeout = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, DAEMON_MAX_COMMAND_TIMEOUT_MS)
    : DAEMON_MAX_COMMAND_TIMEOUT_MS;
  return Math.min(
    DAEMON_MAX_COMMAND_TIMEOUT_MS + DAEMON_EXEC_TIMEOUT_GRACE_MS,
    Math.max(DAEMON_FETCH_TIMEOUT_MS, commandTimeout + DAEMON_EXEC_TIMEOUT_GRACE_MS),
  );
}

async function daemonFetch(path, options = {}, timeoutMs = DAEMON_FETCH_TIMEOUT_MS) {
  const settings = await getSettings();
  const baseUrl = (settings.daemonUrl || DEFAULT_SETTINGS.daemonUrl).replace(/\/+$/, '');

  if (!settings.token && path !== '/health') {
    throw new Error(
      settings.nativeHostAvailable
        ? 'Daemon token not yet received. Connecting to native host…'
        : 'Daemon pairing token not configured. Run install.sh or paste your token.',
    );
  }

  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  if (settings.token) headers.Authorization = `Bearer ${settings.token}`;

  // A stalled daemon must not leave chat tabs hanging forever. AbortController
  // is available in Chrome extension workers and Node's test harness.
  const controller = new AbortController();
  const effectiveTimeoutMs = Math.max(1_000, Number(timeoutMs) || DAEMON_FETCH_TIMEOUT_MS);
  const timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      ...options,
      headers,
      signal: options.signal || controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const error = new Error(data.error || `Daemon HTTP ${res.status}`);
      if (data.status) Object.assign(error, { code: data.status });
      throw error;
    }
    return data;
  } catch (err) {
    if (controller.signal.aborted) {
      throw new Error(`Daemon request timed out: ${path}`, { cause: err });
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

// ── Startup ───────────────────────────────────────────────────────────────────
async function bootstrap() {
  const settings = await getSettings();

  // Try native host first (auto mode or explicitly enabled)
  if (settings.useNativeHost !== false) {
    const result = await connectNativeHost();
    if (result.ok) return; // reconnectWebSocket called inside onNativeMessage
  }

  // Fallback: manual token pairing
  if (settings.token) {
    reconnectWebSocket();
  } else {
    broadcastExtensionEvent({ type: 'NEEDS_PAIRING' });
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await getSettings();
  await chrome.storage.local.set(current);
  bootstrap();
});

chrome.runtime.onStartup.addListener(() => bootstrap());

// ── Message router ────────────────────────────────────────────────────────────
const PRIVILEGED_MESSAGE_TYPES = new Set([
  'CONNECT_NATIVE_HOST', 'DISCONNECT_NATIVE_HOST', 'RESET_SESSION', 'ROLLBACK',
  'GET_AUDIT', 'GET_CHECKPOINTS', 'SEND_TO_CHATGPT_TAB', 'SET_EMERGENCY_STOP',
]);

function requireExtensionPage(sender) {
  if (sender?.tab) throw new Error('This action is only available from an extension page.');
  if (sender?.url && !sender.url.startsWith('chrome-extension://')) {
    throw new Error('Untrusted message sender.');
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    if (PRIVILEGED_MESSAGE_TYPES.has(message?.type)) requireExtensionPage(sender);
    switch (message?.type) {

      case 'RESOLVE_TARGET': {
        const tabId = Number(message.tabId);
        const windowId = Number(message.windowId);
        if (!Number.isInteger(tabId) || !Number.isInteger(windowId)) {
          throw new Error('A target chat tab and window are required.');
        }
        const [activeTab] = await chrome.tabs.query({ active: true, windowId });
        if (activeTab?.id !== tabId || !isChatUrl(activeTab?.url)) {
          throw new Error('The active chat changed before the operation could start.');
        }
        const sessionId = tabSessionId(tabId);
        tabSessions.set(tabId, sessionId);
        await ensureWebSocket(sessionId);
        sendResponse({ ok: true, target: { tabId, windowId, sessionId, url: activeTab.url } });
        return;
      }

      case 'RESET_CHAT_STATE': {
        requireExtensionPage(sender);
        const target = message.target;
        if (!target?.tabId || !target?.windowId || !target?.sessionId) {
          throw new Error('A resolved target is required.');
        }
        const [activeTab] = await chrome.tabs.query({ active: true, windowId: target.windowId });
        if (activeTab?.id !== target.tabId || activeTab.url !== target.url || !isChatUrl(activeTab.url)) {
          throw new Error('The target chat changed before its state could be reset.');
        }
        await sendToChatTab(target.tabId, { type: 'SESSION_RESET', sessionId: target.sessionId });
        sendResponse({ ok: true });
        return;
      }

      case 'EXECUTION_CLAIM': {
        const claim = await executionLedger.claim(message.input || {});
        sendResponse({ ok: true, ...claim });
        return;
      }

      case 'EXECUTION_GET': {
        const record = await executionLedger.get(message.executionId);
        sendResponse({ ok: true, record });
        return;
      }

      case 'EXECUTION_COMPLETE': {
        const record = await executionLedger.complete(message.executionId, message.result || {});
        sendResponse({ ok: true, record });
        return;
      }

      case 'EXECUTION_SET_WATERMARK': {
        const result = await executionLedger.setWatermark(message.conversationKey, message.ordinal);
        sendResponse({ ok: true, ...result });
        return;
      }

      case 'EXECUTION_GET_WATERMARK': {
        const watermark = await executionLedger.getWatermark(message.conversationKey);
        sendResponse({ ok: true, watermark });
        return;
      }

      case 'EXECUTION_AUDIT': {
        const entries = await executionLedger.getAudit();
        sendResponse({ ok: true, entries });
        return;
      }

      case 'GET_EMERGENCY_STOP': {
        const active = await executionLedger.isEmergencyStopped();
        sendResponse({ ok: true, active });
        return;
      }

      case 'ACTIVATE_EMERGENCY_STOP': {
        const result = await executionLedger.setEmergencyStop(true, message.reason || 'hud');
        broadcastExtensionEvent({ type: 'EMERGENCY_STOP_UPDATED', active: result.active });
        sendResponse({ ok: true, active: result.active });
        return;
      }

      case 'SET_EMERGENCY_STOP': {
        const result = await executionLedger.setEmergencyStop(message.enabled === true, message.reason || 'extension-page');
        broadcastExtensionEvent({ type: 'EMERGENCY_STOP_UPDATED', active: result.active });
        sendResponse({ ok: true, active: result.active });
        return;
      }

      case 'GET_SESSION_ID': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        await ensureWebSocket(sessionId);
        sendResponse({ ok: true, sessionId });
        return;
      }

      case 'IS_ACTION_APPROVED': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        sendResponse({
          ok: true,
          sessionId,
          approved: await isActionApproved(sessionId, message.actionKey),
        });
        return;
      }

      case 'APPROVE_ACTION': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        const approved = await approveAction(sessionId, message.actionKey);
        sendResponse({ ok: approved, sessionId });
        return;
      }

      case 'GET_SETTINGS': {
        const baseSettings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, baseSettings);
        const settings = await getSettings(sessionId);
        await ensureWebSocket(sessionId);
        sendResponse({
          ok: true,
          settings: sender?.tab ? { ...settings, token: '' } : settings,
          sessionId,
          wsConnected: webSocketConnected(sessionId),
        });
        return;
      }

      case 'SAVE_SETTINGS': {
        const baseSettings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, baseSettings);
        const requestedPatch = message.patch || {};
        const patch = sender?.tab
          ? Object.fromEntries(Object.entries(requestedPatch).filter(([key]) => SESSION_SETTING_KEYS.has(key)))
          : requestedPatch;
        const settings = await saveSettings(patch, sessionId);
        sendResponse({
          ok: true,
          settings: sender?.tab ? { ...settings, token: '' } : settings,
          sessionId,
        });
        return;
      }

      case 'CONNECT_NATIVE_HOST': {
        const result = await connectNativeHost(message.options || {});
        sendResponse({ ok: result.ok, error: result.error });
        return;
      }

      case 'DISCONNECT_NATIVE_HOST': {
        if (nativePort) {
          nativePort.postMessage({ type: 'stop' });
          nativePort.disconnect();
          nativePort = null;
          nativeConnected = false;
        }
        sendResponse({ ok: true });
        return;
      }

      case 'CHECK_STATUS': {
        // If native host should be available but we have no token, reconnect first
        let s = await getSettings();
        if (s.nativeHostAvailable && !s.token) {
          const native = await connectNativeHost();
          if (!native.ok) {
            throw new Error(`Native host connection failed: ${native.error || 'unknown error'}`);
          }
          s = await getSettings();
          if (!s.token) throw new Error('Native host connected but did not provide a daemon token.');
        }
        const sessionId = await resolveSessionId(message, sender, s);
        await ensureWebSocket(sessionId);
        const status = await daemonFetch(`/api/status?sessionId=${encodeURIComponent(sessionId)}`);
        sendResponse({ ok: true, status, sessionId, wsConnected: webSocketConnected(sessionId) });
        return;
      }

      case 'EXEC_COMMAND': {
        if (await executionLedger.isEmergencyStopped()) {
          throw Object.assign(new Error('Emergency stop is active. No command was submitted.'), { code: 'emergency_stop' });
        }
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        let commandTimeout = Number(message.timeoutMs);
        if (!Number.isFinite(commandTimeout) || commandTimeout <= 0) {
          const status = await daemonFetch(`/api/status?sessionId=${encodeURIComponent(sessionId)}`);
          commandTimeout = status.defaultTimeoutMs || 60_000;
        }
        const correlation = commandCorrelation(message, message.idempotencyKey);
        const executionId = typeof message.executionId === 'string' && message.executionId
          ? message.executionId.slice(0, 200)
          : (correlation.idempotencyKey || null);
        const existing = executionId ? await executionLedger.get(executionId) : null;
        if (existing?.status === 'uncertain') {
          throw Object.assign(
            new Error('This command has an uncertain outcome and requires explicit reconciliation before any retry.'),
            { code: 'reconciliation_required' },
          );
        }
        let result;
        try {
          result = await daemonFetch('/api/exec', {
            method: 'POST',
            body: JSON.stringify({
              command: message.command,
              sessionId,
              cwd: message.cwd || null,
              timeoutMs: commandTimeout,
              confirmed: Boolean(message.confirmed),
              ...correlation,
              executionId,
            }),
          }, executionTransportTimeout(commandTimeout));
        } catch (error) {
          if (executionId) {
            const code = typeof error?.code === 'string' && error.code ? error.code : null;
            const reason = code || (error?.name === 'AbortError' ? 'transport_aborted' : 'transport_failure');
            await executionLedger.markUncertain(executionId, reason);
          }
          throw error;
        }
        if (!resultMatchesCommand(result, correlation, correlation.idempotencyKey, sessionId)) {
          if (executionId) await executionLedger.markUncertain(executionId, 'result_mismatch');
          throw Object.assign(
            new Error('Daemon returned a result that does not match this command session, turn, sequence and idempotency key.'),
            { code: 'result_mismatch' },
          );
        }
        if (executionId) {
          await executionLedger.complete(executionId, result.status === 'reconciliation_required'
            ? { status: 'uncertain' }
            : result);
        }
        sendResponse({ ok: true, result, sessionId });
        return;
      }

      case 'RECONCILE_EXEC': {
        if (await executionLedger.isEmergencyStopped()) {
          throw Object.assign(new Error('Emergency stop is active. No reconciliation was submitted.'), { code: 'emergency_stop' });
        }
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        const executionId = typeof message.executionId === 'string' && message.executionId
          ? message.executionId.slice(0, 200)
          : null;
        const record = executionId ? await executionLedger.get(executionId) : null;
        if (!record || record.status !== 'uncertain' || typeof message.command !== 'string') {
          throw Object.assign(
            new Error('Only an existing uncertain execution identity can be reconciled.'),
            { code: 'reconciliation_required' },
          );
        }
        const effectiveExecutionId = record.executionId || executionId;
        const correlation = commandCorrelation(message, record.idempotencyKey || message.idempotencyKey);
        const commandTimeout = Number(message.timeoutMs);
        const effectiveTimeout = Number.isFinite(commandTimeout) && commandTimeout > 0
          ? commandTimeout
          : 60_000;
        let result;
        try {
          result = await daemonFetch('/api/exec/reconcile', {
            method: 'POST',
            body: JSON.stringify({
              command: message.command,
              sessionId,
              cwd: message.cwd || null,
              timeoutMs: effectiveTimeout,
              confirmed: Boolean(message.confirmed),
              ...correlation,
              executionId: effectiveExecutionId,
              authorizeUncertain: true,
            }),
          }, executionTransportTimeout(effectiveTimeout));
        } catch (error) {
          const code = typeof error?.code === 'string' && error.code ? error.code : null;
          const reason = code || (error?.name === 'AbortError' ? 'reconciliation_aborted' : 'reconciliation_failed');
          await executionLedger.markUncertain(effectiveExecutionId, reason);
          throw error;
        }
        if (!resultMatchesCommand(result, correlation, correlation.idempotencyKey, sessionId)) {
          await executionLedger.markUncertain(effectiveExecutionId, 'result_mismatch');
          throw Object.assign(
            new Error('Daemon returned a reconciliation result that does not match this command correlation.'),
            { code: 'result_mismatch' },
          );
        }
        await executionLedger.complete(effectiveExecutionId, result.status === 'reconciliation_required'
          ? { status: 'uncertain' }
          : result);
        sendResponse({ ok: true, result, sessionId });
        return;
      }

      case 'GET_EXEC_RESULT': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        const correlation = commandCorrelation(message, message.idempotencyKey);
        let result = null;
        try {
          result = await daemonFetch(
            `/api/exec/result?sessionId=${encodeURIComponent(sessionId)}&idempotencyKey=${encodeURIComponent(correlation.idempotencyKey || '')}`,
          );
        } catch (error) {
          if (/** @type {{ code?: string }} */ (error).code !== 'not_ready') throw error;
        }
        if (result && !resultMatchesCommand(result, correlation, correlation.idempotencyKey, sessionId)) {
          throw Object.assign(
            new Error('Retrieved daemon result does not match this command correlation.'),
            { code: 'result_mismatch' },
          );
        }
        sendResponse({ ok: true, result, sessionId });
        return;
      }

      case 'KILL_SESSION': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        await ensureWebSocket(sessionId);
        if (message.pauseLoop !== false) await saveSettings({ mode: 'paused' }, sessionId);
        const result = await daemonFetch('/api/kill', {
          method: 'POST',
          body: JSON.stringify({ sessionId }),
        });
        sendResponse({ ok: true, result, sessionId });
        return;
      }

      case 'RESET_SESSION': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        await ensureWebSocket(sessionId);
        await saveSettings({ turnCount: 0 }, sessionId);
        await clearSessionApprovals(sessionId);
        const result = await daemonFetch('/api/session/reset', {
          method: 'POST',
          body: JSON.stringify({
            sessionId,
            cwd: message.cwd || null,
          }),
        });
        if (result.ok) {
          const target = message.target;
          const [activeTab] = await chrome.tabs.query({
            active: true,
            ...(target?.windowId ? { windowId: target.windowId } : { currentWindow: true }),
          });
          const expectedTabId = target?.tabId;
          const expectedUrl = target?.url;
          if (activeTab && isChatUrl(activeTab.url)
            && (!expectedTabId || activeTab.id === expectedTabId)
            && (!expectedUrl || activeTab.url === expectedUrl)
            && tabSessionId(activeTab.id) === sessionId) {
            await sendToChatTab(activeTab.id, { type: 'SESSION_RESET', sessionId });
          }
        }
        sendResponse({ ok: true, result, sessionId });
        return;
      }

      case 'GET_HISTORY': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        const data = await daemonFetch(`/api/history?sessionId=${encodeURIComponent(sessionId)}`);
        sendResponse({ ok: true, history: data.history || [] });
        return;
      }

      case 'GET_AUDIT': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        const limit = Math.max(1, Math.min(1000, Number(message.limit) || 200));
        const data = await daemonFetch(
          `/api/audit?sessionId=${encodeURIComponent(sessionId)}&limit=${limit}`,
        );
        sendResponse({ ok: true, entries: data.entries || [] });
        return;
      }

      case 'GET_CHECKPOINTS': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        const data = await daemonFetch(
          `/api/checkpoints?sessionId=${encodeURIComponent(sessionId)}`,
        );
        sendResponse({ ok: true, checkpoints: data.checkpoints || [] });
        return;
      }

      case 'ROLLBACK': {
        const settings = await getSettings();
        const sessionId = await resolveSessionId(message, sender, settings);
        const data = await daemonFetch('/api/rollback', {
          method: 'POST',
          body: JSON.stringify({
            checkpointId: message.checkpointId,
            confirmed: Boolean(message.confirmed),
            cwd: message.cwd || null,
            sessionId,
          }),
        });
        sendResponse({ ok: true, result: data });
        return;
      }

      case 'OPEN_SIDEPANEL': {
        const tabId = message.tabId || sender.tab?.id;
        if (tabId && chrome.sidePanel?.open) await chrome.sidePanel.open({ tabId });
        sendResponse({ ok: true });
        return;
      }

      case 'SEND_TO_CHATGPT_TAB': {
        const requested = message.target;
        const [activeTab] = await chrome.tabs.query({
          active: true,
          ...(requested?.windowId ? { windowId: requested.windowId } : { currentWindow: true }),
        });
        if (!activeTab?.id || !isChatUrl(activeTab.url)) {
          throw new Error('No active chat tab found. Open ChatGPT, Claude or Gemini and try again.');
        }
        if (requested && (activeTab.id !== requested.tabId || activeTab.url !== requested.url
          || tabSessionId(activeTab.id) !== requested.sessionId)) {
          throw new Error('The target chat changed before the message could be sent.');
        }
        const reply = await sendToChatTab(activeTab.id, {
          type: 'SUBMIT_COMPOSER_TEXT',
          text: message.text,
          autoSubmit: message.autoSubmit !== false,
        });
        sendResponse({ ok: true, reply });
        return;
      }

      default:
        sendResponse({ ok: false, error: `Unknown message type: ${message?.type}` });
    }
  })().catch((err) => {
    const code = /** @type {{ code?: string }} */ (err).code;
    return sendResponse({
      ok: false,
      error: err.message || String(err),
      ...(code ? { code } : {}),
    });
  });

  return true;
});
