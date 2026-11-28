import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ADAPTERS,
  createLocalModelClient,
  detectAdapter,
  extractCommandsFromDocument,
  findComposer,
  getAdapter,
  getAssistantMessages,
  getConversationKey,
  getUserMessages,
  getComposerText,
  isMessageStreaming,
  isStreaming,
  runLocalTurn,
  submitText,
} from '../shared/adapters.js';
import { makeCommandEnvelope, encodeEnvelope, makeDoneEnvelope } from '../shared/envelope.js';
import { extractCommandsFromMarkdown } from '../shared/protocol.js';

class FakeDomEvent {
  constructor(type, options = {}) {
    this.type = type;
    Object.assign(this, options);
  }
}

class FakeInputEvent extends FakeDomEvent {}

function matchesSimpleSelector(el, selector) {
  let rest = selector;
  const tag = rest.match(/^[a-zA-Z][\w-]*/)?.[0];
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  if (tag) rest = rest.slice(tag.length);
  const attribute = /\[([\w-]+)(?:([~|^$*]?=)\s*["']?([^"'\]]+)["']?)?\]/g;
  for (const match of rest.matchAll(attribute)) {
    const actual = el.getAttribute(match[1]);
    if (actual === null) return false;
    if (!match[2]) continue;
    const expected = match[3];
    const comparisons = {
      '=': () => actual === expected,
      '*=': () => actual.includes(expected),
      '^=': () => actual.startsWith(expected),
      '$=': () => actual.endsWith(expected),
      '~=': () => actual.split(/\s+/).includes(expected),
      '|=': () => actual === expected || actual.startsWith(`${expected}-`),
    };
    if (!comparisons[match[2]]?.()) return false;
  }
  for (const match of rest.matchAll(/([.#])([\w-]+)/g)) {
    if (match[1] === '.' && !el.classList.contains(match[2])) return false;
    if (match[1] === '#' && el.id !== match[2]) return false;
  }
  return true;
}

function matchesFakeSelector(el, selector) {
  const parts = selector.match(/(?:[^\s[\]]+|\[[^\]]*\])+/g) || [];
  if (!parts.length || !matchesSimpleSelector(el, parts[parts.length - 1])) return false;
  let ancestor = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    while (ancestor && !matchesSimpleSelector(ancestor, parts[i])) ancestor = ancestor.parentElement;
    if (!ancestor) return false;
    ancestor = ancestor.parentElement;
  }
  return true;
}

function fakeElement(tagName = 'div', options = {}) {
  const el = {
    tagName: tagName.toUpperCase(),
    id: options.id || '',
    attributes: { ...(options.attributes || {}) },
    children: [],
    parentElement: null,
    ownText: options.text || '',
    value: '',
    disabled: false,
    hidden: false,
    isConnected: true,
    ownerDocument: null,
    events: [],
    listeners: {},
    clickCount: 0,
    classList: {
      contains: (name) => String(el.attributes.class || '').split(/\s+/).includes(name),
    },
    get className() { return this.attributes.class || ''; },
    get textContent() { return this.ownText + this.children.map((child) => child.textContent).join(''); },
    set textContent(value) { this.ownText = String(value ?? ''); this.children = []; },
    get innerText() {
      return this.children.length ? this.children.map((child) => child.innerText).join('\n') : this.ownText;
    },
    getAttribute(name) { return this.attributes[name] ?? null; },
    hasAttribute(name) { return Object.hasOwn(this.attributes, name); },
    appendChild(child) { child.parentElement = this; this.children.push(child); return child; },
    matches(selector) { return matchesFakeSelector(this, selector); },
    closest(selector) {
      for (let current = this; current; current = current.parentElement) {
        if (matchesFakeSelector(current, selector)) return current;
      }
      return null;
    },
    contains(node) {
      for (let current = node; current; current = current.parentElement) {
        if (current === this) return true;
      }
      return false;
    },
    querySelectorAll(selector) {
      const descendants = this.children.flatMap((child) => [child, ...child.querySelectorAll('*')]);
      return descendants.filter((candidate) => matchesFakeSelector(candidate, selector));
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    compareDocumentPosition(other) {
      if (this === other || this.ownerDocument !== other.ownerDocument) return 0;
      const all = [this.ownerDocument, ...this.ownerDocument.querySelectorAll('*')];
      return all.indexOf(this) < all.indexOf(other) ? 4 : 2;
    },
    addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); },
    dispatchEvent(event) {
      this.events.push(event);
      for (const listener of this.listeners[event.type] || []) {
        if (listener(event) === false) return false;
      }
      return true;
    },
    click() {
      this.clickCount += 1;
      return this.dispatchEvent(new this.ownerDocument.defaultView.Event('click', { bubbles: true }));
    },
    focus() { this.ownerDocument.activeElement = this; },
    getClientRects() { return this.hidden ? [] : [{}]; },
  };
  return el;
}

