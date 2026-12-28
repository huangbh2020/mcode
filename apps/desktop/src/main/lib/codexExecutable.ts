/**
 * Locate the executable Mcode spawns to run the USER'S Codex CLI.
 *
 * Codex sessions no longer bundle or download a vendored binary: they run
 * whatever `codex` CLI the user installed and keeps updated (npm global
 * `@openai/codex`, Homebrew, cargo, or native drop) — the same CLI their
 * terminal runs.
 *
 * Just like `claudeExecutable.ts` / `piExecutable.ts`, `which("codex")` on
 * Windows resolves to an npm `.cmd` shim (`codex.cmd`), which
 * `child_process.spawn` cannot launch directly without `shell: true` (and
 * `shell: true` breaks JSON / `-c` arguments and paths with spaces). We follow
 * the shim to `@openai/codex`:
 *   1. Prefer launching the package's native `codex[.exe]` binary directly
 *      (fast startup, direct signal delivery, zero intermediate Node wrapper).
 *   2. Fall back to launching `@openai/codex/bin/codex.js` via `node` (or
 *      Electron's `ELECTRON_RUN_AS_NODE=1`) so future upstream package layout
 *      changes keep working without Mcode updates.
 *   3. Last resort: let a shell resolve the shim (`shell: true`).
 *
 * Pure node (no electron, no logger) so smoke scripts can import it directly.
 */
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { CodexCliStatus } from "@contracts/ipc";
import { which, whichAsync } from "@main/lib/binaryResolve.js";
import { compareVersions } from "@main/lib/claudeExecutable.js";

export type CodexExecutableSource =
  | "native"
  | "npm"
  | "native-installer"
  | "node-launcher"
  | "shim";

export interface CodexExecutable {
  /** What `child_process.spawn` gets as `command`. */
  command: string;
  /** Args that must precede the CLI's own args (e.g. `bin/codex.js`). */
  preArgs: string[];
  /** Extra environment needed by the launch form (e.g. ELECTRON_RUN_AS_NODE
   *  or CODEX_MANAGED_PACKAGE_ROOT). */
  env?: Record<string, string>;
  /** Last resort only: let a shell resolve the shim. */
  shell?: boolean;
  /** The path a user would recognise (`which codex`). */
  path: string;
  source: CodexExecutableSource;
}

/** Minimum Codex CLI version calibrated for `codex app-server`
 *  (capabilities.experimentalApi, dynamicTools, thread/revert, skills/extraRoots/set). */
export const MIN_CODEX_CLI_VERSION = "0.153.4";

const CACHE_MS = 10 * 60_000;
let cacheGen = 0;
let cached: { at: number; value: CodexExecutable | null } | undefined;
let cachedVersion: { key: string; at: number; value: string | null } | undefined;
let pendingResolve: Promise<CodexExecutable | null> | null = null;
const pendingVersions = new Map<string, Promise<string | null>>();

export function invalidateCodexExecutableCache(): void {
  cacheGen += 1;
  cached = undefined;
  cachedVersion = undefined;
  pendingResolve = null;
  pendingVersions.clear();
}

export class CodexCliUnavailableError extends Error {
  constructor(
    readonly reason: "not-installed" | "too-old",
    message: string,
    readonly version?: string | null,
  ) {
    super(message);
    this.name = "CodexCliUnavailableError";
  }
}

