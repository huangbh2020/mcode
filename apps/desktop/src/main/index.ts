import { app, BrowserWindow, protocol, session } from "electron";
import { createMainWindow, setQuitProbe, requestQuit } from "@main/window.js";
import { registerIpcHandlers } from "@main/ipc/index.js";
import { shutdownDesktopService } from "@main/desktop/desktopService.js";
import { disposeOpenCodeBrowserMcp } from "@main/providers/opencode-sdk/opencodeBrowserMcp.js";
import { initDb, closeDb, awaitDb } from "@main/store/db.js";
import { initTheme } from "@main/lib/theme.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { providerRegistry } from "@main/providers/registry.js";
import { TerminalManager } from "@main/terminal/TerminalManager.js";
import { BridgeRegistry } from "@main/providers/bridge/bridgeRegistry.js";
import { lspManager } from "@main/lsp/LspManager.js";
import { BrowserManager } from "@main/browser/BrowserManager.js";
import { startMobileServer, stopMobileServer } from "@main/mobile/MobileHttpServer.js";
import { relayManager } from "@main/relay/RelayManager.js";
import { closeAllRemoteWindows } from "@main/remote/remoteWindows.js";
import { RELAY_AUTO_START_SETTING_KEY } from "@contracts/relay";
import { QUIT_POLICY_SETTING_KEY } from "@contracts/ipc";
import { SettingRepo, SessionRepo } from "@main/store/repositories.js";
import { initUpdater, isQuittingForUpdate } from "@main/updater.js";
import { initAutoArchiver } from "@main/session/AutoArchiver.js";
import { notificationManager } from "@main/notifications/NotificationManager.js";
import { orchestrator } from "@main/orchestrator/OrchestratorService.js";
import { initAutomationScheduler, disposeAutomationScheduler } from "@main/automation/AutomationScheduler.js";
import { initServiceScanner, disposeServiceScanner } from "@main/lib/serviceScanner.js";
import { initPiSessionImport } from "@main/lib/piSessionImport.js";
import { initChromeRelayFromSettings } from "@main/browser/chromeRelay.js";
import { registerAppResourceScheme, initAppResourceProtocol } from "@main/lib/appResourceProtocol.js";
import { registerPluginFrameScheme, initPluginFrameProtocol } from "@main/pluginApp/frameProtocol.js";
import { initPluginAppsRuntime, disposePluginAppsRuntime } from "@main/ipc/pluginApps.js";
import { is } from "@main/utils.js";
import { preloadClaudeCli } from "@main/providers/claude-sdk/claudeCliQuery.js";
import { initShellPath, onShellPathChanged } from "@main/lib/shellPath.js";
import { invalidateAllCliCaches } from "@main/lib/terminalCliCatalog.js";
import { logStartup } from "@main/lib/startupTimer.js";
import { log } from "@main/lib/logger.js";
import {
  removeOrphanedClaudeRuntime,
  removeOrphanedCodexRuntime,
  removeOrphanedPiRuntime,
  setManagedRuntimeRoot,
} from "@main/runtimes/managedRuntimeRoots.js";
import { killDescendants } from "@main/lib/procTree.js";
import { join, resolve } from "node:path";

// App identity for OS-level surfaces (desktop notifications, taskbar grouping,
// Windows AUMID). setName("Mcode") makes the system notification card title
// read "Mcode" instead of the raw executable name ("electron" in dev, or
// "@mcode/desktop" from package.json).
//
// ⚠️ setName() ALSO changes the default userData path (%APPDATA%/<name>),
// which would orphan the existing database + logs (they live under the
// pre-rename directory). To avoid a silent data wipe, snapshot the current
// userData path BEFORE renaming, then pin it back with setPath() right after.
// Unconditional setPath is safe: when the name already matched (packaged
// builds where exe metadata is "Mcode"), prevUserData == current path and this
// just rewrites the same value (a no-op).
const prevUserData = app.getPath("userData");
const customUserData = process.env["MCODE_USER_DATA_DIR"]?.trim();
// Dev builds isolate their userData into `<userData>-dev` so a local `pnpm dev`
// session can run side-by-side with an installed Mcode instance without
// colliding on the single-instance lock, SQLite DB, or Chromium profile.
// MCODE_USER_DATA_DIR allows overriding the profile dir explicitly when needed.
const targetUserData = customUserData
  ? resolve(customUserData)
  : is.dev
    ? `${prevUserData}-dev`
    : prevUserData;
