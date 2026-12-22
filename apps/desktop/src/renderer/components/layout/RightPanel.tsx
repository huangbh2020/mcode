import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { cn } from "@renderer/lib/cn.js";
import {
  IconFolder,
  IconGitBranch,
  IconWorld,
  IconListDetails,
  IconMessages,
  IconClock,
  IconGitFork,
  IconPlus,
  IconX,
  IconCheck,
  IconTerminal2,
  IconBrandGithub,
  IconMaximize,
  IconMinimize,
} from "@renderer/lib/icons.js";
import { makePluginPanelTabKey, type PluginAppPanel, type ResolvedPluginIcon } from "@contracts/ipc";
import { PluginIcon } from "@renderer/components/plugins/PluginIcon.js";
import { useSessionStore, type SessionRightPanelTabId } from "@renderer/stores/sessionStore.js";
import { resolveShortcut, acceleratorToDisplayString } from "@renderer/lib/shortcuts.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { isElectron } from "@renderer/lib/platform.js";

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
const OrchPanel = lazy(() =>
  import("@renderer/components/ide/OrchPanel.js").then((m) => ({ default: m.OrchPanel })),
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

/** Right panel: a horizontal icon rail docked at the top + a main panel
 *  area (IDE-style). The rail's fixed icons are the GLOBAL tabs — files /
 *  git / orch — whose active value is one app-wide preference (persisted).
 *  The turn-flow, sub-session and embedded-browser panels are SESSION-scoped
 *  and not fixed: the trailing "+" menu opens any of them for the ACTIVE
 *  session; an opened one appears as a rail icon that exists for that
 *  session only. Each session remembers its own open set + which of them is
 *  showing (store's sessionRightTabsBySession), so they follow the session
 *  across switches; while one is active it shadows the global tab. Closing —
 *  by clicking the showing tab again (toggle, hover swaps the icon for an ×)
 *  or via the "+" menu's × — falls back to the global tab. (The browser's
 *  tab list / WebContentsViews are global shared state; only the panel's
 *  visibility here is per-session. The PC-fullscreen browser overlay is a
 *  separate container rendered at the App root.) */

/** Module-level stable empty set — per-session selector fallback must not
 *  return a fresh [] each render (Zustand infinite-loop guard). */
const EMPTY_SESSION_TABS: SessionRightPanelTabId[] = [];
const EMPTY_AGENT_BROWSING_IDS: string[] = [];

/** Temporarily hidden in the right panel rail; flip to true to restore. */
const SHOW_ORCH_RIGHT_TAB: boolean = false;

const SESSION_TAB_META: ReadonlyArray<{
  id: SessionRightPanelTabId;
  labelKey: "layout.tabTurns" | "layout.tabSideChat" | "layout.schedTasks" | "layout.tabGithub";
  /** Tooltip while the tab is showing (= the close affordance). */
  closeTitleKey: "layout.rightPanelCloseTab";
  Icon: typeof IconListDetails;
  /** Command whose shortcut hint is appended to the tooltip (null = none). */
  commandId: string | null;
}> = [
  { id: "turns", labelKey: "layout.tabTurns", closeTitleKey: "layout.rightPanelCloseTab", Icon: IconListDetails, commandId: null },
  { id: "sidechat", labelKey: "layout.tabSideChat", closeTitleKey: "layout.rightPanelCloseTab", Icon: IconMessages, commandId: "sidechat.open" },
  { id: "sched", labelKey: "layout.schedTasks", closeTitleKey: "layout.rightPanelCloseTab", Icon: IconClock, commandId: null },
  { id: "github", labelKey: "layout.tabGithub", closeTitleKey: "layout.rightPanelCloseTab", Icon: IconBrandGithub, commandId: null },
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
  const pluginPanelPlacementOverrides = useSessionStore((s) => s.pluginPanelPlacementOverrides);
  const rightOpen = useSessionStore((s) => s.rightOpen);
  const rightPeekOpen = useSessionStore((s) => s.rightPeekOpen);
  const rightPanelMaximized = useSessionStore((s) => s.rightPanelMaximized);
  const toggleRightPanelMaximized = useSessionStore((s) => s.toggleRightPanelMaximized);
  const globalTab = useSessionStore((s) => s.rightPanelTab);
  // This session's session-scoped tabs (open set + which one is showing).
  const sessionTabs = useSessionStore((s) => (sessionId ? s.sessionRightTabsBySession[sessionId] : undefined));
  const openSessionTab = useSessionStore((s) => s.openSessionRightTab);
  const closeSessionTab = useSessionStore((s) => s.closeSessionRightTab);
  const setTab = useSessionStore((s) => s.setRightPanelTab);
  const browserTabCount = useSessionStore((s) => s.browserTabCount);
  // Agent-browsing attention dot: the agent drives the embedded browser
  // without switching the panel anymore; the dot on the browser rail icon
  // invites the user over. Scoped per project so background browsing in
  // another project only dots that project's icon.
  const agentBrowsingIds = useSessionStore((s) =>
    s.activeProjectId
      ? (s.agentBrowsingByProject[s.activeProjectId] ?? EMPTY_AGENT_BROWSING_IDS)
      : EMPTY_AGENT_BROWSING_IDS,
  );
  const clearAgentBrowsing = useSessionStore((s) => s.clearAgentBrowsing);
  const browserPanelOpen = useSessionStore((s) => s.browserPanelOpen);
  const terminalPosition = useSessionStore((s) => s.terminalPosition);
  const bottomTerminalOpen = useSessionStore((s) => s.bottomTerminalOpen);
  const setBottomTerminalOpen = useSessionStore((s) => s.setBottomTerminalOpen);
  const orchRuns = useSessionStore((s) => (sessionId ? s.orchRunsBySession[sessionId] : undefined));
  const loadOrchRuns = useSessionStore((s) => s.loadOrchRuns);

  // "+" menu state — opens the session-scoped tabs. Its popup can overlap the
  // embedded browser's WebContentsView, so suppress the view while open
  // (geometry-aware; same pattern as the other renderer popups).
  const [addOpen, setAddOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(addOpen, popupRef);

  // Effective tab: an active session-scoped tab shadows the global one.
  const rawTab = sessionTabs?.active ?? globalTab;
  const tab = !SHOW_ORCH_RIGHT_TAB && rawTab === "orch" ? "files" : rawTab;

  // Lazy-mount PluginPanelHost on first visit, then keep it alive via CSS
  // `hidden` so switching away from a plugin panel never destroys/reloads its
  // guest <webview> (matching TerminalPanel, BrowserPanel, and PluginMainTabHost).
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

  // The user is looking at the browser (right-panel browser tab or the PC
  // fullscreen overlay) — the agent-browsing attention dot has served its
  // purpose, drop it.
  const browserVisible = (tab === "browser" && (rightOpen || rightPeekOpen)) || browserPanelOpen;
  useEffect(() => {
    if (browserVisible && activeProjectId) clearAgentBrowsing(activeProjectId);
  }, [browserVisible, activeProjectId, clearAgentBrowsing]);

  // 保证当前会话的编排运行记录已拉取
  useEffect(() => {
    if (sessionId && orchRuns === undefined) {
      void loadOrchRuns(sessionId);
    }
  }, [sessionId, orchRuns, loadOrchRuns]);

  // 桌面端编排 tab 常驻可见，方便随时新建手动编排或查看历史运行；
  // 存在运行中 run 或待处理 gate 时在图标上显示提醒点。
  const orchAttention = useMemo(
    () =>
      (orchRuns ?? []).some(
        (r) => r.status === "running" || r.gates.some((g) => g.status === "open"),
      ),
    [orchRuns],
  );

  // Enabled plugin panels: each panel renders its own plugin-defined icon
  // directly in the right-panel rail, side by side.
  const enabledPluginPanels = useMemo(() => {
    const out: Array<{
      tabKey: string;
      pluginKey: string;
      panel: PluginAppPanel;
      icon?: ResolvedPluginIcon;
      title: string;
    }> = [];
    for (const app of pluginApps) {
      if (!app.enabled) continue;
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
          panel,
          icon: app.resolvedPanelIcons?.[panel.id] ?? app.resolvedIcon,
          title,
        });
      }
    }
    return out;
  }, [pluginApps, locale]);

  // Append the effective shortcut for a command's tooltip (same pattern as the
  // Titlebar's hintFor; cheap - a handful of lookups per render).
  const overrides = useSessionStore((s) => s.shortcutOverrides);
  const hintFor = (commandId: string): string => {
    const a = resolveShortcut(commandId, overrides);
    return a ? ` (${acceleratorToDisplayString(a)})` : "";
  };

  return (
    <div
      data-right-panel="true"
      tabIndex={-1}
      className="flex h-full flex-col outline-none"
    >
      {/* Horizontal icon rail — always visible, docked at the panel's top
          edge. Each icon is a square button; the active one is marked with
          the accent token. Fixed (global) tabs first, then this session's
          opened session-scoped tabs, then the trailing "+" menu. */}
      <div className="flex h-10 shrink-0 flex-row items-center gap-1 border-b border-edge bg-surface px-1.5">
        <RailButton
          active={tab === "files"}
          onClick={() => setTab("files")}
          title={t("layout.tabFiles")}
        >
          <IconFolder size={16} className="shrink-0" />
        </RailButton>
        <RailButton
          active={tab === "git"}
          onClick={() => setTab("git")}
          title="Git" /* brand name */
        >
          <IconGitBranch size={16} className="shrink-0" />
        </RailButton>
        {terminalPosition !== "bottom" && (
          <RailButton
            active={tab === "terminal"}
            onClick={() => setTab("terminal")}
            title={t("layout.tabTerminal")}
          >
            <IconTerminal2 size={16} className="shrink-0" />
          </RailButton>
        )}
        <RailButton
          active={tab === "browser"}
          onClick={() => setTab("browser")}
          badgeCount={browserTabCount}
          attention={agentBrowsingIds.length > 0}
          title={
            agentBrowsingIds.length > 0
              ? t("layout.browserAgentBrowsing")
              : t("layout.tabBrowser") + hintFor("layout.toggle-browser")
          }
        >
          <IconWorld size={16} className="shrink-0" />
        </RailButton>
        {/* Orchestration DAG — runs scoped to the active (coordinator)
            session: task graph, node controls, gates, worker reports. */}
        {SHOW_ORCH_RIGHT_TAB && isElectron && (
          <RailButton
            active={tab === "orch"}
            attention={orchAttention}
            onClick={() => setTab("orch")}
            title={t("layout.tabOrch")}
          >
            <IconGitFork size={16} className="shrink-0" />
          </RailButton>
        )}
        {/* Plugin-defined panel icons — one rail button per enabled plugin panel, side by side. */}
        {isElectron &&
          enabledPluginPanels.map((item) => {
            const isSelected =
              tab === "plugins" &&
              (activeRightPluginPanelKey ?? enabledPluginPanels[0]?.tabKey) === item.tabKey;
            const inMainTab = openPluginPanelTabs.includes(item.tabKey);
            return (
              <RailButton
                key={item.tabKey}
                active={isSelected}
                attention={inMainTab}
                onClick={() => {
                  selectRightPluginPanel(item.tabKey);
                  const preferredPlacement =
                    pluginPanelPlacementOverrides[item.tabKey] ??
                    item.panel.defaultPlacement ??
                    "sidebar";
                  if (
                    item.panel.allowMainTab &&
                    preferredPlacement === "mainTab" &&
                    !inMainTab
                  ) {
                    openPluginPanelTab(item.pluginKey, item.panel.id);
                  }
                }}
                title={item.title}
              >
                <PluginIcon icon={item.icon} size={16} />
              </RailButton>
            );
          })}
        {/* Session-scoped tabs (turn flow / sub-sessions / browser / automation) — rendered
            only for opened set. Same toggle semantics: click a
            non-showing tab to show it; click the showing one to CLOSE it
            (panel falls back to the global tab). Hovering the showing tab
            swaps its icon for an × so the close affordance is discoverable;
            the "+" menu's × closes the ones that aren't showing. The browser
            icon carries the open-tab-count badge. */}
        {SESSION_TAB_META.filter((m) => effectiveOpenTabs.includes(m.id)).map(({ id, labelKey, closeTitleKey, Icon, commandId }) => {
          const showing = tab === id;
          return (
            <RailButton
              key={id}
              active={showing}
              badgeCount={id === "browser" ? browserTabCount : undefined}
              onClick={() => {
                if (showing) {
                  closeSessionTab(id);
                  if (globalTab === id) setTab("files");
                } else {
                  openSessionTab(id);
                }
              }}
              title={
                showing
                  ? t(closeTitleKey)
                  : t(labelKey) + (commandId ? hintFor(commandId) : "")
              }
            >
              {showing ? (
                <>
                  <Icon size={16} className="shrink-0 group-hover:hidden" />
                  <IconX size={16} className="hidden shrink-0 group-hover:block" />
                </>
              ) : (
                <Icon size={16} className="shrink-0" />
              )}
            </RailButton>
          );
        })}
        {/* Right end: maximize toggle + the "+" menu that opens the session-scoped tabs.
            Pushed to the rail's far right with ml-auto. */}
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            onClick={toggleRightPanelMaximized}
            className={cn(
              "flex h-7 w-7 items-center justify-center rounded-md outline-none transition-colors",
              "text-content-muted hover:bg-surface-hover hover:text-content",
              rightPanelMaximized && "text-accent bg-surface-hover",
            )}
            title={rightPanelMaximized ? t("layout.rightPanelRestore") : t("layout.rightPanelMaximize")}
            aria-label={rightPanelMaximized ? t("layout.rightPanelRestore") : t("layout.rightPanelMaximize")}
          >
            {rightPanelMaximized ? (
              <IconMinimize size={16} className="shrink-0" />
            ) : (
              <IconMaximize size={16} className="shrink-0" />
            )}
          </button>
          <Menu.Root open={addOpen} onOpenChange={setAddOpen}>
            <Menu.Trigger
              className={cn(
                "flex h-7 w-7 items-center justify-center rounded-md outline-none transition-colors",
                "text-content-muted hover:bg-surface-hover hover:text-content",
                "data-[popup-open]:bg-surface-hover data-[popup-open]:text-content",
              )}
              title={t("layout.rightPanelAddTab")}
              aria-label={t("layout.rightPanelAddTab")}
            >
              <IconPlus size={16} className="shrink-0" />
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner side="bottom" align="end" sideOffset={6}>
                <Menu.Popup
                  ref={popupRef}
                  className={cn(
                    "z-50 min-w-[210px] origin-top-right rounded-lg border border-edge bg-surface py-1 shadow-2xl",
                    "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                    "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                    "transition-[transform,opacity] duration-100",
                  )}
                >
                  {SESSION_TAB_META.map(({ id, labelKey, Icon, commandId }) => {
                    const isOpen = effectiveOpenTabs.includes(id);
                    const active = tab === id;
                    return (
                      <Menu.Item
                        key={id}
                        onClick={() => openSessionTab(id)}
                        className={cn(
                          "group flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs outline-none select-none",
                          "data-[highlighted]:bg-surface-muted",
                          active ? "text-accent" : "text-content-muted",
                        )}
                        title={t(labelKey) + (commandId ? hintFor(commandId) : "")}
                      >
                        <Icon size={14} className="shrink-0" />
                        <span className="min-w-0 flex-1 truncate">{t(labelKey)}</span>
                        {active && <IconCheck size={13} className="shrink-0" />}
                        {/* Close affordance for an opened tab. stopPropagation
                            keeps base-ui from treating the × click as the
                            row's activate action, so the menu stays open and
                            both tabs can be managed in one pass. */}
                        {isOpen && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              closeSessionTab(id);
                              if (globalTab === id) setTab("files");
                            }}
                            className={cn(
                              "-mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle opacity-50 transition-opacity",
                              "hover:bg-surface-hover hover:text-content group-hover:opacity-100",
                            )}
                            title={t("layout.rightPanelCloseTab")}
                          >
                            <IconX size={12} />
                          </button>
                        )}
                      </Menu.Item>
                    );
                  })}
                  <div className="px-3 pb-1 pt-0.5 text-[9px] text-content-subtle/60">
                    {t("layout.rightPanelSessionHint")}
                  </div>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </div>

      {/* Main panel area — must NOT scroll itself (children own height /
          overflow). Renders the panel matching the effective tab (an active
          session-scoped tab shadows the global one). The browser sidebar
          (mobile-first) renders inline here; the PC-fullscreen overlay is
          rendered at the App root and covers the whole workspace. */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <Suspense fallback={null}>
          {tab === "files" && <FilesPanel />}
          {tab === "git" && <GitPanel />}
          {tab === "github" && <GitHubPanel />}
          {terminalPosition === "right" && (
            <div className={cn("h-full w-full", tab === "terminal" ? "" : "hidden")}>
              <TerminalPanel active={tab === "terminal" && rightOpen} />
            </div>
          )}
          {tab === "turns" && <TurnFlowPanel />}
          {tab === "sidechat" && <SideChatPanel />}
          {SHOW_ORCH_RIGHT_TAB && tab === "orch" && isElectron && <OrchPanel />}
          {pluginsMounted && isElectron && (
            <div className={cn("h-full w-full", tab === "plugins" ? "" : "hidden")}>
              <PluginPanelHost />
            </div>
          )}
          {tab === "sched" && <SchedPanel />}
          <div className={cn("h-full w-full", tab === "browser" ? "" : "hidden")}>
            <BrowserPanel mode="sidebar" />
          </div>
        </Suspense>
      </div>
    </div>
  );
}

/** A square icon button in the panel's rail. Active state uses the accent
 *  token; idle state uses the muted content token with a hover surface.
 *  Optional badgeCount renders the open-tab-count pill (browser). Optional
 *  attention renders a pulsing dot (bottom-right, clear of the count pill)
 *  — "something happened here that you haven't seen" (agent browsing). */
function RailButton({
  active,
  onClick,
  title,
  badgeCount,
  attention,
  children,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  badgeCount?: number;
  attention?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={cn(
        "group relative flex h-7 w-7 items-center justify-center rounded-md transition-colors",
        active
          ? "bg-accent/15 text-accent"
          : "text-content-muted hover:bg-surface-hover hover:text-content",
      )}
    >
      {children}
      {attention && (
        <span className="absolute -bottom-0.5 -right-0.5 size-2 animate-pulse rounded-full bg-accent ring-2 ring-surface" />
      )}
      {badgeCount !== undefined && badgeCount > 0 && (
        <span className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-1 text-[9px] font-bold leading-none text-white">
          {badgeCount}
        </span>
      )}
    </button>
  );
}
