import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import {
  IconFolder,
  IconGitBranch,
  IconWorld,
  IconListDetails,
  IconMessages,
  IconClock,
  IconTerminal2,
  IconBrandGithub,
} from "@renderer/lib/icons.js";
import { makePluginPanelTabKey, type PluginAppPanel, type ResolvedPluginIcon } from "@contracts/ipc";
import { PluginIcon } from "@renderer/components/plugins/PluginIcon.js";
import { useSessionStore, type SessionRightPanelTabId } from "@renderer/stores/sessionStore.js";
import { resolveShortcut, acceleratorToDisplayString } from "@renderer/lib/shortcuts.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { isElectron } from "@renderer/lib/platform.js";
import {
  RightPanelRail,
  defaultPluginTintColor,
  deriveShortRailLabel,
  type RailItem,
} from "./RightPanelRail.js";

const FilesPanel = lazy(() =>
  import("@renderer/components/ide/FilesPanel.js").then((m) => ({ default: m.FilesPanel })),
);
const GitPanel = lazy(() =>
  import("@renderer/components/ide/GitPanel.js").then((m) => ({ default: m.GitPanel })),
);
const TerminalPanel = lazy(() =>
  import("@renderer/components/ide/TerminalPanel.js").then((m) => ({ default: m.TerminalPanel })),
);
const TurnFlowPanel = lazy(() =>
  import("@renderer/components/ide/TurnFlowPanel.js").then((m) => ({ default: m.TurnFlowPanel })),
);
const GitHubPanel = lazy(() =>
  import("@renderer/components/github/GitHubPanel.js").then((m) => ({ default: m.GitHubPanel })),
);
const SchedPanel = lazy(() =>
  import("@renderer/components/automation/SchedPanel.js").then((m) => ({ default: m.SchedPanel })),
);
const BrowserPanel = lazy(() =>
  import("@renderer/components/browser/BrowserPanel.js").then((m) => ({ default: m.BrowserPanel })),
);
const SideChatPanel = lazy(() =>
  import("@renderer/components/chat/SideChatPanel.js").then((m) => ({ default: m.SideChatPanel })),
);
const PluginPanelHost = lazy(() =>
  import("@renderer/components/plugins/PluginPanelHost.js").then((m) => ({ default: m.PluginPanelHost })),
);

/** Module-level stable empty arrays — per-session selector fallbacks must not
 *  return a fresh [] each render (Zustand infinite-loop guard). */
const EMPTY_SESSION_TABS: SessionRightPanelTabId[] = [];
const EMPTY_AGENT_BROWSING_IDS: string[] = [];

const SESSION_TAB_META: ReadonlyArray<{
  id: SessionRightPanelTabId;
  labelKey: "layout.tabTurns" | "layout.tabSideChat" | "layout.schedTasks" | "layout.tabGithub";
  Icon: typeof IconListDetails;
  commandId: string | null;
  defaultColor: string;
}> = [
  { id: "turns", labelKey: "layout.tabTurns", Icon: IconListDetails, commandId: null, defaultColor: "#38bdf8" },
  { id: "sidechat", labelKey: "layout.tabSideChat", Icon: IconMessages, commandId: "sidechat.open", defaultColor: "#818cf8" },
  { id: "sched", labelKey: "layout.schedTasks", Icon: IconClock, commandId: null, defaultColor: "#2dd4bf" },
  { id: "github", labelKey: "layout.tabGithub", Icon: IconBrandGithub, commandId: null, defaultColor: "#94a3b8" },
];

