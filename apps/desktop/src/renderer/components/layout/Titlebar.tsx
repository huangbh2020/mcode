import { useEffect, useMemo, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { isElectron, isMac } from "@renderer/lib/platform.js";
import {
  IconArrowBackUp,
  IconArrowLeft,
  IconBolt,
  IconGitFork,
  IconInbox,
  IconLayoutSidebarRightExpand,
  IconListTree,
  IconPlus,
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
import { findSession } from "@renderer/components/layout/SessionTabs.js";
import { UnifiedTabsBar } from "@renderer/components/layout/UnifiedTabsBar.js";
import { worktreeDisplayName } from "@renderer/lib/worktree.js";
import { ToolbarGitCommit } from "@renderer/components/layout/ToolbarGitCommit.js";
import { WorktreeMergeToolbarButton } from "@renderer/components/chat/WorktreeMergeBack.js";
import { BrandLogo } from "@renderer/components/layout/BrandLogo.js";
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

/** 左侧贯穿块顶部栏（h-10 / 40px，bg-surface）：
 *  承载 BrandLogo（点击折叠/展开左栏）+「动态(含计数) / 项目」分段切换与「+」添加项目按钮。
 *  macOS 交通灯空间直接预留在此处左上角。 */
export function LeftSidebarHeader({
  leftOpen,
  reserveTrafficLights = isMac,
  onToggleLeft,
}: {
  leftOpen: boolean;
  /** macOS 左上角系统红黄绿按钮占位（78px）。 */
  reserveTrafficLights?: boolean;
  onToggleLeft?: () => void;
}) {
  const { t } = useI18n();
  const overrides = useSessionStore((s) => s.shortcutOverrides);
  const hintFor = (commandId: string): string => {
    const a = resolveShortcut(commandId, overrides);
    return a ? ` (${acceleratorToDisplayString(a)})` : "";
  };

  return (
    <div
      className={cn(
        "flex h-10 shrink-0 items-center gap-1.5 overflow-hidden border-b border-edge bg-surface px-2",
        reserveTrafficLights && "pl-[78px]",
      )}
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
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
      <TitlebarLeftBarSwitcher aligned />
    </div>
  );
}

/** 右侧边栏顶部栏（h-10 / 40px，bg-surface）：
 *  承接插件、底部终端、隐藏/显示右面板三个工具按钮，并与左侧/中间顶部栏严格齐平。
 *  Windows/Linux 右上角预留原生三键（138px）；macOS 右栏最大化时左上角预留交通灯（78px）。 */
export function RightPanelHeader({
  rightOpen,
  reserveWindowControls = false,
  reserveTrafficLights = false,
  onToggleRight,
}: {
  rightOpen: boolean;
  reserveWindowControls?: boolean;
  reserveTrafficLights?: boolean;
  onToggleRight?: () => void;
}) {
  const { t } = useI18n();
  const terminalPosition = useSessionStore((s) => s.terminalPosition);
  const bottomTerminalOpen = useSessionStore((s) => s.bottomTerminalOpen);
  const setBottomTerminalOpen = useSessionStore((s) => s.setBottomTerminalOpen);

  const overrides = useSessionStore((s) => s.shortcutOverrides);
  const hintFor = (commandId: string): string => {
    const a = resolveShortcut(commandId, overrides);
    return a ? ` (${acceleratorToDisplayString(a)})` : "";
  };

  return (
    <div
      className={cn(
        "relative z-20 flex h-10 shrink-0 items-center justify-end gap-1 border-b border-edge bg-surface px-2",
        reserveTrafficLights && "pl-[78px]",
        reserveWindowControls && "pr-[138px]",
      )}
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      {isElectron && <TitlebarPluginAppsButton />}

      {terminalPosition === "bottom" && (
        <button
          type="button"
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

      <button
        type="button"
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
          className={cn("shrink-0 transition-transform", !rightOpen && "scale-x-[-1]")}
        />
      </button>
    </div>
  );
}

/** 合并后的中间 + 右侧顶部工具栏（方案 A：独立圆角卡片 h-10 / 40px，bg-surface）：
 *  与左侧栏头部严格等高齐平，消除中/右顶栏之间的竖向缝隙与双圆角断点；
 *  下方聊天主区域与右侧边栏各自保持独立 rounded-xl 圆角卡片。
 *  左栏收起或宽屏/右栏最大化时自动承接 BrandLogo / macOS 交通灯占位；
 *  右栏展开/收起/抽屉态下均常驻插件、底部终端、显示/隐藏右栏按钮，并统一预留 Windows/Linux 原生三键空间。 */
export function ChatTopbar({
  leftOpen,
  rightOpen,
  showRightTools = true,
  reserveWindowControls = false,
  reserveTrafficLights = false,
  onToggleLeft,
  onToggleRight,
}: {
  leftOpen: boolean;
  rightOpen: boolean;
  /** 是否在顶栏右侧展示插件/终端/显示右栏按钮（合并顶栏下默认常驻）。 */
  showRightTools?: boolean;
  /** Windows/Linux 右上角原生最小化/最大化/关闭按钮占位（138px）。 */
  reserveWindowControls?: boolean;
  /** macOS 左上角系统红黄绿按钮占位（78px，左栏收起/宽屏/右栏最大化时由合体顶栏承接）。 */
  reserveTrafficLights?: boolean;
  onToggleLeft?: () => void;
  onToggleRight?: () => void;
}) {
  const { t } = useI18n();
  const widePanelOpen = useSessionStore((s) => s.widePanelOpen);
  const setWidePanelOpen = useSessionStore((s) => s.setWidePanelOpen);
  const terminalPosition = useSessionStore((s) => s.terminalPosition);
  const bottomTerminalOpen = useSessionStore((s) => s.bottomTerminalOpen);
  const setBottomTerminalOpen = useSessionStore((s) => s.setBottomTerminalOpen);
  const setCommandPaletteOpen = useSessionStore((s) => s.setCommandPaletteOpen);
  const leftBarMode = useSessionStore((s) => s.leftBarMode);

  const overrides = useSessionStore((s) => s.shortcutOverrides);
  const hintFor = (commandId: string): string => {
    const a = resolveShortcut(commandId, overrides);
    return a ? ` (${acceleratorToDisplayString(a)})` : "";
  };

  const showLeftRestore = !leftOpen || widePanelOpen;
  const showWindowControls = reserveWindowControls && isElectron;

  return (
    <div
      className={cn(
        "relative z-20 flex h-10 shrink-0 items-center gap-1 overflow-hidden rounded-xl border border-edge bg-surface pl-2",
        showWindowControls ? "pr-0" : "pr-2",
        reserveWindowControls && !isElectron && "pr-[138px]",
        reserveTrafficLights && "pl-[78px]",
      )}
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      {showLeftRestore && !widePanelOpen && (
        <button
          type="button"
          onClick={onToggleLeft}
          className="flex shrink-0 items-center justify-center rounded-lg p-1 transition-colors hover:bg-surface-hover/75"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          title={t("layout.showLeftPanel") + hintFor("layout.toggle-left")}
          aria-label={t("layout.showLeftPanel")}
        >
          <BrandLogo size={22} />
        </button>
      )}
      {widePanelOpen && (
        <>
          <div className="flex shrink-0 items-center justify-center p-1">
            <BrandLogo size={22} />
          </div>
          <span className="mx-0.5 h-3.5 w-px shrink-0 bg-edge" aria-hidden />
          <button
            type="button"
            onClick={() => setWidePanelOpen(false)}
            className={cn(
              "flex shrink-0 items-center gap-1.5 rounded px-1.5 py-1 text-xs font-medium",
              "text-content-muted transition-colors hover:bg-surface-hover hover:text-content",
            )}
            style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
            title={t("layout.exitWideMode") + hintFor("layout.toggle-wide-panel")}
          >
            <IconArrowLeft size={16} className="shrink-0" />
            {t("layout.exitWideMode")}
          </button>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-edge" aria-hidden />
        </>
      )}

      {leftBarMode === "stream" ? <StreamActiveSessionBar /> : <UnifiedTabsBar />}

      <div className="flex shrink-0 items-center gap-1">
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

        <ActiveWorktreeChip />
        <ToolbarGitCommit />
        <WorktreeMergeToolbarButton />

        {!widePanelOpen && <EditorPlacementMenu variant="titlebar" />}

        {showRightTools && (
          <>
            {isElectron && <TitlebarPluginAppsButton />}

            {terminalPosition === "bottom" && (
              <button
                type="button"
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

            <button
              type="button"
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
                className={cn("shrink-0 transition-transform", !rightOpen && "scale-x-[-1]")}
              />
            </button>
          </>
        )}
      </div>
      {showWindowControls && <WindowControls />}
    </div>
  );
}

/** Custom Windows/Linux window-control buttons rendered INSIDE the rounded
 *  topbar card so all four corners keep true rounded-xl clipping and a
 *  continuous border with zero native overlay rectangle cutting over them. */
function WindowControls() {
  const { t } = useI18n();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let alive = true;
    void window.api.app.windowIsMaximized().then((v) => {
      if (alive) setMaximized(v);
    }).catch(() => {});
    const off = window.api.on.windowMaximizedChanged((msg) => {
      setMaximized(msg.maximized);
    });
    return () => {
      alive = false;
      off();
    };
  }, []);

  const handleToggleMaximize = () => {
    void window.api.app.windowToggleMaximize().then((v) => {
      setMaximized(v);
    }).catch(() => {});
  };

  return (
    <div
      className="ml-1 flex h-full shrink-0 items-stretch"
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
    >
      <button
        type="button"
        onClick={() => void window.api.app.windowMinimize()}
        className="flex w-[42px] items-center justify-center text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
        title={t("layout.window.minimize")}
        aria-label={t("layout.window.minimize")}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M1 5h8" stroke="currentColor" strokeWidth="1.15" />
        </svg>
      </button>
      <button
        type="button"
        onClick={handleToggleMaximize}
        className="flex w-[42px] items-center justify-center text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
        title={maximized ? t("layout.window.restore") : t("layout.window.maximize")}
        aria-label={maximized ? t("layout.window.restore") : t("layout.window.maximize")}
      >
        {maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden>
            <path d="M2.5 3.2H7.2V8.1H2.5V3.2Z" stroke="currentColor" strokeWidth="1.1" />
            <path d="M3.8 3.2V1.9H8.5V6.8H7.2" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden>
            <rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" strokeWidth="1.1" />
          </svg>
        )}
      </button>
      <button
        type="button"
        onClick={() => void window.api.app.windowClose()}
        className="flex w-[42px] items-center justify-center text-content-subtle transition-colors hover:bg-[#c42b1c] hover:text-white"
        title={t("layout.window.close")}
        aria-label={t("layout.window.close")}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.15" />
        </svg>
      </button>
    </div>
  );
}

/** 覆盖层页面顶栏（设置 / 定时任务 / 浏览器全屏覆盖层复用），背景使用 bg-surface
 *  以与 Windows 原生三键 overlay 颜色无缝衔接。 */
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

  const overrides = useSessionStore((s) => s.shortcutOverrides);
  const hintFor = (commandId: string): string => {
    const a = resolveShortcut(commandId, overrides);
    return a ? ` (${acceleratorToDisplayString(a)})` : "";
  };

  const padLeftPx = isMac ? 78 : 10;
  // leftZone 与中部区域之间：gap-1 (4px) + mx-0.5 w-px (5px) + gap-1 (4px) = 13px
  // 下限确保容纳 BrandLogo (30px) + 「动态(含计数)/项目」切换栏 + 「+」按钮 (28px)，避免拖窄左栏时挤爆。
  const leftWingWidth =
    !isOverlayPage && !isBrowserMode && alignedCenterStartPx != null
      ? Math.max(isMac ? 190 : 212, alignedCenterStartPx - padLeftPx - 13)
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
      className={cn(
        "relative z-20 flex h-10 shrink-0 items-stretch overflow-hidden bg-surface",
        (isOverlayPage || isBrowserOverlay) && "border-b border-edge",
      )}
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      <div
        className={cn(
          "relative flex flex-1 items-center gap-1 overflow-hidden bg-surface pl-2.5",
          !isMac && isElectron ? "pr-0" : "pr-2",
          // 通栏顶栏始终从窗口最左侧开始，macOS 统一预留交通灯空间。
          isMac && "pl-[78px]",
        )}
      >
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
            {/* 左侧：Logo + 「动态(含计数)/项目」切换栏与添加项目入口 + 宽屏/浏览器覆盖层返回按钮（左栏展开时等宽对齐中栏左边界） */}
            <div
              className="flex shrink-0 items-center gap-1"
              style={leftWingWidth != null ? { width: leftWingWidth } : undefined}
            >
              {brandElement}
              {!isBrowserOverlay && <TitlebarLeftBarSwitcher aligned={leftWingWidth != null} />}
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

            {/* 中部：动态模式下仅显示当前打开的会话名称；项目模式下显示顶部通栏会话 Tab 栏（Bot 会话与普通会话一致以 Tab 呈现） */}
            {!isBrowserOverlay ? (
              <>
                <span
                  className={cn(
                    "h-4 w-px shrink-0 bg-edge",
                    leftWingWidth != null ? "mx-0.5" : "mx-1",
                  )}
                  aria-hidden
                />
                {leftBarMode === "stream" ? <StreamActiveSessionBar /> : <UnifiedTabsBar />}
              </>
            ) : (
              <div className="flex-1" />
            )}

            {/* 右侧：搜索图标 + Worktree + Git + 合并回流 + 终端/右栏开关 */}
            <div className="flex shrink-0 items-center gap-1.5">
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
      {!isMac && isElectron && <WindowControls />}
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

/** 顶栏左侧「动态(含计数) / 项目」分段切换栏 + 「+」添加项目按钮（严守 h-7，不撑高 40px 顶栏）。 */
function TitlebarLeftBarSwitcher({ aligned = false }: { aligned?: boolean }) {
  const { t } = useI18n();
  const mode = useSessionStore((s) => s.leftBarMode);
  const setLeftBarMode = useSessionStore((s) => s.setLeftBarMode);
  const addProject = useSessionStore((s) => s.addProjectFromFolder);
  const openTabCount = useSessionStore((s) => s.openTabs.length);
  // Primitive count selector (Zustand stability rule): surfaces pending
  // approvals right on the 动态 tab even while the user is in the 项目 tree.
  const pendingApprovalCount = useSessionStore((s) => {
    const ids = new Set<string>();
    for (const ap of s.pendingApprovals) ids.add(ap.sessionId);
    for (const sid of Object.keys(s.pendingPlanApprovalBySession)) ids.add(sid);
    for (const sid of Object.keys(s.pendingQuestionBySession)) ids.add(sid);
    return ids.size;
  });

  return (
    <div
      className={cn(
        "flex items-center gap-1 overflow-hidden",
        aligned ? "min-w-0 flex-1" : "shrink-0",
      )}
    >
      <div
        role="tablist"
        aria-label={t("layout.projectViewMode")}
        className={cn(
          "flex h-7 items-center rounded-lg border border-edge/60 bg-surface-hover/55 p-[2px] text-[12px]",
          aligned ? "min-w-0 max-w-[204px] flex-1" : "shrink-0",
        )}
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === "stream"}
          onClick={() => void setLeftBarMode("stream")}
          title={t("layout.stream.switchToStream")}
          className={cn(
            "flex h-full min-w-0 items-center justify-center gap-1 rounded-[5px] px-2 font-medium whitespace-nowrap transition-all",
            aligned && "flex-1",
            mode === "stream"
              ? "bg-surface text-content shadow-xs"
              : "text-content-subtle hover:text-content",
          )}
        >
          <IconInbox size={13} className="shrink-0" />
          <span className="truncate">{t("layout.sidebar.tabStream")}</span>
          {pendingApprovalCount > 0 ? (
            <span
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[#d97706] px-1.5 text-[10px] font-bold leading-[1.4] tabular-nums text-white dark:bg-[#f59e0b] dark:text-[#111318]"
              title={t("layout.stream.summaryApproval", { n: pendingApprovalCount })}
            >
              <IconBolt size={9} className="shrink-0" />
              {pendingApprovalCount}
            </span>
          ) : (
            openTabCount > 0 && (
              <span
                className={cn(
                  "shrink-0 rounded-full px-1.5 text-[10px] leading-[1.4] tabular-nums",
                  mode === "stream"
                    ? "bg-accent/12 text-accent"
                    : "bg-surface-muted/80 text-content-subtle",
                )}
              >
                {openTabCount}
              </span>
            )
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "tree"}
          onClick={() => void setLeftBarMode("tree")}
          title={t("layout.stream.switchToTree")}
          className={cn(
            "flex h-full min-w-0 items-center justify-center gap-1 rounded-[5px] px-2 font-medium whitespace-nowrap transition-all",
            aligned && "flex-1",
            mode === "tree"
              ? "bg-surface text-content shadow-xs"
              : "text-content-subtle hover:text-content",
          )}
        >
          <IconListTree size={13} className="shrink-0" />
          <span className="truncate">{t("layout.projects")}</span>
        </button>
      </div>
      <button
        type="button"
        onClick={() => void addProject()}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        title={t("layout.addProject")}
        aria-label={t("layout.addProject")}
      >
        <IconPlus size={14} className="shrink-0" />
      </button>
    </div>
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
