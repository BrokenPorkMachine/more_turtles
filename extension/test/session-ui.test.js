import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionScope } from '../shared/session-ui.js';

test('scoped requests re-resolve the active session every time', async () => {
  let active = 'tab-1';
  const calls = [];
  const scope = createSessionScope(async (message) => {
    calls.push(message);
    if (message.type === 'GET_SESSION_ID') return { ok: true, sessionId: active };
    return { ok: true, value: message.sessionId };
  });

  assert.equal((await scope.scoped('CHECK_STATUS')).value, 'tab-1');
  active = 'tab-2';
  assert.equal((await scope.scoped('CHECK_STATUS')).value, 'tab-2');
  assert.equal(calls.filter((m) => m.type === 'GET_SESSION_ID').length, 2);
  assert.equal(scope.current, 'tab-2');
});

test('pushed active-session changes update the scope immediately', async () => {
  const scope = createSessionScope(async (message) => ({
    ok: true,
    sessionId: message.type === 'GET_SESSION_ID' ? 'tab-1' : undefined,
  }));

  await scope.resolve();
  scope.set('tab-9');
  assert.equal(scope.current, 'tab-9');
  scope.set(null);
  assert.equal(scope.current, 'tab-9');
});
