import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import * as protocol from '../../shared/protocol.js';
import * as adapters from '../../shared/adapters.js';
import { CommandQueue } from '../../shared/queue.js';
import { commandFingerprint, commandHash } from '../../shared/execution-ledger.js';
import * as approval from '../../shared/approval.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = fs.readFileSync(path.join(HERE, '..', '..', 'content.js'), 'utf8')
  .replace(/await import\(\s*chrome\.runtime\.getURL\('([^']+)'\)\s*\)/g, "await __importTurtles('$1')")
  .replace(/\n\}\)\(\);\s*$/, '\nwindow.__turtlesTest = { process: processLatestAssistantMessage, state };\n})();\n');

function element(tagName = 'div') {
  const el = {
    tagName: tagName.toUpperCase(),
    style: {},
    children: [],
    textContent: '',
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

function articleFor(message) {
  const code = element('code');
  code.textContent = message.code || message.text || '';
  const pre = element('pre');
  pre.querySelector = (selector) => selector === 'code' ? code : null;
  pre.parentElement = element('div');
  const article = element('article');
  article.textContent = code.textContent;
  article.querySelectorAll = (selector) => selector === 'pre' ? [pre] : [];
  article.getAttribute = (name) => name === 'data-message-id' ? message.id : null;
  article.closest = () => null;
  return article;
}

/**
 * Content-script VM whose chrome.runtime.sendMessage is routed through the real
 * background message handler. Messages are rendered from a served conversation
 * fixture and parsed by the production DOM extraction path.
 */
export async function createRoutedContentHarness({
  background,
  conversation,
  broadcastListeners = [],
} = {}) {
  const submissions = [];
  const localListeners = [];
  const cardElements = new Map();
  const composer = element('textarea');
  const hud = element('div');
  hud.querySelectorAll = () => [];
  let articles = conversation.messages
    .filter((message) => message.role === 'assistant')
    .map(articleFor);

  const document = {
    body: element('body'),
    title: 'Chat',
    getElementById: (id) => id === 'turtles-hud' ? hud : null,
    querySelector: (selector) => selector === '#prompt-textarea' ? composer : null,
    querySelectorAll: (selector) => selector === '[data-message-author-role="assistant"]' ? articles : [],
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
      onMessage: { addListener: (listener) => {
        localListeners.push(listener);
        broadcastListeners.push(listener);
      } },
      sendMessage: (message, callback) => {
        background.send(message, { tab: { id: 42 } }).then(
          (value) => { if (callback) callback(value); return value; },
          (error) => {
            const failure = {
              ok: false,
              error: error?.message || String(error),
              ...(error?.code ? { code: error.code } : {}),
            };
            if (callback) callback(failure);
            return failure;
          },
        );
      },
    },
  };

  const adapterModule = {
    ...adapters,
    getConversationKey: () => new URL(conversation.url).pathname,
    submitText: async (_adapter, _win, _doc, text) => {
      submissions.push(text);
      composer.value = '';
      return { submitted: true, deliveryConfirmed: true };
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
    location: { href: conversation.url },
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
    submissions,
    broadcastListeners,
    get articles() { return articles; },
    setMessages(nextConversation) {
      articles = nextConversation.messages
        .filter((message) => message.role === 'assistant')
        .map(articleFor);
    },
  };
}
