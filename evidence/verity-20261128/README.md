# Verity evidence package — 2026-11-28

## Submission status

- The P0 mutation freeze was lifted only for the owner-approved, targeted Turtles runtime replacement described below. No browser command replay, unattended mutation, service unload/disable, MCP binary reinstall, auth change, or production destructive test was performed.
- Source and regression tests are at `a5f3e0874b8c81ec043388fa49db6ef58165092b`; the manifest resource fix and this evidence update are in the current evidence-package commit.
- Baseline commit is `8dd501585305f0efe6d6adfe994829ca54d3a5b1`.
- Two approved targeted changes were made outside the repo: the tunnel MCP wrapper gained the existing owner-only workspace socket (`ca.zensoftware.aster-bridge.tunnel` restarted), and the Turtles daemon runtime at `~/.local/share/turtles/agent/0.3.1` was replaced from the accepted source (`com.turtles.daemon` restarted). No MCP binary was rebuilt or reinstalled.
- Automatic execution was not enabled: the daemon has no autonomous loop, and browser extension mode / emergency-stop storage were not changed.
- This package is submitted for independent verification; any further runtime or browser-extension change still requires owner approval.

## Deliverables index

| File | Purpose |
| --- | --- |
| `npm-check.txt` | Full `npm run check` output: lint, typecheck, 366 tests, smoke |
| `mandatory-regression-output.txt` | Extracted output for the 16 boundary regressions, manifest guards, and smoke result |
| `turtles-rca-audit.txt` | Reproduced audit analysis of the live replay loop |
| `service-rca-evidence.txt` | Read-only probes for the three broken launchd services |
| `service-status-before.txt` | Historical pre-change service snapshot and preserved healthy PIDs |
| `service-status-after-code.txt` | First post-change service snapshot |
| `service-status-final.txt` | Final post-change service snapshot with all relevant labels |
| `live-mcp-manifest.txt` | Authenticated/unauthenticated `tools/list` probe and 23-tool hashes |
| `manifest-comparison.txt` | Live 23-tool manifest vs stale 12-tool client artifact |
| `manifest-artifacts.txt` | Hashes of stored checkpoint tool manifests |
| `binary-freshness.txt` | Installed MCP binary hash, matching candidate hash, stale `release.json` |
| `device-freshness-probe.txt` | Read-only device registry/live-status probe |
| `independent-verify.sh` | Read-only reproduction commands for this package |
| `independent-verify-output.txt` | Captured output of the read-only reproduction script |
| `runtime-version-verification.txt` | Historical pre-deployment Turtles runtime vs accepted source hashes |
| `turtles-runtime-deployment.txt` | Owner-approved runtime replacement, installed hashes, automatic-execution posture, and supervised checks |
| `tunnel-candidate-validation.txt` | Static validation of the approved wrapper candidate |
| `tunnel-deployment.txt` | Owner-approved wrapper replacement and targeted tunnel restart record |
| `tunnel-post-restart-verification.txt` | Post-restart process tree, hashes, health and service status |
| `tunnel-registration-comparison.txt` | Tunnel YAML/wrapper registration before and after the approved change |
| `tunnel-stdio-manifest.txt` | Authenticated direct stdio manifest after the approved tunnel restart |
| `workspace-tool-schemas.txt` | Workspace tool schemas used during acceptance |
| `workspace-acceptance.mjs`, `workspace-acceptance-stdio.txt`, `workspace-acceptance-http.txt` | Disposable workspace acceptance over stdio and authenticated HTTP |
| `probe-stdio-mcp.mjs`, `call-mcp.mjs` | Reproducible MCP manifest and tool-call helpers |
| `abrupt-fault-injection.txt` | Isolated `SIGKILL`, real HTTP ack-loss, and disposable conversation outputs |
| `extension/test/manifest-resources.test.js` | Regression pinning every `chrome.runtime.getURL('shared/…')` fetch to `web_accessible_resources` |

## RCA

### Turtles replay loop

The live audit at `/Users/failbr34k/.turtles-agent/audit.jsonl` contains **20 `exec` records** whose command contains `MCP PROCESS OWNERSHIP`. They share one normalized key prefix:

```text
43de519d-4e97-54d0-845e-2163fa275c58:2:assistant:N:c39d37a7
```

