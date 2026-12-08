import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { cn } from "@renderer/lib/cn.js";
import { IconX, SpinnerIcon } from "@renderer/lib/icons.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { getSessionDragPayload, isSessionDrag } from "@renderer/lib/sessionDrag.js";
import { ThreePaneLayout } from "./components/layout/ThreePaneLayout.js";
import { Divider } from "./components/layout/Divider.js";
import { Titlebar } from "./components/layout/Titlebar.js";
import {
  FloatingSessionCapsule,
  FloatingSessionHeader,
  type FloatingPanelRect,
} from "./components/layout/FloatingSessionCapsule.js";
import { EditorPlacementMenu } from "./components/layout/EditorPlacementMenu.js";
import { CenterFileSubbar } from "./components/layout/UnifiedTabsBar.js";
import { LeftBar } from "./components/layout/LeftBar.js";
import { StreamSidebar } from "./components/layout/StreamSidebar.js";
import {
  LeftEdgePeekTrigger,
  RightEdgePeekTrigger,
  PeekScrim,
  usePeekAutoClose,
  AUTO_PEEK_IDLE_MS,
} from "./components/layout/LeftPanelPeek.js";
import { ChatPane } from "./components/chat/ChatPane.js";
import { RightPanel } from "./components/layout/RightPanel.js";
import { ModelConfigPrompt } from "./components/chat/ModelConfigPrompt.js";
import { RuntimeUpdatePrompt } from "./components/settings/RuntimeUpdatePrompt.js";
import { Toaster } from "./components/layout/Toaster.js";
import { UpdateNotification } from "./components/layout/UpdateNotification.js";
import { VoiceListeningOverlay } from "./components/layout/VoiceListeningOverlay.js";
import { DesktopControlBanner } from "./components/layout/DesktopControlBanner.js";
import { QuitConfirmDialog } from "./components/layout/QuitConfirmDialog.js";

// Non-initial views, modals, and terminal surfaces — lazy-loaded so the
// main window leaves its Suspense spinner as fast as possible.
const TerminalSessionPane = lazy(() =>
  import("./components/chat/TerminalSessionPane.js").then((m) => ({ default: m.TerminalSessionPane })),
);
const BottomTerminalBar = lazy(() =>
  import("./components/layout/BottomTerminalBar.js").then((m) => ({ default: m.BottomTerminalBar })),
);
const SettingsPage = lazy(() =>
  import("./components/settings/SettingsPage.js").then((m) => ({ default: m.SettingsPage })),
);
const SchedPage = lazy(() =>
  import("./components/automation/SchedPage.js").then((m) => ({ default: m.SchedPage })),
);
const CommandPalette = lazy(() =>
  import("./components/layout/CommandPalette.js").then((m) => ({ default: m.CommandPalette })),
);
const SearchDialog = lazy(() =>
  import("./components/ide/SearchDialog.js").then((m) => ({ default: m.SearchDialog })),
);
const BrowserPanel = lazy(() =>
  import("./components/browser/BrowserPanel.js").then((m) => ({ default: m.BrowserPanel })),
);
import { useClaudeEvents } from "./hooks/useClaudeEvents.js";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts.js";
import { useMouseGestures } from "./hooks/useMouseGestures.js";
import { useSuppressBrowserView } from "./hooks/useSuppressBrowserView.js";
import { useSessionStore, selectSessionKind, browserContainerActive, splitColumnsForWidth, resolveProjectIdByPath } from "./stores/sessionStore.js";
import type {
  BrowserConsoleErrorPayload,
  BrowserDevicePreset,
  BrowserLoadFailedPayload,
} from "@contracts/ipc";
import { api } from "./lib/api.js";
import { useTheme } from "./lib/theme.js";
import { useChatAppearance, useRightPanelAppearance, useThemeStyle } from "./lib/appearance.js";
import { useI18n } from "./lib/i18n/index.js";
import { startPortalPopupWatcher } from "./lib/browserPortalWatcher.js";
import { OpenTabsBar } from "./components/ide/OpenTabsBar.js";

// Lazy-load the Monaco-backed editor, diff dialog and plan viewer so the large
// monaco-editor library (and its web workers) stay out of the initial renderer
// chunk. PlanViewer statically imports monacoSetup.ts (the worker bootstrap),
// so an eager import here would pull all of Monaco into the first-paint
// critical path — exactly the slowness lazy-loading FileEditor was meant to
// avoid. All three are only needed once the user opens a file, a diff dialog
// or the plan tab — well after first paint. Vite splits them into separate
// chunks automatically.
const FileEditor = lazy(() =>
  import("./components/ide/FileEditor.js").then((m) => ({ default: m.FileEditor })),
);
const GitDiffDialog = lazy(() =>
  import("./components/ide/GitDiffDialog.js").then((m) => ({ default: m.GitDiffDialog })),
);
const PlanViewer = lazy(() =>
  import("./components/chat/PlanViewer.js").then((m) => ({ default: m.PlanViewer })),
);

/** Two-frame transition arming for a hover-peek drawer, shared by the left
 *  and right drawers. Entering drawer mode re-parents the aside in a single
 *  commit, and a live transform transition would replay a stale slide across
 *  the window — the first frame must park the panel off-canvas with
 *  transitions disabled, then arm.
 *
 *  Two frames, not one: a single rAF still fires BEFORE the first paint, so
 *  arming would coalesce with the park into one style change and the
 *  transform would glide none → ±100% across the window (visible when a
 *  fullscreen page closes back onto a closed-sidebar workspace). Frame 1
 *  paints the parked state; frame 2 arms the transitions. Exiting drawer
 *  mode disarms and resets the side's peek flag (a drawer that no longer
 *  exists must never stay "open"). */
function usePeekDrawerArmed(drawer: boolean, resetPeek: (open: boolean) => void) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!drawer) {
      setArmed(false);
      resetPeek(false);
      return;
    }
    let id2 = 0;
    const id1 = requestAnimationFrame(() => {
      id2 = requestAnimationFrame(() => setArmed(true));
    });
    return () => {
      cancelAnimationFrame(id1);
      cancelAnimationFrame(id2);
    };
  }, [drawer, resetPeek]);
  return armed;
}