/** Native executable magic numbers: PE, ELF, Mach-O. */
function isNativeBinary(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(4);
    const n = readSync(fd, buf, 0, 4, 0);
    if (n < 2) return false;
    if (buf[0] === 0x4d && buf[1] === 0x5a) return true; // MZ
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true; // ELF
    if (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe) return true;
    if ((buf[0] === 0xfe && buf[1] === 0xed) || (buf[0] === 0xcf && buf[1] === 0xfa)) return true;
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function vendorTriple(): string | null {
  switch (`${process.platform}-${process.arch}`) {
    case "darwin-arm64": return "aarch64-apple-darwin";
    case "darwin-x64": return "x86_64-apple-darwin";
    case "linux-arm64": return "aarch64-unknown-linux-musl";
    case "linux-x64": return "x86_64-unknown-linux-musl";
    case "win32-x64": return "x86_64-pc-windows-msvc";
    case "win32-arm64": return "aarch64-pc-windows-msvc";
    default: return null;
  }
}

function nativeBinaryName(): string {
  return process.platform === "win32" ? "codex.exe" : "codex";
}

/** Probe a single package dir for `@openai/codex`'s native binary (0.153+
 *  `vendor/<triple>/bin/codex[.exe]` first, legacy `vendor/<triple>/codex/`
 *  second). */
function findNativeInVendorDir(pkgDir: string): { binary: string; archRoot: string } | null {
  const triple = vendorTriple();
  if (!triple) return null;
  const archRoot = join(pkgDir, "vendor", triple);
  const binPath = join(archRoot, "bin", nativeBinaryName());
  if (existsSync(binPath)) return { binary: binPath, archRoot };
  const legacyPath = join(archRoot, "codex", nativeBinaryName());
  if (existsSync(legacyPath)) return { binary: legacyPath, archRoot };
  return null;
}

/** Resolve the native `codex[.exe]` inside an `@openai/codex` installation.
 *  Checks both the wrapper package's own `vendor/` and its optionalDependency
 *  platform package (`@openai/codex-<platform>-<arch>`). */
function resolveNativeFromWrapperPkg(pkgDir: string): { binary: string; archRoot: string } | null {
  const local = findNativeInVendorDir(pkgDir);
  if (local) return local;
  const platformPkg = `@openai/codex-${process.platform}-${process.arch}`;
  try {
    const req = createRequire(join(pkgDir, "package.json"));
    const platPkgJson = req.resolve(`${platformPkg}/package.json`);
    return findNativeInVendorDir(dirname(platPkgJson));
  } catch {
    const nestedPlatDir = join(pkgDir, "node_modules", "@openai", `codex-${process.platform}-${process.arch}`);
    if (existsSync(nestedPlatDir)) return findNativeInVendorDir(nestedPlatDir);
  }
  return null;
}

function shimTarget(shimPath: string, pkgDir: string): string | null {
  try {
    const text = readFileSync(shimPath, "utf8");
    const m = text.match(/@openai[\\/]codex[\\/]([^"'\r\n%*|<>]+)/);
    if (m?.[1]) {
      const rel = m[1].replace(/[\\/]+$/, "").trim();
      if (rel) return join(pkgDir, rel);
    }
  } catch {
    /* fall through to package.json */
  }
  try {
    const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const rel = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.["codex"];
    if (typeof rel === "string" && rel) return join(pkgDir, rel);
  } catch {
    /* ignore */
  }
  return null;
}

function nodeLauncher(): { command: string; env?: Record<string, string> } {
  const onPath = which("node");
  if (onPath) return { command: onPath };
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
}

function buildNpmNativeExecutable(
  foundPath: string,
  pkgDir: string,
  native: { binary: string; archRoot: string },
): CodexExecutable {
  const env: Record<string, string> = {
    CODEX_MANAGED_PACKAGE_ROOT: pkgDir,
    CODEX_MANAGED_BY_NPM: "1",
  };
  // Legacy @openai/codex (<0.153) ships helper tools under vendor/<triple>/path.
  const helperPathDir = join(native.archRoot, "path");
  if (existsSync(helperPathDir)) {
    const sep = process.platform === "win32" ? ";" : ":";
    env["PATH"] = [helperPathDir, process.env["PATH"] ?? ""].filter(Boolean).join(sep);
  }
  return {
    command: native.binary,
    preArgs: [],
    env,
    path: foundPath,
    source: "npm",
  };
}

export function spawnableCodexExecutable(found: string): CodexExecutable {
  const isWindowsShim = process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(found);
  if (!isWindowsShim && isNativeBinary(found)) {
    return { command: found, preArgs: [], path: found, source: "native" };
  }

  // Resolve realpath for POSIX symlinks (e.g. /usr/local/bin/codex →
  // ../lib/node_modules/@openai/codex/bin/codex.js).
  let resolvedFile = found;
  try {
    resolvedFile = realpathSync(found);
  } catch {
    /* keep found */
  }
  const realPkgDir =
    basename(dirname(resolvedFile)) === "bin" && basename(dirname(dirname(resolvedFile))) === "codex"
      ? dirname(dirname(resolvedFile))
      : null;

  const pkgDir = realPkgDir && existsSync(join(realPkgDir, "package.json"))
    ? realPkgDir
    : join(dirname(found), "node_modules", "@openai", "codex");

  if (isWindowsShim || existsSync(pkgDir)) {
    if (existsSync(pkgDir)) {
      const native = resolveNativeFromWrapperPkg(pkgDir);
      if (native) return buildNpmNativeExecutable(found, pkgDir, native);
    }
    const target = shimTarget(found, pkgDir);
    if (target && existsSync(target)) {
      if (isNativeBinary(target)) {
        return { command: target, preArgs: [], path: found, source: "npm" };
      }
      if (/\.(c?js|mjs)$/i.test(target)) {
        const node = nodeLauncher();
        return {
          command: node.command,
          preArgs: [target],
          env: node.env,
          path: found,
          source: "node-launcher",
        };
      }
    }
    return { command: found, preArgs: [], shell: true, path: found, source: "shim" };
  }

  if (isWindowsShim) {
    return { command: found, preArgs: [], shell: true, path: found, source: "shim" };
  }
  if (/\.(c?js|mjs)$/i.test(resolvedFile)) {
    const node = nodeLauncher();
    return {
      command: node.command,
      preArgs: [resolvedFile],
      env: node.env,
      path: found,
      source: "node-launcher",
    };
  }
  return { command: found, preArgs: [], shell: process.platform !== "win32", path: found, source: "shim" };
}

async function nodeLauncherAsync(): Promise<{ command: string; env?: Record<string, string> }> {
  const onPath = await whichAsync("node");
  if (onPath) return { command: onPath };
  return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: "1" } };
}

async function spawnableCodexExecutableAsync(found: string): Promise<CodexExecutable> {
  const isWindowsShim = process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(found);
  if (!isWindowsShim && isNativeBinary(found)) {
    return { command: found, preArgs: [], path: found, source: "native" };
  }
  let resolvedFile = found;
  try {
    resolvedFile = realpathSync(found);
  } catch {
    /* keep found */
  }
  const realPkgDir =
    basename(dirname(resolvedFile)) === "bin" && basename(dirname(dirname(resolvedFile))) === "codex"
      ? dirname(dirname(resolvedFile))
      : null;

  const pkgDir = realPkgDir && existsSync(join(realPkgDir, "package.json"))
    ? realPkgDir
    : join(dirname(found), "node_modules", "@openai", "codex");

  if (isWindowsShim || existsSync(pkgDir)) {
    if (existsSync(pkgDir)) {
      const native = resolveNativeFromWrapperPkg(pkgDir);
      if (native) return buildNpmNativeExecutable(found, pkgDir, native);
    }
    const target = shimTarget(found, pkgDir);
    if (target && existsSync(target)) {
      if (isNativeBinary(target)) {
        return { command: target, preArgs: [], path: found, source: "npm" };
      }
      if (/\.(c?js|mjs)$/i.test(target)) {
        const node = await nodeLauncherAsync();
        return {
          command: node.command,
          preArgs: [target],
          env: node.env,
          path: found,
          source: "node-launcher",
        };
      }
    }
    return { command: found, preArgs: [], shell: true, path: found, source: "shim" };
  }

  if (isWindowsShim) {
    return { command: found, preArgs: [], shell: true, path: found, source: "shim" };
  }
  if (/\.(c?js|mjs)$/i.test(resolvedFile)) {
    const node = await nodeLauncherAsync();
    return {
      command: node.command,
      preArgs: [resolvedFile],
      env: node.env,
      path: found,
      source: "node-launcher",
    };
  }
  return { command: found, preArgs: [], shell: process.platform !== "win32", path: found, source: "shim" };
}

/** Resolve the user's Codex CLI, or null when not installed. Cached 10 min. */
export function resolveCodexExecutable(): CodexExecutable | null {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  let value: CodexExecutable | null = null;
  const onPath = which("codex");
  if (onPath) {
    value = spawnableCodexExecutable(onPath);
  } else {
    const native = join(homedir(), ".local", "bin", nativeBinaryName());
    if (existsSync(native)) {
      value = isNativeBinary(native)
        ? { command: native, preArgs: [], path: native, source: "native-installer" }
        : spawnableCodexExecutable(native);
    }
  }
  cached = { at: Date.now(), value };
  return value;
}

export function resolveCodexExecutableAsync(): Promise<CodexExecutable | null> {
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return Promise.resolve(cached.value);
  }
  if (pendingResolve) return pendingResolve;
  const gen = cacheGen;
  const task = (async (): Promise<CodexExecutable | null> => {
    const onPath = await whichAsync("codex");
    let value: CodexExecutable | null = null;
    if (onPath) {
      value = await spawnableCodexExecutableAsync(onPath);
    } else {
      const native = join(homedir(), ".local", "bin", nativeBinaryName());
      if (existsSync(native)) {
        value = isNativeBinary(native)
          ? { command: native, preArgs: [], path: native, source: "native-installer" }
          : await spawnableCodexExecutableAsync(native);
      }
    }
    if (cacheGen === gen) {
      cached = { at: Date.now(), value };
    }
    return value;
  })().finally(() => {
    if (pendingResolve === task) pendingResolve = null;
  });
  pendingResolve = task;
  return task;
}

/** `codex --version` → dotted version (e.g. "0.177.3"), or null on failure. */
export function probeCodexCliVersion(
  exe: CodexExecutable,
  timeoutMs = 8_000,
  force = false,
): Promise<string | null> {
  const key = `${exe.command}|${exe.preArgs.join(" ")}`;
  if (!force && cachedVersion && cachedVersion.key === key && Date.now() - cachedVersion.at < CACHE_MS) {
    return Promise.resolve(cachedVersion.value);
  }
  if (!force) {
    const inFlight = pendingVersions.get(key);
    if (inFlight) return inFlight;
  }
  const gen = cacheGen;
  const task = new Promise<string | null>((resolve) => {
    execFile(
      exe.command,
      [...exe.preArgs, "--version"],
      {
        timeout: timeoutMs,
        windowsHide: true,
        shell: exe.shell,
        env: { ...process.env, ...exe.env },
      },
      (err, stdout) => {
        const value = err ? null : (stdout.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*/)?.[0] ?? null);
        if (cacheGen === gen) {
          cachedVersion = { key, at: Date.now(), value };
        }
        resolve(value);
      },
    );
  }).finally(() => {
    if (pendingVersions.get(key) === task) pendingVersions.delete(key);
  });
  pendingVersions.set(key, task);
  return task;
}

