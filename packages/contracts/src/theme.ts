/**
 * Theme / color-scheme domain types.
 *
 * `ThemeName` is the user's *preference* (what they picked in Settings); it
 * may be "system", which resolves at runtime to either dark or light based on
 * the OS. `EffectiveTheme` is that resolved value — what's actually rendering.
 */

/** User-selectable theme preference. */
export type ThemeName = "dark" | "light" | "system";

/** The theme currently in effect (system resolved down to one of these). */
export type EffectiveTheme = "dark" | "light";

/**
 * UI theme STYLE — a dimension ORTHOGONAL to the light/dark scheme above.
 * "classic" is the stock chrome; "sketch" applies the paper-sketch theme
 * (暖纸底 + 墨线 + 手写字体 + 图标抖动, prototypes/theme-sketch-redesign.html).
 * The renderer mirrors it as a `.sketch` class on <html> (alongside `.dark`);
 * main's nativeTheme is unaware of it. Persisted as `ui.themeStyle` via the
 * generic setting.get/set IPC — no dedicated theme module involved.
 */
export type ThemeStyle = "classic" | "sketch";

/**
 * Color palette preset for the `"sketch"` UI theme style (orthogonal to
 * light/dark — each preset provides paired paper/chalk palettes):
 *  - `"cotton"` (default): 极净棉白纸 / 炭笔石板 + 钢笔蓝黑墨水
 *  - `"washi"` : 清透和纸 / 青石黑板 + 松石墨绿
 *  - `"stone"` : 暖石燕麦 / 可可炭灰 + 赤陶朱砂墨
 */
export type SketchPalette = "cotton" | "washi" | "stone";

/** Payload of the theme.changed push event (main → renderer). */
export interface ThemeChangedMessage {
  /** Push channel discriminator — distinguishes this from claude/terminal events. */
  channel: "theme:changed";
  /** The user's persisted preference. */
  theme: ThemeName;
  /** What's actually rendering right now (system resolved). */
  effective: EffectiveTheme;
}
