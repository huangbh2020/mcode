#!/usr/bin/env bash
# Headless smoke test for Antigravity ACP messageId scoping (P0) and
# MessageRepo ON CONFLICT session_id guard (P1) backed by real SQLite via node:sqlite.
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-agy-msgid-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

cat > "$OUT/electron.mjs" << 'EOF'
export const app = {
  isPackaged: false,
  getPath: (name) => (name === "userData" && process.env.MCODE_TEST_USER_DATA) ? process.env.MCODE_TEST_USER_DATA : process.cwd(),
  getVersion: () => "0.0.0",
  on: () => {},
  once: () => {},
  quit: () => {},
};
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
import { DatabaseSync } from "node:sqlite";

export default class NodeSqliteCompat {
  constructor(filename) {
    this._db = new DatabaseSync(filename);
  }
  pragma(sql) {
    this._db.exec(`PRAGMA ${sql}`);
  }
  exec(sql) {
    this._db.exec(sql);
    return this;
  }
  prepare(sql) {
    const stmt = this._db.prepare(sql);
    return {
      get: (...args) => stmt.get(...args),
      all: (...args) => stmt.all(...args),
      run: (...args) => stmt.run(...args),
    };
  }
  transaction(fn) {
    return (...args) => {
      this._db.exec("BEGIN");
      try {
        const res = fn(...args);
        this._db.exec("COMMIT");
        return res;
      } catch (err) {
        this._db.exec("ROLLBACK");
        throw err;
      }
    };
  }
  close() {
    this._db.close();
  }
}
EOF

cat > "$OUT/pty.mjs" << 'EOF'
export function spawn() { throw new Error("node-pty stub"); }
EOF

ESBUILD=""
if [[ -d node_modules/.pnpm ]]; then
  ESBUILD=$(find node_modules/.pnpm -path "*esbuild/bin/esbuild" -type f 2>/dev/null | sort -V | tail -1 || true)
fi
if [[ -z "$ESBUILD" && -n "${MCODE_ESBUILD_BIN:-}" ]]; then
  ESBUILD="$MCODE_ESBUILD_BIN"
fi
if [[ -z "$ESBUILD" ]]; then
  ESBUILD="npx esbuild"
fi

NODE_PATH="${MCODE_NODE_PATH:-apps/desktop/node_modules}" "$ESBUILD" scripts/antigravity-message-id-smoke/main.ts \
  --bundle --platform=node --format=esm \
  --tsconfig=apps/desktop/tsconfig.json \
  --alias:electron="$OUT/electron.mjs" \
  --alias:better-sqlite3="$OUT/sqlite.mjs" \
  --alias:node-pty="$OUT/pty.mjs" \
  --external:node:sqlite \
  --banner:js="import { createRequire as __mcodeCreateRequire } from 'node:module'; const require = __mcodeCreateRequire(import.meta.url);" \
  --outfile="$OUT/smoke.mjs" --log-level=error

node --no-warnings "$OUT/smoke.mjs"
