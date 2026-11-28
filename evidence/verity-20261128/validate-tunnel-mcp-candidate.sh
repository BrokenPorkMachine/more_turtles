#!/usr/bin/env bash
# Read-only validation of the prepared tunnel MCP wrapper candidate.
# Does not modify or restart any service.
set -euo pipefail

STAGE=/Users/failbr34k/.aster-bridge/config-rollback/20261128T1125Z-tunnel-mcp-workspace
BEFORE="$STAGE/aster-bridge-tunnel-mcp.live.before"
CANDIDATE="$STAGE/candidate-aster-bridge-tunnel-mcp"
YAML=/Users/failbr34k/.config/tunnel-client/aster-bridge.yaml
PLIST=/Users/failbr34k/Library/LaunchAgents/ca.zensoftware.aster-bridge.mcp.plist
BINARY=/Users/failbr34k/.aster-bridge/bin/mcp
WORKSPACE_SOCKET=/Users/failbr34k/.aster-bridge/workspace-ipc/runner.sock
EXPECTED_BINARY_HASH=56779ebb73017b802d702aa65162042dd8a3041107f98d87054eed36a90df1cf

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "PASS: $*"; }

[ -f "$BEFORE" ] || fail "rollback copy missing: $BEFORE"
[ -f "$CANDIDATE" ] || fail "candidate missing: $CANDIDATE"
[ -f "$YAML" ] || fail "profile missing: $YAML"
[ -f "$PLIST" ] || fail "HTTP MCP plist missing: $PLIST"
[ -x "$BINARY" ] || fail "MCP binary missing or not executable"
[ -S "$WORKSPACE_SOCKET" ] || fail "workspace socket missing: $WORKSPACE_SOCKET"

sh -n "$CANDIDATE" || fail "candidate shell syntax"
candidate_mode=$(stat -f '%Sp' "$CANDIDATE")
[ "$candidate_mode" = '-rwx------' ] || fail "candidate mode must stay owner-only: $candidate_mode"
[ "$(wc -l < "$CANDIDATE" | tr -d ' ')" = "2" ] || fail "candidate must be shebang plus one exec line"
head -1 "$CANDIDATE" | grep -qx '#!/bin/sh' || fail "candidate shebang"
grep -q '^exec /Users/failbr34k/.aster-bridge/bin/mcp ' "$CANDIDATE" || fail 'candidate must exec the verified binary'
pass 'candidate shell syntax and exec form'

actual_hash=$(shasum -a 256 "$BINARY" | awk '{print $1}')
[ "$actual_hash" = "$EXPECTED_BINARY_HASH" ] || fail "binary hash mismatch: $actual_hash"
pass 'binary hash matches verified V3 candidate'

for token in \
  '-socket /Users/failbr34k/.aster-workspace/aster-bridge-runtime/admin.sock' \
  '-teamfabric-socket /Users/failbr34k/.aster-workspace/aster-bridge-runtime/m0027-internal/teamfabric.sock' \
  '-teamfabric-token-file /Users/failbr34k/.aster-workspace/aster-bridge-runtime/m0027-internal/mcp/teamfabric-token' \
  '-teamfabric-mutations' \
  "--workspace-socket $WORKSPACE_SOCKET"; do
  grep -qF -- "$token" "$CANDIDATE" || fail "missing required token: $token"
done
pass 'auth, authorization, mutation, and workspace arguments present'

if grep -qE -- ' -token-file | -http-loopback | -tunnel-id | -api-key ' "$CANDIDATE"; then
  fail 'candidate must not add HTTP bearer or control-plane credentials'
fi
[ "$(grep -oF -- '--workspace-socket' "$CANDIDATE" | wc -l | tr -d ' ')" = "1" ] || fail 'workspace socket flag must appear exactly once'
pass 'stdin/stdio semantics preserved; no bearer/control-plane credentials added'

grep -qF 'aster-bridge-tunnel-mcp' "$YAML" || fail 'profile does not reference the wrapper'
plutil -p "$PLIST" | grep -qF "$WORKSPACE_SOCKET" || fail 'HTTP MCP plist lacks approved workspace socket'
pass 'profile and HTTP MCP plist both reference the approved wrapper/socket'

before_line=$(tail -1 "$BEFORE")
candidate_line=$(tail -1 "$CANDIDATE")
expected_line="$before_line --workspace-socket $WORKSPACE_SOCKET"
[ "$candidate_line" = "$expected_line" ] || fail 'candidate is not a minimal one-flag delta'
pass 'candidate is a minimal one-flag delta from live wrapper'

socket_mode=$(stat -f '%Sp' "$WORKSPACE_SOCKET")
dir_mode=$(stat -f '%Sp' "$(dirname "$WORKSPACE_SOCKET")")
[ "$socket_mode" = 'srw-------' ] || fail "workspace socket mode unsafe: $socket_mode"
[ "$dir_mode" = 'drwx------' ] || fail "workspace socket directory mode unsafe: $dir_mode"
pass 'workspace socket and directory are owner-only'

echo 'VALIDATION_RESULT=PASS'
