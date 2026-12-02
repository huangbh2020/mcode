/**
 * Rebuild native modules for a specific target architecture.
 *
 * WHY THIS EXISTS
 * 1. CI builds macOS arm64, macOS x64, and Windows x64 on matching runners and
 *    passes `MCODE_ARCH` so native modules match the target Electron ABI & arch.
 * 2. `node-pty@1.1.0` ships full N-API prebuilds (`prebuilds/<platform>-<arch>`)
 *    for Windows and macOS (including `conpty.dll`, `OpenConsole.exe`, and
 *    `spawn-helper`), which are ABI-stable across Node and Electron versions.
 *    However, `@electron/rebuild` only recognizes `prebuildify`,
 *    `prebuild-install`, and `node-pre-gyp`, so `electron-builder install-app-deps`
 *    fell back to compiling `node-pty` from source with `node-gyp@9`.
 *    On Windows with pnpm hardlinks on the same drive as `.pnpm-store`, Python's
 *    `os.path.realpath()` inside `gyp` can resolve `node_addon_api.gyp` back to
 *    its content-addressed hardlink in `.pnpm-store/v11/files/...`, causing
 *    `noexcept.gypi not found`.
 *
 * This script:
 *   1. Reads `MCODE_ARCH` (falls back to `process.arch` for local dev).
 *   2. Checks whether `node-pty` already has complete N-API prebuilds for
 *      `${process.platform}-${arch}`. If present:
 *        - Skips rebuilding `node-pty` via `@electron/rebuild`'s `ignoreModules`.
 *        - Removes any stale `node-pty/build/Release` directory so runtime
 *          resolution (`lib/utils.js`) always loads `prebuilds/`.
 *        - Ensures `spawn-helper` has executable permissions (`0755`) on POSIX.
 *   3. Runs `@electron/rebuild` directly (resolved through `electron-builder`'s
 *      dependency tree) with the same options `electron-builder install-app-deps`
 *      uses, so `better-sqlite3` and any future native modules are rebuilt for
 *      the exact Electron version & target arch.
 *   4. Runs `fix-node-pty-conpty.cjs` only if `node-pty` fell back to a source
 *      build (no-op on non-Windows).
 *
 * Run via `pnpm --filter @mcode/desktop rebuild:native`.
 */
"use strict";

const { chmodSync, existsSync, readFileSync, rmSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");

const appDir = resolve(__dirname, "..");
const arch = process.env.MCODE_ARCH || process.arch;
const supported = ["arm64", "x64", "arm", "ia32"];
if (!supported.includes(arch)) {
  console.error(`[rebuild-native] unsupported arch: ${arch}`);
  process.exit(1);
}

// Keep npm_config_arch aligned if MCODE_ARCH was explicit (used by fallback
// tooling such as fix-node-pty-conpty.cjs).
if (process.env.MCODE_ARCH) {
  process.env.npm_config_arch = arch;
}

/**
 * Inspect `node-pty`'s bundled N-API prebuilds for the current platform + arch.
 * Returns the prebuild directory path when all required binaries exist, or null
 * if a source rebuild is needed.
 */
function resolveNodePtyPrebuild() {
  let ptyPkgPath;
  try {
    ptyPkgPath = require.resolve("node-pty/package.json", { paths: [appDir] });
  } catch {
    return null;
  }

  const ptyRoot = dirname(ptyPkgPath);
  const prebuildDir = join(ptyRoot, "prebuilds", `${process.platform}-${arch}`);
  const requiredFiles =
    process.platform === "win32"
      ? ["conpty.node", "pty.node", join("conpty", "conpty.dll"), join("conpty", "OpenConsole.exe")]
      : ["pty.node"];

  if (!requiredFiles.every((rel) => existsSync(join(prebuildDir, rel)))) {
    return null;
  }

  return { ptyRoot, prebuildDir };
}

function resolveElectronRebuild() {
  const ebDir = dirname(require.resolve("electron-builder/package.json", { paths: [appDir] }));
  const ablDir = dirname(require.resolve("app-builder-lib/package.json", { paths: [ebDir] }));
  const { rebuild } = require(require.resolve("@electron/rebuild", { paths: [ablDir] }));
  return { rebuild };
}

function getElectronVersion() {
  const pkgPath = require.resolve("electron/package.json", { paths: [appDir] });
  return JSON.parse(readFileSync(pkgPath, "utf8")).version;
}

async function main() {
  const electronVersion = getElectronVersion();
  const ignoreModules = [];

  const nodePtyPrebuild = resolveNodePtyPrebuild();
  if (nodePtyPrebuild) {
    ignoreModules.push("node-pty");

    // Remove any stale build/Release from earlier source rebuilds so node-pty's
    // loadNativeModule() does not shadow its N-API prebuilds directory.
    const staleReleaseDir = join(nodePtyPrebuild.ptyRoot, "build", "Release");
    if (existsSync(staleReleaseDir)) {
      rmSync(staleReleaseDir, { recursive: true, force: true });
      console.log(`[rebuild-native] removed stale ${staleReleaseDir}`);
    }

    // Ensure spawn-helper is executable on POSIX (npm/pnpm tarballs can drop +x).
    if (process.platform !== "win32") {
      const helperPath = join(nodePtyPrebuild.prebuildDir, "spawn-helper");
      if (existsSync(helperPath)) {
        chmodSync(helperPath, 0o755);
      }
    }

    console.log(
      `[rebuild-native] using node-pty N-API prebuilds at ${nodePtyPrebuild.prebuildDir}`,
    );
  }

  const { rebuild } = resolveElectronRebuild();

  console.log(
    `[rebuild-native] @electron/rebuild electron=${electronVersion} platform=${process.platform} arch=${arch} ignore=[${ignoreModules.join(",")}]`,
  );

  // Scope projectRootPath to appDir so @electron/rebuild scans apps/desktop/node_modules
  // rather than walking up into the workspace root's `node_modules/.pnpm/node_modules`
  // (where uninstalled cross-platform optionalDependencies can leave dangling junctions
  // that crash @electron/rebuild's fs.realpath with ENOENT).
  const rebuilder = rebuild({
    buildPath: appDir,
    electronVersion,
    arch,
    platform: process.platform,
    buildFromSource: false,
    projectRootPath: appDir,
    mode: "sequential",
    disablePreGypCopy: true,
    ignoreModules,
  });

  rebuilder.lifecycle.on("module-found", (moduleName) => {
    console.log(`[rebuild-native] preparing ${moduleName} (arch=${arch})`);
  });
  rebuilder.lifecycle.on("module-skip", (moduleName) => {
    console.log(`[rebuild-native] skipped ${moduleName}`);
  });
  rebuilder.lifecycle.on("module-done", (moduleName) => {
    console.log(`[rebuild-native] finished ${moduleName}`);
  });

  await rebuilder;
  console.log("[rebuild-native] completed native dependencies");

  // Only needed when node-pty was rebuilt from source into build/Release.
  if (!nodePtyPrebuild) {
    require(resolve(__dirname, "fix-node-pty-conpty.cjs"));
  }
}

main().catch((err) => {
  console.error("[rebuild-native] failed:", err);
  process.exit(1);
});
