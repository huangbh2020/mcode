/**
 * IPC handlers for the embedded browser panel (create / navigate / bounds /
 * pick mode / show / hide / close).
 *
 * Mirrors the terminal handler pattern: zod-validate the input, delegate to
 * BrowserManager, return `{ ok, error? }` (never throw into the renderer).
 * `projectPath` on create is scoped to a known workspace root (project,
 * worktree, or registered bot home) for consistency with the other IDE
 * resource handlers, even though browsing itself is open.
 *
 * The picker is injected by `browser.setPickMode` via executeJavaScript; picked
 * elements arrive as a `browser:event` / `pickResult` push (handled inside
 * BrowserManager), not via a return value here.
 */
import type { IpcMain } from "electron";
import { resolve } from "node:path";
import {
  IPC,
  BrowserCreateSchema,
  BrowserLoadUrlSchema,
  BrowserGoBackSchema,
  BrowserGoForwardSchema,
  BrowserReloadSchema,
  BrowserStopSchema,
  BrowserSetZoomSchema,
  BrowserOpenDevToolsSchema,
  BrowserFindInPageSchema,
  BrowserStopFindInPageSchema,
  BrowserOpenExternalSchema,
  BrowserSetBoundsSchema,
  BrowserSetPickModeSchema,
  BrowserSyncPickPinsSchema,
  BrowserFocusPickPinSchema,
  BrowserShowSchema,
  BrowserHideSchema,
  BrowserSetSuppressedSchema,
  BrowserChromeRelaySetEnabledSchema,
  BrowserCloseSchema,
  BrowserCaptureFrameSchema,
  BrowserBookmarkAddSchema,
  BrowserBookmarkRemoveSchema,
  BrowserSetDeviceSchema,
  BrowserHistoryRemoveSchema,
  BrowserHistoryClearSchema,
  BrowserAuthRespondSchema,
  BrowserDownloadActionSchema,
} from "@contracts/ipc";
import { isKnownWorkspaceRoot } from "@main/lib/pathGuard.js";
import { BrowserManager } from "@main/browser/BrowserManager.js";
import {
  chromeRelayStatus,
  setChromeRelayEnabled,
  resetChromeRelayToken,
} from "@main/browser/chromeRelay.js";
import { AddressHistory } from "@main/browser/addressHistory.js";
import { Bookmarks } from "@main/browser/bookmarks.js";
import { log } from "@main/lib/logger.js";

