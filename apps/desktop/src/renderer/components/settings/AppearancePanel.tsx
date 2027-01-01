import { useEffect, useMemo, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useTheme } from "@renderer/lib/theme.js";
import { api } from "@renderer/lib/api.js";
import { hexToTriplet, tripletToHex } from "@renderer/lib/colorUtils.js";
import { useSessionStore, CHAT_FONT_SIZE_MIN, CHAT_FONT_SIZE_MAX, RIGHT_PANEL_FONT_SIZE_MIN, RIGHT_PANEL_FONT_SIZE_MAX } from "@renderer/stores/sessionStore.js";
import { Button, Select, Switch } from "@renderer/components/ui/index.js";
import {
  IconRefresh,
  IconSun,
  IconMoon,
  IconDeviceDesktop,
  IconSquare,
  IconBrush,
  IconChevronDown,
  IconTypography,
  IconLayoutNavbar,
  IconLayoutSidebarRight,
} from "@renderer/lib/icons.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import { editorThemePresetsForMode } from "@renderer/lib/editorThemes.js";
import { getTerminalThemeOptions, DEFAULT_TERMINAL_THEME_ID } from "@renderer/lib/terminalThemes.js";
import type { LocalizedText } from "@contracts/pluginApp";
import type { ThemeName, ThemeStyle, SketchPalette } from "@contracts/theme";
import type {
  RightPanelRailLabelMode,
  RightPanelRailVerticalPlacement,
  RightPanelRailVerticalWidth,
} from "@contracts/ipc";
import type { ReactNode } from "react";
import { PanelHeader } from "./PanelHeader.js";
import { SettingsSection } from "./SettingsSection.js";
import { SettingRow } from "./SettingRow.js";
import { FontSizeStepper } from "./FontSizeStepper.js";
import { FontPickerDialog } from "./FontPickerDialog.js";

/**
 * Appearance settings — two grouped cards: 主题与颜色 + 字号.
 *
 * Consolidates what used to be four separate stacked panels (ThemePanel,
 * DisplayModePanel, ChatAppearancePanel, AccentPanel) into a single compact
 * view. Selects fill the fixed SettingRow control slot; color palettes take
 * full-width vertical rows (swatches don't fit a 260px slot).
 *
 * Note: the display-mode row used to live here but has moved to the "常规"
 * (General) panel — it's a layout/interaction preference, not visual styling.
 *
 * Persistence summary:
 *  - theme           → api.theme.set → nativeTheme.themeSource on main
 *  - chatFontSize    → setting.set(ui.chatFontSize, …)
 *  - userMessageColor→ setting.set(ui.userMessageColor, …)   "R G B" | null
 */

/** Default font size shown when no override is set (matches styles.css). */
const DEFAULT_FONT_SIZE = 14;

/** Hex of the default user-message bg color (zinc-500, neutral gray). Used as
 *  the picker fallback. Matches the --user-bubble default in styles.css. */
const DEFAULT_USER_BUBBLE_HEX = "#52525b";

/** Curated user-bubble presets. `triplet` is what we persist; `hex` drives the
 *  swatch. Mirrors ACCENT_PRESETS structure; the first entry is the default
 *  (neutral gray) so user prompts read as a calm, non-distracting bubble. */
const USER_BUBBLE_PRESETS: { nameKey: MessageId; triplet: string; hex: string }[] = [
  { nameKey: "settings.appearance.colorGray", triplet: "82 82 91", hex: "#52525b" }, // zinc-500 (= default)
  { nameKey: "settings.appearance.colorEmerald", triplet: "5 150 105", hex: "#059669" }, // emerald-600
  { nameKey: "settings.appearance.colorSky", triplet: "2 132 199", hex: "#0284c7" }, // sky-600
  { nameKey: "settings.appearance.colorIndigo", triplet: "67 56 202", hex: "#4338ca" }, // indigo-700
  { nameKey: "settings.appearance.colorViolet", triplet: "124 58 237", hex: "#7c3aed" }, // violet-600
  { nameKey: "settings.appearance.colorRose", triplet: "225 29 72", hex: "#e11d48" }, // rose-600
  { nameKey: "settings.appearance.colorAmber", triplet: "217 119 6", hex: "#d97706" }, // amber-600
];