export function App() {
  // Subscribe to the claude event stream for the app's whole lifetime.
  useClaudeEvents();
  // Global portal-popup watcher: classifies any portaled popup by ARIA role
  // (base-ui sets role="menu"/"listbox"/"dialog") and registers occluders so
  // the embedded browser's OS-level view can't swallow popups nobody wired
  // with useSuppressBrowserView (ConfirmDialog family, context menus, select
  // dropdowns, future components). See lib/browserPortalWatcher.ts.
  useEffect(() => {
    startPortalPopupWatcher();
  }, []);
  // When an agent browser tool opens/reuses a view, adopt it into the
  // renderer's tab list so BrowserPanel's show/hide/bounds logic manages it.
  // Subscribed globally (BrowserPanel's own subscription only runs while a
  // container is active) so adoption happens even if the right panel is
  // currently on files/git.
  //
  // The panel is NOT switched: an agent browsing in the background must not
  // yank the user away from what they're reading. Instead the rail's browser
  // icon shows a pulsing attention dot (store's agentBrowsingIds, cleared
  // when the browser becomes visible) — the user clicks over when they want
  // to watch. The agent's tools don't need the view visible: hidden views
  // take the offscreen/CDP fallback paths in BrowserManager.
  //
  // Fullscreen overlay is untouched too — if it's up the user is already
  // watching the browser, so only the adoption is needed (markAgentBrowsing
  // no-ops via browserContainerActive).
  //
  // Also a fallback consumer for "tabOpened" (page-initiated window.open,
  // e.g. an agent click on a target=_blank link in a hidden view):
  // BrowserPanel handles that event itself whenever a container is active,
  // but with the panel never force-mounted anymore an unwatched popup would
  // otherwise be orphaned — its view lives in main with no tab in the
  // renderer's strip, unreachable until restart. Adopt it + raise the dot.
  //
  // The device toolbar is auto-opened so the requested emulation takes effect
  // (collapsed = full-width desktop, ignoring the agent's device).
  useEffect(() => {
    const off = api.on.browserEvent((msg) => {
      const st = useSessionStore.getState();
      if (msg.type === "agentOpened") {
        const p =
          (msg.payload as {
            url?: string;
            title?: string;
            loading?: boolean;
            device?: BrowserDevicePreset;
            projectPath?: string;
          }) ?? {};
        st.markAgentBrowsing(msg.browserId, p.projectPath);
        const createdNew = st.adoptAgentBrowserTab(msg.browserId, p);
        const targetPid =
          (p.projectPath ? resolveProjectIdByPath(st.projects, p.projectPath) : null) ??
          st.activeProjectId;
        // Only auto-open the device toolbar for a brand-new agent tab in the
        // currently active project, so background project browsing never mutates
        // the user's current view toolbar state.
        if (createdNew && targetPid === st.activeProjectId && p.device && p.device !== "desktop") {
          st.setBrowserDeviceToolbarOpen(true);
        }
        return;
      }
      if (msg.type === "tabOpened") {
        if (browserContainerActive(st)) return; // active container consumes it
        const p = (msg.payload as { url?: string; title?: string; projectPath?: string }) ?? {};
        st.markAgentBrowsing(msg.browserId, p.projectPath);
        st.adoptAgentBrowserTab(msg.browserId, { ...p, loading: true });
        return;
      }
      // Keep store-backed tab metadata in sync globally so background
      // navigations (e.g. agent browsing while the right panel is on files/git
      // or before BrowserPanel commits a newly adopted tab) never leave a live
      // view stuck with url="" and hidden behind BrowserStartPage.
      if (msg.type === "navigation") {
        const p =
          (msg.payload as {
            url?: string;
            title?: string;
            canGoBack?: boolean;
            canGoForward?: boolean;
          }) ?? {};
        st.patchBrowserTab(msg.browserId, {
          ...(typeof p.url === "string" ? { url: p.url } : {}),
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(typeof p.canGoBack === "boolean" ? { canGoBack: p.canGoBack } : {}),
          ...(typeof p.canGoForward === "boolean" ? { canGoForward: p.canGoForward } : {}),
          loadError: null,
          crashed: false,
        });
      } else if (msg.type === "loading") {
        const p = (msg.payload as { isLoading?: boolean }) ?? {};
        if (typeof p.isLoading === "boolean") {
          st.patchBrowserTab(msg.browserId, { loading: p.isLoading });
        }
      } else if (msg.type === "favicon") {
        const p = (msg.payload as { favicon?: string }) ?? {};
        if (typeof p.favicon === "string") {
          st.patchBrowserTab(msg.browserId, { favicon: p.favicon });
        }
      } else if (msg.type === "loadFailed") {
        const p = msg.payload as BrowserLoadFailedPayload;
        if (p && typeof p.errorCode === "number") {
          st.patchBrowserTab(msg.browserId, { loading: false, loadError: p });
        }
      } else if (msg.type === "crashed") {
        st.patchBrowserTab(msg.browserId, { loading: false, pickMode: false, crashed: true });
      } else if (msg.type === "pickExited") {
        st.patchBrowserTab(msg.browserId, { pickMode: false });
      } else if (msg.type === "consoleError") {
        const p = msg.payload as BrowserConsoleErrorPayload;
        if (p && typeof p.message === "string") {
          st.appendBrowserConsoleError(msg.browserId, p);
        }
      } else if (msg.type === "zoomChanged") {
        const p = (msg.payload as { factor?: number }) ?? {};
        if (typeof p.factor === "number") {
          st.patchBrowserTab(msg.browserId, { zoomFactor: p.factor });
        }
      }
    });
    return off;
  }, []);
  // Global keyboard shortcuts (Cmd+K palette, Cmd+B sidebar, etc.). Mounts a
  // single capture-phase window listener; rebinding in settings re-subscribes.
  useGlobalShortcuts();
  // Global mouse gestures (hold right button + drag). Same listener pattern;
  // detached entirely while disabled in settings.
  useMouseGestures();
  // Apply + keep in sync the color scheme (.dark on <html>).
  useTheme();
  // Apply + keep in sync the chat appearance CSS vars (--chat-font-size,
  // --user-bubble) from the user-configurable settings.
  useChatAppearance();
  // Apply + keep in sync the global side-panel + settings font-size CSS var
  // (--right-panel-font-size) for the left bar, right files/git/terminal
  // panels, and the settings page.
  useRightPanelAppearance();
  // Apply + keep in sync the theme STYLE (.sketch on <html>, orthogonal to
  // the light/dark scheme above) from the ui.themeStyle setting.
  useThemeStyle();

  const init = useSessionStore((s) => s.init);
  useEffect(() => {
    void init();
  }, [init]);

  /** Settings page visibility — opened from the LeftBar ⚙ footer, the
   *  CLI-missing CTA, or the model-dropdown "manage models" entry. Renders as
   *  a sibling view (not a modal) sharing the same titlebar + pane shell. */
  const settingsOpen = useSessionStore((s) => s.settingsOpen);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);

  /** 定时任务只读查看页 — same full-bleed overlay form as the settings page
   *  (mutually exclusive with it; see setSchedPageOpen). */
  const schedPageOpen = useSessionStore((s) => s.schedPageOpen);
  const setSchedPageOpen = useSessionStore((s) => s.setSchedPageOpen);

  /** Left / right sidebar + bottom terminal visibility. Lifted from local
   *  useState into the store so the command palette (and any other consumer)
   *  can toggle them. Workspace-only — the settings view pins leftOpen=true /
   *  rightOpen=false. NOT persisted (matches original behavior). */
  const leftOpen = useSessionStore((s) => s.leftOpen);
  const leftBarMode = useSessionStore((s) => s.leftBarMode);
  const setLeftOpen = useSessionStore((s) => s.setLeftOpen);
  // Hover-peek drawer state (left panel floating over the workspace while
  // closed) + the browser-overlay gate for its trigger strip.
  const leftPeekOpen = useSessionStore((s) => s.leftPeekOpen);
  const setLeftPeekOpen = useSessionStore((s) => s.setLeftPeekOpen);
  const browserPanelOpen = useSessionStore((s) => s.browserPanelOpen);

  // ── Side-panel hover-peek drawers (left + right) ────────────────────────
  // Workspace visible + panel closed → the always-mounted aside flips from
  // in-flow to a fixed off-canvas drawer: hovering the window's edge floats
  // it in OVER the content (no layout shift); pinning stays on the toggle
  // buttons. Settings/sched pages keep both asides fully hidden.
  const leftDrawer = !leftOpen && !settingsOpen && !schedPageOpen;
  // Drawer-mode entry must not animate: the aside re-parents from in-flow
  // (or display:none) to fixed in a single commit, and a live transform
  // transition would replay a stale slide across the window. The first
  // drawer frame parks the panel off-canvas with transitions disabled; they
  // arm one frame later so peek open/close glide.
  const leftDrawerArmed = usePeekDrawerArmed(leftDrawer, setLeftPeekOpen);
  // Dismiss the drawer on mouse-leave after a short grace period (re-entering
  // cancels), so grazing onto the scrim doesn't flicker it shut. Clicking the
  // scrim dismisses immediately; opening cancels any pending close.
  const { schedule: scheduleLeftPeekClose, cancel: cancelLeftPeekClose } = usePeekAutoClose(
    leftPeekOpen,
    () => setLeftPeekOpen(false),
  );
  const openLeftPeek = () => {
    cancelLeftPeekClose();
    // The two drawers must never stack (both float over the workspace and
    // share the z-band) — opening one dismisses the other.
    setRightPeekOpen(false);
    setLeftPeekOpen(true);
  };
  const rightOpen = useSessionStore((s) => s.rightOpen);
  const setRightOpen = useSessionStore((s) => s.setRightOpen);
  // Right-panel hover-peek state — mirror of the left: hovering the window's
  // right edge floats the closed IDE panel in over the workspace.
  const rightPeekOpen = useSessionStore((s) => s.rightPeekOpen);
  const setRightPeekOpen = useSessionStore((s) => s.setRightPeekOpen);
  const rightDrawer = !rightOpen && !settingsOpen && !schedPageOpen;
  const rightDrawerArmed = usePeekDrawerArmed(rightDrawer, setRightPeekOpen);
  const { schedule: scheduleRightPeekClose, cancel: cancelRightPeekClose } = usePeekAutoClose(
    rightPeekOpen,
    () => setRightPeekOpen(false),
  );
  // Distinguish user peeks (trigger strip / scrim path) from store-driven
  // AUTO-peeks (a file opened while the panel was closed slides the drawer
  // in with the file preview). Only auto-peeks get the idle dismissal below.
  const rightPeekUserRef = useRef(false);
  const prevRightPeekRef = useRef(rightPeekOpen);
  const openRightPeek = () => {
    cancelRightPeekClose();
    rightPeekUserRef.current = true;
    setLeftPeekOpen(false);
    setRightPeekOpen(true);
  };
  useEffect(() => {
    const rose = rightPeekOpen && !prevRightPeekRef.current;
    prevRightPeekRef.current = rightPeekOpen;
    if (!rightPeekOpen) {
      rightPeekUserRef.current = false;
      return;
    }
    // Auto-peeked (no user gesture): the mouse may never enter the drawer,
    // so mouse-leave alone would leave it parked open over the workspace —
    // arm the idle window. A mouse-enter cancels it (ThreePaneLayout wires
    // cancelRightPeekClose), handing control to the normal leave-grace.
    if (rose && !rightPeekUserRef.current) {
      scheduleRightPeekClose(AUTO_PEEK_IDLE_MS);
    }
  }, [rightPeekOpen, scheduleRightPeekClose]);
  const rightPanelTab = useSessionStore((s) => s.rightPanelTab);
  const setRightPanelTab = useSessionStore((s) => s.setRightPanelTab);
  const setBrowserResizing = useSessionStore((s) => s.setBrowserResizing);
  const activeSessionRightTab = useSessionStore((s) =>
    s.activeSessionId ? s.sessionRightTabsBySession[s.activeSessionId]?.active ?? null : null,
  );
  const effectiveRightTab = activeSessionRightTab ?? rightPanelTab;
  const widePanelOpen = useSessionStore((s) => s.widePanelOpen);
  // Wide-panel (3:7) split share + its resize/reset actions. The wide mode
  // reuses the layout's right aside (percentage width) instead of mounting a
  // second RightPanel inside the center column, so toggling wide never
  // unmounts the right panel (file tree, git scan, browser view ownership).
  const widePanelPct = useSessionStore((s) => s.widePanelPct);
  const adjustWidePanelPct = useSessionStore((s) => s.adjustWidePanelPct);
  const resetWidePanelPct = useSessionStore((s) => s.resetWidePanelPct);
  const rightPanelMaximized = useSessionStore((s) => s.rightPanelMaximized);

  /** Draggable pane sizes + resize actions (from the store; persisted). */
  const leftWidthPct = useSessionStore((s) => s.leftWidthPct);
  const rightWidth = useSessionStore((s) => s.rightWidth);
  const bottomTerminalHeight = useSessionStore((s) => s.bottomTerminalHeight);
  const bottomTerminalOpen = useSessionStore((s) => s.bottomTerminalOpen);
  const terminalPosition = useSessionStore((s) => s.terminalPosition);
  const adjustLeftWidthPct = useSessionStore((s) => s.adjustLeftWidthPct);
  const adjustRightWidth = useSessionStore((s) => s.adjustRightWidth);
  const adjustBottomTerminalHeight = useSessionStore((s) => s.adjustBottomTerminalHeight);
  const resetLeftWidthPct = useSessionStore((s) => s.resetLeftWidthPct);
  const resetRightWidth = useSessionStore((s) => s.resetRightWidth);
  const resetBottomTerminalHeight = useSessionStore((s) => s.resetBottomTerminalHeight);

  /** Command palette + file search dialog visibility is driven by the
   *  global shortcut listener (useGlobalShortcuts) via store actions, so we
   *  no longer wire those keys here. */

  // Auto-open the right panel when something requests its attention (plain
  // openFileInIde calls; diff opens render in the center editor and
  // deliberately don't bump). The store can't reach into this local state,
  // so it bumps a nonce we watch here.
  const ideFocusNonce = useSessionStore((s) => s.ideFocusNonce);
  useEffect(() => {
    if (ideFocusNonce > 0) setRightOpen(true);
  }, [ideFocusNonce, setRightOpen]);

  // Root row ref — measures the full window width so the left divider's px
  // drag delta can be converted into percentage points of that width (the
  // sidebar share is percentage-based so the 3:7 split scales on resize).
  const rootRef = useRef<HTMLDivElement>(null);
  const workspaceRowRef = useRef<HTMLDivElement>(null);
  const leftAsideRef = useRef<HTMLElement>(null);
  const floatingPanelRef = useRef<HTMLDivElement>(null);
  const [alignedCenterStartPx, setAlignedCenterStartPx] = useState<number | null>(null);
  const [capsuleExpanded, setCapsuleExpanded] = useState(false);
  const [floatingPanelRect, setFloatingPanelRect] = useState<FloatingPanelRect | null>(null);

  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const activeFile = useSessionStore((s) =>
    activeProjectId ? s.ideActiveFileByProject[activeProjectId] ?? null : null,
  );
  const planTabActive = useSessionStore((s) =>
    activeSessionId ? s.planTabActiveBySession[activeSessionId] ?? false : false,
  );
  const centerTabFocus = useSessionStore((s) => s.centerTabFocus);
  const tabsFilePreviewPlacement = useSessionStore((s) => s.tabsFilePreviewPlacement);
  const openTabs = useSessionStore((s) => s.openTabs);
  const splitGroupsBySession = useSessionStore((s) => s.splitGroupsBySession);
  const floatingSessionAttention = useSessionStore((s) => {
    const sid = s.activeSessionId;
    if (!sid) return false;
    return (
      s.pendingApprovals.some((a) => a.sessionId === sid) ||
      !!s.pendingQuestionBySession[sid] ||
      !!s.pendingPlanApprovalBySession[sid]
    );
  });

  const editorVisibleInCenter =
    !widePanelOpen &&
    tabsFilePreviewPlacement !== "center-split" &&
    centerTabFocus === "editor" &&
    ((!!activeFile && tabsFilePreviewPlacement !== "sidebar") || planTabActive);

  const activeRootTabId = (() => {
    const a = activeSessionId;
    if (a && openTabs.includes(a)) return a;
    if (a) {
      for (const [root, members] of Object.entries(splitGroupsBySession)) {
        if (members.includes(a)) return root;
      }
    }
    return null;
  })();
  const isCenterSplitGrid =
    !!activeRootTabId &&
    (splitGroupsBySession[activeRootTabId]?.length ?? 0) >= 2 &&
    !editorVisibleInCenter;

  const browserOwnsWorkspace =
    browserPanelOpen || (rightPanelMaximized && effectiveRightTab === "browser");

  const capsuleVisible =
    !!activeSessionId &&
    !browserOwnsWorkspace &&
    (editorVisibleInCenter || rightPanelMaximized || settingsOpen || schedPageOpen);

  useEffect(() => {
    if (!capsuleVisible) {
      setCapsuleExpanded(false);
    }
  }, [capsuleVisible]);

  const toggleCapsuleExpanded = useCallback(() => {
    setCapsuleExpanded((v) => !v);
  }, []);

  const returnFromFloatingToChat = useCallback(() => {
    setCapsuleExpanded(false);
    if (settingsOpen) setSettingsOpen(false);
    if (schedPageOpen) setSchedPageOpen(false);
    const st = useSessionStore.getState();
    if (st.browserPanelOpen) st.setBrowserPanelOpen(false);
    if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
    if (activeSessionId) {
      st.setPlanTabActive(activeSessionId, false);
    }
    st.setCenterTabFocus("chat");
  }, [activeSessionId, settingsOpen, schedPageOpen, setSettingsOpen, setSchedPageOpen]);

  const inPlaceFloatingAvailable =
    !rightPanelMaximized &&
    !isCenterSplitGrid &&
    !!activeSessionId &&
    openTabs.includes(activeSessionId);
  const inPlaceFloatingActive =
    capsuleVisible && capsuleExpanded && inPlaceFloatingAvailable;
  const fallbackFloatingActive =
    capsuleVisible && capsuleExpanded && !inPlaceFloatingAvailable;
  const shouldAlignTitlebarLeft =
    leftOpen &&
    !settingsOpen &&
    !schedPageOpen &&
    !rightPanelMaximized &&
    !widePanelOpen &&
    !browserPanelOpen;

  useLayoutEffect(() => {
    if (!shouldAlignTitlebarLeft) {
      setAlignedCenterStartPx(null);
      return;
    }
    const asideEl = leftAsideRef.current;
    const rootEl = rootRef.current;
    if (!asideEl || !rootEl) return;

    const update = () => {
      const asideWidth = asideEl.getBoundingClientRect().width;
      if (asideWidth <= 0) {
        setAlignedCenterStartPx(null);
        return;
      }
      // root 有 px-[3px] 内边距，aside 与中栏之间有 3px gap（Divider 占 0 宽），
      // 因此中栏左边界距离窗口左边缘为 3 + asideWidth + 3。
      setAlignedCenterStartPx(Math.round(asideWidth) + 6);
    };

    update();
    const ro = new ResizeObserver(update);
    ro.observe(asideEl);
    ro.observe(rootEl);
    return () => ro.disconnect();
  }, [shouldAlignTitlebarLeft, leftWidthPct]);
  // Convert a px drag delta into a percentage-point delta of the window
  // width. The divider sits to the RIGHT of the sidebar, so the sign flip
  // (none needed here — dragging right widens) lives in adjustLeftWidthPct.
  // No rounding: the store keeps fractional percentages so the pane tracks
  // the cursor pixel-for-pixel (integer pcts ate sub-percent deltas).
  const handleLeftResize = (deltaPx: number) => {
    const el = rootRef.current;
    if (!el) return;
    const w = el.getBoundingClientRect().width;
    if (w <= 0) return;
    adjustLeftWidthPct((deltaPx / w) * 100);
  };
  // Wide mode: the layout's center|right divider drives the wide split. Same
  // px→percentage-points conversion as handleLeftResize — wide mode forces
  // the left sidebar closed (store guard), so the window width IS the layout
  // row width that widePanelPct is a share of. The sign flip (dragging right
  // shrinks the right panel) lives in adjustWidePanelPct.
  const handleWidePanelResize = (deltaPx: number) => {
    const el = rootRef.current;
    if (!el) return;
    const w = el.getBoundingClientRect().width;
    if (w <= 0) return;
    adjustWidePanelPct((deltaPx / w) * 100);
  };

  return (
    // 方案 4 通栏顶栏 + 紧凑三栏分舱：顶栏紧贴窗顶与原生窗口按钮无缝衔接，下方三栏各自成独立圆角分舱，统一 3px 呼吸缝。
    <div ref={rootRef} className="flex h-full w-full flex-col gap-[3px] bg-surface-muted px-[3px] pb-[3px] pt-0 text-content">
      {/* Command palette + file search dialog overlay both workspace and
          settings views. The browser panel overlay mounts here too - it
          covers the workspace with a fixed inset overlay (z-40, below the
          z-50 dialogs so ConfirmDialog etc. still sit on top). */}
      <Suspense fallback={null}>
        <CommandPalette />
        <SearchDialog />
      </Suspense>
      {/* Send-time "尚未配置模型" guard (sendPrompt opens it when the active
          provider has no model configured). Root-mounted so it overlays both
          workspace and settings views. */}
      <ModelConfigPrompt />
      <Suspense fallback={null}>
        <BrowserPanel mode="overlay" />
      </Suspense>
      {/* Wide-mode plan dialog - mounts over the wide 3:7 workspace (fixed
          overlay below the titlebar) when a plan tab is open. Mounted here
          beside the browser overlay so it covers both the chat and right
          columns. Renders null when not applicable. */}
      <WidePlanDialog />
      {/*
        Left sidebar — spans the FULL window height. Its share of the width
        is a persisted percentage (default 20 ≈ a compact sidebar); the
        Divider below is draggable (invisible hairline — the sidebar and the
        toolbar/track share the same muted surface, a hairline would cut the
        continuous frame; the resize cursor is the affordance) and
        double-click resets to the default.
        Wide-panel mode forces leftOpen=false in the store — the aside then
        presents as the hover-peek DRAWER (fixed, parked off-canvas, still
        mounted), NOT unmounted, so neither toggling wide nor peeking ever
        cold-rebuilds the project tree / stream list (which would refetch
        sessions via IPC). While the settings view is open the aside is hidden
        via CSS too (stays mounted to preserve scroll) so settings renders
        FULL-WIDTH below the toolbar instead of only over the right column.
        bg-surface-muted matches the toolbar to the right and the panel track,
        so all three read as one continuous frame — no right-edge rounding;
        rounded-tl alone carries the window-corner arc on macOS.

        Drawer presentation (leftDrawer): the same element re-parents to a
        fixed overlay parked at -translate-x-full. Opening the peek glides it
        in with a soft sheet ease while a right-cast shadow blooms and the
        scrim below dims the workspace — it floats over the content with
        rounded right corners + a hairline, visually distinct from the pinned
        in-flow presentation. Transitions arm a frame after mode entry (see
        leftDrawerArmed) so parking never animates.

        Trigger strip (mounted only while the drawer is parked and the browser
        overlay doesn't own the workspace — its z-40 canvas would sit above
        the strip anyway): invisible 8px column; hovering starts the intent
        timer, clicking skips it. The scrim fades in with the drawer and takes
        over dismissal (click = close; the drawer also closes on mouse-leave
        with a grace period).
      */}
      {leftDrawer && !leftPeekOpen && !browserPanelOpen && !rightPanelMaximized && (
        <LeftEdgePeekTrigger onActivate={openLeftPeek} />
      )}
      {leftDrawer && <PeekScrim active={leftPeekOpen} onClose={() => setLeftPeekOpen(false)} />}
      {/* Right-edge mirror of the trigger strip above (same intent delay +
          click-to-skip; see LeftPanelPeek.tsx). Gated the same way: not while
          a side peek is open, the browser overlay owns the workspace, or a
          fullscreen page covers the row. The right drawer itself is the
          layout's right aside in drawer mode (ThreePaneLayout props below). */}
      {rightDrawer && !rightPeekOpen && !browserPanelOpen && !rightPanelMaximized && (
        <RightEdgePeekTrigger onActivate={openRightPeek} />
      )}
      {rightDrawer && (
        <PeekScrim active={rightPeekOpen} onClose={() => setRightPeekOpen(false)} />
      )}
      {/* 顶部通栏工具栏：贯穿左边栏、中间栏与右边栏。 */}
      <Titlebar
        mode={settingsOpen ? "settings" : schedPageOpen ? "sched" : "workspace"}
        leftOpen={leftOpen}
        rightOpen={settingsOpen || schedPageOpen ? false : rightOpen}
        alignedCenterStartPx={alignedCenterStartPx}
        onBack={() => (settingsOpen ? setSettingsOpen(false) : setSchedPageOpen(false))}
        onToggleLeft={() => setLeftOpen(!leftOpen)}
        onToggleRight={() => setRightOpen(!rightOpen)}
      />
      {/* 下方三栏主工作区行（左栏 + 中栏 + 右栏），设置/定时任务覆盖层铺满此行。 */}
      <div ref={workspaceRowRef} className="relative flex min-h-0 flex-1 gap-[3px] bg-surface-muted">
        <aside
          ref={leftAsideRef}
          onMouseEnter={leftPeekOpen ? cancelLeftPeekClose : undefined}
          onMouseLeave={leftPeekOpen ? () => scheduleLeftPeekClose() : undefined}
          className={cn(
            "flex h-full min-w-0 shrink flex-col overflow-hidden rounded-xl border border-edge bg-surface",
            leftDrawer &&
              cn(
                "fixed bottom-[3px] left-[3px] top-[46px] z-[45] h-auto shrink-0 overflow-hidden bg-surface",
                "rounded-xl border border-edge-panel/70",
                leftDrawerArmed &&
                  "transition-[transform,opacity,box-shadow] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]",
                leftPeekOpen
                  ? "pointer-events-auto translate-x-0 opacity-100 shadow-[12px_0_48px_-12px_rgba(0,0,0,0.45)]"
                  : "pointer-events-none -translate-x-full opacity-0",
              ),
            (settingsOpen || schedPageOpen || rightPanelMaximized) && "hidden",
          )}
          style={
            leftDrawer
              ? { width: `${leftWidthPct}%` }
              : { flexGrow: 0, flexBasis: `${leftWidthPct}%` }
          }
        >
          <div className="min-h-0 flex-1 overflow-y-auto">
            {leftBarMode === "stream" ? <StreamSidebar /> : <LeftBar />}
          </div>
        </aside>
        {leftOpen && !settingsOpen && !schedPageOpen && !rightPanelMaximized && (
          <Divider
            orientation="vertical"
            hideLine
            className="z-20 -mx-[1.5px]"
            onResize={handleLeftResize}
            onDoubleClick={resetLeftWidthPct}
          />
        )}
        <ThreePaneLayout
          left={null}
          center={
            <CenterPane
              wide={widePanelOpen}
              floatingPip={
                inPlaceFloatingActive
                  ? {
                      active: true,
                      attention: floatingSessionAttention,
                      rect: floatingPanelRect,
                      panelRef: floatingPanelRef,
                      onReturnToChat: returnFromFloatingToChat,
                      onClose: () => setCapsuleExpanded(false),
                    }
                  : undefined
              }
            />
          }
          right={<RightPanel />}
          leftOpen={false}
          centerChromeless
          centerElevated={inPlaceFloatingActive}
          attachToTitlebar={false}
          flushTopLeft={false}
          flushLeftEdge={false}
            rightOpen={rightOpen}
            rightWidth={rightWidth}
            rightMaximized={rightPanelMaximized}
            rightWidthPct={widePanelOpen ? widePanelPct : undefined}
            rightPeekDrawer={rightDrawer}
            rightPeekArmed={rightDrawerArmed}
            rightPeekOpen={rightPeekOpen}
            onRightPeekMouseEnter={cancelRightPeekClose}
            onRightPeekMouseLeave={scheduleRightPeekClose}
            bottomTerminal={
              terminalPosition === "bottom" ? (
                <Suspense fallback={null}>
                  <BottomTerminalBar active={bottomTerminalOpen} />
                </Suspense>
              ) : undefined
            }
            bottomTerminalOpen={terminalPosition === "bottom" && bottomTerminalOpen}
            bottomTerminalHeight={bottomTerminalHeight}
            disableRightTransition={effectiveRightTab === "browser"}
            onRightDragChange={setBrowserResizing}
            onResizeBottomTerminal={adjustBottomTerminalHeight}
            onResetBottomTerminal={resetBottomTerminalHeight}
            onResizeRight={widePanelOpen ? handleWidePanelResize : adjustRightWidth}
            onResetRight={widePanelOpen ? resetWidePanelPct : resetRightWidth}
          />
          {/* Git diff dialog (the "dialog" open-mode). Portaled to <body>;
              renders nothing when closed or empty. Mounted at the workspace
              level so it overlays the editor while staying app-scoped.
              Lazy-loaded with monaco since it reuses the Monaco DiffPane. */}
          <Suspense fallback={null}>
            <GitDiffDialog />
          </Suspense>
          {/*
            Settings overlay — renders on top of the always-mounted workspace
            shell, FULL-WIDTH: the left aside above is CSS-hidden while
            settings is open, so this overlay (inset-0 of the panel row, which
            now spans the whole window) covers everything below the toolbar.
            The workspace still mounts underneath, keeping terminals alive,
            just not visible. bg-surface-muted is opaque (no bleed-through)
            and doubles as the settings "track": it shows through the content
            pane's rounded-tl/bl notches so the settings arcs read exactly
            like the workspace center pane against its frame.
            `flex` is required: SettingsPage reuses
            ThreePaneLayout, whose left <aside> + center <main> are sibling
            nodes laid out horizontally by a flex parent. Without flex the
            <main> collapses to height 0 and the settings content never
            renders.
          */}
          {settingsOpen && (
            <div className="settings-root absolute inset-0 z-30 flex gap-[3px] bg-surface-muted">
              <Suspense fallback={null}>
                <SettingsPage />
              </Suspense>
            </div>
          )}
          {/* 定时任务查看页(只读) — same full-bleed overlay form as the
              settings overlay above: covers the whole panel row (the left
              aside is CSS-hidden while it's open), workspace stays mounted
              underneath. Exclusivity with settings is enforced in the store
              actions, so at most one of the two overlays is ever mounted. */}
          {schedPageOpen && (
            <div className="absolute inset-0 z-30 flex bg-surface-muted">
              <Suspense fallback={null}>
                <SchedPage />
              </Suspense>
            </div>
          )}
          {/* 右栏最大化或分屏网格下展开全局悬浮会话面板时的兜底容器 */}
          {fallbackFloatingActive && activeSessionId && floatingPanelRect && (
            <div
              ref={floatingPanelRef}
              style={floatingPanelRect}
              data-attention={floatingSessionAttention ? "1" : undefined}
              className="floating-session-panel fixed z-[41] flex flex-col overflow-hidden rounded-xl border bg-surface"
            >
              <FloatingSessionHeader
                sessionId={activeSessionId}
                onReturnToChat={returnFromFloatingToChat}
                onClose={() => setCapsuleExpanded(false)}
              />
              <div className="relative min-h-0 flex-1">
                <SessionSurface sessionId={activeSessionId} isActive />
              </div>
            </div>
          )}
          {/* 全局工作区悬浮会话胶囊（当主对话被文件/右栏最大化/设置页/定时任务页遮挡时浮现，可跨三栏拖拽） */}
          <FloatingSessionCapsule
            containerRef={workspaceRowRef}
            panelRef={floatingPanelRef}
            visible={capsuleVisible}
            expanded={capsuleExpanded}
            onToggleExpanded={toggleCapsuleExpanded}
            onReturnToChat={returnFromFloatingToChat}
            onPanelRectChange={setFloatingPanelRect}
          />
      </div>
      {/* Global bottom-right corner: update notification card + runtime
          reminder card + toast stack share one fixed column so they stack
          vertically and never overlap. All render null when they have
          nothing to show. The column sits exactly over the right panel's
          browser stage, so while it has content the browser view is
          suppressed geometry-aware (CornerOverlayColumn below). */}
      <CornerOverlayColumn>
        <UpdateNotification />
        {/* Non-blocking runtime-update reminder: surfaced once per launch by
            reloadRuntimes when an installed runtime lags this build's pin. */}
        <RuntimeUpdatePrompt />
        <Toaster />
      </CornerOverlayColumn>
      {/* Global voice-dictation indicator - floats top-center while any
          composer is listening. Renders null when idle. */}
      <VoiceListeningOverlay />
      <DesktopControlBanner />
      {/* Quit confirmation when the close button lands while chat turns are
          running. Hidden until main pushes app:quitRequest. */}
      <QuitConfirmDialog />
    </div>
  );
}