app.setName(is.dev ? "Mcode (Dev)" : "Mcode");
app.setPath("userData", targetUserData);
// Managed agent runtimes (codex/pi download-on-demand) live under
// userData/runtimes. Register the root early so the binary/library resolvers
// can find installed runtimes from the very first turn.
setManagedRuntimeRoot(join(app.getPath("userData"), "runtimes"));
// Claude left the managed set: drop the runtime earlier versions downloaded
// for it (200MB+ per kept version, read by nothing now). Off the startup
// path — it only ever runs once per machine.
void removeOrphanedClaudeRuntime().then((removed) => {
  if (removed) log.info("removed the orphaned managed claude runtime — Claude sessions run the user's own CLI");
});
void removeOrphanedPiRuntime().then((removed) => {
  if (removed) log.info("removed the orphaned managed pi runtime — Pi sessions run the user's own CLI");
});
void removeOrphanedCodexRuntime().then((removed) => {
  if (removed) log.info("removed the orphaned managed codex runtime — Codex sessions run the user's own CLI");
});
// Windows: AppUserModelId drives taskbar grouping + the AUMID the toast center
// uses to attribute notifications. Harmless on macOS/Linux (ignored).
if (process.platform === "win32") {
  app.setAppUserModelId(is.dev ? "Mcode.Dev" : "Mcode");
}

// Global exception handlers — install BEFORE anything else. Without these, an
// uncaughtException (e.g. from `new BrowserWindow`, or a require() of a native
// module that fails to load) or an unhandledRejection (from the fire-and-forget
// `void initDb()` / `void initTheme()` / `void initUpdater()` below) crashes
// the main process silently. In a packaged build that looks exactly like "the
// app starts in the background but no window ever appears": the window is
// created with show:false and the ready-to-show -> show() path never completes
// because the process is already dying. These handlers log the cause to
// main.log so the failure is diagnosable instead of invisible.
// 重入保护:若 log.error 自身抛出(如 stderr 管道断裂 EPIPE),重入这些 handler
// 会递归到栈溢出(0xC0000409 STATUS_STACK_BUFFER_OVERRUN)。两个 handler 共用同一
// flag,因为两者都调 log.error。
let handlingGlobalError = false;
process.on("uncaughtException", (err) => {
  if (handlingGlobalError) return;
  handlingGlobalError = true;
  try {
    log.error(`uncaughtException: ${err.stack ?? err}`);
  } finally {
    handlingGlobalError = false;
  }
});
process.on("unhandledRejection", (reason) => {
  if (handlingGlobalError) return;
  handlingGlobalError = true;
  try {
    log.error(`unhandledRejection: ${reason instanceof Error ? reason.stack ?? reason : String(reason)}`);
  } finally {
    handlingGlobalError = false;
  }
});

// Single-instance lock - only one GUI instance runs at a time.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  process.exit(0);
}

app.on("second-instance", () => {
  // Someone tried to run a second instance — surface our existing window.
  const wins = BrowserWindow.getAllWindows();
  if (wins.length > 0) {
    const [win] = wins;
    if (win.isMinimized()) win.restore();
    // show() is essential here: the main window is created with show:false
    // and only revealed on ready-to-show. If the first launch's renderer is
    // still loading (or stalled), the window may still be hidden, and bare
    // focus() does NOT make a hidden window visible — so the user would see
    // "clicking the shortcut does nothing" even though the process is alive.
    win.show();
    win.focus();
  }
});

