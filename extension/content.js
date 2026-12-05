(async () => {
  const contentWindow = /** @type {Window & {
    __turtlesContentInitialized?: boolean,
    __turtlesContentBuild?: string,
  } } */ (window);
  if (contentWindow.__turtlesContentInitialized) return;
  const CONTENT_BUILD = '2026-11-28.5';

  const protocol = await import(chrome.runtime.getURL('shared/protocol.js'));
  const adapters = await import(chrome.runtime.getURL('shared/adapters.js'));
  const { CommandQueue } = await import(chrome.runtime.getURL('shared/queue.js'));
  const { commandFingerprint, commandHash } = await import(chrome.runtime.getURL('shared/execution-ledger.js'));
  const { approvalKeyFor, isBasicProjectRead, isWorkspaceEscapeCommand } = await import(
    chrome.runtime.getURL('shared/approval.js')
  );
  const {
    buildAgentSystemPrompt,
    commandCorrelation,
    extractCommandsFromMessageDom,
    formatToolResult,
    hashString,
    isDoneSignal,
    parseCommandPayload,
    resultMatchesCommand,
  } = protocol;

  const adapter = adapters.detectAdapter(location.href);

  const state = {
    settings: {
      daemonUrl: 'http://127.0.0.1:47391',
      token: '',
      mode: 'autonomous',
      maxTurns: 20,
      sessionId: null,
      turnCount: 0,
    },
    daemonStatus: null,
    daemonError: null,
    wsConnected: false,
    busy: false,
    scanInFlight: false,
    scanQueued: false,
    activeRunId: null,
    hudCollapsed: false,
    processedKeys: new Set(),
    cardsByRunId: new Map(),
    cardsByKey: new Map(),
    scanTimer: null,
    scanBackoffMs: 0,
    disabledReason: null,
    currentTurnId: null,
    conversationKey: adapters.getConversationKey(adapter, document),
    eligibleWatermark: -1,
    seqByTurn: new Map(),
    conversationReadyAt: 0,
    deliveryGeneration: 0,
    composerQueue: Promise.resolve(),
    queue: new CommandQueue({ maxTurns: 20 }),
  };

  function sendBg(message) {
    // Scope every daemon request to this tab. The background resolves the
    // session ID from sender.tab for GET_SESSION_ID, then echoes it back here.
    const scoped = message.type === 'GET_SESSION_ID'
      || !state.sessionId
      || message.sessionId !== undefined
      ? message
      : { ...message, sessionId: state.sessionId };
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(scoped, (res) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!res?.ok) {
          const error = new Error(res?.error || 'Extension request failed');
          if (res?.code) Object.assign(error, { code: res.code });
          reject(error);
          return;
        }
        resolve(res);
      });
    });
  }

  function applySettings(next) {
    state.settings = {
      ...next,
      sessionId: state.sessionId || next?.sessionId || 'default',
    };
    state.queue.maxTurns = Number(state.settings.maxTurns) || 20;
    const turns = Number(state.settings.turnCount);
    if (Number.isFinite(turns) && turns >= 0) {
      state.queue.turnCount = Math.floor(turns);
    }
  }

  async function autoConfirmDecision(cmdObj) {
    if (state.settings.mode !== 'autonomous') return false;
    const policyEnv = {
      cwd: cmdObj.cwd || state.daemonStatus?.cwd,
      workspaceRoot: state.daemonStatus?.workspaceRoot,
    };
    // Read-only work inside the configured project scope never needs a prompt.
    if (!isWorkspaceEscapeCommand(cmdObj.cmd, policyEnv)
      && isBasicProjectRead(cmdObj.cmd, policyEnv)) return true;

    const actionKey = approvalKeyFor(cmdObj.cmd, {
      cwd: cmdObj.cwd || state.daemonStatus?.cwd,
    });
    if (!actionKey) return false;
    const res = await sendBg({ type: 'IS_ACTION_APPROVED', actionKey });
    return Boolean(res.approved);
  }

  function isStreamingActive() {
    if (adapters.isStreaming(adapter, document)) return true;
    const messages = adapters.getAssistantMessages(adapter, document);
    return adapters.isMessageStreaming(messages[messages.length - 1]);
  }

  function getAssistantMessages() {
    return adapters.getAssistantMessages(adapter, document);
  }

  function isDoneMessage(messageEl) {
    if (isDoneSignal(messageEl?.textContent || '')) return true;
    for (const pre of messageEl?.querySelectorAll?.('pre') || []) {
      const sources = [
        pre.querySelector('code')?.className,
        pre.className,
        pre.parentElement?.className,
        pre.querySelector('header')?.textContent,
        pre.querySelector('[data-testid="code-language"]')?.textContent,
      ];
      if (sources.some((source) => typeof source === 'string'
        && /(?:^|\s|\b)(?:turtle-done|turtles-done)(?:\b|\s|$)/i.test(source))) return true;
    }
    return false;
  }

  function getMessageKey(messageEl, idx) {
    const attrId = messageEl.getAttribute('data-chatgpt-search-unit-key')
      || messageEl.getAttribute('data-message-id')
      || messageEl.closest('[data-testid]')?.getAttribute('data-testid');
    if (attrId) return attrId;
    return `msg-${idx}-${hashString((messageEl.textContent || '').slice(0, 120))}`;
  }

  function commandMessageSignature(commands) {
    return hashString(JSON.stringify((commands || []).map((item) => [
      item.index ?? null,
      String(item.cmd || ''),
      String(item.cwd || ''),
      String(item.reason || ''),
    ])));
  }

  /**
   * Builds an identity from the command payload instead of the chat site's
   * message attributes, which change whenever a result is injected. The
   * occurrence ordinal keeps two intentionally identical commands distinct.
   */
  function stableBlockIdentity(messageEl, cmd, msgIdx, messages) {
    const commands = extractCommandsFromMessageDom(messageEl);
    const signature = commandMessageSignature(commands);
    let occurrence = 0;
    for (let i = 0; i < msgIdx; i += 1) {
      if (commandMessageSignature(extractCommandsFromMessageDom(messages[i])) === signature) occurrence += 1;
    }
    const explicitKey = typeof cmd.idempotencyKey === 'string' && cmd.idempotencyKey.trim()
      ? cmd.idempotencyKey.trim().slice(0, 200)
      : null;
    const fingerprint = commandFingerprint({
      conversationKey: state.conversationKey,
      messageSignature: signature,
      messageOrdinal: msgIdx,
      blockIndex: Number.isInteger(cmd.index) ? cmd.index : -1,
      occurrence,
      command: cmd.cmd,
      cwd: cmd.cwd || null,
      turnId: cmd.turnId || null,
      seq: cmd.seq ?? null,
      explicitKey,
    });
    return { fingerprint, signature, occurrence, explicitKey };
  }

  async function loadEligibleWatermark() {
    try {
      const response = await sendBg({
        type: 'EXECUTION_GET_WATERMARK',
        conversationKey: state.conversationKey,
      });
      const watermark = Number(response?.watermark);
      state.eligibleWatermark = Number.isInteger(watermark) ? watermark : -1;
    } catch {
      state.eligibleWatermark = -1;
    }
  }

  function markProcessed(key) {
    state.processedKeys.add(key);
    if (state.processedKeys.size > 1000) {
      state.processedKeys.delete(state.processedKeys.values().next().value);
    }
  }

  function markExistingCommandsSeen() {
    const msgs = getAssistantMessages();
    msgs.forEach((msgEl, mIdx) => {
      const mKey = getMessageKey(msgEl, mIdx);
      const cmds = extractCommandsFromMessageDom(msgEl);
      cmds.forEach((c) => {
        markProcessed(`${mKey}:${c.index}:${hashString(c.cmd)}`);
      });
    });
  }

  function clearSeenKeysFor(messages) {
    const start = Math.max(0, messages.length - 5);
    for (let idx = start; idx < messages.length; idx += 1) {
      const mKey = getMessageKey(messages[idx], idx);
      for (const key of Array.from(state.processedKeys)) {
        if (key.startsWith(`${mKey}:`)) state.processedKeys.delete(key);
      }
    }
  }

  function renderDiagnostics() {
    const el = document.getElementById('turtles-diag-line');
    if (!el) return;
    const msgs = getAssistantMessages();
    // Match the dispatcher's real window (last 5 assistant turns), not just
    // the final message, so the counter reflects what can actually execute.
    const start = Math.max(0, msgs.length - 5);
    let cmdCount = 0;
    for (let idx = start; idx < msgs.length; idx += 1) {
      cmdCount += extractCommandsFromMessageDom(msgs[idx]).length;
    }
    el.textContent = [
      `build: ${CONTENT_BUILD}`,
      `site: ${adapter.id}`,
      `messages: ${msgs.length}`,
      `commands: ${cmdCount}`,
      `streaming: ${isStreamingActive() ? 'yes' : 'no'}`,
      `session: ${state.sessionId || 'default'}`,
      `mode: ${state.settings.mode}`,
      `dispatched: ${state.queue.claimCount}`,
      `dupes blocked: ${state.queue.duplicateClaims}`,
      `seen: ${state.processedKeys.size}`,
      `watermark: ${state.eligibleWatermark}`,
      `ready: ${Date.now() < state.conversationReadyAt ? 'yes' : 'no'}`,
      `busy: ${state.busy ? 'yes' : 'no'}`,
      `conflicts: ${state.conflictCount || 0}`,
      `conflictKind: ${state.lastConflictKind || '-'}`,
    ].join(' · ');
  }

  function deliveryError(message, code = 'delivery_failed') {
    return Object.assign(new Error(message), { code });
  }

  function refreshConversationIdentity() {
    const nextKey = adapters.getConversationKey(adapter, document);
    if (nextKey === state.conversationKey) return false;
    state.conversationKey = nextKey;
    state.conversationReadyAt = Date.now() + 1200;
    state.deliveryGeneration += 1;
    state.scanBackoffMs = 0;
    // Never carry queued commands or composer deliveries across an SPA
    // conversation navigation. Existing daemon work is allowed to finish, but
    // its result can no longer be injected into the newly opened conversation.
    state.queue.clear();
    state.processedKeys.clear();
    loadEligibleWatermark().catch(() => {
      // Default to no watermark if extension storage is temporarily unavailable.
    });
    for (const cardState of state.cardsByKey.values()) {
      if (['pending', 'sending'].includes(cardState.deliveryStatus)) {
        cardState.deliveryStatus = 'stale';
      }
      cardState.el.remove?.();
    }
    state.cardsByKey.clear();
    state.cardsByRunId.clear();
    markExistingCommandsSeen();
    renderHud();
    return true;
  }

  function captureDeliveryContext() {
    const messages = getAssistantMessages();
    return {
      conversationKey: adapters.getConversationKey(adapter, document),
      generation: state.deliveryGeneration,
      userCount: adapters.getUserMessages(adapter, document).length,
      latestAssistant: messages[messages.length - 1] || null,
      latestAssistantKey: messages.length
        ? getMessageKey(messages[messages.length - 1], messages.length - 1)
        : null,
    };
  }

  function assertAutomaticDeliverySafe(context) {
    if (!context || context.conversationKey !== adapters.getConversationKey(adapter, document)
      || context.generation !== state.deliveryGeneration) {
      throw deliveryError('Result was not delivered because the conversation changed.', 'delivery_stale');
    }
    if (isStreamingActive()) {
      throw deliveryError('Result was not delivered while the chat is streaming.', 'delivery_blocked');
    }
    if (adapters.getUserMessages(adapter, document).length !== context.userCount) {
      throw deliveryError('Result was not delivered because a new user turn started.', 'delivery_stale');
    }
    const messages = getAssistantMessages();
    if (context.latestAssistant && messages[messages.length - 1] !== context.latestAssistant) {
      const currentKey = messages.length
        ? getMessageKey(messages[messages.length - 1], messages.length - 1)
        : null;
      if (currentKey !== context.latestAssistantKey) {
        throw deliveryError('Result was not delivered because a newer assistant turn appeared.', 'delivery_stale');
      }
    }
    const composer = adapters.findComposer(adapter, document);
    if (adapters.getComposerText(composer)) {
      throw deliveryError('Result was not delivered because the composer contains a draft.', 'delivery_blocked');
    }
  }

  function setComposerTextAndSubmit(text, autoSubmit = true) {
    refreshConversationIdentity();
    const conversationKey = state.conversationKey;
    const generation = state.deliveryGeneration;
    const operation = state.composerQueue.then(async () => {
      if (conversationKey !== adapters.getConversationKey(adapter, document)
        || generation !== state.deliveryGeneration) {
        throw deliveryError('Composer delivery cancelled after conversation navigation.', 'delivery_stale');
      }
      return adapters.submitText(adapter, window, document, text, autoSubmit);
    });
    state.composerQueue = operation.catch(() => {
      // Keep the queue usable; the original operation still rejects to its caller.
    });
    return operation;
  }

  async function sendCardError(cardState, error) {
    cardState.replyMarkdown = formatReply(cardState, {
      status: 'error', exitCode: 1, error: error.message || String(error),
    });
    cardState.deliveryContext ||= captureDeliveryContext();
    await deliverCardReply(cardState, true);
  }

  async function confirmDeliverySettled(cardState) {
    if (!cardState || cardState.deliveryStatus === 'sent') return;
    if (cardState.deliveryInFlight) return;
    const composer = adapters.findComposer(adapter, document);
    const text = cardState.replyMarkdown || '';
    const composerText = adapters.getComposerText(composer);
    const sentBySignals = !composerText
      || isStreamingActive()
      || adapters.getUserMessages(adapter, document).length > (cardState.deliveryContext?.userCount || 0);
    const composerNoLongerHasResult = composerText && !composerHasOurText(composerText, text);
    if (sentBySignals || composerNoLongerHasResult) {
      cardState.deliveryStatus = 'sent';
      renderHud();
      setStatusLine('Result delivery confirmed.');
    }
  }

  function composerHasOurText(composerText, text) {
    const normalize = (s) => String(s || '').replace(/\u200B/g, '').replace(/\s+/g, ' ').trim();
    const current = normalize(composerText);
    const expected = normalize(text);
    if (!current || !expected) return false;
    return current === expected || current.includes(expected) || expected.includes(current);
  }

  async function deliverCardReply(cardState, automatic) {
    // Never overlap delivery attempts for the same card. Manual re-send is
    // always allowed after the in-flight attempt settles.
    if (cardState.deliveryInFlight) return cardState.deliveryStatus;
    cardState.deliveryInFlight = true;
    cardState.deliveryStatus = 'sending';
    renderHud();
    try {
      if (automatic) assertAutomaticDeliverySafe(cardState.deliveryContext);
      const receipt = await setComposerTextAndSubmit(cardState.replyMarkdown, true);
      cardState.deliveryStatus = receipt.deliveryConfirmed ? 'sent' : 'unconfirmed';
      if (cardState.deliveryStatus === 'unconfirmed') {
        setStatusLine('Result was placed in the composer but send was not confirmed. Use Re-send Result to ChatGPT if needed.', true);
        // Some chat UIs submit but keep the composer populated; recheck briefly
        // before asking the user to intervene.
        if (automatic) {
          setTimeout(() => {
            confirmDeliverySettled(cardState).catch(() => {
              // The delayed confirmation is best-effort; manual re-send remains available.
            });
          }, 1200);
        }
      }
    } catch (error) {
      cardState.deliveryStatus = ['delivery_stale', 'delivery_blocked'].includes(error.code)
        ? error.code
        : 'failed';
      setStatusLine(error.message, true);
    } finally {
      cardState.deliveryInFlight = false;
    }
    renderHud();
    return cardState.deliveryStatus;
  }

  function isEditableTarget(target) {
    if (!target) return false;
    if (target.isContentEditable) return true;
    const tag = String(target.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select';
  }

  function findComposerContainer(composer) {
    if (!composer) return null;
    return composer.closest?.('form')
      || composer.closest?.('[data-testid*="composer"]')
      || composer.closest?.('[class*="composer"]')
      || composer.parentElement;
  }

  function placeHud() {
    const hud = document.getElementById('turtles-hud');
    if (!hud || state.hudCollapsed) return;
    const composer = adapters.findComposer(adapter, document);
    const anchor = findComposerContainer(composer) || composer;
    const vv = window.visualViewport;
    const viewportHeight = vv?.height || window.innerHeight;
    const viewportOffsetTop = vv?.offsetTop || 0;
    let bottom = 16;
    if (anchor?.isConnected && isVisibleTarget(anchor) && typeof anchor.getBoundingClientRect === 'function') {
      const rect = anchor.getBoundingClientRect();
      const overlaps = rect.top < viewportOffsetTop + viewportHeight && rect.bottom > viewportOffsetTop;
      if (overlaps) {
        // Keep the HUD above the whole composer/footer block, not just the input.
        const clearance = Math.max(0, (viewportOffsetTop + viewportHeight) - rect.top) + 14;
        bottom = Math.min(Math.max(16, clearance), Math.max(16, viewportHeight - 140));
      }
    }
    hud.style.bottom = `${bottom}px`;
  }

  function isVisibleTarget(el) {
    if (!el || el.hidden === true) return false;
    if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
    const style = window.getComputedStyle?.(el);
    if (style?.display === 'none' || style?.visibility === 'hidden' || style?.opacity === '0') return false;
    return true;
  }

  // --- Floating HUD ---
  function createHud() {
    if (document.getElementById('turtles-hud')) return;
    const hud = document.createElement('div');
    hud.id = 'turtles-hud';
    hud.innerHTML = `
      <div class="turtles-hud-header">
        <div class="turtles-hud-title">
          <span class="turtles-dot" id="turtles-dot"></span>
          <span>Turtles Terminal</span>
          <span class="turtles-badge" id="turtles-turn-badge">0/20</span>
        </div>
        <div class="turtles-hud-actions-top">
          <button id="turtles-open-panel" class="turtles-icon-btn" title="Open Side Panel">Panel</button>
          <button id="turtles-collapse-btn" class="turtles-icon-btn" title="Collapse">_</button>
        </div>
      </div>
      <div class="turtles-hud-body" id="turtles-hud-body">
        <div class="turtles-meta-row">
          <span class="turtles-label">Session:</span>
          <code class="turtles-cwd" id="turtles-session">resolving…</code>
        </div>
        <div class="turtles-meta-row">
          <span class="turtles-label">CWD:</span>
          <code class="turtles-cwd" id="turtles-cwd">not connected</code>
        </div>
        <div class="turtles-mode-group" role="group" aria-label="Execution mode">
          <button class="turtles-mode-btn" data-mode="autonomous">Autonomous</button>
          <button class="turtles-mode-btn" data-mode="manual">Approve</button>
          <button class="turtles-mode-btn" data-mode="paused">Paused</button>
        </div>
        <div class="turtles-btn-row">
          <button id="turtles-inject-prompt" class="turtles-btn turtles-btn-primary">Inject Agent Prompt</button>
          <button id="turtles-rescan-btn" class="turtles-btn">Re-scan Last Message</button>
          <button id="turtles-kill-btn" class="turtles-btn turtles-btn-danger">STOP / KILL</button>
        </div>
        <div class="turtles-manual-row">
          <input id="turtles-cmd-input" type="text" placeholder='{"cmd":"pwd"}' spellcheck="false" />
          <button id="turtles-run-json" class="turtles-btn">Run JSON</button>
        </div>
        <div class="turtles-diag-line" id="turtles-diag-line" title="Diagnostics">Scanning…</div>
        <div class="turtles-status-line" id="turtles-status-line" role="status" aria-live="polite">Checking daemon…</div>
      </div>
    `;
    document.body.appendChild(hud);

    hud.querySelector('#turtles-collapse-btn').addEventListener('click', () => {
      state.hudCollapsed = !state.hudCollapsed;
      renderHud();
      placeHud();
    });

    hud.querySelector('#turtles-open-panel').addEventListener('click', async () => {
      try {
        await sendBg({ type: 'OPEN_SIDEPANEL' });
      } catch (err) {
        setStatusLine(err.message, true);
      }
    });

    hud.querySelectorAll('.turtles-mode-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mode = btn.getAttribute('data-mode');
        const res = await sendBg({ type: 'SAVE_SETTINGS', patch: { mode } });
        applySettings(res.settings);
        renderHud();
        if (mode === 'autonomous') scheduleScan();
      });
    });

    hud.querySelector('#turtles-inject-prompt').addEventListener('click', async () => {
      try {
        await refreshStatus();
        const prompt = buildAgentSystemPrompt({
          ...(state.daemonStatus || {}),
          maxTurns: state.settings.maxTurns,
        });
        await setComposerTextAndSubmit(prompt + '\n\nTask: ', false);
        setStatusLine('Agent prompt inserted into composer. Add your task and send!');
      } catch (err) {
        setStatusLine(err.message, true);
      }
    });

    hud.querySelector('#turtles-rescan-btn').addEventListener('click', async () => {
      const msgs = getAssistantMessages();
      if (!msgs.length) {
        setStatusLine('No assistant message found on this page.', true);
        return;
      }
      state.scanBackoffMs = 0;
      clearSeenKeysFor(msgs);
      renderDiagnostics();
      try {
        await processLatestAssistantMessage();
      } catch (err) {
        noteScanFailure(err);
      }
    });

    hud.querySelector('#turtles-run-json').addEventListener('click', async () => {
      const input = /** @type {HTMLInputElement | null} */ (hud.querySelector('#turtles-cmd-input'));
      const raw = (input?.value || '').trim();
      if (!raw) {
        setStatusLine('Paste a command JSON object first.', true);
        return;
      }
      const parsed = parseCommandPayload(raw) || protocol.extractBareJsonCommands(raw)[0];
      if (!parsed) {
        setStatusLine('Invalid command JSON — needs a "cmd" field.', true);
        return;
      }
      const key = `manual-${Date.now()}`;
      const cardState = ensureInlineCard({ ...parsed, anchorEl: hud }, key);
      cardState.executionKey = parsed.idempotencyKey || key;
      await executeCard(cardState, {
        // null lets autonomous mode apply basic-read and per-session approval
        // rules; manual/paused runs keep the explicit user confirmation.
        confirmed: state.settings.mode === 'autonomous' ? null : true,
        autoSubmitResult: true,
      });
    });

    hud.querySelector('#turtles-kill-btn').addEventListener('click', async () => {
      await triggerKillSwitch();
    });

    renderHud();
  }

  function setStatusLine(text, isError = false) {
    const el = document.getElementById('turtles-status-line');
    if (!el) return;
    el.textContent = text;
    el.title = text || '';
    el.classList.toggle('turtles-error', Boolean(isError));
  }

  function renderHud() {
    const hud = document.getElementById('turtles-hud');
    if (!hud) return;
    const body = document.getElementById('turtles-hud-body');
    const collapseBtn = document.getElementById('turtles-collapse-btn');
    const dot = document.getElementById('turtles-dot');
    const sessionEl = document.getElementById('turtles-session');
    const cwdEl = document.getElementById('turtles-cwd');
    const turnBadge = document.getElementById('turtles-turn-badge');
    const killBtn = document.getElementById('turtles-kill-btn');

    if (body) body.style.display = state.hudCollapsed ? 'none' : 'flex';
    if (collapseBtn) collapseBtn.textContent = state.hudCollapsed ? '+' : '_';

    if (sessionEl) {
      sessionEl.textContent = state.sessionId || 'default';
      sessionEl.title = 'Daemon session for this chat tab';
    }

    const connected = Boolean(state.daemonStatus);
    if (dot) {
      dot.className = 'turtles-dot ' + (state.busy ? 'turtles-dot-busy' : connected ? 'turtles-dot-ok' : 'turtles-dot-err');
    }
    if (cwdEl) {
      cwdEl.textContent = state.daemonStatus?.cwd || (state.daemonError ? 'daemon offline / unpaired' : 'connecting...');
      cwdEl.title = state.daemonStatus?.cwd || state.daemonError || '';
    }
    if (turnBadge) {
      turnBadge.textContent = `${state.settings.turnCount || 0}/${state.settings.maxTurns || 20}`;
    }
    renderDiagnostics();

    hud.querySelectorAll('.turtles-mode-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-mode') === state.settings.mode);
    });

    if (killBtn) {
      killBtn.textContent = state.busy ? 'KILL PROCESS' : 'STOP / PAUSE';
    }
    placeHud();
  }

  async function triggerKillSwitch() {
    try {
      const [res] = await Promise.all([
        sendBg({ type: 'KILL_SESSION', pauseLoop: true }),
        sendBg({ type: 'ACTIVATE_EMERGENCY_STOP', reason: 'hud-kill-switch' }),
      ]);
      state.settings.mode = 'paused';
      state.busy = false;
      renderHud();
      setStatusLine(res.result?.killed
        ? 'Process killed; loop paused and emergency stop persisted.'
        : 'Loop paused and emergency stop persisted.');
    } catch (err) {
      setStatusLine(err.message, true);
    }
  }

  async function refreshStatus() {
    try {
      const [settingsRes, statusRes] = await Promise.all([
        sendBg({ type: 'GET_SETTINGS' }),
        sendBg({ type: 'CHECK_STATUS' }),
      ]);
      applySettings(settingsRes.settings);
      state.daemonStatus = statusRes.status;
      state.daemonError = null;
      state.busy = Boolean(statusRes.status?.busy);
      setStatusLine(state.busy ? 'Command running...' : 'Ready');
    } catch (err) {
      state.daemonStatus = null;
      state.daemonError = err.message;
      setStatusLine(err.message, true);
    }
    renderHud();
  }

  // --- Inline Execution Cards ---
  function ensureCardVisible(cardState) {
    const el = cardState?.el;
    if (!el?.isConnected || typeof el.getBoundingClientRect !== 'function') return;
    // Don't fight the user while they're typing in the composer.
    const active = document.activeElement;
    if (isEditableTarget(active) && adapters.findComposer(adapter, document)?.contains?.(active)) return;
    const rect = el.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewportHeight = vv?.height || window.innerHeight;
    const viewportOffsetTop = vv?.offsetTop || 0;
    const composer = adapters.findComposer(adapter, document);
    const anchor = findComposerContainer(composer) || composer;
    let bottomLimit = viewportOffsetTop + viewportHeight - 16;
    if (anchor?.isConnected && typeof anchor.getBoundingClientRect === 'function') {
      const aRect = anchor.getBoundingClientRect();
      if (aRect.top < bottomLimit) bottomLimit = Math.min(bottomLimit, aRect.top - 12);
    }
    if (rect.bottom > bottomLimit || rect.top < viewportOffsetTop) {
      try {
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      } catch {
        // Scrolling is best-effort if the card was detached during layout.
      }
    }
  }

  function ensureInlineCard(cmdObj, key) {
    if (state.cardsByKey.size >= 100) {
      const oldest = [...state.cardsByKey.values()].find((candidate) => candidate.done || !candidate.el.isConnected);
      if (oldest) {
        oldest.el.remove?.();
        state.cardsByKey.delete(oldest.key);
      }
    }
    if (state.cardsByKey.has(key)) {
      const existing = state.cardsByKey.get(key);
      if (existing.el.isConnected) {
        setTimeout(() => ensureCardVisible(existing), 50);
        return existing;
      }
      // ChatGPT re-renders message DOM; reattach the card to the new <pre>.
      if (cmdObj.preEl?.isConnected) {
        cmdObj.preEl.insertAdjacentElement('afterend', existing.el);
        setTimeout(() => ensureCardVisible(existing), 50);
        return existing;
      }
      state.cardsByKey.delete(key);
    }

    const card = document.createElement('div');
    card.className = 'turtles-exec-card';
    card.innerHTML = `
      <div class="turtles-card-header">
        <span class="turtles-card-title">Turtles Terminal</span>
        <span class="turtles-card-status">Pending</span>
      </div>
      <div class="turtles-card-cmd"><code></code></div>
      <div class="turtles-card-reason" style="display:none"></div>
      <pre class="turtles-card-output" style="display:none"></pre>
      <div class="turtles-card-actions"></div>
    `;

    card.querySelector('.turtles-card-cmd code').textContent =
      (cmdObj.cwd ? `[cwd: ${cmdObj.cwd}] ` : '') + cmdObj.cmd;
    if (cmdObj.reason) {
      const r = /** @type {HTMLElement} */ (card.querySelector('.turtles-card-reason'));
      r.style.display = 'block';
      r.textContent = cmdObj.reason;
    }

    // Fenced commands anchor after their <pre>; bare JSON commands anchor
    // after the whole assistant message.
    const anchor = cmdObj.preEl?.isConnected ? cmdObj.preEl : cmdObj.anchorEl;
    if (anchor?.isConnected) anchor.insertAdjacentElement('afterend', card);

    const cardState = {
      key,
      cmdObj,
      el: card,
      statusEl: card.querySelector('.turtles-card-status'),
      reasonEl: card.querySelector('.turtles-card-reason'),
      outputEl: card.querySelector('.turtles-card-output'),
      actionsEl: card.querySelector('.turtles-card-actions'),
      outputText: '',
      done: false,
      autoSubmitted: false,
      correlation: null,
      replyMarkdown: null,
      deliveryContext: null,
      deliveryStatus: 'not_requested',
    };
    state.cardsByKey.set(key, cardState);
    setTimeout(() => ensureCardVisible(cardState), 50);
    return cardState;
  }

  function formatReply(cardState, result) {
    const correlation = cardState.correlation
      || commandCorrelation(cardState.cmdObj, cardState.executionKey);
    return formatToolResult({ ...result, ...correlation });
  }

  function correlationError() {
    return Object.assign(
      new Error('Discarded a daemon result that does not match this command session, turn, sequence and idempotency key.'),
      { code: 'result_mismatch' },
    );
  }

  function updateCardButtons(cardState, buttons) {
    cardState.actionsEl.innerHTML = '';
    for (const btnSpec of buttons) {
      const b = document.createElement('button');
      b.className = `turtles-btn ${btnSpec.className || ''}`;
      b.textContent = btnSpec.label;
      b.addEventListener('click', btnSpec.onClick);
      cardState.actionsEl.appendChild(b);
    }
  }

  async function completeCard(cardState, result, { autoSubmitResult = true } = {}) {
    if (cardState.done) return;
    const { cmdObj, executionKey, correlation } = cardState;
    if (!resultMatchesCommand(result, correlation, executionKey, state.sessionId)) {
      throw correlationError();
    }

    if (result.status === 'confirmation_required') {
      state.busy = false;
      renderHud();
      cardState.statusEl.textContent = 'Approval Required';
      cardState.statusEl.className = 'turtles-card-status status-warn';
      cardState.outputEl.textContent += `\n[SAFETY GUARDRAIL] ${result.safety?.reason || 'Confirmation required.'}\n`;
      cardState.autoApprovalEligible = state.settings.mode === 'autonomous';
      cardState.approvalKey = approvalKeyFor(cmdObj.cmd, {
        cwd: cmdObj.cwd || state.daemonStatus?.cwd,
      });
      updateCardButtons(cardState, [
        {
          label: 'Approve & Run',
          className: 'turtles-btn-primary',
          onClick: async () => {
            if (cardState.autoApprovalEligible && cardState.approvalKey) {
              try {
                await sendBg({ type: 'APPROVE_ACTION', actionKey: cardState.approvalKey });
              } catch {
                // Approval still works for this run; persistence is best-effort.
              }
            }
            await executeCard(cardState, { confirmed: true, autoSubmitResult: true });
          },
        },
        {
          label: 'Deny',
          className: 'turtles-btn-danger',
          onClick: () => denyCard(cardState, result.safety?.reason || 'User denied high-risk command.'),
        },
      ]);
      return;
    }

    cardState.done = true;
    state.queue.markAcked(executionKey);
    state.busy = false;
    if (result.runId) state.cardsByRunId.delete(result.runId);
    if (result.cwd && state.daemonStatus) state.daemonStatus.cwd = result.cwd;

    const exitCode = result.exitCode ?? 0;
    const badgeClass = ['blocked', 'killed', 'error', 'timeout'].includes(result.status) || exitCode !== 0
      ? 'status-err'
      : 'status-ok';
    cardState.statusEl.textContent = `${result.status} (exit ${exitCode}, ${result.durationMs ?? 0}ms)`;
    cardState.statusEl.className = `turtles-card-status ${badgeClass}`;

    const combined = [result.stdout, result.stderr].filter(Boolean).join('\n');
    cardState.outputEl.textContent = `$ ${cmdObj.cmd}\n${combined || '(no output)'}`;
    cardState.actionsEl.innerHTML = '';

    const replyMarkdown = formatReply(cardState, result);
    cardState.replyMarkdown = replyMarkdown;
    updateCardButtons(cardState, [
      {
        label: 'Re-send Result to ChatGPT',
        className: 'turtles-btn-secondary',
        // Intentional receipt replay always reuses this exact validated result.
        onClick: () => deliverCardReply(cardState, false),
      },
    ]);

    const shouldAutoSend = autoSubmitResult
      && state.settings.mode !== 'paused'
      && result.status !== 'killed';
    if (shouldAutoSend && !cardState.autoSubmitted) {
      // Execution acknowledgement and result delivery are separate states.
      // Delivery failures never re-run the command or trigger automatic retries.
      cardState.autoSubmitted = true;
      cardState.deliveryContext ||= captureDeliveryContext();
      await deliverCardReply(cardState, true);
    }
    renderHud();
  }

  async function recoverCardResult(cardState) {
    if (cardState.done || !cardState.correlation?.idempotencyKey) return;
    try {
      const response = await sendBg({
        type: 'GET_EXEC_RESULT',
        ...cardState.correlation,
      });
      if (response.sessionId === state.sessionId && response.result
        && resultMatchesCommand(response.result, cardState.correlation, cardState.executionKey, state.sessionId)) {
        await completeCard(cardState, response.result, { autoSubmitResult: true });
      }
    } catch {
      // Recovery is best-effort; the normal HTTP retry path remains available.
    }
  }

  async function reconcileCard(cardState, { confirmed = false, autoSubmitResult = true } = {}) {
    if (cardState.done || cardState.executionInFlight) return;
    if (state.busy && state.activeRunId && state.cardsByRunId.get(state.activeRunId) !== cardState) {
      setStatusLine('Another command is already running in this session.', true);
      return;
    }
    cardState.executionInFlight = true;
    state.busy = true;
    renderHud();
    try {
      cardState.statusEl.textContent = 'Reconciling...';
      cardState.statusEl.className = 'turtles-card-status status-running';
      cardState.outputEl.style.display = 'block';
      cardState.outputEl.textContent += '\n[Reconciliation requested by user]';
      const { cmdObj, executionKey, correlation } = cardState;
      const response = await sendBg({
        type: 'RECONCILE_EXEC',
        command: cmdObj.cmd,
        cwd: cmdObj.cwd,
        timeoutMs: cmdObj.timeoutMs || state.daemonStatus?.defaultTimeoutMs || null,
        confirmed: Boolean(confirmed),
        executionId: cardState.executionId || executionKey,
        ...correlation,
      });
      if (response.sessionId !== state.sessionId
        || !resultMatchesCommand(response.result, correlation, executionKey, state.sessionId)) {
        throw correlationError();
      }
      await completeCard(cardState, response.result, { autoSubmitResult });
    } catch (err) {
      if (cardState.done) return;
      state.busy = false;
      renderHud();
      cardState.statusEl.textContent = 'Error';
      cardState.statusEl.className = 'turtles-card-status status-err';
      cardState.outputEl.style.display = 'block';
      cardState.outputEl.textContent += `\n[RECONCILE ERROR] ${err.message}`;
      updateCardButtons(cardState, [
        ...(err.code === 'reconciliation_required' ? [{
          label: 'Reconcile & Run',
          className: 'turtles-btn-primary',
          onClick: () => reconcileCard(cardState, { confirmed, autoSubmitResult }),
        }] : []),
        {
          label: 'Send Error to ChatGPT',
          className: 'turtles-btn-secondary',
          onClick: () => sendCardError(cardState, err),
        },
      ]);
    } finally {
      cardState.executionInFlight = false;
    }
  }

  async function executeCard(cardState, { confirmed = null, autoSubmitResult = true } = {}) {
    if (cardState.done) return;
    if (cardState.executionInFlight) return;
    if (state.busy && state.activeRunId && state.cardsByRunId.get(state.activeRunId) !== cardState) {
      setStatusLine('Another command is already running in this session.', true);
      return;
    }

    cardState.executionInFlight = true;
    try {
      const { cmdObj } = cardState;
      let effectiveConfirmed = Boolean(confirmed);
      let scopeApprovalRequired = false;
      if (confirmed === null) {
        // Autonomous mode may reuse a prior approval for this base command, or
        // skip prompts entirely for basic project reads. Any error fails closed
        // to the normal confirmation flow.
        try {
          effectiveConfirmed = await autoConfirmDecision(cmdObj);
        } catch {
          effectiveConfirmed = false;
        }
        scopeApprovalRequired = !effectiveConfirmed && isWorkspaceEscapeCommand(cmdObj.cmd, {
          cwd: cmdObj.cwd || state.daemonStatus?.cwd,
          workspaceRoot: state.daemonStatus?.workspaceRoot,
        });
      }
      const executionKey = cardState.executionKey
        || cmdObj.idempotencyKey
        || `${cardState.key}:${hashString(cmdObj.cmd)}`;
      cardState.executionKey = executionKey;
      const correlation = commandCorrelation({
        ...cmdObj,
        turnId: cmdObj.turnId || cardState.correlation?.turnId || state.currentTurnId,
      }, executionKey);
      cardState.correlation = correlation;
      cardState.deliveryContext ||= captureDeliveryContext();
      if (scopeApprovalRequired) {
        await completeCard(cardState, {
          status: 'confirmation_required',
          safety: { reason: 'Command references a path outside the configured workspace and needs explicit approval.' },
          cwd: cmdObj.cwd || state.daemonStatus?.cwd,
          sessionId: state.sessionId,
          ...correlation,
        }, { autoSubmitResult });
        return;
      }
      state.queue.markSent(executionKey);

      cardState.statusEl.textContent = 'Running...';
      cardState.statusEl.className = 'turtles-card-status status-running';
      cardState.outputEl.style.display = 'block';
      cardState.outputText = '';
      cardState.outputEl.textContent = '$ ' + cmdObj.cmd + '\n';
      state.busy = true;
      renderHud();

      updateCardButtons(cardState, [
        {
          label: 'KILL SWITCH',
          className: 'turtles-btn-danger',
          onClick: () => triggerKillSwitch(),
        },
      ]);

      try {
        const response = await sendBg({
          type: 'EXEC_COMMAND',
          command: cmdObj.cmd,
          cwd: cmdObj.cwd,
          timeoutMs: cmdObj.timeoutMs || state.daemonStatus?.defaultTimeoutMs || null,
          confirmed: effectiveConfirmed,
          executionId: cardState.executionId || executionKey,
          ...correlation,
        });
        if (response.sessionId !== state.sessionId
          || !resultMatchesCommand(response.result, correlation, executionKey, state.sessionId)) {
          throw correlationError();
        }
        await completeCard(cardState, response.result, { autoSubmitResult });
      } catch (err) {
        // A correlated WebSocket result may have completed the card while the
        // HTTP request was still unwinding. Never overwrite it with a late error.
        if (cardState.done) return;
        state.busy = false;
        renderHud();
        const nonRetryable = [
          'idempotency_conflict', 'result_mismatch', 'reconciliation_required',
          'transport_failure', 'emergency_stop', 'circuit_open',
        ].includes(err.code);
        const retryItem = nonRetryable
          ? state.queue.markRejected(executionKey, err.message)
          : state.queue.markFailed(executionKey, err.message);
        cardState.statusEl.textContent = 'Error';
        cardState.statusEl.className = 'turtles-card-status status-err';
        cardState.outputEl.style.display = 'block';
        cardState.outputEl.textContent += `\n[ERROR] ${err.message}`;
        if (retryItem?.status === 'retry') {
          const delay = Math.max(0, retryItem.nextAttemptAt - Date.now());
          cardState.outputEl.textContent += `\n[Retry ${retryItem.attempts}/${state.queue.maxRetries} in ${Math.round(delay / 1000)}s]`;
          setTimeout(() => {
            executeCard(cardState, { confirmed, autoSubmitResult }).catch(() => {
              // The retry updates the card with any terminal failure.
            });
          }, delay);
        }
        updateCardButtons(cardState, [
          ...(!nonRetryable ? [{
            label: 'Retry',
            className: 'turtles-btn-primary',
            onClick: () => executeCard(cardState, { confirmed, autoSubmitResult }),
          }] : []),
          ...(err.code === 'reconciliation_required' ? [{
            label: 'Reconcile & Run',
            className: 'turtles-btn-primary',
            onClick: () => reconcileCard(cardState, { confirmed, autoSubmitResult }),
          }] : []),
          {
            label: 'Send Error to ChatGPT',
            className: 'turtles-btn-secondary',
            onClick: () => sendCardError(cardState, err),
          },
        ]);
      }
    } finally {
      cardState.executionInFlight = false;
    }
  }

  async function denyCard(cardState, reason) {
    cardState.correlation ||= commandCorrelation({
      ...cardState.cmdObj,
      turnId: cardState.cmdObj.turnId || state.currentTurnId,
    }, cardState.executionKey);
    cardState.done = true;
    state.queue.markAcked(cardState.executionKey);
    cardState.statusEl.textContent = 'Denied';
    cardState.statusEl.className = 'turtles-card-status status-err';
    cardState.actionsEl.innerHTML = '';
    cardState.replyMarkdown = formatReply(cardState, {
      status: 'denied',
      exitCode: 1,
      cwd: state.daemonStatus?.cwd,
      stderr: `Command denied by user: ${reason}`,
    });
    cardState.deliveryContext ||= captureDeliveryContext();
    updateCardButtons(cardState, [{
      label: 'Re-send Result to ChatGPT',
      className: 'turtles-btn-secondary',
      onClick: () => deliverCardReply(cardState, false),
    }]);
    await deliverCardReply(cardState, true);
  }

  async function reportIdempotencyConflict(cardState) {
    // A conflict notice is a terminal receipt: emit it at most once per card so
    // repeated scans / re-renders cannot replay it indefinitely.
    if (cardState.conflictReported) return;
    cardState.conflictReported = true;
    state.conflictCount = (state.conflictCount || 0) + 1;
    cardState.correlation = commandCorrelation({
      ...cardState.cmdObj,
      turnId: cardState.cmdObj.turnId || state.currentTurnId,
    }, cardState.executionKey);
    cardState.done = true;
    cardState.statusEl.textContent = 'Idempotency conflict';
    cardState.statusEl.className = 'turtles-card-status status-err';
    cardState.outputEl.style.display = 'block';
    cardState.outputEl.textContent = 'This idempotency key was already claimed for different command work. Nothing was executed.';
    cardState.replyMarkdown = formatReply(cardState, {
      status: 'idempotency_conflict', exitCode: 1,
      error: 'Choose a new idempotencyKey for different command work.',
    });
    cardState.deliveryContext = captureDeliveryContext();
    updateCardButtons(cardState, [{
      label: 'Re-send Result to ChatGPT',
      className: 'turtles-btn-secondary',
      onClick: () => deliverCardReply(cardState, false),
    }]);
    // `idempotency_conflict` is a terminal, local receipt. Do NOT auto-submit
    // it back into the chat: an agent re-reading it would re-emit the same
    // `turtle-cmd`, re-conflict, and replay forever. The card stays done; the
    // user can manually Re-send if desired.
  }

  let streamRetryTimer = null;
  function scheduleStreamRetry() {
    if (state.disabledReason) return;
    if (streamRetryTimer) return;
    streamRetryTimer = setTimeout(() => {
      streamRetryTimer = null;
      processLatestAssistantMessage().catch((err) => {
        noteScanFailure(err);
      });
    }, 600);
  }

  function cancelStreamRetry() {
    if (!streamRetryTimer) return;
    clearTimeout(streamRetryTimer);
    streamRetryTimer = null;
  }

  async function processLatestAssistantMessage() {
    if (state.disabledReason) return;
    if (state.scanInFlight) {
      state.scanQueued = true;
      return;
    }
    state.scanInFlight = true;
    try {
      do {
        state.scanQueued = false;
        await scanAssistantMessagesOnce();
      } while (state.scanQueued && !state.busy && !state.disabledReason);
      noteScanSuccess();
    } finally {
      state.scanInFlight = false;
    }
  }

  async function scanAssistantMessagesOnce() {
    refreshConversationIdentity();
    if (Date.now() < state.conversationReadyAt) {
      // SPA navigation can replace the URL before historical messages finish
      // rendering. Keep marking historical messages seen throughout the
      // settling window, but never mark a message that is still streaming:
      // a `turtle-cmd` rendering now is a new command, not pre-existing
      // history, and must stay eligible to execute.
      if (!isStreamingActive()) markExistingCommandsSeen();
      scheduleScan();
      return;
    }
    if (state.busy) return;
    if (isStreamingActive()) {
      // The stop button can linger after generation ends on some chat UIs.
      // Keep polling instead of dropping this scan permanently.
      scheduleStreamRetry();
      return;
    }
    cancelStreamRetry();
    const messages = getAssistantMessages();
    if (!messages.length) return;
    renderDiagnostics();

    const lastEl = messages[messages.length - 1];
    if (isDoneMessage(lastEl)) {
      setStatusLine(`${adapter.label} signalled DONE — awaiting the next task.`);
      state.queue.endTurn();
    }

    // Scan the most recent assistant turns, newest first. Some chat UIs append
    // a short follow-up message after the command, hiding the payload one back.
    const start = Math.max(0, messages.length - 5);
    let targetCmd = null;
    let uniqueKey = null;
    let idempotencyKey = null;
    let executionRecord = null;
    let conflictClaim = false;
    for (let idx = messages.length - 1; idx >= start; idx -= 1) {
      const msgEl = messages[idx];
      const mKey = getMessageKey(msgEl, idx);
      const cmds = extractCommandsFromMessageDom(msgEl);
      for (const cmd of cmds) {
        const key = `${mKey}:${cmd.index}:${hashString(cmd.cmd)}`;
        if (state.processedKeys.has(key)) continue;
        const identity = stableBlockIdentity(msgEl, cmd, idx, messages);
        const turnId = cmd.turnId || state.currentTurnId || state.queue.currentTurnId
          || `turn-${hashString(`${state.conversationKey}:${identity.fingerprint}`)}`;
        const seq = Number.isFinite(cmd.seq)
          ? cmd.seq
          : (Number(state.seqByTurn.get(turnId)) || 0) + 1;
        let claim;
        const claimInput = {
          fingerprint: identity.fingerprint,
          idempotencyKey: identity.explicitKey || identity.fingerprint,
          workHash: commandHash(JSON.stringify([cmd.cmd, cmd.cwd || null, cmd.reason || ''])),
          turnId,
          seq,
          sessionId: state.sessionId,
          conversationKey: state.conversationKey,
          messageOrdinal: idx,
        };
        if (idx <= state.eligibleWatermark) {
          // A result injection must never make an earlier assistant message
          // newly eligible. Only a previously claimed identity may be
          // revisited, and only to recover its stored result.
          const record = await sendBg({
            type: 'EXECUTION_GET',
            executionId: identity.fingerprint,
          }).then((response) => response?.record || null).catch(() => null);
          if (record) {
            claim = {
              status: record.status === 'uncertain' ? 'uncertain' : 'duplicate',
              record,
            };
          } else {
            // Watermark is monotonic and counts rendered positions; it must
            // never silently drop a command that was never actually claimed.
            // The durable EXECUTION_CLAIM ledger is the real dedup arbiter.
            claim = await sendBg({ type: 'EXECUTION_CLAIM', input: claimInput });
          }
        } else {
          claim = await sendBg({ type: 'EXECUTION_CLAIM', input: claimInput });
        }
        if (claim.status === 'emergency_stop') {
          markProcessed(key);
          setStatusLine('Emergency stop is active. No command was claimed.', true);
          return;
        }
        if (claim.status === 'circuit_open') {
          markProcessed(key);
          setStatusLine('Circuit breaker opened after abnormal command submissions. No command was claimed.', true);
          return;
        }
        if (claim.status === 'conflict') {
          state.lastConflictKind = claim.conflictKind || null;
          targetCmd = { ...cmd, turnId, seq, idempotencyKey: identity.explicitKey || identity.fingerprint };
          uniqueKey = key;
          conflictClaim = true;
          break;
        }
        if (claim.status === 'uncertain') {
          markProcessed(key);
          setStatusLine('Command outcome is uncertain. Explicit reconciliation is required; nothing was re-executed.', true);
          continue;
        }
        if (claim.status === 'duplicate') {
          markProcessed(key);
          // Reuse the original correlation values; never allocate a new seq.
          // A refreshed page can rediscover a block whose command already
          // completed before the refresh. Recover the stored result instead
          // of submitting the command again.
          const record = claim.record || {};
          try {
            const recovered = await sendBg({
              type: 'GET_EXEC_RESULT',
              turnId: record.turnId,
              seq: record.seq,
              idempotencyKey: record.idempotencyKey,
            });
            if (recovered?.result) {
              const recoveredCmd = {
                ...cmd,
                executionId: record.executionId,
                turnId: record.turnId,
                seq: record.seq,
                idempotencyKey: record.idempotencyKey,
              };
              const recoveredCard = ensureInlineCard(recoveredCmd, key);
              recoveredCard.executionKey = record.idempotencyKey;
              recoveredCard.executionId = record.executionId;
              recoveredCard.correlation = commandCorrelation(recoveredCmd, record.idempotencyKey);
              await completeCard(recoveredCard, recovered.result, { autoSubmitResult: true });
            }
          } catch {
            // A missing or conflicting stored result must never trigger a retry.
          }
          continue;
        }
        if (claim.status !== 'claimed' || !claim.record) continue;
        executionRecord = claim.record;
        state.seqByTurn.set(executionRecord.turnId || turnId, executionRecord.seq ?? seq);
        await sendBg({
          type: 'EXECUTION_SET_WATERMARK',
          conversationKey: state.conversationKey,
          ordinal: idx,
        });
        state.eligibleWatermark = Math.max(state.eligibleWatermark, idx);
        idempotencyKey = executionRecord.idempotencyKey;
        const claimed = state.queue.claimCommandDetailed({
          ...cmd,
          executionId: executionRecord.executionId,
          turnId: executionRecord.turnId,
          seq: executionRecord.seq,
          idempotencyKey,
        });
        if (!claimed.claimed) {
          if (claimed.reason === 'idempotency_conflict') {
            targetCmd = { ...cmd, turnId: executionRecord.turnId, seq: executionRecord.seq, idempotencyKey };
            uniqueKey = key;
            conflictClaim = true;
            break;
          }
          continue;
        }
        targetCmd = {
          ...cmd,
          executionId: executionRecord.executionId,
          turnId: executionRecord.turnId,
          seq: executionRecord.seq,
          idempotencyKey,
        };
        uniqueKey = key;
        break;
      }
      if (targetCmd) break;
    }
    if (!targetCmd) return;

    const enqueued = state.queue.enqueue({ ...targetCmd, idempotencyKey });
    const cardState = ensureInlineCard({ ...targetCmd, idempotencyKey }, uniqueKey);
    cardState.executionKey = idempotencyKey;
    cardState.executionId = executionRecord?.executionId || null;
    if (conflictClaim) {
      markProcessed(uniqueKey);
      await reportIdempotencyConflict(cardState);
      return;
    }
    if (enqueued.conflict) {
      markProcessed(uniqueKey);
      cardState.statusEl.textContent = 'Idempotency conflict';
      cardState.statusEl.className = 'turtles-card-status status-err';
      cardState.outputEl.style.display = 'block';
      cardState.outputEl.textContent = 'This idempotency key was already claimed for a different command. No command was executed.';
      cardState.actionsEl.innerHTML = '';
      setStatusLine('Blocked a conflicting reuse of an idempotency key.', true);
      return;
    }

    if (state.settings.mode === 'paused') {
      cardState.statusEl.textContent = 'Paused';
      cardState.statusEl.className = 'turtles-card-status status-warn';
      updateCardButtons(cardState, [
        {
          label: 'Run Command',
          className: 'turtles-btn-primary',
          onClick: () => {
            markProcessed(uniqueKey);
            executeCard(cardState, { confirmed: false, autoSubmitResult: true });
          },
        },
        {
          label: 'Deny',
          className: 'turtles-btn-danger',
          onClick: () => {
            markProcessed(uniqueKey);
            denyCard(cardState, 'Paused by user.');
          },
        },
      ]);
      return;
    }

    if (state.settings.mode === 'manual') {
      markProcessed(uniqueKey);
      cardState.statusEl.textContent = 'Awaiting Approval';
      cardState.statusEl.className = 'turtles-card-status status-warn';
      updateCardButtons(cardState, [
        {
          label: 'Run & Send Result',
          className: 'turtles-btn-primary',
          onClick: () => executeCard(cardState, { confirmed: true, autoSubmitResult: true }),
        },
        {
          label: 'Deny',
          className: 'turtles-btn-danger',
          onClick: () => denyCard(cardState, 'User declined command.'),
        },
      ]);
      return;
    }

    // Autonomous mode
    const maxTurns = state.queue.maxTurns;
    if (!state.queue.canExecute()) {
      await sendBg({ type: 'SAVE_SETTINGS', patch: { mode: 'paused' } });
      state.settings.mode = 'paused';
      cardState.statusEl.textContent = `Max turns (${maxTurns}) reached`;
      cardState.statusEl.className = 'turtles-card-status status-warn';
      setStatusLine(`Autonomous limit (${maxTurns}) reached — paused.`, true);
      renderHud();
      updateCardButtons(cardState, [
        {
          label: 'Reset Counter & Run',
          className: 'turtles-btn-primary',
          onClick: async () => {
            await sendBg({ type: 'SAVE_SETTINGS', patch: { turnCount: 0, mode: 'autonomous' } });
            state.settings.turnCount = 0;
            state.settings.mode = 'autonomous';
            state.queue.resetTurns();
            markProcessed(uniqueKey);
            executeCard(cardState, { confirmed: null, autoSubmitResult: true });
          },
        },
      ]);
      return;
    }

    markProcessed(uniqueKey);
    state.queue.consumeTurn();
    state.currentTurnId = state.queue.currentTurnId;
    const nextTurn = state.queue.turnCount;
    state.settings.turnCount = nextTurn;
    await sendBg({ type: 'SAVE_SETTINGS', patch: { turnCount: nextTurn } });
    renderHud();

    await executeCard(cardState, { confirmed: null, autoSubmitResult: true });
  }

  let observer = null;

  function isExtensionContextInvalidated(err) {
    const msg = String(err?.message || err || '');
    return msg.includes('Extension context invalidated')
      || msg.includes('Receiving end does not exist')
      || msg.includes('The message port closed before a response was received');
  }

  function disableScanning(reason) {
    state.disabledReason = String(reason || 'Extension context unavailable.');
    if (state.scanTimer) {
      clearTimeout(state.scanTimer);
      state.scanTimer = null;
    }
    cancelStreamRetry();
    observer?.disconnect?.();
    setStatusLine(`${state.disabledReason} Refresh the page after reloading the extension.`, true);
  }

  function noteScanFailure(err) {
    const message = err?.message || String(err);
    if (isExtensionContextInvalidated(err)) {
      disableScanning('Extension connection was lost.');
      return;
    }
    state.scanBackoffMs = Math.min(Math.max(2000, (state.scanBackoffMs || 0) * 2 || 2000), 30000);
    setStatusLine(message, true);
    scheduleScan(state.scanBackoffMs);
  }

  function noteScanSuccess() {
    state.scanBackoffMs = 0;
  }

  function scheduleScan(delayMs = 750) {
    if (state.disabledReason) return;
    if (state.scanTimer) clearTimeout(state.scanTimer);
    const delay = Math.max(delayMs, state.scanBackoffMs || 0);
    state.scanTimer = setTimeout(() => {
      state.scanTimer = null;
      processLatestAssistantMessage().catch((err) => {
        noteScanFailure(err);
      });
    }, delay);
  }

  // Only mark initialised once the message listener exists. If boot fails
  // early, an on-demand re-injection from the background can recover.
  contentWindow.__turtlesContentInitialized = true;
  contentWindow.__turtlesContentBuild = CONTENT_BUILD;
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === 'SESSION_RESET') {
      if (message.sessionId && message.sessionId !== state.sessionId) return;
      state.deliveryGeneration += 1;
      state.scanBackoffMs = 0;
      state.queue.clear();
      state.processedKeys.clear();
      state.currentTurnId = null;
      for (const cardState of state.cardsByKey.values()) cardState.el.remove?.();
      state.cardsByKey.clear();
      state.cardsByRunId.clear();
      markExistingCommandsSeen();
      renderHud();
      return;
    }

    if (message?.type === 'SETTINGS_UPDATED') {
      // Session-scoped updates must not change another chat window's mode or
      // turn counter. Global updates only carry the keys they actually patch.
      if (message.sessionId && message.sessionId !== state.sessionId) return;
      const patch = message.patch || {};
      applySettings({ ...state.settings, ...patch, sessionId: state.sessionId });
      renderHud();
      if (patch.mode === 'autonomous' || (!patch.mode && state.settings.mode === 'autonomous')) {
        scheduleScan();
      }
      return;
    }

    if (message?.type === 'WS_STATUS') {
      if (message.sessionId && state.sessionId && message.sessionId !== state.sessionId) return;
      state.wsConnected = Boolean(message.connected);
      if (state.wsConnected) {
        // A fresh connection is a good moment to retry, but don't clear a
        // larger backoff completely or a flaky background can hot-loop.
        if (state.scanBackoffMs > 2000) state.scanBackoffMs = 2000;
        for (const cardState of state.cardsByKey.values()) {
          if (!cardState.done) {
            recoverCardResult(cardState).catch(() => {
              // Recovery is best-effort; the normal HTTP retry path remains available.
            });
          }
        }
        scheduleScan(200);
      }
      renderHud();
      return;
    }

    if (message?.type === 'DAEMON_EVENT' && message.event) {
      const { type, payload } = message.event;
      // Sockets are session-filtered; retain this check as defense in depth.
      if (payload?.sessionId && state.sessionId && payload.sessionId !== state.sessionId) return;
      if (type === 'hello') {
        if (payload.activeRun) {
          state.busy = true;
          state.activeRunId = payload.activeRun.runId;
          for (const cardState of state.cardsByKey.values()) {
            if (!cardState.done && resultMatchesCommand(
              payload.activeRun, cardState.correlation, cardState.executionKey, state.sessionId,
            )) state.cardsByRunId.set(payload.activeRun.runId, cardState);
          }
        }
        renderHud();
        return;
      }
      if (type === 'exec:start') {
        state.busy = true;
        state.activeRunId = payload.runId;
        for (const cardState of state.cardsByKey.values()) {
          if (!cardState.done && resultMatchesCommand(
            payload, cardState.correlation, cardState.executionKey, state.sessionId,
          )) {
            state.cardsByRunId.set(payload.runId, cardState);
          }
        }
        renderHud();
      } else if (type === 'exec:output') {
        const cardState = state.cardsByRunId.get(payload.runId);
        if (cardState) {
          cardState.outputEl.style.display = 'block';
          cardState.outputEl.textContent = (cardState.outputEl.textContent + payload.chunk).slice(-200 * 1024);
          cardState.outputEl.scrollTop = cardState.outputEl.scrollHeight;
        }
      } else if (type === 'exec:end' || type === 'exec:kill') {
        // A late event from an older run must not clear a newer run's busy state.
        if (!state.activeRunId || payload.runId === state.activeRunId) {
          state.busy = false;
          state.activeRunId = null;
        }
        if (payload?.cwd && state.daemonStatus) state.daemonStatus.cwd = payload.cwd;
        if (type === 'exec:end') {
          const cardState = state.cardsByRunId.get(payload.runId)
            || [...state.cardsByKey.values()].find((candidate) => !candidate.done
              && resultMatchesCommand(payload, candidate.correlation, candidate.executionKey, state.sessionId));
          if (cardState && resultMatchesCommand(
            payload, cardState.correlation, cardState.executionKey, state.sessionId,
          )) {
            state.cardsByRunId.set(payload.runId, cardState);
            completeCard(cardState, payload, { autoSubmitResult: true }).catch((err) => {
              if (!cardState.done) setStatusLine(err.message, true);
            });
          }
        } else {
          const cardState = state.cardsByRunId.get(payload.runId)
            || [...state.cardsByKey.values()].find((candidate) => !candidate.done
              && resultMatchesCommand(payload, candidate.correlation, candidate.executionKey, state.sessionId));
          if (cardState) setTimeout(() => recoverCardResult(cardState), 100);
        }
        renderHud();
        // A run finished; if commands were queued or a scan was deferred, resume.
        scheduleScan(200);
      }
      return;
    }

    if (message?.type === 'SUBMIT_COMPOSER_TEXT') {
      setComposerTextAndSubmit(message.text, message.autoSubmit !== false)
        .then((res) => sendResponse({ ok: true, ...res }))
        .catch((err) => sendResponse({ ok: false, error: err.message }));
      return true;
    }
  });

  // Boot sequence
  try {
    const sessionRes = await sendBg({ type: 'GET_SESSION_ID' });
    state.sessionId = sessionRes.sessionId || 'default';
  } catch {
    // Older background builds do not expose GET_SESSION_ID; keep the legacy
    // shared session rather than blocking the chat page.
    state.sessionId = 'default';
  }
  await loadEligibleWatermark();
  markExistingCommandsSeen();
  createHud();
  await refreshStatus();

  observer = new MutationObserver((mutations) => {
    // Avoid feedback loops: our own HUD/card updates should not trigger scans.
    const relevant = mutations.some((m) => {
      const nodes = [m.target, ...(m.addedNodes || []), ...(m.removedNodes || [])];
      return nodes.some((n) => {
        const el = n?.nodeType === 1 ? /** @type {Element} */ (n) : n?.parentElement;
        if (!el) return false;
        if (el.closest?.('#turtles-hud') || el.closest?.('.turtles-exec-card')) return false;
        return true;
      });
    });
    if (relevant) scheduleScan();
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  // Catch a reply that finished while the content script was still booting.
  scheduleScan();

  // Safety net: chat sites frequently mutate DOM without observable changes to
  // the message container. A slow poll guarantees a stalled command is picked
  // up; processedKeys prevents any command from running twice.
  window.addEventListener('popstate', () => {
    refreshConversationIdentity();
    scheduleScan(150);
  });
  window.addEventListener('resize', placeHud);
  window.visualViewport?.addEventListener?.('resize', placeHud);
  window.visualViewport?.addEventListener?.('scroll', placeHud);
  document.addEventListener?.('focusin', (e) => {
    if (isEditableTarget(e.target)) placeHud();
  }, true);
  setInterval(() => {
    refreshConversationIdentity();
    placeHud();
    if (state.busy) return;
    processLatestAssistantMessage().catch(() => {
      // Polling is a safety net; the next interval will scan again.
    });
  }, 2000);
})();
