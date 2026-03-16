#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"
GATEWAY_PORT="${GATEWAY_PORT:-18789}"
GATEWAY_BIND="${GATEWAY_BIND:-loopback}"
LOGFILE="${OPENCLAW_GATEWAY_LOG:-/tmp/openclaw-gateway.log}"
SKIP_INSTALL="${SKIP_INSTALL:-1}"
SKIP_BUILD="${SKIP_BUILD:-1}"
FORCE_BUILD_INSTALL=0
TMUX_SESSION="${OPENCLAW_GATEWAY_TMUX_SESSION:-openclaw-local-gateway}"

log() { printf '[local-codely-gateway] %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "missing required command: $1"
}

resolve_pm() {
  if command -v pnpm >/dev/null 2>&1; then
    printf 'pnpm'
    return 0
  fi
  if command -v bunx >/dev/null 2>&1; then
    printf 'bunx pnpm'
    return 0
  fi
  if command -v corepack >/dev/null 2>&1; then
    printf 'corepack pnpm'
    return 0
  fi
  fail "pnpm not found. Install pnpm, use bunx, or enable corepack."
}

node_supports_openclaw() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  node -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1);
  '
}

resolve_runner() {
  if node_supports_openclaw; then
    printf 'node'
    return 0
  fi
  if command -v bun >/dev/null 2>&1; then
    printf 'bun'
    return 0
  fi
  fail "need node >=22.12.0 or bun to run local openclaw"
}

resolve_local_version() {
  if [[ -n "${OPENCLAW_LOCAL_VERSION:-}" ]]; then
    printf '%s' "$OPENCLAW_LOCAL_VERSION"
    return 0
  fi

  local base_version
  base_version="$(cd "$ROOT_DIR" && node -p "require('./package.json').version")"
  [[ -n "$base_version" ]] || fail "failed to resolve package.json version"

  local flavor="${OPENCLAW_LOCAL_VERSION_FLAVOR:-codely}"
  [[ "$flavor" =~ ^[0-9A-Za-z.-]+$ ]] || \
    fail "OPENCLAW_LOCAL_VERSION_FLAVOR must use only [0-9A-Za-z.-]"

  if [[ "$base_version" == *"+"* ]]; then
    printf '%s.%s' "$base_version" "$flavor"
    return 0
  fi

  printf '%s+%s' "$base_version" "$flavor"
}

