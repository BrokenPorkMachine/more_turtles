import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const unixInstaller = path.join(repoRoot, 'install', 'install.sh');
const powerShellInstaller = path.join(repoRoot, 'install', 'install.ps1');
const manifestTemplate = path.join(repoRoot, 'extension', 'native-host', 'com.turtles.agent.json.template');
const hasBash = fs.existsSync('/bin/bash');
const unixSkip = process.platform === 'win32'
  ? 'Unix installer tests require a Unix host'
  : hasBash ? false : 'bash is required';

function specialComponent(windows = false) {
  if (windows) return "repo $cash `tick` 100% & 'single'";
  return 'repo $cash `tick` 100% & <xml> "double" \'single\'';
}

function makeFixture(t, { windowsPaths = false } = {}) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'turtles-installer-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));

  const repo = path.join(temp, specialComponent(windowsPaths));
  const home = path.join(temp, `home ${specialComponent(windowsPaths)}`);
  const data = path.join(home, 'local data $cash `tick` 100% & <xml>');
  const workspace = path.join(temp, `workspace ${specialComponent(windowsPaths)}`);
  const workspaceLink = path.join(temp, `workspace-link ${specialComponent(windowsPaths)}`);

  fs.mkdirSync(path.join(repo, 'install'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'extension', 'native-host'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'daemon', 'src'), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const version = '9.8.7-test';
  fs.copyFileSync(unixInstaller, path.join(repo, 'install', 'install.sh'));
  fs.copyFileSync(powerShellInstaller, path.join(repo, 'install', 'install.ps1'));
  fs.copyFileSync(manifestTemplate, path.join(repo, 'extension', 'native-host', 'com.turtles.agent.json.template'));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version, type: 'module' }));
  fs.writeFileSync(path.join(repo, 'extension', 'native-host', 'host.js'), [
    "import fs from 'node:fs';",
    "import { runtimeMarker } from '../../daemon/src/helper.js';",
    "if (runtimeMarker !== 'copied-daemon') throw new Error('Missing copied daemon source');",
    'fs.writeFileSync(process.env.HOST_ARGS_FILE, JSON.stringify(process.argv.slice(2)));',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(repo, 'daemon', 'src', 'helper.js'), "export const runtimeMarker = 'copied-daemon';\n");
  fs.writeFileSync(path.join(repo, 'daemon', 'src', 'cli.js'), "console.log('fixture daemon');\n");
  fs.symlinkSync(workspace, workspaceLink, process.platform === 'win32' ? 'junction' : 'dir');

  return { temp, repo, home, data, workspace, workspaceLink, version };
}

function unixEnvironment(fixture, extra = {}) {
  return {
    ...process.env,
    HOME: fixture.home,
    XDG_DATA_HOME: fixture.data,
    ...extra,
  };
}

function runUnix(fixture, args, extraEnv = {}) {
  return spawnSync('/bin/bash', [path.join(fixture.repo, 'install', 'install.sh'), ...args], {
    env: unixEnvironment(fixture, extraEnv),
    encoding: 'utf8',
    timeout: 20000,
  });
}

function nativeManifestPath(fixture, browser = 'chrome') {
  const relative = process.platform === 'darwin'
    ? browser === 'chrome'
      ? 'Library/Application Support/Google/Chrome/NativeMessagingHosts/com.turtles.agent.json'
      : browser === 'edge'
        ? 'Library/Application Support/Microsoft Edge/NativeMessagingHosts/com.turtles.agent.json'
        : 'Library/Application Support/Chromium/NativeMessagingHosts/com.turtles.agent.json'
    : browser === 'chrome'
      ? '.config/google-chrome/NativeMessagingHosts/com.turtles.agent.json'
      : browser === 'edge'
        ? '.config/microsoft-edge/NativeMessagingHosts/com.turtles.agent.json'
        : '.config/chromium/NativeMessagingHosts/com.turtles.agent.json';
  return path.join(fixture.home, relative);
}

function wrapperPath(fixture) {
  return path.join(fixture.data, 'turtles', 'native-host', 'host-wrapper.sh');
}

