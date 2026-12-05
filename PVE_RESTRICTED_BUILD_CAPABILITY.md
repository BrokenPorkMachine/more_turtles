# PVE Restricted Build Capability — Design and Implementation Plan

**Mission:** PVE Restricted Build Capability  
**Prepared by:** Beam  
**Date:** 2026-11-28  
**Status:** Design only. No deployment, permission expansion, or production change performed.

## 1. Current PVE authorization scope (verified)

Source: `/Users/failbr34k/.aster-workspace/aster-bridge-runtime/device-policy.json`

Current `pve` operations listed:
- `system.info`
- `file.read`
- `file.write`
- `diagnostic.run`
- `command.run`
- `service.control`

Expiry: `2026-12-15T23:35:40Z`; revoked: false.

**Important discrepancy:** `docs/BOUNDED_EXEC_PILOT.md` states that the current pve policy contains **only** `system.info` and that `file.read`/`diagnostic.run` are not granted. Live evidence contradicts this: `run_diagnostic` (`uname`, `id`) succeeded against pve during this preparation. The policy file and gateway enforcement should be reconciled and re-verified before any scope change. `system.info` must remain preserved.

MCP exposure on the live 8848 instance currently exposes only `run_diagnostic` (enum `uname`/`id`); no general `run_command` tool is exposed.

## 2. Appropriate v1.1 extension point

Per `ONE_PASS_V1_EXECUTION.md`, the correct extension point is **Gate 3: secure device capabilities**, specifically the command-execution sub-gate:

> Command execution: opt-in tool grants, executable/path allowlists or sandboxed runner, working-directory containment, UID constraints, resource/time/output caps.

The existing `diagnostic.run` implementation is the precedent: fixed absolute binaries, no shell, no user-provided arguments, bounded timeout/output, fixed environment. `run_test` and `run_build` should be introduced as **new, separately authorized operation kinds** following the same pattern, not as generalizations of `command.run`.

## 3. Architecture proposal

### 3.1 New operation kinds
- `build.test` — run a fixed test command in an allowlisted repository/worktree.
- `build.compile` — run a fixed build command in an allowlisted repository/worktree.

(Alternative names `run_test`/`run_build` may be used; policy and code must use one consistent vocabulary. Recommendation: `build.test` and `build.compile` to avoid implying arbitrary command execution.)

### 3.2 Fixed executable templates
No arbitrary shell or user-provided executable/arguments. Each operation maps to a predefined template selected by repository type:

| Repository type | build.test | build.compile |
|---|---|---|
| Go module | `/usr/bin/go test ./...` (or `/usr/local/go/bin/go`) | `/usr/bin/go build ./...` |
| Node/npm | `/usr/bin/npm test` (or `pnpm test`) | `/usr/bin/npm run build` |
| Python | `/usr/bin/python3 -m pytest` | `/usr/bin/python3 -m compileall .` |

Template selection is server-side based on a repository manifest, not client input. Arguments are fixed; only the working directory and repository ID are parameterized.

### 3.3 Allowlists
- **Repository allowlist:** explicit list of repository IDs/paths approved for PVE builds (e.g., `ready-room-roster` only initially).
- **Working-directory allowlist:** each repository maps to one or more approved worktree roots; no path traversal.
- **User/UID:** build processes run as a dedicated non-root service account (e.g., `aster-build`), never root.

### 3.4 Limits
- Time: 300 s max per operation (configurable, hard cap).
- Memory: cgroup/ulimit or process-group limit (e.g., 2 GB).
- Output: 64 KiB combined stdout/stderr, truncated with marker.
- Concurrency: 1 build at a time per device (queue limit 4).
- Cancellation: context cancellation propagates to process group; SIGTERM then SIGKILL.

### 3.5 Isolation
- Dedicated worktree per job (git worktree or temp copy).
- No network access unless explicitly allowed for dependency download (default deny).
- No inherited credentials or production secrets: scrubbed environment, only allowlisted vars.
- Read-only source mount where possible; writes confined to worktree.