function fakeDocument() {
  const doc = fakeElement('document');
  const win = {
    Event: FakeDomEvent,
    InputEvent: FakeInputEvent,
    KeyboardEvent: FakeDomEvent,
    HTMLTextAreaElement: { prototype: {} },
    HTMLInputElement: { prototype: {} },
    getSelection: () => null,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  };
  doc.defaultView = win;
  doc.ownerDocument = doc;
  doc.createElement = (tagName) => {
    const el = fakeElement(tagName);
    el.ownerDocument = doc;
    return el;
  };
  doc.execCommand = () => false;
  const attach = (el) => {
    el.ownerDocument = doc;
    el.children.forEach(attach);
  };
  attach(doc);
  return doc;
}

function appendFakeTurn(doc, main, role, { key = null, label = null, children = [] } = {}) {
  const turn = fakeElement('article', {
    attributes: key ? { 'data-chatgpt-search-unit-key': key } : {},
  });
  if (label) turn.appendChild(fakeElement('h4', { text: label, attributes: { class: 'sr-only' } }));
  children.forEach((child) => turn.appendChild(child));
  const attach = (node) => {
    node.ownerDocument = doc;
    node.children.forEach(attach);
  };
  attach(turn);
  main.appendChild(turn);
  return turn;
}

function immediateTimers(t) {
  t.mock.method(globalThis, 'setTimeout', (callback) => {
    queueMicrotask(callback);
    return 0;
  });
}

function submissionHarness({ keyboard = false, retainComposer = false, formSubmit = false } = {}) {
  const doc = fakeDocument();
  const main = fakeElement('main');
  const form = fakeElement('form');
  const composer = fakeElement('div', {
    id: 'prompt-textarea',
    attributes: { contenteditable: 'true', role: 'textbox' },
  });
  form.appendChild(composer);
  main.appendChild(form);
  doc.appendChild(main);

  const outside = fakeElement('button', { attributes: { 'data-testid': 'send-button' } });
  const send = fakeElement('button', {
    attributes: { type: 'submit', 'aria-label': 'Send prompt' },
  });
  send.disabled = true;
  if (!keyboard) {
    doc.appendChild(outside);
    form.appendChild(send);
  }

  let keydowns = 0;
  let keypresses = 0;
  let keyups = 0;
  let formSubmits = 0;
  const confirmSubmission = () => {
    if (!retainComposer) composer.textContent = '';
    appendFakeTurn(doc, main, 'user', { key: `submitted-${main.children.length}:u` });
  };
  composer.addEventListener('input', (event) => {
    if (event.inputType === 'insertText' && event.composed === true) send.disabled = false;
  });
  composer.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    keydowns += 1;
    if (keyboard && keydowns === 2) confirmSubmission();
  });
  composer.addEventListener('keypress', () => { keypresses += 1; });
  composer.addEventListener('keyup', () => { keyups += 1; });
  send.addEventListener('click', confirmSubmission);
  outside.addEventListener('click', confirmSubmission);
  if (formSubmit) {
    form.requestSubmit = () => {
      formSubmits += 1;
      confirmSubmission();
    };
  }
  const attach = (node) => {
    node.ownerDocument = doc;
    node.children.forEach(attach);
  };
  attach(doc);

  return {
    doc, win: doc.defaultView, composer, send, outside, main,
    counts: () => ({ inside: send.clickCount, outside: outside.clickCount, keydowns, keypresses, keyups }),
    formSubmits: () => formSubmits,
  };
}