const THEME_OPTIONS: { value: ThemeName; labelKey: MessageId; icon: ReactNode }[] = [
  { value: "light", labelKey: "settings.appearance.themeLight", icon: <IconSun size={14} className="text-content-muted" /> },
  { value: "dark", labelKey: "settings.appearance.themeDark", icon: <IconMoon size={14} className="text-content-muted" /> },
  { value: "system", labelKey: "settings.appearance.themeSystem", icon: <IconDeviceDesktop size={14} className="text-content-muted" /> },
];

/** Theme STYLE — orthogonal to the light/dark scheme above. "sketch" applies
 *  the hand-drawn theme in BOTH effective modes (styles.css sketch section):
 *  light = paper (warm paper + ink), dark = kraft (warm deep ground + chalk).
 *  Code/terminal/diff surfaces stay monospace ("手绘 chrome + 清晰数据流"). */
const THEME_STYLE_OPTIONS: { value: ThemeStyle; labelKey: MessageId; icon: ReactNode }[] = [
  { value: "classic", labelKey: "settings.appearance.styleClassic", icon: <IconSquare size={14} className="text-content-muted" /> },
  { value: "sketch", labelKey: "settings.appearance.styleSketch", icon: <IconBrush size={14} className="text-content-muted" /> },
];

const SKETCH_PALETTE_OPTIONS: {
  value: SketchPalette;
  labelKey: MessageId;
  swatches: { light: [string, string, string]; dark: [string, string, string] };
}[] = [
  {
    value: "cotton",
    labelKey: "settings.appearance.sketchPaletteCotton",
    swatches: { light: ["#fdfcfa", "#f1efe9", "#295ea0"], dark: ["#282724", "#1d1c1a", "#7ab2f0"] },
  },
  {
    value: "washi",
    labelKey: "settings.appearance.sketchPaletteWashi",
    swatches: { light: ["#fbfcf9", "#eff3ed", "#1c6e5a"], dark: ["#242927", "#1a1e1d", "#62caac"] },
  },
  {
    value: "stone",
    labelKey: "settings.appearance.sketchPaletteStone",
    swatches: { light: ["#fbf9f6", "#f0ede7", "#a84a30"], dark: ["#2b2724", "#201d1a", "#e89070"] },
  },
];

function SketchPaletteSwatch({ colors }: { colors: [string, string, string] }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1" aria-hidden>
      <span className="h-3 w-3 rounded-[3px] border border-edge" style={{ backgroundColor: colors[0] }} />
      <span className="h-3 w-3 rounded-[3px] border border-edge" style={{ backgroundColor: colors[1] }} />
      <span className="h-2.5 w-2.5 rounded-full border border-black/15" style={{ backgroundColor: colors[2] }} />
    </span>
  );
}

/** Mini preview strip for an editor scheme: the scheme's editor-background
 *  square followed by its four headline token colors (keyword / string /
 *  number / comment) so the picker communicates the palette at a glance. */
function SchemeSwatch({ swatch }: { swatch: (ReturnType<typeof editorThemePresetsForMode>)[number]["swatch"] }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1" aria-hidden>
      <span
        className="h-3 w-4 rounded-[3px] border border-edge"
        style={{ backgroundColor: swatch.background }}
      />
      {[swatch.keyword, swatch.string, swatch.number, swatch.comment].map((c) => (
        <span key={c} className="h-2 w-2 rounded-full" style={{ backgroundColor: c }} />
      ))}
    </span>
  );
}

