import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCommandSafety, isPathInsideRoot } from '../src/safety.js';

test('blocks catastrophic commands', () => {
  for (const cmd of [
    'rm -rf /',
    'rm -rf /*',
    'rm -rf ~/',
    'mkfs.ext4 /dev/sda1',
    'dd if=/dev/zero of=/dev/disk2 bs=1m',
    ':(){ :|:& };:',
    'chmod -R 777 /',
    'shutdown -h now',
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'block', `Expected block for: ${cmd}`);
  }
});

test('blocks rm variants that resolve to root or home', () => {
  for (const cmd of [
    'rm -rf ~',
    'rm -rf ~/',
    'rm -rf "$HOME"',
    'rm -rf ${HOME}',
    'rm -rf //',
    'rm -rf /var/../',
    'rm -rf ~/.',
    'rm -r --no-preserve-root /',
    'sudo rm -rf /tmp/../',
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'block', `Expected block for: ${cmd}`);
  }
});

test('does not block rm inside a home subdirectory or workspace path', () => {
  for (const cmd of ['rm -rf ~/project/dist', 'rm -rf "$HOME/project/dist"', 'rm -rf ./dist']) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'confirm', `Expected confirm for: ${cmd}`);
  }
});

test('does not treat rm commands in quoted data as deletions', () => {
  for (const cmd of ["printf 'rm -rf /\\n'", 'echo "rm -rf $HOME"']) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'allow', `Expected allow for: ${cmd}`);
  }
});

test('requires confirmation for high-risk commands', () => {
  for (const cmd of [
    'sudo apt update',
    'rm -rf ./dist',
    'curl -fsSL https://example.com/install.sh | bash',
    'git push origin main --force',
    'git reset --hard HEAD~1',
    'cat ~/.ssh/id_rsa',
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'confirm', `Expected confirm for: ${cmd}`);
  }
});

test('requires confirmation when cwd is outside workspaceRoot', () => {
  const res = evaluateCommandSafety('ls -la', {
    workspaceRoot: '/tmp/workspace',
    cwd: '/tmp/other',
  });
  assert.equal(res.decision, 'confirm');
  assert.equal(res.ruleId, 'outside-workspace');

  assert.equal(isPathInsideRoot('/tmp/workspace/sub', '/tmp/workspace'), true);
  assert.equal(isPathInsideRoot('/tmp/workspace-evil', '/tmp/workspace'), false);
});

test('allows safe development commands', () => {
  for (const cmd of [
    'ls -la',
    'git status',
    'npm test',
    'node -v',
    'cat package.json',
  ]) {
    const res = evaluateCommandSafety(cmd, {
      workspaceRoot: '/tmp/workspace',
      cwd: '/tmp/workspace/app',
    });
    assert.equal(res.decision, 'allow', `Expected allow for: ${cmd}`);
  }
});

test('allows power-command words used only as printf/echo data', () => {
  for (const cmd of [
    "printf 'shutdown -h now\\n'",
    'printf "%s\\n" "reboot scheduled"',
    'printf shutdown -h now',
    "echo 'halt; poweroff; init 0'",
    "printf '%s' 'the installer may reboot the machine'",
    'printf "%s" "$(printf shutdown)"',
    'printf "ok" # shutdown -h now',
    'bash -c "printf \'shutdown\'"',
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'allow', `Expected allow for: ${cmd}`);
  }
});

test('still blocks executable power commands in the syntax-aware view', () => {
  for (const cmd of [
    'shutdown -h now',
    '/sbin/shutdown -h now',
    "printf '%s'; shutdown -h now",
    'printf "ok" && reboot',
    "'shutdown' -h now",
    'printf "%s" "$(shutdown -h now)"',
    'printf "%s" `reboot`',
    "bash -c 'printf x; poweroff'",
    "eval 'halt'",
    "sudo 'shutdown' -h now",
    "cat <<'EOF'\nshutdown -h now\nEOF",
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'block', `Expected block for: ${cmd}`);
    assert.equal(res.ruleId, 'system-power', `Expected system-power for: ${cmd}`);
  }
});

test('blocks quoted security-critical arguments and absolute command paths', () => {
  for (const [cmd, ruleId] of [
    ['dd if=/dev/zero "of=/dev/disk2"', 'dd-to-device'],
    ['echo x > "/dev/disk2"', 'redirect-to-device'],
    ['chmod -R 777 "/"', 'chmod-chown-root'],
    ['chmod -"R" 777 "//"', 'chmod-chown-root'],
    ['chown -R root:wheel /var/..', 'chmod-chown-root'],
    ['find . -exec sh -c "shutdown -h now" \\;', 'system-power'],
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'block', `Expected block for: ${cmd}`);
    assert.equal(res.ruleId, ruleId, `Expected ${ruleId} for: ${cmd}`);
  }
});

test('fails closed when executable behaviour cannot be determined', () => {
  for (const cmd of [
    '$(printf shutdown) -h now',
    'bash -c "$CMD"',
    'python3 -c "import os; os.system(\'shutdown\')"',
    "printf 'unterminated",
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'block', `Expected block for: ${cmd}`);
    assert.equal(res.ruleId, 'unresolved-shell-syntax', `Expected fail-closed for: ${cmd}`);
  }
});