/** Bottom-right corner column with browser-view suppression. The OS-level
 *  browser view floats above all DOM and this corner is exactly where the
 *  sidebar browser stage lives, so toasts/update cards would be swallowed.
 *  Content visibility is tracked with a ResizeObserver (the container is
 *  always mounted but zero-sized while all children render null) — the
 *  suppression hook only engages once there is something to show, and stays
 *  geometry-aware so a toast can't fully blank the browser panel either. */
function CornerOverlayColumn({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hasContent, setHasContent] = useState(false);
  const browserSidebarVisible = useSessionStore((s) => {
    if (s.settingsOpen || s.schedPageOpen || s.browserPanelOpen || s.rightPanelMaximized) {
      return false;
    }
    const sessActive = s.activeSessionId
      ? s.sessionRightTabsBySession[s.activeSessionId]?.active ?? null
      : null;
    const eff = sessActive ?? s.rightPanelTab;
    return (s.rightOpen || s.rightPeekOpen) && eff === "browser";
  });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setHasContent(r.width > 1 && r.height > 1);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // When the sidebar browser is visible on the right, shift toasts to the
  // bottom-left so they never overlap the OS-level WebContentsView or force
  // the browser to hide/flash white.
  useSuppressBrowserView(hasContent && !browserSidebarVisible, ref);
  return (
    <div
      ref={ref}
      className={cn(
        "pointer-events-none fixed bottom-4 z-[9999] flex flex-col gap-2",
        browserSidebarVisible ? "left-4 items-start" : "right-4 items-end",
      )}
    >
      {children}
    </div>
  );
}

