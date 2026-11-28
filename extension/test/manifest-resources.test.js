import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION = path.join(HERE, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION, 'manifest.json'), 'utf8'));
const declared = new Set(manifest.web_accessible_resources.flatMap((entry) => entry.resources));

function getUrlPaths(source) {
  const paths = [];
  const pattern = /chrome\.runtime\.getURL\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match;
  while ((match = pattern.exec(source))) paths.push(match[1]);
  return paths;
}

test('extension scripts only fetch web-accessible resources', () => {
  const scripts = fs.readdirSync(EXTENSION).filter((name) => name.endsWith('.js'));
  const fetched = new Set();
  for (const script of scripts) {
    const source = fs.readFileSync(path.join(EXTENSION, script), 'utf8');
    for (const resource of getUrlPaths(source)) fetched.add(resource);
  }

  assert.ok(fetched.size > 0, 'expected at least one chrome.runtime.getURL resource');
  for (const resource of fetched) {
    assert.ok(
      declared.has(resource),
      `${resource} is fetched with chrome.runtime.getURL but is not declared in web_accessible_resources`,
    );
  }
});

test('content-script shared imports are all declared', () => {
  const source = fs.readFileSync(path.join(EXTENSION, 'content.js'), 'utf8');
  const shared = getUrlPaths(source).filter((resource) => resource.startsWith('shared/'));
  assert.ok(shared.includes('shared/execution-ledger.js'));
  for (const resource of shared) {
    assert.ok(declared.has(resource), `${resource} must be web-accessible for content scripts`);
  }
});
