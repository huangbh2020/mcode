#!/usr/bin/env bash
# Headless smoke for Plugin Platform v2 source re-sync + git update check.
#
# Bundles scripts/plugin-app-updates-smoke/main.ts with esbuild (tsconfig paths
# apply), aliasing @main/store/repositories.js to the in-memory stub, and
# redirecting HOME/USERPROFILE so ~/.mcode is a scratch dir. Real git drives
# install → check → update against local file:// repos (no network). See
# main.ts for the covered scenarios.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-plugin-app-updates-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

# esbuild rides along as vite's transitive dep (not a direct dependency); fall
# back to npx when absent.
ESBUILD=$(find ../../node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

"$ESBUILD" scripts/plugin-app-updates-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --tsconfig=tsconfig.json \
  --alias:@main/store/repositories.js=./scripts/plugin-app-updates-smoke/stub-repositories.ts \
  --outfile="$OUT/smoke.mjs" --log-level=error

SMOKE_HOME="$OUT/home"
mkdir -p "$SMOKE_HOME"
# Node's os.homedir() honors HOME only on POSIX; on win32 it reads USERPROFILE
# (libuv), so both must point at the scratch home.
HOME="$SMOKE_HOME" USERPROFILE="$SMOKE_HOME" node "$OUT/smoke.mjs"