test('detectAdapter matches known chat hosts and defaults to ChatGPT', () => {
  assert.equal(detectAdapter('https://chatgpt.com/c/123').id, 'chatgpt');
  assert.equal(detectAdapter('https://chat.openai.com/').id, 'chatgpt');
  assert.equal(detectAdapter('claude.ai').id, 'claude');
  assert.equal(detectAdapter('https://gemini.google.com/app').id, 'gemini');
  assert.equal(detectAdapter('https://unknown.example.com').id, 'chatgpt');
  assert.equal(getAdapter('claude').label, 'Claude');
  assert.equal(getAdapter('nope'), null);
});

test('DOM adapter helpers use adapter-specific selectors', () => {
  const assistant = {
    textContent: 'hello',
    querySelectorAll: () => [],
  };
  const streamingBtn = { tagName: 'BUTTON' };
  const composer = { tagName: 'TEXTAREA' };
  const doc = {
    querySelectorAll: (sel) => {
      if (sel === '[data-message-author-role="assistant"]') return [assistant];
      if (sel === '[data-testid="stop-button"]') return [streamingBtn];
      return [];
    },
    querySelector: (sel) => {
      if (sel === '[data-testid="stop-button"]') return streamingBtn;
      if (sel === '#prompt-textarea') return composer;
      return null;
    },
  };
  assert.equal(getAssistantMessages(ADAPTERS.chatgpt, doc).length, 1);
  assert.equal(isStreaming(ADAPTERS.chatgpt, doc), true);
  assert.equal(findComposer(ADAPTERS.chatgpt, doc), composer);
});

test('assistant messages are found via modern ChatGPT role markers', () => {
  const container = {
    id: 'turn-container',
    querySelectorAll: () => [],
    textContent: '{"cmd":"pwd","reason":"check"}',
  };
  const marker = {
    closest: (sel) => (sel === '[data-chatgpt-search-unit-key]' ? container : null),
  };
  const doc = {
    querySelectorAll: (sel) => {
      if (sel === '[data-message-author-role="assistant"]') return [];
      if (sel === '[data-conversation-role="assistant"]') return [marker];
      return [];
    },
    querySelector: () => null,
  };
  const messages = getAssistantMessages(ADAPTERS.chatgpt, doc);
  assert.equal(messages.length, 1);
  assert.equal(messages[0], container);
});

test('current ChatGPT search-unit keys and screen-reader labels identify turn roles', () => {
  const doc = fakeDocument();
  const main = fakeElement('main');
  doc.appendChild(main);
  const keyedAssistant = appendFakeTurn(doc, main, 'assistant', { key: 'thread-1:a' });
  const keyedUser = appendFakeTurn(doc, main, 'user', { key: 'thread-2:u' });
  const namedAssistant = appendFakeTurn(doc, main, 'assistant', { key: 'thread-3:assistant' });
  const namedUser = appendFakeTurn(doc, main, 'user', { key: 'thread-4:user' });
  const labelledAssistant = appendFakeTurn(doc, main, 'assistant', { label: 'ChatGPT said:' });
  const labelledUser = appendFakeTurn(doc, main, 'user', { label: 'You said:' });

  assert.deepEqual(getAssistantMessages(ADAPTERS.chatgpt, doc), [keyedAssistant, namedAssistant, labelledAssistant]);
  assert.deepEqual(getUserMessages(ADAPTERS.chatgpt, doc), [keyedUser, namedUser, labelledUser]);
});

test('CodeMirror 6 command blocks are reconstructed and anchored to the live editor', () => {
  const doc = fakeDocument();
  const main = fakeElement('main');
  doc.appendChild(main);
  const assistant = appendFakeTurn(doc, main, 'assistant', { key: 'thread-command:a' });
  const editor = fakeElement('div', { attributes: { class: 'cm-editor' } });
  const content = fakeElement('div', {
    attributes: { class: 'cm-content', 'data-language': 'turtle-cmd' },
  });
  const payload = JSON.stringify({ cmd: 'pwd', reason: 'inspect cwd', idempotencyKey: 'cm-1' });
  for (const line of payload.split('\n')) {
    content.appendChild(fakeElement('div', { text: line, attributes: { class: 'cm-line' } }));
  }
  editor.appendChild(content);
  assistant.appendChild(editor);

  const commands = extractCommandsFromDocument(ADAPTERS.chatgpt, doc);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'pwd');
  assert.equal(commands[0].lang, 'turtle-cmd');
  assert.equal(commands[0].preEl, editor);
  assert.equal(commands[0].anchorEl, editor);
});

