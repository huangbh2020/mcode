/**
 * Auto-update module (electron-updater, GitHub Releases channel).
 *
 * electron-updater only works inside a packaged app (it reads app-update.yml
 * from the asar/resources dir, which doesn't exist in dev). So in dev every
 * entry point short-circuits to a no-op / "up-to-date" result - the updater
 * simply isn't active during `pnpm dev`.
 *
 * Flow:
 *  - On boot (prod), `initUpdater()` wires autoUpdater listeners and schedules
 *    a delayed first check (10s) plus a recurring check (every 4h).
 *  - `update-available` -> push `update:available` to renderer (autoDownload
 *    is OFF, so the user opts in via the About panel's "download" button).
 *  - `app.downloadUpdate()` -> `autoUpdater.downloadUpdate()`.
 *  - `download-progress` -> push `update:downloadProgress` (percent + bytes)
 *    and persist the snapshot so reopening the About panel keeps the bar.
 *  - `update-downloaded` -> push `update:downloaded`; the renderer offers
 *    "restart & install" -> `app.quitAndInstall()`.
 *
 *  - Windows / Developer-ID signed macOS: uses electron-updater (NSIS /
 *    Squirrel.Mac) as before.
 *  - Ad-hoc signed macOS (no Apple Developer ID): uses `macSelfUpdater.ts`,
 *    which downloads the release `.zip` directly over HTTPS (via Electron's
 *    `net.fetch` so system proxies work and macOS never attaches
 *    `com.apple.quarantine`), verifies SHA-512 + bundle integrity, extracts
 *    with `ditto`, and spawns a detached swap+relaunch script on
 *    "restart & install". If the running bundle is in a read-only location
 *    (`/AppTranslocation/` or `/Volumes/`) or its parent directory isn't
 *    writable, it falls back to `manualInstallRequired: true`.
 *
 * The download/downloaded states are persisted to the settings table
 * (UPDATE_STATE_SETTING_KEY) so that remounting the About panel or restarting
 * the app mid-flow restores the banner instead of dropping back to idle.
 *
 * Every public function is wrapped so update failures never crash the app -
 * the updater is a convenience, not a core path.
 */
import { app, net } from "electron";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
// electron-updater ships as CommonJS and exposes `autoUpdater` as a
// getter-defined named export on `module.exports`:
//   Object.defineProperty(exports, "autoUpdater", { enumerable: true, get() {...} })
// Under ESM output ("type": "module") a dynamic `await import()` does NOT
// surface getter-defined CJS named exports - `mod.autoUpdater` is `undefined`,
// so `autoUpdater.autoDownload = false` throws
// "Cannot set properties of undefined" and `initUpdater()` fails silently
// (every check then short-circuits to "up-to-date <current version>", making
// the app claim it's on the newest release even when a newer one exists).
//
// `createRequire` + `require()` loads the CJS module directly, which preserves
// the getter and correctly resolves `autoUpdater`. This mirrors how
// TerminalManager loads the CJS `node-pty` addon.
//
// Lazy-loaded: electron-updater only works in packaged builds and is never
// needed during startup (the first check is scheduled 10s after boot). Keeping
// the require() inside loadAutoUpdater() shaves load time in both dev (where
// it's a pure no-op) and prod. Mirrors the node-pty / SDK lazy-load pattern.
import type { AppUpdater } from "electron-updater";
const requireFromHere = createRequire(import.meta.url);
let autoUpdaterRef: AppUpdater | null = null;
function loadAutoUpdater(): AppUpdater {
  if (!autoUpdaterRef) {
    autoUpdaterRef = requireFromHere("electron-updater").autoUpdater as AppUpdater;
  }
  return autoUpdaterRef;
}
import {
  IPC,
  UPDATE_STATE_SETTING_KEY,
  type CheckForUpdatesResult,
  type PersistedUpdateState,
} from "@contracts/ipc";
import { requestQuit, sendToRenderer } from "@main/window.js";
import { log } from "@main/lib/logger.js";
import { is } from "@main/utils.js";
import { SettingRepo } from "@main/store/repositories.js";
import {
  canSelfReplaceApp,
  checkMacUpdate,
  clearMacUpdatesDir,
  downloadAndStageMacUpdate,
  isNewerVersion,
  readStagedMacUpdate,
  resolveRunningAppBundle,
  spawnMacReplaceScript,
  type MacAvailableUpdate,
} from "@main/macSelfUpdater.js";

