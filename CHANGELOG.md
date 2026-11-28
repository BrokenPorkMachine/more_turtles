# Changelog

## Unreleased

- **Reliability gates**: added ESLint, TypeScript `checkJs`, a combined `npm run check`, macOS/Linux runtime CI, and a dedicated Windows installer job.
- **Safe smoke checks**: the default parallel smoke test now starts an isolated sandbox daemon instead of contacting the live daemon or reading real credentials.
- **Command-parser hardening**: bare JSON must be the entire assistant reply and include `reason`; prose examples, multiple bare objects, cwd-only payloads and untagged JSON fences no longer auto-execute.
- **Transport hardening**: MCP now validates request envelopes, preserves cancellation ID types, keeps notifications response-free, handles non-`Error` failures, and recovers cleanly from oversized stdio lines; WebSocket frame/close/backpressure edge cases have focused regression coverage.
- **Live ChatGPT compatibility**: added search-unit/screen-reader turn detection, CodeMirror 6 command extraction, role-textbox composer support, composed input events and current submit-button fallbacks so detection and result delivery work with the 2026 ChatGPT DOM.
- **Persistence audit fixes**: switched result keys to collision-safe session/key tuples, persisted correlation on early results, made replay independent of process-local cwd epochs, hardened token rotation, and fsynced parent directories after atomic config/result renames.
- **Visible audit health**: audit writes stay fail-open, but failures are counted, logged, and exposed through `/api/status`.
- **Restart recovery**: completed idempotent results are atomically persisted in a bounded owner-only store and can be retrieved or replayed after a daemon restart without re-executing commands. Persistence failures stay fail-open, retain in-memory replay, and appear in status health.

## 0.3.1

- **Stale-result prevention**: HTTP, MCP and extension delivery now require exact session/turn/sequence/idempotency correlation. Idempotency is daemon-instance scoped, fingerprinted by canonical cwd and session epoch, shared by in-flight retries, and rejects conflicting key reuse instead of replaying old output.
- **Long-command recovery**: execution requests use the daemon-reported command timeout plus transport grace; terminal results are retrievable by session/idempotency key; a real 10.5-second abort/recovery regression proves exactly-once side effects.
- **Delivery safety**: SPA conversation navigation invalidates old deliveries, historical commands stay unseen, drafts/new turns block automatic injection, composer operations are serialized, and explicit re-send replays only the stored validated result.
- **Safety hardening**: fixed escaped-word, keyword, brace-expansion and dynamic-interpreter validator bypasses; added Windows destructive-command rules; exact argv/cwd-bound autonomous approvals; workspace path-operand escape prompts; MCP can no longer self-confirm guarded actions.
- **Trust and lifecycle**: quoted/streamed/truncated secret redaction, atomic staged checkpoints with preflighted reversible rollback, bounded WebSocket clients, all-session shutdown, pre-spawn cleanup, canonical workspace cwd, bounded sessions/history/logs, and audit rotation.
- **Toolchain and installs**: deterministic non-login PATH discovery without sourcing startup files, Windows Node/npm/Go locations, safe installer escaping/validation, stable native wrappers, Node 20+ enforcement, and cross-platform test discovery.
- **Protocol clarity**: injected instructions explicitly make the assistant the operator and remove connector-discovery ambiguity.

## 0.3.0

- **Parallel chat sessions**: each chat tab gets a stable `tab-<id>` daemon session with its own cwd, history, busy state, mode, turn counter and live output. Multiple chat windows now run commands concurrently instead of sharing one `default` session.
- **Session-aware UI**: the HUD, popup and Side Panel display the active session; kill, reset, mode changes and manual commands are scoped to that session. The popup and Side Panel re-resolve the session on every action and refresh when the active tab changes, and WebSocket status is now scoped per session.
- **Autonomous approvals**: basic read-only commands inside the project scope run without a prompt; other guarded actions need approval once per session per base action, then are remembered until Reset Session. Blocked rules are unaffected.
- **Filtered live transport**: the daemon filters WebSocket events by `sessionId`, the extension opens one reconnecting socket per session, and event delivery no longer leaks across chat windows.
- **Safety hardening**: syntax-aware shell analysis with source locations, conservative fail-closed handling of dynamic/interpreter commands, redaction of commands, diagnostics, audit entries, checkpoint manifests and split live-output secrets, and rollback pinned to the checkpoint's original base.
- **Reliability**: per-session idempotency keys, 10-second daemon HTTP timeouts, bounded WebSocket frames/buffers, asynchronous checkpoint snapshots that no longer block other sessions, and command claims that survive DOM key churn without re-dispatching.
- **Release checks**: added `npm run test:smoke` for a live two-session daemon probe; version bumped to 0.3.0.

Upgrade note: reload the unpacked extension in `chrome://extensions` after updating. The installed launchd daemon can keep running; the daemon-side changes are picked up on its next restart, while the extension changes require a reload.
