import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';

const transport = process.argv[2] || 'stdio';
const suffix = (process.argv[3] || crypto.randomBytes(3).toString('hex')).slice(0, 12);
const workspace = 'pilot';
const dir = `verity-disposable-20261128-${transport}-${suffix}`;
const filePath = `${dir}/proof.txt`;
const callScript = new URL('./call-mcp.mjs', import.meta.url).pathname;

function call(tool, args = {}) {
  const argv = ['node', callScript, '--transport', transport, '--tool', tool, '--args', JSON.stringify(args)];
  try {
    const out = execFileSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 40_000 }).trim();
    return out;
  } catch (error) {
    return `ERROR: ${error.message.trim()}`;
  }
}

function emit(label, value) {
  let text = value;
  try { text = JSON.stringify(JSON.parse(value)); } catch { /* keep raw */ }
  console.log(`${label}=${text}`);
}

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function terminalState(job) {
  for (let i = 0; i < 30; i += 1) {
    const raw = call('workspace_status', { job });
    const result = parse(raw);
    if (result?.state && !['admitted', 'starting', 'running'].includes(result.state)) return { raw, result };
  }
  return { raw: call('workspace_status', { job }), result: null };
}

function runningState(job) {
  for (let i = 0; i < 30; i += 1) {
    const raw = call('workspace_status', { job });
    const result = parse(raw);
    if (['running', 'starting'].includes(result?.state)) return { raw, result };
    if (result?.state && !['admitted', 'starting', 'running'].includes(result.state)) return { raw, result };
  }
  return { raw: call('workspace_status', { job }), result: null };
}

function start(label, argvValue, idem) {
  const accepted = call('workspace_start', { workspace, argv: argvValue, idem });
  emit(`${label}_start`, accepted);
  const job = parse(accepted)?.id;
  if (!job) return null;
  const status = terminalState(job);
  emit(`${label}_status`, status.raw);
  return job;
}

console.log(`transport=${transport}`);
console.log(`workspace=${workspace}`);
console.log(`disposable_dir=${dir}`);
console.log(`time_utc=${new Date().toISOString()}`);

emit('workspace_list', call('workspace_list', {}));

const mkdirJob = start('mkdir', ['mkdir', '-p', dir], `verity-mkdir-${transport}-${suffix}`);
if (!mkdirJob) process.exit(1);

const createJob = start('create_file', [
  'python3', '-c', `import pathlib; pathlib.Path(${JSON.stringify(filePath)}).write_text('initial\\n')`,
], `verity-create-${transport}-${suffix}`);
if (!createJob) process.exit(1);

emit('files', call('workspace_files', { workspace, path: dir }));
const initialRead = call('workspace_read', { workspace, path: filePath });
emit('read_initial', initialRead);
const initialSha = parse(initialRead)?.sha256;
if (!initialSha) process.exit(1);

const patchedBase64 = Buffer.from('patched\n', 'utf8').toString('base64');
emit('patch', call('workspace_patch', {
  workspace,
  path: filePath,
  expected_sha256: initialSha,
  data_base64: patchedBase64,
}));
emit('read_patched', call('workspace_read', { workspace, path: filePath }));

const harmlessJob = start('harmless', ['python3', '-c', "print('verity-harmless-ok')"], `verity-harmless-${transport}-${suffix}`);
if (harmlessJob) emit('harmless_output', call('workspace_output', { job: harmlessJob, stream: 'stdout', offset: 0, limit: 4096 }));

const cancelJob = call('workspace_start', {
  workspace,
  argv: ['python3', '-c', "import time; time.sleep(20); print('should-not-complete')"],
  idem: `verity-cancel-${transport}-${suffix}`,
});
emit('cancel_start', cancelJob);
const cancelId = parse(cancelJob)?.id;
if (cancelId) {
  const beforeStop = runningState(cancelId);
  emit('cancel_before_stop_status', beforeStop.raw);
  emit('cancel_stop', call('workspace_stop', { job: cancelId }));
  const afterStop = terminalState(cancelId);
  emit('cancel_after_stop_status', afterStop.raw);
  emit('cancel_output', call('workspace_output', { job: cancelId, stream: 'stdout', offset: 0, limit: 4096 }));
}

emit('deny_traversal_read', call('workspace_read', { workspace, path: '../../etc/passwd' }));
emit('deny_wrong_sha_patch', call('workspace_patch', {
  workspace,
  path: filePath,
  expected_sha256: '0'.repeat(64),
  data_base64: Buffer.from('denied\n').toString('base64'),
}));

emit('list_devices', call('list_devices', {}));
emit('live_device_status', call('get_live_device_status', { device: 'failbr34ks-Mac-mini.local' }));
emit('system_info', call('system_info', { device: 'failbr34ks-Mac-mini.local' }));
emit('run_diagnostic', call('run_diagnostic', { device: 'failbr34ks-Mac-mini.local', command: 'uname' }));

console.log('ACCEPTANCE_SCRIPT_COMPLETE');
