#!/usr/bin/env bash
# Rebuild openclaw from source and update the global binary.
# Usage: ./scripts/rebuild-local.sh
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> Building from source..."
pnpm build

echo "==> Linking global binary..."
npm link

echo "==> Done. You can now run: openclaw <command>"
echo "    Alternative (faster on WSL2): node $(pwd)/dist/entry.js <command>"