but each has a distinct assistant ordinal (`N=0..19`) and a distinct `runId`. Output hashes split `9` and `11`, confirming repeated subprocess execution rather than one cached result.

Root cause: the chat-site DOM message key changed after inline result injection/re-render, and the old fallback `idempotencyKey = cmd.idempotencyKey || key` allowed the same original command to acquire a new execution identity on each rediscovery. `processedKeys` and queue claims were in-memory; the persisted store only retained completed replayable results for 5 minutes and removed in-flight/error entries. Result injection therefore made an earlier assistant command eligible again.

Fix: durable `ExecutionLedger` identity bound to conversation key, message signature, message ordinal, command-block index, occurrence, command payload, cwd, `turnId`, `seq`, and explicit key where supplied. The browser claim is persisted before `EXEC_COMMAND`; the daemon claim is persisted before subprocess start. Watermarks prevent earlier assistant messages from becoming eligible after injection. Uncertain outcomes go to `uncertain` and require explicit `authorizeUncertain: true` reconciliation; no automatic retry. Emergency stop is persistent. Audit events are structured and secret-free.

### Launchd defects (diagnosed, not repaired)

- **Connector**: plist invokes `/Users/failbr34k/.aster-bridge/bin/aster-bridge-connector`, which is missing; `transport.json` is also missing. Supervisor remains running and retries with last exit `127`. Search found no authoritative replacement; config backups still point to the same missing path. The plist enables the connector even though bridge config marks it optional, so unloading/disabling needs owner approval.
- **Warhead Ready Room**: plist `WorkingDirectory`, `src/server.js`, and `ready-room.sqlite` are all missing under the `3.4.0-rc.1` release tree; launchd reports `78: EX_CONFIG`. No authoritative release/DB artifact was found.
- **Ready Room live bridge**: script exists but `/Users/failbr34k/.local/state/aster-bridge/ready-room-crew-credentials.json` is missing, producing `FileNotFoundError` and last exit `1`. Provisioning requires the missing Warhead release/DB; credentials were not hand-written.

### MCP manifest defect

The authenticated local listener on `127.0.0.1:9696` publishes **23 tools**. Unauthenticated `POST /mcp` returns `401`; authenticated returns `200`. The tunnel MCP child was pinned to an older wrapper without the workspace socket; after the owner-approved wrapper replacement and targeted tunnel restart it also returns **23 tools** over stdio. Some stored Codex/web/desktop connector artifacts still describe the older **12-tool** view and need an owner-side refresh/reconnect. Authentication was not disabled or changed, and no HTTP bearer/control-plane credential was added to the tunnel wrapper.

## Source changes and commit IDs

| Commit | Description |
| --- | --- |
| `8dd501585305f0efe6d6adfe994829ca54d3a5b1` | Baseline: `Complete reliability hardening and session activity UI` |
| `29a8b38e610b8d878282c7cd24df0951fb9c9d27` | Fix: `Harden command execution identity and reconciliation` |
| `a5f3e0874b8c81ec043388fa49db6ef58165092b` | Abrupt-failure reconciliation guards, real fault-injection regressions, and completed tunnel/workspace evidence |

Source+tests diff at `a5f3e0874b8c81ec043388fa49db6ef58165092b`: `48 files changed, 4518 insertions(+), 189 deletions(-)`.

Key changed files:

- `extension/shared/execution-ledger.js` — fingerprint v2, claims, watermark, circuit breaker, persistent emergency stop
- `extension/content.js` — stable discovery identity, duplicate stored-result replay, message eligibility watermark
- `extension/background.js` — single claim arbiter, ledger handlers, uncertainty checks, correlation
- `daemon/src/execution-ledger.js` — persisted claim/running/completed/uncertain state and explicit reconciliation
- `daemon/src/idempotency.js`, `daemon/src/server.js`, `daemon/src/config.js` — execution identity, `/api/exec/reconcile`, audit events, ledger path
- `daemon/src/execution-ledger.js` — stale `claimed`/`running` entries from another process become `uncertain` on startup
- `daemon/src/server.js`, `daemon/src/config.js` — bounded result TTL, expired-completed reconciliation guard, configurable `idempotencyTtlMs`
- `extension/background.js` — `RECONCILE_EXEC`, abort-coded uncertainty, explicit reconciliation only for uncertain identities
- `extension/shared/execution-ledger.js` — stores and clears the uncertainty reason
- `extension/test/content.test.js`, `extension/test/background.test.js`, `daemon/test/execution-reconciliation.test.js` — regressions
- `daemon/test/helpers/isolated-daemon*.mjs`, `extension/test/helpers/*`, `extension/test/recovery-integration.test.js` — isolated daemon kills, real HTTP abort, routed disposable conversation fixture
- `README.md` — operational documentation

