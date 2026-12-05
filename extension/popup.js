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

const sessionScope = createSessionScope(sendBg);
let currentSessionId = 'default';
let popupWindowId = null;

async function resolveCurrentSession() {
  currentSessionId = await sessionScope.resolve();
  return currentSessionId;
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
        reject(new Error(res?.error || 'Request failed'));
        return;
      }
      resolve(res);
    });
  });
}

let refreshSeq = 0;

async function refresh() {
  const seq = ++refreshSeq;
  try {
    const [popupTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (popupTab?.windowId != null) popupWindowId = popupTab.windowId;
  } catch {
    // Window scoping is best-effort; session resolution still works.
  }
  await resolveCurrentSession();
  if (seq !== refreshSeq) return;
  const { settings } = await sendScopedBg('GET_SETTINGS');
  if (seq !== refreshSeq) return;
  input('token').value = settings.token || '';
  input('url').value = settings.daemonUrl || 'http://127.0.0.1:47391';
  select('mode').value = settings.mode || 'autonomous';

  try {
    const res = await sendScopedBg('CHECK_STATUS');
    if (seq !== refreshSeq) return;
    $('dot').classList.add('ok');
    $('status').classList.remove('err');
    const healthWarnings = [];
    if (res.status.audit?.failures) healthWarnings.push(`audit errors: ${res.status.audit.failures}`);
    if (res.status.resultStore?.failures) healthWarnings.push(`result-store errors: ${res.status.resultStore.failures}`);
    $('status').textContent = `Connected · ${currentSessionId} · cwd: ${res.status.cwd}`
      + (healthWarnings.length ? ` · ${healthWarnings.join(' · ')}` : '');
  } catch (err) {
    if (seq !== refreshSeq) return;
    $('dot').classList.remove('ok');
    $('status').classList.add('err');
    $('status').textContent = err.message;
  }
}

$('save-btn').addEventListener('click', async () => {
  const btn = $('save-btn');
  btn.disabled = true;
  btn.textContent = 'Connecting…';
  try {
    await sendScopedBg('SAVE_SETTINGS', {
      patch: {
        token: input('token').value.trim(),
        daemonUrl: input('url').value.trim() || 'http://127.0.0.1:47391',
        mode: select('mode').value,
      },
    });
    await refresh();
  } catch (err) {
    $('dot').classList.remove('ok');
    $('status').classList.add('err');
    $('status').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect';
  }
});

select('mode').addEventListener('change', async () => {
  await sendScopedBg('SAVE_SETTINGS', { patch: { mode: select('mode').value } });
});

$('kill-btn').addEventListener('click', async () => {
  try {
    await sendScopedBg('KILL_SESSION', { pauseLoop: true });
    select('mode').value = 'paused';
    $('status').textContent = 'Kill switch triggered; loop paused.';
  } catch (err) {
    $('status').classList.add('err');
    $('status').textContent = err.message;
  }
});

$('open-panel-btn').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    await sendBg({ type: 'OPEN_SIDEPANEL', tabId: tab.id });
    window.close();
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === 'ACTIVE_SESSION_CHANGED') {
    if (message.windowId != null && popupWindowId != null && message.windowId !== popupWindowId) return;
    sessionScope.set(message.sessionId);
    currentSessionId = sessionScope.current;
    refresh();
    return;
  }
  if (message?.type !== 'SETTINGS_UPDATED') return;
  if (message.sessionId && message.sessionId !== sessionScope.current) return;
  const patch = message.patch || message.settings || {};
  if (patch.mode !== undefined) select('mode').value = patch.mode;
});

if (chrome.tabs?.onActivated) {
  chrome.tabs.onActivated.addListener(() => { refresh(); });
}

refresh();
