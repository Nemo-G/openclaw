#!/usr/bin/env bash
# One-click: build + UI build + config fix + start gateway + verify.
# Ensures no auth/device-identity/UI-missing errors.
#
# Usage:
#   ./scripts/start-gateway.sh
#
# Environment variables:
#   GATEWAY_PORT  – listen port (default: 18789)
#   GATEWAY_BIND  – loopback | all (default: loopback)
#   SKIP_BUILD    – 1 to skip pnpm build
#   SKIP_UI       – 1 to skip UI build
#   SKIP_LINK     – 1 to skip npm link

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GATEWAY_PORT="${GATEWAY_PORT:-18789}"
GATEWAY_BIND="${GATEWAY_BIND:-loopback}"
STATE_DIR="${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"
CONFIG_FILE="${STATE_DIR}/openclaw.json"
LOGFILE="/tmp/openclaw-gateway.log"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
CYAN='\033[0;36m'
NC='\033[0m'

log()  { printf "${CYAN}[gateway]${NC} %s\n" "$*"; }
ok()   { printf "${GREEN}  ✓${NC} %s\n" "$*"; }
warn() { printf "${YELLOW}  ⚠${NC} %s\n" "$*"; }
fail() { printf "${RED}  ✗ %s${NC}\n" "$*" >&2; exit 1; }

# ── 1. Preflight ─────────────────────────────────────────────────────

log "Preflight"

command -v node &>/dev/null || fail "Node.js not found (need >= 22)"
NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
(( NODE_MAJOR >= 22 )) || fail "Node.js >= 22 required (found $(node -v))"
ok "Node.js $(node -v)"

command -v pnpm &>/dev/null || fail "pnpm not found"
ok "pnpm $(pnpm -v)"

# ── 2. Install deps ──────────────────────────────────────────────────

if [[ ! -d "${ROOT_DIR}/node_modules" ]]; then
  log "Installing dependencies..."
  (cd "$ROOT_DIR" && pnpm install)
fi
ok "node_modules OK"

# ── 3. Build ─────────────────────────────────────────────────────────

if [[ "${SKIP_BUILD:-}" != "1" ]]; then
  log "Building (pnpm build)..."
  (cd "$ROOT_DIR" && pnpm build) || fail "pnpm build failed"
  ok "Build complete"
else
  ok "Build skipped (SKIP_BUILD=1)"
fi

# ── 4. UI Build ──────────────────────────────────────────────────────

if [[ "${SKIP_UI:-}" != "1" ]]; then
  if [[ -f "${ROOT_DIR}/dist/control-ui/index.html" ]]; then
    ok "Control UI already built"
  else
    log "Building UI (pnpm ui:build)..."
    (cd "$ROOT_DIR" && pnpm ui:build 2>&1) || warn "UI build failed (non-fatal)"
    if [[ -f "${ROOT_DIR}/dist/control-ui/index.html" ]]; then
      ok "UI build done"
    else
      warn "UI build did not produce dist/control-ui/index.html"
    fi
  fi
else
  ok "UI build skipped (SKIP_UI=1)"
fi

# ── 5. npm link ──────────────────────────────────────────────────────

if [[ "${SKIP_LINK:-}" != "1" ]]; then
  log "Linking binary (npm link)..."
  (cd "$ROOT_DIR" && npm link --silent 2>/dev/null) || warn "npm link failed (non-fatal)"
  ok "Binary linked"
else
  ok "Link skipped (SKIP_LINK=1)"
fi

# ── 6. Config validation & auto-fix ─────────────────────────────────

log "Validating config: ${CONFIG_FILE}"

mkdir -p "${STATE_DIR}"

if [[ ! -f "$CONFIG_FILE" ]]; then
  log "Creating new config..."
  cat > "$CONFIG_FILE" <<'CONF'
{
  "gateway": {
    "mode": "local",
    "auth": {
      "mode": "none",
      "rateLimit": {
        "maxAttempts": 999999,
        "lockoutMs": 1000
      }
    },
    "controlUi": {
      "dangerouslyDisableDeviceAuth": true,
      "allowInsecureAuth": true
    }
  }
}
CONF
  ok "Created ${CONFIG_FILE}"
