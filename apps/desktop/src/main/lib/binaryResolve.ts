/**
 * Binary PATH lookup shared by the terminal shell resolver and the LSP
 * manager. Extracted from `terminal/shellResolve.ts` so the LSP code can reuse
 * the same cross-platform `which()` without pulling terminal concerns.
 *
 * Returns an absolute path to the first matching executable found, or null.
 * Callers should still handle spawn failures gracefully - the resolved binary
 * may not be executable at runtime (permissions, broken symlink, etc.).
 */
import { existsSync, statSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { execFile, execFileSync } from "node:child_process";

const pendingWhich = new Map<string, Promise<string | null>>();

async function pathExistsAsync(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function isExistingFileAsync(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

/** Async, non-blocking counterpart to {@link which} with in-flight deduplication
 *  so concurrent probes share one `where.exe` spawn (win32) or PATH scan without
 *  blocking the Electron main-process event loop. */
export function whichAsync(name: string): Promise<string | null> {
  if (name.includes("/") || name.includes("\\")) {
    return pathExistsAsync(name).then((ok) => (ok ? name : null));
  }

  const key = `${process.platform}\0${process.env.PATH ?? ""}\0${name}`;
  const inFlight = pendingWhich.get(key);
  if (inFlight) return inFlight;

  const task = whichAsyncUncached(name).finally(() => {
    if (pendingWhich.get(key) === task) {
      pendingWhich.delete(key);
    }
  });
  pendingWhich.set(key, task);
  return task;
}

async function whichAsyncUncached(name: string): Promise<string | null> {
  if (process.platform === "win32") {
    const fromWhere = await new Promise<string | null>((resolve) => {
      execFile(
        "where.exe",
        [name],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 5_000,
        },
        (err, stdout) => {
          if (err || !stdout) {
            resolve(null);
            return;
          }
          const hit = stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .find((s) => s.length > 0);
          resolve(hit ?? null);
        },
      );
    });
    if (fromWhere && (await pathExistsAsync(fromWhere))) return fromWhere;

    const pf = process.env["ProgramFiles"] ?? "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const local = process.env["LOCALAPPDATA"] ?? "";
    const appdata = process.env["APPDATA"] ?? "";
    const candidates = [
      join(pf, "PowerShell", "7", `${name}.exe`),
      join(pf, "PowerShell", "7-preview", `${name}.exe`),
      join(local, "Microsoft", "WindowsApps", `${name}.exe`),
      join(pf, "Git", "bin", `${name}.exe`),
      join(pf, "Git", "usr", "bin", `${name}.exe`),
      join(pf86, "Git", "bin", `${name}.exe`),
      join(appdata, "npm", `${name}.cmd`),
      join(appdata, "npm", `${name}`),
      join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", `${name}.exe`),
      join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", `${name}.exe`),
    ];
    for (const c of candidates) {
      if (await pathExistsAsync(c)) return c;
    }
    return null;
  }

  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    if (await isExistingFileAsync(full)) return full;
  }
  const home = homedir();
  const commonDirs = [
    join(home, ".local", "bin"),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/opt/homebrew/sbin"] : []),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  for (const dir of commonDirs) {
    const full = join(dir, name);
    if (await isExistingFileAsync(full)) return full;
  }
  return null;
}

/** True when `filePath` exists and resolves (following symlinks) to a regular
 *  file — skips directories with the same name and broken symlinks. */
function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Try to locate `name` on PATH (and a few well-known install dirs on Win).
 *
 *  `name` may be:
 *   - a bare command (`typescript-language-server`) -> PATH search
 *   - an absolute or relative path -> existence check (no PATH lookup)
 *
 *  On Windows, appends `.exe` to bare names when probing well-known dirs, and
 *  shells out to `where.exe` for the PATH search (matches cmd's resolution). */
const WHICH_CACHE_TTL_MS = 60_000;
const whichCache = new Map<string, { at: number; value: string | null }>();

/** Drop cached `which()` lookups (e.g. after shell PATH finishes loading or a
 *  CLI is installed/uninstalled). */
export function invalidateWhichCache(): void {
  whichCache.clear();
}

export function which(name: string): string | null {
  // Absolute / relative path that already exists - trust the caller.
  if (name.includes("/") || name.includes("\\")) {
    return existsSync(name) ? name : null;
  }

  const cacheKey = `${process.platform}\0${process.env.PATH ?? ""}\0${name}`;
  const cached = whichCache.get(cacheKey);
  if (cached && Date.now() - cached.at < WHICH_CACHE_TTL_MS) {
    return cached.value;
  }

  const result = whichUncached(name);
  whichCache.set(cacheKey, { at: Date.now(), value: result });
  return result;
}

function whichUncached(name: string): string | null {

  if (process.platform === "win32") {
    try {
      const out = execFileSync("where.exe", [name], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length > 0);
      if (out && existsSync(out)) return out;
    } catch {
      // not on PATH
    }
    // Well-known install locations not always on PATH (e.g. npm global bin).
    const pf = process.env["ProgramFiles"] ?? "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const local = process.env["LOCALAPPDATA"] ?? "";
    const appdata = process.env["APPDATA"] ?? "";
    const candidates = [
      join(pf, "PowerShell", "7", `${name}.exe`),
      join(pf, "PowerShell", "7-preview", `${name}.exe`),
      join(local, "Microsoft", "WindowsApps", `${name}.exe`),
      join(pf, "Git", "bin", `${name}.exe`),
      join(pf, "Git", "usr", "bin", `${name}.exe`),
      join(pf86, "Git", "bin", `${name}.exe`),
      // npm global bin (where language servers like typescript-language-server
      // get installed by `npm i -g`).
      join(appdata, "npm", `${name}.cmd`),
      join(appdata, "npm", `${name}`),
      join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", `${name}.exe`),
      join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", `${name}.exe`),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    return null;
  }

  // POSIX: search PATH manually (avoid shelling out).
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const full = join(dir, name);
    if (isExistingFile(full)) return full;
  }
  // Common absolute locations not always present in a GUI app's default PATH.
  const home = homedir();
  const commonDirs = [
    join(home, ".local", "bin"),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/opt/homebrew/sbin"] : []),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  for (const dir of commonDirs) {
    const full = join(dir, name);
    if (isExistingFile(full)) return full;
  }
  return null;
}

/** Locate the first of `names` that exists on PATH. Useful when a language
 *  server ships under multiple binary names across versions/distros. */
export function whichAny(names: string[]): string | null {
  for (const n of names) {
    const found = which(n);
    if (found) return found;
  }
  return null;
}

/** Directories that mark a `bash.exe` as the WSL launcher rather than a real
 *  Git Bash / MSYS shell. WSL's `C:\Windows\System32\bash.exe` cannot resolve
 *  Windows paths (`D:/...`, `/d/...`) — the cause of the Pi provider's bash
 *  failures — so it must never win shell resolution. */
const WSL_BASH_DIR_RE = /(System32|SysWOW64|WindowsApps)/i;

/**
 * Resolve a real Git Bash (`bash.exe`) on Windows, or null when none is
 * found. This is the shell the provider SDKs should execute the Bash tool
 * with: Git Bash's MSYS runtime converts `/d/...` and `D:/...` paths natively,
 * while the SDKs' own fallbacks can silently pick WSL's
 * `C:\Windows\System32\bash.exe` (via `where bash.exe` on PATH), which can't
 * see Windows paths at all.
 *
 * Resolution order:
 *   1. well-known install dirs (Program Files / Program Files (x86) /
 *      LocalAppData Git layouts);
 *   2. derived from `git` on PATH — `D:\soft\Git\cmd\git.exe` implies a Git
 *      for Windows install whose sibling `..\bin\bash.exe` is its bash;
 *   3. `bash` on PATH, skipping WSL/WindowsApps launchers.
 *
 * Returns null on non-Windows or when nothing resolves — callers then keep
 * their SDK's default shell resolution (unchanged behavior).
 *
 * Memoized (hit AND miss): the provider's startTurn calls this on EVERY turn,
 * and step 2 shells out to `where.exe git` synchronously (execFileSync blocks
 * the main process) when Git isn't in a well-known dir — uncached, every
 * message pays a subprocess spawn before the CLI can even be spawned. The
 * resolved shell doesn't change within a process (mirrors detectBashEnv's
 * cache in bashEnv.ts).
 */
let cachedGitBash: string | null | undefined;

export function resolveGitBash(): string | null {
  if (process.platform !== "win32") return null;
  if (cachedGitBash !== undefined) return cachedGitBash;
  const resolved = resolveGitBashUncached();
  cachedGitBash = resolved;
  return resolved;
}

function resolveGitBashUncached(): string | null {
  const exists = (p: string): string | null => (existsSync(p) ? p : null);

  // 1. Well-known install dirs (Git for Windows is often NOT on PATH).
  const pf = process.env["ProgramFiles"] ?? "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
  const local = process.env["LOCALAPPDATA"] ?? "";
  const wellKnown = [
    join(pf, "Git", "bin", "bash.exe"),
    join(pf, "Git", "usr", "bin", "bash.exe"),
    join(pf86, "Git", "bin", "bash.exe"),
    join(local, "Programs", "Git", "bin", "bash.exe"),
  ];
  for (const c of wellKnown) {
    const hit = exists(c);
    if (hit) return hit;
  }

  // 2. Derive from `git` on PATH: walk up from the git binary looking for a
  //    Git for Windows layout. Handles both `cmd\git.exe` and
  //    `mingw64\bin\git.exe` (Git puts different shims on PATH per setup):
  //    `D:\soft\Git\cmd\git.exe` or `...\mingw64\bin\git.exe` both imply a
  //    sibling `..\bin\bash.exe` / `..\usr\bin\bash.exe` under the install
  //    root. Covers non-default installs that Program Files misses.
  const git = which("git");
  if (git) {
    let ancestor = dirname(git);
    for (let level = 0; level < 3 && ancestor.length > 3; level++) {
      for (const rel of ["bin", "usr\\bin"]) {
        const hit = exists(join(ancestor, rel, "bash.exe"));
        if (hit) return hit;
      }
      ancestor = dirname(ancestor);
    }
  }

  // 3. `bash` on PATH, excluding the WSL/WindowsApps launchers.
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    if (WSL_BASH_DIR_RE.test(dir)) continue;
    const hit = exists(join(dir, "bash.exe"));
    if (hit) return hit;
  }
  return null;
}
