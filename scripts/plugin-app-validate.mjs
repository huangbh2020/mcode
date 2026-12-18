#!/usr/bin/env node
/**
 * CLI validator for Mcode Plugin Platform v2 packages (§8.2).
 *
 * Usage:
 *   node scripts/plugin-app-validate.mjs <plugin-dir> [--app-version 0.1.54]
 *
 * Exit codes:
 *   0 — valid
 *   1 — validation errors (invalid manifest, missing asset, escaping path, unknown host call)
 *   2 — invalid CLI invocation
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

function findEsbuildBin() {
  const candidates = [
    path.join(repoRoot, "node_modules/.bin", process.platform === "win32" ? "esbuild.cmd" : "esbuild"),
    path.join(repoRoot, "apps/desktop/node_modules/.bin", process.platform === "win32" ? "esbuild.cmd" : "esbuild"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  const pnpmDir = path.join(repoRoot, "node_modules/.pnpm");
  if (existsSync(pnpmDir)) {
    const dirs = readdirSync(pnpmDir).filter((d) => d.startsWith("esbuild@")).sort();
    const latest = dirs[dirs.length - 1];
    if (latest) {
      const bin = path.join(
        pnpmDir,
        latest,
        "node_modules/esbuild/bin",
        process.platform === "win32" ? "esbuild" : "esbuild",
      );
      if (existsSync(bin)) return bin;
    }
  }
  return null;
}

const args = process.argv.slice(2);
if (args.length === 0 || args[0] === "-h" || args[0] === "--help") {
  console.error("Usage: node scripts/plugin-app-validate.mjs <plugin-dir> [--app-version X.Y.Z]");
  process.exit(2);
}

const targetDir = path.resolve(args[0]);
let appVersion = "0.1.54";
const vIdx = args.indexOf("--app-version");
if (vIdx >= 0 && args[vIdx + 1]) appVersion = args[vIdx + 1];

// Bundle main/pluginApp/manifest.ts on the fly with esbuild (same tool as smoke scripts)
const tmp = mkdtempSync(path.join(tmpdir(), "mcode-plugin-validate-"));
const outFile = path.join(tmp, "manifest.mjs");
try {
  const esbuildBin = findEsbuildBin();
  const cmd = esbuildBin ? (esbuildBin.endsWith(".cmd") ? esbuildBin : process.execPath) : "npx";
  const prefixArgs = esbuildBin
    ? esbuildBin.endsWith(".cmd")
      ? []
      : [esbuildBin]
    : ["esbuild"];
  execFileSync(
    cmd,
    [
      ...prefixArgs,
      path.join(repoRoot, "apps/desktop/src/main/pluginApp/manifest.ts"),
      "--bundle",
      "--platform=node",
      "--format=esm",
      `--outfile=${outFile}`,
      `--alias:@contracts/pluginApp=${path.join(repoRoot, "packages/contracts/src/pluginApp.ts")}`,
      `--alias:@contracts/plugin=${path.join(repoRoot, "packages/contracts/src/plugin.ts")}`,
      `--alias:@main=${path.join(repoRoot, "apps/desktop/src/main")}`,
    ],
    { stdio: "pipe", shell: cmd.endsWith(".cmd") || cmd === "npx" },
  );

  const mod = await import(pathToFileURL(outFile).href);
  const res = mod.validatePluginAppDirectory(targetDir, { appVersion, scanHostCalls: true });

  for (const w of res.warnings ?? []) {
    console.warn(`WARN: ${w}`);
  }
  if (!res.ok) {
    for (const e of res.errors ?? []) {
      console.error(`ERROR: ${e}`);
    }
    process.exit(1);
  }
  console.log(
    `OK: ${res.manifest.id}@${res.manifest.version} (${res.manifest.execution}, ${res.stats?.fileCount ?? 0} files)`,
  );
  process.exit(0);
} catch (err) {
  console.error(`Validator failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