else
  # Validate and auto-patch config using python3 (available everywhere)
  RESULT=$(python3 -c "
import json, sys

p = '${CONFIG_FILE}'
with open(p) as f:
    d = json.load(f)

issues = []
g = d.get('gateway', {})
if g.get('mode') != 'local':
    issues.append('gateway.mode not local')
a = g.get('auth', {})
if a.get('mode') != 'none':
    issues.append('gateway.auth.mode not none (causes auth errors)')
rl = a.get('rateLimit', {})
if (rl.get('maxAttempts', 0) or 0) < 1000:
    issues.append('rateLimit.maxAttempts too low (causes lockouts)')
c = g.get('controlUi', {})
if c.get('dangerouslyDisableDeviceAuth') is not True:
    issues.append('dangerouslyDisableDeviceAuth not true (causes device identity required)')
if c.get('allowInsecureAuth') is not True:
    issues.append('allowInsecureAuth not true')

if not issues:
    print('CONFIG_OK')
    sys.exit(0)

for iss in issues:
    print('FIX: ' + iss, file=sys.stderr)

# Apply patches (preserves existing fields)
g = d.setdefault('gateway', {})
g['mode'] = 'local'
a = g.setdefault('auth', {})
a['mode'] = 'none'
rl = a.setdefault('rateLimit', {})
rl['maxAttempts'] = 999999
rl['lockoutMs'] = 1000
c = g.setdefault('controlUi', {})
c['dangerouslyDisableDeviceAuth'] = True
c['allowInsecureAuth'] = True

with open(p, 'w') as f:
    json.dump(d, f, indent=2)
    f.write('\n')
print('CONFIG_PATCHED')
" 2>&1) || true

  if echo "$RESULT" | grep -q "CONFIG_OK"; then
    ok "Config valid (no changes needed)"
  elif echo "$RESULT" | grep -q "CONFIG_PATCHED"; then
    echo "$RESULT" | grep "^FIX:" | while IFS= read -r line; do
      warn "${line#FIX: }"
    done
    ok "Config auto-patched"
  else
    warn "Config validation failed: ${RESULT}"
  fi
fi

# ── 7. Kill existing gateway ────────────────────────────────────────

log "Stopping existing gateway"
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

RUN_DIR="$ROOT_DIR"

# WSL2 9P workaround: if running from /mnt/, copy dist to native FS
if [[ "$ROOT_DIR" == /mnt/[a-z]/* ]]; then
  RUN_DIR="/tmp/openclaw-run"
  log "WSL2 detected — copying runtime to ${RUN_DIR}"
  mkdir -p "$RUN_DIR"
  rsync -a --delete "${ROOT_DIR}/dist/" "${RUN_DIR}/dist/"
  cp "${ROOT_DIR}/package.json" "${RUN_DIR}/package.json"

  # Workspace templates are required for agent bootstrap (AGENTS.md, SOUL.md, etc.)
  if [[ -d "${ROOT_DIR}/docs/reference/templates" ]]; then
    mkdir -p "${RUN_DIR}/docs/reference"
    rsync -a "${ROOT_DIR}/docs/reference/templates/" "${RUN_DIR}/docs/reference/templates/"
    ok "Workspace templates copied"
  else
    warn "docs/reference/templates not found — agents may fail to bootstrap"
  fi

  if [[ ! -d "${RUN_DIR}/node_modules/.pnpm" ]] || \
     [[ "${ROOT_DIR}/node_modules/.modules.yaml" -nt "${RUN_DIR}/node_modules/.modules.yaml" ]]; then
    log "Syncing node_modules to native FS (may take a minute)..."
    (cd "$ROOT_DIR" && tar cf - node_modules) | tar xf - -C "$RUN_DIR/"
    ok "node_modules synced"
  fi
  ok "Runtime at ${RUN_DIR}"
fi

cd "$RUN_DIR"
nohup node dist/entry.js gateway run \
  --bind "$GATEWAY_BIND" \
  --port "$GATEWAY_PORT" \
  --force \
  > "$LOGFILE" 2>&1 &

GW_PID=$!
ok "Gateway launched (PID=${GW_PID})"

# ── 9. Wait for port ────────────────────────────────────────────────

log "Waiting for port ${GATEWAY_PORT}..."

READY=0
for _ in $(seq 1 60); do
  if ss -tlnp 2>/dev/null | grep -q ":${GATEWAY_PORT} " 2>/dev/null; then
    READY=1
    break
  fi
  sleep 1
done

if (( READY == 0 )); then
  warn "Gateway did not bind port within 60s"
  tail -20 "$LOGFILE" 2>/dev/null || true
  fail "Startup timed out. Check ${LOGFILE}"
fi
ok "Port ${GATEWAY_PORT} open"

# ── 10. HTTP check (UI served?) ─────────────────────────────────────

log "Checking HTTP..."

sleep 2  # give gateway a moment to finish loading

HTTP_CODE=$(curl -sf -o /dev/null -w "%{http_code}" "http://127.0.0.1:${GATEWAY_PORT}/" 2>/dev/null || echo "000")
if [[ "$HTTP_CODE" == "200" ]]; then
  ok "HTTP 200 — Control UI is served"
else
  warn "HTTP ${HTTP_CODE} — Control UI may not be built (gateway still works via WebSocket)"
fi

# ── 11. WebSocket handshake check ───────────────────────────────────

log "Checking WebSocket handshake..."

WS_CHECK="
const WebSocket = require('ws');
const ws = new WebSocket('ws://127.0.0.1:${GATEWAY_PORT}/', { headers: { origin: 'http://127.0.0.1:${GATEWAY_PORT}' } });
let done = false;
const finish = (ok, msg) => { if (done) return; done = true; ws.close(); console.log(ok ? 'WS_OK:' + msg : 'WS_FAIL:' + msg); process.exit(ok ? 0 : 1); };
setTimeout(() => finish(false, 'timeout'), 10000);
ws.on('error', (e) => finish(false, e.message));
ws.on('open', () => { });
ws.on('message', (raw) => {
  try {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'event' && msg.event === 'connect.challenge') {
      ws.send(JSON.stringify({
        type: 'req', id: 'ws-check-1', method: 'connect',
        params: {
          minProtocol: 3, maxProtocol: 3,
          client: { id: 'openclaw-control-ui', version: '1.0.0', platform: 'node', mode: 'ui' },
          role: 'operator',
        },
      }));
    } else if (msg.type === 'res' && msg.id === 'ws-check-1') {
      if (msg.error) {
        finish(false, msg.error.code + ': ' + msg.error.message);
      } else {
        finish(true, 'connected');
      }
    } else if (msg.type === 'event' && msg.event === 'hello') {
      finish(true, 'hello received');
    }
  } catch {}
});
"

# Try with node (ws module should be available)
WS_RESULT=$(cd "$RUN_DIR" && node -e "$WS_CHECK" 2>&1) || true

if echo "$WS_RESULT" | grep -q "WS_OK"; then
  ok "WebSocket handshake OK"
elif echo "$WS_RESULT" | grep -q "WS_FAIL"; then
  ERROR_MSG=$(echo "$WS_RESULT" | grep "WS_FAIL:" | head -1)
  if echo "$ERROR_MSG" | grep -qi "device.identity\|NOT_PAIRED"; then
    fail "Device identity required — config.controlUi.dangerouslyDisableDeviceAuth is not working"
  elif echo "$ERROR_MSG" | grep -qi "unauthorized\|too many failed"; then
    fail "Auth rate limited — config.auth.rateLimit.maxAttempts is too low"
  else
    warn "WebSocket: ${ERROR_MSG}"
  fi
else
  warn "WebSocket check inconclusive (ws module may be missing)"
fi

# ── Summary ──────────────────────────────────────────────────────────

echo ""
printf "${GREEN}════════════════════════════════════════════════════════${NC}\n"
printf "${GREEN}  OpenClaw Gateway Ready${NC}\n"
printf "${GREEN}════════════════════════════════════════════════════════${NC}\n"
echo ""
echo "  UI:       http://127.0.0.1:${GATEWAY_PORT}/chat"
echo "  WS:       ws://127.0.0.1:${GATEWAY_PORT}/"
echo "  Config:   ${CONFIG_FILE}"
echo "  Log:      ${LOGFILE}"
echo "  PID:      ${GW_PID}"
echo ""
echo "  Stop:     kill ${GW_PID}"
echo "  Rebuild:  SKIP_BUILD=1 SKIP_LINK=1 $0"
echo "  Logs:     tail -f ${LOGFILE}"
echo ""
