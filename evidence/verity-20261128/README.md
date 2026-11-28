# Verity evidence package — 2026-11-28

## Submission status

- **P0 mutation freeze remains in effect.** No browser command replay, unattended mutation, service restart, service unload/disable, binary reinstall, auth change, or tunnel shutdown was performed during verification.
- Source and regression tests are committed at `29a8b38e610b8d878282c7cd24df0951fb9c9d27`.
- Baseline commit is `8dd501585305f0efe6d6adfe994829ca54d3a5b1`.
- This package is submitted for independent verification; do not lift the freeze until the checklist below is independently reproduced and accepted.

## Deliverables index

| File | Purpose |
| --- | --- |
| `npm-check.txt` | Full `npm run check` output: lint, typecheck, 357 tests, smoke |
| `mandatory-regression-output.txt` | Extracted output for the ten mandatory regressions and smoke result |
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

The authenticated local listener on `127.0.0.1:9696` publishes **23 tools**. Unauthenticated `POST /mcp` returns `401`; authenticated returns `200`. The Codex/tunnel connector view is pinned to an older stdio process and exposes **12 tools**, missing 11 workspace/diagnostic tools. This is a stale client/process view, not an auth failure. Authentication was not disabled or changed.

## Source changes and commit IDs

| Commit | Description |
| --- | --- |
| `8dd501585305f0efe6d6adfe994829ca54d3a5b1` | Baseline: `Complete reliability hardening and session activity UI` |
| `29a8b38e610b8d878282c7cd24df0951fb9c9d27` | Fix: `Harden command execution identity and reconciliation` |

Fix diff: 12 files changed, 1373 insertions, 46 deletions.

Key changed files:

- `extension/shared/execution-ledger.js` — fingerprint v2, claims, watermark, circuit breaker, persistent emergency stop
- `extension/content.js` — stable discovery identity, duplicate stored-result replay, message eligibility watermark
- `extension/background.js` — single claim arbiter, ledger handlers, uncertainty checks, correlation
- `daemon/src/execution-ledger.js` — persisted claim/running/completed/uncertain state and explicit reconciliation
- `daemon/src/idempotency.js`, `daemon/src/server.js`, `daemon/src/config.js` — execution identity, `/api/exec/reconcile`, audit events, ledger path
- `extension/test/content.test.js`, `extension/test/background.test.js`, `daemon/test/execution-reconciliation.test.js` — regressions
- `README.md` — operational documentation

## Test evidence

`npm run check` final result:

```text
ℹ tests 357
ℹ suites 0
ℹ pass 355
ℹ fail 0
ℹ cancelled 0
ℹ skipped 2
ℹ todo 0
ℹ duration_ms 11417.796167
Parallel smoke passed in 1156ms
```

The 2 skips are PowerShell-only tests (`PowerShell is not installed`). Baseline before the fix was 347 tests, 345 pass, 0 fail, 2 skipped.

### Mandatory regressions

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

### Fault injection coverage

- Extension crash/refresh/restart: cases 3 and 5 reuse persisted storage and stored-result map; assert zero resubmissions and one replayed result.
- Backend crash: case 4 stops and restarts the server on the same config; the side-effect file is asserted to contain exactly one subprocess effect.
- Lost acknowledgement: case 8 wraps `TerminalExecutor.execute`, proves the claim is durable before the subprocess starts, marks the identity uncertain, rejects automatic retry with `409 reconciliation_required`, rejects unauthorized reconciliation with `403`, and requires `authorizeUncertain: true`.
- Concurrent submissions: case 6 runs 12 simultaneous claims and asserts exactly one `claimed`, 11 `duplicate`, and one shared `executionId`.
- Result-injection loops: case 2 processes the conversation twice after injecting a plain assistant result and asserts no additional execution and watermark `0`.
- Actual subprocess counts: backend tests write one byte per real execution via `printf x >> ...` and assert effect count remains `1` through reconnect and reconciliation. Browser tests assert actual `EXEC_COMMAND` dispatch counts, not just API responses.