/** Center pane. The tab layout is the ONLY center mode — the `single`
 *  (单会话) mode was removed on 2026-10-31: session tabs live in the
 *  titlebar strip, file tabs in their own strip below it, and whichever is
 *  active takes the full center width.
 *
 *  `wide` (wide-panel 3:7 mode) is a RENDER VARIATION, not a different tree:
 *  the same components stay mounted and only the editor surface is hidden
 *  (the plan opens as the WidePlanDialog overlay instead). Toggling wide is
 *  a relayout, never a remount — the chat panes (Tiptap composers, scroll,
 *  drafts) and everything else below this point survive the toggle. */
interface FloatingPipBridge {
  active: boolean;
  attention?: boolean;
  rect: FloatingPanelRect | null;
  panelRef: React.RefObject<HTMLDivElement | null>;
  onReturnToChat: () => void;
  onClose: () => void;
}

function CenterPane({
  wide,
  floatingPip,
}: {
  wide: boolean;
  floatingPip?: FloatingPipBridge;
}) {
  return <UnifiedTabbedPane wide={wide} floatingPip={floatingPip} />;
}

/** Per-tab surface router: a kind="terminal" session renders the PTY pane
 *  (user's own Claude CLI in TTY mode) instead of ChatPane. Keep-alive
 *  semantics are identical — the pane mounts once per tab and hides via CSS,
 *  so the terminal (and its PTY) survive focus flips. */
