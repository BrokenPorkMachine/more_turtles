import { buildAgentSystemPrompt, resultMatchesCommand } from './shared/protocol.js';
import { makeId } from './shared/envelope.js';
import { createSessionScope } from './shared/session-ui.js';

const $ = (id) => document.getElementById(id);

/**
 * @param {string} id
 * @returns {HTMLInputElement}
 */
const input = (id) => /** @type {HTMLInputElement} */ (document.getElementById(id));

/**
 * @param {string} id
 * @returns {HTMLSelectElement}
 */
const select = (id) => /** @type {HTMLSelectElement} */ (document.getElementById(id));

/**
 * @param {string} id
 * @returns {HTMLButtonElement}
 */
const button = (id) => /** @type {HTMLButtonElement} */ (document.getElementById(id));

let currentStatus = null;
const sessionScope = createSessionScope(sendBg);
let currentSessionId = 'default';
let panelWindowId = null;
let manualTurnId = null;
let manualSeq = 0;
let logSessionId = null;
let activityView = 'history';
let activityLoadSeq = 0;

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

function updateStorageHealth(status) {
  const el = $('storage-health');
  const auditFailures = Number(status?.audit?.failures) || 0;
  const resultFailures = Number(status?.resultStore?.failures) || 0;
  const warnings = [];
  if (auditFailures > 0) warnings.push(`audit writes failing (${auditFailures})`);
  if (resultFailures > 0) warnings.push(`result-store writes failing (${resultFailures})`);
  const healthReported = Boolean(status?.audit || status?.resultStore);
  el.textContent = warnings.length
    ? `Storage warning: ${warnings.join('; ')}`
    : healthReported ? 'Storage: healthy' : 'Storage: unknown';
  el.classList.toggle('err', warnings.length > 0);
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

function formatActivityTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'time unavailable';
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

function addActivityText(parent, className, text) {
  const el = document.createElement('div');
  el.className = className;
  el.textContent = text;
  parent.append(el);
  return el;
}

function renderActivityRows(items, view) {
  const list = $('activity-list');
  list.replaceChildren();
  if (!items.length) {
    addActivityText(list, 'activity-empty', view === 'history'
      ? 'No commands have run in this session yet.'
      : view === 'checkpoints' ? 'No checkpoints are available for this session.' : 'No safety events recorded yet.');
    return;
  }

  for (const item of items) {
    const row = document.createElement('article');
    row.className = 'activity-item';
    if (view === 'checkpoints') {
      const top = document.createElement('div');
      top.className = 'activity-item-top';
      addActivityText(top, 'activity-title', item.command || 'Workspace snapshot');
      addActivityText(top, 'activity-time', formatActivityTime(item.createdAt));
      row.append(top);
      addActivityText(row, 'activity-meta', `${item.fileCount ?? item.files?.length ?? 0} files · ${item.bytes ?? 0} bytes · ${item.base || 'base unavailable'}`);
      if (item.truncated) addActivityText(row, 'activity-warning', 'Snapshot is partial because size limits were reached.');
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'btn btn-restore';
      restore.textContent = 'Restore this checkpoint';
      restore.addEventListener('click', async () => {
        const detail = `${item.command || 'Workspace snapshot'}\n${item.createdAt ? formatActivityTime(item.createdAt) : ''}\n${item.base || ''}\n\nThis restores saved files and removes files added since the snapshot. Continue?`;
        if (!window.confirm(detail)) return;
        restore.disabled = true;
        restore.textContent = 'Restoring…';
        try {
          const result = await sendScopedBg('ROLLBACK', { checkpointId: item.id, confirmed: true, cwd: item.base });
          if (!result.result?.ok) throw new Error(result.result?.error || 'Restore failed.');
          setConnMessage(`Checkpoint restored (${result.result.restored ?? 'files'} files).`);
          await refreshAll();
          await loadActivity();
        } catch (error) {
          setConnMessage(error.message, true);
          restore.disabled = false;
          restore.textContent = 'Restore this checkpoint';
        }
      });
      row.append(restore);
    } else {
      const title = item.command || (item.type === 'approval' ? item.reason : 'Safety event');
      const top = document.createElement('div');
      top.className = 'activity-item-top';
      addActivityText(top, 'activity-title', title || 'Command');
      addActivityText(top, `activity-status ${item.status || item.safety?.decision || ''}`, item.status || item.safety?.decision || item.type || 'event');
      row.append(top);
      const when = item.startedAt || item.ts;
      const details = [formatActivityTime(when)];
      if (Number.isFinite(Number(item.exitCode))) details.push(`exit ${item.exitCode}`);
      if (Number.isFinite(Number(item.durationMs))) details.push(`${item.durationMs} ms`);
      if (item.cwd) details.push(item.cwd);
      if (item.safety?.reason || item.reason) details.push(item.safety?.reason || item.reason);
      addActivityText(row, 'activity-meta', details.join(' · '));
      if (item.checkpointId) addActivityText(row, 'activity-meta', `Checkpoint: ${item.checkpointId}`);
      if (view === 'history' && item.command) {
        const useCommand = document.createElement('button');
        useCommand.type = 'button';
        useCommand.className = 'btn-mini activity-use-command';
        useCommand.textContent = 'Load into command box';
        useCommand.addEventListener('click', () => {
          input('manual-cmd-input').value = item.command;
          input('manual-cmd-input').focus();
        });
        row.append(useCommand);
      }
    }
    list.append(row);
  }
}

async function loadActivity() {
  const seq = ++activityLoadSeq;
  const list = $('activity-list');
  list.replaceChildren();
  addActivityText(list, 'activity-empty', 'Loading…');
  try {
    const type = activityView === 'history' ? 'GET_HISTORY'
      : activityView === 'checkpoints' ? 'GET_CHECKPOINTS' : 'GET_AUDIT';
    const result = await sendScopedBg(type, activityView === 'audit' ? { limit: 100 } : {});
    if (seq !== activityLoadSeq) return;
    const items = activityView === 'history' ? [...(result.history || [])].reverse()
      : activityView === 'checkpoints' ? result.checkpoints : result.entries;
    renderActivityRows(items || [], activityView);
  } catch (error) {
    if (seq !== activityLoadSeq) return;
    list.replaceChildren();
    addActivityText(list, 'activity-empty activity-error', error.message || 'Could not load session activity.');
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
  input('daemon-url').value = settings.daemonUrl || 'http://127.0.0.1:47391';
  input('daemon-token').value = settings.token || '';
  select('mode-select').value = settings.mode || 'autonomous';
  input('max-turns').value = settings.maxTurns || 20;
  updateWsBadge(wsConnected);
  updateNativeStatus(Boolean(settings.nativeHostAvailable));

  try {
    const res = await sendScopedBg('CHECK_STATUS');
    if (seq !== refreshSeq) return;
    currentStatus = res.status;
    $('conn-dot').classList.add('ok');
    $('cwd-display').textContent = res.status.cwd;
    $('run-display').textContent = res.status.activeRun?.command || '(idle)';
    updateWsBadge(res.wsConnected);
    updateStorageHealth(res.status);
    setConnMessage(`Connected (${res.status.platform} · ${res.status.shell})`);
    void loadActivity();
  } catch (err) {
    if (seq !== refreshSeq) return;
    currentStatus = null;
    $('conn-dot').classList.remove('ok');
    $('cwd-display').textContent = '(disconnected)';
    $('run-display').textContent = '(unknown)';
    updateStorageHealth(null);
    setConnMessage(err.message, true);
  }
}

button('connect-native-btn').addEventListener('click', async () => {
  button('connect-native-btn').disabled = true;
  button('connect-native-btn').textContent = 'Connecting…';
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
    button('connect-native-btn').disabled = false;
    button('connect-native-btn').textContent = 'Auto-Connect';
  }
});

$('save-conn-btn').addEventListener('click', async () => {
  const btn = button('save-conn-btn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    await sendScopedBg('SAVE_SETTINGS', {
      patch: {
        daemonUrl: input('daemon-url').value.trim() || 'http://127.0.0.1:47391',
        token: input('daemon-token').value.trim(),
      },
    });
    await refreshAll();
  } catch (err) {
    setConnMessage(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save & Connect';
  }
});

