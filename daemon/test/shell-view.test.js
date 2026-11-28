import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeShell } from '../src/shell-view.js';

test('keeps executable views and source-offset arrays aligned with the input', () => {
  for (const command of [
    String.raw`shut\down -h now`,
    '"r"m -rf /',
    'bash -c \'echo $(printf safe)\'',
    String.raw`find . -exec sh -c "shutdown" \;`,
    String.raw`eval echo \; shutdown`,
    'printf "%s" "${X:-$(printf safe)}"',
  ]) {
    const scan = analyzeShell(command);
    assert.equal(scan.view.length, command.length);
    assert.equal(scan.commandView.length, command.length);
    assert.equal(scan.viewOffsets.length, command.length);
    assert.equal(scan.commandViewOffsets.length, command.length);

    for (const [view, offsets] of [
      [scan.view, scan.viewOffsets],
      [scan.commandView, scan.commandViewOffsets],
    ]) {
      for (let i = 0; i < view.length; i += 1) {
        if (view[i] === ' ') continue;
        assert.ok(offsets[i] >= 0 && offsets[i] < command.length);
        assert.equal(command[offsets[i]], view[i]);
      }
    }
  }
});

test('compacts escaped and quoted word pieces without losing their source offsets', () => {
  const escaped = String.raw`shut\down -h now`;
  const scan = analyzeShell(escaped);
  assert.match(scan.commandView, /^shutdown/);
  assert.equal(scan.commandViewOffsets[4], escaped.indexOf('d'));

  const quoted = '"r"m -rf /';
  const quotedScan = analyzeShell(quoted);
  assert.match(quotedScan.commandView, /^rm/);
  assert.equal(quotedScan.commandViewOffsets[0], quoted.indexOf('r'));

  const joined = analyzeShell('git push origin main --"force"');
  assert.match(joined.view, /--force/);

  const continued = analyzeShell('shut\\\ndown -h now');
  assert.match(continued.commandView, /^shutdown/);
});

test('does not copy quoted data or non-code interpreter arguments into commandView', () => {
  for (const command of [
    "printf 'shutdown -h now'",
    "bash -c 'echo shutdown'",
    String.raw`find . -exec echo "shutdown -h now" \;`,
  ]) {
    const scan = analyzeShell(command);
    assert.doesNotMatch(scan.commandView, /shutdown/);
  }
});

test('maps dynamic interpreter and command-position issues to original source', () => {
  for (const command of [
    'if $(printf true); then :; fi',
    'bash -c \'echo $(printf safe)\'',
    'source <(printf safe)',
  ]) {
    const scan = analyzeShell(command);
    const issue = scan.issues.find((entry) => /computed dynamically|nested command substitution/.test(entry.reason));
    assert.ok(issue, `Expected a fail-closed issue for: ${command}`);
    const marker = command.includes('<(') ? '<(' : '$(';
    assert.equal(issue.offset, command.indexOf(marker));
  }
});

test('renders multi-token eval code after ordinary whitespace', () => {
  const scan = analyzeShell(String.raw`eval echo \; shutdown`);
  assert.match(scan.commandView, /eval\s+echo\s+;\s+shutdown/);
});