function appRoot(fixture) {
  return path.join(fixture.data, 'turtles', 'agent');
}

function appDir(fixture) {
  return path.join(appRoot(fixture), fixture.version);
}

function installedHostPath(fixture) {
  return path.join(appDir(fixture), 'extension', 'native-host', 'host.js');
}

function configPath(fixture) {
  return path.join(fixture.home, '.turtles-agent', 'config.json');
}

function dryRunBlocks(output) {
  const blocks = new Map();
  const pattern = /^--- BEGIN (.+) ---\r?\n([\s\S]*?)^--- END ---\r?$/gm;
  for (const match of output.matchAll(pattern)) blocks.set(match[1], match[2]);
  return blocks;
}

function quoteSystemd(value, execArgument = false) {
  let out = '';
  for (const char of Array.from(value)) {
    if (char === '%') out += '%%';
    else if (char === '$') out += execArgument ? '$$' : '$';
    else if (char === '\\') out += '\\\\';
    else if (char === '"') out += '\\"';
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else {
      const code = char.codePointAt(0);
      out += code < 32 || code === 127 ? `\\x${code.toString(16).padStart(2, '0')}` : char;
    }
  }
  return `"${out}"`;
}

function forceUname(fixture, value) {
  const bin = path.join(fixture.temp, `fake-bin-${value}`);
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'uname'), `#!/bin/sh\nprintf '%s\\n' '${value}'\n`, { mode: 0o700 });
  return `${bin}${path.delimiter}${process.env.PATH}`;
}

function assertSuccess(result) {
  assert.equal(result.status, 0, `installer failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
}

test('Unix native-host install keeps extension ID optional and handles special paths', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  const args = ['alpha', 'two words', '$dollar', '`tick`', '100%', '&', '<xml>', '\'single\'', '"double"', ''];
  const result = runUnix(fixture, ['--no-service', '--workspace', fixture.workspaceLink]);

  assertSuccess(result);
  assert.doesNotMatch(result.stdout, /Paste your Extension ID/);

  const manifest = JSON.parse(fs.readFileSync(nativeManifestPath(fixture), 'utf8'));
  assert.equal(manifest.name, 'com.turtles.agent');
  assert.equal(manifest.type, 'stdio');
  assert.deepEqual(manifest.allowed_origins, []);
  assert.equal(manifest.path, wrapperPath(fixture));
  assert.equal(fs.existsSync(path.join(fixture.repo, 'extension', 'native-host', 'host-wrapper.sh')), false);
  assert.equal(fs.existsSync(installedHostPath(fixture)), true);
  assert.equal(fs.existsSync(path.join(appDir(fixture), 'daemon', 'src', 'helper.js')), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(appDir(fixture), 'package.json'), 'utf8')).type, 'module');

  const config = JSON.parse(fs.readFileSync(configPath(fixture), 'utf8'));
  assert.equal(config.workspaceRoot, fs.realpathSync(fixture.workspace));
  assert.match(config.token, /^[a-f0-9]{64}$/);
  assert.equal(fs.statSync(path.dirname(configPath(fixture))).mode & 0o777, 0o700);
  assert.equal(fs.statSync(configPath(fixture)).mode & 0o777, 0o600);

  const argsFile = path.join(fixture.temp, 'wrapper-args.json');
  const wrapped = spawnSync(manifest.path, args, {
    env: { ...process.env, HOST_ARGS_FILE: argsFile },
    encoding: 'utf8',
    timeout: 10000,
  });
  assertSuccess(wrapped);
  assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), args);
});

test('Unix installed host keeps working after the source checkout is moved', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  assertSuccess(runUnix(fixture, ['--no-service']));

  const manifest = JSON.parse(fs.readFileSync(nativeManifestPath(fixture), 'utf8'));
  assert.equal(fs.existsSync(installedHostPath(fixture)), true);
  assert.deepEqual(fs.readdirSync(path.join(appDir(fixture), 'extension')), ['native-host']);
  assert.deepEqual(fs.readdirSync(path.join(appDir(fixture), 'extension', 'native-host')), ['host.js']);
  assert.equal(fs.existsSync(path.join(appDir(fixture), 'extension', 'background.js')), false);
  assert.equal(fs.existsSync(path.join(appDir(fixture), 'extension', 'manifest.json')), false);

  const movedRepo = path.join(fixture.temp, `moved checkout ${specialComponent()}`);
  fs.renameSync(fixture.repo, movedRepo);
  assert.equal(fs.existsSync(fixture.repo), false);
  assert.equal(fs.existsSync(movedRepo), true);

  const argsFile = path.join(fixture.temp, 'relocated-wrapper-args.json');
  const wrapped = spawnSync(manifest.path, ['after', 'checkout', '$move'], {
    env: { ...process.env, HOST_ARGS_FILE: argsFile },
    encoding: 'utf8',
    timeout: 10000,
  });
  assertSuccess(wrapped);
  assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), ['after', 'checkout', '$move']);
});

test('Unix host-only install does not create ~/.turtles-agent', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  const result = runUnix(fixture, ['--no-service']);
  assertSuccess(result);
  assert.equal(fs.existsSync(path.join(fixture.home, '.turtles-agent')), false);
  assert.equal(fs.existsSync(wrapperPath(fixture)), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(nativeManifestPath(fixture), 'utf8')).allowed_origins, []);
});

test('Unix extension IDs are validated against the a-p alphabet', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  const id = 'a'.repeat(32);
  let result = runUnix(fixture, ['--no-service', '--extension-id', id]);
  assertSuccess(result);
  assert.deepEqual(JSON.parse(fs.readFileSync(nativeManifestPath(fixture), 'utf8')).allowed_origins, [
    `chrome-extension://${id}/`,
  ]);

  const invalidHome = path.join(fixture.temp, 'invalid-home');
  const invalidFixture = { ...fixture, home: invalidHome, data: path.join(invalidHome, 'data') };
  fs.mkdirSync(invalidHome, { recursive: true });
  result = runUnix(invalidFixture, ['--no-service', '--extension-id', 'z'.repeat(32)]);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /letters a-p/);
  assert.equal(fs.existsSync(wrapperPath(invalidFixture)), false);
  assert.equal(fs.existsSync(nativeManifestPath(invalidFixture)), false);
});

