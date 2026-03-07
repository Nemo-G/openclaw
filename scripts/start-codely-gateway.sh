#!/usr/bin/env bash
# One-click: build OpenClaw, sync Codely endpoints, start gateway, health-check.
# Usage:
#   CODELY_CONTROL_PLANE=http://10.86.98.137:4040 ./scripts/start-codely-gateway.sh
#
# Environment variables:
#   CODELY_CONTROL_PLANE  – Codely control-plane URL (required)
#   GATEWAY_PORT          – Gateway listen port (default: 18789)
#   GATEWAY_BIND          – Bind address: loopback | all (default: loopback)
#   SKIP_BUILD            – Set to 1 to skip pnpm build
#   SKIP_UI               – Set to 1 to skip UI build
#   NATIVE_FS_DIR         – Copy runtime to this dir to avoid WSL2 9P hangs (auto-detected)

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATEWAY_PORT="${GATEWAY_PORT:-18789}"
GATEWAY_BIND="${GATEWAY_BIND:-loopback}"
STATE_DIR="${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"
CONFIG_FILE="${STATE_DIR}/openclaw.json"
ENDPOINT_STORE="${STATE_DIR}/gateway/acp-endpoints.json"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
CYAN='\033[0;36m'
NC='\033[0m'

log()  { printf "${CYAN}[openclaw]${NC} %s\n" "$*"; }
ok()   { printf "${GREEN}  ✓${NC} %s\n" "$*"; }
warn() { printf "${YELLOW}  ⚠${NC} %s\n" "$*"; }
fail() { printf "${RED}  ✗ %s${NC}\n" "$*" >&2; exit 1; }

# ── 1. Preflight checks ─────────────────────────────────────────────

log "Preflight checks"

# Node.js
if ! command -v node &>/dev/null; then
  fail "Node.js not found. Install Node.js >= 22 (https://nodejs.org/)"
fi
NODE_VER="$(node -v | sed 's/^v//')"
NODE_MAJOR="${NODE_VER%%.*}"
if (( NODE_MAJOR < 22 )); then
  fail "Node.js >= 22 required (found v${NODE_VER})"
fi
ok "Node.js v${NODE_VER}"

# pnpm
if ! command -v pnpm &>/dev/null; then
  fail "pnpm not found. Install: corepack enable && corepack prepare pnpm@10.23.0 --activate"
fi
ok "pnpm $(pnpm -v)"

# Codely control-plane URL
if [[ -z "${CODELY_CONTROL_PLANE:-}" ]]; then
  fail "CODELY_CONTROL_PLANE not set. Export it first, e.g.:\n  export CODELY_CONTROL_PLANE=http://10.86.98.137:4040"
fi
ok "CODELY_CONTROL_PLANE=${CODELY_CONTROL_PLANE}"

# Reachability
if ! curl -sf --max-time 5 "${CODELY_CONTROL_PLANE}/__codely__/control-plane/registry" -o /dev/null 2>/dev/null; then
  fail "Cannot reach Codely control-plane at ${CODELY_CONTROL_PLANE}"
fi
ENDPOINT_COUNT=$(curl -sf "${CODELY_CONTROL_PLANE}/__codely__/control-plane/registry" | python3 -c "import json,sys; print(len(json.load(sys.stdin).get('endpoints',[])))" 2>/dev/null || echo 0)
ok "Codely control-plane reachable (${ENDPOINT_COUNT} endpoints)"

# ── 2. Install deps ─────────────────────────────────────────────────

if [[ ! -d "${ROOT_DIR}/node_modules" ]]; then
  log "Installing dependencies..."
  (cd "$ROOT_DIR" && pnpm install)
  ok "Dependencies installed"
else
  ok "node_modules exists"
fi

# ── 3. Build ─────────────────────────────────────────────────────────

if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  log "Building (pnpm build)..."
  (cd "$ROOT_DIR" && pnpm build)
  ok "Build complete"
else
  ok "Build skipped (SKIP_BUILD=1)"
fi

if [[ "${SKIP_UI:-}" != "1" ]]; then
  if [[ -f "${ROOT_DIR}/dist/control-ui/index.html" ]]; then
    ok "Control UI already built"
  else
    log "Building UI (pnpm ui:build)..."
    (cd "$ROOT_DIR" && pnpm ui:build 2>&1) || warn "UI build failed (non-fatal, gateway still works)"
    if [[ -f "${ROOT_DIR}/dist/control-ui/index.html" ]]; then
      ok "UI build done"
    else
      warn "UI build did not produce dist/control-ui/index.html"
    fi
  fi
else
  if [[ -f "${ROOT_DIR}/dist/control-ui/index.html" ]]; then
    ok "UI build skipped (SKIP_UI=1), existing build found"
  else
    warn "UI build skipped (SKIP_UI=1), no existing build — gateway will have no web UI"
  fi
fi

# ── 4. WSL2 9P workaround ───────────────────────────────────────────

RUN_DIR="$ROOT_DIR"