## Service status before/after

Healthy services preserved with unchanged PIDs: gateway `885`, MCP supervisor `35633` / listener child `35635`, tunnel `4439`, ready-room-fabric `873`, turtles daemon `856`, mac-agent `892`, spark-tunnel `874`. Listeners `127.0.0.1:9696` and `127.0.0.1:8848` remain up.

Broken services remained in their pre-existing broken state; no repair was attempted because authoritative artifacts are missing: connector last exit `127`, Warhead `78: EX_CONFIG`, live bridge last exit `1`. The connector supervisor PID changes because launchd relaunches it; its failure code remains `127`.

## Authenticated manifest comparison

- Local live endpoint: unauthenticated `401`, authenticated `200`, **23 tools**.
- Live names SHA-256: `b9b36ba271892bcc9b30ae110dafcde6109a1e1007961549abbfcccb18da0bff`
- Live raw `tools/list` JSON SHA-256: `fdddd0f3287f2d3381d66667d83871416d89b5eb8fcc50c83e25839514571190`
- Stale Codex/tunnel client artifact: **12 tools**, names SHA-256 `eb1c3b6b271892bcc9b30ae110dafcde6109a1e1007961549abbfcccb18da0bff`, as recorded in `manifest-comparison.txt`.
- Missing from stale client: `read_file`, `run_diagnostic`, `system_info`, `workspace_files`, `workspace_list`, `workspace_output`, `workspace_patch`, `workspace_read`, `workspace_start`, `workspace_status`, `workspace_stop`.
- Installed MCP binary SHA-256: `56779ebb73017b802d702aa65162042dd8a3041107f98d87054eed36a90df1cf`, matching candidate `mcp-workspace-candidate-v3`. Stale `release.json` records an old `mcp` hash and was not used for reinstall.
- Device freshness: authenticated `list_devices` and `get_live_device_status` both return `200`; the tool description explicitly states “Cached freshness is not connectivity. Read-only.”

## Deployment and rollback

- **Deployment performed:** source commit and tests only. No service, daemon config, auth material, binary, tunnel, or launchd plist was changed or restarted.
- **Runtime rollout:** not performed; held for independent verification and owner approval.
- **Rollback:** `git revert 29a8b38e610b8d878282c7cd24df0951fb9c9d27`, then rerun `npm run check`. No service rollback is required because no service state was changed. Do not roll back by reinstalling the MCP binary from stale `release.json`.

## Independent verification checklist

1. `git rev-parse HEAD` → `29a8b38e610b8d878282c7cd24df0951fb9c9d27`
2. `git log --oneline 8dd5015..29a8b38` → one fix commit
3. `npm run check` → 357 tests, 0 fail, 2 skipped, smoke pass
4. Compare `mandatory-regression-output.txt` with the ten required cases above
5. `./evidence/verity-20261128/independent-verify.sh` → read-only manifest, binary, and service probes
6. Confirm live `tools/list` count is 23 and unauthenticated access is `401`
7. Confirm the stale client/Codex view remains 12 until its owner refreshes/reconnects it
8. Confirm healthy PIDs and listener ports in `service-status-final.txt`

## Remaining risks / blockers

- P0 mutation freeze is still active until independent verification is accepted.
- The three broken launchd services remain broken; repair requires authoritative connector/transport artifacts, the Warhead `3.4.0-rc.1` release tree and DB, and authorized credential provisioning.
- The connector plist enables an optional service; unloading or disabling it requires explicit owner approval.
- The stale 12-tool Codex/tunnel view needs an owner-side client refresh/reconnect; the live endpoint already has 23 tools.
- Completed replay results retain a 5-minute TTL. The execution ledger preserves identity/status, but replay after TTL requires an explicitly reissued authorized command, not an automatic retry.
- Exact-once execution across crash boundaries is not claimed. Uncertain outcomes are surfaced and require explicit reconciliation.