test('bare JSON is parsed from the response body without hidden role headings', () => {
  const doc = fakeDocument();
  const main = fakeElement('main');
  doc.appendChild(main);
  const assistant = appendFakeTurn(doc, main, 'assistant', { key: 'thread-bare:2:assistant' });
  assistant.appendChild(fakeElement('h4', {
    text: 'ChatGPT said:ChatGPT', attributes: { class: 'sr-only' },
  }));
  const body = fakeElement('div', {
    attributes: { 'data-markdown-text-style': 'assistant-message' },
    text: JSON.stringify({ cmd: 'pwd', reason: 'check cwd' }),
  });
  assistant.appendChild(body);

  const commands = extractCommandsFromDocument(ADAPTERS.chatgpt, doc);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'pwd');
});

test('current ChatGPT language-label plus JSON blocks are recognized without pre elements', () => {
  const doc = fakeDocument();
  const main = fakeElement('main');
  doc.appendChild(main);
  const assistant = appendFakeTurn(doc, main, 'assistant', { key: 'thread-labelled:2:assistant' });
  const body = fakeElement('div', {
    attributes: { 'data-markdown-text-style': 'assistant-message' },
  });
  body.appendChild(fakeElement('span', { text: 'turtle-cmd' }));
  const code = fakeElement('code', {
    text: JSON.stringify({ cmd: 'pwd', reason: 'check cwd' }),
  });
  body.appendChild(code);
  assistant.appendChild(body);

  const commands = extractCommandsFromDocument(ADAPTERS.chatgpt, doc);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'pwd');
  assert.equal(commands[0].preEl, code);
  assert.equal(commands[0].anchorEl, code);
});

test('long labelled JSON tolerates invisible wrap characters and code-block copy text', () => {
  const doc = fakeDocument();
  const main = fakeElement('main');
  doc.appendChild(main);
  const assistant = appendFakeTurn(doc, main, 'assistant', { key: 'thread-long:2:assistant' });
  const body = fakeElement('div', {
    attributes: { 'data-markdown-text-style': 'assistant-message' },
  });
  const payload = JSON.stringify({
    cmd: `printf '%s\\n' '${'long-command-'.repeat(80)}'`,
    reason: 'inspect a long command',
  });
  body.appendChild(fakeElement('span', { text: 'turtle-cmd' }));
  body.appendChild(fakeElement('code', {
    text: payload.replace(/(.{40})/g, `$1\u200B`),
  }));
  body.appendChild(fakeElement('button', { text: 'Copy code' }));
  assistant.appendChild(body);

  const commands = extractCommandsFromDocument(ADAPTERS.chatgpt, doc);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, `printf '%s\\n' '${'long-command-'.repeat(80)}'`);
});

test('custom ChatGPT code wrappers parse the inner code node without header or copy text', () => {
  const doc = fakeDocument();
  const main = fakeElement('main');
  doc.appendChild(main);
  const assistant = appendFakeTurn(doc, main, 'assistant', { key: 'thread-custom-code:2:assistant' });
  const wrapper = fakeElement('div', { attributes: { 'data-testid': 'code-block-custom' } });
  wrapper.appendChild(fakeElement('header', { text: 'turtle-cmd' }));
  const code = fakeElement('code', {
    text: JSON.stringify({ cmd: 'pwd', reason: 'check cwd' }),
  });
  wrapper.appendChild(code);
  wrapper.appendChild(fakeElement('button', { text: 'Copy code' }));
  const body = fakeElement('div', {
    attributes: { 'data-markdown-text-style': 'assistant-message' },
  });
  body.appendChild(wrapper);
  assistant.appendChild(body);

  const commands = extractCommandsFromDocument(ADAPTERS.chatgpt, doc);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'pwd');
  assert.equal(commands[0].preEl, code);
});