/** Delay before the first automatic update check after boot (ms). */
const FIRST_CHECK_DELAY_MS = 10_000;
/** Interval between recurring update checks (ms) - every 4 hours. */
const RECURRING_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;

/** Whether the updater is active (packaged app only). */
let initialized = false;

/** Track the latest update info so the check RPC can report it synchronously. */
let pendingVersion: string | null = null;

/** Pending macOS self-updater manifest entry (when running an ad-hoc build). */
let pendingMacUpdate: MacAvailableUpdate | null = null;

/** Guards against concurrent macOS zip downloads. */
let macDownloadInFlight: Promise<void> | null = null;

/** Source of the most recently initiated check ("auto" = boot/interval timer,
 *  "manual" = About panel RPC). The `update-available` listener reads this to
 *  tag its push, so the global notification card can distinguish a background
 *  discovery (pop the card) from a user-initiated one (panel already shows it). */
let lastCheckSource: "auto" | "manual" = "manual";

/** Version currently being downloaded (set when download starts, cleared on
 *  *  completion/error). Used to tag download-progress events with a version. */
let downloadingVersion: string | null = null;

/** Cached result of {@link isMacAdhocSigned}. Undefined before first check. */
let macAdhocSignedCache: boolean | undefined;

/** Cached result of {@link detectManualInstallRequired}. Undefined before the
 *  first computation. On macOS with an ad-hoc signed app (no Apple Developer
 *  ID), Squirrel.Mac can't apply updates, so we use our own in-place updater
 *  when the `.app` bundle is writable and only fall back to manual download
 *  when running from a read-only/unwritable path (AppTranslocation, DMG, etc). */
let manualInstallRequiredCache: boolean | undefined;

/** True once quitAndInstall has handed control to the installer. electron-updater
 *  spawns the installer (NSIS on Windows) — or macSelfUpdater spawns the swap
 *  script — as a DIRECT child of this process and only then quits; the
 *  before-quit reaper (killDescendants) would force-kill it mid-flight, so it
 *  reads this flag to skip reaping for this quit. */
let quittingForUpdateInstall = false;

/** Whether the app is quitting in order to install a downloaded update. */
export function isQuittingForUpdate(): boolean {
  return quittingForUpdateInstall;
}

/** Detect whether the running macOS app is ad-hoc signed (TeamIdentifier not
 *  set). Checks the outer `.app` bundle rather than `app.asar`. */
function isMacAdhocSigned(): boolean {
  if (macAdhocSignedCache !== undefined) return macAdhocSignedCache;
  if (process.platform !== "darwin") {
    macAdhocSignedCache = false;
    return false;
  }
  const bundlePath = resolveRunningAppBundle(process.execPath, app.getAppPath()) ?? app.getAppPath();
  try {
    // `codesign -dv` writes the signing info to STDERR (not stdout) and exits
    // 0 on success. TeamIdentifier is "not set" for ad-hoc ("-") signatures.
    const output = execFileSync("codesign", ["-dv", bundlePath], {
      encoding: "utf8",
      stdio: ["ignore", "ignore", "pipe"],
    });
    const isAdhoc = /TeamIdentifier\s*=\s*not set/.test(output);
    macAdhocSignedCache = isAdhoc;
    log.info(`updater: macOS signature check on ${bundlePath} (ad-hoc=${isAdhoc})`);
    return isAdhoc;
  } catch (err) {
    // Conservatively treat an unreadable signature as ad-hoc so we never hand
    // an unverified bundle to Squirrel.Mac.
    log.warn(`updater: codesign check failed, assuming ad-hoc: ${err instanceof Error ? err.message : String(err)}`);
    macAdhocSignedCache = true;
    return true;
  }
}

