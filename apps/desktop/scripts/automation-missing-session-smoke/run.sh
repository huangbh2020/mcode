#!/usr/bin/env bash
# Headless smoke for Bot routine missing-session recovery, non-Bot missing
# session failure marking, tidy digest exclusion of role="routine", and
# active automation session delete protection.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-automation-missing-session-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find ../../node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

"$ESBUILD" scripts/automation-missing-session-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --tsconfig=tsconfig.json \
  --alias:@main/store/repositories.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/store/botRepositories.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/bots/BotManager.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/bots/botWorkerDispatcher.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/bots/botDelegationDispatcher.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/store/db.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/claude/RuntimeManager.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/lib/sessionCwd.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/window.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/lib/logger.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/utils.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/pluginApp/store.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/pluginApp/aiBridge.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/pluginApp/workerManager.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/notifications/webhooks/registry.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/lib/sessionSync.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/lib/perfLog.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/lib/piSessionImport.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/lib/sessionFork.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/lib/sessionContextPreview.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:@main/pluginApp/hostApi/events.js=./scripts/automation-missing-session-smoke/stubs.ts \
  --alias:electron=./scripts/automation-missing-session-smoke/stubs.ts \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