test('Unix dry-run validates and prints launchd XML without writing files', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  const result = runUnix(fixture, [
    '--dry-run',
    '--extension-id', 'a'.repeat(32),
    '--workspace', fixture.workspaceLink,
  ], { PATH: forceUname(fixture, 'Darwin') });
  assertSuccess(result);

  const blocks = dryRunBlocks(result.stdout);
  const plistPath = path.join(fixture.home, 'Library', 'LaunchAgents', 'com.turtles.daemon.plist');
  const plist = blocks.get(plistPath);
  assert.ok(plist, 'launchd plist was not printed');
  assert.match(plist, /&amp;/);
  assert.match(plist, /&lt;xml&gt;/);
  assert.match(plist, /&quot;double&quot;/);
  assert.match(plist, /&apos;single&apos;/);

  const python = spawnSync('python3', ['-c', 'import json,plistlib,sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))'], {
    input: plist,
    encoding: 'utf8',
  });
  assertSuccess(python);
  const parsed = JSON.parse(python.stdout);
  assert.equal(parsed.ProgramArguments[1], path.join(appDir(fixture), 'daemon', 'src', 'cli.js'));
  assert.deepEqual(parsed.ProgramArguments.slice(2), ['--workspace', fs.realpathSync(fixture.workspace)]);
  assert.equal(parsed.WorkingDirectory, appDir(fixture));
  assert.equal(parsed.StandardOutPath, path.join(fixture.home, '.turtles-agent', 'daemon.log'));
  assert.equal(parsed.StandardErrorPath, path.join(fixture.home, '.turtles-agent', 'daemon-error.log'));

  assert.equal(fs.existsSync(plistPath), false);
  assert.equal(fs.existsSync(appRoot(fixture)), false);
  assert.equal(fs.existsSync(wrapperPath(fixture)), false);
  assert.equal(fs.existsSync(nativeManifestPath(fixture)), false);
  assert.equal(fs.existsSync(configPath(fixture)), false);
  assert.equal(fs.existsSync(path.join(fixture.repo, 'extension', 'native-host', 'host-wrapper.sh')), false);
});