## Test evidence

`npm run check` final result:

```text
ℹ tests 366
ℹ suites 0
ℹ pass 364
ℹ fail 0
ℹ cancelled 0
ℹ skipped 2
ℹ todo 0
ℹ duration_ms 12069.869375
Parallel smoke passed in 1148ms
```

The 2 skips are PowerShell-only tests (`PowerShell is not installed`). Baseline before the fix was 347 tests, 345 pass, 0 fail, 2 skipped.

### Mandatory and abrupt-boundary regressions

| # | Required case | Test | Result |
| --- | --- | --- | --- |
| 1 | 100x rediscovery = 1 execution | `100 rediscoveries of one block with changing DOM keys execute it once` | pass |
| 2 | Result injection executes nothing | `an injected assistant result never makes the earlier command eligible again` | pass |
| 3 | Refresh during execution | `a refresh during execution preserves identity and recovers the stored result exactly once` | pass |
| 4 | Backend disconnect/reconnect | `backend crash and reconnect replays the original identity without a second subprocess` | pass |
| 5 | Extension restart after completion | `a simulated extension restart after completion returns the stored result without executing` | pass |
| 6 | Simultaneous same identity | `simultaneous claims for one identity produce exactly one execution claim` | pass |
| 7 | Same key different command rejected | `reusing an idempotency key for different work is rejected without execution` | pass |
| 8 | Backend failure after execution before ack | `a lost acknowledgement is UNCERTAIN, never auto-retried, and requires explicit reconciliation` | pass |
| 9 | Emergency stop while pending | `emergency stop persists across restarts and blocks a pending command` | pass |
| 10 | Identical text issued twice intentionally | `identical command text issued twice as distinct authorized commands executes twice` | pass |
| 11 | Abrupt kill after durable claim | `an abrupt SIGKILL after a durable claim leaves no subprocess and requires authorization` | pass |
| 12 | Abrupt kill during subprocess | `an abrupt SIGKILL during a harmless subprocess is never automatically re-executed` | pass |
| 13 | Concurrent reconciliations on one ledger | `twelve concurrent reconciliations after restart produce one completed identity and one side effect` | pass |
| 14 | Expired completed result | `a completed identity rediscovered after the real result TTL expires never re-executes` | pass |
| 15 | Disposable fixture reload/restart | `a disposable conversation survives browser reload and extension restart with one real subprocess` | pass |
| 16 | Emergency stop at execution boundary | `emergency stop at the EXEC_COMMAND boundary prevents any daemon submission or subprocess` | pass |
| 17 | Content-script resources web-accessible | `extension scripts only fetch web-accessible resources` | pass |
| 18 | Shared ledger import declared | `content-script shared imports are all declared` | pass |

### Fault injection coverage

All fault cases below run against real daemon processes, real HTTP requests, real `chrome.storage`-shaped ledgers, and real subprocess side-effect files. No test directly assigns the status under test.

- Abrupt backend termination: each isolated daemon listens on `port: 0`, writes logs and readiness markers to files, and is killed with `SIGKILL` from the parent process. Cases 4 and 11–14 restart against the same ledger and result store.
- Durability boundaries: pre-spawn kill asserts a durable `running` claim with zero subprocess effects; before-complete kill asserts one real `printf` effect, durable retained result, then `uncertain` on restart; mid-subprocess kill asserts one partial effect and no automatic re-execution.
- TTL real time: case 14 uses a real 1-second result TTL (production default remains five minutes), waits for actual expiry, and proves automatic and explicit reconcile both return `409` while a fresh execution identity is required to execute again.
- Lost acknowledgement: case 8 uses a real `fetch` with an `AbortController` against a real daemon, then checks durable `uncertain` status, zero automatic resubmissions, unauthorized `403`, and explicit `RECONCILE_EXEC` replay with the original `runId`.
- Concurrent reconciliation: case 13 sends 12 concurrent HTTP reconciliations and asserts 12 successful replays of one `runId`, one side effect, and one `exec` audit record.
- Disposable conversation: case 15 serves a transcript over loopback HTTP, renders it through the production DOM extractor, routes background messages through the real handler, and asserts one subprocess across initial dispatch, browser reload with rotated DOM keys, and extension restart with shared storage.
- Execution boundary: case 16 persists an emergency stop, then proves no daemon submission, no subprocess, and no claim mutation at `EXEC_COMMAND`.