test('CodeMirror JSON examples still require a reason and explicit tags remain permissive', () => {
  const doc = fakeDocument();
  const main = fakeElement('main');
  doc.appendChild(main);
  const assistant = appendFakeTurn(doc, main, 'assistant', { key: 'thread-examples:a' });
  const addEditor = (language, payload) => {
    const editor = fakeElement('div', { attributes: { class: 'cm-editor' } });
    const content = fakeElement('div', {
      attributes: { class: 'cm-content', 'data-language': language },
    });
    content.appendChild(fakeElement('div', { text: payload, attributes: { class: 'cm-line' } }));
    editor.appendChild(content);
    assistant.appendChild(editor);
  };
  addEditor('json', JSON.stringify({ cmd: 'echo example', cwd: '/tmp' }));
  addEditor('json', JSON.stringify({ cmd: 'echo explained', reason: 'run it' }));
  addEditor('turtle-cmd', JSON.stringify({ cmd: 'echo tagged' }));

  const commands = extractCommandsFromDocument(ADAPTERS.chatgpt, doc);
  assert.deepEqual(commands.map((command) => command.cmd), ['echo explained', 'echo tagged']);
});

test('assistant messages are deduplicated and sorted in DOM order', () => {
  const oldNode = { compareDocumentPosition: () => 4 };
  const newNode = { compareDocumentPosition: (other) => other === oldNode ? 2 : 0 };
  const doc = {
    querySelectorAll: (selector) => selector === '[data-message-author-role="assistant"]'
      ? [newNode, oldNode, newNode]
      : [],
  };
  assert.deepEqual(getAssistantMessages(ADAPTERS.chatgpt, doc), [oldNode, newNode]);
});

test('conversation keys and user selectors are adapter-specific', () => {
  assert.equal(getConversationKey(ADAPTERS.chatgpt, {}, 'https://chatgpt.com/c/abc'), 'chatgpt:abc');
  assert.equal(getConversationKey(ADAPTERS.claude, {}, 'https://claude.ai/chat/xyz'), 'claude:xyz');
  assert.equal(getConversationKey(ADAPTERS.gemini, {}, 'https://gemini.google.com/app/123'), 'gemini:123');
  const user = { tagName: 'DIV' };
  const doc = { querySelectorAll: (selector) => selector === '[data-message-author-role="user"]' ? [user] : [] };
  assert.deepEqual(getUserMessages(ADAPTERS.chatgpt, doc), [user]);
  assert.equal(getComposerText({ tagName: 'TEXTAREA', value: 'draft' }), 'draft');
  assert.equal(getComposerText({ tagName: 'DIV', textContent: '\u200B' }), '');
});

test('per-message streaming marker is detected', () => {
  const streamingMsg = {
    matches: (sel) => sel === '[data-is-streaming="true"]',
    querySelector: () => null,
    hasAttribute: () => false,
  };
  assert.equal(isMessageStreaming(streamingMsg), true);
  assert.equal(isMessageStreaming({ matches: () => false, querySelector: () => null }), false);
});

test('hidden stop buttons do not make the adapter look like it is streaming', () => {
  const doc = {
    querySelectorAll: (sel) => {
      if (sel === '[data-testid="stop-button"]') {
        return [{ hidden: true, getClientRects: () => [] }];
      }
      return [];
    },
    querySelector: () => null,
  };
  assert.equal(isStreaming(ADAPTERS.chatgpt, doc), false);
});

test('submitText inserts without submitting when autoSubmit is false', async () => {
  const events = [];
  const composer = {
    tagName: 'TEXTAREA',
    value: '',
    focus() {},
    dispatchEvent(event) { events.push(event); },
  };
  class FakeEvent {
    constructor(type, options = {}) { this.type = type; Object.assign(this, options); }
  }
  const win = {
    HTMLTextAreaElement: { prototype: {} },
    HTMLInputElement: { prototype: {} },
    InputEvent: FakeEvent,
    Event: FakeEvent,
  };
  const doc = { querySelector: () => composer };

  const receipt = await submitText(ADAPTERS.chatgpt, win, doc, 'draft task', false);
  assert.deepEqual(receipt, { submitted: false, deliveryConfirmed: false });
  assert.equal(composer.value, 'draft task');
  assert.deepEqual(events.map((event) => event.type), ['beforeinput', 'input', 'change']);
  assert.equal(events[0].composed, true);
  assert.equal(events[1].composed, true);
});

