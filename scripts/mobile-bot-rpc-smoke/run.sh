#!/usr/bin/env bash
# Headless smoke test for Mobile Bot Phase 1 (RPC parity, zod validation,
# MobileEventBus bot:event fan-out, and webApi.ts bot methods + SSE listener).
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-mobile-bot-rpc-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

STUBS="./scripts/mobile-bot-rpc-smoke/stubs.ts"

NODE_PATH=apps/desktop/node_modules "$ESBUILD" scripts/mobile-bot-rpc-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --banner:js="import { createRequire as __mcodeCreateRequire } from 'node:module'; const require = __mcodeCreateRequire(import.meta.url);" \
  --tsconfig=apps/desktop/tsconfig.json \
  --alias:@main/bots/BotManager.js="$STUBS" \
  --alias:@main/bots/botItemService.js="$STUBS" \
  --alias:@main/bots/channels/BotChannelManager.js="$STUBS" \
  --alias:@main/bots/botRoutineService.js="$STUBS" \
  --alias:@main/bots/botWorkerDispatcher.js="$STUBS" \
  --alias:@main/bots/botDelegationDispatcher.js="$STUBS" \
  --alias:@main/claude/RuntimeManager.js="$STUBS" \
  --alias:@main/ipc/automation.js="$STUBS" \
  --alias:@main/lib/logger.js="$STUBS" \
  --alias:@main/mobile/mobileRpc.js="$STUBS" \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
