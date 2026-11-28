import { buildAgentSystemPrompt, resultMatchesCommand } from './shared/protocol.js';
import { makeId } from './shared/envelope.js';
import { createSessionScope } from './shared/session-ui.js';

const $ = (id) => document.getElementById(id);

let currentStatus = null;
const sessionScope = createSessionScope(sendBg);
let currentSessionId = 'default';
let panelWindowId = null;
let manualTurnId = null;
let manualSeq = 0;
let logSessionId = null;

function renderSessionDisplay() {
  const el = $('session-display');
  if (el) {
    el.textContent = currentSessionId;
    el.title = 'Active chat tab session';
  }
}

async function resolveCurrentSession() {
  currentSessionId = await sessionScope.resolve();
  renderSessionDisplay();
  return currentSessionId;
}

async function resolveLaunchTarget() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('Open a chat tab before launching a task.');
  const res = await sendBg({ type: 'RESOLVE_TARGET', tabId: tab.id, windowId: tab.windowId });
  currentSessionId = res.target.sessionId;
  sessionScope.set(currentSessionId);
  renderSessionDisplay();
  return res.target;
}

function sendScopedBg(type, extra = {}) {
  return sessionScope.scoped(type, extra);
}

function sendBg(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (res) => {
      if (chrome.runtime.lastError) {
        const detail = chrome.runtime.lastError.message || '';
        reject(new Error(
          /Receiving end does not exist|Could not establish connection/i.test(detail)
            ? 'Background worker unavailable. Reload the extension on chrome://extensions and try again.'
            : detail,
        ));
        return;
      }
      if (!res?.ok) {
        const detail = res?.error || 'Request failed';
        // Unpacked extensions serve page scripts from disk immediately, but a
        // running service worker keeps its old code until the extension is
        // reloaded. That mismatch shows up as "Unknown message type: …".
        if (/Unknown message type:/i.test(detail)) {
          reject(new Error(
            'The Turtles background worker is out of date. Open chrome://extensions, '
            + 'click Reload on Turtles, then refresh the chat tab and try again.',
          ));
          return;
        }
        reject(new Error(detail));
        return;
      }
      resolve(res);
    });
  });
}

function setConnMessage(text, isError = false) {
  const el = $('conn-msg');
  el.textContent = text;
  el.classList.toggle('err', Boolean(isError));
}

function appendLog(text) {
  const logEl = $('terminal-log');
  if (logSessionId !== currentSessionId) {
    logSessionId = currentSessionId;
    logEl.textContent = `[session ${currentSessionId}]\n`;
  }
  const maxLogBytes = 200 * 1024;
  logEl.textContent = (logEl.textContent + text).slice(-maxLogBytes);
  logEl.scrollTop = logEl.scrollHeight;
}

function updateWsBadge(connected) {
  const badge = $('ws-badge');
  badge.textContent = connected ? 'WS live' : 'WS off';

  badge.classList.toggle('ok', Boolean(connected));
}

function updateNativeStatus(available) {
  const dot = $('native-dot');
  const label = $('native-label');
  if (available) {
    dot.classList.add('ok');
    label.textContent = 'Native Host: active (auto-start enabled)';
  } else {
    dot.classList.remove('ok');
    label.textContent = 'Native Host: not installed — run install/install.sh';
  }
}

let refreshSeq = 0;