test('submitText reports a missing composer clearly', async () => {
  await assert.rejects(
    () => submitText(ADAPTERS.chatgpt, {}, { querySelector: () => null }, 'task'),
    /Could not find ChatGPT prompt composer/,
  );
});

test('submitText enables and clicks the scoped current ChatGPT send button once', async (t) => {
  immediateTimers(t);
  const h = submissionHarness();
  const receipt = await submitText(ADAPTERS.chatgpt, h.win, h.doc, 'turtle-result\nstatus: completed');
  assert.deepEqual(receipt, { submitted: true, deliveryConfirmed: true });
  assert.deepEqual(h.counts(), { inside: 1, outside: 0, keydowns: 0, keypresses: 0, keyups: 0 });
  const input = h.composer.events.find((event) => event.type === 'input');
  assert.equal(input.composed, true);
  assert.equal(input.data, 'turtle-result\nstatus: completed');
  assert.equal(h.send.disabled, false);
});

test('submitText confirms a retained composer from the new user turn without duplicate sends', async (t) => {
  immediateTimers(t);
  const h = submissionHarness({ retainComposer: true });
  const receipt = await submitText(ADAPTERS.chatgpt, h.win, h.doc, 'result remains visible');
  assert.equal(receipt.deliveryConfirmed, true);
  assert.equal(h.counts().inside, 1);
  assert.equal(h.counts().outside, 0);
  assert.match(h.composer.innerText, /result remains visible/);
});

test('submitText falls back to Enter when no current send button exists', async (t) => {
  immediateTimers(t);
  const h = submissionHarness({ keyboard: true });
  const receipt = await submitText(ADAPTERS.chatgpt, h.win, h.doc, 'send with keyboard');
  assert.equal(receipt.deliveryConfirmed, true);
  assert.equal(h.counts().inside, 0);
  assert.ok(h.counts().keydowns >= 1);
  assert.ok(h.counts().keypresses >= 1);
  assert.ok(h.counts().keyups >= 1);
});

test('submitText falls back to one native form submission for ProseMirror composers', async (t) => {
  immediateTimers(t);
  const h = submissionHarness({ keyboard: true, formSubmit: true });
  const receipt = await submitText(ADAPTERS.chatgpt, h.win, h.doc, 'submit through form');
  assert.equal(receipt.deliveryConfirmed, true);
  assert.equal(h.formSubmits(), 1);
  assert.equal(h.counts().inside, 0);
  assert.equal(h.counts().keydowns, 1);
});

test('extractCommandsFromDocument reads structured envelopes from assistant nodes', () => {
  const env = makeCommandEnvelope({ cmd: 'echo adapter', reason: 'check' });
  const code = { className: '', textContent: encodeEnvelope(env), getAttribute: () => null };
  const pre = {
    className: '',
    parentElement: { className: '', getAttribute: () => null },
    getAttribute: () => null,
    querySelector: (sel) => (sel === 'code' ? code : null),
  };
  const node = { querySelectorAll: (sel) => (sel === 'pre' ? [pre] : []) };
  const doc = {
    querySelectorAll: (sel) => (sel === '[data-message-author-role="assistant"]' ? [node] : []),
    querySelector: () => null,
  };
  const commands = extractCommandsFromDocument(ADAPTERS.chatgpt, doc);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].cmd, 'echo adapter');
});

function fakeFetch(provider, replyText) {
  return async (url, options) => {
    assert.equal(options.method, 'POST');
    const payload = JSON.parse(options.body);
    if (provider === 'ollama') {
      assert.match(url, /\/api\/chat$/);
      assert.equal(payload.stream, false);
      assert.equal(payload.messages[0].role, 'system');
      return {
        ok: true,
        status: 200,
        json: async () => ({ message: { content: replyText } }),
      };
    }
    assert.match(url, /\/v1\/chat\/completions$/);
    assert.equal(payload.messages[0].role, 'system');
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { content: replyText } }] }),
    };
  };
}