test('Unix dry-run escapes systemd arguments, specifiers, and log paths', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  const result = runUnix(fixture, [
    '--dry-run',
    '--workspace', fixture.workspaceLink,
  ], { PATH: forceUname(fixture, 'Linux') });
  assertSuccess(result);

  const unitPath = path.join(fixture.home, '.config', 'systemd', 'user', 'com.turtles.daemon.service');
  const unit = dryRunBlocks(result.stdout).get(unitPath);
  assert.ok(unit, 'systemd unit was not printed');
  const nodePath = spawnSync('/bin/bash', ['-c', 'type -P node'], {
    env: unixEnvironment(fixture, { PATH: forceUname(fixture, 'Linux') }),
    encoding: 'utf8',
  });
  assertSuccess(nodePath);
  const expectedExec = [
    quoteSystemd(nodePath.stdout.trim(), true),
    quoteSystemd(path.join(appDir(fixture), 'daemon', 'src', 'cli.js'), true),
    quoteSystemd('--workspace', true),
    quoteSystemd(fs.realpathSync(fixture.workspace), true),
  ].join(' ');
  assert.ok(unit.includes(`ExecStart=${expectedExec}`), `unexpected ExecStart:\n${unit}`);
  assert.ok(unit.includes(`WorkingDirectory=${quoteSystemd(appDir(fixture))}`));
  assert.ok(unit.includes(`StandardOutput=append:${quoteSystemd(path.join(fixture.home, '.turtles-agent', 'daemon.log'))}`));
  assert.ok(unit.includes(`StandardError=append:${quoteSystemd(path.join(fixture.home, '.turtles-agent', 'daemon-error.log'))}`));
  assert.equal(fs.existsSync(unitPath), false);
  assert.equal(fs.existsSync(appRoot(fixture)), false);
  assert.equal(fs.existsSync(wrapperPath(fixture)), false);
  assert.equal(fs.existsSync(configPath(fixture)), false);
});

test('Unix rejects Node older than 20 before writing anything', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  const bin = path.join(fixture.temp, 'old-node-bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nprintf \'v18.19.0\\n\'\n', { mode: 0o700 });
  const result = runUnix(fixture, ['--no-service'], { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, /requires >= 20/);
  assert.equal(fs.existsSync(wrapperPath(fixture)), false);
  assert.equal(fs.existsSync(appRoot(fixture)), false);
  assert.equal(fs.existsSync(nativeManifestPath(fixture)), false);
  assert.equal(fs.existsSync(path.join(fixture.home, '.turtles-agent')), false);
});

test('Unix rejects invalid manifest JSON before browser registration', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  fs.writeFileSync(path.join(fixture.repo, 'extension', 'native-host', 'com.turtles.agent.json.template'), '{ invalid json');
  const result = runUnix(fixture, ['--no-service']);
  assert.notEqual(result.status, 0);
  assert.equal(fs.existsSync(nativeManifestPath(fixture)), false);
});

test('Unix uninstall preview is non-destructive and real uninstall removes wrappers and runtime', { skip: unixSkip }, (t) => {
  const fixture = makeFixture(t);
  assertSuccess(runUnix(fixture, ['--no-service', '--workspace', fixture.workspace]));
  const legacy = path.join(fixture.repo, 'extension', 'native-host', 'host-wrapper.sh');
  fs.writeFileSync(legacy, '#!/usr/bin/env bash\n# Auto-generated by install.sh — do not edit manually\n');

  let result = runUnix(fixture, ['--uninstall', '--dry-run']);
  assertSuccess(result);
  assert.equal(fs.existsSync(wrapperPath(fixture)), true);
  assert.equal(fs.existsSync(appRoot(fixture)), true);
  assert.equal(fs.existsSync(nativeManifestPath(fixture)), true);
  assert.equal(fs.existsSync(legacy), true);

  result = runUnix(fixture, ['--uninstall']);
  assertSuccess(result);
  assert.equal(fs.existsSync(wrapperPath(fixture)), false);
  assert.equal(fs.existsSync(appRoot(fixture)), false);
  assert.equal(fs.existsSync(nativeManifestPath(fixture)), false);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(configPath(fixture)), true, 'uninstall must preserve user configuration');
});

