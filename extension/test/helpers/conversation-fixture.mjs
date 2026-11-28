import http from 'node:http';

const CONVERSATION_PATH = '/c/disposable-1';

/**
 * Serves a disposable chat transcript over loopback HTTP. The test reads this
 * fixture from the network instead of handing a fabricated command object to
 * the content harness.
 */
export async function createDisposableConversationFixture({ effectPath }) {
  const conversation = {
    id: 'conv-disposable-1',
    url: `https://chatgpt.com${CONVERSATION_PATH}`,
    messages: [
      { id: 'user-1', role: 'user', text: 'run the step' },
      {
        id: 'assistant-1',
        role: 'assistant',
        code: JSON.stringify({
          cmd: `printf x >> '${effectPath}'`,
          reason: 'disposable fixture step',
          turnId: 'fixture-turn',
          seq: 1,
          idempotencyKey: 'fixture-key',
        }),
      },
    ],
  };

  const server = http.createServer((req, res) => {
    if (req.url !== CONVERSATION_PATH) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(conversation));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const sourceUrl = `http://127.0.0.1:${server.address().port}${CONVERSATION_PATH}`;

  return {
    conversation,
    sourceUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export async function loadDisposableConversation(sourceUrl) {
  const response = await fetch(sourceUrl);
  if (!response.ok) throw new Error(`fixture HTTP ${response.status}`);
  const conversation = await response.json();
  if (conversation?.id !== 'conv-disposable-1' || !Array.isArray(conversation.messages)) {
    throw new Error('invalid disposable conversation fixture');
  }
  return conversation;
}

/** Simulates the chat site rewriting DOM message keys after a result injection. */
export function rotateMessageKeys(conversation, prefix = 'rendered') {
  return {
    ...conversation,
    messages: conversation.messages.map((message, index) => ({
      ...message,
      id: `${prefix}-${index}`,
    })),
  };
}

export function withInjectedResult(conversation, text) {
  return {
    ...conversation,
    messages: [
      ...conversation.messages,
      { id: 'injected-result', role: 'assistant', text },
    ],
  };
}
