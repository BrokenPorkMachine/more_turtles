// Chat adapters. DOM adapters reuse the same turtle-cmd parser against
// different chat sites; API adapters drive local models through their HTTP
// endpoints and run the same guarded execution loop.

import {
  buildAgentSystemPrompt,
  extractCommandsFromMarkdown,
  extractCommandsFromMessageDom,
  commandIdentity,
  formatToolResult,
  hashString,
  isDoneSignal,
  resultMatchesCommand,
} from './protocol.js';

function domAdapter({ id, label, hosts, selectors }) {
  return {
    id,
    label,
    kind: 'dom',
    hosts,
    selectors: {
      message: [].concat(selectors.message || []),
      // Newer ChatGPT builds render assistant replies as marker elements
      // rather than nodes carrying data-message-author-role.
      messageMarkers: [].concat(selectors.messageMarkers || []),
      user: [].concat(selectors.user || []),
      composer: [].concat(selectors.composer || []),
      send: [].concat(selectors.send || []),
      streaming: [].concat(selectors.streaming || []),
    },
    matches(urlOrHost) {
      let host = String(urlOrHost || '');
      try {
        if (/^https?:\/\//i.test(host)) host = new URL(host).hostname;
      } catch {
        return false;
      }
      host = host.toLowerCase().replace(/^www\./, '');
      return hosts.some((h) => host === h || host.endsWith(`.${h}`));
    },
  };
}

export const ADAPTERS = {
  chatgpt: domAdapter({
    id: 'chatgpt',
    label: 'ChatGPT',
    hosts: ['chatgpt.com', 'chat.openai.com'],
    selectors: {
      message: ['[data-message-author-role="assistant"]'],
      user: ['[data-message-author-role="user"]'],
      messageMarkers: [
        '[data-conversation-role="assistant"]',
        '[data-markdown-text-style="assistant-message"]',
        'li[data-message-role="assistant"]',
      ],
      composer: ['#prompt-textarea', 'div[contenteditable="true"][data-id]', 'form div[contenteditable="true"]', 'form textarea', 'textarea[name="prompt-textarea"]'],
      send: ['[data-testid="send-button"]', '#composer-submit-button', 'button[aria-label*="Send prompt"]', 'button[aria-label="Send"]', 'form button[type="submit"]'],
      streaming: [
        '[data-testid="stop-button"]',
        'button[aria-label*="Stop streaming"]',
        'button[aria-label*="Stop generating"]',
        '.result-streaming',
        '[data-is-streaming="true"]',
        '[aria-busy="true"]',
        '[class*="group-data-stream-active"]',
      ],
    },
  }),
  claude: domAdapter({
    id: 'claude',
    label: 'Claude',
    hosts: ['claude.ai'],
    selectors: {
      message: ['[data-testid="assistant-message"]', '.font-claude-message', '[data-is-assistant="true"]'],
      user: ['[data-testid="user-message"]', '[data-is-user="true"]'],
      composer: ['div[contenteditable="true"]', 'textarea[data-testid="chat-input"]', 'textarea'],
      send: ['button[aria-label="Send message"]', 'button[data-testid="send-button"]', 'form button[type="submit"]'],
      streaming: ['button[aria-label="Stop response"]', '[data-testid="stop-button"]', '.animate-pulse'],
    },
  }),
  gemini: domAdapter({
    id: 'gemini',
    label: 'Gemini',
    hosts: ['gemini.google.com'],
    selectors: {
      message: ['model-response', '[data-message-author="model"]', '.model-response-text'],
      user: ['[data-message-author="user"]', 'user-query'],
      composer: ['div[contenteditable="true"]', 'textarea[aria-label*="prompt"]', 'textarea'],
      send: ['button[aria-label="Send message"]', 'button[data-testid="send-button"]', 'button[aria-label="Submit"]'],
      streaming: ['button[aria-label="Stop generating"]', '[data-testid="stop-button"]'],
    },
  }),
};

export function detectAdapter(urlOrHost = '') {
  let host = String(urlOrHost || '');
  try {
    if (/^https?:\/\//i.test(host)) host = new URL(host).hostname;
  } catch {
    return ADAPTERS.chatgpt;
  }
  host = host.toLowerCase().replace(/^www\./, '');
  return Object.values(ADAPTERS).find((a) => a.matches(host)) || ADAPTERS.chatgpt;
}

export function getAdapter(id) {
  return ADAPTERS[id] || null;
}

function firstMatch(doc, selectors) {
  for (const selector of selectors || []) {
    try {
      const el = doc.querySelector(selector);
      if (el) return el;
    } catch {
      // Invalid selector for this site — try the next one.
    }
  }
  return null;
}

const MESSAGE_CONTAINERS = [
  '[data-chatgpt-search-unit-key]',
  '[data-chatgpt-selection-message-id]',
  '[data-message-id]',
  'article',
  '[data-message-author-role]',
];

function normalizeMessageNode(el) {
  for (const selector of MESSAGE_CONTAINERS) {
    const container = el.closest?.(selector);
    if (container) return container;
  }
  return el.parentElement || el;
}

export function getAssistantMessages(adapter, doc) {
  const found = [];
  for (const selector of adapter.selectors.message) {
    try {
      found.push(...Array.from(doc.querySelectorAll(selector)));
    } catch {
      // Try the next selector.
    }
  }

  // Modern ChatGPT renders role markers instead of message-role attributes.
  // The marker may be a small heading, so climb to its message container.
  for (const selector of adapter.selectors.messageMarkers || []) {
    try {
      found.push(...Array.from(doc.querySelectorAll(selector)).map(normalizeMessageNode));
    } catch {
      // Try the next marker.
    }
  }
  const unique = [...new Set(found)];
  return unique.sort((a, b) => {
    if (a === b) return 0;
    const position = a.compareDocumentPosition?.(b);
    if (position & 4) return -1; // Node.DOCUMENT_POSITION_FOLLOWING
    if (position & 2) return 1;
    return 0;
  });
}

export function getUserMessages(adapter, doc) {
  const found = [];
  for (const selector of adapter.selectors.user || []) {
    try { found.push(...Array.from(doc.querySelectorAll(selector))); } catch {}
  }
  return [...new Set(found)].sort((a, b) => {
    const position = a.compareDocumentPosition?.(b);
    return position & 4 ? -1 : position & 2 ? 1 : 0;
  });
}

/** Stable SPA conversation identity used to invalidate stale deliveries. */
export function getConversationKey(adapter, doc, href = globalThis.location?.href || '') {
  try {
    const url = new URL(href);
    let match;
    if (adapter.id === 'chatgpt') match = url.pathname.match(/^\/(?:c|g|share)\/([^/]+)/);
    else if (adapter.id === 'claude') match = url.pathname.match(/^\/chat\/([^/]+)/);
    else if (adapter.id === 'gemini') match = url.pathname.match(/^\/app\/([^/]+)/);
    return `${adapter.id}:${match ? match[1] : url.pathname}`;
  } catch {
    return `${adapter.id}:${String(href || '')}`;
  }
}

/** Checks streaming state attached to an individual assistant message node. */
export function isMessageStreaming(msgEl) {
  if (!msgEl) return false;
  if (msgEl.matches?.('[data-is-streaming="true"]')) return true;
  if (msgEl.querySelector?.('[data-is-streaming="true"]')) return true;
  if (msgEl.hasAttribute?.('data-message-role') && !msgEl.hasAttribute('data-message-complete')) {
    return true;
  }
  return false;
}

function isVisibleElement(el) {
  if (!el || el.hidden === true) return false;
  // Chat sites sometimes keep a hidden stop button in the DOM. Counting it as
  // "streaming" would prevent the extension from ever scanning a reply.
  if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
  const view = el.ownerDocument?.defaultView;
  if (view?.getComputedStyle) {
    const style = view.getComputedStyle(el);
    if (style?.display === 'none' || style?.visibility === 'hidden' || style?.opacity === '0') {
      return false;
    }
  }
  return true;
}

export function isStreaming(adapter, doc) {
  for (const selector of adapter.selectors.streaming) {
    try {
      for (const el of doc.querySelectorAll(selector)) {
        if (isVisibleElement(el)) return true;
      }
    } catch {
      // Site-specific selector may be invalid — try the next one.
    }
  }
  return false;
}

export function findComposer(adapter, doc) {
  return firstMatch(doc, adapter.selectors.composer);
}

export function findSendButton(adapter, doc) {
  return firstMatch(doc, adapter.selectors.send);
}

export function getComposerText(composer) {
  if (!composer) return '';
  if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') return composer.value || '';
  return (composer.textContent || '').replace(/\u200B/g, '').trim();
}

/** Extracts commands from every assistant message visible in the document. */
export function extractCommandsFromDocument(adapter, doc) {
  return getAssistantMessages(adapter, doc)
    .flatMap((msg) => extractCommandsFromMessageDom(msg));
}

function normalizeComposerText(text) {
  return String(text || '').replace(/\u200B/g, '').replace(/\s+/g, ' ').trim();
}

function composerHasOurText(composer, text) {
  const current = normalizeComposerText(getComposerText(composer));
  const expected = normalizeComposerText(text);
  if (!current || !expected) return false;
  return current === expected || current.includes(expected) || expected.includes(current);
}

function dispatchComposerInput(win, composer, text) {
  composer.dispatchEvent(new win.InputEvent('input', {
    bubbles: true,
    cancelable: true,
    inputType: 'insertText',
    data: text,
  }));
  composer.dispatchEvent(new win.Event('change', { bubbles: true }));
}

function tryClickSend(adapter, doc, win, composer) {
  const sendBtn = findSendButton(adapter, doc);
  if (sendBtn && !sendBtn.disabled && isVisibleElement(sendBtn)) {
    sendBtn.click();
    return true;
  }
  composer.dispatchEvent(new win.KeyboardEvent('keydown', {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
  }));
  return false;
}

/** Shared composer writer used by all DOM adapters. */
export async function submitText(adapter, win, doc, text, autoSubmit = true) {
  const composer = findComposer(adapter, doc);
  if (!composer) {
    throw new Error(`Could not find ${adapter.label} prompt composer on page.`);
  }

  composer.focus?.();

  const existingText = getComposerText(composer);
  const alreadyInserted = existingText && composerHasOurText(composer, text);

  if (!alreadyInserted) {
    if (composer.tagName === 'TEXTAREA' || composer.tagName === 'INPUT') {
      const proto = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, 'value')
        || Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value');
      if (proto?.set) proto.set.call(composer, text);
      else composer.value = text;
      dispatchComposerInput(win, composer, text);
    } else {
      const selection = win.getSelection?.();
      const range = doc.createRange?.();
      if (selection && range) {
        range.selectNodeContents(composer);
        selection.removeAllRanges();
        selection.addRange(range);
      }

      let inserted = false;
      try {
        inserted = doc.execCommand('insertText', false, text);
      } catch {
        inserted = false;
      }

      if (!inserted) {
        composer.textContent = '';
        for (const line of String(text).split('\n')) {
          const p = doc.createElement('p');
          p.textContent = line || '\u200B';
          composer.appendChild(p);
        }
      }
      // execCommand does not reliably fire React/ProseMirror input handlers;
      // always dispatch input so send buttons enable.
      dispatchComposerInput(win, composer, text);
    }
  }

  if (!autoSubmit) return { submitted: false, deliveryConfirmed: false };

  const userCountBefore = getUserMessages(adapter, doc).length;
  // Give frameworks time to enable the send button and process submission.
  // ChatGPT can be slow to clear the composer; check for multiple signals.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 250 : 350));
    const currentText = getComposerText(composer);
    if (currentText === '') {
      return { submitted: true, deliveryConfirmed: true };
    }
    // Strong submission signals: generation started or a new user turn appeared.
    if (isStreaming(adapter, doc) || getUserMessages(adapter, doc).length > userCountBefore) {
      return { submitted: true, deliveryConfirmed: true };
    }
    if (!composerHasOurText(composer, text)) {
      // Composer changed by someone else; only confirm if it looks sent.
      return { submitted: true, deliveryConfirmed: currentText === '' };
    }
    // Avoid hammering send; retry periodically while waiting for button enablement.
    if (attempt === 0 || attempt === 2 || attempt % 4 === 0) {
      tryClickSend(adapter, doc, win, composer);
    }
  }

  // Final settlement check.
  const finalText = getComposerText(composer);
  if (finalText === '' || isStreaming(adapter, doc) || getUserMessages(adapter, doc).length > userCountBefore) {
    return { submitted: true, deliveryConfirmed: true };
  }
  return { submitted: true, deliveryConfirmed: false };
}

