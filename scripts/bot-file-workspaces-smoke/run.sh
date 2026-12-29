#!/usr/bin/env bash
# Headless smoke test for pure Bot file-workspace helpers.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-bot-ws-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

NODE_PATH=apps/desktop/node_modules "$ESBUILD" scripts/bot-file-workspaces-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --tsconfig=apps/desktop/tsconfig.json \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