### 3.6 Audit
- Redacted records: command template ID, repository, worktree, start/end time, exit code, duration, output hash, truncated output size.
- No raw source, secrets, or environment dumps.
- Tamper-evident append-only log (existing audit pattern).

## 4. Threat model

| Threat | Mitigation |
|---|---|
| Arbitrary command execution | Fixed templates; no shell; no user args |
| Path traversal / root escape | Allowlisted roots; `filepath.IsLocal` checks; chroot/container optional |
| Privilege escalation | Non-root UID; no sudo; no capability grants |
| Resource exhaustion | Time/memory/output/concurrency caps; process-group teardown |
| Secret leakage | Scrubbed env; redacted audit; output caps |
| Prompt injection via model | Server-side authorization; model output never an authorization source |
| Supply-chain / dependency attacks | Pinned deps; offline default; review required |
| Cross-tenant / cross-device | Policy per device; certificate-bound identity |
| Replay / duplicate execution | Idempotency keys; queue dedup |

## 5. Required permission matrix

| Operation | Policy op name | PVE current | Proposed | Approval required |
|---|---|---|---|---|
| system.info | `system.info` | allowed | preserve | none |
| file.read | `file.read` | listed | unchanged | existing |
| file.write | `file.write` | listed | unchanged | existing |
| diagnostic.run | `diagnostic.run` | listed (live verified) | unchanged | existing |
| command.run | `command.run` | listed | **no expansion** | founder |
| service.control | `service.control` | listed | unchanged | existing |
| build.test | `build.test` (new) | not present | add only after approval | founder + Verity |
| build.compile | `build.compile` (new) | not present | add only after approval | founder + Verity |

No existing permission is expanded by this design. New ops require explicit policy schema changes and approvals.

## 6. Implementation plan

1. **Reconcile policy discrepancy** (pilot doc vs actual policy) and document actual scope.
2. **Extend policy schema** (`internal/transport/policy.go`): allow `build.test` and `build.compile` in validatePolicy.
3. **Extend broker** (`internal/transport/broker.go`): accept new kinds in ServeAdmin validation and ServeAgent result validation; add fields for repository/worktree/template ID; queue limits.
4. **Extend agent** (`cmd/agent/requests.go`): handle new kinds via a restricted runner module (new file `internal/capability/build.go`).
5. **MCP adapter** (`internal/mcp/server.go`): expose `run_build_test` / `run_build_compile` with repository enum and worktree parameter.
6. **Configuration**: repository/worktree allowlists in a new config file (e.g., `/etc/aster-bridge/build-allowlist.json` or device-local equivalent), owner-private, validated.
7. **Tests**: unit + integration + negative/security tests; race detector.
8. **Documentation**: update bounded exec pilot and threat model.
9. **Independent review** by Codex/Iceman before any live activation.

## 7. Exact files and configuration that would need changing

- `internal/transport/policy.go` — allowed operations list and validation.
- `internal/transport/broker.go` — request validation, result validation, new task fields.
- `internal/transport/taskstore.go` — task kinds and persistence.
- `cmd/agent/requests.go` — dispatch to build runner.
- `internal/capability/build.go` (new) — fixed templates, limits, isolation, cancellation.
- `internal/capability/*_test.go` — tests.
- `internal/mcp/server.go` — new tools.
- `device-policy.json` (or successor) — add `build.test`/`build.compile` to pve only after approval.
- New `build-allowlist.json` — repository/worktree/template allowlist.
- `docs/BOUNDED_EXEC_PILOT.md` — update scope and evidence.
- `docs/PVE_RESTRICTED_BUILD_CAPABILITY.md` (this document).

## 8. Blockers and required approvals

1. **Policy discrepancy** must be reconciled before any change.
2. **Founder authorization** required to add new operations to pve.
3. **Verity capability assessment** required for tool-call compatibility and resource policy.
4. **Iceman infrastructure review** required for capacity and sandboxing.
5. **Codex independent acceptance testing** required.
6. **No deployment or permission expansion** permitted under current production freeze.

## 9. Rules compliance

- No deployment performed.
- No permissions expanded.
- `system.info` preserved.
- No arbitrary shell introduced.
- No credentials exposed.
- Production freeze respected.
