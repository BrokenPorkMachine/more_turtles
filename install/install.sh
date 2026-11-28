#!/usr/bin/env bash
# =============================================================================
# Turtles Terminal Agent — Installer
# =============================================================================
# Registers the Chrome/Edge Native Messaging Host so the extension can auto-
# start the daemon. Optionally installs a launchd plist (mac) or systemd unit
# (Linux) so the daemon stays alive in the background at login.
#
# Usage:
#   chmod +x install/install.sh
#   ./install/install.sh [--extension-id <id>] [--chrome|--edge|--chromium]
#                        [--workspace <path>] [--no-service] [--dry-run]
#
# Options:
#   --extension-id <id>   Chrome extension ID (read from extension after loading)
#   --chrome              Register for Google Chrome (default)
#   --edge                Register for Microsoft Edge
#   --chromium            Register for Chromium
#   --all-browsers        Register for all three browsers
#   --workspace <path>    Default workspace root for the daemon
#   --no-service          Skip launchd/systemd service installation
#   --dry-run             Print generated files without writing or registering
#   --uninstall           Remove all registered hosts and service
# =============================================================================

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
HOST_JS="$REPO_ROOT/extension/native-host/host.js"
PACKAGE_JSON="$REPO_ROOT/package.json"
MANIFEST_TEMPLATE="$REPO_ROOT/extension/native-host/com.turtles.agent.json.template"

HOST_NAME="com.turtles.agent"
SERVICE_NAME="com.turtles.daemon"

EXTENSION_ID=""
BROWSERS=()
WORKSPACE=""
INSTALL_SERVICE=true
DRY_RUN=false
UNINSTALL=false
NODE_BIN=""
CONFIG_DIR=""
APP_VERSION=""
APP_ROOT=""
APP_DIR=""
INSTALLED_HOST_JS=""
DAEMON_CLI=""

# ── Helpers ───────────────────────────────────────────────────────────────────
green() { echo -e "\033[32m✔ $*\033[0m"; }
yellow() { echo -e "\033[33m⚠ $*\033[0m"; }
blue() { echo -e "\033[34mℹ $*\033[0m"; }
red() { echo -e "\033[31m✘ $*\033[0m"; }

usage() {
  cat <<'EOF'
Usage:
  ./install/install.sh [--extension-id <id>] [--chrome|--edge|--chromium|--all-browsers]
                       [--workspace <path>] [--no-service] [--dry-run] [--uninstall]

Options:
  --extension-id <id>   Chrome extension ID (32 letters a-p, found on chrome://extensions)
  --chrome              Register for Google Chrome (default)
  --edge                Register for Microsoft Edge
  --chromium            Register for Chromium
  --all-browsers        Register for all three browsers
  --workspace <path>    Default workspace root for the daemon
  --no-service          Skip launchd/systemd service installation
  --dry-run             Print generated files without writing or registering
  --uninstall           Remove all registered hosts and service
  -h, --help            Show this help

Both --extension-id and --workspace are optional. Without an extension ID the
native host is installed with no allowed extension origins. You can pair the
extension manually with the token printed by `node daemon/src/cli.js`, or re-run
with --extension-id after loading the extension to enable native messaging.
EOF
}

die() {
  red "$*"
  exit 1
}

begin_dry_run_file() {
  printf '%s\n' "--- BEGIN $1 ---"
}

end_dry_run_file() {
  printf '%s\n' "--- END ---"
}

# ── Argument parsing ──────────────────────────────────────────────────────────
require_value() {
  if [[ $# -lt 2 || "$2" == -* ]]; then
    red "Missing value for $1"
    echo ""
    usage
    exit 1
  fi
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --extension-id)  require_value "$@"; EXTENSION_ID="$2"; shift 2 ;;
    --chrome)        BROWSERS+=("chrome"); shift ;;
    --edge)          BROWSERS+=("edge"); shift ;;
    --chromium)      BROWSERS+=("chromium"); shift ;;
    --all-browsers)  BROWSERS+=("chrome" "edge" "chromium"); shift ;;
    --workspace)     require_value "$@"; WORKSPACE="$2"; shift 2 ;;
    --no-service)    INSTALL_SERVICE=false; shift ;;
    --dry-run)       DRY_RUN=true; shift ;;
    --uninstall)     UNINSTALL=true; shift ;;
    -h|--help)       usage; exit 0 ;;
    *) echo "Unknown option: $1"; echo ""; usage; exit 1 ;;
  esac
