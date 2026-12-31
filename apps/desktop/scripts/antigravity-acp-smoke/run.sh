#!/usr/bin/env bash
# Headless smoke for the Antigravity ACP provider stack:
#   - model listing folding + wire-model resolution,
#   - full ACP round-trip against the scripted fake-agy.mjs (initialize /
#     session/new / set_model / thought+message chunks / plan / usage /
#     permission / question / elicitation / bash card / auth-required error),
#   - credential mutex serialization + identity-matching helpers,
#   - agy ≥1.6 login invocation switch (`agy login --no-browser` vs legacy
#     `acp --login`) and live OAuth-URL parsing (antigravityLoginParse).
# Electron / repositories / logger / sessionSync are esbuild-alias stubs.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-antigravity-acp-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find ../../node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

"$ESBUILD" scripts/antigravity-acp-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --tsconfig=tsconfig.json \
  --alias:electron=./scripts/antigravity-acp-smoke/stub-electron.ts \
  --alias:@main/lib/logger.js=./scripts/antigravity-acp-smoke/stub-logger.ts \
  --alias:@main/lib/sessionSync.js=./scripts/antigravity-acp-smoke/stub-sessionSync.ts \
  --alias:@main/store/repositories.js=./scripts/antigravity-acp-smoke/stub-repositories.ts \
  --alias:@main/store/botRepositories.js=./scripts/antigravity-acp-smoke/stub-botRepositories.ts \
  --alias:@main/store/db.js=./scripts/antigravity-acp-smoke/stub-db.ts \
  --alias:@main/bots/BotManager.js=./scripts/antigravity-acp-smoke/stub-botManager.ts \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
