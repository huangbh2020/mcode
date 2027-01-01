/**
 * IPC handler for app / runtime info (About panel).
 *
 * Surfaces the app version (from `app.getVersion()`, which reads the root
 * package.json in dev and the built app's version in production) plus the
 * bundled Electron / Node / Chromium versions and the OS platform/arch.
 *
 * Parameterless, read-only RPC - no input validation needed.
 */
import type { IpcMain } from "electron";
import { app } from "electron";
import { IPC, PerfLogSchema, type AppInfoResult } from "@contracts/ipc";
import { log } from "@main/lib/logger.js";
import {
  closeMainWindow,
  isMainWindowMaximized,
  minimizeMainWindow,
  requestQuit,
  toggleMaximizeMainWindow,
} from "@main/window.js";

const PERF_RATE_WINDOW_MS = 10_000;
const MAX_PERF_LOGS_PER_WINDOW = 40;
let perfWindowStart = 0;
let perfWindowCount = 0;
let perfDroppedCount = 0;

export function registerAppHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC.APP_INFO, (): AppInfoResult => ({
    appVersion: app.getVersion(),
    electron: process.versions.electron ?? "?",
    node: process.versions.node ?? "?",
    chromium: process.versions.chrome ?? "?",
    platform: process.platform,
    arch: process.arch,
  }));
  // Quit-confirm dialog answered "yes": set the quit-confirmed flag (lets the
  // close interceptor / before-quit close re-fire pass) and quit.
  ipcMain.handle(IPC.APP_CONFIRM_QUIT, () => {
    requestQuit();
  });
  ipcMain.handle(IPC.APP_WINDOW_MINIMIZE, () => {
    minimizeMainWindow();
  });
  ipcMain.handle(IPC.APP_WINDOW_TOGGLE_MAXIMIZE, (): boolean => toggleMaximizeMainWindow());
  ipcMain.handle(IPC.APP_WINDOW_CLOSE, () => {
    closeMainWindow();
  });
  ipcMain.handle(IPC.APP_WINDOW_IS_MAXIMIZED, (): boolean => isMainWindowMaximized());
  // Fire-and-forget renderer perf marks / longtasks (rate-limited, validated).
  ipcMain.on(IPC.APP_PERF_LOG, (_evt, raw: unknown) => {
    const parsed = PerfLogSchema.safeParse(raw);
    if (!parsed.success) return;
    const now = Date.now();
    if (now - perfWindowStart >= PERF_RATE_WINDOW_MS) {
      if (perfDroppedCount > 0) {
        log.info(`perf: [renderer] rate-limit dropped=${perfDroppedCount}`);
      }
      perfWindowStart = now;
      perfWindowCount = 0;
      perfDroppedCount = 0;
    }
    if (perfWindowCount >= MAX_PERF_LOGS_PER_WINDOW) {
      perfDroppedCount += 1;
      return;
    }
    perfWindowCount += 1;
    const { tag, durationMs, detail } = parsed.data;
    log.info(`perf: [renderer] ${tag} ${durationMs.toFixed(1)}ms${detail ? ` ${detail}` : ""}`);
  });
}