/** Whether this process should use the custom macOS in-place updater instead
 *  of Squirrel.Mac (electron-updater). */
function useMacSelfUpdater(): boolean {
  return process.platform === "darwin" && isMacAdhocSigned();
}

/** Detect whether updates must be installed manually by the user.
 *  - Windows / Linux: false (installer-based flow).
 *  - Developer-ID signed macOS: false (Squirrel.Mac).
 *  - Ad-hoc signed macOS: false when the running `.app` bundle can be replaced
 *    in place by `macSelfUpdater`; true only when running from AppTranslocation,
 *    a mounted DMG volume, or an unwritable parent directory. */
function detectManualInstallRequired(): boolean {
  if (manualInstallRequiredCache !== undefined) return manualInstallRequiredCache;
  if (!useMacSelfUpdater()) {
    manualInstallRequiredCache = false;
    return false;
  }
  const bundlePath = resolveRunningAppBundle(process.execPath, app.getAppPath());
  const capability = canSelfReplaceApp(bundlePath);
  manualInstallRequiredCache = !capability.supported;
  if (!capability.supported) {
    log.info(`updater: macOS self-replace unavailable (${capability.reason}); manual install required`);
  } else {
    log.info(`updater: macOS self-replace available for ${capability.targetAppPath}`);
  }
  return manualInstallRequiredCache;
}

/** Remove stale persisted update state / staged bundles on startup. */
function reconcilePersistedStateOnBoot(): void {
  const userDataDir = app.getPath("userData");
  const persisted = getPersistedUpdateState();
  if (!persisted) {
    if (process.platform === "darwin") {
      clearMacUpdatesDir(userDataDir);
    }
    return;
  }

  // After upgrading to the downloaded version, clear the leftover banner and
  // staged artifacts immediately.
  if (persisted.status === "downloaded" && !isNewerVersion(persisted.version, app.getVersion())) {
    clearPersistedUpdateState();
    clearMacUpdatesDir(userDataDir);
    return;
  }

  if (useMacSelfUpdater()) {
    if (persisted.status === "downloading") {
      // Interrupted self-update download doesn't auto-resume across restarts.
      clearPersistedUpdateState();
      clearMacUpdatesDir(userDataDir);
      return;
    }
    const staged = readStagedMacUpdate(userDataDir);
    if (!staged || staged.version !== persisted.version) {
      clearPersistedUpdateState();
      clearMacUpdatesDir(userDataDir);
    }
  }
}

/** Wire autoUpdater event listeners (or macOS self-updater) and schedule
 *  periodic checks. Safe to call in dev - it short-circuits and does nothing.
 *  Async because electron-updater is lazy-loaded on first use. */
