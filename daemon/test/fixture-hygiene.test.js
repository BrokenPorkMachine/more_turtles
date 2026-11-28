import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Credential-shaped fixtures in executor.test.js, mcp.test.js and
// redaction.test.js are deliberately synthetic, non-working test data. They
// stay inline because those suites are owned separately; do not centralize or
// replace them with real credentials, and never include their values in test
// failure messages, reports or snapshots. The checks below use generic labels
// in assertions so a failure cannot print a fixture value.

const daemonDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixtures = [
  {
    label: 'AWS access-key example',
    files: ['executor.test.js', 'mcp.test.js', 'redaction.test.js'],
    parts: ['AKIA', 'IOSFODNN7EXAMPLE'],
  },
  {
    label: 'generic assignment example',
    files: ['executor.test.js', 'redaction.test.js'],
    parts: ['supersecret', '123'],
  },
  {
    label: 'GitHub token-shaped example',
    files: ['redaction.test.js'],
    parts: ['ghp_', 'abcdefghijklmnopqrstuvwxyz', '1234567890'],
  },
];

function listJavaScriptFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) return listJavaScriptFiles(target);
    return entry.isFile() && entry.name.endsWith('.js') ? [target] : [];
  });
}

test('synthetic credential fixtures remain documented and inline', () => {
  for (const fixture of fixtures) {
    const value = fixture.parts.join('');
    for (const file of fixture.files) {
      const source = fs.readFileSync(path.join(daemonDir, 'test', file), 'utf8');
      assert.ok(source.includes(value), `${fixture.label} is missing from its documented test fixture`);
    }
  }
});

test('synthetic credential fixtures are never copied into production source', () => {
  const productionFiles = listJavaScriptFiles(path.join(daemonDir, 'src'));
  const productionSource = productionFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
  for (const fixture of fixtures) {
    const value = fixture.parts.join('');
    assert.equal(productionSource.includes(value), false, `${fixture.label} must remain test-only`);
  }
});
