<#
.SYNOPSIS
  Turtles Terminal Agent — Windows Installer

.DESCRIPTION
  Registers the Chrome/Edge Native Messaging Host so the extension can auto-
  start the daemon. Optionally installs a Windows Task Scheduler task so the
  daemon runs at login in the background. Use -WhatIf to preview all changes
  without writing files, editing the registry, or changing scheduled tasks.

.PARAMETER ExtensionId
  Your Chrome/Edge Extension ID (32 lowercase letters a-p). Read from
  chrome://extensions after loading the extension unpacked. If omitted, the
  native host is installed with no allowed extension origins.

.PARAMETER Browser
  Which browser(s) to register for. Options: Chrome, Edge, Chromium, All.
  Defaults to Chrome.

.PARAMETER Workspace
  Optional workspace root path to restrict the daemon.

.PARAMETER NoService
  Skip Task Scheduler installation (daemon starts on-demand only).

.PARAMETER Uninstall
  Remove all native host registrations and the Task Scheduler task.

.EXAMPLE
  .\install.ps1 -ExtensionId abcdefghijklmnopabcdefghijklmnop
  .\install.ps1 -ExtensionId abcdefghijklmnopabcdefghijklmnop -Browser All -Workspace C:\Projects
  .\install.ps1 -WhatIf -NoService
  .\install.ps1 -Uninstall
#>