test('local model client supports Ollama and LM Studio', async () => {
  const ollama = createLocalModelClient({
    provider: 'ollama',
    model: 'llama3',
    systemPrompt: 'You are Turtles.',
    fetchImpl: fakeFetch('ollama', 'hello from ollama'),
  });
  assert.equal(await ollama.chat([{ role: 'user', content: 'hi' }]), 'hello from ollama');

  const lmstudio = createLocalModelClient({
    provider: 'lmstudio',
    baseUrl: 'http://127.0.0.1:1234/v1/',
    model: 'local-model',
    systemPrompt: 'You are Turtles.',
    fetchImpl: fakeFetch('lmstudio', 'hello from lmstudio'),
  });
  assert.equal(await lmstudio.chat('hi'), 'hello from lmstudio');
});

test('local client reports HTTP errors clearly', async () => {
  const client = createLocalModelClient({
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      text: async () => 'model loading',
      json: async () => ({}),
    }),
  });
  await assert.rejects(() => client.chat('hi'), /HTTP 503: model loading/);
});

test('local client preserves the network failure as the error cause', async () => {
  const cause = new Error('connection refused');
  const client = createLocalModelClient({
    fetchImpl: async () => { throw cause; },
  });
  await assert.rejects(() => client.chat('hi'), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /ollama request failed: connection refused/);
    assert.equal(error.cause, cause);
    return true;
  });
});

test('local client treats malformed successful responses as empty content', async () => {
  for (const provider of ['ollama', 'lmstudio']) {
    const client = createLocalModelClient({
      provider,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    });
    assert.equal(await client.chat('hi'), '');
  }
});

test('local model turns ignore prose-wrapped and untagged JSON examples', async () => {
  const payload = JSON.stringify({ cmd: 'rm -rf build', reason: 'unsafe example' });
  const replies = [`For example:\n${payload}`, `\`\`\`json\n${payload}\n\`\`\``];
  let index = 0;
  let executions = 0;
  const client = createLocalModelClient({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ message: { content: replies[index++] } }),
    }),
  });

  for (let turn = 0; turn < replies.length; turn += 1) {
    const outcome = await runLocalTurn(client, 'explain without executing', {
      execute: async () => { executions += 1; return {}; },
    });
    assert.equal(outcome.done, true);
    assert.equal(outcome.turns, 1);
  }
  assert.equal(executions, 0);
});

test('local client forwards an aborted signal and preserves its reason as the cause', async () => {
  const controller = new AbortController();
  const cause = new Error('request cancelled');
  controller.abort(cause);
  const client = createLocalModelClient({
    fetchImpl: async (_url, options) => {
      assert.equal(options.signal, controller.signal);
      throw options.signal.reason;
    },
  });

  await assert.rejects(() => client.chat('hi', { signal: controller.signal }), (error) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /ollama request failed: request cancelled/);
    assert.equal(error.cause, cause);
    return true;
  });
});

test('local client bounds HTTP error detail', async () => {
  const detail = 'x'.repeat(400);
  const client = createLocalModelClient({
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      text: async () => detail,
      json: async () => ({}),
    }),
  });

  await assert.rejects(() => client.chat('hi'), (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, `ollama HTTP 500: ${'x'.repeat(300)}`);
    return true;
  });
});

test('runLocalTurn executes commands and stops on DONE', async () => {
  const env = makeCommandEnvelope({ cmd: 'echo hi', reason: 'test', idempotencyKey: 'k1' });
  const replies = [
    encodeEnvelope(env),
    encodeEnvelope(makeDoneEnvelope({ summary: 'finished' })),
  ];
  let index = 0;
  const client = {
    chat: async () => replies[index++],
    extractCommands: (text) => {
      // Reuse the real parser through a tiny wrapper.
      return extractCommandsFromDocument(ADAPTERS.chatgpt, fakeDoc(text));
    },
  };
  function fakeDoc(text) {
    const code = { className: '', textContent: text, getAttribute: () => null };
    const pre = {
      className: '',
      parentElement: { className: '', getAttribute: () => null },
      getAttribute: () => null,
      querySelector: (sel) => (sel === 'code' ? code : null),
    };
    const node = { querySelectorAll: (sel) => (sel === 'pre' ? [pre] : []) };
    return {
      querySelectorAll: (sel) => (sel === '[data-message-author-role="assistant"]' ? [node] : []),
      querySelector: () => null,
    };
  }

  const executed = [];
  const events = [];
  const outcome = await runLocalTurn(client, [{ role: 'user', content: 'do the thing' }], {
    execute: async (cmd, meta) => {
      executed.push({ cmd, meta });
      return { status: 'completed', exitCode: 0, stdout: 'hi' };
    },
    onEvent: (e) => events.push(e.type),
  });

  assert.equal(outcome.done, true);
  assert.equal(outcome.turns, 2);
  assert.equal(executed.length, 1);
  assert.equal(executed[0].meta.idempotencyKey, 'k1');
  assert.deepEqual(events, ['turn_start', 'exec', 'turn_start', 'done']);
});

