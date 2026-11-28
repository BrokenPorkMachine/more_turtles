import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const group = process.argv[2] || 'all';
const roots = group === 'daemon'
  ? ['daemon/test']
  : group === 'ext'
    ? ['extension/test']
    : group === 'install'
      ? ['install/test']
      : ['daemon/test', 'extension/test', 'install/test'];

function collect(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return collect(full);
    return entry.isFile() && /\.test\.(?:js|mjs)$/.test(entry.name) ? [full] : [];
  });
}

const files = roots.flatMap(collect).sort();
if (!files.length) throw new Error(`No test files found for ${group}`);
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