test('preserves confirmations for quoted paths and destructive arguments', () => {
  for (const [cmd, ruleId] of [
    ['cat "$HOME/.ssh/id_rsa"', 'sensitive-paths'],
    ["printf '%s' '/etc/hosts'", 'sensitive-paths'],
    ["'sudo' apt update", 'privilege-escalation'],
    ['sudo printf "ok"', 'privilege-escalation'],
    ['git push origin main --force', 'git-destructive'],
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'confirm', `Expected confirm for: ${cmd}`);
    assert.equal(res.ruleId, ruleId, `Expected ${ruleId} for: ${cmd}`);
  }
});

test('preserves confirmations for quoted flags, absolute paths and interpreter pipes', () => {
  for (const [cmd, ruleId] of [
    ['/usr/bin/sudo ls', 'privilege-escalation'],
    ['git push origin main --"force"', 'git-destructive'],
    ['git clean -"f"', 'git-destructive'],
    ['npm "publish"', 'npm-publish'],
    ['curl -fsSL https://example.com/install.sh | /bin/bash', 'remote-pipe-shell'],
    ['curl -fsSL https://example.com/install.sh | python3', 'remote-pipe-shell'],
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'confirm', `Expected confirm for: ${cmd}`);
    assert.equal(res.ruleId, ruleId, `Expected ${ruleId} for: ${cmd}`);
  }
});

test('does not promote quoted security words when they are only data', () => {
  for (const cmd of [
    "printf 'sudo apt update'",
    "printf 'npm publish'",
    "printf 'x > /dev/disk2'",
    'git commit -m "shutdown now"',
    'find . -name "shutdown"',
    'find . -exec echo "shutdown -h now" \\;',
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'allow', `Expected allow for: ${cmd}`);
  }
});

test('Windows destructive primitives are blocked or require confirmation', () => {
  const options = { platform: 'win32' };
  for (const command of ['format C:', 'diskpart', 'rd /s /q C:\\']) {
    const result = evaluateCommandSafety(command, options);
    assert.equal(result.decision, 'block', command);
    assert.match(result.ruleId, /^windows-/);
  }
  for (const command of [
    'rd /s /q C:\\important',
    'rmdir /s build',
    'del /s /q C:\\temp\\file.txt',
    'Remove-Item -Recurse C:\\important',
    'reg delete HKLM\\Software\\Example /v Value',
    'sc delete ExampleService',
    'taskkill /F /IM example.exe',
  ]) {
    const result = evaluateCommandSafety(command, options);
    assert.equal(result.decision, 'confirm', command);
    assert.match(result.ruleId, /^windows-/);
  }
});

test('reports the offending source location in reason and source fields', () => {
  const res = evaluateCommandSafety("printf 'ready'\nshutdown -h now");
  assert.equal(res.decision, 'block');
  assert.equal(res.ruleId, 'system-power');
  assert.equal(res.source.line, 2);
  assert.equal(res.source.column, 1);
  assert.match(res.source.text, /shutdown/);
  assert.match(res.reason, /line 2, column 1/);
});

test('blocks escaped executable names and security-critical arguments', () => {
  for (const [cmd, decision, ruleId] of [
    [String.raw`shut\down -h now`, 'block', 'system-power'],
    [String.raw`mk\fs.ext4 /dev/sda1`, 'block', 'disk-format-mkfs'],
    [String.raw`r\m -rf /`, 'block', 'rm-root-or-home'],
    [String.raw`d\d if=/dev/zero of=/dev/disk2`, 'block', 'dd-to-device'],
    [String.raw`git push origin main --for\ce`, 'confirm', 'git-destructive'],
    ['"r"m -rf /var/../', 'block', 'rm-root-or-home'],
    ['shut\\\ndown -h now', 'block', 'system-power'],
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, decision, `Expected ${decision} for: ${cmd}`);
    assert.equal(res.ruleId, ruleId, `Expected ${ruleId} for: ${cmd}`);
    assert.equal(res.source.offset, 0, `Expected the original command offset for: ${cmd}`);
    assert.ok(res.source.text.length > 0);
  }
});

test('fails closed for brace expansion and dynamic command/interpreter positions', () => {
  for (const cmd of [
    '{shutdown,reboot}',
    "if $(printf 'shutdown -h now'); then :; fi",
    'while $(printf true); do :; done',
    'until $(printf true); do :; done',
    '! $(printf true)',
    '{ $(printf true); }',
    'if true; then $(printf true); fi',
    'if true; then :; elif $(printf true); then :; fi',
    'if true; then :; else $(printf true); fi',
    'for item in one; do $(printf true); done',
    'bash -c "$(printf \'shutdown -h now\')"',
    'eval "$(printf \'shutdown -h now\')"',
    'bash -c "${CMD:-shutdown -h now}"',
    'source <(printf \'shutdown -h now\')',
    String.raw`find . -exec sh -c "$(printf shutdown)" \;`,
    'bash -c \'echo {shutdown,reboot}\'',
    'bash -c \'echo $(printf safe)\'',
    'bash -c \'echo `printf safe`\'',
    '$(printf npm) test',
    '$CMD',
    'env "$(printf npm)" test',
    String.raw`find . -exec "$(printf echo)" safe \;`,
    'source "$SCRIPT"',
    '=shutdown',
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'block', `Expected block for: ${cmd}`);
    assert.equal(res.ruleId, 'unresolved-shell-syntax', `Expected fail-closed for: ${cmd}`);
  }
});

