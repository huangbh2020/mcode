#!/usr/bin/env bash
# Headless smoke for the macOS ad-hoc self-updater (src/main/macSelfUpdater.ts).
# Exercises manifest parsing, semver comparison, arch matching, URL validation,
# writability checks, SHA-512 verification, real ditto + codesign verification,
# and an end-to-end detached in-place bundle swap (including spaces in paths).
set -euo pipefail
cd "$(dirname "$0")/../.."

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[mac-self-updater-smoke] skipped (macOS only)"
  exit 0
fi

OUT=$(mktemp -d /tmp/mcode-mac-self-updater-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find ../../node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

"$ESBUILD" scripts/mac-self-updater-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --tsconfig=tsconfig.json \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
