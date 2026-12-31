/**
 * Locate and probe the user's Antigravity CLI (`agy`) for ACP chat sessions.
 *
 * Pure node (no electron, no logger) so smoke scripts and probes can import it
 * directly. Mirrors `claudeExecutable.ts` caching and version comparison rules.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { which, whichAsync } from "@main/lib/binaryResolve.js";
import { compareVersions } from "@main/lib/claudeExecutable.js";

/** Minimum `agy` version verified to support `agy acp` with `--gemini-dir` and
 *  standard ACP session capabilities (load/resume/list/systemPrompt.append). */
export const MIN_ANTIGRAVITY_CLI_VERSION = "1.5.5";

const CACHE_MS = 10 * 60_000;
let cacheGen = 0;
let cachedPath: { at: number; value: string | null } | undefined;
let cachedVersion: { path: string; at: number; value: string | null } | undefined;
let pendingResolve: Promise<string | null> | null = null;
const pendingVersions = new Map<string, Promise<string | null>>();

/** Clear cached executable path and version probe (e.g. after CLI install). */
export function invalidateAntigravityExecutableCache(): void {
  cacheGen += 1;
  cachedPath = undefined;
  cachedVersion = undefined;
  pendingResolve = null;
  pendingVersions.clear();
}

/** Resolve the user's `agy` executable path, or null when not installed. */
export function resolveAntigravityExecutable(): string | null {
  if (cachedPath && Date.now() - cachedPath.at < CACHE_MS) return cachedPath.value;

  let found = which("agy");
  if (!found) {
    if (process.platform === "win32") {
      const local = process.env["LOCALAPPDATA"];
      if (local) {
        const candidate = join(local, "agy", "bin", "agy.exe");
        if (existsSync(candidate)) found = candidate;
      }
    } else {
      const candidate = join(homedir(), ".local", "bin", "agy");
      if (existsSync(candidate)) found = candidate;
    }
  }

  cachedPath = { at: Date.now(), value: found };
  return found;
}

/** Async non-blocking counterpart with in-flight deduplication. */
export function resolveAntigravityExecutableAsync(): Promise<string | null> {
  if (cachedPath && Date.now() - cachedPath.at < CACHE_MS) {
    return Promise.resolve(cachedPath.value);
  }
  if (pendingResolve) return pendingResolve;
  const gen = cacheGen;
  const task = whichAsync("agy")
    .then((found) => {
      let resolved = found;
      if (!resolved) {
        if (process.platform === "win32") {
          const local = process.env["LOCALAPPDATA"];
          if (local) {
            const candidate = join(local, "agy", "bin", "agy.exe");
            if (existsSync(candidate)) resolved = candidate;
          }
        } else {
          const candidate = join(homedir(), ".local", "bin", "agy");
          if (existsSync(candidate)) resolved = candidate;
        }
      }
      if (cacheGen === gen) {
        cachedPath = { at: Date.now(), value: resolved };
      }
      return resolved;
    })
    .finally(() => {
      if (pendingResolve === task) pendingResolve = null;
    });
  pendingResolve = task;
  return task;
}

/** Run `agy --version` and extract the dotted semver token (e.g. "1.5.16"). */
export function probeAntigravityCliVersion(
  exePath: string,
  timeoutMs = 8_000,
  force = false,
): Promise<string | null> {
  if (!force && cachedVersion && cachedVersion.path === exePath && Date.now() - cachedVersion.at < CACHE_MS) {
    return Promise.resolve(cachedVersion.value);
  }
  if (!force) {
    const inFlight = pendingVersions.get(exePath);
    if (inFlight) return inFlight;
  }
  const gen = cacheGen;
  const task = new Promise<string | null>((resolve) => {
    execFile(
      exePath,
      ["--version"],
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      },
      (err, stdout) => {
        const value = err ? null : (stdout.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)*/)?.[0] ?? null);
        if (cacheGen === gen) {
          cachedVersion = { path: exePath, at: Date.now(), value };
        }
        resolve(value);
      },
    );
  }).finally(() => {
    if (pendingVersions.get(exePath) === task) pendingVersions.delete(exePath);
  });
  pendingVersions.set(exePath, task);
  return task;
}

export class AntigravityCliUnavailableError extends Error {
  constructor(
    readonly reason: "not-installed" | "too-old",
    message: string,
    readonly version?: string | null,
  ) {
    super(message);
    this.name = "AntigravityCliUnavailableError";
  }
}

export interface AgyLoginStatus {
  signedIn: boolean;
  email?: string;
  /** "oauth-personal" when the status line says Google OAuth; undefined otherwise. */
  method?: "oauth-personal";
  raw?: string;
}

const AGY_STATUS_EMAIL_RE = /Signed in as\s+([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i;

/**
 * Run `agy login --status` and parse the host-level sign-in state. Used by the
 * in-app Google login completion as the agy ≥1.6 fallback: the unified session
 * may no longer mirror the OAuth credential into the Windows Credential
 * Manager blob that Mcode snapshots, so host-level status is the source of
 * truth for "did the login actually succeed".
 */
export function probeAgyLoginStatus(
  exePath: string,
  timeoutMs = 10_000,
): Promise<AgyLoginStatus> {
  return new Promise((resolve) => {
    execFile(
      exePath,
      ["login", "--status"],
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
      },
      (err, stdout) => {
        const raw = String(stdout ?? "").trim();
        if (err) {
          // Non-zero exit = not signed in; anything else is a probe failure.
          resolve({ signedIn: false, raw: raw || err.message });
          return;
        }
        const emailMatch = AGY_STATUS_EMAIL_RE.exec(raw);
        const oauth = /Google OAuth/i.test(raw);
        resolve({
          signedIn: Boolean(emailMatch?.[1]) || oauth,
          ...(emailMatch?.[1] ? { email: emailMatch[1] } : {}),
          ...(oauth ? { method: "oauth-personal" as const } : {}),
          raw,
        });
      },
    );
  });
}

/** Verify `agy` is installed and meets {@link MIN_ANTIGRAVITY_CLI_VERSION}. */
export async function assertAntigravityCliUsable(force = false): Promise<{
  path: string;
  version: string | null;
}> {
  if (force) invalidateAntigravityExecutableCache();
  const exePath = await resolveAntigravityExecutableAsync();
  if (!exePath) {
    throw new AntigravityCliUnavailableError(
      "not-installed",
      "未检测到 Antigravity CLI (agy)。请先安装 Antigravity 并确保 agy 在 PATH 中（或位于 %LOCALAPPDATA%\\agy\\bin）。",
    );
  }
  const version = await probeAntigravityCliVersion(exePath, 8_000, force);
  if (version && compareVersions(version, MIN_ANTIGRAVITY_CLI_VERSION) < 0) {
    throw new AntigravityCliUnavailableError(
      "too-old",
      `当前 Antigravity CLI 版本过低 (${version})，需要 >= ${MIN_ANTIGRAVITY_CLI_VERSION} 才能支持 ACP 对话模式，请升级后重试。`,
      version,
    );
  }
  return { path: exePath, version };
}