done

[[ ${#BROWSERS[@]} -eq 0 ]] && BROWSERS=("chrome")

OS="$(uname -s)"
: "${HOME:?HOME must be set}"

if [[ -n "${XDG_DATA_HOME:-}" && "$XDG_DATA_HOME" != /* ]]; then
  die "XDG_DATA_HOME must be an absolute path."
fi
TURTLES_DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/turtles"
HOST_STATE_DIR="$TURTLES_DATA_DIR/native-host"
HOST_WRAPPER="$HOST_STATE_DIR/host-wrapper.sh"
APP_ROOT="$TURTLES_DATA_DIR/agent"
LEGACY_WRAPPER="$REPO_ROOT/extension/native-host/host-wrapper.sh"

require_node() {
  local node_path
  if ! node_path="$(type -P node)"; then
    red "Node.js is not installed or not on PATH."
    echo "   Install Node.js >= 20 from https://nodejs.org and re-run this script."
    exit 1
  fi

  if [[ "$node_path" != /* ]]; then
    node_path="$(cd -- "$(dirname -- "$node_path")" && printf '%s/%s' "$(pwd -P)" "$(basename -- "$node_path")")"
  fi
  NODE_BIN="$node_path"

  local node_version
  if ! node_version="$(node --version)"; then
    die "Could not determine the Node.js version."
  fi
  if [[ ! "$node_version" =~ ^v([0-9]+)(\.|$) ]]; then
    die "Unrecognized Node.js version: $node_version"
  fi
  if (( 10#${BASH_REMATCH[1]} < 20 )); then
    red "Node.js $node_version detected — Turtles requires >= 20."
    echo "   Install Node.js >= 20 from https://nodejs.org and re-run this script."
    exit 1
  fi
  green "Node.js $node_version"
}

resolve_runtime_paths() {
  local version
  version="$(PACKAGE_JSON="$PACKAGE_JSON" "$NODE_BIN" -e 'const fs=require("fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.env.PACKAGE_JSON,"utf8")).version)')"
  if [[ ! "$version" =~ ^[A-Za-z0-9][A-Za-z0-9._+-]*$ ]]; then
    die "Invalid package version: $version"
  fi
  APP_VERSION="$version"
  APP_DIR="$APP_ROOT/$APP_VERSION"
  INSTALLED_HOST_JS="$APP_DIR/extension/native-host/host.js"
  DAEMON_CLI="$APP_DIR/daemon/src/cli.js"
}

canonicalize_workspace() {
  [[ -z "$WORKSPACE" ]] && return 0
  [[ -d "$WORKSPACE" ]] || die "Workspace is not a directory: $WORKSPACE"
  WORKSPACE="$(cd -- "$WORKSPACE" && pwd -P)"
}

native_host_dir_for_browser() {
  local browser="$1"
  if [[ "$OS" == "Darwin" ]]; then
    case "$browser" in
      chrome)   printf '%s\n' "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts" ;;
      edge)     printf '%s\n' "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts" ;;
      chromium) printf '%s\n' "$HOME/Library/Application Support/Chromium/NativeMessagingHosts" ;;
    esac
  else
    # Linux
    case "$browser" in
      chrome)   printf '%s\n' "$HOME/.config/google-chrome/NativeMessagingHosts" ;;
      edge)     printf '%s\n' "$HOME/.config/microsoft-edge/NativeMessagingHosts" ;;
      chromium) printf '%s\n' "$HOME/.config/chromium/NativeMessagingHosts" ;;
    esac
  fi
}

prepare_private_dir() {
  local dir="$1"
  if [[ "$DRY_RUN" == "true" ]]; then
    printf '%s\n' "$dir"
    return 0
  fi
  mkdir -p -- "$dir"
  chmod 700 "$dir"
  (cd -- "$dir" && pwd -P)
}

remove_if_present() {
  local path="$1"
  [[ -e "$path" || -L "$path" ]] || return 0
  if [[ "$DRY_RUN" == "true" ]]; then
    blue "Would remove $path"
  else
    rm -f -- "$path"
    green "Removed $path"
  fi
}

remove_dir_if_empty() {
  local dir="$1"
  [[ -d "$dir" ]] || return 0
  if [[ "$DRY_RUN" == "true" ]]; then
    blue "Would remove $dir if empty"
  elif rmdir -- "$dir" 2>/dev/null; then
    green "Removed empty directory $dir"
  fi
}

install_runtime() {
  if [[ "$DRY_RUN" == "true" ]]; then
    blue "Would install versioned runtime $APP_VERSION → $APP_DIR"
    return 0
  fi

  APP_ROOT="$(prepare_private_dir "$APP_ROOT")"
  APP_DIR="$APP_ROOT/$APP_VERSION"
  INSTALLED_HOST_JS="$APP_DIR/extension/native-host/host.js"
  DAEMON_CLI="$APP_DIR/daemon/src/cli.js"

  local stage backup=""
  stage="$(mktemp -d "$APP_ROOT/.runtime.XXXXXX")"
  if ! mkdir -p "$stage/extension/native-host" "$stage/daemon" ||
     ! cp "$HOST_JS" "$stage/extension/native-host/host.js" ||
     ! cp -R "$REPO_ROOT/daemon/src" "$stage/daemon/src"; then
    rm -rf -- "$stage"
    red "Could not stage the Turtles runtime."
    return 1
  fi

  cat > "$stage/package.json" <<EOF
{
  "name": "turtles-terminal-agent-runtime",
  "version": "$APP_VERSION",
  "private": true,
  "type": "module"
}
EOF
  printf '{"name":"turtles-terminal-agent-runtime","version":"%s"}\n' "$APP_VERSION" \
    > "$stage/.turtles-runtime.json"

  if ! "$NODE_BIN" --check "$stage/extension/native-host/host.js" ||
     ! "$NODE_BIN" --check "$stage/daemon/src/cli.js"; then
    rm -rf -- "$stage"
    red "Copied runtime failed JavaScript validation."
    return 1
  fi

  if [[ -e "$APP_DIR" || -L "$APP_DIR" ]]; then
    backup="$APP_ROOT/.$APP_VERSION.backup.$$"
    rm -rf -- "$backup"
    if ! mv "$APP_DIR" "$backup"; then
      rm -rf -- "$stage"
      red "Could not replace the existing Turtles runtime."
      return 1
    fi
  fi
  if ! mv "$stage" "$APP_DIR"; then
    if [[ -n "$backup" && -d "$backup" ]]; then
      mv "$backup" "$APP_DIR" || true
    fi
    rm -rf -- "$stage"
    red "Could not activate the Turtles runtime."
    return 1
  fi
  if [[ -n "$backup" ]]; then
    rm -rf -- "$backup"
  fi
  green "Installed versioned runtime $APP_VERSION → $APP_DIR"
}

remove_runtime() {
  [[ -d "$APP_ROOT" ]] || return 0
  local entry removed=false
  while IFS= read -r -d '' entry; do
    [[ -f "$entry/.turtles-runtime.json" ]] || continue
    if [[ "$DRY_RUN" == "true" ]]; then
      blue "Would remove versioned runtime $entry"
      removed=true
    else
      rm -rf -- "$entry"
      green "Removed versioned runtime $entry"
      removed=true
    fi
  done < <(find "$APP_ROOT" -mindepth 1 -maxdepth 1 -type d -print0)
  if [[ "$removed" == "true" || "$DRY_RUN" == "true" ]]; then
    remove_dir_if_empty "$APP_ROOT"
  fi
}

generate_host_wrapper() {
  local quoted_node quoted_host
  printf -v quoted_node '%q' "$NODE_BIN"
  printf -v quoted_host '%q' "$INSTALLED_HOST_JS"
  cat <<EOF
#!/usr/bin/env bash
# Auto-generated by install.sh — do not edit manually
exec $quoted_node $quoted_host "\$@"
EOF
}

make_host_wrapper() {
  if [[ "$DRY_RUN" == "true" ]]; then
    begin_dry_run_file "$HOST_WRAPPER"
    generate_host_wrapper
    end_dry_run_file
    return 0
  fi

  HOST_STATE_DIR="$(prepare_private_dir "$HOST_STATE_DIR")"
  HOST_WRAPPER="$HOST_STATE_DIR/host-wrapper.sh"
  local tmp
  tmp="$(mktemp "$HOST_STATE_DIR/.host-wrapper.XXXXXX")"
  if ! generate_host_wrapper > "$tmp"; then
    rm -f -- "$tmp"
    return 1
  fi
  chmod 700 "$tmp"
  mv -f -- "$tmp" "$HOST_WRAPPER"
}

write_manifest() {
  local browser="$1"
  local dir dest
  dir="$(native_host_dir_for_browser "$browser")"
  if [[ "$DRY_RUN" == "false" ]]; then
    dir="$(prepare_private_dir "$dir")"
  fi
  dest="$dir/$HOST_NAME.json"

  if [[ "$DRY_RUN" == "true" ]]; then
    begin_dry_run_file "$dest"
  fi

  MANIFEST_TEMPLATE="$MANIFEST_TEMPLATE" MANIFEST_DEST="$dest" DRY_RUN="$DRY_RUN" \
  HOST_PATH="$HOST_WRAPPER" EXTENSION_ID="$EXTENSION_ID" HOST_NAME="$HOST_NAME" \
    "$NODE_BIN" <<'NODE'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const template = JSON.parse(fs.readFileSync(process.env.MANIFEST_TEMPLATE, 'utf8'));
const id = process.env.EXTENSION_ID;
const manifest = {
  ...template,
  name: process.env.HOST_NAME,
  path: process.env.HOST_PATH,
  type: 'stdio',
  allowed_origins: id ? [`chrome-extension://${id}/`] : [],
};
const json = `${JSON.stringify(manifest, null, 2)}\n`;

if (manifest.name !== 'com.turtles.agent' || manifest.type !== 'stdio') {
  throw new Error('Invalid native messaging manifest name or type.');
}
if (!path.isAbsolute(manifest.path)) {
  throw new Error('Native messaging host path must be absolute.');
}
if (!Array.isArray(manifest.allowed_origins) ||
    !manifest.allowed_origins.every((origin) => /^chrome-extension:\/\/[a-p]{32}\/$/.test(origin))) {
  throw new Error('Invalid native messaging allowed_origins.');
}
if (/__HOST_PATH__|__EXTENSION_ORIGIN__/.test(json)) {
  throw new Error('Unresolved native messaging manifest placeholder.');
}

const dryRun = process.env.DRY_RUN === 'true';
if (dryRun) {
  process.stdout.write(json);
} else {
  const dest = process.env.MANIFEST_DEST;
  const dir = path.dirname(dest);
  const tmp = path.join(dir, `.${path.basename(dest)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, dest);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
NODE

  if [[ "$DRY_RUN" == "true" ]]; then
    end_dry_run_file
  else
    green "Registered native host for $browser → $dest"
  fi
}

save_workspace_config() {
  if [[ "$DRY_RUN" == "true" ]]; then
    begin_dry_run_file "$CONFIG_DIR/config.json"
  fi

  CONFIG_FILE="$CONFIG_DIR/config.json" WORKSPACE="$WORKSPACE" DRY_RUN="$DRY_RUN" "$NODE_BIN" <<'NODE'
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const p = process.env.CONFIG_FILE;
const dir = path.dirname(p);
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
  workspaceRoot: process.env.WORKSPACE,
  port: current.port || 47391,
  defaultTimeoutMs: current.defaultTimeoutMs || 60000,
  maxOutputBytes: current.maxOutputBytes || 32768,
};
const json = `${JSON.stringify(config, null, 2)}\n`;

if (process.env.DRY_RUN === 'true') {
  process.stdout.write(json);
} else {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmp = path.join(dir, `.config.json.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, p);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
NODE

  if [[ "$DRY_RUN" == "true" ]]; then
    end_dry_run_file
  else
    green "Workspace root saved: $WORKSPACE"
  fi
}

xml_escape() {
  local value="$1" out="" char i
  for ((i = 0; i < ${#value}; i++)); do
    char="${value:i:1}"
    case "$char" in
      '&') out+='&amp;' ;;
      '<') out+='&lt;' ;;
      '>') out+='&gt;' ;;
      '"') out+='&quot;' ;;
      "'") out+='&apos;' ;;
      *) out+="$char" ;;
    esac
  done
  printf '%s' "$out"
}

generate_launchd_plist() {
  local node_xml cli_xml app_xml home_xml workspace_xml
  node_xml="$(xml_escape "$NODE_BIN")"
  cli_xml="$(xml_escape "$DAEMON_CLI")"
  app_xml="$(xml_escape "$APP_DIR")"
  home_xml="$(xml_escape "$CONFIG_DIR")"
  workspace_xml="$(xml_escape "$WORKSPACE")"

  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${SERVICE_NAME}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node_xml}</string>
    <string>${cli_xml}</string>
EOF
  if [[ -n "$WORKSPACE" ]]; then
    cat <<EOF
    <string>--workspace</string>
    <string>${workspace_xml}</string>
EOF
  fi
  cat <<EOF
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${home_xml}/daemon.log</string>
  <key>StandardErrorPath</key>
  <string>${home_xml}/daemon-error.log</string>
  <key>WorkingDirectory</key>
  <string>${app_xml}</string>
</dict>
</plist>
EOF
}

systemd_quote() {
  local value="$1" exec_arg="${2:-false}" out="" char i code
  for ((i = 0; i < ${#value}; i++)); do
    char="${value:i:1}"
    case "$char" in
      '%') out+='%%' ;;
      '$') if [[ "$exec_arg" == "true" ]]; then out+='$$'; else out+='$'; fi ;;
      '\') out+='\\' ;;
      '"') out+='\"' ;;
      $'\n') out+='\n' ;;
      $'\r') out+='\r' ;;
      $'\t') out+='\t' ;;
      *)
        printf -v code '%d' "'$char"
        if (( code < 32 || code == 127 )); then
          printf -v char '\\x%02x' "$code"
        fi
        out+="$char"
        ;;
    esac
  done
  printf '"%s"' "$out"
}

generate_systemd_unit() {
  local node_arg cli_arg workspace_args=""
  node_arg="$(systemd_quote "$NODE_BIN" true)"
  cli_arg="$(systemd_quote "$DAEMON_CLI" true)"
  if [[ -n "$WORKSPACE" ]]; then
    workspace_args="$(systemd_quote "--workspace" true) $(systemd_quote "$WORKSPACE" true)"
  fi

  cat <<EOF
[Unit]
Description=Turtles Terminal Agent Daemon
After=network.target

[Service]
Type=simple
ExecStart=$node_arg $cli_arg${workspace_args:+ $workspace_args}
Restart=on-failure
RestartSec=3
StandardOutput=append:$(systemd_quote "$CONFIG_DIR/daemon.log")
StandardError=append:$(systemd_quote "$CONFIG_DIR/daemon-error.log")
WorkingDirectory=$(systemd_quote "$APP_DIR")

[Install]
WantedBy=default.target
EOF
}

install_service() {
  local dest tmp dir
  if [[ "$OS" == "Darwin" ]]; then
    dir="$HOME/Library/LaunchAgents"
    dest="$dir/$SERVICE_NAME.plist"
    if [[ "$DRY_RUN" == "true" ]]; then
      begin_dry_run_file "$dest"
      generate_launchd_plist
      end_dry_run_file
      return 0
    fi

    mkdir -p -- "$dir"
    tmp="$(mktemp "$dir/.$SERVICE_NAME.XXXXXX")"
    if ! generate_launchd_plist > "$tmp"; then
      rm -f -- "$tmp"
      return 1
    fi
    if command -v plutil >/dev/null 2>&1; then
      if ! plutil -lint "$tmp" >/dev/null; then
        rm -f -- "$tmp"
        red "Generated launchd plist failed validation."
        return 1
      fi
    fi
    chmod 600 "$tmp"
    mv -f -- "$tmp" "$dest"
    launchctl unload "$dest" 2>/dev/null || true
    launchctl load "$dest"
    green "launchd service installed + started → $dest"
  else
    # Linux — systemd user unit
    dir="$HOME/.config/systemd/user"
    dest="$dir/$SERVICE_NAME.service"
    if [[ "$DRY_RUN" == "true" ]]; then
      begin_dry_run_file "$dest"
      generate_systemd_unit
      end_dry_run_file
      return 0
    fi

    mkdir -p -- "$dir"
    tmp="$(mktemp "$dir/.$SERVICE_NAME.XXXXXX")"
    if ! generate_systemd_unit > "$tmp"; then
      rm -f -- "$tmp"
      return 1
    fi
    chmod 600 "$tmp"
    mv -f -- "$tmp" "$dest"
    systemctl --user daemon-reload
    systemctl --user enable --now "$SERVICE_NAME.service"
    green "systemd user service installed + started → $dest"
  fi
  blue "Daemon logs: $CONFIG_DIR/daemon.log"
}

uninstall_manifests() {
  local browser dir dest
  for browser in chrome edge chromium; do
    dir="$(native_host_dir_for_browser "$browser")"
    dest="$dir/$HOST_NAME.json"
    remove_if_present "$dest"
  done
  remove_if_present "$HOST_WRAPPER"
  remove_dir_if_empty "$HOST_STATE_DIR"
  remove_runtime
  remove_dir_if_empty "$TURTLES_DATA_DIR"
  # Clean up wrappers created by older installers without touching other files.
  if [[ -f "$LEGACY_WRAPPER" ]] && grep -q '^# Auto-generated by install.sh' "$LEGACY_WRAPPER"; then
    remove_if_present "$LEGACY_WRAPPER"
  fi
}

# ── Uninstall path ────────────────────────────────────────────────────────────
if [[ "$UNINSTALL" == "true" ]]; then
  echo ""
  blue "Uninstalling Turtles..."
  uninstall_manifests

  if [[ "$OS" == "Darwin" ]]; then
    PLIST_FILE="$HOME/Library/LaunchAgents/$SERVICE_NAME.plist"
    if [[ -f "$PLIST_FILE" ]]; then
      if [[ "$DRY_RUN" == "true" ]]; then
        blue "Would unload and remove $PLIST_FILE"
      else
        launchctl unload "$PLIST_FILE" 2>/dev/null || true
        rm -f -- "$PLIST_FILE"
        green "Removed launchd plist"
      fi
    fi
  else
    UNIT_FILE="$HOME/.config/systemd/user/$SERVICE_NAME.service"
    if [[ -f "$UNIT_FILE" ]]; then
      if [[ "$DRY_RUN" == "true" ]]; then
        blue "Would disable and remove $UNIT_FILE"
      else
        systemctl --user disable --now "$SERVICE_NAME.service" 2>/dev/null || true
        rm -f -- "$UNIT_FILE"
        green "Removed systemd unit"
      fi
    fi
  fi

  green "Uninstall complete."
  exit 0
fi

# ── Validate prerequisites and inputs ─────────────────────────────────────────
echo ""
echo "════════════════════════════════════════════════════"
echo "  Turtles Terminal Agent — Installer"
echo "════════════════════════════════════════════════════"
echo ""

require_node
canonicalize_workspace

if [[ -n "$EXTENSION_ID" ]]; then
  if [[ ! "$EXTENSION_ID" =~ ^[a-p]{32}$ ]]; then
    die "Extension ID must be exactly 32 lowercase letters a-p. Got: '$EXTENSION_ID'"
  fi
  blue "Extension ID: $EXTENSION_ID"
else
  yellow "No --extension-id provided; no extension origins will be allowed."
  echo "  Pair manually with the token from 'node daemon/src/cli.js', or re-run"
  echo "  with --extension-id after loading the extension to enable native messaging."
fi
echo ""

resolve_runtime_paths

# Only configuration or background logging needs ~/.turtles-agent.
if [[ -n "$WORKSPACE" || "$INSTALL_SERVICE" == "true" ]]; then
  CONFIG_DIR="$(prepare_private_dir "$HOME/.turtles-agent")"
fi

# ── Install a relocatable runtime, then write wrapper + manifests ──────────────
install_runtime
make_host_wrapper
green "Host wrapper: $HOST_WRAPPER"
echo ""

for browser in "${BROWSERS[@]}"; do
  write_manifest "$browser"
done
echo ""

# ── Persist workspace config if provided ──────────────────────────────────────
if [[ -n "$WORKSPACE" ]]; then
  save_workspace_config
  echo ""
fi

# ── Optional background service ───────────────────────────────────────────────
if [[ "$INSTALL_SERVICE" == "true" ]]; then
  install_service
  echo ""
fi

# ── Done ──────────────────────────────────────────────────────────────────────
echo "════════════════════════════════════════════════════"
echo ""
green "Installation complete!"
echo ""
echo "  Next steps:"
echo "  1. Open Chrome → chrome://extensions → enable Developer mode"
echo "  2. Click 'Load unpacked' → select the 'extension/' folder"
echo "     (if not already loaded)"
echo "  3. Open https://chatgpt.com — the Turtles HUD will appear."
echo "     The daemon starts automatically. No token needed."
echo ""
if [[ -z "$EXTENSION_ID" ]]; then
  yellow "Native messaging is disabled until you re-run with --extension-id."
fi
if [[ "$INSTALL_SERVICE" == "false" ]]; then
  yellow "Background service skipped (--no-service). The daemon starts"
  yellow "on-demand when the extension connects, and stops when you close Chrome."
fi
echo "════════════════════════════════════════════════════"
