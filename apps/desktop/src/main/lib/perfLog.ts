/**
 * Lightweight main-process IPC timing & event-loop lag diagnostics for
 * pinpointing slow Bot / session / SQLite paths without logging message bodies,
 * secrets, or running JSON.stringify.
 */
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";
import { log } from "./logger.js";

export const DEFAULT_SLOW_IPC_MS = 20;

const UNIVERSAL_SYNC_SLOW_MS = 50;
const UNIVERSAL_TOTAL_SLOW_MS = 150;
const UNIVERSAL_RATE_WINDOW_MS = 10_000;
const UNIVERSAL_MAX_PER_WINDOW = 30;

/** Channels whose async wall time is expected to exceed 150ms (user dialogs,
 *  network calls, model turns, git push/pull, binary installs). We STILL log
 *  them if their synchronous main-thread slice exceeds `UNIVERSAL_SYNC_SLOW_MS`. */
const EXPECTED_SLOW_ASYNC_PREFIXES = [
  "dialog:",
  "updater:",
  "runtimes:install",
  "runtimes:check",
  "lsp:install",
  "desktop:install",
  "pluginApps:install",
  "antigravity:usage",
  "antigravity:startGoogleLogin",
  "antigravity:captureGoogleAccount",
  "antigravity:listModels",
  "customModel:test",
  "customModel:fetchModels",
  "claude:sendTurn",
  "claude:healthCheck",
  "claude:rewindTurn",
  "claude:reviseConversation",
  "git:push",
  "git:pull",
  "git:commit",
  "git:generateCommitMessage",
  "git:discoverRepos",
  "automation:runNow",
  "automation:parseIntent",
  "browser:",
  "github:",
  "relay:",
  "remoteHosts:",
  "file:pickImages",
  "file:listDir",
  "skills:list",
  "bot:",
  "session:messages",
  "session:get",
];

let uniWindowStart = 0;
let uniWindowCount = 0;
let uniDropped = 0;

function isExpectedSlowAsyncChannel(channel: string): boolean {
  for (const prefix of EXPECTED_SLOW_ASYNC_PREFIXES) {
    if (channel === prefix || channel.startsWith(prefix)) return true;
  }
  return false;
}

/** Universal slow-IPC reporter invoked by `createDbGuardedIpc`. Logs any
 *  handler whose synchronous main-thread slice blocks >= 50ms (for ALL
 *  channels) or whose total duration exceeds 150ms (for fast-expected channels). */
export function reportSlowIpcHandler(
  channel: string,
  syncMs: number,
  totalMs: number,
  errored = false,
): void {
  const syncSlow = syncMs >= UNIVERSAL_SYNC_SLOW_MS;
  const totalSlow = totalMs >= UNIVERSAL_TOTAL_SLOW_MS && !isExpectedSlowAsyncChannel(channel);
  if (!syncSlow && !totalSlow) return;

  const now = Date.now();
  if (now - uniWindowStart >= UNIVERSAL_RATE_WINDOW_MS) {
    if (uniDropped > 0) {
      log.info(`perf: ipc-slow rate-limit dropped=${uniDropped}`);
    }
    uniWindowStart = now;
    uniWindowCount = 0;
    uniDropped = 0;
  }
  if (uniWindowCount >= UNIVERSAL_MAX_PER_WINDOW) {
    uniDropped += 1;
    return;
  }
  uniWindowCount += 1;
  const errTag = errored ? " err" : "";
  log.info(
    `perf: ipc-slow ${channel} total=${totalMs.toFixed(1)}ms sync=${syncMs.toFixed(1)}ms${errTag}`,
  );
}

const EVENT_LOOP_POLL_MS = 2_000;
const EVENT_LOOP_LAG_THRESHOLD_MS = 150;
let loopHistogram: IntervalHistogram | null = null;
let loopTimer: ReturnType<typeof setInterval> | null = null;

/** Start a zero-allocation main-process event-loop lag probe. Logs a single
 *  compact line only when main-thread stall max >= 150ms during a 2s window. */
export function startMainEventLoopMonitor(): void {
  if (loopTimer) return;
  try {
    const hist = monitorEventLoopDelay({ resolution: 20 });
    hist.enable();
    loopHistogram = hist;
    loopTimer = setInterval(() => {
      const maxMs = hist.max / 1e6;
      const p99Ms = hist.percentile(99) / 1e6;
      hist.reset();
      if (maxMs >= EVENT_LOOP_LAG_THRESHOLD_MS) {
        log.info(
          `perf: main-event-loop-lag max=${maxMs.toFixed(1)}ms p99=${p99Ms.toFixed(1)}ms`,
        );
      }
    }, EVENT_LOOP_POLL_MS);
    loopTimer.unref?.();
  } catch {
    // Non-fatal in exotic runtimes without perf_hooks histogram support.
  }
}

export function stopMainEventLoopMonitor(): void {
  if (loopTimer) {
    clearInterval(loopTimer);
    loopTimer = null;
  }
  if (loopHistogram) {
    try {
      loopHistogram.disable();
    } catch {
      /* ignore */
    }
    loopHistogram = null;
  }
}

export function logSlowIpcSync<T>(
  channel: string,
  fn: () => T,
  meta?: (res: T) => string | undefined,
  thresholdMs = DEFAULT_SLOW_IPC_MS,
): T {
  const t0 = performance.now();
  const res = fn();
  const dt = performance.now() - t0;
  if (dt >= thresholdMs) {
    const extra = meta ? meta(res) : undefined;
    log.info(`perf: ipc ${channel} ${dt.toFixed(1)}ms${extra ? ` ${extra}` : ""}`);
  }
  return res;
}

export async function logSlowIpcAsync<T>(
  channel: string,
  fn: () => Promise<T>,
  meta?: (res: T) => string | undefined,
  thresholdMs = DEFAULT_SLOW_IPC_MS,
): Promise<T> {
  const t0 = performance.now();
  const res = await fn();
  const dt = performance.now() - t0;
  if (dt >= thresholdMs) {
    const extra = meta ? meta(res) : undefined;
    log.info(`perf: ipc ${channel} ${dt.toFixed(1)}ms${extra ? ` ${extra}` : ""}`);
  }
  return res;
}
