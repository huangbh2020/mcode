#!/usr/bin/env bash
# Headless smoke for the voice ASR engine's memory lifecycle (lazy build,
# shared in-flight build, release on model switch / idle, GC hint, abandoned
# session handling). The native sherpa-onnx addon, the settings table and the
# model catalog are aliased to stubs — no model download, no electron.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-voice-lifecycle-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find ../../node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

"$ESBUILD" scripts/voice-lifecycle-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --tsconfig=tsconfig.json \
  --alias:@main/lib/logger.js=./scripts/voice-lifecycle-smoke/stub-logger.ts \
  --alias:@main/store/repositories.js=./scripts/voice-lifecycle-smoke/stub-settings.ts \
  --alias:@main/voice/models.js=./scripts/voice-lifecycle-smoke/stub-models.ts \
  --alias:models.js=./scripts/voice-lifecycle-smoke/stub-models.ts \
  --alias:electron=./scripts/voice-lifecycle-smoke/stub-electron.ts \
  --alias:sherpa-onnx-node=./scripts/voice-lifecycle-smoke/stub-sherpa.ts \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
