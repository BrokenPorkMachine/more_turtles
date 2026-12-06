# 🐢 Turtles — Local Terminal Agent Bridge

A **Chrome Extension + local Node.js daemon** that lets a chat model perform real agentic work inside your terminal — no API keys, no tunnels, no cloud-side infrastructure. Works with ChatGPT, Claude, Gemini, and local models (Ollama / LM Studio).

```
chatgpt.com ←── Chrome Extension (content.js) ───→ background.js ←─→ Daemon (localhost:47391)
                                                                             ↓
                                                                       Your Terminal
```

## Features

| Feature | Detail |
|---|---|
| **Autonomous loop** | The extension watches ChatGPT output, extracts `turtle-cmd` blocks, runs them, and auto-injects the result back as the next message |
| **Three execution modes** | **Autonomous** (safeguarded, with once-per-session approvals), **Manual Approval**, and **Paused** — switchable from the floating HUD or Side Panel |
| **Turn counter** | Caps the autonomous loop (default 20 turns) to prevent run-away agents |
| **Safety guardrails** | A layered blocklist (rm -rf /, mkfs, dd to block device, fork bombs…) + a confirmation tier for privilege escalation, recursive rm, remote pipe installs, force pushes, etc. |
| **KILL SWITCH** | One-click button in the HUD, Side Panel, or popup kills the running process group, pauses the loop, and persists an emergency stop that blocks new claims across refreshes and restarts |
| **Persistent cwd** | Shell `cd` changes persist across command steps in the same session |
| **Parallel chat sessions** | Each chat tab/window gets its own daemon session (cwd, history and busy state), so independent chats run concurrently; live events are filtered back to the originating tab |
| **Live WebSocket stream** | The Side Panel shows real-time streaming terminal output |
| **Workspace root** | Optionally set a canonical default/working-directory boundary — cwd and obvious path-operand escapes require confirmation (not an OS filesystem sandbox) |
| **Secret redaction** | Private keys, AWS/GitHub/OpenAI/Slack tokens, JWTs and secret assignments are stripped from output before it is sent to the chat |
| **Checkpoints + rollback** | A bounded local snapshot is taken before each command; restore files with one confirmed API call |
| **Append-only audit log** | JSONL record of commands, safety decisions, redactions, output hashes, kills and rollbacks |
| **Structured protocol v2** | Turn IDs, sequence numbers, idempotency keys, explicit DONE handshake and exponential-backoff retries |
| **Multi-chat adapters** | DOM adapters for ChatGPT, Claude and Gemini; HTTP adapters for Ollama and LM Studio |
| **MCP server** | The same guarded executor is available to Claude Desktop, Cursor, VS Code and other MCP clients over stdio |
| **Zero dependencies** | The daemon uses only Node.js built-ins (no npm install needed) |

> Session isolation applies to daemon cwd, history, busy state, live output, execution mode and the turn counter. Only `maxTurns` remains a shared extension-wide policy.

---

## Quick Start

### 1 — Start the daemon

```bash
# From this repo root
node daemon/src/cli.js

# Or restrict to a workspace (flags outside it to 'confirm')
node daemon/src/cli.js --workspace ~/my-project

# Change port
node daemon/src/cli.js --port 47391

# Rotate to a fresh token
node daemon/src/cli.js --rotate-token

# Disable automatic per-command snapshots (on by default)
node daemon/src/cli.js --no-checkpoints

# Override trust storage locations
node daemon/src/cli.js --audit-log ~/.turtles-agent/audit.jsonl --checkpoint-dir ~/.turtles-agent/checkpoints

# Move durable terminal results, or disable persistence for this run
node daemon/src/cli.js --result-store ~/.turtles-agent/results.json
node daemon/src/cli.js --no-result-store
```

The daemon prints a **Pairing Token** on startup:

```
============================================================
  Turtles Terminal Daemon running
  Endpoint : http://127.0.0.1:47391
  WebSocket: ws://127.0.0.1:47391/ws
  Workspace: (unrestricted)
============================================================
  Pairing Token (paste into Chrome Extension):
  a3f8c7...
============================================================
```

The token is automatically saved to `~/.turtles-agent/config.json` between runs.

### 2 — Load the Chrome Extension

