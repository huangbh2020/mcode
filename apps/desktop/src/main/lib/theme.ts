/**
 * Color-scheme (theme) controller — wraps Electron's nativeTheme so the rest
 * of the main process doesn't touch nativeTheme directly.
 *
 * The user picks a preference (`dark` | `light` | `system`) in Settings; we
 * persist it and forward it to `nativeTheme.themeSource`. Setting themeSource
 * flips Chromium's `prefers-color-scheme` media query, which (combined with
 * `darkMode: 'class'` + the `<html>.dark` toggle in renderer/lib/theme.ts)
 * re-themes the whole UI instantly.
 *
 * For `system`, nativeTheme follows the OS and fires `'updated'` when it
 * changes — we re-broadcast that to the renderer so the appearance panel can
 * show "currently: dark/light" and so any native window background stays in
 * sync. No polling required.
 */
import { nativeTheme } from "electron";
import type { ThemeName, EffectiveTheme, ThemeStyle, SketchPalette } from "@contracts/theme";
import { THEME_SETTING_KEY, THEME_STYLE_SETTING_KEY, SKETCH_PALETTE_SETTING_KEY } from "@contracts/ipc";
import { SettingRepo } from "@main/store/repositories.js";
import { awaitDb } from "@main/store/db.js";
import { sendToRenderer, updateTitleBarOverlay } from "@main/window.js";
import { broadcastPluginHostEvent } from "@main/pluginApp/hostApi/events.js";
import { IPC } from "@contracts/ipc";
import { log } from "@main/lib/logger.js";

let initialized = false;

/** The OS's natural dark-mode preference, captured at startup BEFORE the app
 *  overwrites nativeTheme.themeSource. The embedded browser pins its pages'
 *  prefers-color-scheme to this value so sites render like they do in the OS
 *  browser regardless of the app's dark/light setting (see
 *  BrowserManager.pinColorScheme). */
let osPrefersDark = false;

/** The OS dark-mode preference captured at startup (see above). Irrelevant in
 *  "system" theme mode, where the OS already drives everything. */
export function getOsPrefersDark(): boolean {
  return osPrefersDark;
}

function isDark(): boolean {
  return nativeTheme.shouldUseDarkColors;
}

function effective(): EffectiveTheme {
  return isDark() ? "dark" : "light";
}

function broadcast(): void {
  const theme = getThemePreference();
  const eff = effective();
  sendToRenderer(IPC.THEME_CHANGED, {
    channel: IPC.THEME_CHANGED,
    theme,
    effective: eff,
  });
  broadcastPluginHostEvent("theme.changed", { colorScheme: eff });
}

/** Read the persisted theme preference (defaults to "system" if unset). */
export function getThemePreference(): ThemeName {
  const raw = SettingRepo.get(THEME_SETTING_KEY);
  if (raw === "dark" || raw === "light" || raw === "system") return raw;
  return "system";
}

/** Read the persisted theme-STYLE preference ("classic" | "sketch", default
 *  "classic"). Unlike the color scheme this never touches nativeTheme — the
 *  renderer owns the `.sketch` class; main reads it ONLY for the native chrome
 *  accents it controls (title-bar overlay / window background), which can't
 *  see a CSS class. Safe to call before DB init (window creation precedes
 *  initTheme's awaitDb): any failure falls back to "classic" = the pre-DB
 *  look, and the post-DB updateTitleBarOverlay() corrects it at startup. */
export function getThemeStylePreference(): ThemeStyle {
  try {
    const raw = SettingRepo.get(THEME_STYLE_SETTING_KEY);
    if (raw === "sketch") return "sketch";
  } catch {
    // DB row/table not ready yet — classic stands until initTheme syncs.
  }
  return "classic";
}

/** Read the persisted sketch-palette preset ("cotton" | "washi" | "stone",
 *  default "cotton"). Same pre-DB safety as getThemeStylePreference(). */
export function getSketchPalettePreference(): SketchPalette {
  try {
    const raw = SettingRepo.get(SKETCH_PALETTE_SETTING_KEY);
    if (raw === "washi" || raw === "stone" || raw === "cotton") return raw;
  } catch {
    // DB row/table not ready yet — cotton default stands until initTheme syncs.
  }
  return "cotton";
}

/** Current resolved theme (what's actually rendering). */
export function getEffectiveTheme(): EffectiveTheme {
  return effective();
}

/**
 * Apply a theme preference: persist it and tell nativeTheme. nativeTheme then
 * drives Chromium's prefers-color-scheme; the renderer applies the .dark class
 * via its own useTheme subscription (or the theme.changed push).
 */
export function applyTheme(theme: ThemeName): { theme: ThemeName; effective: EffectiveTheme } {
  SettingRepo.set(THEME_SETTING_KEY, theme);
  nativeTheme.themeSource = theme;
  log.info(`theme applied: ${theme} (effective ${effective()})`);
  return { theme, effective: effective() };
}

/**
 * Initialize on app startup: load the persisted preference, apply it, and
 * wire up the nativeTheme 'updated' listener so OS-side changes (in `system`
 * mode) propagate to the renderer. Idempotent.
 *
 * Async because it `await`s DB readiness before reading the persisted theme
 * preference - the window is created before DB init finishes (startup
 * decoupling), so the first frame uses the OS default theme and this call
 * corrects it to the saved preference once the DB is ready. Fire-and-forget
 * (`void initTheme()`) is safe; only a user preference that differs from the
 * OS default causes a brief first-frame flash.
 */
export async function initTheme(): Promise<void> {
  if (initialized) return;
  initialized = true;

  await awaitDb();
  const pref = getThemePreference();
  // Capture the OS preference while themeSource is still the default "system"
  // (this function is the first to override it) — the embedded browser needs
  // it to keep web pages OS-faithful instead of app-themed.
  osPrefersDark = nativeTheme.shouldUseDarkColors;
  nativeTheme.themeSource = pref;
  log.info(`theme initialized: ${pref} (effective ${effective()})`);

  // Explicitly sync the native window-controls overlay to the resolved theme.
  // The window was created earlier with the OS-default colors (initTheme waits
  // for the DB), and the "updated" listener below is only registered AFTER
  // themeSource was set — if that setter emits synchronously, the event is
  // missed and the close/minimize region keeps the OS-default color while the
  // renderer shows the persisted theme (visible mismatch in the top-right
  // corner). This call makes the startup sync deterministic; it's idempotent.
  updateTitleBarOverlay();

  // OS theme changed (only meaningful in 'system' mode, but the event fires
  // regardless - cheap to re-broadcast). Also fires when WE set themeSource.
  nativeTheme.on("updated", () => {
    broadcast();
    updateTitleBarOverlay();
  });
}
