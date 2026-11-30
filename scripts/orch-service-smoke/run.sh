#!/usr/bin/env bash
# Headless smoke for OrchestratorService + dispatcher + taskStore + worktreePlanner:
# exercises the REAL scheduling engine without Electron/SQLite/network.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-orch-service-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

"$ESBUILD" scripts/orch-service-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --alias:@main/orchestrator/OrchestratorService.js=./apps/desktop/src/main/orchestrator/OrchestratorService.ts \
  --alias:@main/orchestrator/worktreePlanner.js=./apps/desktop/src/main/orchestrator/worktreePlanner.ts \
  --alias:@main/orchestrator/taskStore.js=./apps/desktop/src/main/orchestrator/taskStore.ts \
  --alias:@contracts/ipc=./packages/contracts/src/ipc.ts \
  --alias:@contracts/orchestration=./packages/contracts/src/orchestration.ts \
  --alias:@contracts/runtime=./packages/contracts/src/runtime.ts \
  --alias:@contracts/session=./packages/contracts/src/session.ts \
  --alias:@main/store/repositories.js=./scripts/orch-service-smoke/stubs.ts \
  --alias:@main/store/db.js=./scripts/orch-service-smoke/stubs.ts \
  --alias:@main/claude/RuntimeManager.js=./scripts/orch-service-smoke/stubs.ts \
  --alias:@main/lib/sessionStart.js=./scripts/orch-service-smoke/stubs.ts \
  --alias:@main/lib/sessionCwd.js=./scripts/orch-service-smoke/stubs.ts \
  --alias:@main/lib/worktreeOps.js=./scripts/orch-service-smoke/stubs.ts \
  --alias:@main/window.js=./scripts/orch-service-smoke/stubs.ts \
  --alias:@main/lib/logger.js=./scripts/orch-service-smoke/stubs.ts \
  --alias:@main/utils.js=./scripts/orch-service-smoke/stubs.ts \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
