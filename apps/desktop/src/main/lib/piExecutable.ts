/**
 * Locate the executable Mcode spawns to run the USER'S Pi CLI.
 *
 * Pi sessions no longer bundle or download an in-process SDK copy: they
 * spawn whatever `pi` CLI the user installed and keeps updated (npm global
 * `@earendil-works/pi-coding-agent`) — the same CLI their terminal runs.
 *
 * Just like `claudeExecutable.ts`, `which("pi")` on Windows resolves to an
 * npm `.cmd` shim (`pi.cmd`), which `child_process.spawn` cannot launch
 * directly without `shell: true` (and `shell: true` breaks JSON / paths with
 * spaces). We follow the shim to `@earendil-works/pi-coding-agent`'s JS
 * launcher (`dist/bundle/cli.js`) and spawn it directly with `node` (or
 * Electron's `ELECTRON_RUN_AS_NODE=1` fallback), or directly if a native
 * binary is ever shipped.
 *
 * Pure node (no electron, no logger) so smoke scripts can import it directly.
 */
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { which, whichAsync } from "@main/lib/binaryResolve.js";
import { compareVersions } from "@main/lib/claudeExecutable.js";
import type { PiCliStatus } from "@contracts/ipc";

export type PiExecutableSource =
  | "native"
  | "npm"
  | "node-launcher"
  | "shim";

export interface PiExecutable {
  /** What `child_process.spawn` gets as `command`. */
  command: string;
  /** Args that must precede the CLI's own args (the `node <cli.js>` form). */
  preArgs: string[];
  /** Extra environment needed when using Electron's own node runtime. */
  env?: Record<string, string>;
  /** Last resort only: let a shell resolve the shim. */
  shell?: boolean;
  /** The path a user would recognise (`which pi`). */
  path: string;
  source: PiExecutableSource;
}

/** Minimum Pi CLI version verified to support `--mode rpc`, `registerMcpServer`,
 *  `registerProvider`, and `get_session_stats.contextUsage`. */
export const MIN_PI_CLI_VERSION = "1.5.2";

const CACHE_MS = 10 * 60_000;
let cacheGen = 0;
let cached: { at: number; value: PiExecutable | null } | undefined;
let cachedVersion: { key: string; at: number; value: string | null } | undefined;
let pendingResolve: Promise<PiExecutable | null> | null = null;
const pendingVersions = new Map<string, Promise<string | null>>();

export function invalidatePiExecutableCache(): void {
  cacheGen += 1;
  cached = undefined;
  cachedVersion = undefined;
  pendingResolve = null;
  pendingVersions.clear();
}

export class PiCliUnavailableError extends Error {
  constructor(
    readonly reason: "not-installed" | "too-old",
    message: string,
    readonly version?: string | null,
  ) {
    super(message);
    this.name = "PiCliUnavailableError";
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

function shimTarget(shimPath: string, pkgDir: string): string | null {
  try {
    const text = readFileSync(shimPath, "utf8");
    const m = text.match(/@earendil-works[\\/]pi-coding-agent[\\/]([^"'\r\n%*|<>]+)/);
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
    const rel = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.["pi"];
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

export function spawnablePiExecutable(found: string): PiExecutable {
  const isWindowsShim = process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(found);
  if (!isWindowsShim && isNativeBinary(found)) {
    return { command: found, preArgs: [], path: found, source: "native" };
  }

  const pkgDir = join(dirname(found), "node_modules", "@earendil-works", "pi-coding-agent");
  if (isWindowsShim || existsSync(pkgDir)) {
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
  if (/\.(c?js|mjs)$/i.test(found)) {
    const node = nodeLauncher();
    return {
      command: node.command,
      preArgs: [found],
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

async function spawnablePiExecutableAsync(found: string): Promise<PiExecutable> {
  const isWindowsShim = process.platform === "win32" && /\.(cmd|bat|ps1)$/i.test(found);
  if (!isWindowsShim && isNativeBinary(found)) {
    return { command: found, preArgs: [], path: found, source: "native" };
  }
  const pkgDir = join(dirname(found), "node_modules", "@earendil-works", "pi-coding-agent");
  if (isWindowsShim || existsSync(pkgDir)) {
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
  if (/\.(c?js|mjs)$/i.test(found)) {
    const node = await nodeLauncherAsync();
    return {
      command: node.command,
      preArgs: [found],
      env: node.env,
      path: found,
      source: "node-launcher",
    };
  }
  return { command: found, preArgs: [], shell: process.platform !== "win32", path: found, source: "shim" };
}

export function resolvePiExecutable(): PiExecutable | null {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  let value: PiExecutable | null = null;
  const onPath = which("pi");
  if (onPath) {
    value = spawnablePiExecutable(onPath);
  }
  cached = { at: Date.now(), value };
  return value;
}

export function resolvePiExecutableAsync(): Promise<PiExecutable | null> {
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return Promise.resolve(cached.value);
  }
  if (pendingResolve) return pendingResolve;
  const gen = cacheGen;
  const task = (async (): Promise<PiExecutable | null> => {
    const onPath = await whichAsync("pi");
    const value = onPath ? await spawnablePiExecutableAsync(onPath) : null;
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

export function probePiCliVersion(
  exe: PiExecutable,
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

export async function assertPiCliUsable(
  executable?: PiExecutable | null,
  force = false,
): Promise<{ executable: PiExecutable; version: string | null }> {
  if (force) invalidatePiExecutableCache();
  const resolved = executable ?? (await resolvePiExecutableAsync());
  if (!resolved) {
    throw new PiCliUnavailableError(
      "not-installed",
      "未检测到 Pi CLI。请先安装:npm install -g @earendil-works/pi-coding-agent(或到 设置 → Agent → 终端会话类型 安装)。Pi CLI not found on PATH.",
    );
  }
  const version = await probePiCliVersion(resolved, 8_000, force).catch(() => null);
  if (version && compareVersions(version, MIN_PI_CLI_VERSION) < 0) {
    throw new PiCliUnavailableError(
      "too-old",
      `Pi CLI 版本过旧(${version} < ${MIN_PI_CLI_VERSION}),请到 设置 → Agent → 终端会话类型 更新,或执行:npm install -g @earendil-works/pi-coding-agent@latest`,
      version,
    );
  }
  return { executable: resolved, version };
}

export async function getPiCliStatus(force = false): Promise<PiCliStatus> {
  if (force) invalidatePiExecutableCache();
  const executable = await resolvePiExecutableAsync();
  if (!executable) {
    return {
      installed: false,
      minVersion: MIN_PI_CLI_VERSION,
      usable: false,
      reason: "not-installed",
    };
  }
  const version = await probePiCliVersion(executable, 8_000, force).catch(() => null);
  const tooOld = version !== null && compareVersions(version, MIN_PI_CLI_VERSION) < 0;
  return {
    installed: true,
    path: executable.path,
    ...(version ? { version } : {}),
    minVersion: MIN_PI_CLI_VERSION,
    usable: !tooOld,
    ...(tooOld ? { reason: "too-old" as const } : {}),
  };
}
