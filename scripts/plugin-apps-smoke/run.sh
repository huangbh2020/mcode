#!/usr/bin/env bash
# Headless smoke test for Mcode Plugin Platform v2 (Phases 1, 2, 2.5, 3).
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT="apps/desktop/.tmp-plugin-apps-smoke.$$"
mkdir -p "$OUT"
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

# Bundle the Phase 3 worker runner so the smoke test spawns a real worker process
"$ESBUILD" apps/desktop/src/main/pluginApp/workerRunner.ts \
  --bundle --platform=node --format=esm \
  --outfile="$OUT/pluginWorkerRunner.mjs" --log-level=error

# Bundle the smoke test driver (sucrase stays external so require.resolve("sucrase") finds apps/desktop/node_modules/sucrase)
"$ESBUILD" scripts/plugin-apps-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --external:sucrase \
  --alias:@contracts/pluginApp=./packages/contracts/src/pluginApp.ts \
  --alias:@contracts/plugin=./packages/contracts/src/plugin.ts \
  --alias:@contracts/ipc=./packages/contracts/src/ipc.ts \
  --alias:@main/store/repositories.js=./scripts/plugin-apps-smoke/stubs.ts \
  --alias:@main/providers/claude-sdk/customEnv.js=./scripts/plugin-apps-smoke/stubs.ts \
  --alias:@main/plugins/pluginManager.js=./scripts/plugin-apps-smoke/stubs.ts \
  --alias:@main/plugins/pluginManifest.js=./scripts/plugin-apps-smoke/stubs.ts \
  --alias:@main/pluginApp=./apps/desktop/src/main/pluginApp \
  --outfile="$OUT/smoke.mjs" --log-level=error

PLUGIN_WORKER_RUNNER_PATH="$(pwd)/$OUT/pluginWorkerRunner.mjs" \
  node "$OUT/smoke.mjs"
