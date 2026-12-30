#!/usr/bin/env bash
# Headless smoke test for Antigravity Bot coordinator guard wiring.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-agy-bot-guard-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

cat > "$OUT/electron.mjs" << 'EOF'
export const app = { isPackaged: false, getPath: () => process.cwd(), getVersion: () => "0.0.0", on: () => {}, once: () => {}, quit: () => {} };
export const BrowserWindow = { getAllWindows: () => [] };
export const ipcMain = { handle: () => {}, on: () => {} };
export const dialog = {};
export const shell = {};
export const safeStorage = { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() };
export const nativeTheme = { themeSource: "system", shouldUseDarkColors: false, on: () => {} };
export const session = { fromPartition: () => ({}) };
export const clipboard = { readText: () => "", writeText: () => {} };
export const Menu = { buildFromTemplate: () => ({ popup: () => {} }) };
export class WebContentsView {}
export default { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, nativeTheme, session, clipboard, Menu, WebContentsView };
EOF

cat > "$OUT/sqlite.mjs" << 'EOF'
export default class FakeDb {
  pragma() {}
  exec() {}
  prepare() { return { get: () => undefined, all: () => [], run: () => ({ changes: 0 }) }; }
  transaction(fn) { return fn; }
  close() {}
}
EOF

cat > "$OUT/pty.mjs" << 'EOF'
export function spawn() { throw new Error("node-pty stub"); }
EOF

ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1)
if [[ -z "$ESBUILD" ]]; then ESBUILD="npx esbuild"; fi

NODE_PATH=apps/desktop/node_modules "$ESBUILD" scripts/antigravity-bot-guard-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --tsconfig=apps/desktop/tsconfig.json \
  --alias:electron="$OUT/electron.mjs" \
  --alias:better-sqlite3="$OUT/sqlite.mjs" \
  --alias:node-pty="$OUT/pty.mjs" \
  --banner:js="import { createRequire as __mcodeCreateRequire } from 'node:module'; const require = __mcodeCreateRequire(import.meta.url);" \
  --outfile="$OUT/smoke.mjs" --log-level=error

node "$OUT/smoke.mjs"