export async function assertCodexCliUsable(
  executable?: CodexExecutable | null,
  force = false,
): Promise<{ executable: CodexExecutable; version: string | null }> {
  if (force) invalidateCodexExecutableCache();
  const resolved = executable ?? (await resolveCodexExecutableAsync());
  if (!resolved) {
    throw new CodexCliUnavailableError(
      "not-installed",
      "未检测到 Codex CLI。请先安装: npm install -g @openai/codex(或到 设置 → Agent → 终端会话类型 安装)。Codex CLI not found on PATH.",
    );
  }
  const version = await probeCodexCliVersion(resolved, 8_000, force).catch(() => null);
  if (version && compareVersions(version, MIN_CODEX_CLI_VERSION) < 0) {
    throw new CodexCliUnavailableError(
      "too-old",
      `Codex CLI 版本过旧(${version} < ${MIN_CODEX_CLI_VERSION}),请到 设置 → Agent 更新,或执行: npm install -g @openai/codex@latest`,
      version,
    );
  }
  return { executable: resolved, version };
}

export async function getCodexCliStatus(force = false): Promise<CodexCliStatus> {
  if (force) invalidateCodexExecutableCache();
  const executable = await resolveCodexExecutableAsync();
  if (!executable) {
    return {
      installed: false,
      minVersion: MIN_CODEX_CLI_VERSION,
      usable: false,
      reason: "not-installed",
    };
  }
  const version = await probeCodexCliVersion(executable, 8_000, force).catch(() => null);
  const tooOld = version !== null && compareVersions(version, MIN_CODEX_CLI_VERSION) < 0;
  return {
    installed: true,
    path: executable.path,
    ...(version ? { version } : {}),
    minVersion: MIN_CODEX_CLI_VERSION,
    usable: !tooOld,
    ...(tooOld ? { reason: "too-old" as const } : {}),
  };
}
