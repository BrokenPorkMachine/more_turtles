// Keeps extension UI pages scoped to the *currently active* chat tab.
// A session ID is resolved on every request rather than cached at page load,
// so switching tabs cannot leave the popup or side panel talking to the
// previous tab's daemon session.

export function createSessionScope(sendBg) {
  let sessionId = 'default';

  async function resolve() {
    const res = await sendBg({ type: 'GET_SESSION_ID' });
    sessionId = res?.sessionId || 'default';
    return sessionId;
  }

  async function scoped(type, extra = {}) {
    const active = await resolve();
    return sendBg({ type, sessionId: active, ...extra });
  }

  return {
    get current() { return sessionId; },
    resolve,
    scoped,
    set(id) {
      if (id) sessionId = id;
      return sessionId;
    },
  };
}
