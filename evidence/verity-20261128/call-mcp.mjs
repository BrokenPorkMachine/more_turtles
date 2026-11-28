import { spawn } from 'node:child_process';
import fs from 'node:fs';
import crypto from 'node:crypto';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--transport') out.transport = argv[++i];
    else if (argv[i] === '--tool') out.tool = argv[++i];
    else if (argv[i] === '--args') out.args = JSON.parse(argv[++i]);
    else if (argv[i] === '--command') out.command = argv[++i];
  }
  return out;
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.tool) throw new Error('--tool is required');

function stdioClient(command) {
  const child = spawn(command, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let buffer = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  const pending = new Map();
  child.stdout.on('data', (c) => {
    buffer += c.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  });
  function request(method, params = {}) {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout waiting for ${method}: ${stderr.slice(-1000)}`));
      }, 30_000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }
  return {
    async call(name, args) {
      await request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'verity-call-probe', version: '1.0.0' },
      });
      notify('notifications/initialized');
      return request('tools/call', { name, arguments: args });
    },
    close() { child.kill('SIGTERM'); },
  };
}

function httpClient() {
  const token = fs.readFileSync('/Users/failbr34k/.aster-workspace/aster-bridge-runtime/mcp-bearer.token', 'utf8').trim();
  let initialized = false;
  return {
    async call(name, args) {
      initialized = true;
      const res = await fetch('http://127.0.0.1:9696/mcp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: crypto.randomUUID(), method: 'tools/call', params: { name, arguments: args } }),
      });
      const payload = await res.json();
      if (payload.error) throw new Error(JSON.stringify(payload.error));
      return payload.result;
    },
    close() { void initialized; },
  };
}

const client = opts.transport === 'stdio'
  ? stdioClient(opts.command || '/Users/failbr34k/.aster-bridge/bin/aster-bridge-tunnel-mcp')
  : httpClient();
try {
  const result = await client.call(opts.tool, opts.args || {});
  const text = result?.content?.[0]?.text || JSON.stringify(result);
  console.log(text);
} finally {
  client.close();
}
