import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import * as protocol from '../shared/protocol.js';
import * as adapters from '../shared/adapters.js';
import { CommandQueue } from '../shared/queue.js';
import * as approval from '../shared/approval.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = fs.readFileSync(path.join(HERE, '..', 'content.js'), 'utf8')
  .replace(/await import\(\s*chrome\.runtime\.getURL\('([^']+)'\)\s*\)/g, "await __importTurtles('$1')")
  .replace(/\n\}\)\(\);\s*$/, '\nwindow.__turtlesTest = { process: processLatestAssistantMessage, state };\n})();\n');

/**
 * @typedef {object} ContentHarnessOptions
 * @property {string} [conversation]
 * @property {boolean} [deliveryConfirmed]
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
async function createContentHarness({ execImpl, conversation = 'one', deliveryConfirmed = true } = {}) {
  let conversationKey = conversation;
  const submissions = [];
  const execCalls = [];
  const listeners = [];
  const composer = element('textarea');
  const code = element('code');
  const pre = element('pre');
  pre.querySelector = (selector) => selector === 'code' ? code : null;
  pre.parentElement = element('div');
  const assistant = element('article');
  assistant.textContent = '';
  assistant.querySelectorAll = (selector) => selector === 'pre' ? [pre] : [];
  assistant.getAttribute = () => 'assistant-1';
  assistant.closest = () => null;

  const cardElements = new Map();
  const hud = element('div');
  hud.querySelectorAll = () => [];
  const document = {
    body: element('body'),
    title: 'Chat',
    getElementById: (id) => id === 'turtles-hud' ? hud : null,
    querySelector: (selector) => selector === '#prompt-textarea' ? composer : null,
    querySelectorAll: (selector) => {
      if (selector === '[data-message-author-role="assistant"]') return [assistant];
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
        })();
        if (callback) response.then(callback);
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
    assistant, pre, code, composer, submissions, execCalls, listeners, cardElements,
    setCommand(command) {
      code.textContent = JSON.stringify({ cmd: command, reason: 'test command' });
      assistant.textContent = code.textContent;
    },
    navigate(key) { conversationKey = key; },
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
