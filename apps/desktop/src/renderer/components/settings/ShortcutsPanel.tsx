/**
 * Shortcuts settings panel — lists every bindable command grouped by
 * `CommandGroup`, each with a `ShortcutRecorder` for rebinding.
 *
 * The list is derived from `collectCommands(getState())`: only commands
 * visible in the command palette show up here, so a command gated behind
 * `available` (e.g. "close tab" with no tabs) is hidden until it applies.
 * Static bindable commands (those in `DEFAULT_SHORTCUTS`) are always shown
 * even if filtered out by `available`, so the user can rebind them ahead of
 * time — we merge the static defaults in unconditionally.
 *
 * Persistence: each recorder calls `setShortcutOverride(id, accel)` on the
 * store, which writes the whole override map to `ui.shortcuts` as JSON.
 */
import { useMemo } from "react";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import {
  collectCommands,
  commandDisplayName,
  COMMAND_GROUPS,
  staticCommandMeta,
  type CommandDef,
  type CommandGroup,
} from "@renderer/lib/commands.js";
import { DEFAULT_SHORTCUTS } from "@renderer/lib/shortcuts.js";
import { Button } from "@renderer/components/ui/index.js";
import { PanelHeader } from "./PanelHeader.js";
import { SettingsSection } from "./SettingsSection.js";
import { SettingRow } from "./SettingRow.js";
import { ShortcutRecorder } from "./ShortcutRecorder.js";
import { IconRefresh } from "@renderer/lib/icons.js";

export function ShortcutsPanel() {
  const { locale, t } = useI18n();
  const resetAllShortcuts = useSessionStore((s) => s.resetAllShortcuts);

  // Build the display list: every command that has a default binding, plus
  // any palette-visible command the user has manually rebound (even if it
  // had no default). Dynamic session-switch commands are excluded — they're
  // not bindable (one per session).
  const commands = useMemo<CommandDef[]>(() => {
    const state = useSessionStore.getState();
    const overrides = state.shortcutOverrides;
    const visible = collectCommands(state).filter(
      (c) => !c.id.startsWith("session.switch."),
    );

    const byId = new Map<string, CommandDef>();
    for (const cmd of visible) byId.set(cmd.id, cmd);

    const ensure = (id: string) => {
      if (byId.has(id) || id.startsWith("session.switch.")) return;
      const meta = staticCommandMeta(id);
      if (!meta) return;
      byId.set(id, {
        id,
        label: commandDisplayName(id, locale) ?? id,
        group: meta.group,
        icon: meta.icon,
        defaultAccelerator: meta.defaultAccelerator ?? DEFAULT_SHORTCUTS[id],
        perform: () => {},
      });
    };

    for (const id of Object.keys(DEFAULT_SHORTCUTS)) ensure(id);
    for (const id of Object.keys(overrides)) ensure(id);

    return Array.from(byId.values()).sort((a, b) => {
      const ao = staticCommandMeta(a.id)?.order ?? Number.MAX_SAFE_INTEGER;
      const bo = staticCommandMeta(b.id)?.order ?? Number.MAX_SAFE_INTEGER;
      return ao - bo;
    });
  }, [locale]);

  // Bucket by group, preserving COMMAND_GROUPS order.
  const grouped = useMemo(() => {
    const map = new Map<CommandGroup, CommandDef[]>();
    for (const g of COMMAND_GROUPS) map.set(g, []);
    for (const cmd of commands) {
      const bucket = map.get(cmd.group);
      if (bucket) bucket.push(cmd);
    }
    return COMMAND_GROUPS.map((g) => ({ group: g, items: map.get(g)! })).filter(
      (x) => x.items.length > 0,
    );
  }, [commands]);

  const groupLabel: Record<CommandGroup, MessageId> = {
    "会话": "settings.shortcuts.groupSession",
    "视图": "settings.shortcuts.groupView",
    "布局": "settings.shortcuts.groupLayout",
    "编辑器": "settings.shortcuts.groupEditor",
    "外观": "settings.shortcuts.groupAppearance",
  };

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4">
      <PanelHeader
        title={t("settings.shortcuts.title")}
        action={
          <Button
            variant="ghost"
            size="sm"
            onClick={resetAllShortcuts}
            title={t("settings.shortcuts.resetAllTitle")}
            className="gap-1 shrink-0"
          >
            <IconRefresh size={12} />
            {t("settings.shortcuts.resetAll")}
          </Button>
        }
      />

      {grouped.map(({ group, items }) => (
        <SettingsSection key={group} title={t(groupLabel[group])}>
          {items.map((cmd) => {
            const Icon = cmd.icon;
            return (
              <SettingRow
                key={cmd.id}
                title={
                  <span className="flex items-center gap-2">
                    {Icon && (
                      <Icon
                        size={14}
                        className="shrink-0 text-content-muted"
                      />
                    )}
                    {cmd.label}
                  </span>
                }
                htmlFor={undefined}
              >
                <ShortcutRecorder commandId={cmd.id} />
              </SettingRow>
            );
          })}
        </SettingsSection>
      ))}

      <p className="pt-1 text-[0.7143em] text-content-subtle">
        {t("settings.shortcuts.footer")}
      </p>
    </section>
  );
}
