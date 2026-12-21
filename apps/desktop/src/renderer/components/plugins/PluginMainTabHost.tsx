/**
 * Plugin Platform v2 — Main-editor synthetic tab host (`allowMainTab`, §5.6).
 *
 * Keeps every currently open `openPluginPanelTabs` mounted with CSS `hidden`
 * keep-alive so switching between a plugin panel (e.g. SQL client / Kanban) and
 * code files or chat never loses the guest `<webview>` state. Closing the tab
 * (`×`) or disabling the plugin removes it from `openPluginPanelTabs` and
 * unmounts the webview cleanly.
 *
 * Reload is source-aware (see `pluginSource.ts`): local-folder / zip installs
 * re-sync from the recorded source folder before the guest frame reloads.
 */
import { useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import {
  IconLayoutSidebarRight,
  IconLoader2,
  IconRefresh,
  IconX,
} from "@renderer/lib/icons.js";
import { parsePluginPanelTabKey, type LocalizedText } from "@contracts/ipc";
import { PluginIcon } from "./PluginIcon.js";
import { PluginPanelWebview } from "./PluginPanelWebview.js";
import { isResyncablePlugin, resyncPluginFromPanel } from "./pluginSource.js";

function resolveLocalized(text: LocalizedText, locale: "zh" | "en"): string {
  return typeof text === "string" ? text : locale === "en" ? text.en : text.zh;
}

export function PluginMainTabHost({
  activeTabKey,
  className,
}: {
  activeTabKey: string | null;
  className?: string;
}) {
  const { t, locale } = useI18n();
  const openTabs = useSessionStore((s) => s.openPluginPanelTabs);
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const closePluginPanelTab = useSessionStore((s) => s.closePluginPanelTab);
  const selectRightPluginPanel = useSessionStore((s) => s.selectRightPluginPanel);
  const setPluginPanelPlacement = useSessionStore((s) => s.setPluginPanelPlacement);
  const [reloadMap, setReloadMap] = useState<Record<string, number>>({});
  const [syncingTabKey, setSyncingTabKey] = useState<string | null>(null);

  const handleReload = async (tabKey: string, pluginKey: string, resyncable: boolean) => {
    if (!resyncable) {
      setReloadMap((prev) => ({ ...prev, [tabKey]: (prev[tabKey] ?? 0) + 1 }));
      return;
    }
    // main pushes `changed` + `reloadFrame` on success; the guest frame
    // reloads itself via the per-plugin dev-reload nonce.
    setSyncingTabKey(tabKey);
    try {
      await resyncPluginFromPanel(pluginKey, t);
    } finally {
      setSyncingTabKey(null);
    }
  };

  if (openTabs.length === 0) return null;

  return (
    <div className={cn("relative h-full w-full overflow-hidden", className)}>
      {openTabs.map((tabKey) => {
        const parsed = parsePluginPanelTabKey(tabKey);
        if (!parsed) return null;
        const plugin = pluginApps.find((p) => p.key === parsed.pluginKey && p.enabled);
        const panel = plugin?.panels.find((p) => p.id === parsed.panelId);
        if (!plugin || !panel) return null;

        const isActive = tabKey === activeTabKey;
        const title = resolveLocalized(panel.title, locale);
        const icon = plugin.resolvedPanelIcons?.[panel.id] ?? plugin.resolvedIcon;
        const resyncable = isResyncablePlugin(plugin);
        const syncing = syncingTabKey === tabKey;

        return (
          <div
            key={tabKey}
            className={cn(
              "absolute inset-0 flex flex-col overflow-hidden bg-surface",
              !isActive && "hidden",
            )}
          >
            <div className="flex h-8 shrink-0 items-center gap-2 border-b border-edge bg-surface-muted/25 px-3">
              <PluginIcon icon={icon} size={13} className="text-accent" />
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-content">
                {title}
                <span className="ml-1.5 font-normal text-content-subtle">
                  ({resolveLocalized(plugin.displayName, locale)})
                </span>
              </span>
              <button
                type="button"
                onClick={() => void handleReload(tabKey, plugin.key, resyncable)}
                disabled={syncing}
                className="flex h-6 w-6 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content disabled:opacity-60"
                title={t(syncing ? "layout.pluginPanel.syncing" : resyncable ? "layout.pluginPanel.resync" : "layout.pluginPanel.reload")}
              >
                {syncing ? <IconLoader2 size={13} className="animate-spin" /> : <IconRefresh size={13} />}
              </button>
              <button
                type="button"
                onClick={() => {
                  setPluginPanelPlacement(tabKey, "sidebar");
                  closePluginPanelTab(tabKey);
                  selectRightPluginPanel(tabKey);
                }}
                className="flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-content-muted hover:bg-surface-hover hover:text-content"
                title={t("layout.pluginPanel.dockToSidebar")}
              >
                <IconLayoutSidebarRight size={13} />
              </button>
              <button
                type="button"
                onClick={() => closePluginPanelTab(tabKey)}
                className="flex h-6 w-6 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content"
                title={t("common.close")}
              >
                <IconX size={13} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              <PluginPanelWebview
                pluginKey={plugin.key}
                entry={panel.entry}
                surface="panel"
                targetId={panel.id}
                placement="mainTab"
                manualReloadNonce={reloadMap[tabKey] ?? 0}
                className="h-full w-full"
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}
