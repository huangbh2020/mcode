#!/usr/bin/env bash
# Headless smoke test for Mcode Bots Phase 1 (botHome + botPreamble).
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-bots-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

NODE_PATH=apps/desktop/node_modules "$ESBUILD" scripts/bots-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --banner:js="import { createRequire as __mcodeCreateRequire } from 'node:module'; const require = __mcodeCreateRequire(import.meta.url);" \
  --tsconfig=apps/desktop/tsconfig.json \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