export async function initUpdater(): Promise<void> {
  if (!is.prod) {
    // electron-updater has no app-update.yml to read in dev; skip entirely.
    return;
  }

  try {
    reconcilePersistedStateOnBoot();

    if (useMacSelfUpdater()) {
      detectManualInstallRequired();
      setTimeout(() => {
        void checkForUpdates("auto");
      }, FIRST_CHECK_DELAY_MS);
      setInterval(() => {
        void checkForUpdates("auto");
      }, RECURRING_CHECK_INTERVAL_MS);
      initialized = true;
      log.info("updater: initialized (macOS self-updater, GitHub Releases channel)");
      return;
    }

    const autoUpdater = loadAutoUpdater();
    // Don't auto-download - let the user opt in from the About panel.
    autoUpdater.autoDownload = false;
    // Install on quit if a download has completed (harmless if none pending).
    autoUpdater.autoInstallOnAppQuit = true;

    autoUpdater.on("update-available", (info) => {
      pendingVersion = info.version ?? null;
      const manualInstallRequired = detectManualInstallRequired();
      log.info(`updater: update available ${pendingVersion ?? "(unknown version)"}`);
      sendToRenderer(IPC.UPDATE_AVAILABLE, {
        channel: IPC.UPDATE_AVAILABLE,
        version: info.version ?? "",
        releaseNotes: typeof info.releaseNotes === "string" ? info.releaseNotes : undefined,
        releaseDate: info.releaseDate,
        source: lastCheckSource,
        manualInstallRequired,
      });
    });

    autoUpdater.on("update-not-available", (info) => {
      pendingVersion = null;
      // A previously discovered update may have been superseded; clear any
      // stale "downloading"/"downloaded" snapshot so the About panel doesn't
      // show a ghost banner for a version that no longer exists.
      clearPersistedUpdateState();
      log.info(`updater: up-to-date (${info.version ?? app.getVersion()})`);
    });

    autoUpdater.on("update-downloaded", (info) => {
      const version = info.version ?? "";
      downloadingVersion = null;
      const manualInstallRequired = detectManualInstallRequired();
      log.info(`updater: update downloaded ${version}${manualInstallRequired ? " (manual install required)" : ""}`);
      persistUpdateState({ status: "downloaded", version, manualInstallRequired });
      sendToRenderer(IPC.UPDATE_DOWNLOADED, {
        channel: IPC.UPDATE_DOWNLOADED,
        version,
        releaseNotes: typeof info.releaseNotes === "string" ? info.releaseNotes : undefined,
        manualInstallRequired,
      });
    });

    autoUpdater.on("error", (err) => {
      log.error(`updater: error ${err?.message ?? String(err)}`);
      // A download error leaves no usable snapshot; clear it so the About
      // panel doesn't get stuck on a stale "downloading" bar on next open.
      if (downloadingVersion !== null) {
        downloadingVersion = null;
        clearPersistedUpdateState();
      }
    });

    autoUpdater.on("download-progress", (progress) => {
      const version = downloadingVersion ?? pendingVersion ?? "";
      const percent = progress.percent ?? 0;
      log.info(
        `updater: downloading ${percent.toFixed(1)}% (${progress.transferred}/${progress.total})`,
      );
      persistUpdateState({
        status: "downloading",
        version,
        percent,
        transferred: progress.transferred,
        total: progress.total,
      });
      sendToRenderer(IPC.UPDATE_DOWNLOAD_PROGRESS, {
        channel: IPC.UPDATE_DOWNLOAD_PROGRESS,
        version,
        percent,
        transferred: progress.transferred,
        total: progress.total,
        bytesPerSecond: progress.bytesPerSecond,
      });
    });

    // Delayed first check, then recurring. Both pass "auto" so the global
    // notification card knows the discovery came from the background check
    // (a "manual" tag means the user clicked the About panel's button).
    setTimeout(() => {
      void checkForUpdates("auto");
    }, FIRST_CHECK_DELAY_MS);
    setInterval(() => {
      void checkForUpdates("auto");
    }, RECURRING_CHECK_INTERVAL_MS);

    initialized = true;
    log.info("updater: initialized (GitHub Releases channel)");
  } catch (err) {
    log.error(`updater: init failed ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Check for updates. In dev, returns "up-to-date" without hitting the network.
 *  In prod, triggers macSelfUpdater (ad-hoc macOS) or autoUpdater (Windows /
 *  signed macOS) and resolves once the check completes (or errors). */
export async function checkForUpdates(source: "auto" | "manual" = "manual"): Promise<CheckForUpdatesResult> {
  if (!is.prod || !initialized) {
    return { status: "up-to-date", version: app.getVersion() };
  }

  lastCheckSource = source;

  if (useMacSelfUpdater()) {
    try {
      const available = await checkMacUpdate({
        currentVersion: app.getVersion(),
        arch: process.arch,
        fetchImpl: net.fetch,
      });
      if (!available) {
        pendingVersion = null;
        pendingMacUpdate = null;
        clearPersistedUpdateState();
        clearMacUpdatesDir(app.getPath("userData"));
        log.info(`updater: up-to-date (${app.getVersion()})`);
        return { status: "up-to-date", version: app.getVersion() };
      }

      pendingMacUpdate = available;
      pendingVersion = available.version;
      const manualInstallRequired = detectManualInstallRequired();
      log.info(
        `updater: macOS update available v${available.version} (manualInstallRequired=${manualInstallRequired})`,
      );
      sendToRenderer(IPC.UPDATE_AVAILABLE, {
        channel: IPC.UPDATE_AVAILABLE,
        version: available.version,
        releaseDate: available.releaseDate,
        source: lastCheckSource,
        manualInstallRequired,
      });
      return {
        status: "available",
        version: available.version,
        manualInstallRequired,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`updater: macOS checkForUpdates failed ${msg}`);
      return { status: "error", error: msg };
    }
  }

  try {
    const autoUpdater = loadAutoUpdater();
    const result = await autoUpdater.checkForUpdates();
    // If a newer version exists, `update-available` will have fired and set
    // pendingVersion. Otherwise the check resolves and we're up-to-date.
    if (pendingVersion) {
      return {
        status: "available",
        version: pendingVersion,
        manualInstallRequired: detectManualInstallRequired(),
      };
    }
    const version = result?.updateInfo?.version ?? app.getVersion();
    return { status: "up-to-date", version };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`updater: checkForUpdates failed ${msg}`);
    return { status: "error", error: msg };
  }
}

/** Begin downloading the pending update (user opted in from the UI).
 *  No-op in dev or when no update is pending. */
export async function downloadUpdate(): Promise<void> {
  if (!is.prod || !initialized) return;

  if (useMacSelfUpdater()) {
    if (macDownloadInFlight) return macDownloadInFlight;
    const bundlePath = resolveRunningAppBundle(process.execPath, app.getAppPath());
    const capability = canSelfReplaceApp(bundlePath);
    if (!capability.supported || !capability.targetAppPath) {
      throw new Error(capability.reason ?? "Current macOS app bundle cannot be updated in place");
    }
    let update = pendingMacUpdate;
    if (!update) {
      update = await checkMacUpdate({
        currentVersion: app.getVersion(),
        arch: process.arch,
        fetchImpl: net.fetch,
      });
      if (!update) {
        throw new Error("Already up to date");
      }
      pendingMacUpdate = update;
      pendingVersion = update.version;
    }

    const version = update.version;
    downloadingVersion = version;
    persistUpdateState({ status: "downloading", version });

    const run = downloadAndStageMacUpdate({
      update,
      targetAppPath: capability.targetAppPath,
      userDataDir: app.getPath("userData"),
      currentVersion: app.getVersion(),
      fetchImpl: net.fetch,
      onProgress: (progress) => {
        log.info(
          `updater: macOS downloading ${progress.percent.toFixed(1)}% (${progress.transferred}/${progress.total})`,
        );
        persistUpdateState({
          status: "downloading",
          version,
          percent: progress.percent,
          transferred: progress.transferred,
          total: progress.total,
        });
        sendToRenderer(IPC.UPDATE_DOWNLOAD_PROGRESS, {
          channel: IPC.UPDATE_DOWNLOAD_PROGRESS,
          version,
          percent: progress.percent,
          transferred: progress.transferred,
          total: progress.total,
          bytesPerSecond: progress.bytesPerSecond,
        });
      },
    })
      .then(() => {
        downloadingVersion = null;
        log.info(`updater: macOS update staged v${version}`);
        persistUpdateState({ status: "downloaded", version, manualInstallRequired: false });
        sendToRenderer(IPC.UPDATE_DOWNLOADED, {
          channel: IPC.UPDATE_DOWNLOADED,
          version,
          manualInstallRequired: false,
        });
      })
      .catch((err) => {
        downloadingVersion = null;
        clearPersistedUpdateState();
        log.error(`updater: macOS downloadUpdate failed ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      })
      .finally(() => {
        macDownloadInFlight = null;
      });

    macDownloadInFlight = run;
    return run;
  }

  try {
    const autoUpdater = loadAutoUpdater();
    // Record the version being downloaded so download-progress events can tag
    // it, and seed the persisted state so an early remount shows "downloading"
    // even before the first progress chunk arrives.
    downloadingVersion = pendingVersion;
    if (downloadingVersion) {
      persistUpdateState({ status: "downloading", version: downloadingVersion });
    }
    await autoUpdater.downloadUpdate();
  } catch (err) {
    downloadingVersion = null;
    clearPersistedUpdateState();
    log.error(`updater: downloadUpdate failed ${err instanceof Error ? err.message : String(err)}`);
    // Re-throw so the initiator (About panel / notification card) can restore
    // its UI — otherwise the RPC resolves as success and the card is stuck on
    // a 0% progress bar forever.
    throw err;
  }
}