// Privileged custom scheme for streaming local media (IDE video preview).
// registerSchemesAsPrivileged ONLY works before app ready — the media
// pipeline honors `stream` (seekable <video>) solely for schemes privileged
// at session-creation time. The request handler is installed in whenReady.
registerAppResourceScheme();
registerPluginFrameScheme(protocol);

app.whenReady().then(async () => {
  logStartup("whenReady entered");

  // On macOS / Linux GUI launches (Finder / Dock / desktop launcher),
  // process.env.PATH lacks user shell customizations (~/.zprofile, ~/.zshrc,
  // Homebrew, nvm, ~/.local/bin). Sync well-known bin dirs immediately and
  // load the user's real shell PATH asynchronously so CLI detection works
  // without delaying window creation.
  onShellPathChanged(() => invalidateAllCliCaches());
  void initShellPath((msg) => log.info(msg));

  // Kick off DB init in the background (better-sqlite3 loads its native
  // binding + opens the file + migrates). We DON'T await it - the window is
  // created next so the renderer starts loading immediately. IPC handlers
  // await `awaitDb()` internally (see ipc/index.ts), so any request that
  // arrives before the DB is ready simply queues instead of failing.
  void initDb().then(() => {
    // Legacy cleanup: the browser password vault was removed; wipe any
    // credentials older builds persisted under this key (nothing reads it
    // anymore; SettingRepo has no delete, so overwrite with an empty map).
    if (SettingRepo.get("browser.credentials")) {
      SettingRepo.set("browser.credentials", "{}");
    }
    // Real-Chrome relay: seed the enabled flag from the persisted setting and
    // bring the loopback WS server up when on (needs the DB for the token).
    initChromeRelayFromSettings();
    // Plugin Platform v2: start dev-folder watchers + worker runtime hooks.
    initPluginAppsRuntime();
  });

  // CSP only in production - in dev, Vite injects inline HMR scripts that a
  // strict CSP would block, leaving the page blank.
  if (is.prod) {
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: {
          ...details.responseHeaders,
            "Content-Security-Policy": [
            "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' app-resource:; font-src 'self' data:",
          ],
        },
      });
    });
  }

  // Guarded streaming file protocol (app-resource://) for renderer media —
  // the IDE's video preview loads via this instead of base64 data URLs.
  initAppResourceProtocol();
  initPluginFrameProtocol(protocol);

  // Apply the persisted theme preference. Fire-and-forget: initTheme() awaits
  // DB readiness internally, so the first frame uses the OS-default theme and
  // is corrected to the saved preference once the DB is ready. Only a user
  // preference that differs from the OS causes a brief first-frame flash.
  void initTheme();

  // Register IPC handlers (each awaits DB readiness before running).
  registerIpcHandlers();
  logStartup("IPC handlers registered");

  // HTTP Basic Auth for the embedded browser: BrowserManager pushes an
  // "authRequest" event so the renderer shows a login dialog (answered via
  // the browser.authRespond RPC; credentials are used for that request only).
  // Requests not from a browser view are ignored (default cancel behavior).
  app.on("login", (event, webContents, _details, authInfo, callback) => {
    event.preventDefault();
    BrowserManager.handleLogin(
      webContents.id,
      webContents.getURL(),
      authInfo,
      callback,
    );
  });

  // Create the window immediately - don't wait for DB init to finish. The
  // renderer starts loading its JS/HMR while the DB opens in parallel.
  createMainWindow();
  logStartup("createMainWindow returned");

  // Quit interception probe (see window.ts): return null to allow the close,
  // a result to intercept and confirm. Scope = GUI chat-family turns only
  // (kind chat/side, approval waits included via handle.isRunning) —
  // automation/orch-worker runs and terminal PTYs are intentionally NOT
  // counted (their loss on quit is accepted / healed on next boot).
  // Every failure path returns null: the interceptor may slow a quit by one
  // dialog at most, it must never be able to prevent one.
  setQuitProbe(() => {
    if (isQuittingForUpdate()) return null; // installer is a live child — never trap
    let policy: string | null = null;
    try {
      policy = SettingRepo.get(QUIT_POLICY_SETTING_KEY);
    } catch {
      // DB not open yet (close within the first ~100ms) → default to asking;
      // no turn can exist before the DB does, so the count below stays 0.
    }
    if (policy === "force") return null;
    try {
      const chat = runtimeManager.runningSessionIds().filter((id) => {
        const kind = SessionRepo.get(id)?.kind;
        return kind === "chat" || kind === "side";
      });
      if (chat.length === 0) return null;
      const titles = chat.slice(0, 3).map((id) => SessionRepo.get(id)?.title ?? id);
      return { count: chat.length, titles };
    } catch {
      return null; // DB hiccup at close time → allow, never trap the user
    }
  });

  // Warm the Claude CLI lookup + version probe in idle time (deferred 3s),
  // so the first turn's send→first-reply path doesn't pay for them.
  // Fire-and-forget; failures surface on real first use.
  preloadClaudeCli();

  // Start the auto-updater (no-op in dev; only active in packaged builds).
  // Fire-and-forget: the first check is delayed 10s anyway, and the updater
  // module is lazy-loaded, so this never blocks window creation.
  void initUpdater();

  // Start the session auto-archiver. Fire-and-forget: the first pass is
  // delayed 60s and awaits DB readiness internally, so this never blocks
  // window creation.
  initAutoArchiver();

  // Start the notification system. Fire-and-forget: it awaits DB readiness
  // internally (to load prefs), then attaches its event observer to the
  // RuntimeManager. Until the observer attaches, events are simply not
  // observed (no notification) - safe to race with window creation.
  void (async () => {
    try {
      await awaitDb();
      notificationManager.start();
    } catch (err) {
      log.error(`NotificationManager failed to start: ${(err as Error).message}`);
    }
  })();

  // Start the orchestrator (load persisted runs, reconcile interrupted
  // workers, attach the runtime event observer). Fire-and-forget — same
  // DB-gated pattern as the NotificationManager above.
  void orchestrator.start().catch((err) => {
    log.error(`orchestrator failed to start: ${(err as Error).message}`);
  });

  // Start the automation scheduler (reconcile missed/stale rows, attach the
  // runtime event observer, begin the 30s due-scan tick). Fire-and-forget —
  // same DB-gated pattern as the orchestrator above.
  initAutomationScheduler();

  // Start the agent-service scanner (ground-truth port scan for services the
  // model started — dev servers etc.). Its 5s tick self-gates: it only runs
  // platform snapshots while a claude CLI process is alive, a turn is running
  // or a tracked service still listens, so idle cost is zero.
  initServiceScanner();

  // Import terminal Pi sessions (~/.pi/agent/sessions) as regular chat
  // sessions so a task started with Pi in the terminal is continuable here.
  // Fire-and-forget: the observer attaches immediately; the first scan waits
  // for DB readiness internally.
  initPiSessionImport();

  // Start the mobile companion HTTP server (LAN-facing). Fire-and-forget: it
  // awaits DB readiness internally to read its enabled/port settings, then
  // binds 0.0.0.0:<port>. If disabled (mobile.enabled=0) it resolves to an
  // idle handle — safe no-op. Failure to bind (port in use) is logged but
  // never blocks the app. When "start remote access on launch" is enabled and
  // a VPS config exists, auto-connect the relay tunnel right after the mobile
  // server is up (the relay forwards into it).
  void (async () => {
    try {
      await startMobileServer();
      await maybeAutoStartRelay();
    } catch (err) {
      log.error(`mobile server failed to start: ${(err as Error).message}`);
    }
  })();

  app.on("activate", () => {
    // macOS: re-create a window when the dock icon is clicked.
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

// Quit when all windows are closed, except on macOS.
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

/** If "start remote access on launch" is enabled and a VPS config exists,
 *  auto-connect the relay tunnel. Best-effort — failures are logged, never
 *  thrown (startup must not be blocked). */
async function maybeAutoStartRelay(): Promise<void> {
  try {
    const raw = SettingRepo.get(RELAY_AUTO_START_SETTING_KEY);
    if (raw !== "1") return;
    if (!relayManager.getConfig()) return;
    log.info("relay: auto-start enabled, connecting…");
    const result = await relayManager.connect();
    if (!result.ok && result.error) {
      log.warn(`relay: auto-start connect failed: ${result.error}`);
    }
  } catch (err) {
    log.warn(`relay: auto-start failed: ${(err as Error).message}`);
  }
}

// Close PTYs + bridge servers + LSP servers + browser views + DB cleanly on shutdown (best-effort).
//
// Cookie vault: before-quit does NOT wait for async work, so the first
// invocation preventDefaults, snapshots the embedded browser's cookies into
// the settings table (time-boxed so a hung cookie store can never wedge the
// quit), then re-enters quit; the second pass runs the synchronous teardown
// below (which is also what closes the DB the vault row was written to).
let sessionCookiesFlushed = false;
app.on("before-quit", (event) => {
  if (!sessionCookiesFlushed) {
    event.preventDefault();
    const timeout = new Promise<void>((r) => setTimeout(r, 3000).unref());
    // Reap the whole descendant tree of the main process alongside the
    // cookie flush (both run inside this 3s window). The claude CLI the SDK
    // spawns is a direct child, and the commands the model started through
    // the Bash tool (python scripts, dev servers) are grandchildren —
    // without this they survive the app as orphans and the user has to kill
    // them from the task manager. Best-effort; see lib/procTree.ts. The
    // Promise.all means quit waits for BOTH the flush and the reap (or the
    // 3s timeout, whichever comes first) — racing them individually would
    // let a fast reap cut the cookie flush short.
    // Reaping is skipped when quitting to install an update: electron-updater
    // spawns the installer as a DIRECT child of this process before quitting,
    // and killDescendants would taskkill it before it could apply the update
    // (2026-09-29: the installer wizard flashed and died; update never
    // applied, five attempts in a row). The installer outlives our exit on
    // its own, so orphaned model-started commands during an update restart
    // are the accepted trade-off (pre-2026-09-21 behavior).
    const reap = isQuittingForUpdate()
      ? Promise.resolve()
      : killDescendants(process.pid).then((r) => {
          if (r.terminated.length > 0) log.info(`quit: reaped ${r.terminated.length} descendant process(es)`);
        });
    const preQuit = Promise.all([BrowserManager.saveCookieVault().catch(() => {}), reap]);
    void Promise.race([preQuit, timeout]).finally(() => {
      sessionCookiesFlushed = true;
      // requestQuit, not app.quit: on the confirmed-quit path the window is
      // still alive, so this re-entry closes it and RE-FIRES `close` — the
      // interceptor must see quitConfirmed (set by requestQuit) or it would
      // abort the quit forever. On the natural path the window is already
      // closed and this is a no-op difference.
      requestQuit();
    });
    return;
  }
  void shutdownDesktopService().catch(() => {});
  void disposeOpenCodeBrowserMcp().catch(() => {});
  for (const p of providerRegistry.list()) {
    try {
      p.disposeAll?.();
    } catch {
      /* ignore */
    }
  }
  BridgeRegistry.disposeAll();
  TerminalManager.disposeAll();
  lspManager.disposeAll();
  orchestrator.disposeAll();
  disposeAutomationScheduler();
  disposePluginAppsRuntime();
  disposeServiceScanner();
  BrowserManager.disposeAll();
  closeAllRemoteWindows();
  relayManager.disposeAll();
  stopMobileServer();
  closeDb();
});
