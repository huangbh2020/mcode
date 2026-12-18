#!/usr/bin/env bash
# Headless smoke for the in-session auto-decompose pipeline:
# model surface build (pi/codex hydration + cached opencode/antigravity + registry merge),
# planner nudge rendering, per-node whitelist clamp, and in-place planning revision.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-orch-clamp-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

"$ESBUILD" scripts/orch-planner-clamp-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --alias:@main/orchestrator/planTool.js=./apps/desktop/src/main/orchestrator/planTool.ts \
  --alias:@contracts/ipc=./packages/contracts/src/ipc.ts \
  --alias:@contracts/orchestration=./packages/contracts/src/orchestration.ts \
  --alias:@main/orchestrator/OrchestratorService.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/store/repositories.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/providers/registry.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/lib/secretStore.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/lib/claudeCliModels.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/lib/piModelsStore.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/lib/codexModelsStore.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/providers/opencode-sdk/opencodeModels.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/providers/antigravity-acp/antigravityModels.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/window.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --alias:@main/lib/logger.js=./scripts/orch-planner-clamp-smoke/stubs.ts \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