/** Quit the app and install the downloaded update. No-op if nothing downloaded.
 *  On ad-hoc signed macOS builds, spawns the detached swap+relaunch script
 *  and triggers `requestQuit()` so the close interceptor doesn't block exit. */
export async function quitAndInstall(): Promise<void> {
  if (!is.prod || !initialized) return;

  if (useMacSelfUpdater()) {
    const userDataDir = app.getPath("userData");
    const staged = readStagedMacUpdate(userDataDir);
    if (!staged || !isNewerVersion(staged.version, app.getVersion())) {
      clearPersistedUpdateState();
      clearMacUpdatesDir(userDataDir);
      throw new Error("No staged macOS update found");
    }
    try {
      clearPersistedUpdateState();
      quittingForUpdateInstall = true;
      const logFile = join(userDataDir, "logs", "mac-updater.log");
      spawnMacReplaceScript({
        staged,
        userDataDir,
        logFile,
        pidToWait: process.pid,
      });
      log.info(`updater: spawned macOS swap script for v${staged.version}, quitting`);
      requestQuit();
    } catch (err) {
      quittingForUpdateInstall = false;
      log.error(`updater: macOS quitAndInstall failed ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
    return;
  }

  try {
    const autoUpdater = loadAutoUpdater();
    // The install will swap the binary and restart; clear the persisted state
    // so the next launch (running the new version) doesn't show a stale banner.
    clearPersistedUpdateState();
    // Set BEFORE the call: quitAndInstall spawns the installer synchronously
    // (a direct child of this process) and only then schedules app.quit(), so
    // the before-quit reaper must already see this flag when it runs.
    quittingForUpdateInstall = true;
    autoUpdater.quitAndInstall();
  } catch (err) {
    quittingForUpdateInstall = false;
    log.error(`updater: quitAndInstall failed ${err instanceof Error ? err.message : String(err)}`);
  }
}

/* ── Persisted update-state helpers ──
 *  The download/downloaded states are written to the settings table so the
 *  About panel can restore its banner after remount or app restart. These are
 *  guarded so a DB write failure never breaks the update flow itself. */

/** Write a snapshot of the current update flow to the settings table. */
function persistUpdateState(
  state:
    | { status: "downloading"; version: string; percent?: number; transferred?: number; total?: number }
    | { status: "downloaded"; version: string; manualInstallRequired?: boolean },
): void {
  try {
    const snapshot: PersistedUpdateState = {
      status: state.status,
      version: state.version,
      percent: state.status === "downloading" ? (state.percent ?? 0) : 0,
      transferred: state.status === "downloading" ? (state.transferred ?? 0) : 0,
      total: state.status === "downloading" ? (state.total ?? 0) : 0,
      updatedAt: new Date().toISOString(),
      manualInstallRequired: state.status === "downloaded" ? state.manualInstallRequired : undefined,
    };
    SettingRepo.set(UPDATE_STATE_SETTING_KEY, JSON.stringify(snapshot));
  } catch (err) {
    // Persisting the snapshot is best-effort; never let it break the updater.
    log.error(`updater: persist state failed ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Remove the persisted update state (after install, or when it goes stale). */
function clearPersistedUpdateState(): void {
  try {
    SettingRepo.set(UPDATE_STATE_SETTING_KEY, "");
  } catch (err) {
    log.error(`updater: clear state failed ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Read the persisted update state, or null if none/cleared. Used by the About
 *  panel on mount to restore its banner without re-checking for updates. */
export function getPersistedUpdateState(): PersistedUpdateState | null {
  try {
    const raw = SettingRepo.get(UPDATE_STATE_SETTING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedUpdateState;
    if (parsed.status !== "downloading" && parsed.status !== "downloaded") return null;
    return parsed;
  } catch {
    return null;
  }
}