patch_config() {
  mkdir -p "$STATE_DIR"
  STATE_DIR="$STATE_DIR" node <<'EOF'
const fs = require("node:fs");
const path = require("node:path");

const stateDir = process.env.STATE_DIR;
const configPath = path.join(stateDir, "openclaw.json");
let cfg = {};
if (fs.existsSync(configPath)) {
  cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
}

cfg.gateway ??= {};
cfg.gateway.mode = "local";

cfg.acp ??= {};
cfg.acp.enabled = true;
cfg.acp.backend = "codely-cli";
cfg.acp.dispatch ??= {};
cfg.acp.dispatch.enabled = true;

fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`);
console.log(configPath);
EOF
}

start_gateway() {
  local runner="$1"
  local local_version="$2"
  cd "$ROOT_DIR"
  if command -v tmux >/dev/null 2>&1; then
    tmux kill-session -t "$TMUX_SESSION" 2>/dev/null || true
    tmux new-session -d -s "$TMUX_SESSION" \
      "cd \"$ROOT_DIR\" && export OPENCLAW_VERSION=\"$local_version\" OPENCLAW_SERVICE_VERSION=\"$local_version\"; exec \"$runner\" openclaw.mjs gateway run --bind \"$GATEWAY_BIND\" --port \"$GATEWAY_PORT\" --force >\"$LOGFILE\" 2>&1"
    printf 'tmux:%s' "$TMUX_SESSION"
    return 0
  fi

  OPENCLAW_VERSION="$local_version" OPENCLAW_SERVICE_VERSION="$local_version" nohup "$runner" openclaw.mjs gateway run \
    --bind "$GATEWAY_BIND" \
    --port "$GATEWAY_PORT" \
    --force \
    </dev/null >"$LOGFILE" 2>&1 &
  echo $!
}

verify_gateway() {
  local runner="$1"
  cd "$ROOT_DIR"
  "$runner" openclaw.mjs gateway status --deep
}

install_local_openclaw_wrapper() {
  local local_version="$1"
  local bin_dir="$HOME/.local/bin"
  local wrapper_path="$bin_dir/openclaw"
  mkdir -p "$bin_dir"
  cat >"$wrapper_path" <<EOF
#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$ROOT_DIR"
LOCAL_VERSION="$local_version"

export OPENCLAW_VERSION="\$LOCAL_VERSION"
export OPENCLAW_SERVICE_VERSION="\$LOCAL_VERSION"

node_supports_openclaw() {
  if ! command -v node >/dev/null 2>&1; then
    return 1
  fi
  node -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1);
  '
}

if node_supports_openclaw; then
  exec node "\$ROOT_DIR/openclaw.mjs" "\$@"
fi

if command -v bun >/dev/null 2>&1; then
  exec bun "\$ROOT_DIR/openclaw.mjs" "\$@"
fi

echo "openclaw wrapper needs node >=22.12.0 or bun" >&2
exit 1
EOF
  chmod +x "$wrapper_path"
  hash -r 2>/dev/null || true
  log "installed local openclaw wrapper: $wrapper_path ($local_version)"
}

usage() {
  cat <<'EOF'
Usage: ./scripts/start-local-codely-cli-gateway.sh [--build-and-install]

Default behavior:
  - skip install
  - skip build
  - patch config to codely-cli
  - kill old gateway
  - restart local gateway

Options:
  --build-and-install  Force dependency install and rebuild before restart
  --help, -h           Show this help
EOF
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --build-and-install)
        FORCE_BUILD_INSTALL=1
        SKIP_INSTALL=0
        SKIP_BUILD=0
        ;;
      --help|-h)
        usage
        exit 0
        ;;
      *)
        fail "unknown argument: $1 (try --help)"
        ;;
    esac
    shift
  done
}

preflight_local_runtime() {
  if [[ "$FORCE_BUILD_INSTALL" == "1" ]]; then
    return 0
  fi
  [[ -d "$ROOT_DIR/node_modules" ]] || \
    fail "node_modules is missing. Re-run with --build-and-install."
  [[ -f "$ROOT_DIR/dist/entry.js" || -f "$ROOT_DIR/dist/entry.mjs" ]] || \
    fail "dist output is missing. Re-run with --build-and-install."
}

main() {
  parse_args "$@"
  require_cmd node
  require_cmd codely

  local pm
  pm="$(resolve_pm)"
  local runner
  runner="$(resolve_runner)"
  local local_version
  local_version="$(resolve_local_version)"
  preflight_local_runtime

  log "repo: $ROOT_DIR"
  log "package manager: $pm"
  log "runner: $runner"
  log "local version: $local_version"
  if [[ "$FORCE_BUILD_INSTALL" == "1" ]]; then
    log "mode: build-and-install"
  else
    log "mode: restart-only"
  fi

  if [[ "$SKIP_INSTALL" != "1" ]]; then
    log "installing dependencies"
    (
      cd "$ROOT_DIR"
      eval "$pm install"
    )
  fi

  if [[ "$SKIP_BUILD" != "1" ]]; then
    log "building local openclaw"
    (
      cd "$ROOT_DIR"
      eval "$pm build"
    )
  fi

  install_local_openclaw_wrapper "$local_version"
  log "verifying openclaw wrapper"
  export PATH="$HOME/.local/bin:$PATH"
  openclaw --version

  log "writing codely-cli gateway config"
  local config_path
  config_path="$(patch_config | tail -n 1)"
  log "config: $config_path"

  log "killing old gateway processes"
  tmux kill-session -t "$TMUX_SESSION" 2>/dev/null || true
  pkill -9 -f 'openclaw-gateway|openclaw\.mjs gateway run|dist/(entry|index)\.js gateway run|bun .*openclaw\.mjs gateway run|node .*openclaw\.mjs gateway run' 2>/dev/null || true
  sleep 1

  log "starting gateway"
  local pid
  pid="$(start_gateway "$runner" "$local_version")"
  log "pid: $pid"
  log "log: $LOGFILE"

  sleep 3
  verify_gateway "$runner"
}

main "$@"