## Service status before/after

Healthy services preserved: gateway `885`, MCP supervisor `35633` / listener child `35635`, ready-room-fabric `873`, mac-agent `892`, spark-tunnel `874`. Listeners `127.0.0.1:9696` and `127.0.0.1:8848` remain up.

Two targeted service changes were made after owner approval: `launchctl kickstart -k gui/501/ca.zensoftware.aster-bridge.tunnel` (tunnel PID `4439` → `52307`, MCP child `52312`, `codex app-server` child `52313`; `/healthz` `live`, `/readyz` `ready`) and `launchctl kickstart -k gui/501/com.turtles.daemon` (daemon PID `856` → `58868`, no active run, zero audit/result/ledger failures).

Broken services remained in their pre-existing broken state; no repair was attempted because authoritative artifacts are missing: connector last exit `127`, Warhead `78: EX_CONFIG`, live bridge last exit `1`. The connector supervisor PID changes because launchd relaunches it; its failure code remains `127`.

## Authenticated manifest comparison

- Local live endpoint: unauthenticated `401`, authenticated `200`, **23 tools**.
- Live names SHA-256: `b9b36ba271892bcc9b30ae110dafcde6109a1e1007961549abbfcccb18da0bff`
- Live raw `tools/list` JSON SHA-256: `fdddd0f3287f2d3381d66667d83871416d89b5eb8fcc50c83e25839514571190`
- Stale stored Codex/web/desktop client artifact: **12 tools**, names SHA-256 `eb1c3b6b271892bcc9b30ae110dafcde6109a1e1007961549abbfcccb18da0bff`, as recorded in `manifest-comparison.txt`.
- Tunnel MCP after the approved wrapper change: **23 tools** over direct stdio with the same name hash `b9b36ba271892bcc9b30ae110dafcde6109a1e1007961549abbfcccb18da0bff`.
- Missing from stale client artifacts: `read_file`, `run_diagnostic`, `system_info`, `workspace_files`, `workspace_list`, `workspace_output`, `workspace_patch`, `workspace_read`, `workspace_start`, `workspace_status`, `workspace_stop`.
- Installed MCP binary SHA-256: `56779ebb73017b802d702aa65162042dd8a3041107f98d87054eed36a90df1cf`, matching candidate `mcp-workspace-candidate-v3`. Stale `release.json` records an old `mcp` hash and was not used for reinstall.
- Device freshness: authenticated `list_devices` and `get_live_device_status` both return `200`; the tool description explicitly states “Cached freshness is not connectivity. Read-only.”

## Deployment and rollback

