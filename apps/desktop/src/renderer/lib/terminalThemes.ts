/**
 * Terminal color-scheme presets (built-in default + Plugin Platform v2
 * dynamic xterm `ITheme` contributions).
 *
 * Persisted in settings table under `ui.terminalTheme`. Default is `"default"`
 * (follows app light/dark mode using Mcode's zinc/emerald palette).
 */
import type { ITheme } from "@xterm/xterm";
import type { LoadedPluginTerminalTheme, LocalizedText } from "@contracts/pluginApp";

export const DEFAULT_TERMINAL_THEME_ID = "default";

export interface TerminalThemeOption {
  id: string;
  label?: LocalizedText;
  dark: boolean;
  theme?: ITheme;
  pluginKey?: string;
}

let pluginTerminalThemes: LoadedPluginTerminalTheme[] = [];

export function setPluginTerminalThemes(themes: LoadedPluginTerminalTheme[]): void {
  pluginTerminalThemes = themes;
}

export function getPluginTerminalThemes(): LoadedPluginTerminalTheme[] {
  return pluginTerminalThemes;
}

export function getTerminalThemeOptions(): TerminalThemeOption[] {
  return [
    { id: DEFAULT_TERMINAL_THEME_ID, dark: true },
    ...pluginTerminalThemes.map((t) => ({
      id: t.id,
      label: t.name,
      dark: t.dark,
      theme: t.theme as ITheme,
      pluginKey: t.pluginKey,
    })),
  ];
}

export function resolveTerminalTheme(
  themeId: string | null | undefined,
  dark: boolean,
  builtinBuilder: (dark: boolean) => ITheme,
): ITheme {
  if (!themeId || themeId === DEFAULT_TERMINAL_THEME_ID) {
    return builtinBuilder(dark);
  }
  const hit = pluginTerminalThemes.find((t) => t.id === themeId);
  if (!hit) return builtinBuilder(dark);
  return {
    ...builtinBuilder(hit.dark),
    ...(hit.theme as ITheme),
  };
}