async function refreshAll() {
  // Tabs can be switched while a refresh is in flight; drop stale responses
  // so the panel never paints one session's status into another tab's view.
  const seq = ++refreshSeq;
  try {
    const [panelTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (panelTab?.windowId != null) panelWindowId = panelTab.windowId;
  } catch {
    // Window scoping is best-effort; session resolution still works.
  }
  await resolveCurrentSession();
  if (seq !== refreshSeq) return;

  const { settings, wsConnected } = await sendScopedBg('GET_SETTINGS');
  if (seq !== refreshSeq) return;
  $('daemon-url').value = settings.daemonUrl || 'http://127.0.0.1:47391';
  $('daemon-token').value = settings.token || '';
  $('mode-select').value = settings.mode || 'autonomous';
  $('max-turns').value = settings.maxTurns || 20;
  updateWsBadge(wsConnected);
  updateNativeStatus(Boolean(settings.nativeHostAvailable));

  try {
    const res = await sendScopedBg('CHECK_STATUS');
    if (seq !== refreshSeq) return;
    currentStatus = res.status;
    $('conn-dot').classList.add('ok');
    $('cwd-display').textContent = res.status.cwd;
    updateWsBadge(res.wsConnected);
    setConnMessage(`Connected (${res.status.platform} · ${res.status.shell})`);
  } catch (err) {
    if (seq !== refreshSeq) return;
    currentStatus = null;
    $('conn-dot').classList.remove('ok');
    $('cwd-display').textContent = '(disconnected)';
    setConnMessage(err.message, true);
  }
}

$('connect-native-btn').addEventListener('click', async () => {
  $('connect-native-btn').disabled = true;
  $('connect-native-btn').textContent = 'Connecting…';
  try {
    const res = await sendBg({ type: 'CONNECT_NATIVE_HOST' });
    if (res.ok) {
      setConnMessage('Native host connected! Token auto-filled.');
      await refreshAll();
    } else {
      setConnMessage(
        'Native host not found. Run install/install.sh first, then try again.',
        true,
      );
    }
  } catch (err) {
    setConnMessage(err.message, true);
  } finally {
    $('connect-native-btn').disabled = false;
    $('connect-native-btn').textContent = 'Auto-Connect';
  }
});

$('save-conn-btn').addEventListener('click', async () => {
  try {
    await sendScopedBg('SAVE_SETTINGS', {
      patch: {
        daemonUrl: $('daemon-url').value.trim() || 'http://127.0.0.1:47391',
        token: $('daemon-token').value.trim(),
      },
    });
    await refreshAll();
  } catch (err) {
    setConnMessage(err.message, true);
  }
});

$('refresh-btn').addEventListener('click', () => {
  refreshAll();
});

$('mode-select').addEventListener('change', async () => {
  await sendScopedBg('SAVE_SETTINGS', { patch: { mode: $('mode-select').value } });
});

$('max-turns').addEventListener('change', async () => {
  const val = Math.max(1, Math.min(100, Number($('max-turns').value) || 20));
  $('max-turns').value = val;
  await sendScopedBg('SAVE_SETTINGS', { patch: { maxTurns: val } });
});

$('kill-btn').addEventListener('click', async () => {
  try {
    const res = await sendScopedBg('KILL_SESSION', { pauseLoop: true });
    $('mode-select').value = 'paused';
    appendLog(`\n[KILL SWITCH] ${res.result?.killed ? 'Active process terminated' : 'Loop paused'}\n`);
  } catch (err) {
    setConnMessage(err.message, true);
  }
});

$('reset-session-btn').addEventListener('click', async () => {
  try {
    const target = await resolveLaunchTarget();
    const res = await sendBg({ type: 'RESET_SESSION', sessionId: target.sessionId, target });
    $('cwd-display').textContent = res.result.cwd;
    manualTurnId = null;
    manualSeq = 0;
    appendLog(`\n[SESSION RESET] cwd=${res.result.cwd}\n`);
  } catch (err) {
    setConnMessage(err.message, true);
  }
});

$('launch-task-btn').addEventListener('click', async () => {
  const goal = $('task-input').value.trim();
  if (!goal) {
    setConnMessage('Enter a task description first.', true);
    return;
  }
  $('launch-task-btn').disabled = true;
  try {
    // Resolve once, then pin every operation to this exact tab/session. A tab
    // switch between calls aborts instead of resetting or injecting elsewhere.
    const target = await resolveLaunchTarget();
    const statusRes = await sendBg({ type: 'CHECK_STATUS', sessionId: target.sessionId });
    currentStatus = statusRes.status;
    await sendBg({
      type: 'SAVE_SETTINGS', sessionId: target.sessionId,
      patch: { turnCount: 0, mode: $('mode-select').value },
    });
    await sendBg({ type: 'RESET_CHAT_STATE', target });
    const prompt = `${buildAgentSystemPrompt({
      ...currentStatus,
      maxTurns: Math.max(1, Math.min(100, Number($('max-turns').value) || 20)),
    })}\n\nUser Task:\n${goal}`;
    const delivered = await sendBg({
      type: 'SEND_TO_CHATGPT_TAB',
      target,
      text: prompt,
      autoSubmit: true,
    });
    setConnMessage(delivered.reply?.deliveryConfirmed
      ? 'Task launched on the active chat.'
      : 'Task submitted, but the chat did not confirm receipt. Check the composer.');
  } catch (err) {
    setConnMessage(err.message, true);
  } finally {
    $('launch-task-btn').disabled = false;
  }
});

$('clear-log-btn').addEventListener('click', () => {
  $('terminal-log').textContent = '';
});

$('manual-cmd-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const cmd = $('manual-cmd-input').value.trim();
  if (!cmd) return;
  $('manual-cmd-input').value = '';
  manualTurnId ||= makeId('manual-turn');
  manualSeq += 1;
  const correlation = {
    turnId: manualTurnId,
    seq: manualSeq,
    idempotencyKey: `${manualTurnId}:${manualSeq}`,
  };
  try {
    const res = await sendScopedBg('EXEC_COMMAND', {
      command: cmd,
      confirmed: true,
      ...correlation,
    });
    if (!resultMatchesCommand(res.result, correlation, correlation.idempotencyKey, res.sessionId)) {
      throw new Error('Daemon returned a mismatched manual-command result.');
    }
    if (res.result?.cwd) {
      $('cwd-display').textContent = res.result.cwd;
    }
    if (!currentStatus) {
      await refreshAll();
    }
  } catch (err) {
    appendLog(`\n[ERROR] ${err.message}\n`);
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'ACTIVE_SESSION_CHANGED') {
    if (message.windowId != null && panelWindowId != null && message.windowId !== panelWindowId) return;
    if (message.sessionId) {
      sessionScope.set(message.sessionId);
      currentSessionId = sessionScope.current;
      renderSessionDisplay();
    }
    refreshAll();
    return;
  }
  if (message?.type === 'WS_STATUS') {
    if (message.sessionId && message.sessionId !== sessionScope.current) return;
    updateWsBadge(message.connected);
  } else if (message?.type === 'SETTINGS_UPDATED') {
    if (message.sessionId && message.sessionId !== currentSessionId) return;
    const patch = message.patch || message.settings || {};
    if (patch.mode !== undefined) $('mode-select').value = patch.mode;
    if (patch.maxTurns !== undefined) $('max-turns').value = patch.maxTurns;
  } else if (message?.type === 'DAEMON_EVENT' && message.event) {
    if (message.sessionId && message.sessionId !== currentSessionId) return;
    const { type, payload } = message.event;
    if (type === 'exec:start') {
      appendLog(`\n$ ${payload.command}\n`);
    } else if (type === 'exec:output') {
      appendLog(payload.chunk);
    } else if (type === 'exec:end') {
      if (payload.cwd) $('cwd-display').textContent = payload.cwd;
      appendLog(`\n[exit ${payload.exitCode} · ${payload.durationMs}ms]\n`);
    } else if (type === 'exec:kill') {
      appendLog('\n[KILLED BY USER]\n');
    } else if (type === 'session:reset') {
      if (payload.cwd) $('cwd-display').textContent = payload.cwd;
      appendLog(`\n[SESSION RESET -> ${payload.cwd}]\n`);
    }
  }
});

if (chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(() => { refreshAll(); });
}

refreshAll();
