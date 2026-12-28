/**
 * Lightweight main-process IPC timing helper for diagnosing slow Bot / session
 * open paths without logging message bodies, secrets, or running JSON.stringify.
 */
import { log } from "./logger.js";

export const DEFAULT_SLOW_IPC_MS = 20;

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
