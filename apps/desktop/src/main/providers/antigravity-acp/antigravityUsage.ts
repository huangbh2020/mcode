/**
 * Antigravity CLI (`agy`) quota/usage fetcher via `agy -p /usage --output-format json`.
 *
 * Verified on agy 1.5.16:
 *   - Consumes zero quota/tokens/turns (`num_turns: 0`, `conversation_id: ""`).
 *   - Returns `command.name === "usage"` with `command.data.groups[].buckets[]`.
 *   - Safety latch: if a CLI version ever treats `/usage` as a billed model turn
 *     (`num_turns > 0` or non-empty `conversation_id`), permanently disables
 *     further polling for this process lifetime so quota is never wasted.
 */
import { execFile } from "node:child_process";
import type {
  AntigravityUsageBucket,
  AntigravityUsageGroup,
  AntigravityUsageResult,
} from "@contracts/ipc";
import {
  MIN_ANTIGRAVITY_CLI_VERSION,
  probeAntigravityCliVersion,
  resolveAntigravityExecutableAsync,
} from "@main/lib/antigravityExecutable.js";
import { compareVersions } from "@main/lib/claudeExecutable.js";
import { log } from "@main/lib/logger.js";

const USAGE_ARGS = [
  "--no-server",
  "-p",
  "/usage",
  "--output-format",
  "json",
  "--print-timeout",
  "15s",
] as const;
const USAGE_TIMEOUT_MS = 20_000;
const USAGE_MAX_BUFFER = 512 * 1024;
const CACHE_MS = 10 * 60_000;
/** Backoff window after a failed `/usage` query so non-force callers don't
 *  hammer `agy.exe` (and stall the global Windows credential lock). */
const ERROR_CACHE_MS = 60_000;
/** Epoch ms threshold below which reset_time is treated as unset (e.g. 1970-01-01T00:00:00Z). */
const MIN_VALID_RESET_MS = 946_684_800_000; // 2000-01-01T00:00:00Z

let usageCommandLatchedOff = false;

export interface AntigravityUsageCoordinator {
  get: (force?: boolean) => Promise<AntigravityUsageResult>;
  invalidate: () => void;
}

/**
 * Coordinates quota caching, concurrent request coalescing (including parallel
 * `force: true` refreshes), and monotonic sequence protection so out-of-order
 * or pre-account-switch responses never overwrite newer cached quota.
 * Exported as a pure factory so smoke tests can exercise it without Electron.
 */
export function createAntigravityUsageCoordinator(deps: {
  getRevision: () => number;
  fetch: (force: boolean) => Promise<{ revision: number; result: AntigravityUsageResult }>;
  cacheMs?: number;
  errorCacheMs?: number;
  now?: () => number;
}): AntigravityUsageCoordinator {
  const cacheMs = deps.cacheMs ?? CACHE_MS;
  const errorCacheMs = deps.errorCacheMs ?? ERROR_CACHE_MS;
  const now = deps.now ?? Date.now;
  let cached: { at: number; revision: number; result: AntigravityUsageResult } | undefined;
  let lastError: { at: number; revision: number; result: AntigravityUsageResult } | undefined;
  let inFlight: {
    promise: Promise<AntigravityUsageResult>;
    revision: number;
    forced: boolean;
  } | null = null;
  let fetchSeq = 0;
  let latestCommittedSeq = 0;

  return {
    invalidate() {
      cached = undefined;
      lastError = undefined;
      inFlight = null;
      latestCommittedSeq = ++fetchSeq;
    },
    get(force = false) {
      const revision = deps.getRevision();
      const ts = now();
      if (!force && cached && cached.revision === revision && ts - cached.at < cacheMs) {
        return Promise.resolve(cached.result);
      }
      if (!force && lastError && lastError.revision === revision && ts - lastError.at < errorCacheMs) {
        return Promise.resolve(lastError.result);
      }
      if (inFlight && inFlight.revision === revision && (!force || inFlight.forced)) {
        return inFlight.promise;
      }
      const seq = ++fetchSeq;
      const entry = {
        revision,
        forced: force,
        promise: deps
          .fetch(force)
          .then(({ revision: fetchedRev, result }) => {
            if (deps.getRevision() === fetchedRev && seq >= latestCommittedSeq) {
              latestCommittedSeq = seq;
              if (result.ok) {
                cached = { at: result.fetchedAt, revision: fetchedRev, result };
                lastError = undefined;
              } else {
                lastError = { at: result.fetchedAt, revision: fetchedRev, result };
              }
            }
            return result;
          })
          .finally(() => {
            if (inFlight === entry) inFlight = null;
          }),
      };
      inFlight = entry;
      return entry.promise;
    },
  };
}