function SessionSurface({
  sessionId,
  isActive,
  unloadComposer = false,
}: {
  sessionId: string;
  isActive: boolean;
  unloadComposer?: boolean;
}) {
  const kind = useSessionStore((s) => selectSessionKind(s, sessionId));
  if (kind === "terminal") {
    return (
      <Suspense fallback={null}>
        <TerminalSessionPane sessionId={sessionId} isActive={isActive} />
      </Suspense>
    );
  }
  // A BACKGROUND tab keeps its ChatPane mounted (scroll position, live
  // stream, draft) but drops the composer: a Tiptap instance is the single
  // heaviest object in a pane (ProseMirror state + undo history + the
  // suggestion/mention plugins), and every hidden tab held one. The draft
  // lives in `composerDraftBySession`, so switching back restores the text —
  // only the undo history is lost, and that dies on the remount anyway
  // (same trade-off the background split panes already make).
  return (
    <ChatPane
      sessionId={sessionId}
      isActive={isActive}
      unloadComposer={unloadComposer}
    />
  );
}

/** `tabs` displayMode: the tab strip (UnifiedTabsBar) lives in the TITLEBAR
 *  since the 2026-10-31 single-row merge, mixing session tabs and file tabs;
 *  the active tab's content fills the whole center width. The chat|editor
 *  split is gone — that's the point (maximum reading space for whichever
 *  view is active). All open tabs' ChatPanes stay mounted and are
 *  backgrounded via CSS (`hidden`) so drafts / scroll / undo survive focus
 *  flips (same keep-alive trick the old tabs-mode chat column used); the
 *  editor column mounts only while an editor tab holds the focus.
 *
 *  In wide mode the editor has no surface (the plan opens as the
 *  WidePlanDialog overlay instead), so the strip hides its file/plan tabs
 *  itself (widePanelOpen gate inside UnifiedTabsBar) and an editor tab
 *  holding the focus keeps its host mounted but `hidden` — the editor host
 *  is a SIBLING of the pane host, so the hide never remounts the ChatPanes
 *  below. Monaco therefore survives the wide toggle and re-shows instantly
 *  on exit. */
/** Frozen snapshot of the outgoing editor surface so closing/switching tabs can
 *  fade the editor away intact without flashing "no project path" on frame 0. */
interface EditorExitSnapshot {
  filePath: string | null;
  projectPath: string | null;
  planText: string | null;
  planTabActive: boolean;
  planSessionId: string | null;
  planApprovalPending: boolean;
}

/** Fallback unmount delay (ms) slightly above the 150ms CSS exit transition. */
const EDITOR_EXIT_FALLBACK_MS = 190;

/** Compact 40px (`h-10`) session title header rendered atop the chat card while
 *  in `center-split` mode so its bottom border aligns flush with the left bar,
 *  the split editor's tab bar, and the right panel toolbar. */
function SplitChatHeader({ sessionId }: { sessionId: string | null }) {
  const { t } = useI18n();
  const session = useSessionStore((s) => (sessionId ? s.getSessionById(sessionId) : null));
  const isRunning = useSessionStore((s) => (sessionId ? !!s.runningBySession[sessionId] : false));
  const provider = getProviderIcon(session?.providerId);
  const ProviderIcon = provider.Icon;
  const title = session?.title?.trim() || t("lib.untitledSession");

  return (
    <header className="flex h-10 shrink-0 items-center gap-2 border-b border-edge bg-surface px-3 select-none">
      <ProviderIcon size={14} className={cn("shrink-0", provider.color || "text-content-subtle")} />
      <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-content" title={title}>
        {title}
      </span>
      {isRunning && (
        <span
          className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent"
          title={t("layout.split.running")}
        />
      )}
    </header>
  );
}

