#!/usr/bin/env bash
# Read-only reproduction for the Verity evidence package.
# Does not restart, unload, disable, reinstall, authenticate as, or mutate any service.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

echo "# commit"
git rev-parse HEAD
git log --oneline 8dd5015..HEAD

echo
echo "# authenticated MCP manifest"
node --input-type=module <<'NODE'
import fs from 'node:fs';
import crypto from 'node:crypto';
const url = 'http://127.0.0.1:9696/mcp';
const token = fs.readFileSync('/Users/failbr34k/.aster-workspace/aster-bridge-runtime/mcp-bearer.token', 'utf8').trim();
async function probe(auth) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  return { status: res.status, text: await res.text() };
}
const unauth = await probe(false);
console.log(`unauthenticated_http_status=${unauth.status}`);
const authed = await probe(true);
console.log(`authenticated_http_status=${authed.status}`);
if (authed.status !== 200) process.exit(1);
const payload = JSON.parse(authed.text);
const tools = Array.isArray(payload.result?.tools) ? payload.result.tools : [];
const names = tools.map((t) => t.name).sort();
console.log(`tool_count=${tools.length}`);
console.log(`tool_names_sha256=${crypto.createHash('sha256').update(JSON.stringify(names)).digest('hex')}`);
console.log(`tools_json_sha256=${crypto.createHash('sha256').update(authed.text).digest('hex')}`);
NODE

echo
echo "# binary freshness"
shasum -a 256 /Users/failbr34k/.aster-bridge/bin/mcp
shasum -a 256 /Users/failbr34k/.aster-workspace/aster-workspace-candidate-20261128/mcp-workspace-candidate-v3

echo
echo "# loopback listeners"
lsof -nP -iTCP:9696 -iTCP:8848 -sTCP:LISTEN || true

echo
echo "# relevant launchd labels"
launchctl list | grep -E 'ca\.zensoftware\.(aster-bridge|aster\.mac-agent|ready-room|warhead|turtles)' | sort || true

echo
echo "# note"
echo "P0 mutation freeze remains active for Turtles runtime replacement until independent verification is accepted."