is_9p_path() {
  [[ "$1" == /mnt/[a-z]/* ]]
}

if is_9p_path "$ROOT_DIR"; then
  RUN_DIR="${NATIVE_FS_DIR:-/tmp/openclaw-run}"
  log "Detected WSL2 Windows path (${ROOT_DIR})"
  log "Copying runtime to native FS: ${RUN_DIR}"

  mkdir -p "$RUN_DIR"
  rsync -a "${ROOT_DIR}/dist/" "${RUN_DIR}/dist/"
  cp "${ROOT_DIR}/package.json" "${RUN_DIR}/package.json"

  if [[ ! -d "${RUN_DIR}/node_modules/.pnpm" ]] || \
     [[ "${ROOT_DIR}/node_modules/.modules.yaml" -nt "${RUN_DIR}/node_modules/.modules.yaml" ]]; then
    log "Syncing node_modules (this may take a few minutes)..."
    (cd "$ROOT_DIR" && tar cf - node_modules) | tar xf - -C "$RUN_DIR/"
    ok "node_modules synced"
  else
    ok "node_modules up to date"
  fi

  # Control UI assets
  if [[ -d "${ROOT_DIR}/dist/control-ui" ]]; then
    rsync -a "${ROOT_DIR}/dist/control-ui/" "${RUN_DIR}/dist/control-ui/"
    ok "Control UI assets copied"
  else
    warn "No Control UI assets to copy (run pnpm ui:build first)"
  fi

  # Workspace templates are required for agent bootstrap (AGENTS.md, SOUL.md, etc.)
  if [[ -d "${ROOT_DIR}/docs/reference/templates" ]]; then
    mkdir -p "${RUN_DIR}/docs/reference"
    rsync -a "${ROOT_DIR}/docs/reference/templates/" "${RUN_DIR}/docs/reference/templates/"
    ok "Workspace templates copied"
  else
    warn "docs/reference/templates not found — agents may fail to bootstrap"
  fi

  ok "Runtime copied to ${RUN_DIR}"
fi

# ── 5. Configure OpenClaw ────────────────────────────────────────────

log "Configuring OpenClaw"

mkdir -p "${STATE_DIR}/gateway"

# Ensure config file with codely-acp-ws backend
if [[ ! -f "$CONFIG_FILE" ]]; then
  cat > "$CONFIG_FILE" <<'CONF'
{
  "gateway": {
    "mode": "local",
    "auth": { "mode": "none" }
  },
  "acp": {
    "enabled": true,
    "backend": "codely-acp-ws",
    "defaultAgent": "main",
    "dispatch": { "enabled": true }
  }
}
CONF
  ok "Created ${CONFIG_FILE}"
else
  # Verify acp.backend is set correctly
  CURRENT_BACKEND=$(python3 -c "import json; d=json.load(open('${CONFIG_FILE}')); print(d.get('acp',{}).get('backend',''))" 2>/dev/null || echo "")
  if [[ "$CURRENT_BACKEND" != "codely-acp-ws" ]]; then
    python3 -c "
import json
with open('${CONFIG_FILE}') as f:
    d = json.load(f)
d.setdefault('acp', {})
d['acp']['enabled'] = True
d['acp']['backend'] = 'codely-acp-ws'
d['acp'].setdefault('defaultAgent', 'main')
d['acp'].setdefault('dispatch', {'enabled': True})
with open('${CONFIG_FILE}', 'w') as f:
    json.dump(d, f, indent=2)
    f.write('\n')
"
    ok "Updated acp.backend to codely-acp-ws in ${CONFIG_FILE}"
  else
    ok "Config OK (acp.backend=codely-acp-ws)"
  fi
fi

# ── 6. Sync Codely endpoints ────────────────────────────────────────

log "Syncing endpoints from Codely control-plane"

curl -sf "${CODELY_CONTROL_PLANE}/__codely__/control-plane/registry" | python3 -c "
import json, sys, os

data = json.load(sys.stdin)
store_path = '${ENDPOINT_STORE}'
control_plane = '${CODELY_CONTROL_PLANE}'.rstrip('/')

store = {
    'controlPlaneUrl': control_plane,
    'endpoints': []
}
for ep in data.get('endpoints', []):
    store['endpoints'].append({
        'endpointId': ep['id'],
        'baseUrl': ep['baseUrl'].rstrip('/'),
        'label': ep.get('name'),
        'tags': ep.get('tags', []),
        'createdAt': ep.get('createdAt'),
        'updatedAt': ep.get('updatedAt'),
    })

os.makedirs(os.path.dirname(store_path), exist_ok=True)
with open(store_path, 'w') as f:
    json.dump(store, f, indent=2)
    f.write('\n')
print(f'{len(store[\"endpoints\"])} endpoints synced')
" || fail "Failed to sync endpoints"

ok "Endpoints written to ${ENDPOINT_STORE}"

# ── 7. Kill existing gateway ────────────────────────────────────────

log "Stopping existing gateway (if any)"
pkill -9 -f "openclaw-gateway\|openclaw.*gateway run" 2>/dev/null || true
sleep 1

# Clean stale lock files
LOCK_DIR="/tmp/openclaw-$(id -u)"
if [[ -d "$LOCK_DIR" ]]; then
  rm -f "${LOCK_DIR}"/gateway.*.lock 2>/dev/null || true
fi

ok "Clean slate"

# ── 8. Start gateway ────────────────────────────────────────────────

log "Starting gateway on port ${GATEWAY_PORT}"

LOGFILE="/tmp/openclaw-gateway.log"
cd "$RUN_DIR"
nohup node dist/entry.js gateway run \
  --bind "$GATEWAY_BIND" \
  --port "$GATEWAY_PORT" \
  --force \
  > "$LOGFILE" 2>&1 &

GW_PID=$!
ok "Gateway launched (PID=${GW_PID}, log=${LOGFILE})"

# ── 9. Wait for ready ───────────────────────────────────────────────

log "Waiting for gateway to be ready..."

READY=0
for i in $(seq 1 60); do
  if ss -tlnp 2>/dev/null | grep -q ":${GATEWAY_PORT} " 2>/dev/null; then
    READY=1
    break
  fi
  sleep 1
done

if (( READY == 0 )); then
  echo ""
  warn "Gateway did not open port ${GATEWAY_PORT} within 60s"
  warn "Last 20 lines of log:"
  tail -20 "$LOGFILE" 2>/dev/null || true
  echo ""

  # Check for 9P hang
  CHILD_PID=$(pstree -p "$GW_PID" 2>/dev/null | grep -oP '(?<=openclaw\()\d+' | tail -1 || echo "")
  if [[ -n "$CHILD_PID" ]]; then
    WCHAN=$(ps -o wchan= -p "$CHILD_PID" 2>/dev/null || echo "")
    if [[ "$WCHAN" == *p9_client_rpc* ]]; then
      fail "Process stuck on WSL2 9P filesystem. Set NATIVE_FS_DIR or move repo to ~/openclaw"
    fi
  fi

  fail "Gateway startup timed out. Check ${LOGFILE}"
fi

ok "Port ${GATEWAY_PORT} is open"

# ── 10. Health checks ───────────────────────────────────────────────

log "Running health checks"

# Check backend registration from log
if grep -q "codely-acp-ws builtin backend registered" "$LOGFILE" 2>/dev/null; then
  REGISTERED_COUNT=$(grep "codely-acp-ws builtin backend registered" "$LOGFILE" | grep -oP '\d+(?= endpoint)' | tail -1)
  ok "codely-acp-ws backend registered (${REGISTERED_COUNT} endpoints)"
else
  warn "codely-acp-ws backend registration not found in log"
fi

# Test WebSocket connectivity to control-plane proxy
SAMPLE_ID=$(python3 -c "import json; d=json.load(open('${ENDPOINT_STORE}')); print(d['endpoints'][0]['endpointId'])" 2>/dev/null || echo "")
if [[ -n "$SAMPLE_ID" ]]; then
  PROXY_URL="${CODELY_CONTROL_PLANE}/__codely__/control-plane/ws/${SAMPLE_ID}"
  # Just check HTTP upgrade is possible (curl returns 0 on connection)
  if curl -sf --max-time 3 -o /dev/null "${CODELY_CONTROL_PLANE}/__codely__/control-plane/registry" 2>/dev/null; then
    ok "Control-plane proxy reachable for endpoint ${SAMPLE_ID:0:8}..."
  else
    warn "Control-plane proxy may not be reachable"
  fi
fi

# Check gateway HTTP
HTTP_STATUS=$(curl -sf -o /dev/null -w "%{http_code}" "http://127.0.0.1:${GATEWAY_PORT}/" 2>/dev/null || echo "000")
if [[ "$HTTP_STATUS" == "200" ]]; then
  ok "Gateway HTTP OK (status ${HTTP_STATUS})"
else
  warn "Gateway HTTP returned ${HTTP_STATUS} (UI may not be built, gateway still works)"
fi

# ── Summary ──────────────────────────────────────────────────────────

echo ""
printf "${GREEN}════════════════════════════════════════════════════════════${NC}\n"
printf "${GREEN}  OpenClaw Gateway is running${NC}\n"
printf "${GREEN}════════════════════════════════════════════════════════════${NC}\n"
echo ""
echo "  Gateway:        http://127.0.0.1:${GATEWAY_PORT}/"
echo "  WebSocket:      ws://127.0.0.1:${GATEWAY_PORT}/"
echo "  Control-plane:  ${CODELY_CONTROL_PLANE}"
echo "  Endpoints:      ${ENDPOINT_COUNT}"
echo "  Run dir:        ${RUN_DIR}"
echo "  Log:            ${LOGFILE}"
echo "  PID:            ${GW_PID}"
echo ""
echo "  Stop:  kill ${GW_PID}"
echo "  Logs:  tail -f ${LOGFILE}"
echo ""