function UnifiedTabbedPane({
  wide,
  floatingPip,
}: {
  wide: boolean;
  floatingPip?: FloatingPipBridge;
}) {
  // The active file is scoped to the active project - switching projects
  // swaps to that project's open files (or hides the editor if none).
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);
  const activeFile = useSessionStore((s) =>
    activeProjectId ? s.ideActiveFileByProject[activeProjectId] ?? null : null,
  );
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const openTabs = useSessionStore((s) => s.openTabs);
  const planText = useSessionStore(
    (s) => (activeSessionId ? s.planDrawerPlanBySession[activeSessionId] ?? null : null),
  );
  const planTabActive = useSessionStore(
    (s) => (activeSessionId ? s.planTabActiveBySession[activeSessionId] ?? false : false),
  );
  const planApprovalPending = useSessionStore(
    (s) => (activeSessionId ? !!s.pendingPlanApprovalBySession[activeSessionId] : false),
  );
  const centerTabFocus = useSessionStore((s) => s.centerTabFocus);
  const tabsFilePreviewPlacement = useSessionStore((s) => s.tabsFilePreviewPlacement);
  const editorWidthPct = useSessionStore((s) => s.editorWidthPct);
  const adjustEditorWidthPct = useSessionStore((s) => s.adjustEditorWidthPct);
  const resetEditorWidthPct = useSessionStore((s) => s.resetEditorWidthPct);
  const centerRowRef = useRef<HTMLDivElement>(null);
  const handleEditorResize = (deltaPx: number) => {
    const el = centerRowRef.current;
    if (!el) return;
    const w = el.getBoundingClientRect().width;
    if (w <= 0) return;
    adjustEditorWidthPct((deltaPx / w) * 100);
  };
  // Per-tab split groups (tabs displayMode): the ACTIVE tab's grid replaces
  // its plain pane — the split lives INSIDE the tab, other tabs and the
  // strip are untouched. The focused session may be a non-tab member pane,
  // so the active TAB is resolved through the groups.
  const splitGroupsBySession = useSessionStore((s) => s.splitGroupsBySession);
  const activeTabId = (() => {
    const a = activeSessionId;
    if (a && openTabs.includes(a)) return a;
    if (a) {
      for (const [root, members] of Object.entries(splitGroupsBySession)) {
        if (members.includes(a)) return root;
      }
    }
    return null;
  })();
  const activeGroup = activeTabId ? splitGroupsBySession[activeTabId] : undefined;
  const activeProjectPath = useMemo(() => {
    if (!activeProjectId) return null;
    return projects.find((p) => p.id === activeProjectId)?.path ?? null;
  }, [activeProjectId, projects]);
  // Center-split placement: chat (left) and editor (right) share the center
  // pane side-by-side whenever a file or plan tab is active, and collapse back
  // to full-width chat when nothing is open.
  const isCenterSplit = tabsFilePreviewPlacement === "center-split" && !wide;
  const showSplitEditor = isCenterSplit && (!!activeFile || (planTabActive && !!planText));

  // Full-center overlay editor (used in `center` placement, and for a plan tab
  // in `sidebar` placement): owns the content area only while focused AND it
  // has content. Never active in `center-split` (which renders side-by-side).
  const showEditor =
    tabsFilePreviewPlacement !== "center-split" &&
    centerTabFocus === "editor" &&
    ((!!activeFile && tabsFilePreviewPlacement !== "sidebar") || planTabActive);
  // Wide mode: only a FILE editor stays mounted (hidden keep-alive). A plan
  // tab's surface is owned by the WidePlanDialog overlay — keeping a second
  // hidden PlanViewer here would double the markdown/Monaco work on every
  // streamed plan update. Visible only when not wide; the chat pane is the
  // wide-mode surface, matching isSessionChatOnScreen's wide semantics.
  const editorMounted = showEditor && !(wide && !activeFile);
  const editorVisible = showEditor && !wide;

  // Keep the outgoing editor mounted IN PLACE for ~150ms while fading out above
  // the newly-revealed chat pane (pointer-events: none so chat is immediately
  // interactive). `editorKeepAlive` stays true while the editor is visible so
  // frame 0 of closing never unmounts/remounts Monaco before the fade starts.
  // Entering wide mode stays keep-alive hidden with no exit fade.
  const [editorKeepAlive, setEditorKeepAlive] = useState(editorVisible);
  const [editorSnapshot, setEditorSnapshot] = useState<EditorExitSnapshot | null>(() =>
    editorVisible
      ? {
          filePath: activeFile,
          projectPath: activeProjectPath,
          planText,
          planTabActive,
          planSessionId: activeSessionId,
          planApprovalPending,
        }
      : null,
  );

  useEffect(() => {
    if (!editorVisible) return;
    setEditorKeepAlive(true);
    setEditorSnapshot((prev) =>
      prev &&
      prev.filePath === activeFile &&
      prev.projectPath === activeProjectPath &&
      prev.planText === planText &&
      prev.planTabActive === planTabActive &&
      prev.planSessionId === activeSessionId &&
      prev.planApprovalPending === planApprovalPending
        ? prev
        : {
            filePath: activeFile,
            projectPath: activeProjectPath,
            planText,
            planTabActive,
            planSessionId: activeSessionId,
            planApprovalPending,
          },
    );
  }, [
    editorVisible,
    activeFile,
    activeProjectPath,
    planText,
    planTabActive,
    activeSessionId,
    planApprovalPending,
  ]);

  useEffect(() => {
    if (editorVisible || !editorKeepAlive) return;
    if (
      wide ||
      tabsFilePreviewPlacement === "center-split" ||
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
    ) {
      setEditorKeepAlive(false);
      return;
    }
    const timer = window.setTimeout(() => setEditorKeepAlive(false), EDITOR_EXIT_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [editorVisible, editorKeepAlive, wide, tabsFilePreviewPlacement]);

  const isEditorClosing =
    !editorVisible &&
    editorKeepAlive &&
    !wide &&
    !isCenterSplit &&
    editorSnapshot !== null;
  const renderEditorLayer = editorMounted || isEditorClosing;

  // `&& !editorVisible`: when the user opens a FILE from inside a split pane
  // (turn-files card, chat link…), the center editor takes over — the grid
  // yields (it lives in the hidden keep-alive container) so the file is
  // actually VISIBLE; closing the file / refocusing the chat brings the
  // grid back. Without this the editor mounted into the hidden container
  // and the click looked like a no-op.
  const showSplitGrid = !!activeGroup && activeGroup.length >= 2 && !editorVisible;

  return (
    <div
      ref={centerRowRef}
      className={cn("flex h-full min-h-0", showSplitEditor && "gap-[3px]")}
    >
      {/* Primary center card (chat, or full-center editor overlay in `center`
          mode). Keeps its own rounded-xl border + bg-surface so splitting the
          center yields two independent rounded cards separated by the same 3px
          frame gap as the sidebars and bottom terminal, while SplitDropHost and
          SessionSurfaces stay at a fixed tree path (zero remounts). */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-edge bg-surface">
        {/* 中栏分屏时显示与左/右工具栏齐平的 40px 会话标题栏；非分屏保持零占高。 */}
        {showSplitEditor && <SplitChatHeader sessionId={activeSessionId} />}
        {/* 方案 A：会话 Tab 已迁入顶部通栏；中栏仅在打开中间独占代码文件或 Plan 时按需浮现 32px 轻量上下文条，纯对话与分屏左栏均零占高。 */}
        <CenterFileSubbar />
        {/* Split drag-in host: dropping a sidebar session below the tab bar
            splits the CURRENTLY OPEN tab in place (per-tab group) — the
            dragged session never becomes a tab. Only the content area is a
            target; the tab strip keeps its own dnd-kit reorder zone. */}
        <SplitDropHost className="relative min-h-0 min-w-0 flex-1">
          {/* Normal tab content — stays MOUNTED while the grid shows (CSS
              hidden), same keep-alive contract as tab switches: entering or
              dissolving the split must not unmount/remount the whole pane
              set (that was the first-drop hitch — N Tiptap teardowns plus 2
              fresh inits in one commit). While hidden, every pane is
              forced "background" (isActive=false) so one-shot scroll
              effects don't run against a display:none container. */}
          <div
            className={cn(
              "absolute inset-0",
              floatingPip?.active && "pointer-events-none z-[41]",
              showSplitGrid && "hidden",
            )}
          >
            {openTabs.map((sid) => {
              // While this tab's grid shows, its root session lives in a FRESH
              // pane inside the grid — skip the hidden duplicate here. A whole
              // ChatPane tree (virtualized timeline + parsed blocks) per split
              // tab is pure memory waste; on grid exit the pane remounts (one
              // Tiptap init — far cheaper than the N-pane storm this
              // container's keep-alive exists to avoid).
              if (showSplitGrid && sid === activeTabId) return null;
              const isCurrent = sid === activeSessionId;
              const isFloatingPip =
                isCurrent && !!floatingPip?.active && floatingPip.rect !== null;
              const isNormalChat = isCurrent && !editorVisible && !showSplitGrid && !isFloatingPip;
              const surfaceVisible = isNormalChat || isFloatingPip;
              return (
                <div
                  key={sid}
                  ref={isFloatingPip ? floatingPip.panelRef : undefined}
                  style={isFloatingPip && floatingPip.rect ? floatingPip.rect : undefined}
                  data-attention={isFloatingPip && floatingPip.attention ? "1" : undefined}
                  className={cn(
                    isFloatingPip
                      ? "floating-session-panel pointer-events-auto fixed z-[41] flex flex-col overflow-hidden rounded-xl border bg-surface"
                      : "absolute inset-0 flex flex-col",
                    !surfaceVisible && "hidden",
                  )}
                >
                  {isFloatingPip && (
                    <FloatingSessionHeader
                      sessionId={sid}
                      onReturnToChat={floatingPip.onReturnToChat}
                      onClose={floatingPip.onClose}
                    />
                  )}
                  <div key="surface-host" className="relative min-h-0 flex-1">
                    <SessionSurface
                      sessionId={sid}
                      isActive={surfaceVisible}
                      // The composer is dropped for BACKGROUND tabs only — not
                      // for the focused tab whose file editor is showing (that
                      // pane is still the user's current thread; unloading its
                      // composer on every editor focus flip would be hostile).
                      unloadComposer={!isCurrent}
                    />
                  </div>
                </div>
              );
            })}
          </div>
          {/* The active tab's split grid (per-tab group). */}
          {showSplitGrid && (
            <div className="absolute inset-0 flex min-h-0 flex-col">
              <SplitChatArea sessionIds={activeGroup} />
            </div>
          )}
          {/* Full-center overlay editor surface — sibling of both chat
              containers so fading out works identically over single chat and
              split grids without remounting any ChatPane underneath. */}
          {renderEditorLayer && (
            <div
              data-state={isEditorClosing ? "closing" : "open"}
              inert={isEditorClosing || undefined}
              onTransitionEnd={(e) => {
                if (e.target === e.currentTarget && e.propertyName === "opacity" && isEditorClosing) {
                  setEditorKeepAlive(false);
                }
              }}
              className={cn(
                "center-editor-layer absolute inset-0 z-10 flex min-h-0 flex-col bg-surface",
                !editorVisible && !isEditorClosing && "hidden",
              )}
            >
              {/* hideTabsBar: CenterFileSubbar already shows the file tabs — a
                  second OpenTabsBar would duplicate them. */}
              <EditorColumn
                filePath={isEditorClosing ? editorSnapshot.filePath : activeFile}
                frozen={isEditorClosing ? editorSnapshot : undefined}
                hideTabsBar
              />
            </div>
          )}
        </SplitDropHost>
      </div>

      {/* Center-split right half: independent rounded card matching the workspace
          frame language (3px gap + hideLine divider + rounded-xl border). */}
      {showSplitEditor && (
        <>
          <Divider
            orientation="vertical"
            hideLine
            className="z-20 -mx-[1.5px]"
            onResize={handleEditorResize}
            onDoubleClick={resetEditorWidthPct}
          />
          <div
            data-file-editor="true"
            style={{ width: `${editorWidthPct}%` }}
            className="flex min-h-0 min-w-0 shrink-0 flex-col overflow-hidden rounded-xl border border-edge bg-surface"
          >
            <EditorColumn
              filePath={activeFile}
              tallTabsBar
              tabsTrailing={<EditorPlacementMenu variant="icon" />}
            />
          </div>
        </>
      )}
    </div>
  );
}

/** Drag-in host for the NON-split center. The drop is the split gesture:
 *  addToSplit splits the currently open tab in place (per-tab group — the
 *  dragged session never becomes a tab). Used by UnifiedTabbedPane's
 *  content area (the titlebar strip keeps its own dnd-kit reorder zone).
 *  Same highlight contract as SplitChatArea's own drop handling. */
function SplitDropHost({
  className,
  hostRef,
  children,
}: {
  className?: string;
  hostRef?: React.RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const addToSplit = useSessionStore((s) => s.addToSplit);
  const [dragOver, setDragOver] = useState(false);
  // One-shot ring pulse after a successful drop — acknowledges the landing
  // (styles.css `split-drop-flash`; cleared on animation end).
  const [flash, setFlash] = useState(false);
  return (
    <div
      ref={hostRef}
      className={cn(
        className,
        // Fade the highlight in/out (box-shadow = ring) + a faint tint.
        "transition-[box-shadow,background-color] duration-200",
        dragOver && "rounded-xl bg-accent/[0.04] ring-2 ring-inset ring-accent",
        flash && "rounded-xl split-drop-flash",
      )}
      onDragOver={(e) => {
        if (!isSessionDrag(e.dataTransfer.types)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(e) => {
        const sid = getSessionDragPayload(e.dataTransfer);
        if (!sid) return;
        e.preventDefault();
        setDragOver(false);
        setFlash(true);
        void addToSplit(sid);
      }}
      onAnimationEnd={(e) => {
        // animationend bubbles — child animations (composer cards etc.)
        // must not clear the host's own flash.
        if (e.target === e.currentTarget) setFlash(false);
      }}
    >
      {children}
    </div>
  );
}

/** One cell of the split grid: mini header (provider icon + title + running
 *  dot + close) above the session surface. Click anywhere focuses the pane
 *  (= the normal activation chain, so composer slots / title bar / git /
 *  right panel all follow). The focused pane renders its composer column
 *  into the shared strip via the portal target; unfocused chat panes keep
 *  their column in place but hide the input (pending prompts still show —
 *  an unfocused pane's approval must stay visible and answerable). */
function SplitPaneCell({
  sessionId,
  focused,
  composerPortalTarget,
  deferred = false,
}: {
  sessionId: string;
  focused: boolean;
  composerPortalTarget: HTMLElement | null;
  /** Skeleton-first mount: while true the cell renders its chrome (header +
   *  ring) over a light spinner and the real surface mounts next frame —
   *  pane init (Tiptap + timeline parse) is the heaviest part of the first
   *  drop, and moving it one frame past the grid paint keeps the drop
   *  feedback instant. */
  deferred?: boolean;
}) {
  const { t } = useI18n();
  const kind = useSessionStore((s) => selectSessionKind(s, sessionId));
  const session = useSessionStore((s) => s.getSessionById(sessionId));
  const isRunning = useSessionStore((s) => !!s.runningBySession[sessionId]);
  const removeFromSplit = useSessionStore((s) => s.removeFromSplit);
  // Pane focus = plain activation. Deliberately NOT openTab: in tabs mode a
  // member pane must NOT join the tab strip (the split lives inside one
  // tab); selectSession flips activeSessionId + hydrates without touching
  // openTabs.
  //
  // Focus fires on CLICK, not pointerdown: a pointerdown flip re-renders
  // mid-gesture (the focused pane's composer portals into the strip → the
  // strip grows → the grid shrinks) and the row under the cursor moves
  // away between pointerdown and pointerup — the browser then dispatches
  // the click on the moved-under element / a common ancestor, so child
  // handlers (turn-files rows, message links) never fire and the user
  // needs a second click. With onClick the child's handler runs first
  // (bubbling), the focus flip + layout shift land AFTER the action.
  const selectSession = useSessionStore((s) => s.selectSession);
  const provider = getProviderIcon(session?.providerId);
  const ProviderIcon = provider.Icon;

  return (
    <section
      className={cn(
        // Rounded card, not a square tile: overflow-hidden clips the (rectangular)
        // session surface to the corners. The 聚焦描边 lives on the OVERLAY
        // below (not on this element) — see the ring note there.
        "relative flex min-h-0 min-w-0 flex-col overflow-hidden rounded-xl bg-surface",
      )}
      onClick={() => {
        if (!focused) void selectSession(sessionId);
      }}
    >
      <header className="flex h-7 shrink-0 items-center gap-1.5 px-2">
        <ProviderIcon size={12} className={cn("shrink-0", provider.color || "text-content-subtle")} />
        <span className="min-w-0 flex-1 truncate text-[11px] text-content-muted">
          {session?.title ?? sessionId}
        </span>
        {isRunning && (
          <span
            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent"
            title={t("layout.split.running")}
          />
        )}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void removeFromSplit(sessionId);
          }}
          title={t("layout.split.closePane")}
          aria-label={t("layout.split.closePane")}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-muted hover:text-content"
        >
          <IconX size={12} />
        </button>
      </header>
      {/* Chat cells inset the scroll viewport from the card's bottom border
          (pb lives on the wrapper, so it's a fixed gutter — content scrolls
          ABOVE it, never clipping the rounded edge). The focused pane's
          composer is portaled out to the strip, and hidden composers on
          unfocused panes leave nothing below the stream, so without this
          messages ride flush against the border. Terminal cells fill
          naturally — no gutter there. */}
      <div className={cn("min-h-0 flex-1", kind !== "terminal" && "pb-3")}>
        {deferred ? (
          <div className="flex h-full items-center justify-center">
            <SpinnerIcon size={16} className="animate-spin text-content-subtle" />
          </div>
        ) : kind === "terminal" ? (
          <Suspense fallback={null}>
            <TerminalSessionPane sessionId={sessionId} isActive={focused} />
          </Suspense>
        ) : (
          <ChatPane
            sessionId={sessionId}
            isActive
            hideComposer={!focused}
            // Memory trim: a background pane's hidden composer mounts no
            // Tiptap (drafts live in composerDraftBySession; refocusing
            // remounts the column anyway via the portal-target flip).
            unloadComposer={!focused}
            composerPortalTarget={focused ? composerPortalTarget : null}
          />
        )}
      </div>
      {/* 聚焦格描边 as a paint-last overlay, NOT an inset box-shadow on the
          section: inset rings paint UNDER child content, and the terminal
          pane's opaque full-bleed canvas completely covered them. This
          transparent layer re-draws the ring above everything; z-10 beats
          the panes (they carry no z-index), pointer-events-none keeps
          clicks/drag-through intact, and it inherits the rounded corners. */}
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-0 z-10 rounded-xl",
          focused ? "ring-2 ring-inset ring-accent" : "ring-1 ring-inset ring-edge-panel",
        )}
      />
    </section>
  );
}

/** The split grid + the ONE shared full-width composer strip (single
 *  displayMode, ≥ 2 members). Grid shapes per the agreed spec: 2 panes =
 *  side-by-side single row; 3 = top row + bottom-left (grid auto-flow lands
 *  there naturally); 4 = full 2×2. The strip hosts the FOCUSED pane's
 *  composer column via ChatPane's portal prop — unfocused panes show their
 *  streams (and their own pending prompts) only. A focused TERMINAL pane
 *  collapses the strip: terminal input is the PTY itself. */
function SplitChatArea({ sessionIds }: { sessionIds: string[] }) {
  const addToSplit = useSessionStore((s) => s.addToSplit);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const [dragOver, setDragOver] = useState(false);
  // One-shot ring pulse after a successful drop (see SplitDropHost).
  const [flash, setFlash] = useState(false);
  // Skeleton-first mount: the drop frame paints the grid chrome (cells,
  // rings, strip); the real panes (Tiptap init + timeline parse × N — the
  // heaviest part of the first drop) mount on the NEXT frame so the drop
  // feedback is never hitched by the same commit. One-shot per grid
  // lifetime; later member additions (3rd/4th pane) mount immediately.
  const [panesMounted, setPanesMounted] = useState(false);
  useEffect(() => {
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setPanesMounted(true));
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, []);
  const [stripEl, setStripEl] = useState<HTMLElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  // Layout effect + state (not the ref directly) so the focused pane's first
  // paint already carries the portal target — a plain ref read would leave
  // the composer rendered in-pane for one visible frame, and setState from
  // a layout effect re-renders synchronously BEFORE paint.
  useLayoutEffect(() => {
    setStripEl(stripRef.current);
  }, []);

  // Width-adaptive split: measure the grid area and feed the store so
  // addToSplit's capacity guard (splitCapacityForWidth) tracks the REAL
  // available width, and the column count keeps every pane above the
  // minimum width floor.
  const gridRef = useRef<HTMLDivElement | null>(null);
  const setSplitAreaWidth = useSessionStore((s) => s.setSplitAreaWidth);
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      if (w > 0) setSplitAreaWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [setSplitAreaWidth]);
  const splitAreaWidth = useSessionStore((s) => s.splitAreaWidth);
  const cols = splitColumnsForWidth(sessionIds.length, splitAreaWidth);
  const rows = Math.ceil(sessionIds.length / cols);

  // Focus must be a grid member (the store maintains this invariant; the
  // fallback covers transient desync, e.g. a mid-flight session deletion).
  const focusedId =
    activeSessionId != null && sessionIds.includes(activeSessionId) ? activeSessionId : sessionIds[0];
  const focusedKind = useSessionStore((s) => selectSessionKind(s, focusedId));
  const stripHidden = focusedKind === "terminal";

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      onDragOver={(e) => {
        if (!isSessionDrag(e.dataTransfer.types)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
        setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      }}
      onDrop={(e) => {
        const sid = getSessionDragPayload(e.dataTransfer);
        if (!sid) return;
        e.preventDefault();
        setDragOver(false);
        setFlash(true);
        // Guards live in the store: full grid / duplicate member / unknown
        // session are silently absorbed (agreed UX).
        void addToSplit(sid);
      }}
    >
      <div
        ref={gridRef}
        onAnimationEnd={(e) => {
          // animationend bubbles — ignore child animations.
          if (e.target === e.currentTarget) setFlash(false);
        }}
        // Width-adaptive columns: as many equal columns as fit above the
        // pane minimum width (2-across on narrow areas, 3/4-across on wide
        // ones), wrapping into ceil(N/cols) equal rows.
        style={{
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
        }}
        className={cn(
          // gap + padding (not a 1px hairline backdrop) so the rounded cards
          // have breathing room at their corners.
          "grid min-h-0 flex-1 gap-1.5 p-1.5",
          // Highlight fades in/out while a session drag hovers.
          "transition-[box-shadow] duration-200",
          dragOver && "rounded-xl ring-2 ring-inset ring-accent",
          flash && "rounded-xl split-drop-flash",
        )}
      >
        {sessionIds.map((sid) => (
          <SplitPaneCell
            key={sid}
            sessionId={sid}
            focused={sid === focusedId}
            composerPortalTarget={sid === focusedId ? stripEl : null}
            deferred={!panesMounted}
          />
        ))}
      </div>
      {/* Shared composer strip — the focused pane's composer column portals
          into this node (see ChatPane's composerPortalTarget). The portal
          moves the column OUT of its pane's [data-chat-root] scope, which is
          where every composer-card / minipill rule and the --chat-gutter
          variable live (styles.css) — without the attribute the pill renders
          styleless (segments concatenated). Same re-scope trick as
          AutomationEditor's dialog body. As its own inline-size container
          the strip also resolves the stepped gutter by ITS width (full grid
          width), matching how a wide pane measures. */}
      <div
        ref={stripRef}
        data-chat-root
        className={cn(
          "min-h-0 shrink-0 bg-surface",
          stripHidden && "hidden",
        )}
      />
    </div>
  );
}

