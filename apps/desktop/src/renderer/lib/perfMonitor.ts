/**
 * Lightweight renderer-side performance monitor (Electron desktop only).
 *
 * Reports `longtask` entries (>50 ms) and explicit Bot/session open marks to
 * `main.log` via the fire-and-forget `app.perfLog` IPC channel, with simple
 * per-window rate limiting so logs never flood during heavy streaming.
 */
import { isWebTransport } from "./api.js";

const LONGTASK_THRESHOLD_MS = 50;
const RATE_WINDOW_MS = 10_000;
const MAX_EVENTS_PER_WINDOW = 25;

let windowStart = 0;
let windowCount = 0;
let droppedCount = 0;

interface GlobalPerfMonitorState {
  observer: PerformanceObserver | null;
}

const GLOBAL_KEY = "__mcodePerfMonitorState";

function getGlobalState(): GlobalPerfMonitorState {
  const host = globalThis as unknown as Record<string, GlobalPerfMonitorState | undefined>;
  let state = host[GLOBAL_KEY];
  if (!state) {
    state = { observer: null };
    host[GLOBAL_KEY] = state;
  }
  return state;
}

function sendPerfLog(tag: string, durationMs: number, detail?: string): void {
  if (isWebTransport) return;
  if (typeof window === "undefined") return;
  const perfLogFn = (
    window as { api?: { app?: { perfLog?: (input: { tag: string; durationMs: number; detail?: string }) => void } } }
  ).api?.app?.perfLog;
  if (typeof perfLogFn !== "function") return;

  const now = Date.now();
  if (now - windowStart >= RATE_WINDOW_MS) {
    if (droppedCount > 0) {
      perfLogFn({
        tag: "rate-limit",
        durationMs: 0,
        detail: `dropped=${droppedCount}`,
      });
    }
    windowStart = now;
    windowCount = 0;
    droppedCount = 0;
  }
  if (windowCount >= MAX_EVENTS_PER_WINDOW) {
    droppedCount += 1;
    return;
  }
  windowCount += 1;
  perfLogFn({
    tag: tag.slice(0, 64),
    durationMs: Math.max(0, Math.round(durationMs * 10) / 10),
    ...(detail ? { detail: detail.slice(0, 240) } : {}),
  });
}

export function reportPerfMark(tag: string, durationMs: number, detail?: string): void {
  sendPerfLog(tag, durationMs, detail);
}

export function stopRendererPerfMonitor(): void {
  const state = getGlobalState();
  if (state.observer) {
    try {
      state.observer.disconnect();
    } catch {
      // Ignore disconnect errors during teardown.
    }
    state.observer = null;
  }
  windowStart = 0;
  windowCount = 0;
  droppedCount = 0;
}

export function startRendererPerfMonitor(): () => void {
  if (isWebTransport || typeof PerformanceObserver === "undefined") {
    return () => {};
  }
  const state = getGlobalState();
  if (state.observer) {
    return stopRendererPerfMonitor;
  }
  try {
    const supported = PerformanceObserver.supportedEntryTypes ?? [];
    if (!supported.includes("longtask")) return () => {};
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration < LONGTASK_THRESHOLD_MS) continue;
        const name = entry.name ? `name=${entry.name}` : "";
        sendPerfLog("longtask", entry.duration, name || undefined);
      }
    });
    observer.observe({ type: "longtask", buffered: true });
    state.observer = observer;
  } catch {
    // Ignore unsupported environments gracefully.
  }
  return stopRendererPerfMonitor;
}
