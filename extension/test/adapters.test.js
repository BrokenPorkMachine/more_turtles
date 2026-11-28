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
} from '../shared/adapters.js';
import { makeCommandEnvelope, encodeEnvelope, makeDoneEnvelope } from '../shared/envelope.js';
import { extractCommandsFromMarkdown } from '../shared/protocol.js';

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
    }),
  });
  await assert.rejects(() => client.chat('hi'), /HTTP 503: model loading/);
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