/** Wide-mode plan viewer: the PlanViewer as a fullscreen dialog overlay. The
 *  wide 3:7 layout has no editor column, so a plan tab (set via openPlanDrawer)
 *  would otherwise render nowhere. Mirrors the mobile shell's fullscreen plan
 *  viewer, but reuses the desktop PlanViewer as-is (edit mode, 待审阅 badge,
 *  approval-draft save). While open the embedded browser view is suppressed —
 *  the OS-level WebContentsView would otherwise float above this DOM overlay. */
function WidePlanDialog() {
  const { t } = useI18n();
  const widePanelOpen = useSessionStore((s) => s.widePanelOpen);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const planTabActive = useSessionStore((s) =>
    activeSessionId ? (s.planTabActiveBySession[activeSessionId] ?? false) : false,
  );
  const planText = useSessionStore((s) =>
    activeSessionId ? (s.planDrawerPlanBySession[activeSessionId] ?? null) : null,
  );
  const planApprovalPending = useSessionStore((s) =>
    activeSessionId ? !!s.pendingPlanApprovalBySession[activeSessionId] : false,
  );
  const closePlanDrawer = useSessionStore((s) => s.closePlanDrawer);

  const open = widePanelOpen && planTabActive && !!planText;
  // Full-window DOM overlay: the browser view must hide while it's up (no
  // popup ref — the overlay always "overlaps").
  useSuppressBrowserView(open);

  if (!open) return null;
  return (
    <div className="fixed inset-x-0 top-10 bottom-0 z-50 flex flex-col bg-surface">
      <Suspense
        fallback={
          <div className="flex h-full items-center justify-center text-[11px] text-content-subtle">
            {t("layout.loadingPlan")}
          </div>
        }
      >
        <PlanViewer
          plan={planText!}
          sessionId={activeSessionId!}
          isApprovalPending={planApprovalPending}
          onClose={() => activeSessionId && closePlanDrawer(activeSessionId)}
        />
      </Suspense>
    </div>
  );
}