[CmdletBinding(SupportsShouldProcess)]
param(
  [string]$ExtensionId = "",
  [ValidateSet("Chrome","Edge","Chromium","All")]
  [string]$Browser = "Chrome",
  [string]$Workspace = "",
  [switch]$NoService,
  [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$script:InstallerCmdlet = $PSCmdlet
$script:NodePath = ""

$ScriptDir  = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot   = Split-Path -Parent $ScriptDir
$HostJs     = Join-Path $RepoRoot "extension\native-host\host.js"
$PackageJson = Join-Path $RepoRoot "package.json"
$Template   = Join-Path $RepoRoot "extension\native-host\com.turtles.agent.json.template"
$HostName   = "com.turtles.agent"
$TaskName   = "TurtlesAgentDaemon"
$script:AppVersion = ""
$script:AppRoot = ""
$script:AppDir = ""
$script:InstalledHostJs = ""
$script:DaemonCli = ""

function Write-Green ($msg) { Write-Host "✔ $msg" -ForegroundColor Green }
function Write-Yellow ($msg) { Write-Host "⚠ $msg" -ForegroundColor Yellow }
function Write-Blue ($msg) { Write-Host "ℹ $msg" -ForegroundColor Cyan }
function Write-Red ($msg) { Write-Host "✘ $msg" -ForegroundColor Red }

function Test-InstallerChange([string]$Target, [string]$Action) {
  return $script:InstallerCmdlet.ShouldProcess($Target, $Action)
}

function Write-Utf8File([string]$Path, [string]$Content, [bool]$Bom = $false) {
  $directory = Split-Path -Parent $Path
  $tmp = Join-Path $directory (".{0}.{1}.tmp" -f (Split-Path -Leaf $Path), [Guid]::NewGuid().ToString("N"))
  try {
    [IO.File]::WriteAllText($tmp, $Content, [Text.UTF8Encoding]::new($Bom))
    if (Test-Path -LiteralPath $Path) {
      [IO.File]::Replace($tmp, $Path, $null)
    } else {
      [IO.File]::Move($tmp, $Path)
    }
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  }
}

function Remove-FileIfPresent([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  if (Test-InstallerChange $Path "Remove file") {
    Remove-Item -LiteralPath $Path -Force
    Write-Green "Removed $Path"
  }
}

function Remove-DirectoryIfEmpty([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Container)) { return }
  if (@(Get-ChildItem -LiteralPath $Path -Force).Count -ne 0) { return }
  if (Test-InstallerChange $Path "Remove empty directory") {
    Remove-Item -LiteralPath $Path -Force
    Write-Green "Removed empty directory $Path"
  }
}

# ── Registry paths for each browser ──────────────────────────────────────────
function Get-RegistryPath([string]$b) {
  switch ($b) {
    "Chrome"   { return "HKCU:\SOFTWARE\Google\Chrome\NativeMessagingHosts\$HostName" }
    "Edge"     { return "HKCU:\SOFTWARE\Microsoft\Edge\NativeMessagingHosts\$HostName" }
    "Chromium" { return "HKCU:\SOFTWARE\Chromium\NativeMessagingHosts\$HostName" }
  }
}

function Get-BrowserList {
  if ($Browser -eq "All") { return @("Chrome","Edge","Chromium") }
  return @($Browser)
}

# ── Node.js check ─────────────────────────────────────────────────────────────
function Assert-Node {
  try {
    $command = Get-Command node -CommandType Application -ErrorAction Stop
  } catch {
    Write-Red "Node.js is not installed or not on PATH."
    Write-Host "   Install Node.js >= 20 from https://nodejs.org and re-run this script."
    exit 1
  }

  $script:NodePath = $command.Source
  $ver = & $script:NodePath --version 2>&1
  if ($LASTEXITCODE -ne 0) {
    Write-Red "Could not determine the Node.js version."
    exit 1
  }
  $verText = ($ver | Out-String).Trim()
  if ($verText -notmatch '^v([0-9]+)\.') {
    Write-Red "Unrecognized Node.js version: $verText"
    exit 1
  }
  if ([int]$Matches[1] -lt 20) {
    Write-Red "Node.js $verText detected — Turtles requires >= 20."
    Write-Host "   Install Node.js >= 20 from https://nodejs.org and re-run this script."
    exit 1
  }
  Write-Green "Node.js $verText"
}

function Invoke-NodeScript([string]$Source, [hashtable]$Environment) {
  $previous = @{}
  try {
    foreach ($name in $Environment.Keys) {
      $previous[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
      [Environment]::SetEnvironmentVariable($name, [string]$Environment[$name], "Process")
    }
    & $script:NodePath --input-type=commonjs -e $Source
    if ($LASTEXITCODE -ne 0) { throw "Node.js helper failed with exit code $LASTEXITCODE." }
  } finally {
    foreach ($name in $previous.Keys) {
      [Environment]::SetEnvironmentVariable($name, $previous[$name], "Process")
    }
  }
}

# ── Versioned relocatable runtime ─────────────────────────────────────────────
function Resolve-RuntimePaths {
  $script:AppRoot = Join-Path $env:LOCALAPPDATA "Turtles\Agent"
  $source = @'
const fs = require('fs');
const pkg = JSON.parse(fs.readFileSync(process.env.TURTLES_PACKAGE_JSON, 'utf8'));
if (typeof pkg.version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(pkg.version)) {
  throw new Error('Invalid package version.');
}
process.stdout.write(pkg.version);
'@
  $script:AppVersion = [string](Invoke-NodeScript $source @{ TURTLES_PACKAGE_JSON = $PackageJson })
  $script:AppDir = Join-Path $script:AppRoot $script:AppVersion
  $script:InstalledHostJs = Join-Path $script:AppDir "extension\native-host\host.js"
  $script:DaemonCli = Join-Path $script:AppDir "daemon\src\cli.js"
}

function Install-Runtime {
  if (-not (Test-InstallerChange $script:AppDir "Install versioned runtime")) {
    Write-Blue "Would install versioned runtime $script:AppVersion → $script:AppDir"
    return
  }

  New-Item -ItemType Directory -Force -Path $script:AppRoot | Out-Null
  $stage = Join-Path $script:AppRoot (".runtime-" + [Guid]::NewGuid().ToString("N"))
  $backup = $null
  try {
    New-Item -ItemType Directory -Path $stage | Out-Null
    $stageHostDir = Join-Path $stage "extension\native-host"
    $stageDaemonDir = Join-Path $stage "daemon"
    New-Item -ItemType Directory -Path $stageHostDir, $stageDaemonDir | Out-Null
    Copy-Item -LiteralPath $HostJs -Destination (Join-Path $stageHostDir "host.js")
    Copy-Item -LiteralPath (Join-Path $RepoRoot "daemon\src") -Destination (Join-Path $stageDaemonDir "src") -Recurse

    $runtimePackage = @{
      name = "turtles-terminal-agent-runtime"
      version = $script:AppVersion
      private = $true
      type = "module"
    } | ConvertTo-Json
    Write-Utf8File -Path (Join-Path $stage "package.json") -Content ($runtimePackage + "`n")
    Write-Utf8File -Path (Join-Path $stage ".turtles-runtime.json") -Content ((@{
      name = "turtles-terminal-agent-runtime"
      version = $script:AppVersion
    } | ConvertTo-Json -Compress) + "`n")

    & $script:NodePath --check (Join-Path $stageHostDir "host.js")
    if ($LASTEXITCODE -ne 0) { throw "Copied native host failed JavaScript validation." }
    & $script:NodePath --check (Join-Path $stageDaemonDir "src\cli.js")
    if ($LASTEXITCODE -ne 0) { throw "Copied daemon CLI failed JavaScript validation." }

    if (Test-Path -LiteralPath $script:AppDir) {
      $backup = Join-Path $script:AppRoot (".{0}.backup-{1}" -f $script:AppVersion, [Guid]::NewGuid().ToString("N"))
      Move-Item -LiteralPath $script:AppDir -Destination $backup
    }
    try {
      Move-Item -LiteralPath $stage -Destination $script:AppDir
    } catch {
      if ($null -ne $backup) { Move-Item -LiteralPath $backup -Destination $script:AppDir }
      throw
    }
    if ($null -ne $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
  } finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
  }
  Write-Green "Installed versioned runtime $script:AppVersion → $script:AppDir"
}

function Remove-Runtime {
  $root = Join-Path $env:LOCALAPPDATA "Turtles\Agent"
  if (-not (Test-Path -LiteralPath $root -PathType Container)) { return }
  $runtimes = @(Get-ChildItem -LiteralPath $root -Directory -Force | Where-Object {
    Test-Path -LiteralPath (Join-Path $_.FullName ".turtles-runtime.json")
  })
  foreach ($runtime in $runtimes) {
    if (Test-InstallerChange $runtime.FullName "Remove versioned runtime") {
      Remove-Item -LiteralPath $runtime.FullName -Recurse -Force
      Write-Green "Removed versioned runtime $($runtime.FullName)"
    }
  }
  Remove-DirectoryIfEmpty $root
}

# ── Create a UTF-8 host wrapper outside the checkout ──────────────────────────
function New-HostWrapper {
  $wrapperDir = Join-Path $env:LOCALAPPDATA "Turtles\NativeHost"
  $wrapperPath = Join-Path $wrapperDir "host-wrapper.bat"
  # Percent signs are expanded by cmd.exe even inside quoted paths. Delayed
  # expansion is disabled so exclamation marks remain literal.
  $nodeLiteral = $script:NodePath.Replace('%', '%%')
  $hostLiteral = $script:InstalledHostJs.Replace('%', '%%')
  $content = "@echo off`r`nsetlocal DisableDelayedExpansion`r`nchcp 65001 >nul`r`n`"$nodeLiteral`" `"$hostLiteral`" %*`r`nexit /b `$ERRORLEVEL%`r`n"

  if (Test-InstallerChange $wrapperDir "Create directory") {
    New-Item -ItemType Directory -Force -Path $wrapperDir | Out-Null
  }
  if (Test-InstallerChange $wrapperPath "Write host wrapper") {
    Write-Utf8File -Path $wrapperPath -Content $content
  }
  return $wrapperPath
}

# ── Validate and write native host manifests before registry registration ─────
function Test-ManifestJson([string]$Json) {
  if ($Json.Contains("__HOST_PATH__") -or $Json.Contains("__EXTENSION_ORIGIN__")) {
    throw "Unresolved native messaging manifest placeholder."
  }
  $manifest = $Json | ConvertFrom-Json
  if ($manifest.name -ne $HostName -or $manifest.type -ne "stdio") {
    throw "Invalid native messaging manifest name or type."
  }
  if (-not [IO.Path]::IsPathRooted($manifest.path)) {
    throw "Native messaging host path must be absolute."
  }
  if ($manifest.allowed_origins -isnot [Array]) {
    throw "Native messaging allowed_origins must be an array."
  }
  foreach ($origin in @($manifest.allowed_origins)) {
    if ($origin -notmatch '^chrome-extension://[a-p]{32}/$') {
      throw "Invalid native messaging allowed origin: $origin"
    }
  }
}

function Install-HostForBrowser([string]$b, [string]$extensionId, [string]$wrapperPath) {
  $manifestDir = Join-Path $env:APPDATA "Turtles\NativeHost"
  $manifestPath = Join-Path $manifestDir "$HostName.json"
  $origins = @()
  if ($extensionId -ne "") { $origins = @("chrome-extension://$extensionId/") }

  $manifest = Get-Content -LiteralPath $Template -Raw | ConvertFrom-Json
  $manifest.path = $wrapperPath
  $manifest.allowed_origins = $origins
  $json = ($manifest | ConvertTo-Json -Depth 10) + "`n"
  Test-ManifestJson $json

  if (Test-InstallerChange $manifestDir "Create directory") {
    New-Item -ItemType Directory -Force -Path $manifestDir | Out-Null
  }
  if (Test-InstallerChange $manifestPath "Write native host manifest") {
    Write-Utf8File -Path $manifestPath -Content $json
  }

  $regPath = Get-RegistryPath $b
  if (Test-InstallerChange $regPath "Create native host registry key") {
    New-Item -Path $regPath -Force | Out-Null
  }
  # Browsers read the registry key's unnamed default value.
  if (Test-InstallerChange "$regPath\(Default)" "Register native host manifest") {
    New-ItemProperty -Path $regPath -Name "(Default)" -Value $manifestPath -PropertyType String -Force | Out-Null
  }

  if ($WhatIfPreference) {
    Write-Blue "Would register for $b → $regPath"
  } else {
    Write-Green "Registered for $b → $regPath"
  }
}

# ── Workspace config uses environment values, never generated JS literals ────
function Save-WorkspaceConfig([string]$ConfigDir) {
  $configFile = Join-Path $ConfigDir "config.json"
  if (-not (Test-InstallerChange $configFile "Write workspace configuration")) { return }

  $nodeSrc = @'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const p = process.env.TURTLES_CONFIG_FILE;
let current = {};
if (fs.existsSync(p)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed;
  } catch {}
}
const config = {
  ...current,
  token: current.token || crypto.randomBytes(32).toString('hex'),
  workspaceRoot: process.env.TURTLES_WORKSPACE,
  port: current.port || 47391,
  defaultTimeoutMs: current.defaultTimeoutMs || 60000,
  maxOutputBytes: current.maxOutputBytes || 32768,
};
const json = JSON.stringify(config, null, 2) + '\n';
const dir = path.dirname(p);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
fs.chmodSync(dir, 0o700);
const tmp = path.join(dir, `.config.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
try {
  fs.writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  fs.copyFileSync(tmp, p);
  fs.chmodSync(p, 0o600);
} finally {
  fs.rmSync(tmp, { force: true });
}
'@
  Invoke-NodeScript $nodeSrc @{
    TURTLES_CONFIG_FILE = $configFile
    TURTLES_WORKSPACE = $Workspace
  }
  Write-Green "Workspace root saved: $Workspace"
}

# ── Stable Task Scheduler wrapper with stdout/stderr log redirection ──────────
function New-ServiceWrapper([string]$ConfigDir) {
  $wrapperPath = Join-Path $ConfigDir "daemon-wrapper.ps1"
  $serviceWorkspace = $null
  if (-not [string]::IsNullOrWhiteSpace($Workspace)) { $serviceWorkspace = $Workspace }
  $config = [ordered]@{
    nodePath = $script:NodePath
    daemonCli = $script:DaemonCli
    workspace = $serviceWorkspace
    repoRoot = $script:AppDir
    logFile = Join-Path $ConfigDir "daemon.log"
    errorLogFile = Join-Path $ConfigDir "daemon-error.log"
  }
  $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($config | ConvertTo-Json -Compress -Depth 5)))
  $content = @'
$config = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__TURTLES_CONFIG_BASE64__')) | ConvertFrom-Json

function ConvertTo-WindowsArgument([string]$Value) {
  $Value = $Value -replace '(\\*)"', '$1$1\"'
  $Value = $Value -replace '(\\+)$', '$1$1'
  return '"' + $Value + '"'
}

$arguments = ConvertTo-WindowsArgument $config.daemonCli
if ($null -ne $config.workspace -and $config.workspace -ne '') {
  $arguments += ' ' + (ConvertTo-WindowsArgument '--workspace')
  $arguments += ' ' + (ConvertTo-WindowsArgument $config.workspace)
}
$process = Start-Process `
  -FilePath $config.nodePath `
  -ArgumentList $arguments `
  -WorkingDirectory $config.repoRoot `
  -RedirectStandardOutput $config.logFile `
  -RedirectStandardError $config.errorLogFile `
  -NoNewWindow -Wait -PassThru
exit $process.ExitCode
'@
  $content = $content.Replace('__TURTLES_CONFIG_BASE64__', $encoded)

  $tokens = $null
  $parseErrors = $null
  [Management.Automation.Language.Parser]::ParseInput($content, [ref]$tokens, [ref]$parseErrors) | Out-Null
  if ($parseErrors.Count -gt 0) { throw "Generated service wrapper is not valid PowerShell." }

  if (Test-InstallerChange $wrapperPath "Write service wrapper") {
    # Windows PowerShell needs a BOM to read non-ASCII source reliably.
    Write-Utf8File -Path $wrapperPath -Content $content -Bom $true
  }
  return $wrapperPath
}

# ── Uninstall ─────────────────────────────────────────────────────────────────
if ($Uninstall) {
  Write-Host ""
  Write-Blue "Uninstalling Turtles..."
  foreach ($b in @("Chrome","Edge","Chromium")) {
    $rp = Get-RegistryPath $b
    if (Test-Path $rp) {
      if (Test-InstallerChange $rp "Remove native host registry key") {
        Remove-Item -Path $rp -Recurse -Force
        Write-Green "Removed registry key: $rp"
      }
    }
  }

  $manifestDir = Join-Path $env:APPDATA "Turtles\NativeHost"
  Remove-FileIfPresent (Join-Path $manifestDir "$HostName.json")
  Remove-DirectoryIfEmpty $manifestDir
  Remove-DirectoryIfEmpty (Split-Path -Parent $manifestDir)

  $wrapperDir = Join-Path $env:LOCALAPPDATA "Turtles\NativeHost"
  Remove-FileIfPresent (Join-Path $wrapperDir "host-wrapper.bat")
  Remove-DirectoryIfEmpty $wrapperDir
  Remove-Runtime
  Remove-DirectoryIfEmpty (Join-Path $env:LOCALAPPDATA "Turtles")

  # Clean up wrappers created by older installers, but preserve user config/logs.
  $legacyWrapper = Join-Path (Split-Path $HostJs) "host-wrapper.bat"
  if (Test-Path -LiteralPath $legacyWrapper) {
    $legacyContent = Get-Content -LiteralPath $legacyWrapper -Raw
    if ($legacyContent.Contains($HostJs) -and $legacyContent.Contains('%*')) {
      Remove-FileIfPresent $legacyWrapper
    }
  }
  Remove-FileIfPresent (Join-Path $env:USERPROFILE ".turtles-agent\daemon-wrapper.ps1")

  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    if (Test-InstallerChange $TaskName "Remove scheduled task") {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
      Write-Green "Removed Task Scheduler task"
    }
  }
  if ($WhatIfPreference) {
    Write-Blue "What-if complete; no changes made."
  } else {
    Write-Green "Uninstall complete."
  }
  exit 0
}

# ── Main install ──────────────────────────────────────────────────────────────
Write-Host ""
Write-Host "════════════════════════════════════════════════════"
Write-Host "  Turtles Terminal Agent — Windows Installer"
Write-Host "════════════════════════════════════════════════════"
Write-Host ""

foreach ($required in @("APPDATA", "LOCALAPPDATA", "USERPROFILE")) {
  if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($required))) {
    throw "$required must be set."
  }
}

Assert-Node

if (-not [string]::IsNullOrWhiteSpace($ExtensionId)) {
  $ExtensionId = $ExtensionId.Trim()
  if ($ExtensionId -notmatch '^[a-p]{32}$') {
    Write-Red "Extension ID must be exactly 32 lowercase letters a-p. Got: '$ExtensionId'"
    exit 1
  }
  Write-Blue "Extension ID: $ExtensionId"
} else {
  $ExtensionId = ""
  Write-Yellow "No -ExtensionId provided; no extension origins will be allowed."
  Write-Host "  Pair manually with the token from 'node daemon/src/cli.js', or re-run"
  Write-Host "  with -ExtensionId after loading the extension to enable native messaging."
}
Write-Host ""

if (-not [string]::IsNullOrWhiteSpace($Workspace)) {
  $canonicalSource = @'
const fs = require('fs');
const p = process.env.TURTLES_WORKSPACE;
try {
  if (!fs.statSync(p).isDirectory()) throw new Error('Workspace is not a directory.');
  process.stdout.write(fs.realpathSync.native(p));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
'@
  $Workspace = [string](Invoke-NodeScript $canonicalSource @{ TURTLES_WORKSPACE = $Workspace })
}

Resolve-RuntimePaths
Install-Runtime
$WrapperPath = New-HostWrapper
Write-Green "Host wrapper: $WrapperPath"
Write-Host ""

foreach ($b in (Get-BrowserList)) {
  Install-HostForBrowser $b $ExtensionId $WrapperPath
}
Write-Host ""

# Only workspace configuration or background logging needs ~/.turtles-agent.
$configDir = Join-Path $env:USERPROFILE ".turtles-agent"
if (-not [string]::IsNullOrWhiteSpace($Workspace) -or -not $NoService) {
  if (Test-InstallerChange $configDir "Create private configuration directory") {
    New-Item -ItemType Directory -Force -Path $configDir | Out-Null
  }
}

# ── Persist workspace config if provided ──────────────────────────────────────
if (-not [string]::IsNullOrWhiteSpace($Workspace)) {
  Save-WorkspaceConfig $configDir
  Write-Host ""
}

# ── Task Scheduler (optional) ─────────────────────────────────────────────────
if (-not $NoService) {
  $serviceWrapper = New-ServiceWrapper $configDir
  $powerShellPath = Join-Path $PSHOME "powershell.exe"
  $action = New-ScheduledTaskAction `
    -Execute $powerShellPath `
    -Argument "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$serviceWrapper`"" `
    -WorkingDirectory $script:AppDir

  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

  $settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit (New-TimeSpan -Days 365) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -StartWhenAvailable

  $principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive

  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    if (Test-InstallerChange $TaskName "Remove existing scheduled task") {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    }
  }

  if (Test-InstallerChange $TaskName "Register scheduled task") {
    Register-ScheduledTask `
      -TaskName $TaskName `
      -Action $action `
      -Trigger $trigger `
      -Settings $settings `
      -Principal $principal `
      -Description "Turtles Terminal Agent background daemon" | Out-Null
  }

  if (Test-InstallerChange $TaskName "Start scheduled task") {
    Start-ScheduledTask -TaskName $TaskName
  }
  if ($WhatIfPreference) {
    Write-Blue "Would install and start Task Scheduler task $TaskName"
  } else {
    Write-Green "Task Scheduler task installed + started"
  }
  Write-Blue "Logs: $(Join-Path $configDir 'daemon.log')"
  Write-Blue "Errors: $(Join-Path $configDir 'daemon-error.log')"
  Write-Host ""
}

if ($WhatIfPreference) {
  Write-Host ""
  Write-Blue "What-if complete; no changes made."
  exit 0
}

# ── Done ──────────────────────────────────────────────────────────────────────
Write-Host "════════════════════════════════════════════════════"
Write-Host ""
Write-Green "Installation complete!"
Write-Host ""
Write-Host "  Next steps:"
Write-Host "  1. Open Chrome/Edge -> chrome://extensions -> Developer mode on"
Write-Host "  2. Click 'Load unpacked' -> select the 'extension\' folder"
Write-Host "     (if not already loaded)"
Write-Host "  3. Open https://chatgpt.com — the Turtles HUD will appear."
Write-Host "     The daemon starts automatically. No token needed."
if ($ExtensionId -eq "") {
  Write-Yellow "Native messaging is disabled until you re-run with -ExtensionId."
}
Write-Host ""
Write-Host "════════════════════════════════════════════════════"