test('PowerShell installer statically uses safe env-based JS, UTF-8, WhatIf, and task logs', () => {
  const source = fs.readFileSync(powerShellInstaller, 'utf8');
  assert.match(source, /SupportsShouldProcess/);
  assert.match(source, /ShouldProcess\(/);
  assert.match(source, /TURTLES_CONFIG_FILE/);
  assert.match(source, /TURTLES_WORKSPACE/);
  assert.doesNotMatch(source, /const p = '\$\(/);
  assert.doesNotMatch(source, /workspaceRoot = '\$\(/);
  assert.doesNotMatch(source, /-Encoding\s+ASCII/i);
  assert.doesNotMatch(source, /Read-Host/);
  assert.match(source, /Replace\('%', '%%'\)/);
  assert.match(source, /chcp 65001/);
  assert.match(source, /DisableDelayedExpansion/);
  assert.match(source, /Join-Path \$env:LOCALAPPDATA "Turtles\\NativeHost"/);
  assert.match(source, /RedirectStandardOutput/);
  assert.match(source, /RedirectStandardError/);
  assert.match(source, /daemon-wrapper\.ps1/);
  assert.match(source, /function Install-Runtime/);
  assert.match(source, /TURTLES_PACKAGE_JSON/);
  assert.match(source, /\$script:InstalledHostJs\.Replace/);
  assert.match(source, /\.turtles-runtime\.json/);
  assert.ok(source.indexOf('Test-ManifestJson $json') < source.indexOf('New-ItemProperty -Path $regPath'));
});

function findPowerShell() {
  for (const command of ['pwsh', 'powershell']) {
    const result = spawnSync(command, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      encoding: 'utf8',
      timeout: 10000,
    });
    if (result.status === 0) return command;
  }
  return null;
}

test('PowerShell parser accepts the installer when PowerShell is available', (t) => {
  const command = findPowerShell();
  if (!command) return t.skip('PowerShell is not installed');
  const script = "$errors=$null; [Management.Automation.Language.Parser]::ParseFile($env:TURTLES_TEST_INSTALLER,[ref]$null,[ref]$errors) | Out-Null; if ($errors.Count) { $errors | Out-String | Write-Error; exit 1 }";
  const result = spawnSync(command, ['-NoProfile', '-Command', script], {
    env: { ...process.env, TURTLES_TEST_INSTALLER: powerShellInstaller },
    encoding: 'utf8',
    timeout: 10000,
  });
  assertSuccess(result);
});

test('PowerShell -WhatIf performs no host, config, or wrapper writes', (t) => {
  const command = findPowerShell();
  if (!command) return t.skip('PowerShell is not installed');
  const fixture = makeFixture(t, { windowsPaths: process.platform === 'win32' });
  const appData = path.join(fixture.home, 'AppData', 'Roaming $cash `tick` 100% &');
  const localAppData = path.join(fixture.home, 'AppData', 'Local $cash `tick` 100% &');
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });

  const result = spawnSync(command, [
    '-NoProfile', '-File', path.join(fixture.repo, 'install', 'install.ps1'),
    '-WhatIf', '-NoService', '-Workspace', fixture.workspaceLink,
  ], {
    env: {
      ...process.env,
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
      USERPROFILE: fixture.home,
    },
    encoding: 'utf8',
    timeout: 20000,
  });
  assertSuccess(result);
  assert.match(result.stdout + result.stderr, /What if/i);
  assert.equal(fs.existsSync(path.join(appData, 'Turtles')), false);
  assert.equal(fs.existsSync(path.join(localAppData, 'Turtles')), false);
  assert.equal(fs.existsSync(configPath(fixture)), false);
  assert.equal(fs.existsSync(path.join(fixture.repo, 'extension', 'native-host', 'host-wrapper.bat')), false);
});