export function registerBrowserHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(IPC.BROWSER_CREATE, async (_evt, raw) => {
    try {
      const input = BrowserCreateSchema.parse(raw);
      const projectPath = resolve(input.projectPath);
      if (!isKnownWorkspaceRoot(projectPath)) {
        return { ok: false as const, error: "未知项目路径，拒绝创建浏览器" };
      }
      return BrowserManager.create(projectPath, input.initialDevice);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`browser.create failed: ${msg}`);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_LOAD_URL, async (_evt, raw) => {
    try {
      const input = BrowserLoadUrlSchema.parse(raw);
      return BrowserManager.loadUrl(input.browserId, input.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_GO_BACK, async (_evt, raw) => {
    try {
      const input = BrowserGoBackSchema.parse(raw);
      return BrowserManager.goBack(input.browserId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_GO_FORWARD, async (_evt, raw) => {
    try {
      const input = BrowserGoForwardSchema.parse(raw);
      return BrowserManager.goForward(input.browserId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_RELOAD, async (_evt, raw) => {
    try {
      const input = BrowserReloadSchema.parse(raw);
      return BrowserManager.reload(input.browserId, input.ignoreCache);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_STOP, async (_evt, raw) => {
    try {
      const input = BrowserStopSchema.parse(raw);
      return BrowserManager.stop(input.browserId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_SET_ZOOM, async (_evt, raw) => {
    try {
      const input = BrowserSetZoomSchema.parse(raw);
      return BrowserManager.setZoom(input.browserId, input.factor);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_OPEN_DEVTOOLS, async (_evt, raw) => {
    try {
      const input = BrowserOpenDevToolsSchema.parse(raw);
      return BrowserManager.openDevTools(input.browserId, input.mode);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_FIND_IN_PAGE, async (_evt, raw) => {
    try {
      const input = BrowserFindInPageSchema.parse(raw);
      return BrowserManager.findInPage(input.browserId, input.text, {
        forward: input.forward,
        findNext: input.findNext,
        matchCase: input.matchCase,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_STOP_FIND_IN_PAGE, async (_evt, raw) => {
    try {
      const input = BrowserStopFindInPageSchema.parse(raw);
      return BrowserManager.stopFindInPage(input.browserId, input.action);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_OPEN_EXTERNAL, async (_evt, raw) => {
    try {
      const input = BrowserOpenExternalSchema.parse(raw);
      return await BrowserManager.openExternal(input.url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_DETECT_LOCAL_SERVERS, async () => {
    return await BrowserManager.detectLocalServers();
  });

  ipcMain.handle(IPC.BROWSER_SET_BOUNDS, async (_evt, raw) => {
    try {
      const input = BrowserSetBoundsSchema.parse(raw);
      return BrowserManager.setBounds(input.browserId, {
        x: input.x,
        y: input.y,
        width: input.width,
        height: input.height,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  // setPickMode is async because executeJavaScript returns a promise.
  ipcMain.handle(IPC.BROWSER_SET_PICK_MODE, async (_evt, raw) => {
    try {
      const input = BrowserSetPickModeSchema.parse(raw);
      return await BrowserManager.setPickMode(
        input.browserId,
        input.enabled,
        input.locale,
        input.behavior,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_SYNC_PICK_PINS, async (_evt, raw) => {
    try {
      const input = BrowserSyncPickPinsSchema.parse(raw);
      return await BrowserManager.syncPickPins(input.browserId, input.pins);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_FOCUS_PICK_PIN, async (_evt, raw) => {
    try {
      const input = BrowserFocusPickPinSchema.parse(raw);
      return await BrowserManager.focusPickPin(input.browserId, input.pickId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_SHOW, async (_evt, raw) => {
    try {
      const input = BrowserShowSchema.parse(raw);
      return BrowserManager.show(input.browserId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_HIDE, async (_evt, raw) => {
    try {
      const input = BrowserHideSchema.parse(raw);
      return BrowserManager.hide(input.browserId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  // Renderer overlay suppression flag — not per-browser: while suppressed,
  // agent paths must not force ANY view back onscreen over the user's open
  // dialog/popup (see BrowserManager.setRendererSuppressed).
  ipcMain.handle(IPC.BROWSER_SET_SUPPRESSED, async (_evt, raw) => {
    try {
      const input = BrowserSetSuppressedSchema.parse(raw);
      BrowserManager.setRendererSuppressed(input.suppressed);
      return { ok: true as const };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_CLOSE, async (_evt, raw) => {
    try {
      const input = BrowserCloseSchema.parse(raw);
      return BrowserManager.close(input.browserId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  // ── Real-Chrome relay (mcode-connector extension). Status reads + the
  //    lifecycle-owning toggle + token reset. The toggle also writes the
  //    persisted browser.chromeBackend setting so the next app start seeds
  //    itself (initChromeRelayFromSettings). ──
  ipcMain.handle(IPC.BROWSER_CHROME_RELAY_STATUS, async () => {
    return chromeRelayStatus();
  });

  ipcMain.handle(IPC.BROWSER_CHROME_RELAY_SET_ENABLED, async (_evt, raw) => {
    const input = BrowserChromeRelaySetEnabledSchema.parse(raw);
    return setChromeRelayEnabled(input.enabled);
  });

  ipcMain.handle(IPC.BROWSER_CHROME_RELAY_RESET_TOKEN, async () => {
    return { token: resetChromeRelayToken() };
  });

  // Frozen-frame placeholder for renderer-DOM menus: one in-memory PNG frame
  // of the page, visibility untouched (the renderer floats its menu over the
  // snapshot while the real view parks offscreen).
  ipcMain.handle(IPC.BROWSER_CAPTURE_FRAME, async (_evt, raw) => {
    try {
      const input = BrowserCaptureFrameSchema.parse(raw);
      return await BrowserManager.captureFrame(input.browserId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_SET_DEVICE, async (_evt, raw) => {
    try {
      const input = BrowserSetDeviceSchema.parse(raw);
      return BrowserManager.setDevice(input.browserId, input.device, {
        width: input.width,
        height: input.height,
        orientation: input.orientation,
        viewportWidth: input.viewportWidth,
        viewportHeight: input.viewportHeight,
        scale: input.scale,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  // Global to the browser session (no per-view input): clears HTTP cache +
  // temporary site storage while keeping cookies/login state.
  ipcMain.handle(IPC.BROWSER_CLEAR_CACHE, async () => {
    try {
      return await BrowserManager.clearBrowserCache();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  // ── Address history (main is the single writer; renderer only removes) ──

  ipcMain.handle(IPC.BROWSER_HISTORY_REMOVE, async (_evt, raw) => {
    try {
      const input = BrowserHistoryRemoveSchema.parse(raw);
      AddressHistory.remove(input.url);
      return { ok: true as const };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_HISTORY_CLEAR, async () => {
    try {
      AddressHistory.clear();
      return { ok: true as const };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_BOOKMARK_ADD, async (_evt, raw) => {
    try {
      const input = BrowserBookmarkAddSchema.parse(raw);
      Bookmarks.add(input.url, input.title);
      return { ok: true as const };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_BOOKMARK_REMOVE, async (_evt, raw) => {
    try {
      const input = BrowserBookmarkRemoveSchema.parse(raw);
      Bookmarks.remove(input.url);
      return { ok: true as const };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  // Answer a pending HTTP Basic Auth prompt (see BrowserEventMessage "authRequest").
  ipcMain.handle(IPC.BROWSER_AUTH_RESPOND, async (_evt, raw) => {
    try {
      const input = BrowserAuthRespondSchema.parse(raw);
      BrowserManager.respondAuth(input.requestId, input.username, input.password);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`browser.authRespond failed: ${msg}`);
    }
  });

  ipcMain.handle(IPC.BROWSER_DOWNLOAD_ACTION, async (_evt, raw) => {
    try {
      const input = BrowserDownloadActionSchema.parse(raw);
      return BrowserManager.downloadAction(input.downloadId, input.action);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });

  ipcMain.handle(IPC.BROWSER_CLEAR_COOKIES, async () => {
    try {
      return await BrowserManager.clearBrowserCookies();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false as const, error: msg };
    }
  });
}
