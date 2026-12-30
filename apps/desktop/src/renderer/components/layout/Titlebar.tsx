import { useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { cn } from "@renderer/lib/cn.js";
import { isElectron, isMac } from "@renderer/lib/platform.js";
import {
  IconArrowBackUp,
  IconArrowLeft,
  IconCheck,
  IconChevronDown,
  IconFolderPlus,
  IconGitFork,
  IconLayoutSidebarRightExpand,
  IconPuzzle,
  IconSearch,
  IconTerminal2,
  SpinnerIcon,
} from "@renderer/lib/icons.js";
import { EditorPlacementMenu } from "@renderer/components/layout/EditorPlacementMenu.js";
import { PluginAppsDialog } from "@renderer/components/plugins/PluginAppsDialog.js";
import {
  useSessionStore,
  orchRunningAnchors,
  backgroundActivityKey,
  isCenterEditorFocused,
} from "@renderer/stores/sessionStore.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { findSession } from "@renderer/components/layout/SessionTabs.js";
import { UnifiedTabsBar } from "@renderer/components/layout/UnifiedTabsBar.js";
import {
  BotTitlebarCenter,
  BotTitlebarIdentityChip,
} from "@renderer/components/bots/BotContactHeader.js";
import { resolveBotIdForSession } from "@renderer/components/bots/botWorkerTabsLayout.js";
import { worktreeDisplayName } from "@renderer/lib/worktree.js";
import { ToolbarGitCommit } from "@renderer/components/layout/ToolbarGitCommit.js";
import { WorktreeMergeToolbarButton } from "@renderer/components/chat/WorktreeMergeBack.js";
import { BrandLogo } from "@renderer/components/layout/BrandLogo.js";
import { ProjectAvatar } from "@renderer/components/layout/ProjectAvatar.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { resolveShortcut, acceleratorToDisplayString } from "@renderer/lib/shortcuts.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

type Mode = "workspace" | "settings" | "sched";

interface Props {
  mode: Mode;
  leftOpen: boolean;
  rightOpen: boolean;
  /** 左栏展开时中栏左边界距窗口左边缘的像素偏移（用于方案 A：顶栏左翼与左栏等宽对齐）。 */
  alignedCenterStartPx?: number | null;
  onToggleLeft?: () => void;
  onToggleRight?: () => void;
  onBack?: () => void;
}

/** 方案 A 顶部通栏（h-10 / 40px，bg-surface-muted 雾灰底壳，无底部分割线，
 *  与下方三栏独立圆角分舱的 3px 呼吸缝浑然一体）：
 *   - 左侧：仅 BrandLogo（点击折叠/展开左栏）+ `/` + 当前所处项目切换胶囊（ActiveProjectChip）
 *   - 中部：悬浮胶囊会话 Tab 栏（UnifiedTabsBar，含弹性收缩、+ 新建、N ⌄ 速查、最小 44px 窗口拖拽缓冲）
 *   - 右侧：搜索 + Worktree + Git 快速提交 + 合并回流 + 底部终端 + 右栏开关 + 原生窗口三键预留 */
export function Titlebar({
  mode,
  leftOpen,
  rightOpen,
  alignedCenterStartPx = null,
  onToggleLeft,
  onToggleRight,
  onBack,
}: Props) {
  const { t } = useI18n();
  const isSettings = mode === "settings";
  const isSchedPage = mode === "sched";
  const isOverlayPage = isSettings || isSchedPage;
  const browserPanelOpen = useSessionStore((s) => s.browserPanelOpen);
  const setBrowserPanelOpen = useSessionStore((s) => s.setBrowserPanelOpen);
  const widePanelOpen = useSessionStore((s) => s.widePanelOpen);
  const setWidePanelOpen = useSessionStore((s) => s.setWidePanelOpen);
  const isBrowserMode = (!!browserPanelOpen || widePanelOpen) && !isOverlayPage;
  const isBrowserOverlay = !!browserPanelOpen && !isOverlayPage;
  const terminalPosition = useSessionStore((s) => s.terminalPosition);
  const bottomTerminalOpen = useSessionStore((s) => s.bottomTerminalOpen);
  const setBottomTerminalOpen = useSessionStore((s) => s.setBottomTerminalOpen);
  const setCommandPaletteOpen = useSessionStore((s) => s.setCommandPaletteOpen);
  const leftBarMode = useSessionStore((s) => s.leftBarMode);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeSession = useActiveSession();
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const activeBotId = useBotStore((s) => {
    if (isOverlayPage || isBrowserOverlay || !activeSessionId) return null;
    const lookup = (id: string) => {
      const direct = orchWorkersById[id];
      if (direct) return direct;
      for (const list of Object.values(s.sessionsByBot)) {
        const hit = list.find((x) => x.id === id);
        if (hit) return hit;
      }
      return null;
    };
    const resolved = activeSession ?? lookup(activeSessionId);
    if (resolved) {
      return resolveBotIdForSession(resolved, s.bots, lookup);
    }
    for (const [bid, ids] of Object.entries(s.openWorkerTabsByBot)) {
      if (ids.includes(activeSessionId) && s.bots.some((b) => b.id === bid)) return bid;
    }
    return s.bots.find((b) => b.homeSessionId === activeSessionId)?.id ?? null;
  });

  const overrides = useSessionStore((s) => s.shortcutOverrides);
  const hintFor = (commandId: string): string => {
    const a = resolveShortcut(commandId, overrides);
    return a ? ` (${acceleratorToDisplayString(a)})` : "";
  };

  const padLeftPx = isMac ? 78 : 10;
  // leftZone 与 UnifiedTabsBar 之间：gap-1 (4px) + mx-0.5 w-px (5px) + gap-1 (4px) = 13px
  const leftWingWidth =
    !isOverlayPage && !isBrowserMode && alignedCenterStartPx != null
      ? Math.max(isMac ? 110 : 140, alignedCenterStartPx - padLeftPx - 13)
      : null;

  // 仅 Logo 图标（省出 ~50px 宽度给顶部会话 Tab）
  const brandElement =
    !isOverlayPage && !isBrowserMode ? (
      <button
        type="button"
        onClick={onToggleLeft}
        className="flex shrink-0 items-center justify-center rounded-lg p-1 transition-colors hover:bg-surface-hover/75"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        title={
          (leftOpen ? t("layout.hideLeftPanel") : t("layout.showLeftPanel")) +
          hintFor("layout.toggle-left")
        }
        aria-label={leftOpen ? t("layout.hideLeftPanel") : t("layout.showLeftPanel")}
      >
        <BrandLogo size={22} />
      </button>
    ) : (
      <div className="flex shrink-0 items-center justify-center p-1">
        <BrandLogo size={22} />
      </div>
    );

  return (
    <div
      className="relative z-20 -mx-[3px] flex h-10 shrink-0 items-stretch overflow-hidden bg-surface-muted"
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      <div
        className={cn(
          "relative flex flex-1 items-center gap-1 overflow-hidden bg-surface-muted pl-2.5 pr-2",
          !isMac && "pr-[138px]",
          // 通栏顶栏始终从窗口最左侧开始，macOS 统一预留交通灯空间。
          isMac && "pl-[78px]",
        )}
      >
        {(isOverlayPage || isBrowserOverlay) && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-0 h-px bg-edge" />
        )}
        {isOverlayPage ? (
          <>
            {brandElement}
            <span className="mx-1 h-3.5 w-px shrink-0 bg-edge" aria-hidden />
            <button
              onClick={onBack}
              className={cn(
                "flex items-center gap-1.5 rounded px-1.5 py-1 text-xs font-medium",
                "text-content-muted transition-colors hover:bg-surface-hover hover:text-content",
              )}
              style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
              title={t("layout.backToWorkspace")}
            >
              <IconArrowLeft size={16} className="shrink-0" />
              {t("layout.backToWorkspace")}
            </button>
            <h2 className="px-1.5 text-sm font-semibold text-content">
              {isSchedPage ? t("layout.schedTasks") : t("layout.settings")}
            </h2>
          </>
        ) : (
          <>
            {/* 左侧：仅 Logo + 当前所处项目切换器（Bot 模式下替换为 Bot 身份切换器）+ 宽屏/浏览器覆盖层返回按钮（左栏展开时等宽对齐中栏左边界） */}
            <div
              className="flex shrink-0 items-center gap-1"
              style={leftWingWidth != null ? { width: leftWingWidth } : undefined}
            >
              {brandElement}
              {!isBrowserOverlay &&
                (activeBotId ? (
                  <BotTitlebarIdentityChip botId={activeBotId} aligned={leftWingWidth != null} />
                ) : (
                  <ActiveProjectChip aligned={leftWingWidth != null} />
                ))}
              {isBrowserMode && (
                <>
                  <span className="mx-0.5 h-3.5 w-px shrink-0 bg-edge" aria-hidden />
                  <button
                    onClick={() =>
                      widePanelOpen ? setWidePanelOpen(false) : setBrowserPanelOpen(false)
                    }
                    className={cn(
                      "flex items-center gap-1.5 rounded px-1.5 py-1 text-xs font-medium",
                      "text-content-muted transition-colors hover:bg-surface-hover hover:text-content",
                    )}
                    style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
                    title={
                      (widePanelOpen ? t("layout.exitWideMode") : t("layout.backToWorkbench")) +
                      hintFor(widePanelOpen ? "layout.toggle-wide-panel" : "layout.toggle-browser")
                    }
                  >
                    <IconArrowLeft size={16} className="shrink-0" />
                    {widePanelOpen ? t("layout.exitWideMode") : t("layout.backToWorkbench")}
                  </button>
                </>
              )}
            </div>

            {/* 中部：Bot 模式下仅显示当前 Bot 会话 Tab（同款 floating 样式）与右侧操作栏，隐藏所有普通会话 Tab；
                动态模式下仅显示当前打开的会话名称；项目模式下显示顶部通栏会话 Tab 栏 */}
            {!isBrowserOverlay ? (
              <>
                <span
                  className={cn(
                    "h-4 w-px shrink-0 bg-edge",
                    leftWingWidth != null ? "mx-0.5" : "mx-1",
                  )}
                  aria-hidden
                />
                {activeBotId && activeSessionId ? (
                  <BotTitlebarCenter botId={activeBotId} sessionId={activeSessionId} />
                ) : leftBarMode === "stream" ? (
                  <StreamActiveSessionBar />
                ) : (
                  <UnifiedTabsBar />
                )}
              </>
            ) : (
              <div className="flex-1" />
            )}

            {/* 右侧：搜索图标 + Worktree + Git + 合并回流 + 终端/右栏开关 */}
            <div className="flex shrink-0 items-center gap-1.5">
              {activeBotId && !isBrowserOverlay && (
                <span className="h-3.5 w-px shrink-0 bg-edge/65" aria-hidden />
              )}
              {!isBrowserOverlay && (
                <button
                  type="button"
                  onClick={() => setCommandPaletteOpen(true)}
                  className="flex shrink-0 items-center justify-center rounded-md p-1.5 text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                  style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
                  title={t("layout.searchPlaceholder") + hintFor("command.palette")}
                  aria-label={t("layout.searchPlaceholder")}
                >
                  <IconSearch size={16} className="shrink-0" />
                </button>
              )}

              <ActiveWorktreeChip />
              <ToolbarGitCommit />
              {!isBrowserOverlay && <WorktreeMergeToolbarButton />}

              {/* 编辑器 / 文件预览显示位置切换（中间独占 / 中间分屏 / 右侧边栏），非宽屏与非浏览器覆盖层下常驻 */}
              {!widePanelOpen && !isBrowserOverlay && (
                <EditorPlacementMenu variant="titlebar" />
              )}

              {/* 应用扩展管理入口 — 点击弹框打开应用扩展列表页 */}
              {isElectron && !isBrowserOverlay && <TitlebarPluginAppsButton />}

              {terminalPosition === "bottom" && !isBrowserOverlay && (
                <button
                  onClick={() => setBottomTerminalOpen(!bottomTerminalOpen)}
                  className={cn(
                    "flex shrink-0 items-center justify-center rounded-md p-1.5 transition-colors",
                    bottomTerminalOpen
                      ? "bg-accent/15 text-accent"
                      : "text-content-muted hover:bg-surface-hover hover:text-content",
                  )}
                  title={
                    (bottomTerminalOpen ? t("layout.hideTerminal") : t("layout.showTerminal")) +
                    hintFor("layout.toggle-bottom-terminal")
                  }
                  style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
                >
                  <IconTerminal2 size={16} className="shrink-0" />
                </button>
              )}

              {!isBrowserOverlay && (
                <button
                  onClick={onToggleRight}
                  className={cn(
                    "flex shrink-0 items-center justify-center rounded-md p-1.5 transition-colors",
                    rightOpen
                      ? "bg-accent/15 text-accent"
                      : "text-content-muted hover:bg-surface-hover hover:text-content",
                  )}
                  title={
                    (rightOpen ? t("layout.hideRightPanel") : t("layout.showRightPanel")) +
                    hintFor("layout.toggle-right")
                  }
                  style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
                >
                  <IconLayoutSidebarRightExpand
                    size={18}
                    className={cn(
                      "shrink-0 transition-transform",
                      !rightOpen && "scale-x-[-1]",
                    )}
                  />
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** 顶部工具栏「应用扩展」按钮 — 点击弹框打开应用扩展列表页；有待审批扩展时显示提示圆点。 */
function TitlebarPluginAppsButton() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const pendingCount = useSessionStore(
    (s) => s.pluginApps.filter((p) => p.needsReapproval && !p.error).length,
  );
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={cn(
          "relative flex shrink-0 items-center justify-center rounded-md p-1.5 transition-colors",
          open
            ? "bg-accent/15 text-accent"
            : "text-content-muted hover:bg-surface-hover hover:text-content",
        )}
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        title={t("settings.pluginApps.tabLabel")}
        aria-label={t("settings.pluginApps.tabLabel")}
      >
        <IconPuzzle size={16} className="shrink-0" />
        {pendingCount > 0 && (
          <span
            aria-hidden
            className="pointer-events-none absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-amber-500"
          />
        )}
      </button>
      <PluginAppsDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

function useActiveSession() {
  return useSessionStore((s) => {
    if (!s.activeSessionId) return null;
    const hit =
      s.sessions.find((x) => x.id === s.activeSessionId) ??
      findSession(
        s.sessionsByProject,
        s.pinnedSessions,
        s.streamSessions,
        s.activeSessionId,
        s.orchWorkersById,
      );
    if (hit) return hit;
    for (const list of Object.values(s.archivedSessionsByProject)) {
      const archived = list?.find((x) => x.id === s.activeSessionId);
      if (archived) return archived;
    }
    return null;
  });
}

/** 动态模式下顶部中央区域：不显示多会话 Tab 条，仅展示当前打开的会话名称与轻量运行态。 */
function StreamActiveSessionBar() {
  const { t } = useI18n();
  const activeSession = useActiveSession();
  const activeId = activeSession?.id ?? null;
  const isRunning = useSessionStore((s) => (activeId ? !!s.runningBySession[activeId] : false));
  const orchRunsBySession = useSessionStore((s) => s.orchRunsBySession);
  const orchAnchors = useMemo(() => orchRunningAnchors(orchRunsBySession), [orchRunsBySession]);
  const isOrchRunning = activeId != null && orchAnchors[activeId] != null;
  const hasBackground = useSessionStore((s) =>
    activeId ? backgroundActivityKey(s, activeId) !== "00" : false,
  );
  const hasPendingInput = useSessionStore((s) =>
    activeId ? s.pendingQuestionBySession[activeId] != null : false,
  );
  const editorFocused = useSessionStore(isCenterEditorFocused);

  if (!activeSession) {
    return <div className="h-full min-w-[44px] flex-1" aria-hidden />;
  }

  const { Icon: ProviderIcon, color: providerColor, label: providerLabel } = getProviderIcon(
    activeSession.providerId,
  );
  const title = activeSession.title?.trim() || t("layout.tabUnknownSession");
  const running = isRunning || isOrchRunning;

  const handleReturnToSession = () => {
    const st = useSessionStore.getState();
    if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
    if (st.leftPeekOpen) st.setLeftPeekOpen(false);
    if (st.rightPeekOpen) st.setRightPeekOpen(false);
    if (st.planTabActiveBySession[activeSession.id]) st.setPlanTabActive(activeSession.id, false);
    if (st.centerTabFocus !== "chat") st.setCenterTabFocus("chat");
    if (st.activeSessionId !== activeSession.id) {
      void st.selectSession(activeSession.id);
    }
  };

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden px-0.5">
      <button
        type="button"
        onClick={handleReturnToSession}
        className={cn(
          "inline-flex h-7 min-w-0 max-w-[520px] items-center gap-1.5 border text-left transition-all duration-200",
          editorFocused
            ? "session-return-capsule rounded-full border-accent/40 bg-accent/12 pl-2 pr-2.5 shadow-[0_0_0_1px_rgb(var(--accent)/0.08)] hover:border-accent/65 hover:bg-accent/20 hover:shadow-[0_2px_10px_rgb(var(--accent)/0.16)]"
            : "rounded-md border-transparent px-1.5 hover:bg-surface-hover/70",
        )}
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        title={editorFocused ? t("layout.backToChat") : title}
        aria-label={editorFocused ? t("layout.backToChat") : undefined}
      >
        {editorFocused && (
          <IconArrowBackUp
            size={13}
            stroke={2.2}
            className="session-return-arrow shrink-0 text-accent-strong dark:text-accent"
          />
        )}
        <span className="flex shrink-0 items-center" title={providerLabel || undefined}>
          <ProviderIcon size={13} className={cn("shrink-0", providerColor)} />
        </span>
        <span className="min-w-0 truncate text-xs font-medium text-content">{title}</span>
        {editorFocused && (
          <span className="shrink-0 rounded-full bg-accent/18 px-1.5 py-0.5 text-[10.5px] font-semibold leading-none text-accent-strong dark:text-accent">
            {t("layout.returnToChatPill")}
          </span>
        )}
      </button>
      {running ? (
        <span
          className="inline-flex shrink-0 items-center text-[#0369a1] dark:text-[#38bdf8]"
          title={t("layout.tabStatusRunning")}
          aria-label={t("layout.tabStatusRunning")}
        >
          <SpinnerIcon size={12} className="animate-spin" />
        </span>
      ) : hasPendingInput ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-[#b45309] dark:text-[#fbbf24]">
          <span className="h-1.5 w-1.5 rounded-full bg-[#d97706] dark:bg-[#f59e0b]" aria-hidden />
          <span>{t("layout.stream.statusInput")}</span>
        </span>
      ) : hasBackground ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-warning">
          <span className="h-1.5 w-1.5 rounded-full bg-warning/80" aria-hidden />
          <span>{t("layout.tabStatusBackground")}</span>
        </span>
      ) : null}
      <div className="h-full min-w-[44px] flex-1" aria-hidden />
    </div>
  );
}

/** 顶栏左侧「当前所处项目」快捷切换胶囊：
 *  随当前激活会话自动同步所属项目，点击弹出项目列表快捷切换。
 *  切换项目时优先复用/打开该项目会话，不清空用户已在其他项目打开的并行会话 Tab。 */
function ActiveProjectChip({ aligned = false }: { aligned?: boolean }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open, popupRef);

  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const openTabs = useSessionStore((s) => s.openTabs);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const streamSessions = useSessionStore((s) => s.streamSessions);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);

  const activeSession = useActiveSession();

  const activeProjects = useMemo(
    () => projects.filter((p) => !p.archived),
    [projects],
  );
  const targetProjectId = activeSession?.projectId ?? activeProjectId;
  const currentProject = useMemo(
    () =>
      (targetProjectId ? projects.find((p) => p.id === targetProjectId) : null) ??
      activeProjects[0] ??
      null,
    [targetProjectId, projects, activeProjects],
  );

  // 统计每个项目当前在顶部 Tab 栏已打开的会话数量
  const openCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const id of openTabs) {
      const sess = findSession(
        sessionsByProject,
        pinnedSessions,
        streamSessions,
        id,
        orchWorkersById,
      );
      if (sess?.projectId) {
        map.set(sess.projectId, (map.get(sess.projectId) ?? 0) + 1);
      }
    }
    return map;
  }, [openTabs, sessionsByProject, pinnedSessions, streamSessions, orchWorkersById]);

  const handleSelectProject = (projectId: string) => {
    const st = useSessionStore.getState();
    if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
    if (st.leftPeekOpen) st.setLeftPeekOpen(false);
    if (st.rightPeekOpen) st.setRightPeekOpen(false);
    if (!st.expandedProjects[projectId]) {
      void st.toggleProjectExpanded(projectId);
    }

    // 1) 若顶部 Tab 栏里已有该项目的会话，直接切过去（保留其他项目并行 Tab）
    const existingTabId = st.openTabs.find((id) => {
      const sess = findSession(
        st.sessionsByProject,
        st.pinnedSessions,
        st.streamSessions,
        id,
        st.orchWorkersById,
      );
      return sess?.projectId === projectId;
    });
    if (existingTabId) {
      if (st.planTabActiveBySession[existingTabId]) {
        st.setPlanTabActive(existingTabId, false);
      }
      if (st.centerTabFocus !== "chat") st.setCenterTabFocus("chat");
      void st.selectSession(existingTabId);
      return;
    }

    // 2) 否则优先打开该项目最近一条未归档会话（仍保留已有 Tab）
    const latest =
      (st.sessionsByProject[projectId] ?? []).find((s) => !s.archived && s.kind !== "automation") ??
      st.pinnedSessions.find(
        (s) => s.projectId === projectId && !s.archived && s.kind !== "automation",
      );
    if (latest) {
      void st.openTab(latest.id);
      return;
    }

    // 3) 若该项目尚无会话，回退到标准项目切换
    void st.selectProject(projectId);
  };

  if (!currentProject && activeProjects.length === 0) return null;

  return (
    <>
      <span className="shrink-0 select-none text-[13px] text-content-subtle/45" aria-hidden>
        /
      </span>
      <Menu.Root open={open} onOpenChange={setOpen}>
        <Menu.Trigger
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          title={
            currentProject
              ? `${currentProject.name} (${currentProject.path}) · ${t("layout.switchProject")}`
              : t("layout.switchProject")
          }
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-lg border px-2 text-xs font-medium text-content transition-all focus:outline-none",
            aligned ? "min-w-0 flex-1 max-w-[220px]" : "w-[172px] shrink-0",
            open
              ? "border-edge bg-surface shadow-sm"
              : "border-transparent bg-surface/55 hover:border-edge hover:bg-surface hover:shadow-sm",
          )}
        >
          {currentProject && (
            <ProjectAvatar
              name={currentProject.name}
              color={projectDisplayColor(currentProject, projectColors)}
            />
          )}
          <span className="min-w-0 flex-1 truncate text-left">
            {currentProject ? currentProject.name : t("layout.switchProject")}
          </span>
          <IconChevronDown
            size={12}
            className={cn(
              "shrink-0 text-content-subtle transition-transform duration-150",
              open && "rotate-180",
            )}
          />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="bottom" align="start" sideOffset={6} className="z-[60]">
            <Menu.Popup
              ref={popupRef}
              className="flex w-[276px] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl outline-none"
            >
              <div className="flex items-center justify-between border-b border-edge/70 px-3 py-2 text-[10.5px] font-medium text-content-subtle">
                <span>{t("layout.switchProject")}</span>
                <span className="tabular-nums">
                  {t("layout.projectCount", { n: activeProjects.length })}
                </span>
              </div>
              <div className="max-h-[min(60vh,300px)] overflow-y-auto p-1">
                {activeProjects.map((p) => {
                  const isSelected = p.id === currentProject?.id;
                  const openCount = openCountByProject.get(p.id) ?? 0;
                  return (
                    <Menu.Item
                      key={p.id}
                      onClick={() => handleSelectProject(p.id)}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs outline-none select-none",
                        "data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                        isSelected
                          ? "bg-accent/10 font-medium text-accent-strong dark:text-accent"
                          : "text-content-muted",
                      )}
                    >
                      <ProjectAvatar
                        name={p.name}
                        color={projectDisplayColor(p, projectColors)}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate">{p.name}</span>
                          {openCount > 0 && (
                            <span className="shrink-0 text-[10px] font-normal tabular-nums text-content-subtle">
                              {t("layout.projectOpenSessions", { n: openCount })}
                            </span>
                          )}
                        </div>
                        <div className="truncate text-[10px] font-normal text-content-subtle">
                          {p.path}
                        </div>
                      </div>
                      {isSelected && <IconCheck size={13} className="shrink-0 text-accent" />}
                    </Menu.Item>
                  );
                })}
              </div>
              <div className="border-t border-edge/70 p-1">
                <Menu.Item
                  onClick={() => void useSessionStore.getState().addProjectFromFolder()}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-accent outline-none select-none data-[highlighted]:bg-surface-muted"
                >
                  <IconFolderPlus size={13} className="shrink-0" />
                  <span className="truncate">{t("layout.addProject")}</span>
                </Menu.Item>
              </div>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </>
  );
}

/** Active-session worktree chip: fork icon + the worktree's display name. */
function ActiveWorktreeChip() {
  const worktreePath = useSessionStore((s) => {
    if (!s.activeSessionId) return null;
    const sess =
      s.sessions.find((x) => x.id === s.activeSessionId) ??
      s.pinnedSessions.find((x) => x.id === s.activeSessionId) ??
      s.orchWorkersById[s.activeSessionId];
    if (sess) return sess.worktreePath ?? null;
    for (const list of Object.values(s.sessionsByProject)) {
      const hit = list?.find((x) => x.id === s.activeSessionId);
      if (hit) return hit.worktreePath ?? null;
    }
    return null;
  });
  const worktreeNames = useSessionStore((s) => s.worktreeNames);
  if (!worktreePath) return null;
  return (
    <div
      className="flex min-w-0 max-w-[160px] shrink-0 items-center gap-1 px-1 text-xs text-content-subtle"
      title={worktreePath}
    >
      <IconGitFork size={13} className="shrink-0" />
      <span className="truncate">{worktreeDisplayName(worktreePath, worktreeNames)}</span>
    </div>
  );
}
