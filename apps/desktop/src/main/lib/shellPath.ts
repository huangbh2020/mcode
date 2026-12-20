/**
 * Synchronize the user's login/interactive shell PATH into `process.env.PATH`
 * on POSIX platforms (macOS / Linux).
 *
 * Background: GUI Electron apps launched from macOS Finder / Dock / Spotlight
 * (or Linux desktop entries) inherit launchd/systemd's minimal PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`) and never execute `~/.zprofile`, `~/.zshrc`,
 * `~/.bash_profile`, or `~/.bashrc`. As a result, user-installed CLIs living in
 * Homebrew (`/opt/homebrew/bin`), `~/.local/bin`, nvm/fnm/volta/asdf/mise,
 * pnpm/bun/yarn global bins, or `~/.opencode/bin` — as well as `node` / `npm`
 * themselves — are invisible to `which()` and `child_process.exec`.
 *
 * Strategy (two-phase, non-blocking for window creation):
 *   1. Synchronous fast pass (<1ms): append existing well-known POSIX user/pkg
 *      bin directories to `process.env.PATH` without overriding any entries
 *      already present (so launching from a terminal keeps the terminal's order).
 *   2. Asynchronous shell pass (~20-400ms): ask the user's default shell for
 *      its real `PATH` using an interactive login shell (`-ilc`), falling back
 *      to a non-interactive login shell (`-lc`) if interactive startup times
 *      out or fails. Many Node managers (nvm, fnm, bun) initialize inside
 *      `~/.zshrc`, which `-lc` alone does not read.
 *
 * Pure node (no electron, no logger) so smoke scripts and tests can import it.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";

const START_MARKER = "__MCODE_SHELL_PATH_START__";
const END_MARKER = "__MCODE_SHELL_PATH_END__";
const INTERACTIVE_TIMEOUT_MS = 3_500;
const LOGIN_TIMEOUT_MS = 2_000;

export type ShellPathChangeListener = () => void;

let initialized = false;
let readyPromise: Promise<void> = Promise.resolve();
const changeListeners = new Set<ShellPathChangeListener>();

/** Register a callback invoked if the async shell probe adds new entries to
 *  `process.env.PATH` (used to invalidate CLI lookup caches). */
export function onShellPathChanged(listener: ShellPathChangeListener): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

/** Merge PATH directory lists while preserving order and deduplicating. */
export function mergePathLists(...lists: readonly (readonly string[])[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const raw of list) {
      const entry = raw.trim();
      if (!entry || seen.has(entry)) continue;
      seen.add(entry);
      out.push(entry);
    }
  }
  return out.join(delimiter);
}

function splitPathEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(delimiter)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Compare two semver-like version folder names (`v24.13.0` vs `v22.14.0`). */
function compareVersionDirDesc(a: string, b: string): number {
  const parse = (s: string) =>
    s
      .replace(/^v/i, "")
      .split(/[.+-]/)
      .map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/** Resolve the user's nvm default (or newest installed) Node `bin` dir, or null. */
function detectNvmBinDir(home: string): string | null {
  const nvmDir = process.env["NVM_DIR"]?.trim() || join(home, ".nvm");
  const versionsRoot = join(nvmDir, "versions", "node");
  if (!existsSync(versionsRoot)) return null;

  let installed: string[];
  try {
    installed = readdirSync(versionsRoot).filter((name) =>
      existsSync(join(versionsRoot, name, "bin")),
    );
  } catch {
    return null;
  }
  if (installed.length === 0) return null;
  installed.sort(compareVersionDirDesc);

  // Follow `~/.nvm/alias/default` if it points to a version prefix (e.g. `24`,
  // `v24.13.0`) or a named alias (`lts/*` → `lts/jod` → `v22.x`).
  let target: string | null = null;
  const seenAliases = new Set<string>();
  let aliasName: string | null = "default";
  while (aliasName && !seenAliases.has(aliasName)) {
    seenAliases.add(aliasName);
    const aliasPath = join(nvmDir, "alias", aliasName);
    if (!existsSync(aliasPath)) break;
    try {
      const content = readFileSync(aliasPath, "utf8").trim();
      if (!content) break;
      if (/^v?\d+(\.\d+){0,2}$/.test(content)) {
        target = content;
        break;
      }
      if (content === "node" || content === "stable") {
        target = null; // newest installed
        break;
      }
      aliasName = content;
    } catch {
      break;
    }
  }

  if (target) {
    const normalized = target.startsWith("v") ? target : `v${target}`;
    const exact = installed.find((v) => v === normalized);
    if (exact) return join(versionsRoot, exact, "bin");
    const prefix = `${normalized}.`;
    const matched = installed.find((v) => v.startsWith(prefix));
    if (matched) return join(versionsRoot, matched, "bin");
  }

  return join(versionsRoot, installed[0], "bin");
}

/** Common POSIX install locations that exist on this machine. */
export function discoverWellKnownPosixBinDirs(home = homedir()): string[] {
  const candidates: string[] = [
    join(home, ".local", "bin"),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/opt/homebrew/sbin"] : []),
    "/usr/local/bin",
    "/usr/local/sbin",
    join(home, ".opencode", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".volta", "bin"),
    join(home, ".fnm", "aliases", "default", "bin"),
    join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    join(home, ".asdf", "shims"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".nodenv", "shims"),
    join(home, ".npm-global", "bin"),
    ...(process.platform === "darwin"
      ? [join(home, "Library", "pnpm")]
      : [join(home, ".local", "share", "pnpm")]),
    join(home, ".yarn", "bin"),
    join(home, ".cargo", "bin"),
    join(home, "go", "bin"),
  ];

  const nvmBin = detectNvmBinDir(home);
  if (nvmBin) candidates.push(nvmBin);

  return candidates.filter((dir) => existsSync(dir));
}

/** Extract the PATH string printed between our sentinel markers. */
export function parseMarkedShellPath(output: string): string[] | null {
  const startIdx = output.lastIndexOf(START_MARKER);
  if (startIdx === -1) return null;
  const afterStart = startIdx + START_MARKER.length;
  const endIdx = output.indexOf(END_MARKER, afterStart);
  if (endIdx === -1) return null;
  const extracted = output.slice(afterStart, endIdx).trim();
  if (!extracted) return null;
  // Filter to plausible POSIX directory paths (skip stray control lines).
  const dirs = extracted
    .split(":")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("/"));
  return dirs.length > 0 ? dirs : null;
}