/** One editor color-scheme Select, bound to the store's per-mode choice.
 *  Options come from lib/editorThemes.ts; picking one re-themes every
 *  mounted Monaco instance live (useMonacoTheme subscribes to the store). */
function localizedLabel(text: LocalizedText | undefined, locale: "zh" | "en"): string {
  if (!text) return "";
  return typeof text === "string" ? text : locale === "en" ? text.en : text.zh;
}

function EditorSchemeSelect({ mode, id }: { mode: "dark" | "light"; id: string }) {
  const { t, locale } = useI18n();
  const value = useSessionStore((s) =>
    mode === "dark" ? s.editorTheme.dark : s.editorTheme.light,
  );
  const setEditorTheme = useSessionStore((s) => s.setEditorTheme);
  // Subscribe so newly enabled theme plugins appear live in the dropdown
  const pluginAppsRevision = useSessionStore((s) => s.pluginAppsRevision);
  const presets = useMemo(
    () => editorThemePresetsForMode(mode),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mode, pluginAppsRevision],
  );
  const labelFor = (p: (typeof presets)[number]) =>
    p.labelKey ? t(p.labelKey) : localizedLabel(p.customLabel, locale) || p.id;
  return (
    <Select.Root
      value={value}
      onValueChange={(v) => void setEditorTheme(mode, v as (typeof presets)[number]["id"])}
    >
      <Select.Trigger id={id} className="w-full">
        <Select.Value>
          {(val: string) => {
            const p = presets.find((x) => x.id === val) ?? presets[0];
            return (
              <span className="flex items-center gap-1.5">
                <SchemeSwatch swatch={p.swatch} />
                {labelFor(p)}
              </span>
            );
          }}
        </Select.Value>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner>
          <Select.Popup>
            <Select.List>
              {presets.map((p) => (
                <Select.Item key={p.id} value={p.id}>
                  <SchemeSwatch swatch={p.swatch} />
                  <Select.ItemText>{labelFor(p)}</Select.ItemText>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

function TerminalThemeSelect({ id }: { id: string }) {
  const { t, locale } = useI18n();
  const value = useSessionStore((s) => s.terminalTheme);
  const setTerminalTheme = useSessionStore((s) => s.setTerminalTheme);
  const pluginAppsRevision = useSessionStore((s) => s.pluginAppsRevision);
  const options = useMemo(
    () => getTerminalThemeOptions(),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pluginAppsRevision],
  );
  const labelFor = (opt: (typeof options)[number]) =>
    opt.id === DEFAULT_TERMINAL_THEME_ID
      ? t("settings.appearance.terminalThemeDefault")
      : localizedLabel(opt.label, locale) || opt.id;
  return (
    <Select.Root
      value={options.some((o) => o.id === value) ? value : DEFAULT_TERMINAL_THEME_ID}
      onValueChange={(v) => void setTerminalTheme(String(v))}
    >
      <Select.Trigger id={id} className="w-full">
        <Select.Value>
          {(val: string) => {
            const opt = options.find((o) => o.id === val) ?? options[0];
            return <span>{labelFor(opt)}</span>;
          }}
        </Select.Value>
      </Select.Trigger>
      <Select.Portal>
        <Select.Positioner>
          <Select.Popup>
            <Select.List>
              {options.map((opt) => (
                <Select.Item key={opt.id} value={opt.id}>
                  <Select.ItemText>{labelFor(opt)}</Select.ItemText>
                </Select.Item>
              ))}
            </Select.List>
          </Select.Popup>
        </Select.Positioner>
      </Select.Portal>
    </Select.Root>
  );
}

/** Custom UI font row: a trigger showing the current family (rendered in its
 *  own face when set) that opens the FontPickerDialog, plus a reset button.
 *  Applies live via the store; only affects the classic theme style (sketch
 *  keeps its bundled handwriting face). A subtle hint appears when the
 *  persisted family is no longer installed (document.fonts.check). */
function UiFontRow() {
  const { t } = useI18n();
  const uiFontFamily = useSessionStore((s) => s.uiFontFamily);
  const setUiFontFamily = useSessionStore((s) => s.setUiFontFamily);
  const [pickerOpen, setPickerOpen] = useState(false);

  // Availability is best-effort: system-installed fonts resolve without
  // loading, so check() is a cheap synchronous probe. Re-evaluated when the
  // picker closes (a pick may have changed the family).
  const fontAvailable = useMemo(() => {
    if (!uiFontFamily) return true;
    try {
      return document.fonts.check(`12px "${uiFontFamily}"`);
    } catch {
      return true;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiFontFamily, pickerOpen]);

  return (
    <SettingRow
      title={t("settings.appearance.uiFont")}
      desc={t("settings.appearance.uiFontDesc")}
      descExtra={
        uiFontFamily && !fontAvailable ? (
          <span className="text-[0.7143em] text-danger">
            {t("settings.appearance.uiFontMissing")}
          </span>
        ) : undefined
      }
      htmlFor="setting-ui-font"
    >
      <div className="flex w-full items-center gap-1.5">
        <Button
          variant="outline"
          size="md"
          className="min-w-0 flex-1 justify-between font-normal"
          onClick={() => setPickerOpen(true)}
          title={uiFontFamily || t("settings.appearance.uiFontDefault")}
        >
          <span
            className="truncate"
            style={uiFontFamily ? { fontFamily: `"${uiFontFamily}", sans-serif` } : undefined}
          >
            {uiFontFamily || t("settings.appearance.uiFontDefault")}
          </span>
          <IconChevronDown size={13} className="shrink-0 opacity-60" />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={!uiFontFamily}
          onClick={() => setUiFontFamily("")}
          title={t("settings.appearance.uiFontResetTitle")}
          aria-label={t("settings.appearance.uiFontResetTitle")}
          className="gap-1 px-1.5"
        >
          <IconRefresh size={11} />
        </Button>
      </div>
      <FontPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        current={uiFontFamily}
        onPick={(family) => setUiFontFamily(family)}
      />
    </SettingRow>
  );
}

function RightRailSection() {
  const { t } = useI18n();
  const config = useSessionStore((s) => s.rightPanelRailConfig);
  const updateConfig = useSessionStore((s) => s.updateRightPanelRailConfig);
  const isVertical = config.orientation === "vertical";

  return (
    <SettingsSection
      title={t("settings.appearance.sectionRightRail")}
      desc={t("settings.appearance.sectionRightRailDesc")}
    >
      <div className="px-4 py-3">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => updateConfig({ orientation: "horizontal" })}
            className={cn(
              "flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition-all",
              !isVertical
                ? "border-accent bg-accent/5 ring-1 ring-accent"
                : "border-edge bg-surface-muted/30 hover:border-edge-hover hover:bg-surface-muted/60",
            )}
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-content">
                <IconLayoutNavbar size={14} className={!isVertical ? "text-accent" : "text-content-muted"} />
                {t("settings.appearance.rightRailHorizontal")}
              </span>
              <span
                className={cn(
                  "h-2 w-2 shrink-0 rounded-full",
                  !isVertical ? "bg-accent" : "bg-transparent",
                )}
              />
            </div>
            <span className="text-[11px] leading-relaxed text-content-subtle">
              {t("settings.appearance.rightRailHorizontalDesc")}
            </span>
          </button>

          <button
            type="button"
            onClick={() => updateConfig({ orientation: "vertical" })}
            className={cn(
              "flex flex-col items-start gap-1.5 rounded-xl border p-3.5 text-left transition-all",
              isVertical
                ? "border-accent bg-accent/5 ring-1 ring-accent"
                : "border-edge bg-surface-muted/30 hover:border-edge-hover hover:bg-surface-muted/60",
            )}
          >
            <div className="flex w-full items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-semibold text-content">
                <IconLayoutSidebarRight size={14} className={isVertical ? "text-accent" : "text-content-muted"} />
                {t("settings.appearance.rightRailVertical")}
              </span>
              <span
                className={cn(
                  "h-2 w-2 shrink-0 rounded-full",
                  isVertical ? "bg-accent" : "bg-transparent",
                )}
              />
            </div>
            <span className="text-[11px] leading-relaxed text-content-subtle">
              {t("settings.appearance.rightRailVerticalDesc")}
            </span>
          </button>
        </div>
      </div>

      {isVertical ? (
        <>
          <SettingRow
            title={t("settings.appearance.rightRailPlacement")}
            desc={t("settings.appearance.rightRailPlacementDesc")}
          >
            <div className="inline-flex items-center rounded-lg border border-edge bg-surface-muted p-0.5">
              {(
                [
                  ["standalone", "settings.appearance.rightRailPlacementStandalone"],
                  ["embedded", "settings.appearance.rightRailPlacementEmbedded"],
                ] as const satisfies ReadonlyArray<[RightPanelRailVerticalPlacement, MessageId]>
              ).map(([placement, labelKey]) => (
                <button
                  key={placement}
                  type="button"
                  onClick={() => updateConfig({ verticalPlacement: placement })}
                  className={cn(
                    "rounded-md px-2.5 py-1 text-xs transition-colors",
                    config.verticalPlacement === placement
                      ? "bg-surface-hover font-medium text-content"
                      : "text-content-subtle hover:text-content",
                  )}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </SettingRow>

          <SettingRow
            title={t("settings.appearance.rightRailWidth")}
            desc={t("settings.appearance.rightRailWidthDesc")}
          >
            <div className="inline-flex items-center rounded-lg border border-edge bg-surface-muted p-0.5">
              {([36, 40, 44] as const satisfies readonly RightPanelRailVerticalWidth[]).map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => updateConfig({ verticalWidth: w })}
                  className={cn(
                    "rounded-md px-2.5 py-1 font-mono text-xs transition-colors",
                    config.verticalWidth === w
                      ? "bg-surface-hover font-medium text-content"
                      : "text-content-subtle hover:text-content",
                  )}
                >
                  {w}px
                </button>
              ))}
            </div>
          </SettingRow>
        </>
      ) : (
        <SettingRow
          title={t("settings.appearance.rightRailLabelMode")}
          desc={t("settings.appearance.rightRailLabelModeDesc")}
        >
          <div className="inline-flex items-center rounded-lg border border-edge bg-surface-muted p-0.5">
            {(
              [
                ["active", "layout.rightRail.styleActive"],
                ["all", "layout.rightRail.styleAll"],
                ["icon", "layout.rightRail.styleIcon"],
              ] as const satisfies ReadonlyArray<[RightPanelRailLabelMode, MessageId]>
            ).map(([mode, labelKey]) => (
              <button
                key={mode}
                type="button"
                onClick={() => updateConfig({ labelMode: mode })}
                className={cn(
                  "rounded-md px-2 py-1 text-xs transition-colors",
                  config.labelMode === mode
                    ? "bg-surface-hover font-medium text-content"
                    : "text-content-subtle hover:text-content",
                )}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
        </SettingRow>
      )}

      <SettingRow
        title={t("settings.appearance.rightRailColorTint")}
        desc={t("settings.appearance.rightRailColorTintDesc")}
      >
        <Switch
          id="setting-right-rail-tint"
          checked={config.colorTint}
          onCheckedChange={(v) => updateConfig({ colorTint: v })}
          label={config.colorTint ? t("settings.on") : t("settings.off")}
        />
      </SettingRow>

      <SettingRow
        title={t("settings.appearance.rightRailGroupDivider")}
        desc={t("settings.appearance.rightRailGroupDividerDesc")}
      >
        <Switch
          id="setting-right-rail-divider"
          checked={config.groupDivider}
          onCheckedChange={(v) => updateConfig({ groupDivider: v })}
          label={config.groupDivider ? t("settings.on") : t("settings.off")}
        />
      </SettingRow>
    </SettingsSection>
  );
}

export function AppearancePanel() {
  const { t } = useI18n();
  const { theme, effective } = useTheme();

  // ── Theme style (classic ↔ sketch, orthogonal to light/dark) ──
  const themeStyle = useSessionStore((s) => s.themeStyle);
  const setThemeStyle = useSessionStore((s) => s.setThemeStyle);
  const sketchPalette = useSessionStore((s) => s.sketchPalette);
  const setSketchPalette = useSessionStore((s) => s.setSketchPalette);

  // ── Chat font size ──
  const chatFontSize = useSessionStore((s) => s.chatFontSize);
  const setChatFontSize = useSessionStore((s) => s.setChatFontSize);

  // ── Side-panel (left bar + right panel) font size ──
  const rightPanelFontSize = useSessionStore((s) => s.rightPanelFontSize);
  const setRightPanelFontSize = useSessionStore((s) => s.setRightPanelFontSize);

  // ── User message bg color ──
  const userMessageColor = useSessionStore((s) => s.userMessageColor);
  const setUserMessageColor = useSessionStore((s) => s.setUserMessageColor);

  // Local pending hex string for snappy color-picker feedback while the IPC
  // write is in flight. The store value is the source of truth; pending just
  // makes the swatch/picker flip instantly. Reset on each fresh mount.
  const [pendingUserHex, setPendingUserHex] = useState<string>("");
  useEffect(() => {
    setPendingUserHex("");
  }, []);

  const userColorHex =
    pendingUserHex ||
    tripletToHex(userMessageColor) ||
    DEFAULT_USER_BUBBLE_HEX;

  const effectiveLabel = t(effective === "dark" ? "settings.appearance.themeDark" : "settings.appearance.themeLight");

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4">
      <PanelHeader
        title={t("settings.appearance.title")}
      />

      {/* ── 主题与颜色 ── */}
      <SettingsSection title={t("settings.appearance.sectionThemeColor")}>
        {/* ── Theme ── */}
        <SettingRow
          title={t("settings.appearance.theme")}
          desc={
            <>
              {t("settings.appearance.themeDesc")}
              {theme === "system" && (
                <span className="text-content-muted">
                  {t("settings.appearance.currentTheme", { theme: effectiveLabel })}
                </span>
              )}
            </>
          }
          htmlFor="setting-theme"
        >
          <Select.Root
            value={theme}
            onValueChange={(v) => void api.theme.set({ theme: v as ThemeName })}
          >
            <Select.Trigger id="setting-theme" className="w-full">
              <Select.Value>
                {(val: ThemeName) => {
                  const o =
                    THEME_OPTIONS.find((x) => x.value === val) ??
                    THEME_OPTIONS[0];
                  return (
                    <span className="flex items-center gap-1.5">
                      {o.icon}
                      {t(o.labelKey)}
                    </span>
                  );
                }}
              </Select.Value>
            </Select.Trigger>
            <Select.Portal>
              <Select.Positioner>
                <Select.Popup>
                  <Select.List>
                    {THEME_OPTIONS.map((o) => (
                      <Select.Item key={o.value} value={o.value}>
                        {o.icon}
                        <Select.ItemText>{t(o.labelKey)}</Select.ItemText>
                      </Select.Item>
                    ))}
                  </Select.List>
                </Select.Popup>
              </Select.Positioner>
            </Select.Portal>
          </Select.Root>
        </SettingRow>

        {/* ── Theme style (classic ↔ sketch; independent of light/dark) ── */}
        <SettingRow
          title={t("settings.appearance.themeStyle")}
          desc={t("settings.appearance.themeStyleDesc")}
          htmlFor="setting-theme-style"
        >
          <Select.Root
            value={themeStyle}
            onValueChange={(v) => setThemeStyle(v as ThemeStyle)}
          >
            <Select.Trigger id="setting-theme-style" className="w-full">
              <Select.Value>
                {(val: ThemeStyle) => {
                  const o =
                    THEME_STYLE_OPTIONS.find((x) => x.value === val) ??
                    THEME_STYLE_OPTIONS[0];
                  return (
                    <span className="flex items-center gap-1.5">
                      {o.icon}
                      {t(o.labelKey)}
                    </span>
                  );
                }}
              </Select.Value>
            </Select.Trigger>
            <Select.Portal>
              <Select.Positioner>
                <Select.Popup>
                  <Select.List>
                    {THEME_STYLE_OPTIONS.map((o) => (
                      <Select.Item key={o.value} value={o.value}>
                        {o.icon}
                        <Select.ItemText>{t(o.labelKey)}</Select.ItemText>
                      </Select.Item>
                    ))}
                  </Select.List>
                </Select.Popup>
              </Select.Positioner>
            </Select.Portal>
          </Select.Root>
        </SettingRow>

        {/* ── Sketch color palette (shown when themeStyle === "sketch") ── */}
        {themeStyle === "sketch" && (
          <SettingRow
            title={t("settings.appearance.sketchPalette")}
            desc={t("settings.appearance.sketchPaletteDesc")}
            htmlFor="setting-sketch-palette"
          >
            <Select.Root
              value={sketchPalette}
              onValueChange={(v) => setSketchPalette(v as SketchPalette)}
            >
              <Select.Trigger id="setting-sketch-palette" className="w-full">
                <Select.Value>
                  {(val: SketchPalette) => {
                    const o =
                      SKETCH_PALETTE_OPTIONS.find((x) => x.value === val) ??
                      SKETCH_PALETTE_OPTIONS[0];
                    return (
                      <span className="flex items-center gap-2">
                        <SketchPaletteSwatch colors={o.swatches[effective]} />
                        {t(o.labelKey)}
                      </span>
                    );
                  }}
                </Select.Value>
              </Select.Trigger>
              <Select.Portal>
                <Select.Positioner>
                  <Select.Popup>
                    <Select.List>
                      {SKETCH_PALETTE_OPTIONS.map((o) => (
                        <Select.Item key={o.value} value={o.value}>
                          <SketchPaletteSwatch colors={o.swatches[effective]} />
                          <Select.ItemText>{t(o.labelKey)}</Select.ItemText>
                        </Select.Item>
                      ))}
                    </Select.List>
                  </Select.Popup>
                </Select.Positioner>
              </Select.Portal>
            </Select.Root>
          </SettingRow>
        )}

        {/* ── Editor color scheme (one pick per app theme) ── */}
        <SettingRow
          title={t("settings.appearance.editorThemeDark")}
          desc={t("settings.appearance.editorThemeDesc")}
          htmlFor="setting-editor-theme-dark"
        >
          <EditorSchemeSelect mode="dark" id="setting-editor-theme-dark" />
        </SettingRow>
        <SettingRow
          title={t("settings.appearance.editorThemeLight")}
          htmlFor="setting-editor-theme-light"
        >
          <EditorSchemeSelect mode="light" id="setting-editor-theme-light" />
        </SettingRow>
        <SettingRow
          title={t("settings.appearance.terminalTheme")}
          desc={t("settings.appearance.terminalThemeDesc")}
          htmlFor="setting-terminal-theme"
        >
          <TerminalThemeSelect id="setting-terminal-theme" />
        </SettingRow>

        {/* ── User message background color ── */}
        <SettingRow
          layout="vertical"
          title={t("settings.appearance.userColor")}
          desc={
            userMessageColor
              ? t("settings.appearance.userColorCustom", { hex: userColorHex.toUpperCase() })
              : t("settings.appearance.userColorDefault")
          }
          descExtra={
            <span className="text-[0.7143em] text-content-subtle">
              {t("settings.appearance.userColorDescExtra")}
            </span>
          }
        >
          {/* Preset swatches — full-row row (palettes don't fit the fixed
              control slot) */}
          <div className="flex flex-wrap items-center gap-1.5">
            {USER_BUBBLE_PRESETS.map((p) => {
              const active = userMessageColor === p.triplet && !pendingUserHex;
              return (
                <button
                  key={p.triplet}
                  type="button"
                  onClick={() => {
                    setPendingUserHex("");
                    void setUserMessageColor(p.triplet);
                  }}
                  title={`${t(p.nameKey)} · ${p.hex.toUpperCase()}`}
                  aria-label={t("settings.appearance.pickColor", { name: t(p.nameKey) })}
                  aria-pressed={active}
                  className={cn(
                    "h-6 w-6 rounded-full border-2 transition-transform hover:scale-110",
                    active
                      ? "border-content ring-2 ring-content/20 ring-offset-1 ring-offset-surface"
                      : "border-edge",
                  )}
                  style={{ backgroundColor: p.hex }}
                />
              );
            })}
            <input
              id="setting-usercolor"
              type="color"
              value={userColorHex}
              onChange={(e) => {
                const hex = e.target.value;
                const triplet = hexToTriplet(hex);
                setPendingUserHex(hex);
                if (triplet) void setUserMessageColor(triplet);
              }}
              className="h-7 w-10 cursor-pointer rounded border border-edge bg-transparent p-0.5"
            />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setPendingUserHex("");
                void setUserMessageColor(null);
              }}
              disabled={!userMessageColor && !pendingUserHex}
              title={t("settings.appearance.userColorResetTitle")}
              className="gap-1 px-1.5"
            >
              <IconRefresh size={11} />
              {t("settings.appearance.resetDefault")}
            </Button>
          </div>
        </SettingRow>
      </SettingsSection>

      {/* ── 字体 ── */}
      <SettingsSection title={t("settings.appearance.sectionFont")} icon={IconTypography}>
        {/* ── Custom UI font (classic style only) ── */}
        <UiFontRow />
      </SettingsSection>

      {/* ── 字号 ── */}
      <SettingsSection title={t("settings.appearance.sectionFontSize")}>
        {/* ── Global font size (left bar + right panel + settings) ── */}
        <SettingRow
          title={t("settings.appearance.globalFontSize")}
          desc={t("settings.appearance.globalFontSizeDesc", {
            min: RIGHT_PANEL_FONT_SIZE_MIN,
            max: RIGHT_PANEL_FONT_SIZE_MAX,
          })}
          htmlFor="setting-sidepanel-fontsize"
        >
          <FontSizeStepper
            id="setting-sidepanel-fontsize"
            value={rightPanelFontSize}
            min={RIGHT_PANEL_FONT_SIZE_MIN}
            max={RIGHT_PANEL_FONT_SIZE_MAX}
            onChange={(px) => void setRightPanelFontSize(px)}
          />
        </SettingRow>

        {/* ── Chat font size ── */}
        <SettingRow
          title={t("settings.appearance.chatFontSize")}
          desc={t("settings.appearance.chatFontSizeDesc", {
            min: CHAT_FONT_SIZE_MIN,
            max: CHAT_FONT_SIZE_MAX,
          })}
          htmlFor="setting-fontsize"
        >
          <FontSizeStepper
            id="setting-fontsize"
            value={chatFontSize}
            min={CHAT_FONT_SIZE_MIN}
            max={CHAT_FONT_SIZE_MAX}
            onChange={(px) => void setChatFontSize(px)}
          />
        </SettingRow>
      </SettingsSection>

      {/* ── 右侧面板导航栏 ── */}
      <RightRailSection />

      <p className="pt-1 text-[0.7143em] text-content-subtle">
        {t("settings.appearance.footer")}
      </p>
    </section>
  );
}