const coordinators = new Map<string, AntigravityUsageCoordinator>();

export function invalidateAntigravityUsageCache(accountId?: string): void {
  if (accountId) {
    coordinators.get(accountId)?.invalidate();
    return;
  }
  for (const coord of coordinators.values()) {
    coord.invalidate();
  }
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return val != null && typeof val === "object" && !Array.isArray(val);
}

function readString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function parseResetTime(val: unknown): number | null {
  const s = readString(val);
  if (!s) return null;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms) || ms < MIN_VALID_RESET_MS) return null;
  return ms;
}

function didRunModelTurn(envelope: Record<string, unknown>): boolean {
  if (typeof envelope.num_turns === "number" && envelope.num_turns > 0) return true;
  if (readString(envelope.conversation_id) !== undefined) return true;
  return false;
}

/** Pure parser for `agy -p /usage --output-format json` stdout (exported for smoke tests). */
export function parseAntigravityUsageStdout(stdout: string): {
  parsed?: { groups: AntigravityUsageGroup[]; description?: string };
  error?: string;
  ranModelTurn: boolean;
} {
  let ranModelTurn = false;
  let errorText: string | undefined;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(obj)) continue;

    if (didRunModelTurn(obj)) {
      ranModelTurn = true;
    }

    const status = readString(obj.status);
    if (status === "ERROR") {
      errorText = readString(obj.error) ?? "Antigravity usage query returned an error";
      continue;
    }
    if (status !== "SUCCESS") continue;

    const command = obj.command;
    if (!isRecord(command) || readString(command.name) !== "usage") continue;
    const data = command.data;
    if (!isRecord(data) || !Array.isArray(data.groups)) continue;

    const groups: AntigravityUsageGroup[] = [];
    for (const rawGroup of data.groups) {
      if (!isRecord(rawGroup)) continue;
      const groupName = readString(rawGroup.name);
      if (!groupName) continue;
      const rawBuckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];
      const buckets: AntigravityUsageBucket[] = [];
      for (const rawBucket of rawBuckets) {
        if (!isRecord(rawBucket)) continue;
        if (rawBucket.disabled === true) continue;
        const id = readString(rawBucket.id);
        const fraction = rawBucket.remaining_fraction;
        if (!id || typeof fraction !== "number" || !Number.isFinite(fraction)) continue;
        const remainingPercent = Math.min(100, Math.max(0, Math.round(fraction * 100)));
        const window = readString(rawBucket.window) ?? "unknown";
        const name = readString(rawBucket.name) ?? window;
        const description = readString(rawBucket.description);
        buckets.push({
          id,
          name,
          window,
          remainingPercent,
          resetsAt: parseResetTime(rawBucket.reset_time),
          ...(description ? { description } : {}),
        });
      }
      if (buckets.length > 0) {
        const groupDesc = readString(rawGroup.description);
        groups.push({
          name: groupName,
          ...(groupDesc ? { description: groupDesc } : {}),
          buckets,
        });
      }
    }

    const description = readString(data.description);
    return {
      parsed: { groups, ...(description ? { description } : {}) },
      ranModelTurn,
    };
  }

  return { error: errorText, ranModelTurn };
}