- **Turtles deployment performed:** with explicit owner approval, the installed runtime at `~/.local/share/turtles/agent/0.3.1` was replaced from the accepted source commit `a5f3e08` (daemon `server.js` `80e82daf…`, `config.js` `45dd5731…`, `execution-ledger.js` `bfd6c855…`) and only `com.turtles.daemon` was restarted. The prior runtime was moved to `~/.local/share/turtles/agent/0.3.1.pre-a5f3e08-20261128T115147Z` and copied to `~/.local/state/turtles-deploy/rollback/20261128T115147Z/`. Config, token, workspace root and extension/browser settings were unchanged. See `turtles-runtime-deployment.txt`.
- **Automatic execution:** not enabled by this deployment. The daemon has no autonomous loop or auto-exec setting; extension mode and `turtlesEmergencyStop` live in browser storage and were not touched.
- **Browser console defect fixed:** the installed unpacked extension resolves to this repo's `extension/` directory. `content.js` dynamically imports `shared/execution-ledger.js`, but that resource was missing from `web_accessible_resources`, causing `TypeError: Failed to fetch dynamically imported module`. The manifest now declares it, with two regression tests. A Chrome extension reload is required to pick up the manifest change; no browser reload was performed here.
- **Tunnel deployment performed:** with explicit owner approval, `/Users/failbr34k/.aster-bridge/bin/aster-bridge-tunnel-mcp` was replaced using `install -m 700` to add only `--workspace-socket /Users/failbr34k/.aster-bridge/workspace-ipc/runner.sock`. Only `ca.zensoftware.aster-bridge.tunnel` was restarted. No YAML/plist, auth material, or MCP binary changed.
- **Tunnel rollback:** restore the pre-change wrapper from `/Users/failbr34k/.aster-bridge/config-rollback/20261128T1125Z-tunnel-mcp-workspace/`, verify SHA-256 `54b239338a392634c1abc5966a9da47f255e47de5043fe0193db9cd5d6f05ba7`, then restart only the tunnel label with owner approval.
- **Turtles rollback:** restore `~/.local/state/turtles-deploy/rollback/20261128T115147Z/0.3.1` over `~/.local/share/turtles/agent/0.3.1` (or rename the preserved `0.3.1.pre-a5f3e08-20261128T115147Z` back), verify the pre-change hashes in `turtles-runtime-deployment.txt`, then restart only `com.turtles.daemon` with owner approval.
- **Source rollback:** revert the manifest/evidence commit, `a5f3e0874b8c81ec043388fa49db6ef58165092b` and `29a8b38e610b8d878282c7cd24df0951fb9c9d27` in that order, then rerun `npm run check`.
- Do not roll back by reinstalling the MCP binary from stale `release.json`.

## Independent verification checklist

1. `git rev-parse HEAD` → the current evidence-package commit; core source and tests are at `a5f3e0874b8c81ec043388fa49db6ef58165092b`
2. `git log --oneline 8dd5015..HEAD` → fix, abrupt-failure/evidence, deployment, and manifest-resource commits
3. `npm run check` → 366 tests, 0 fail, 2 skipped, smoke pass
4. Compare `mandatory-regression-output.txt` with the 18 cases above
5. Review `abrupt-fault-injection.txt` for real `SIGKILL`, HTTP abort, and disposable-fixture results
6. Review `turtles-runtime-deployment.txt` for installed hashes, automatic-execution posture, and supervised checks
7. `./evidence/verity-20261128/independent-verify.sh` → read-only manifest, binary, and service probes
8. Confirm live and tunnel `tools/list` counts are 23 and unauthenticated local access is `401`
9. Confirm stale stored client artifacts remain 12 until their owner refreshes/reconnects them
10. Confirm healthy PIDs and listener ports in `tunnel-post-restart-verification.txt` and `turtles-runtime-deployment.txt`

## Remaining risks / blockers

- Further runtime, tunnel, and browser-extension changes still require owner approval; the freeze is lifted only for the two targeted changes recorded above.
- The installed unpacked extension resolves to this repo's `extension/` directory, but the manifest fix requires a Chrome extension reload that was not performed here; until then the old content script can still throw the `shared/execution-ledger.js` fetch error.
- The 12 supervised and debug executions left completed entries in the live daemon execution ledger (`~/.turtles-agent/execution-ledger.json`); no uncertain or running entries remain.
- `workspace-tunnel` reports `active count = 0` and `state = spawn scheduled`; loopback workspace socket connections succeeded 6/6 during acceptance, but no persistent SSH child was observed.
- The three broken launchd services remain broken; repair requires authoritative connector/transport artifacts, the Warhead `3.4.0-rc.1` release tree and DB, and authorized credential provisioning.
- The connector plist enables an optional service; unloading or disabling it requires explicit owner approval.
- Stored 12-tool client artifacts need an owner-side refresh/reconnect; the live endpoint and restarted tunnel MCP already expose 23 tools.
- Completed replay results retain a five-minute production TTL. The execution ledger preserves identity/status, but replay after TTL requires an explicitly reissued authorized command, not an automatic retry.
- Exact-once execution across crash boundaries is not claimed. Uncertain outcomes are surfaced and require explicit reconciliation; a never-started command may be run once only after explicit authorization.