1. Open **chrome://extensions** (or Edge: **edge://extensions**)
2. Enable **Developer mode** (toggle top-right)
3. Click **Load unpacked** → select the **`extension/`** folder in this repo
4. (Optional) Install native-host auto-start. Node.js 20+ is required.

   **macOS / Linux**

   ```bash
   ./install/install.sh --extension-id <id>
   # Preview generated launchd/systemd files without writing them:
   ./install/install.sh --extension-id <id> --dry-run
   ```

   **Windows (PowerShell)**

   ```powershell
   .\install\install.ps1 -ExtensionId <id>
   # Preview mutations without applying them:
   .\install\install.ps1 -ExtensionId <id> -WhatIf
   ```

   The extension ID is optional. Without it, native messaging has no allowed extension origins; use manual token pairing instead. Both installers validate generated manifests before registration and install wrappers outside the repository.

### 3 — Pair the Extension

- Click the **Turtles** icon in your toolbar → paste the token → **Connect**
- Or open the **Side Panel** (Panel button) for the full control surface

### 4 — Start a chat

Open **[chatgpt.com](https://chatgpt.com)**, **[claude.ai](https://claude.ai)** or **[gemini.google.com](https://gemini.google.com)** — a floating Turtles HUD appears bottom-right.

Click **Inject Agent Prompt** (or use the Side Panel's "Start Agent" with your task) to wire the chat with the agent system prompt, then describe your task.

> If you see **"Receiving end does not exist"** when launching a task, the chat tab was opened before the extension was loaded. Reload the extension on `chrome://extensions`, then refresh the chat tab. The background worker also tries to self-heal by injecting the content script on demand — if injection is blocked, that message tells you to refresh the tab.

> If a reply is already on screen (for example you reloaded the extension after the model responded), Turtles deliberately treats it as already seen. Click **Re-scan Last Message** in the HUD to process it.

Commands are claimed by a durable execution identity bound to the originating conversation, assistant message ordinal, command-block index, command payload, and explicit correlation fields (`turnId`, `seq`, `idempotencyKey` when supplied). Chat-site message attributes and re-renders do not change that identity, while two intentionally issued identical commands in different assistant turns remain distinct. The claim is persisted in extension storage before `EXEC_COMMAND` is sent and again in the daemon's execution ledger before the subprocess starts. If an outcome cannot be established, the identity becomes `uncertain`; no automatic retry is attempted. If a result ever needs to be posted again, use the card's **Re-send Result to ChatGPT** button.

The HUD shows a live diagnostic line (`site · messages · commands · streaming · session · mode · dispatched · dupes blocked`). Detection uses a debounced MutationObserver plus a 2-second safety poll; if a chat site leaves its "stop generating" button visible after completion, the scan retries every 600 ms instead of giving up. If automatic detection still isn't picking up a reply, paste the command JSON into the **Run JSON** field in the HUD to execute it directly — this bypasses chat DOM detection entirely and still applies all daemon safety checks.

### Automatic loop not firing

1. Reload the extension on `chrome://extensions` after updating it, then refresh the ChatGPT tab. Content scripts already running in old tabs keep their previous code until refresh.
2. Clear the chat composer before retrying; automatic result delivery intentionally refuses to overwrite a draft.
3. Confirm the HUD mode is **autonomous**. The diagnostic line should show `messages` greater than zero and `commands` at least one after the reply finishes.
4. Click **Re-scan Last Message** if the reply was already on screen when the content script started.
5. If **Run JSON** executes but DOM detection does not, the daemon/token path is working and the HUD counters identify whether message selectors or code-block extraction need attention.

### Parallel chat windows

Each chat tab gets a daemon session named `tab-<chromeTabId>`. The HUD and Side Panel show that session ID; cwd, history, busy state, mode and turn count are tracked separately. Commands from two chat windows run concurrently, and each window's inline cards only receive its own live output.

The popup and Side Panel follow the active tab rather than caching one session ID: they re-resolve the session before every daemon request and refresh when the active chat tab changes. Status, mode changes, kill/reset and manual commands therefore apply to the tab you are currently viewing. WebSocket status and live events are filtered by `sessionId`, so one tab never paints another tab's connection state. An explicit `sessionId` in a direct API request always wins.

The WebSocket connection is also per session: the daemon filters events by the `sessionId` supplied in the upgrade URL, so one busy chat cannot delay another chat's stream. Reconnects are per session. Ordinary daemon HTTP calls time out after 10 seconds; execution calls allow the daemon-reported command timeout (up to 600 seconds) plus 5 seconds of transport grace. Terminal results remain retrievable by session and idempotency key for recovery.

### Dispatch chain (for debugging)

1. Assistant reply → `[data-message-author-role="assistant"]` node on the chat page
2. `extension/content.js` MutationObserver → `scheduleScan()` (750 ms debounce) → `processLatestAssistantMessage()`
3. `extension/shared/adapters.js` checks streaming state, then `extractCommandsFromMessageDom()` scans `<pre>/<code>` blocks, language hints, v2 envelopes and bare JSON
4. `content.js` sends `EXEC_COMMAND` to `extension/background.js`, which calls `POST /api/exec` on `127.0.0.1:47391`
5. Daemon applies safety rules, redaction and checkpoints, then returns the result
6. `formatToolResult()` is written into the chat composer and submitted; loop repeats until DONE or the turn cap

---

## How ChatGPT Issues Commands

The parser also accepts **bare legacy command JSON** (no fence) when the entire assistant reply is one command object with a non-empty `reason` — useful when the model ignores the fencing instruction. A whole-message `turtles-v2` envelope is also accepted. JSON embedded in prose, multiple bare objects, cwd-only payloads and untagged `json` fences in raw markdown/local-model output are never executed automatically. The preferred format is still the explicit fenced block below, since it is unambiguous:

````
```turtle-cmd
{"cmd": "npm test", "reason": "run the test suite"}
```
````

The extension detects the block, runs it via the daemon, and automatically posts the result back:

````
```turtle-result
status: completed
exit_code: 0
cwd: /Users/you/project
duration_ms: 1842
--- stdout ---
✔ 30 tests pass
```
````

ChatGPT reads the result and decides the next step — this loop continues up to the configured turn limit.

### Optional `turtle-cmd` fields

| Field | Type | Description |
|---|---|---|
| `cmd` | `string` (required) | Shell command to run |
| `reason` | `string` (required by the agent prompt) | Human-readable explanation (shown in the inline card); also lets JSON blocks without a language label be recognised as Turtles commands |
| `cwd` | `string` | Relative or absolute working directory for this command |
| `timeoutMs` | `number` | Per-command timeout in ms (default 60 000, max 600 000) |
| `turnId` | `string` | Stable ID for the current task; echoed back in every result |
| `seq` | `number` | Step number within the turn; echoed back in every result |
| `idempotencyKey` | `string` | Unique step key — a retry with the same key returns the original result instead of re-running the command |

### Structured protocol v2

For clients that want an explicit envelope, emit a `turtles-v2` block. The extension and local-model adapters decode it into exactly the same command shape:

````
```turtles-v2
{"v":2,"type":"cmd","id":"step-3","turnId":"turn-1","seq":3,"payload":{"cmd":"npm test","reason":"run tests"}}
```
````

When the task is complete, emit a DONE signal so the loop stops immediately instead of waiting for the turn cap:

````
```turtle-done
{"ok": true, "summary": "Tests pass and build succeeds"}
```
````

Transient failures are retried with exponential backoff (up to 2 retries by default); the idempotency key guarantees a retry never runs the command twice.

---

## Safety Layers

### Blocked (never run)

- `rm -rf /`, `rm -rf ~/`, `rm -rf /*`
- `mkfs.*` (filesystem format)
- `dd … of=/dev/disk*` (raw disk write)
- Redirect `>` to block device
- Shell fork bomb `:(){ :|:& };:`
- `chmod/chown -R … /` (recursive on root)
- `shutdown`, `reboot`, `halt`, `poweroff`, `init 0/6` (including absolute paths such as `/sbin/shutdown`)
- Windows `format`, `diskpart`, and forced recursive deletion of a drive/UNC root

### Confirm required (approval card; in autonomous mode remembered once per session per base action)

- `sudo`, `doas`, `su`
- `rm -r*` (recursive rm on any path)
- `curl … | bash` / `wget … | sh`
- `git push --force`, `git reset --hard`, `git clean -f`
- `npm publish`
- `kill -9 -1`, `pkill -9`, `killall -9`
- Access to `~/.ssh`, `/etc/`, `/System/`, `/Library/Launch`
- `osascript`, `launchctl`
- Working directory outside `--workspace` root, plus obvious command path operands that escape it
- Windows recursive deletion, registry/service/shadow/boot changes and forced process termination

Validation is syntax-aware: quoted data, comments and escaped separators are not treated as executed commands, while quoted command names, shell/interpreter arguments, `find -exec` payloads, here-document bodies and dynamic expansions are still validated or fail closed. Security-critical quoted arguments (for example `dd "of=/dev/disk0"`, quoted `/dev` redirection targets or `npm "publish"`) remain visible to the relevant rules without making printed text look executable. Blocked and confirmation results include a `source` field (`line`, `column`, `offset`, `length`, `text`) and append the location to `reason` for UI and audit diagnostics.

> **In autonomous mode** basic read-only commands inside the project scope (`ls`, `cat`, `git status`, `find` without `-exec`/`-delete`, etc.) run without a prompt. Other confirmation-required actions show an Approve / Deny card. A remembered approval is bound to the exact canonical command arguments and cwd, so approving one `rm` target, privileged argv, remote URL or git branch does not authorize another. Approvals are scoped per chat tab and cleared by **Reset Session**. Blocked commands stay blocked even if an action was previously approved.
>
> **In manual mode** every command shows an Approve / Deny card.

---

## REST API (daemon)

All routes except `/health` require `Authorization: Bearer <token>`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | Liveness check (no auth) |
| `GET` | `/api/status?sessionId=…` | Session status, cwd, busy flag, audit/result-store health |
| `POST` | `/api/exec` | Run a command |
| `POST` | `/api/exec/reconcile` | Retry an `uncertain` execution only with `authorizeUncertain: true` |
| `GET` | `/api/exec/result?sessionId=…&idempotencyKey=…` | Retrieve a retained terminal result (`404` while absent/not ready) |
| `POST` | `/api/kill` | Kill running command + optionally pause loop |
| `POST` | `/api/session/reset` | Reset session cwd and history |
| `DELETE` | `/api/session?sessionId=…` | Delete an idle session (`409` while busy) |
| `GET` | `/api/history?sessionId=…` | Command history for session |
| `GET` | `/api/audit?sessionId=…&limit=…` | Recent append-only audit entries |
| `GET` | `/api/checkpoints?sessionId=…` | Available checkpoints |
| `POST` | `/api/rollback` | Restore a checkpoint (`confirmation: true` required in body as `confirmed`) |
| `WS` | `/ws?token=…&sessionId=…` | Real-time event stream |

### POST /api/exec body

```json
{
  "command": "npm test",
  "sessionId": "default",
  "cwd": null,
  "timeoutMs": 60000,
  "confirmed": false,
  "turnId": "turn-1",
  "seq": 3,
  "idempotencyKey": "step-3"
}
```

Results include `redaction`, `checkpointId`, `turnId`, `seq`, `idempotencyKey` and `executionId` so the chat UI can correlate output with the exact step. Idempotency is scoped to the daemon's result store, session, canonical cwd, turn and sequence. Concurrent retries share one execution; reusing a key for different work returns `409 idempotency_conflict` and never returns the old result. The separate execution ledger persists claim/running/completed/uncertain state before the subprocess starts. An uncertain identity returns `409 reconciliation_required` from `/api/exec`; `/api/exec/reconcile` requires explicit `authorizeUncertain: true` and retrieves the stored result rather than automatically re-running the command. Completed results are retained for 5 minutes by default and are persisted locally, so recovery and idempotent replay still work after a daemon restart. Use `--no-result-store` to keep results in memory only.

### WebSocket events

| Event | Payload |
|---|---|
| `hello` | Initial status on connect |
| `exec:start` | `{ sessionId, runId, command, cwd, startedAt }` |
| `exec:output` | `{ sessionId, runId, stream: 'stdout'|'stderr', chunk }` |
| `exec:end` | Full result object (includes `sessionId`) |
| `exec:kill` | Kill confirmation (includes `sessionId`) |
| `session:reset` | `{ sessionId, cwd }` |

The extension names chat-tab sessions `tab-<chromeTabId>` and opens one filtered WebSocket per session. Direct clients may omit `sessionId` on the upgrade to receive every event, or set it to `all`/`*`; clients with a concrete `sessionId` receive only that session's events. Direct clients can send `{"type":"kill","sessionId":"default"}` to trigger a kill-switch from the WebSocket. Idempotency keys are scoped per session, so two windows cannot replay or suppress each other's results.

---

## Trust Features

### Secret redaction

Every result passes through `daemon/src/redaction.js` before it is stored or returned. It catches:

- PEM private keys (`-----BEGIN … PRIVATE KEY----- … -----END …-----`)
- AWS access keys (`AKIA…` / `ASIA…`)
- GitHub tokens (`ghp_…`, `github_pat_…`)
- OpenAI keys (`sk-…`), Slack tokens (`xox…`), JWTs and `Bearer …` headers
- `KEY=`, `TOKEN=`, `PASSWORD=` style assignments

The result object reports `redaction: { redacted: true, kinds: [...] }` and `formatToolResult` includes a `redacted:` line so the model knows values were hidden.

### Checkpoints and rollback

Before each non-blocked command the daemon snapshots the workspace root (or the command's cwd) into `~/.turtles-agent/checkpoints/`. Snapshots are bounded to 25 MB per checkpoint, 2 MB per file and 10 published checkpoints by default, and exclude `.git`, `node_modules`, build output and the checkpoint directory itself. Incomplete snapshots are staged privately and published atomically.

```bash
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:47391/api/checkpoints
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"checkpointId":"<id>","confirmed":true}' \
  http://127.0.0.1:47391/api/rollback
```

Rollback refuses to restore paths outside the canonical target base, enforces checkpoint session ownership, rejects unclassified symlinks, preflights every source/target, and stages reversible backups before mutation. It also refuses to run while the owning session is busy and requires `confirmed: true`. Disable snapshots with `--no-checkpoints`. Note that snapshots contain raw file contents (stored locally only) — exclude sensitive directories from your workspace root, or point `--checkpoint-dir` at a protected location.

### Durable terminal results

Completed, already-redacted results are stored in `~/.turtles-agent/results.json` with owner-only permissions and atomic replacement. The store keeps at most 500 entries and 25 MB, evicts the oldest results first, and honors the same five-minute retention window. Persistence is fail-open: a disk error never turns completed terminal work into an error, the result remains replayable in memory, and failures are exposed as `resultStore` health (`failures`, `lastError`, `lastFailureAt`) in `/api/status` and surfaced in the extension UI. The file contains terminal output (not raw audit metadata), so protect it like other local workspace data. Disable it with `--no-result-store`; MCP handlers remain in-memory only.

### Audit log

`~/.turtles-agent/audit.jsonl` records one JSON object per line: timestamp, session/run IDs, command, cwd, status, safety decision, redaction kinds, checkpoint ID, turn/sequence IDs and a SHA-256 hash of the returned (redacted) output. Raw output is never written to disk. Kills, resets and rollbacks are recorded too. The active segment rotates near 10 MB with one previous segment retained. Query it via `/api/audit`, the MCP `audit` tool, or read the files directly. Audit writes remain fail-open so a disk problem cannot stop terminal work, but failures are counted and logged; `/api/status` exposes the current `audit` health (`failures`, `lastError`, `lastFailureAt`), and the Side Panel/popup surface failure counts.

---

## MCP Server Mode

Expose the same guarded executor to any MCP client over newline-delimited JSON-RPC 2.0 on stdio:

```bash
node daemon/src/mcp.js
```

Register it with Claude Desktop / Cursor / OpenCode using a command like:

```json
{
  "mcpServers": {
    "turtles": {
      "command": "node",
      "args": ["/absolute/path/to/turtles/daemon/src/mcp.js"]
    }
  }
}
```

Tools: `exec`, `status`, `kill`, `reset`, `history`, `audit`, `checkpoints`, `rollback`. All Turtles safety rules, redaction, checkpoints and idempotency apply to MCP calls as well. MCP result deduplication is process-local and does not use the daemon's persistent result store. MCP `exec` cannot self-confirm guarded actions: confirmation-tier commands return `confirmation_required` until run through the trusted extension UI. The `rollback` tool is discoverable but deliberately refuses model-controlled confirmation; perform rollback through a trusted operator/API client.

---

## Chat Adapters

`extension/shared/adapters.js` provides DOM adapters for **ChatGPT**, **Claude** and **Gemini** (message detection, composer writing and submit-button selection), plus HTTP adapters for **Ollama** and **LM Studio**.

The proposed [Turtles Adaptive Compatibility Protocol](./ADAPTIVE_COMPATIBILITY_PROTOCOL.md) describes local-first UI drift detection, bounded adapter repair, optional token-limited model proposals, candidate validation, canary, and rollback. It is a design proposal only; the adaptive repair engine and remote API hook are not implemented yet.

ChatGPT changed its DOM: many replies no longer carry `data-message-author-role="assistant"`. The adapter also recognises `[data-conversation-role="assistant"]`, `[data-markdown-text-style="assistant-message"]`, `li[data-message-role="assistant"]`, assistant search-unit keys and screen-reader turn labels, climbing to the turn container via `[data-chatgpt-search-unit-key]` / `[data-chatgpt-selection-message-id]` / `article`. Current CodeMirror 6 code blocks are reconstructed from `.cm-content[data-language]` and `.cm-line` nodes, while older `<pre><code>` blocks remain supported. Composer writing supports role-textbox editors and dispatches composed input events; sending recognises current submit buttons as well as legacy test IDs and falls back to one native form submission for ProseMirror composers. Streaming is detected with `[data-is-streaming="true"]`, `[aria-busy="true"]` and the stream-active CSS class, in addition to the stop button. If a future ChatGPT change breaks these, the HUD's `messages: 0` counter identifies the selector stage immediately.

```js
import {
  createLocalModelClient,
  runLocalTurn,
} from './extension/shared/adapters.js';

const client = createLocalModelClient({
  provider: 'ollama',              // or 'lmstudio'
  baseUrl: 'http://127.0.0.1:11434',
  model: 'llama3',
  systemPrompt: buildAgentSystemPrompt({ cwd: process.cwd(), platform: process.platform }),
});

await runLocalTurn(client, 'Refactor the parser and run the tests', {
  execute: (cmd, meta) => fetch('http://127.0.0.1:47391/api/exec', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ ...cmd, ...meta }),
  }).then((r) => r.json()),
});
```

The loop stops on a `turtle-done` signal, on a response without commands, or at `maxTurns`. Each command counts toward the budget, repeated idempotent steps are replayed rather than re-executed, and missing keys are generated from turn/sequence/command identity.

---

## Project Layout

```
turtles/
├── daemon/
│   ├── src/
│   │   ├── cli.js          — Daemon CLI entrypoint
│   │   ├── config.js       — Token/config persistence
│   │   ├── executor.js     — Shell execution, cwd tracking, kill switch
│   │   ├── idempotency.js  — Correlated in-flight deduplication + durable result store
│   │   ├── safety.js       — Blocklist + confirmation rules
│   │   ├── redaction.js    — Secret detection + stripping
│   │   ├── audit.js        — Append-only JSONL audit log
│   │   ├── checkpoints.js  — Snapshot + rollback manager
│   │   ├── mcp.js          — MCP stdio server
│   │   ├── server.js       — HTTP + WebSocket daemon server
│   │   └── ws.js           — Pure Node.js RFC 6455 WebSocket hub
│   └── test/               — Daemon unit + integration tests
├── extension/
│   ├── manifest.json       — Chrome Manifest V3
│   ├── background.js       — Service worker: API proxy, WS relay, settings
│   ├── content.js          — Chat page: DOM observer, inline cards, HUD
│   ├── content.css         — Floating HUD + inline card styles
│   ├── popup.* / sidepanel.* — Popup and Side Panel UI
│   ├── native-host/        — Native Messaging host + manifest template
│   ├── shared/
│   │   ├── protocol.js     — Prompt builder, command parser, result formatter
│   │   ├── envelope.js     — Structured v2 envelopes + DONE signal
│   │   ├── queue.js        — Idempotency, retries, turn budget
│   │   └── adapters.js     — ChatGPT/Claude/Gemini/Ollama/LM Studio adapters
│   └── test/               — Extension regression tests
└── install/
    ├── install.sh          — macOS/Linux native host + launchd/systemd setup
    └── install.ps1         — Windows native host + Task Scheduler setup
```

---

## Running Tests

The runtime supports Node 20+. The pinned ESLint development tool requires Node 20.19+ (or 22.13+/24+) for `lint`, `typecheck`, and `check`; CI uses compatible versions.

```bash
# Install exact-pinned development tooling (runtime remains dependency-free)
npm ci --ignore-scripts

# All unit + integration tests (daemon + extension + installers)
npm test

# Static checks and the full local release gate
npm run lint
npm run typecheck
npm run check

# Individual groups
npm run test:daemon
npm run test:ext
npm run test:install

# Live daemon smoke check (requires a running --no-checkpoints daemon + config.json)
npm run test:smoke
```

The test enumerator works on Node 20 and Windows without shell glob expansion. The smoke check starts two short commands in different sessions at once, verifies actual overlap and correlation, and deletes its idle sessions. Start its daemon with `--no-checkpoints` so it cannot create or prune real checkpoints.

### Known limitations

- The shell safety lexer is conservative, not a full shell parser. Dynamic command names, brace expansion, heredoc bodies and non-shell inline interpreters fail closed. Use literal executable names (`node`, `npm`, `go`, `env node`, or absolute paths); `"$RUNNER"` and `$(command -v ...)` as executable names remain blocked.
- `--workspace` is a canonical cwd/confirmation boundary, not an OS sandbox. The extension prompts for obvious path-operand escapes, but commands can still access any path the daemon user can access after explicit approval.
- Execution remains a synchronous HTTP request with a command-sized timeout, not a durable job queue. Completed results survive daemon restarts, but a content-script reload loses pending card state and a daemon crash can still lose in-flight work.
- Checkpoint rollback is preflighted and reversible for ordinary filesystem failures, but it is not a transaction across a machine crash; backup directories are retained if recovery itself fails.
- Windows process-tree termination uses `taskkill /T /F` rather than Job Objects. The PowerShell installer is exercised in Windows CI; full Windows daemon runtime behavior still requires host validation.
- Output redaction is bounded and fails closed by suppressing uncertain overlong content; extremely large or unusual secret encodings can require manual review.
- Extension turn budget and pending cards reset on reload. Audit, checkpoint and idempotency storage are bounded as documented; active daemon sessions are not killed merely because a chat tab closes.
- Bare JSON auto-execution is intentionally strict: it must be the whole assistant reply and include `reason`. Use an explicit `turtle-cmd` fence or the HUD's **Run JSON** field for other layouts.

---

## Configuration (`~/.turtles-agent/config.json`)

```json
{
  "token": "<auto-generated 64-hex chars>",
  "port": 47391,
  "workspaceRoot": null,
  "defaultTimeoutMs": 60000,
  "maxOutputBytes": 32768,
  "checkpointsEnabled": true,
  "maxCheckpointBytes": 26214400,
  "maxCheckpoints": 10,
  "auditLogPath": "~/.turtles-agent/audit.jsonl",
  "checkpointRoot": "~/.turtles-agent/checkpoints",
  "resultStorePath": "~/.turtles-agent/results.json",
  "maxResultStoreBytes": 26214400
}
```

Override any value at startup with CLI flags, or set `TURTLES_CONFIG_PATH` env var to use a different config file location.

---

## Security Notes

- The daemon **only listens on `127.0.0.1`** (loopback) — it is not reachable from the network.
- The bearer token uses `crypto.timingSafeEqual` to prevent timing attacks. HTTP routes require the Authorization header; query-string tokens are accepted only for WebSocket upgrades.
- The Chrome Extension only injects into `chatgpt.com`, `chat.openai.com`, `claude.ai` and `gemini.google.com`.
- CORS origin checks restrict cross-origin requests to `chrome-extension://`, those chat hosts, and localhost.
- Secrets are redacted in live WebSocket chunks, final results, command text, audit entries and checkpoint manifests before anything is broadcast or persisted.
- Rollback is confined to the checkpoint's original base; unsafe checkpoint IDs, manifest paths and symlink targets are rejected.
- Output is capped at `maxOutputBytes` with head+tail truncation to prevent memory exhaustion.
- POSIX process groups are killed via `SIGTERM` → `SIGKILL`; Windows uses `taskkill /T /F` for tree termination. Daemon/native-host/MCP shutdown terminates every session, not only `default`.
- Non-login command shells receive deterministic known toolchain PATH entries. Shell startup files (`BASH_ENV`, `ENV`, `ZDOTDIR`, zsh/fish configs) are not sourced.
# more_turtles
