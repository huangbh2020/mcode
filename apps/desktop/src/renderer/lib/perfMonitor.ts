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
let observerStarted = false;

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

export function startRendererPerfMonitor(): void {
  if (observerStarted || isWebTransport) return;
  if (typeof PerformanceObserver === "undefined") return;
  try {
    const supported = PerformanceObserver.supportedEntryTypes ?? [];
    if (!supported.includes("longtask")) return;
    observerStarted = true;
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration < LONGTASK_THRESHOLD_MS) continue;
        const name = entry.name ? `name=${entry.name}` : "";
        sendPerfLog("longtask", entry.duration, name || undefined);
      }
    });
    observer.observe({ type: "longtask", buffered: true });
  } catch {
    // Ignore unsupported environments gracefully.
  }
}