function defaultPosixShell(): string {
  const envShell = process.env["SHELL"]?.trim();
  if (envShell && existsSync(envShell)) return envShell;
  if (process.platform === "darwin" && existsSync("/bin/zsh")) return "/bin/zsh";
  if (existsSync("/bin/bash")) return "/bin/bash";
  return "/bin/sh";
}

function buildPrintPathCommand(): string {
  const printenv = existsSync("/usr/bin/printenv") ? "/usr/bin/printenv" : "printenv";
  return `echo ${START_MARKER}; ${printenv} PATH; echo ${END_MARKER}`;
}

function runShellForPath(shell: string, flag: string, timeoutMs: number): Promise<string[] | null> {
  return new Promise((resolve) => {
    const cmd = buildPrintPathCommand();
    let settled = false;
    let stdout = "";
    const MAX_OUT = 1024 * 1024;

    const finish = (result: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawn(shell, [flag, cmd], {
        stdio: ["ignore", "pipe", "ignore"],
        env: {
          ...process.env,
          // Suppress slow auto-update / multiplexer hooks in user shell rc files.
          DISABLE_AUTO_UPDATE: "true",
          ZSH_TMUX_AUTOSTART: "false",
        },
      });
    } catch {
      resolve(null);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
      finish(stdout ? parseMarkedShellPath(stdout) : null);
    }, timeoutMs);
    timer.unref();

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < MAX_OUT) {
        stdout += chunk.slice(0, MAX_OUT - stdout.length);
      }
    });
    child.on("error", () => finish(null));
    child.on("close", () => {
      // Even if an rc line exited non-zero (e.g. a broken `source` line in
      // ~/.zshrc), stdout may still contain our sentinel-wrapped PATH.
      finish(stdout ? parseMarkedShellPath(stdout) : null);
    });
  });
}

/** Probe the user's login/interactive shell for its PATH. */
export async function probePosixShellPath(): Promise<string[] | null> {
  const shell = defaultPosixShell();
  const shellName = basename(shell);

  // Plain `sh` / `dash` does not understand `-i` safely without a TTY; use `-lc`.
  const supportsInteractive = shellName !== "sh" && shellName !== "dash";
  if (supportsInteractive) {
    const interactive = await runShellForPath(shell, "-ilc", INTERACTIVE_TIMEOUT_MS);
    if (interactive) return interactive;
  }
  return await runShellForPath(shell, "-lc", LOGIN_TIMEOUT_MS);
}

/**
 * Initialize POSIX shell PATH synchronization. Safe to call multiple times
 * (subsequent calls are no-ops). On Windows this is an immediate no-op.
 *
 * Returns a Promise that resolves once the asynchronous shell probe finishes
 * (or immediately on Windows). Callers do not need to await it at startup —
 * they can call {@link awaitShellPathReady} before running CLI probes.
 */
export function initShellPath(onLog?: (msg: string) => void): Promise<void> {
  if (initialized) return readyPromise;
  initialized = true;

  if (process.platform === "win32") {
    readyPromise = Promise.resolve();
    return readyPromise;
  }

  // Phase 1 (sync): immediately append existing well-known POSIX bin dirs so
  // even early synchronous lookups see Homebrew / ~/.local/bin / nvm / etc.
  const initialDirs = splitPathEnv(process.env["PATH"]);
  const fallbackDirs = discoverWellKnownPosixBinDirs();
  const afterSync = mergePathLists(initialDirs, fallbackDirs);
  if (afterSync !== (process.env["PATH"] ?? "")) {
    process.env["PATH"] = afterSync;
  }

  // Phase 2 (async): load the user's real shell PATH (including ~/.zshrc
  // customizations) and merge it at the front, preserving fallback dirs behind.
  readyPromise = probePosixShellPath()
    .then((shellDirs) => {
      if (!shellDirs || shellDirs.length === 0) return;
      const before = process.env["PATH"] ?? "";
      const currentDirs = splitPathEnv(before);
      const merged = mergePathLists(shellDirs, currentDirs, fallbackDirs);
      if (merged !== before) {
        process.env["PATH"] = merged;
        onLog?.(`shellPath: synced ${shellDirs.length} PATH dir(s) from ${defaultPosixShell()}`);
        for (const listener of changeListeners) {
          try {
            listener();
          } catch {
            /* isolate listener errors */
          }
        }
      }
    })
    .catch(() => {
      /* never block or fail startup */
    });

  return readyPromise;
}

/** Wait for the startup shell PATH synchronization to finish (no-op on win32
 *  or once completed). */
export function awaitShellPathReady(): Promise<void> {
  return readyPromise;
}