export function RightPanel() {
  const { t, locale } = useI18n();
  const sessionId = useSessionStore((s) => s.activeSessionId);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const activeRightPluginPanelKey = useSessionStore((s) => s.activeRightPluginPanelKey);
  const selectRightPluginPanel = useSessionStore((s) => s.selectRightPluginPanel);
  const openPluginPanelTabs = useSessionStore((s) => s.openPluginPanelTabs);
  const openPluginPanelTab = useSessionStore((s) => s.openPluginPanelTab);
  const setPluginPanelPlacement = useSessionStore((s) => s.setPluginPanelPlacement);
  const pluginPanelPlacementOverrides = useSessionStore((s) => s.pluginPanelPlacementOverrides);
  const rightOpen = useSessionStore((s) => s.rightOpen);
  const rightPeekOpen = useSessionStore((s) => s.rightPeekOpen);
  const rightPanelMaximized = useSessionStore((s) => s.rightPanelMaximized);
  const toggleRightPanelMaximized = useSessionStore((s) => s.toggleRightPanelMaximized);
  const rightPanelRailConfig = useSessionStore((s) => s.rightPanelRailConfig);
  const updateRightPanelRailConfig = useSessionStore((s) => s.updateRightPanelRailConfig);
  const resetRightPanelRailConfig = useSessionStore((s) => s.resetRightPanelRailConfig);
  const globalTab = useSessionStore((s) => s.rightPanelTab);
  const sessionTabs = useSessionStore((s) => (sessionId ? s.sessionRightTabsBySession[sessionId] : undefined));
  const openSessionTab = useSessionStore((s) => s.openSessionRightTab);
  const closeSessionTab = useSessionStore((s) => s.closeSessionRightTab);
  const setTab = useSessionStore((s) => s.setRightPanelTab);
  const browserTabCount = useSessionStore((s) => s.browserTabCount);
  const agentBrowsingIds = useSessionStore((s) =>
    s.activeProjectId
      ? (s.agentBrowsingByProject[s.activeProjectId] ?? EMPTY_AGENT_BROWSING_IDS)
      : EMPTY_AGENT_BROWSING_IDS,
  );
  const clearAgentBrowsing = useSessionStore((s) => s.clearAgentBrowsing);
  const browserPanelOpen = useSessionStore((s) => s.browserPanelOpen);
  const terminalPosition = useSessionStore((s) => s.terminalPosition);
  const overrides = useSessionStore((s) => s.shortcutOverrides);

  // Effective tab: an active session-scoped tab shadows the global one.
  const tab = sessionTabs?.active ?? globalTab;

  // Lazy-mount PluginPanelHost on first visit, then keep it alive via CSS `hidden`
  // so switching away from a plugin panel never destroys/reloads its guest <webview>.
  const [pluginsMounted, setPluginsMounted] = useState(isElectron && tab === "plugins");
  if (isElectron && tab === "plugins" && !pluginsMounted) {
    setPluginsMounted(true);
  }

  const openSessionTabs = sessionTabs?.open ?? EMPTY_SESSION_TABS;
  const effectiveOpenTabs = useMemo(() => {
    let res = openSessionTabs;
    if (tab === "sched" && !res.includes("sched")) {
      res = [...res, "sched" as const];
    }
    if (tab === "github" && !res.includes("github")) {
      res = [...res, "github" as const];
    }
    return res;
  }, [openSessionTabs, tab]);

  const browserVisible = (tab === "browser" && (rightOpen || rightPeekOpen)) || browserPanelOpen;
  useEffect(() => {
    if (browserVisible && activeProjectId) clearAgentBrowsing(activeProjectId);
  }, [browserVisible, activeProjectId, clearAgentBrowsing]);

  const enabledPluginPanels = useMemo(() => {
    const out: Array<{
      tabKey: string;
      pluginKey: string;
      pluginDisplayName: string;
      panel: PluginAppPanel;
      icon?: ResolvedPluginIcon;
      title: string;
    }> = [];
    for (const app of pluginApps) {
      if (!app.enabled) continue;
      const pluginDisplayName =
        typeof app.displayName === "string"
          ? app.displayName
          : locale === "en"
            ? app.displayName.en
            : app.displayName.zh;
      for (const panel of app.panels) {
        const title =
          typeof panel.title === "string"
            ? panel.title
            : locale === "en"
              ? panel.title.en
              : panel.title.zh;
        out.push({
          tabKey: makePluginPanelTabKey(app.key, panel.id),
          pluginKey: app.key,
          pluginDisplayName,
          panel,
          icon: app.resolvedPanelIcons?.[panel.id] ?? app.resolvedIcon,
          title,
        });
      }
    }
    return out;
  }, [pluginApps, locale]);

  const shortcutFor = useCallback(
    (commandId: string | null): string | undefined => {
      if (!commandId) return undefined;
      const a = resolveShortcut(commandId, overrides);
      return a ? acceleratorToDisplayString(a) : undefined;
    },
    [overrides],
  );

  const sidebarPluginPanels = useMemo(
    () => enabledPluginPanels.filter((p) => !openPluginPanelTabs.includes(p.tabKey)),
    [enabledPluginPanels, openPluginPanelTabs],
  );

  // Fallback when closing an ephemeral hidden core/plugin tab: jump to the first
  // pinned global tab so the user lands back on their primary workspace panel.
  const selectFallbackGlobalTab = useCallback(() => {
    const hidden = new Set(rightPanelRailConfig.hiddenIds);
    const candidates: Array<() => void> = [];
    const availablePluginKeys = new Set(sidebarPluginPanels.map((p) => p.tabKey));
    for (const id of rightPanelRailConfig.pinnedOrder) {
      if (hidden.has(id)) continue;
      if (id === "files" || id === "git" || id === "browser" || (id === "terminal" && terminalPosition !== "bottom")) {
        candidates.push(() => setTab(id));
        break;
      }
      if (availablePluginKeys.has(id)) {
        candidates.push(() => selectRightPluginPanel(id));
        break;
      }
    }
    if (candidates.length > 0) {
      candidates[0]!();
    } else if (!hidden.has("files")) {
      setTab("files");
    } else if (!hidden.has("git")) {
      setTab("git");
    } else if (!hidden.has("browser")) {
      setTab("browser");
    } else {
      setTab("files");
    }
  }, [
    rightPanelRailConfig.hiddenIds,
    rightPanelRailConfig.pinnedOrder,
    sidebarPluginPanels,
    terminalPosition,
    setTab,
    selectRightPluginPanel,
  ]);

  // Assemble the unified list of rail items (core + enabled plugins + session tabs)
  const railItems = useMemo<RailItem[]>(() => {
    const list: RailItem[] = [];

    // 1. Core built-in tabs
    list.push({
      id: "files",
      group: "core",
      title: t("layout.tabFiles"),
      shortLabel: t("layout.tabFiles"),
      searchText: "files explorer tree wenjian",
      defaultColor: "#60a5fa",
      icon: <IconFolder size={16} className="shrink-0" />,
      onSelect: () => setTab("files"),
      onCloseEphemeral: selectFallbackGlobalTab,
    });

    list.push({
      id: "git",
      group: "core",
      title: "Git",
      shortLabel: "Git",
      searchText: "git branch commit diff status",
      defaultColor: "#fb923c",
      icon: <IconGitBranch size={16} className="shrink-0" />,
      onSelect: () => setTab("git"),
      onCloseEphemeral: selectFallbackGlobalTab,
    });

    if (terminalPosition !== "bottom") {
      list.push({
        id: "terminal",
        group: "core",
        title: t("layout.tabTerminal"),
        shortLabel: t("layout.tabTerminal"),
        searchText: "terminal shell console zhongduan",
        defaultColor: "#a78bfa",
        icon: <IconTerminal2 size={16} className="shrink-0" />,
        onSelect: () => setTab("terminal"),
        onCloseEphemeral: selectFallbackGlobalTab,
      });
    }

    list.push({
      id: "browser",
      group: "core",
      title: agentBrowsingIds.length > 0 ? t("layout.browserAgentBrowsing") : t("layout.tabBrowser"),
      shortLabel: t("layout.tabBrowser"),
      shortcutHint: shortcutFor("layout.toggle-browser"),
      searchText: "browser web preview liulanqi",
      defaultColor: "#38bdf8",
      badgeCount: browserTabCount,
      attention: agentBrowsingIds.length > 0,
      icon: <IconWorld size={16} className="shrink-0" />,
      onSelect: () => setTab("browser"),
      onCloseEphemeral: selectFallbackGlobalTab,
    });

    // 2. Enabled plugin panels (Electron only).
    // Panels currently open in the main editor area are omitted from the right
    // rail and return here when their main editor tab is closed.
    if (isElectron) {
      for (const item of sidebarPluginPanels) {
        const subtitle =
          item.pluginDisplayName !== item.title ? item.pluginDisplayName : undefined;
        list.push({
          id: item.tabKey,
          group: "plugin",
          title: item.title,
          shortLabel: deriveShortRailLabel(item.title),
          subtitle,
          searchText: `${item.pluginKey} ${item.panel.id} ${item.pluginDisplayName}`,
          defaultColor: defaultPluginTintColor(item.tabKey),
          allowMainTab: item.panel.allowMainTab,
          icon: <PluginIcon icon={item.icon} size={16} />,
          onSelect: () => {
            const preferredPlacement =
              pluginPanelPlacementOverrides[item.tabKey] ??
              item.panel.defaultPlacement ??
              "sidebar";
            if (item.panel.allowMainTab && preferredPlacement === "mainTab") {
              openPluginPanelTab(item.pluginKey, item.panel.id);
              return;
            }
            selectRightPluginPanel(item.tabKey);
          },
          onCloseEphemeral: selectFallbackGlobalTab,
          onOpenInMainTab: item.panel.allowMainTab
            ? () => {
                setPluginPanelPlacement(item.tabKey, "mainTab");
                openPluginPanelTab(item.pluginKey, item.panel.id);
              }
            : undefined,
        });
      }
    }

    // 3. Session-scoped tabs
    for (const meta of SESSION_TAB_META) {
      const label = t(meta.labelKey);
      const isOpen = effectiveOpenTabs.includes(meta.id);
      const Icon = meta.Icon;
      list.push({
        id: meta.id,
        group: "session",
        title: label,
        shortLabel: deriveShortRailLabel(label),
        shortcutHint: shortcutFor(meta.commandId),
        searchText: `${meta.id} ${label}`,
        defaultColor: meta.defaultColor,
        isOpenSessionTab: isOpen,
        icon: <Icon size={16} className="shrink-0" />,
        onSelect: () => openSessionTab(meta.id),
        onCloseEphemeral: () => {
          closeSessionTab(meta.id);
          if (globalTab === meta.id) setTab("files");
        },
      });
    }

    return list;
  }, [
    t,
    terminalPosition,
    agentBrowsingIds.length,
    browserTabCount,
    sidebarPluginPanels,
    pluginPanelPlacementOverrides,
    effectiveOpenTabs,
    globalTab,
    shortcutFor,
    setTab,
    selectFallbackGlobalTab,
    selectRightPluginPanel,
    openPluginPanelTab,
    setPluginPanelPlacement,
    openSessionTab,
    closeSessionTab,
  ]);

  const activeRailId = useMemo(() => {
    if (tab === "plugins") {
      if (
        activeRightPluginPanelKey &&
        sidebarPluginPanels.some((p) => p.tabKey === activeRightPluginPanelKey)
      ) {
        return activeRightPluginPanelKey;
      }
      return sidebarPluginPanels[0]?.tabKey ?? null;
    }
    return tab;
  }, [tab, activeRightPluginPanelKey, sidebarPluginPanels]);

  const panelVisible = rightOpen || rightPeekOpen;

  return (
    <div
      data-right-panel="true"
      tabIndex={-1}
      className="flex h-full flex-col outline-none"
    >
      <RightPanelRail
        items={railItems}
        activeId={activeRailId}
        config={rightPanelRailConfig}
        onUpdateConfig={updateRightPanelRailConfig}
        onResetConfig={resetRightPanelRailConfig}
        maximized={rightPanelMaximized}
        onToggleMaximized={toggleRightPanelMaximized}
      />

      {/* Main panel area — must NOT scroll itself (children own height /
          overflow). Renders the panel matching the effective tab (an active
          session-scoped tab shadows the global one). Stateless data panels
          (Files, Git, GitHub, Turns, Sched) unmount when the right panel is
          collapsed so switching projects/Bots never triggers background
          `file:listDir` / `git:discoverRepos` IPCs while the panel is closed. */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <Suspense fallback={null}>
          {panelVisible && tab === "files" && <FilesPanel />}
          {panelVisible && tab === "git" && <GitPanel />}
          {panelVisible && tab === "github" && <GitHubPanel />}
          {terminalPosition === "right" && (
            <div className={cn("h-full w-full", tab === "terminal" ? "" : "hidden")}>
              <TerminalPanel active={tab === "terminal" && rightOpen} />
            </div>
          )}
          {panelVisible && tab === "turns" && <TurnFlowPanel />}
          {panelVisible && tab === "sidechat" && <SideChatPanel />}
          {pluginsMounted && isElectron && (
            <div className={cn("h-full w-full", tab === "plugins" ? "" : "hidden")}>
              <PluginPanelHost />
            </div>
          )}
          {panelVisible && tab === "sched" && <SchedPanel />}
          <div className={cn("h-full w-full", tab === "browser" ? "" : "hidden")}>
            <BrowserPanel mode="sidebar" />
          </div>
        </Suspense>
      </div>
    </div>
  );
}
