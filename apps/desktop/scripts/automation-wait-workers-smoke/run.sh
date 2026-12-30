#!/usr/bin/env bash
# Headless smoke test covering:
# 1. AutomationScheduler wait-for-workers/delegations/wakeups convergence (6 scenarios)
# 2. Real botWorkerDispatcher 50ms flushPendingWakeups race, inFlightWakeups, and failure listeners
# 3. NotificationManager skipping automation + bot routine/look-around/tidy sessions
set -euo pipefail
cd "$(dirname "$0")/../.."

OUT=$(mktemp -d /tmp/mcode-automation-wait-workers-smoke.XXXXXX)
trap 'rm -rf "$OUT"' EXIT

ESBUILD_JS=$(find ../../node_modules/.pnpm -path "*esbuild/lib/main.js" -type f 2>/dev/null | sort -V | tail -1)
node --input-type=module - "$OUT/smoke.mjs" "$ESBUILD_JS" <<'EOF'
import { createRequire } from "node:module";
import path from "node:path";

const [outFile, esbuildJs] = process.argv.slice(2);
const require = createRequire(import.meta.url);
const esbuild = require(path.resolve(esbuildJs));
const stubs = path.resolve("scripts/automation-wait-workers-smoke/stubs.ts");

await esbuild.build({
  entryPoints: ["scripts/automation-wait-workers-smoke/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  tsconfig: "tsconfig.json",
  banner: {
    js: "import { createRequire as __mcodeCreateRequire } from 'node:module'; import { fileURLToPath as __mcodeFileURLToPath } from 'node:url'; import { dirname as __mcodeDirname } from 'node:path'; const require = __mcodeCreateRequire(import.meta.url); const __filename = __mcodeFileURLToPath(import.meta.url); const __dirname = __mcodeDirname(__filename);",
  },
  alias: {
    "@main/store/repositories.js": stubs,
    "@main/store/botRepositories.js": stubs,
    "@main/store/db.js": stubs,
    "@main/bots/BotManager.js": stubs,
    "@main/bots/botItemService.js": stubs,
    "@main/bots/botMemoryService.js": stubs,
    "@main/bots/botPluginForwarding.js": stubs,
    "@main/bots/botWorkerProviders.js": stubs,
    "@main/bots/botDelegationDispatcher.js": stubs,
    "@main/claude/RuntimeManager.js": stubs,
    "@main/claude/sessionActions.js": stubs,
    "@main/lib/sessionCwd.js": stubs,
    "@main/lib/sessionSync.js": stubs,
    "@main/lib/logger.js": stubs,
    "@main/lib/worktreeOps.js": stubs,
    "@main/providers/registry.js": stubs,
    "@main/window.js": stubs,
    "@main/utils.js": stubs,
    "@main/pluginApp/store.js": stubs,
    "@main/pluginApp/aiBridge.js": stubs,
    "@main/pluginApp/workerManager.js": stubs,
    "@main/notifications/webhooks/registry.js": stubs,
    electron: stubs,
  },
  plugins: [
    {
      name: "stub-relative-webhook-registry",
      setup(build) {
        build.onResolve({ filter: /^\.\/webhooks\/registry\.js$/ }, (args) => {
          if (args.importer.replaceAll("\\", "/").endsWith("/notifications/NotificationManager.ts")) {
            return { path: stubs };
          }
          return null;
        });
      },
    },
  ],
  outfile: outFile,
  logLevel: "error",
});
EOF

node "$OUT/smoke.mjs"