export function createLocalModelClient({
  provider = 'ollama',
  baseUrl = 'http://127.0.0.1:11434',
  model = '',
  systemPrompt = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const normalizedProvider = String(provider).toLowerCase() === 'lmstudio' ? 'lmstudio' : 'ollama';
  if (typeof fetchImpl !== 'function') throw new Error('fetch is not available in this environment');
  const cleanBase = String(baseUrl).replace(/\/+$/, '');

  async function chat(messages, { signal, temperature = 0 } = {}) {
    const convo = (Array.isArray(messages) ? messages : [{ role: 'user', content: String(messages) }])
      .map((m) => ({ role: m.role || 'user', content: typeof m.content === 'string' ? m.content : '' }));
    if (systemPrompt && !convo.some((m) => m.role === 'system')) {
      convo.unshift({ role: 'system', content: systemPrompt });
    }

    const url = normalizedProvider === 'ollama'
      ? `${cleanBase}/api/chat`
      : `${cleanBase}/v1/chat/completions`;
    const body = normalizedProvider === 'ollama'
      ? { model, stream: false, messages: convo, options: { temperature } }
      : { model, stream: false, messages: convo, temperature };

    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw new Error(`${normalizedProvider} request failed: ${err.message}`);
    }
    if (!res.ok) {
      const detail = typeof res.text === 'function' ? await res.text() : '';
      throw new Error(`${normalizedProvider} HTTP ${res.status}: ${detail.slice(0, 300)}`);
    }
    const data = await res.json();
    if (normalizedProvider === 'ollama') {
      return typeof data?.message?.content === 'string' ? data.message.content : '';
    }
    const content = data?.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  }

  return {
    provider: normalizedProvider,
    baseUrl: cleanBase,
    model,
    systemPrompt,
    chat,
    extractCommands: (text) => extractCommandsFromMarkdown(text),
  };
}