/** The editor half: OpenTabsBar (only in tabs editor-mode, and not when
 *  `hideTabsBar` — the unified center bar passes that since it already
 *  renders the file tabs) + the active tab's content. Resolves the project
 *  path from the active project so FileEditor can show relative paths in
 *  its toolbar. When the plan tab is active, renders PlanViewer instead of
 *  FileEditor. */
function EditorColumn({
  filePath,
  hideTabsBar = false,
  tallTabsBar = false,
  tabsTrailing,
  frozen,
}: {
  filePath: string | null;
  hideTabsBar?: boolean;
  /** Align OpenTabsBar height to 40px (`h-10`) when sitting next to SplitChatHeader. */
  tallTabsBar?: boolean;
  /** Optional trailing controls rendered at the right end of OpenTabsBar. */
  tabsTrailing?: ReactNode;
  /** Optional frozen snapshot used exclusively while the editor surface is
   *  fading out, keeping the outgoing file/plan mounted intact across a
   *  cross-project or cross-session tab switch. */
  frozen?: EditorExitSnapshot;
}) {
  const { t } = useI18n();
  const editorMode = useSessionStore((s) => s.ideEditorMode);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);

  // Plan tab state: when planTabActive is true and there's plan text, render
  // PlanViewer instead of FileEditor.
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const planText = useSessionStore(
    (s) => (activeSessionId ? s.planDrawerPlanBySession[activeSessionId] ?? null : null),
  );
  const planTabActive = useSessionStore(
    (s) => (activeSessionId ? s.planTabActiveBySession[activeSessionId] ?? false : false),
  );
  // Whether an ExitPlanMode approval is pending for this session - passed to
  // PlanViewer so its save action knows to stage the draft for the approval
  // sheet (vs. just updating the local view for a historical plan).
  const planApprovalPending = useSessionStore(
    (s) => (activeSessionId ? !!s.pendingPlanApprovalBySession[activeSessionId] : false),
  );
  const closePlanDrawer = useSessionStore((s) => s.closePlanDrawer);

  const effectivePlanText = frozen ? frozen.planText : planText;
  const effectivePlanTabActive = frozen ? frozen.planTabActive : planTabActive;
  const effectivePlanSessionId = frozen ? frozen.planSessionId : activeSessionId;
  const effectivePlanApprovalPending = frozen ? frozen.planApprovalPending : planApprovalPending;
  const showPlan = effectivePlanTabActive && !!effectivePlanText && !!effectivePlanSessionId;

  const liveProjectPath = useMemo(() => {
    if (!activeProjectId) return null;
    return projects.find((p) => p.id === activeProjectId)?.path ?? null;
  }, [activeProjectId, projects]);
  const projectPath = frozen ? frozen.projectPath : liveProjectPath;

  return (
    <>
      {!hideTabsBar && editorMode === "tabs" && (
        <OpenTabsBar tall={tallTabsBar} trailing={tabsTrailing} />
      )}
      <div data-file-editor={showPlan ? "true" : undefined} className="min-h-0 flex-1">
        {showPlan ? (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-content-subtle">
                {t("layout.loadingEditor")}
              </div>
            }
          >
            <PlanViewer
              plan={effectivePlanText!}
              sessionId={effectivePlanSessionId!}
              isApprovalPending={effectivePlanApprovalPending}
              onClose={() => effectivePlanSessionId && closePlanDrawer(effectivePlanSessionId)}
            />
          </Suspense>
        ) : filePath && projectPath ? (
          <Suspense
            fallback={
              <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-content-subtle">
                {t("layout.loadingEditor")}
              </div>
            }
          >
            {/* NOT keyed by filePath: the editor is persistent and swaps
                models on file switches (see EditPane / editorModelCache) —
                a full remount per file would stutter. */}
            <FileEditor filePath={filePath} projectPath={projectPath} />
          </Suspense>
        ) : (
          <div className="flex h-full items-center justify-center text-[11px] text-content-subtle">
            {t("layout.noProjectPath")}
          </div>
        )}
      </div>
    </>
  );
}
