import { spawn } from 'node:child_process';
import crypto from 'node:crypto';

const command = process.argv[2] || '/Users/failbr34k/.aster-bridge/bin/aster-bridge-tunnel-mcp';
const child = spawn(command, [], { stdio: ['pipe', 'pipe', 'pipe'] });
let stderr = '';
child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });

const pending = new Map();
let buffer = '';
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }
});

function request(method, params = {}) {
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, 10_000);
    pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

function notify(method, params = {}) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

async function main() {
  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: { roots: {}, sampling: {} },
    clientInfo: { name: 'verity-readonly-probe', version: '1.0.0' },
  });
  notify('notifications/initialized');

  const listed = await request('tools/list', {});
  const tools = Array.isArray(listed.tools) ? listed.tools : [];
  const names = tools.map((tool) => tool.name).sort();
  console.log(`transport=stdio`);
  console.log(`command=${command}`);
  console.log(`tool_count=${tools.length}`);
  console.log(`tool_names_sha256=${crypto.createHash('sha256').update(JSON.stringify(names)).digest('hex')}`);
  console.log(`tool_names=${JSON.stringify(names)}`);

  const devices = await request('tools/call', {
    name: 'list_devices',
    arguments: {},
  });
  const rawDevices = devices?.content?.[0]?.text || JSON.stringify(devices);
  console.log(`list_devices_result=${rawDevices}`);

  const status = await request('tools/call', {
    name: 'get_live_device_status',
    arguments: { device: 'failbr34ks-Mac-mini.local' },
  });
  const rawStatus = status?.content?.[0]?.text || JSON.stringify(status);
  console.log(`get_live_device_status_result=${rawStatus}`);
}

try {
  await main();
} catch (error) {
  console.error(`PROBE_FAILED=${error.message}`);
  if (stderr) console.error(stderr.slice(-2000));
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
}