$('refresh-btn').addEventListener('click', async () => {
  const btn = button('refresh-btn');
  btn.disabled = true;
  btn.textContent = 'Refreshing…';
  try {
    await refreshAll();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
});

select('mode-select').addEventListener('change', async () => {
  await sendScopedBg('SAVE_SETTINGS', { patch: { mode: select('mode-select').value } });
});

input('max-turns').addEventListener('change', async () => {
  const val = Math.max(1, Math.min(100, Number(input('max-turns').value) || 20));
  input('max-turns').value = String(val);
  await sendScopedBg('SAVE_SETTINGS', { patch: { maxTurns: val } });
});

$('kill-btn').addEventListener('click', async () => {
  const btn = button('kill-btn');
  btn.disabled = true;
  try {
    const res = await sendScopedBg('KILL_SESSION', { pauseLoop: true });
    select('mode-select').value = 'paused';
    appendLog(`\n[KILL SWITCH] ${res.result?.killed ? 'Active process terminated' : 'Loop paused'}\n`);
    setConnMessage(res.result?.killed ? 'Active process terminated; loop paused.' : 'Loop paused.');
  } catch (err) {
    setConnMessage(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

$('reset-session-btn').addEventListener('click', async () => {
  const btn = button('reset-session-btn');
  btn.disabled = true;
  btn.textContent = 'Resetting…';
  try {
    const target = await resolveLaunchTarget();
    const res = await sendBg({ type: 'RESET_SESSION', sessionId: target.sessionId, target });
    $('cwd-display').textContent = res.result.cwd;
    manualTurnId = null;
    manualSeq = 0;
    appendLog(`\n[SESSION RESET] cwd=${res.result.cwd}\n`);
    setConnMessage(`Session reset (${res.result.cwd}).`);
  } catch (err) {
    setConnMessage(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Reset Session';
  }
});

button('launch-task-btn').addEventListener('click', async () => {
  const goal = input('task-input').value.trim();
  if (!goal) {
    setConnMessage('Enter a task description first.', true);
    return;
  }
  const btn = button('launch-task-btn');
  btn.disabled = true;
  btn.textContent = 'Launching…';
  try {
    // Resolve once, then pin every operation to this exact tab/session. A tab
    // switch between calls aborts instead of resetting or injecting elsewhere.
    const target = await resolveLaunchTarget();
    const statusRes = await sendBg({ type: 'CHECK_STATUS', sessionId: target.sessionId });
    currentStatus = statusRes.status;
    await sendBg({
      type: 'SAVE_SETTINGS', sessionId: target.sessionId,
      patch: { turnCount: 0, mode: select('mode-select').value },
    });
    await sendBg({ type: 'RESET_CHAT_STATE', target });
    const prompt = `${buildAgentSystemPrompt({
      ...currentStatus,
      maxTurns: Math.max(1, Math.min(100, Number(input('max-turns').value) || 20)),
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
    btn.disabled = false;
    btn.textContent = 'Start Agent on ChatGPT';
  }
});

$('clear-log-btn').addEventListener('click', () => {
  $('terminal-log').textContent = '';
});

document.querySelectorAll('[data-activity]').forEach((tab) => {
  tab.addEventListener('click', () => {
    activityView = /** @type {HTMLElement} */ (tab).dataset.activity;
    document.querySelectorAll('[data-activity]').forEach((other) => {
      const active = other === tab;
      other.classList.toggle('active', active);
      other.setAttribute('aria-selected', String(active));
    });
    loadActivity();
  });
});
$('refresh-activity-btn').addEventListener('click', loadActivity);

$('manual-cmd-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const cmd = input('manual-cmd-input').value.trim();
  if (!cmd) return;
  const form = /** @type {HTMLFormElement} */ ($('manual-cmd-form'));
  const submitBtn = /** @type {HTMLButtonElement | null} */ (form.querySelector('button[type="submit"]'));
  if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Running…'; }
  input('manual-cmd-input').value = '';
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
    setConnMessage(err.message, true);
  } finally {
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Run'; }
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
    if (patch.mode !== undefined) select('mode-select').value = patch.mode;
    if (patch.maxTurns !== undefined) input('max-turns').value = patch.maxTurns;
  } else if (message?.type === 'DAEMON_EVENT' && message.event) {
    if (message.sessionId && message.sessionId !== currentSessionId) return;
    const { type, payload } = message.event;
    if (type === 'exec:start') {
      $('run-display').textContent = payload.command || '(running)';
      appendLog(`\n$ ${payload.command}\n`);
    } else if (type === 'exec:output') {
      appendLog(payload.chunk);
    } else if (type === 'exec:end') {
      $('run-display').textContent = '(idle)';
      if (payload.cwd) $('cwd-display').textContent = payload.cwd;
      appendLog(`\n[exit ${payload.exitCode} · ${payload.durationMs}ms]\n`);
      void loadActivity();
    } else if (type === 'exec:kill') {
      $('run-display').textContent = '(idle)';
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