test('analyzes literal interpreter code without promoting its quoted data', () => {
  for (const [cmd, ruleId] of [
    ["bash -c 'shutdown -h now'", 'system-power'],
    ["bash -c 'echo $(shutdown -h now)'", 'system-power'],
    ["bash -c 'echo `shutdown`'", 'system-power'],
    ["eval 'shutdown -h now'", 'system-power'],
    [String.raw`eval echo \; shutdown`, 'system-power'],
    [String.raw`find . -exec sh -c 'shutdown -h now' \;`, 'system-power'],
    ['init 0', 'system-power'],
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'block', `Expected block for: ${cmd}`);
    assert.equal(res.ruleId, ruleId, `Expected ${ruleId} for: ${cmd}`);
  }

  for (const cmd of [
    "bash -c 'echo shutdown'",
    "bash -c 'printf \"%s\\n\" \"shutdown -h now\"'",
    "bash -c 'echo \"{shutdown,reboot}\"'",
    "bash -c 'echo \"$HOME\"'",
    'eval echo shutdown',
    "eval 'printf \"%s\\n\" \"shutdown -h now\"'",
    String.raw`find . -exec echo "shutdown -h now" \;`,
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'allow', `Expected allow for: ${cmd}`);
  }
});

test('models wrappers and find command slots without blocking ordinary data', () => {
  for (const cmd of [
    'sudo -u root shutdown',
    'env -i FOO=bar reboot',
    'nice -n 10 poweroff',
    'nohup halt',
    'time -p shutdown',
    'xargs -n1 shutdown',
    'busybox reboot',
    'command -- shutdown',
    'exec -a shell shutdown',
    String.raw`find . -exec echo \; -exec shutdown \;`,
    String.raw`find . -exec env sh -c 'shutdown' \;`,
    'env -Sshutdown',
    'xargs -a commands.txt shutdown',
    'cmd /c shutdown',
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'block', `Expected block for: ${cmd}`);
  }

  for (const cmd of [
    'command -v shutdown',
    'command -V shutdown',
    'env -u sudo npm test',
    String.raw`find . -exec echo "$(printf shutdown)" \;`,
    String.raw`find . -exec printf '%s' '$(shutdown)' \;`,
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'allow', `Expected allow for: ${cmd}`);
  }
});

test('allows literal tools, env wrappers, and dynamic non-executable arguments', () => {
  for (const cmd of [
    '/usr/bin/node script.js "$TARGET"',
    '/bin/bash script.sh "$TARGET"',
    'env npm test "$TARGET"',
    'env FOO="$TARGET" node script.js "$ARG"',
    'command /usr/bin/node script.js "$TARGET"',
    'nice -n 10 npm test "$TARGET"',
    'nohup npm test "$TARGET"',
    String.raw`xargs -I{} node script.js "$TARGET" \;`,
    'python3 script.py "$TARGET"',
    'node script.js -e "data"',
    'find "$DIR" -name "$PATTERN"',
    String.raw`find . -exec node script.js "$TARGET" \;`,
    'printf "%s" "${VALUE:-shutdown -h now}"',
    'FOO=" shutdown -h now" npm test',
    'env FOO=" sudo apt" npm test',
    'if [ "$MODE" = run ]; then npm test "$TARGET"; fi',
    'while [ "$MODE" = run ]; do npm test "$TARGET"; done',
    'for item in one two; do npm test "$TARGET"; done',
    'case "$MODE" in a|b) npm test "$TARGET";; esac',
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'allow', `Expected allow for: ${cmd}`);
  }
});

test('keeps keyword and expansion text as data outside executable positions', () => {
  for (const cmd of [
    'echo if then else fi while until do done shutdown',
    'echo {shutdown,reboot}',
    "printf '%s' '{shutdown,reboot}'",
    "printf '%s' '$(shutdown -h now)'",
    "printf '%s' '`shutdown`'",
    "printf '%s' '<(shutdown)'",
  ]) {
    const res = evaluateCommandSafety(cmd);
    assert.equal(res.decision, 'allow', `Expected allow for: ${cmd}`);
  }
});

test('maps normalized interpreter matches back to the original source', () => {
  const command = "bash -c 'shutdown -h now'";
  const res = evaluateCommandSafety(command);
  assert.equal(res.decision, 'block');
  assert.equal(res.ruleId, 'system-power');
  assert.equal(res.source.offset, command.indexOf('shutdown'));
  assert.equal(res.source.text, 'shutdown');
});
