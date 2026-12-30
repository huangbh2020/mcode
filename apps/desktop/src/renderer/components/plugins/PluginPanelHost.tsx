/**
 * Plugin Platform v2 — Right-sidebar active plugin panel host (§5.6).
 *
 * Each enabled plugin panel now has its own plugin-defined icon button directly
 * in `RightPanel`'s top rail (`activeRightPluginPanelKey` in `sessionStore`),
 * so this host renders the selected panel directly with a compact action bar
 * (panel icon + title + reload + `allowMainTab` toggle) and enforces
 * single-instance mutual exclusion with main-editor tabs.
 *
 * Reload is source-aware: for a local-folder / zip install (a snapshot copy)
 * it first re-syncs from the recorded source folder, so edits made there show
 * up; every other source just reloads the guest frame.
 */
import { useEffect, useMemo, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { Button } from "@renderer/components/ui/index.js";
import {
  IconExternalLink,
  IconLayoutSidebarRight,
  IconLoader2,
  IconPin,
  IconPuzzle,
  IconRefresh,
} from "@renderer/lib/icons.js";
import {
  makePluginPanelTabKey,
  type LocalizedText,
  type PluginAppPanel,
  type PluginAppSourceKind,
  type ResolvedPluginIcon,
} from "@contracts/ipc";
import { PluginIcon } from "./PluginIcon.js";
import { PluginPanelWebview } from "./PluginPanelWebview.js";
import { isResyncablePlugin, resyncPluginFromPanel } from "./pluginSource.js";

interface FlatPluginPanel {
  pluginKey: string;
  pluginName: LocalizedText;
  panel: PluginAppPanel;
  icon?: ResolvedPluginIcon;
  tabKey: string;
  isDev: boolean;
  sourceKind: PluginAppSourceKind;
}

function resolveLocalized(text: LocalizedText, locale: "zh" | "en"): string {
  return typeof text === "string" ? text : locale === "en" ? text.en : text.zh;
}

export function PluginPanelHost() {
  const { t, locale } = useI18n();
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const activeRightPluginPanelKey = useSessionStore((s) => s.activeRightPluginPanelKey);
  const openPluginPanelTabs = useSessionStore((s) => s.openPluginPanelTabs);
  const openPluginPanelTab = useSessionStore((s) => s.openPluginPanelTab);
  const closePluginPanelTab = useSessionStore((s) => s.closePluginPanelTab);
  const setActivePluginPanelTab = useSessionStore((s) => s.setActivePluginPanelTab);
  const setPluginPanelPlacement = useSessionStore((s) => s.setPluginPanelPlacement);
  const rightPanelRailConfig = useSessionStore((s) => s.rightPanelRailConfig);
  const updateRightPanelRailConfig = useSessionStore((s) => s.updateRightPanelRailConfig);

  const panels = useMemo<FlatPluginPanel[]>(() => {
    const out: FlatPluginPanel[] = [];
    for (const app of pluginApps) {
      if (!app.enabled) continue;
      for (const panel of app.panels) {
        out.push({
          pluginKey: app.key,
          pluginName: app.displayName,
          panel,
          icon: app.resolvedPanelIcons?.[panel.id] ?? app.resolvedIcon,
          tabKey: makePluginPanelTabKey(app.key, panel.id),
          isDev: app.isDev,
          sourceKind: app.sourceKind,
        });
      }
    }
    return out;
  }, [pluginApps]);

  const [reloadMap, setReloadMap] = useState<Record<string, number>>({});
  const [syncingTabKey, setSyncingTabKey] = useState<string | null>(null);
  const [visitedKeys, setVisitedKeys] = useState<string[]>([]);

  const sidebarPanels = useMemo(() => {
    const inMain = new Set(openPluginPanelTabs);
    return panels.filter((p) => !inMain.has(p.tabKey));
  }, [panels, openPluginPanelTabs]);

  const active =
    sidebarPanels.find((p) => p.tabKey === activeRightPluginPanelKey) ?? sidebarPanels[0] ?? null;

  useEffect(() => {
    setVisitedKeys((prev) => {
      const valid = new Set(panels.map((p) => p.tabKey));
      const inMain = new Set(openPluginPanelTabs);
      const next = prev.filter((k) => valid.has(k) && !inMain.has(k));
      if (active && !inMain.has(active.tabKey) && !next.includes(active.tabKey)) {
        next.push(active.tabKey);
      }
      if (next.length === prev.length && next.every((k, i) => k === prev[i])) {
        return prev;
      }
      return next;
    });
  }, [active, panels, openPluginPanelTabs]);

  // Keep every visited sidebar panel mounted with CSS `hidden` so switching
  // between plugin panels does not destroy/reload their guest <webview>s.
  // Panels currently open in mainTab are excluded to enforce single-instance
  // mutual exclusion with PluginMainTabHost.
  const mountedPanels = useMemo(() => {
    if (!active) return [];
    const inMain = new Set(openPluginPanelTabs);
    const visited = new Set(visitedKeys);
    return panels.filter(
      (p) => !inMain.has(p.tabKey) && (p.tabKey === active.tabKey || visited.has(p.tabKey)),
    );
  }, [panels, active, openPluginPanelTabs, visitedKeys]);

  if (!active) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <IconPuzzle size={28} className="text-content-subtle/50" />
        <p className="max-w-xs text-xs text-content-subtle">
          {t("layout.pluginPanel.empty")}
        </p>
      </div>
    );
  }

  const isInMainTab = openPluginPanelTabs.includes(active.tabKey);
  const panelTitle = resolveLocalized(active.panel.title, locale);
  const resyncable = isResyncablePlugin(active);
  const syncing = syncingTabKey === active.tabKey;

  const handleReload = async () => {
    if (!resyncable) {
      setReloadMap((prev) => ({ ...prev, [active.tabKey]: (prev[active.tabKey] ?? 0) + 1 }));
      return;
    }
    // main pushes `changed` + `reloadFrame` on success, so the guest frame
    // reloads itself; no nonce bump needed here.
    setSyncingTabKey(active.tabKey);
    try {
      await resyncPluginFromPanel(active.pluginKey, t);
    } finally {
      setSyncingTabKey((cur) => (cur === active.tabKey ? null : cur));
    }
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-surface">
      {/* Compact header for the selected plugin panel */}
      <div className="flex shrink-0 items-center gap-2 border-b border-edge bg-surface-muted/30 px-2.5 py-1.5">
        <PluginIcon icon={active.icon} size={14} className="text-accent" />
        <span
          className="min-w-0 flex-1 truncate text-xs font-medium text-content"
          title={`${resolveLocalized(active.pluginName, locale)} — ${panelTitle}`}
        >
          {panelTitle}
        </span>

        <div className="flex shrink-0 items-center gap-0.5">
          {rightPanelRailConfig.hiddenIds.includes(active.tabKey) && (
            <button
              type="button"
              onClick={() =>
                updateRightPanelRailConfig((prev) => ({
                  ...prev,
                  hiddenIds: prev.hiddenIds.filter((id) => id !== active.tabKey),
                  pinnedOrder: prev.pinnedOrder.includes(active.tabKey)
                    ? prev.pinnedOrder
                    : [...prev.pinnedOrder, active.tabKey],
                }))
              }
              className="mr-1 flex h-6 items-center gap-1 rounded border border-accent/35 bg-accent/15 px-1.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent/25"
              title={t("layout.rightRail.pinToRail")}
            >
              <IconPin size={12} className="shrink-0" />
              <span>{t("layout.rightRail.pinToRail")}</span>
            </button>
          )}
          {!isInMainTab && (
            <button
              type="button"
              onClick={() => void handleReload()}
              disabled={syncing}
              className="flex h-6 w-6 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content disabled:opacity-60"
              title={t(syncing ? "layout.pluginPanel.syncing" : resyncable ? "layout.pluginPanel.resync" : "layout.pluginPanel.reload")}
            >
              {syncing ? <IconLoader2 size={13} className="animate-spin" /> : <IconRefresh size={13} />}
            </button>
          )}
          {active.panel.allowMainTab && (
            <button
              type="button"
              onClick={() => {
                if (isInMainTab) {
                  setPluginPanelPlacement(active.tabKey, "sidebar");
                  closePluginPanelTab(active.tabKey);
                } else {
                  setPluginPanelPlacement(active.tabKey, "mainTab");
                  openPluginPanelTab(active.pluginKey, active.panel.id);
                }
              }}
              className="flex h-6 w-6 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content"
              title={
                isInMainTab
                  ? t("layout.pluginPanel.dockToSidebar")
                  : t("layout.pluginPanel.openInMainTab")
              }
            >
              {isInMainTab ? <IconLayoutSidebarRight size={13} /> : <IconExternalLink size={13} />}
            </button>
          )}
        </div>
      </div>

      {/* Body: keep-alive webviews OR placeholder when active panel is open in mainTab */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {isInMainTab && (
          <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
            <IconExternalLink size={24} className="text-accent/70" />
            <p className="text-xs text-content-muted">
              {t("layout.pluginPanel.openedInMainTabHint")}
            </p>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="primary"
                onClick={() => setActivePluginPanelTab(active.tabKey)}
              >
                {t("layout.pluginPanel.focusMainTab")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setPluginPanelPlacement(active.tabKey, "sidebar");
                  closePluginPanelTab(active.tabKey);
                }}
              >
                {t("layout.pluginPanel.dockToSidebar")}
              </Button>
            </div>
          </div>
        )}
        {mountedPanels.map((item) => {
          const isVisible = !isInMainTab && item.tabKey === active.tabKey;
          return (
            <div
              key={item.tabKey}
              className={cn("absolute inset-0 h-full w-full", !isVisible && "hidden")}
            >
              <PluginPanelWebview
                pluginKey={item.pluginKey}
                entry={item.panel.entry}
                surface="panel"
                targetId={item.panel.id}
                placement="sidebar"
                manualReloadNonce={reloadMap[item.tabKey] ?? 0}
                className="h-full w-full"
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
