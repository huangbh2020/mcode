#!/usr/bin/env bash
# Headless smoke test for Mcode's mcode-desktop proxy (CuaDriverClient +
# DesktopMcpHost + desktopToolPolicy). Runs purely on Node against
# fake-cua-driver.mjs — no Electron, no OS GUI side effects.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-desktop-mcp-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

"$ESBUILD" scripts/desktop-mcp-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --outfile="$OUT/smoke.mjs" --log-level=error

cp scripts/desktop-mcp-smoke/fake-cua-driver.mjs "$OUT/fake-cua-driver.mjs"
node "$OUT/smoke.mjs"