/**
 * Drives one local-model task: chat → command → result → chat, until the model
 * emits a DONE signal, stops emitting commands, or the turn budget is spent.
 */
export async function runLocalTurn(
  client,
  initialMessages,
  {
    execute,
    maxTurns = 20,
    onEvent = () => {},
    signal = null,
  } = {},
) {
  if (typeof execute !== 'function') throw new Error('execute callback is required');
  const messages = (Array.isArray(initialMessages) ? initialMessages : [{ role: 'user', content: String(initialMessages) }])
    .map((m) => ({ role: m.role || 'user', content: String(m.content || '') }));
  const transcript = [];
  const executed = new Map();
  const keyOwners = new Map();
  let commandCount = 0;

  for (let turn = 1; turn <= maxTurns; turn += 1) {
    onEvent({ type: 'turn_start', turn });
    const text = await client.chat(messages, { signal });
    messages.push({ role: 'assistant', content: text });
    transcript.push({ role: 'assistant', content: text });

    if (isDoneSignal(text)) {
      onEvent({ type: 'done', turn, text });
      return { done: true, turns: turn, transcript };
    }

    const commands = client.extractCommands(text);
    if (!commands.length) {
      onEvent({ type: 'no_command', turn, text });
      return { done: true, turns: turn, transcript };
    }

    for (let i = 0; i < commands.length; i += 1) {
      if (commandCount >= maxTurns) {
        return { done: false, turns: turn, transcript, reason: 'max_turns' };
      }
      const cmd = commands[i];
      const turnId = cmd.turnId || `local-turn-${turn}`;
      const seq = cmd.seq ?? i + 1;
      const idempotencyKey = cmd.idempotencyKey || `${turnId}:${seq}:${hashString(cmd.cmd)}`;
      const identity = commandIdentity({ ...cmd, idempotencyKey });
      if (keyOwners.has(idempotencyKey) && keyOwners.get(idempotencyKey) !== identity) {
        throw new Error('Local model reused an idempotency key for different command work.');
      }
      keyOwners.set(idempotencyKey, identity);
      let result = executed.get(identity);
      let replayed = Boolean(result);
      if (!result) {
        result = await execute(cmd, { turn, turnId, seq, idempotencyKey });
        const hasCorrelation = result?.turnId != null || result?.seq != null || result?.idempotencyKey != null;
        if (hasCorrelation && !resultMatchesCommand(result, { turnId, seq }, idempotencyKey)) {
          throw new Error('Local model executor returned a stale or mismatched result.');
        }
        result = { ...result, turnId, seq, idempotencyKey };
        executed.set(identity, result);
        commandCount += 1;
      }
      const resultText = formatToolResult(result);
      messages.push({ role: 'user', content: resultText });
      transcript.push({ role: 'tool', content: resultText });
      onEvent({ type: 'exec', turn, command: cmd, result, replayed });
    }
  }

  return { done: false, turns: maxTurns, transcript, reason: 'max_turns' };
}

export { buildAgentSystemPrompt, extractCommandsFromMarkdown, isDoneSignal };