function execUsage(
  exePath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      exePath,
      [...USAGE_ARGS],
      {
        timeout: USAGE_TIMEOUT_MS,
        maxBuffer: USAGE_MAX_BUFFER,
        windowsHide: true,
        env,
      },
      (err, stdout, stderr) => {
        // Even on non-zero exit, agy may print a structured JSON error envelope to stdout.
        if (err && !stdout.trim()) {
          const msg = (stderr || err.message).trim();
          reject(new Error(msg));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

async function fetchAntigravityUsage(
  force: boolean,
  targetAccountId: string,
): Promise<{ revision: number; result: AntigravityUsageResult }> {
  const now = Date.now();
  const {
    getAntigravityProfileRevision,
    runWithAntigravityAccountContext,
  } = await import("./antigravityAccounts.js");

  try {
    return await runWithAntigravityAccountContext(targetAccountId, async (launchCtx) => {
      const profileRev = getAntigravityProfileRevision(launchCtx.accountId);
      if (launchCtx.method === "gemini-api-key" || launchCtx.method === "agent-platform") {
        return {
          revision: profileRev,
          result: {
            ok: true,
            accountId: launchCtx.accountId,
            groups: [],
            fetchedAt: now,
            unmetered: true,
          },
        };
      }

      if (usageCommandLatchedOff) {
        return {
          revision: profileRev,
          result: {
            ok: false,
            accountId: launchCtx.accountId,
            groups: [],
            fetchedAt: now,
            error: "当前 agy CLI 版本将 /usage 视为普通对话，已停止自动查询以保护配额，请升级 agy。",
          },
        };
      }

      const exePath = await resolveAntigravityExecutableAsync();
      if (!exePath) {
        return {
          revision: profileRev,
          result: {
            ok: false,
            accountId: launchCtx.accountId,
            groups: [],
            fetchedAt: now,
            error: "未检测到 Antigravity CLI (agy)",
          },
        };
      }

      // Quota `force` bypasses the usage cache only — never bypass the 10-min
      // CLI version cache, or every post-turn refresh spawns an extra `agy --version`.
      const version = await probeAntigravityCliVersion(exePath, 8_000, false);
      if (version && compareVersions(version, MIN_ANTIGRAVITY_CLI_VERSION) < 0) {
        return {
          revision: profileRev,
          result: {
            ok: false,
            accountId: launchCtx.accountId,
            groups: [],
            fetchedAt: now,
            error: `Antigravity CLI 版本过低 (${version})，需 >= ${MIN_ANTIGRAVITY_CLI_VERSION}`,
          },
        };
      }

      const { stdout, stderr } = await execUsage(exePath, launchCtx.env);
      const { parsed, error, ranModelTurn } = parseAntigravityUsageStdout(stdout);
      if (ranModelTurn) {
        usageCommandLatchedOff = true;
        log.warn("antigravity /usage triggered a model turn — latching off usage polling");
        return {
          revision: profileRev,
          result: {
            ok: false,
            accountId: launchCtx.accountId,
            groups: [],
            fetchedAt: Date.now(),
            error: "当前 agy CLI 版本将 /usage 视为普通对话，已停止自动查询以保护配额，请升级 agy。",
          },
        };
      }
      if (parsed) {
        return {
          revision: profileRev,
          result: {
            ok: true,
            accountId: launchCtx.accountId,
            groups: parsed.groups,
            ...(parsed.description ? { description: parsed.description } : {}),
            fetchedAt: Date.now(),
          },
        };
      }
      const msg = error || stderr.trim() || "未能解析 Antigravity 配额响应";
      log.warn(`antigravity /usage parse failed: ${msg}`);
      return {
        revision: profileRev,
        result: {
          ok: false,
          accountId: launchCtx.accountId,
          groups: [],
          fetchedAt: Date.now(),
          error: msg,
        },
      };
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(`antigravity /usage failed: ${msg}`);
    return {
      revision: getAntigravityProfileRevision(targetAccountId),
      result: {
        ok: false,
        accountId: targetAccountId,
        groups: [],
        fetchedAt: Date.now(),
        error: msg,
      },
    };
  }
}

export async function getAntigravityUsage(
  force = false,
  requestedAccountId?: string,
): Promise<AntigravityUsageResult> {
  const {
    getAntigravityProfileRevision,
    resolveAntigravityAccountId,
  } = await import("./antigravityAccounts.js");
  const targetAccountId = resolveAntigravityAccountId(requestedAccountId);
  let coord = coordinators.get(targetAccountId);
  if (!coord) {
    coord = createAntigravityUsageCoordinator({
      getRevision: () => getAntigravityProfileRevision(targetAccountId),
      fetch: (f) => fetchAntigravityUsage(f, targetAccountId),
    });
    coordinators.set(targetAccountId, coord);
  }
  return coord.get(force);
}