test('runLocalTurn stops when the model emits no command', async () => {
  const client = {
    chat: async () => 'All finished, no command needed.',
    extractCommands: () => [],
  };
  const outcome = await runLocalTurn(client, 'task', {
    execute: async () => ({ status: 'completed' }),
  });
  assert.equal(outcome.done, true);
  assert.equal(outcome.turns, 1);
});

test('runLocalTurn forwards abort signals and does not execute after cancellation', async () => {
  const controller = new AbortController();
  const cause = new Error('cancelled');
  controller.abort(cause);
  const signals = [];
  let executions = 0;
  const client = {
    chat: async (_messages, options) => {
      signals.push(options.signal);
      throw options.signal.reason;
    },
    extractCommands: () => [{ cmd: 'pwd', reason: 'should not run' }],
  };

  await assert.rejects(() => runLocalTurn(client, 'task', {
    signal: controller.signal,
    execute: async () => { executions += 1; return {}; },
  }), (error) => error === cause);
  assert.deepEqual(signals, [controller.signal]);
  assert.equal(executions, 0);
});

test('runLocalTurn propagates executor failures without another model turn', async () => {
  const cause = new Error('executor unavailable');
  let turns = 0;
  const client = {
    chat: async () => {
      turns += 1;
      return encodeEnvelope(makeCommandEnvelope({ cmd: 'pwd', reason: 'check cwd' }));
    },
    extractCommands: (text) => extractCommandsFromMarkdown(text),
  };

  await assert.rejects(() => runLocalTurn(client, 'task', {
    execute: async () => { throw cause; },
  }), (error) => error === cause);
  assert.equal(turns, 1);
});

test('runLocalTurn deduplicates repeated idempotent steps', async () => {
  const env = makeCommandEnvelope({ cmd: 'pwd', reason: 'cwd', idempotencyKey: 'repeat-key' });
  const client = {
    chat: async () => encodeEnvelope(env),
    extractCommands: (text) => extractCommandsFromMarkdown(text),
  };
  const executed = [];
  const events = [];
  const outcome = await runLocalTurn(client, 'task', {
    maxTurns: 3,
    execute: async (cmd, meta) => {
      executed.push(meta);
      return { status: 'completed', stdout: '/tmp' };
    },
    onEvent: (event) => events.push(event),
  });
  assert.equal(outcome.done, false);
  assert.equal(executed.length, 1);
  assert.equal(events.filter((event) => event.type === 'exec' && event.replayed).length, 2);
});

test('runLocalTurn counts commands rather than only model iterations toward the budget', async () => {
  const client = {
    chat: async () => 'reply',
    extractCommands: () => [
      { cmd: 'pwd', reason: 'first' },
      { cmd: 'pwd', reason: 'second' },
    ],
  };
  const executed = [];
  const outcome = await runLocalTurn(client, 'task', {
    maxTurns: 1,
    execute: async (cmd, meta) => {
      executed.push(meta);
      return { status: 'completed' };
    },
  });
  assert.equal(outcome.done, false);
  assert.equal(outcome.reason, 'max_turns');
  assert.equal(executed.length, 1);
  assert.ok(executed[0].idempotencyKey);
});

test('runLocalTurn respects the turn budget', async () => {
  let calls = 0;
  const client = {
    chat: async () => {
      calls += 1;
      return 'still working';
    },
    extractCommands: () => [{ cmd: 'pwd', reason: 'again' }],
  };
  const outcome = await runLocalTurn(client, 'task', {
    execute: async () => ({ status: 'completed', stdout: '/tmp' }),
    maxTurns: 3,
  });
  assert.equal(outcome.done, false);
  assert.equal(outcome.reason, 'max_turns');
  assert.equal(calls, 3);
});
