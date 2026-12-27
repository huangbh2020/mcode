import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import {
  setBrowserStageRect,
  shouldSuppressBrowserView,
  subscribeOcclusion,
  getOcclusionVersion,
} from "@renderer/lib/browserOcclusion.js";
import {
  useSessionStore,
  resolveProjectIdByPath,
  type BrowserTab,
  type BrowserConsoleLogEntry,
} from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { isBlankBrowserUrl, normalizeBrowserUrl } from "@renderer/lib/browserUrl.js";
import { fileHrefToPath } from "@renderer/lib/fileLink.js";
import {
  resolveBrowserDeviceSpec,
  BROWSER_ADDRESS_HISTORY_SETTING_KEY,
  BROWSER_BOOKMARKS_SETTING_KEY,
  type PickedElement,
  type BrowserDevicePreset,
  type BrowserOrientation,
  type BrowserPickBehavior,
  type BrowserBookmarkEntry,
  type BrowserHistoryEntry,
  type BrowserAuthRequest,
  type BrowserDownloadProgress,
  type BrowserFindResultPayload,
  type BrowserShortcutAction,
} from "@contracts/ipc";
import { IconAlertTriangle, IconRefresh, IconTarget, IconX } from "@renderer/lib/icons.js";
import { BrowserToolbar } from "./BrowserToolbar.js";
import { DeviceToolbar } from "./DeviceToolbar.js";
import { BrowserTabs, type BrowserTabDisplay } from "./BrowserTabs.js";
import { BrowserStartPage } from "./BrowserStartPage.js";
import { BrowserFindBar } from "./BrowserFindBar.js";
import { BrowserConsoleDrawer } from "./BrowserConsoleDrawer.js";
import { PickedElementsBar } from "./PickedElementsBar.js";
import { DownloadBar } from "./DownloadBar.js";
import { AuthPromptDialog } from "./AuthPromptDialog.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

export type BrowserMode = "overlay" | "sidebar";

export interface BrowserPanelProps {
  mode: BrowserMode;
}

const EMPTY_CONSOLE_ERRORS: BrowserConsoleLogEntry[] = [];
const EMPTY_CLOSED_TABS: Array<{ url: string; title: string }> = [];

function tabViewportDims(tab: BrowserTab): { width: number; height: number } | null {
  if (tab.device === "desktop") return null;
  const spec = resolveBrowserDeviceSpec(tab.device, {
    width: tab.customWidth,
    height: tab.customHeight,
  });
  const landscape = tab.orientation === "landscape";
  return {
    width: landscape ? spec.height : spec.width,
    height: landscape ? spec.width : spec.height,
  };
}

function newTabId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `t-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

export function BrowserPanel({ mode }: BrowserPanelProps) {
  const { t } = useI18n();
  // Layout / mode state
  const open = useSessionStore((s) => s.browserPanelOpen);
  const setOpen = useSessionStore((s) => s.setBrowserPanelOpen);
  const setRightOpen = useSessionStore((s) => s.setRightOpen);
  const setRightPanelTab = useSessionStore((s) => s.setRightPanelTab);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);
  const enqueueChatElement = useSessionStore((s) => s.enqueueChatElement);
  const pickedItems = useSessionStore((s) => s.browserPickedElements);
  const activePickedId = useSessionStore((s) => s.activeBrowserPickedId);
  const upsertBrowserPickedElement = useSessionStore((s) => s.upsertBrowserPickedElement);
  const updateBrowserPickedComment = useSessionStore((s) => s.updateBrowserPickedComment);
  const removeBrowserPickedElement = useSessionStore((s) => s.removeBrowserPickedElement);
  const clearBrowserPickedElements = useSessionStore((s) => s.clearBrowserPickedElements);
  const setActiveBrowserPickedId = useSessionStore((s) => s.setActiveBrowserPickedId);
  const pickBehavior = useSessionStore((s) => s.browserPickBehavior);
  const setPickBehavior = useSessionStore((s) => s.setBrowserPickBehavior);
  const locale = useSessionStore((s) => s.locale);
  const enqueueChatElementAnnotations = useSessionStore((s) => s.enqueueChatElementAnnotations);
  const setBrowserTabCount = useSessionStore((s) => s.setBrowserTabCount);
  const deviceToolbarOpen = useSessionStore((s) => s.browserDeviceToolbarOpen);
  const setDeviceToolbarOpen = useSessionStore((s) => s.setBrowserDeviceToolbarOpen);
  const suppressed = useSessionStore((s) => s.browserViewSuppressed);
  const browserResizing = useSessionStore((s) => s.browserResizing);
  const searchEngine = useSessionStore((s) => s.browserSearchEngine);

  // Lifted browser state (survives sidebar <-> overlay mode switches)
  const tabs = useSessionStore((s) => s.browserTabs);
  const activeTabId = useSessionStore((s) => s.browserActiveTabId);
  const setTabs = useSessionStore((s) => s.setBrowserTabs);
  const setActiveTabId = useSessionStore((s) => s.setBrowserActiveTabId);
  const addTab = useSessionStore((s) => s.addBrowserTab);
  const adoptAgentBrowserTab = useSessionStore((s) => s.adoptAgentBrowserTab);
  const patchTabInStore = useSessionStore((s) => s.patchBrowserTab);
  const patchTabById = useSessionStore((s) => s.patchBrowserTabById);
  const clearConsoleErrors = useSessionStore((s) => s.clearBrowserConsoleErrors);
  const downloads = useSessionStore((s) => s.browserDownloads);
  const upsertDownload = useSessionStore((s) => s.upsertBrowserDownload);
  const removeDownload = useSessionStore((s) => s.removeBrowserDownload);
  const authRequest = useSessionStore((s) => s.browserAuthRequest);
  const setAuthRequest = useSessionStore((s) => s.setBrowserAuthRequest);
  const pushClosedTab = useSessionStore((s) => s.pushClosedBrowserTab);
  const popClosedTab = useSessionStore((s) => s.popClosedBrowserTab);
  const closedTabs = useSessionStore(
    (s) => s.closedBrowserTabsByProject[s.activeProjectId ?? "__global__"] ?? EMPTY_CLOSED_TABS,
  );
  const setCommandPaletteOpen = useSessionStore((s) => s.setCommandPaletteOpen);

  // Effective visibility: respects session-scoped right tabs shadowing the
  // global tab AND right-edge peek drawer visibility.
  const settingsOpen = useSessionStore((s) => s.settingsOpen);
  const schedPageOpen = useSessionStore((s) => s.schedPageOpen);
  const rightOpen = useSessionStore((s) => s.rightOpen);
  const rightPeekOpen = useSessionStore((s) => s.rightPeekOpen);
  const rightPanelTab = useSessionStore((s) => s.rightPanelTab);
  const activeSessionRightTab = useSessionStore((s) =>
    s.activeSessionId ? (s.sessionRightTabsBySession[s.activeSessionId]?.active ?? null) : null,
  );
  const effectiveRightTab = activeSessionRightTab ?? rightPanelTab;
  const isSidebarVisible = !open && (rightOpen || rightPeekOpen) && effectiveRightTab === "browser";
  const isActive =
    settingsOpen || schedPageOpen ? false : mode === "overlay" ? open : isSidebarVisible;

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
  const pendingBrowserUrl = useSessionStore((s) => s.pendingBrowserUrl);
  const projectPath = activeProjectId
    ? (projects.find((p) => p.id === activeProjectId)?.path ?? null)
    : null;

  const isStartPage = !!activeTab && isBlankBrowserUrl(activeTab.url) && !activeTab.loading;
  const isErrorPage = !!activeTab && (Boolean(activeTab.loadError) || Boolean(activeTab.crashed));
  const shouldShowNativeView =
    isActive &&
    !!activeTab &&
    !activeTab.lazy &&
    Boolean(activeTab.browserId) &&
    !isStartPage &&
    !isErrorPage;

  // Local UI state
  const [freezeFrame, setFreezeFrame] = useState<{
    browserId: string;
    data: string;
    rect: { left: number; top: number; width: number; height: number } | null;
  } | null>(null);
  const [history, setHistory] = useState<BrowserHistoryEntry[]>([]);
  const [bookmarks, setBookmarks] = useState<BrowserBookmarkEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pickFlash, setPickFlash] = useState(0);
  const [flashPreview, setFlashPreview] = useState<PickedElement | null>(null);
  const [deviceFitScale, setDeviceFitScale] = useState<number>(1);

  // Find-in-page state
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchCase, setFindMatchCase] = useState(false);
  const [findActiveMatch, setFindActiveMatch] = useState(0);
  const [findTotalMatches, setFindTotalMatches] = useState(0);

  // Console errors drawer state
  const [consoleOpen, setConsoleOpen] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const lastBoundsRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const deviceToolbarOpenRef = useRef(deviceToolbarOpen);
  deviceToolbarOpenRef.current = deviceToolbarOpen;
  const shouldShowNativeViewRef = useRef(shouldShowNativeView);
  shouldShowNativeViewRef.current = shouldShowNativeView;
  const tabsRef = useRef<BrowserTab[]>(tabs);
  const activeTabIdRef = useRef<string | null>(activeTabId);
  const downloadTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const creatingTabRef = useRef(false);
  const materializingIdsRef = useRef(new Set<string>());
  const freezeSeqRef = useRef(0);
  const menuFrozenRef = useRef(false);

  tabsRef.current = tabs;
  activeTabIdRef.current = activeTabId;

  /** Send the placeholder div's window-relative rect to main for the active
   *  tab's view. In device emulation mode, scales the view proportionally to
   *  fit a narrow sidebar stage instead of distorting CSS breakpoints. */
  const syncBounds = useCallback(() => {
    const id = activeTabIdRef.current;
    const tab = tabsRef.current.find((item) => item.id === id);
    const stage = stageRef.current;
    if (!tab || !tab.browserId || !stage) return;
    const r = stage.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) {
      setBrowserStageRect(null);
      return;
    }
    setBrowserStageRect({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });

    const dims =
      deviceToolbarOpenRef.current && tab.device !== "desktop" ? tabViewportDims(tab) : null;
    let viewW: number;
    let viewH: number;
    let viewX: number;
    let viewY: number;
    let fitScale = 1;

    if (dims) {
      fitScale = Math.min(1, r.width / dims.width, r.height / dims.height);
      viewW = Math.max(1, Math.round(dims.width * fitScale));
      viewH = Math.max(1, Math.round(dims.height * fitScale));
      viewX = Math.round(r.left + (r.width - viewW) / 2);
      viewY = Math.round(r.top + (r.height - viewH) / 2);
    } else {
      viewW = r.width;
      viewH = r.height;
      viewX = Math.round(r.left);
      viewY = Math.round(r.top);
    }

    setDeviceFitScale((prev) => (Math.abs(prev - fitScale) > 0.005 ? fitScale : prev));

    const bounds = { x: viewX, y: viewY, w: Math.round(viewW), h: Math.round(viewH) };
    const prev = lastBoundsRef.current;
    if (
      prev &&
      prev.x === bounds.x &&
      prev.y === bounds.y &&
      prev.w === bounds.w &&
      prev.h === bounds.h
    ) {
      return;
    }
    lastBoundsRef.current = bounds;
    void api.browser.setBounds({
      browserId: tab.browserId,
      x: bounds.x,
      y: bounds.y,
      width: bounds.w,
      height: bounds.h,
    });
    if (dims) {
      void api.browser.setDevice({
        browserId: tab.browserId,
        device: tab.device,
        width: tab.customWidth,
        height: tab.customHeight,
        orientation: tab.orientation ?? "portrait",
        viewportWidth: dims.width,
        viewportHeight: dims.height,
        scale: fitScale,
      });
    }
  }, []);

  const showActiveViewRef = useRef<(attempt?: number) => void>(() => {});
  const showActiveView = useCallback(
    (attempt = 0) => {
      if (!shouldShowNativeViewRef.current) return;
      const stage = stageRef.current;
      const r = stage ? stage.getBoundingClientRect() : null;
      if (!r || r.width < 1 || r.height < 1) {
        if (attempt < 60) {
          requestAnimationFrame(() => showActiveViewRef.current(attempt + 1));
          return;
        }
      } else {
        lastBoundsRef.current = null;
        syncBounds();
      }
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (tab?.browserId && shouldShowNativeViewRef.current) {
        void api.browser.show({ browserId: tab.browserId });
      }
      requestAnimationFrame(syncBounds);
    },
    [syncBounds],
  );
  useEffect(() => {
    showActiveViewRef.current = (attempt?: number) => showActiveView(attempt ?? 0);
  }, [showActiveView]);

  const freezeViewForMenu = useCallback(async () => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (!tab || !tab.browserId || !shouldShowNativeViewRef.current) return;
    menuFrozenRef.current = true;
    const stage = stageRef.current;
    const viewBounds = lastBoundsRef.current;
    const stageRect = stage?.getBoundingClientRect() ?? null;
    const rect =
      stageRect && viewBounds && stageRect.width > 0
        ? {
            left: viewBounds.x - stageRect.left,
            top: viewBounds.y - stageRect.top,
            width: viewBounds.w,
            height: viewBounds.h,
          }
        : null;
    const seq = ++freezeSeqRef.current;
    const cap = await api.browser.captureFrame({ browserId: tab.browserId }).catch(() => null);
    if (freezeSeqRef.current !== seq) return;
    const still = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (!still || still.browserId !== tab.browserId) return;
    if (cap?.ok && cap.data) {
      setFreezeFrame({ browserId: tab.browserId, data: cap.data, rect });
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      if (freezeSeqRef.current !== seq) {
        setFreezeFrame(null);
        return;
      }
    }
    void api.browser.hide({ browserId: tab.browserId });
    void api.browser.setSuppressed({ suppressed: true });
  }, []);

  const unfreezeViewForMenu = useCallback(() => {
    menuFrozenRef.current = false;
    lastBoundsRef.current = null;
    void api.browser.setSuppressed({ suppressed: false });
    if (shouldShowNativeViewRef.current) {
      showActiveView();
    }
    const seq = ++freezeSeqRef.current;
    window.setTimeout(() => {
      if (freezeSeqRef.current === seq) setFreezeFrame(null);
    }, 150);
  }, [showActiveView]);

  useEffect(() => {
    setFreezeFrame(null);
    setFindOpen(false);
    setFindQuery("");
    setFindActiveMatch(0);
    setFindTotalMatches(0);
  }, [activeTabId]);

  useEffect(() => {
    setError(null);
    setFlashPreview(null);
    clearBrowserPickedElements();
    setConsoleOpen(false);
    lastBoundsRef.current = null;
  }, [activeProjectId, clearBrowserPickedElements]);

  useEffect(() => {
    const browserId = activeTab?.browserId;
    if (!browserId || !isActive) return;
    const pins = pickedItems.map((item) => ({
      pickId: item.id,
      comment: item.comment,
    }));
    void api.browser.syncPickPins({ browserId, pins }).catch(() => {});
  }, [activeTab?.browserId, isActive, pickedItems]);

  /** Spawn a WebContentsView for a tab (used for lazy restored tabs or first
   *  navigation from a zero-cost Start Page tab). Returns the live browserId. */
  const ensureTabView = useCallback(
    async (tab: BrowserTab, targetUrl?: string): Promise<string | null> => {
      if (tab.browserId) return tab.browserId;
      if (!projectPath) {
        setError(t("browser.selectProjectFirst"));
        return null;
      }
      if (materializingIdsRef.current.has(tab.id)) return null;
      const targetPid = useSessionStore.getState().activeProjectId;
      materializingIdsRef.current.add(tab.id);
      try {
        const res = await api.browser.create({ projectPath });
        if (!res.ok) {
          setError(res.error);
          return null;
        }
        const browserId = res.browserId;
        const navUrl = targetUrl ?? tab.url;
        patchTabById(
          tab.id,
          {
            browserId,
            lazy: false,
            loadError: null,
            crashed: false,
            ...(targetUrl ? { url: targetUrl } : {}),
          },
          targetPid,
        );
        if (useSessionStore.getState().activeProjectId === targetPid) {
          tabsRef.current = tabsRef.current.map((item) =>
            item.id === tab.id
              ? {
                  ...item,
                  browserId,
                  lazy: false,
                  loadError: null,
                  crashed: false,
                  ...(targetUrl ? { url: targetUrl } : {}),
                }
              : item,
          );
        }
        if (navUrl && !isBlankBrowserUrl(navUrl)) {
          void api.browser.loadUrl({ browserId, url: navUrl });
        }
        setError(null);
        return browserId;
      } finally {
        materializingIdsRef.current.delete(tab.id);
      }
    },
    [projectPath, patchTabById, t],
  );

  /** Create a new tab. When no initialUrl is given, creates a zero-cost Start
   *  Page tab (no WebContentsView spawned until user navigates — instant open,
   *  zero white flash). When initialUrl IS given, creates and loads the view
   *  immediately. */
  const createTab = useCallback(
    async (initialUrl?: string): Promise<BrowserTab | null> => {
      const targetPid = useSessionStore.getState().activeProjectId;
      const prevId = activeTabIdRef.current;
      const prevTab = prevId ? tabsRef.current.find((item) => item.id === prevId) : null;
      if (prevTab?.browserId) {
        if (prevTab.pickMode) {
          void api.browser.setPickMode({ browserId: prevTab.browserId, enabled: false });
          patchTabInStore(prevTab.browserId, { pickMode: false });
        }
        void api.browser.hide({ browserId: prevTab.browserId });
      }

      if (!initialUrl || isBlankBrowserUrl(initialUrl)) {
        const tab: BrowserTab = {
          id: newTabId(),
          browserId: "",
          url: "",
          title: "",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          pickMode: false,
          device: "desktop",
          zoomFactor: 1,
        };
        addTab(tab, targetPid);
        setActiveTabId(tab.id, targetPid);
        if (useSessionStore.getState().activeProjectId === targetPid) {
          tabsRef.current = [...tabsRef.current, tab];
          activeTabIdRef.current = tab.id;
        }
        setError(null);
        return tab;
      }

      if (!projectPath) {
        setError(t("browser.selectProjectFirst"));
        return null;
      }
      const res = await api.browser.create({ projectPath });
      if (!res.ok) {
        setError(res.error);
        return null;
      }
      const browserId = res.browserId;
      const tab: BrowserTab = {
        id: newTabId(),
        browserId,
        url: initialUrl,
        title: "",
        loading: true,
        canGoBack: false,
        canGoForward: false,
        pickMode: false,
        device: "desktop",
        zoomFactor: 1,
      };
      void api.browser.loadUrl({ browserId, url: initialUrl });
      addTab(tab, targetPid);
      setActiveTabId(tab.id, targetPid);
      if (useSessionStore.getState().activeProjectId === targetPid) {
        tabsRef.current = [...tabsRef.current, tab];
        activeTabIdRef.current = tab.id;
        setError(null);
        shouldShowNativeViewRef.current = isActive;
        if (isActive) showActiveView();
      }
      return tab;
    },
    [projectPath, addTab, setActiveTabId, patchTabInStore, showActiveView, isActive, t],
  );

  const adoptWindowOpenTab = useCallback(
    (
      browserId: string,
      info: { url?: string; title?: string; background?: boolean; projectPath?: string },
    ) => {
      const st = useSessionStore.getState();
      const targetPid = info.projectPath
        ? resolveProjectIdByPath(st.projects, info.projectPath)
        : null;
      if (targetPid && targetPid !== st.activeProjectId) {
        adoptAgentBrowserTab(browserId, {
          url: info.url,
          title: info.title,
          loading: true,
          projectId: targetPid,
        });
        return;
      }
      if (tabsRef.current.some((item) => item.browserId === browserId)) return;
      const tab: BrowserTab = {
        id: newTabId(),
        browserId,
        url: typeof info.url === "string" ? info.url : "",
        title: typeof info.title === "string" ? info.title : "",
        loading: true,
        canGoBack: false,
        canGoForward: false,
        pickMode: false,
        device: "desktop",
        zoomFactor: 1,
      };
      addTab(tab);
      tabsRef.current = [...tabsRef.current, tab];
      if (info.background) return;
      const prevId = activeTabIdRef.current;
      const prevTab = prevId ? tabsRef.current.find((item) => item.id === prevId) : null;
      if (prevTab?.browserId) {
        if (prevTab.pickMode) {
          void api.browser.setPickMode({ browserId: prevTab.browserId, enabled: false });
          patchTabInStore(prevTab.browserId, { pickMode: false });
        }
        void api.browser.hide({ browserId: prevTab.browserId });
      }
      setActiveTabId(tab.id);
      activeTabIdRef.current = tab.id;
      shouldShowNativeViewRef.current = isActive;
      if (isActive) showActiveView();
    },
    [addTab, adoptAgentBrowserTab, setActiveTabId, patchTabInStore, showActiveView, isActive],
  );

  // First open with no tabs: create an instant Start Page tab (or load pending URL).
  useEffect(() => {
    if (!isActive) return;
    if (tabs.length > 0) return;
    if (creatingTabRef.current) return;
    creatingTabRef.current = true;
    const pending = useSessionStore.getState().pendingBrowserUrl;
    if (pending) useSessionStore.setState({ pendingBrowserUrl: null });
    void createTab(pending ?? undefined)
      .catch(() => {
        if (pending) useSessionStore.setState({ pendingBrowserUrl: pending });
      })
      .finally(() => {
        creatingTabRef.current = false;
      });
  }, [isActive, tabs.length, createTab]);

  // External "open URL in browser" staged URL
  useEffect(() => {
    if (!isActive || !pendingBrowserUrl) return;
    if (tabs.length === 0) return;
    const url = pendingBrowserUrl;
    if (useSessionStore.getState().pendingBrowserUrl !== url) return;
    useSessionStore.setState({ pendingBrowserUrl: null });
    void createTab(url);
  }, [isActive, tabs.length, pendingBrowserUrl, createTab]);

  // Lazy-materialize a restored tab when it becomes active & visible.
  useEffect(() => {
    if (!isActive || !activeTab || !activeTab.lazy || !activeTab.url) return;
    const targetPid = activeProjectId;
    void ensureTabView(activeTab).then((bid) => {
      if (
        bid &&
        activeTabIdRef.current === activeTab.id &&
        useSessionStore.getState().activeProjectId === targetPid
      ) {
        shouldShowNativeViewRef.current = true;
        showActiveView();
      }
    });
  }, [isActive, activeProjectId, activeTab, ensureTabView, showActiveView]);

  // Show/hide the active tab's native view based on shouldShowNativeView.
  const prevShownBrowserIdRef = useRef<string | null>(null);
  const activeBrowserId = activeTab?.browserId || null;
  useEffect(() => {
    const prevBrowserId = prevShownBrowserIdRef.current;
    if (prevBrowserId && prevBrowserId !== activeBrowserId) {
      void api.browser.hide({ browserId: prevBrowserId });
      prevShownBrowserIdRef.current = null;
    }
    if (!shouldShowNativeView) {
      setBrowserStageRect(null);
      if (!isActive) void api.browser.setSuppressed({ suppressed: false });
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (tab?.browserId) {
        if (tab.pickMode && !isActive) {
          void api.browser.setPickMode({ browserId: tab.browserId, enabled: false });
          patchTabInStore(tab.browserId, { pickMode: false });
        }
        void api.browser.hide({ browserId: tab.browserId });
      }
      prevShownBrowserIdRef.current = null;
      return;
    }
    if (!menuFrozenRef.current) {
      prevShownBrowserIdRef.current = activeBrowserId;
      showActiveView();
    }
  }, [shouldShowNativeView, isActive, activeTabId, activeBrowserId, showActiveView, patchTabInStore]);

  // Smooth freeze while dragging the right-panel resize divider so the OS
  // WebContentsView never jitters or steals pointer events mid-drag.
  const prevResizingRef = useRef(false);
  useEffect(() => {
    const was = prevResizingRef.current;
    prevResizingRef.current = browserResizing;
    if (!isActive) return;
    if (browserResizing && !was && shouldShowNativeViewRef.current) {
      void freezeViewForMenu();
    } else if (!browserResizing && was) {
      unfreezeViewForMenu();
    }
  }, [browserResizing, isActive, freezeViewForMenu, unfreezeViewForMenu]);

  // Occlusion reconcile: freeze into snapshot instead of white-blank hide when
  // an overlapping DOM popup/dialog opens over the stage.
  const occlusionVersion = useSyncExternalStore(subscribeOcclusion, getOcclusionVersion);
  const prevSuppressedRef = useRef(0);
  const occlusionFrozenRef = useRef(false);
  const reconcileBrowserOcclusion = useCallback(() => {
    if (!isActive || !shouldShowNativeViewRef.current) return;
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (!tab?.browserId) return;
    const prev = prevSuppressedRef.current;
    prevSuppressedRef.current = suppressed;
    if (suppressed === 0) {
      if (prev > 0 || occlusionFrozenRef.current) {
        occlusionFrozenRef.current = false;
        unfreezeViewForMenu();
      }
      return;
    }
    if (shouldSuppressBrowserView()) {
      if (!occlusionFrozenRef.current) {
        occlusionFrozenRef.current = true;
        void freezeViewForMenu();
      }
    } else if (occlusionFrozenRef.current) {
      occlusionFrozenRef.current = false;
      unfreezeViewForMenu();
    }
  }, [suppressed, isActive, freezeViewForMenu, unfreezeViewForMenu, occlusionVersion]);

  useEffect(() => {
    reconcileBrowserOcclusion();
  }, [reconcileBrowserOcclusion]);
  const reconcileRef = useRef(reconcileBrowserOcclusion);
  reconcileRef.current = reconcileBrowserOcclusion;

  // Hide active view on unmount
  useEffect(() => {
    return () => {
      setBrowserStageRect(null);
      void api.browser.setSuppressed({ suppressed: false });
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (tab?.browserId) {
        if (tab.pickMode) {
          void api.browser.setPickMode({ browserId: tab.browserId, enabled: false });
        }
        void api.browser.hide({ browserId: tab.browserId });
      }
    };
  }, []);

  // ResizeObserver -> syncBounds + occlusion reconcile (rAF-throttled)
  useEffect(() => {
    if (!shouldShowNativeView) return;
    const stage = stageRef.current;
    if (!stage) return;
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!menuFrozenRef.current) syncBounds();
        reconcileRef.current();
      });
    };
    const ro = new ResizeObserver(schedule);
    ro.observe(stage);
    stage.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    raf = requestAnimationFrame(syncBounds);
    // Re-sync after right-peek drawer slide-in transition finishes (300ms)
    const peekSettle = rightPeekOpen ? window.setTimeout(schedule, 320) : 0;
    return () => {
      cancelAnimationFrame(raf);
      if (peekSettle) window.clearTimeout(peekSettle);
      ro.disconnect();
      stage.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [shouldShowNativeView, syncBounds, rightPeekOpen]);

  // Address history & bookmarks
  const refreshHistory = useCallback(() => {
    void api.setting
      .get({ key: BROWSER_ADDRESS_HISTORY_SETTING_KEY })
      .then((res) => {
        try {
          const parsed = res.value ? JSON.parse(res.value) : [];
          setHistory(Array.isArray(parsed) ? parsed : []);
        } catch {
          setHistory([]);
        }
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    refreshHistory();
  }, [refreshHistory]);

  const refreshBookmarks = useCallback(() => {
    void api.setting
      .get({ key: BROWSER_BOOKMARKS_SETTING_KEY })
      .then((res) => {
        try {
          const parsed = res.value ? JSON.parse(res.value) : [];
          setBookmarks(Array.isArray(parsed) ? parsed : []);
        } catch {
          setBookmarks([]);
        }
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    refreshBookmarks();
  }, [refreshBookmarks]);

  const handleToggleBookmark = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (!tab || isBlankBrowserUrl(tab.url)) return;
    const already = bookmarks.some((b) => b.url === tab.url);
    const req = already
      ? api.browser.bookmarkRemove({ url: tab.url })
      : api.browser.bookmarkAdd({ url: tab.url, title: tab.title });
    void req.then(refreshBookmarks);
  }, [bookmarks, refreshBookmarks]);

  const handleRemoveBookmark = useCallback(
    (url: string) => {
      void api.browser.bookmarkRemove({ url }).then(refreshBookmarks);
    },
    [refreshBookmarks],
  );

  const handleMoreMenuOpenChange = useCallback(
    (menuOpen: boolean) => {
      if (!isActive) return;
      if (menuOpen) {
        refreshBookmarks();
        void freezeViewForMenu();
      } else {
        unfreezeViewForMenu();
      }
    },
    [isActive, freezeViewForMenu, unfreezeViewForMenu, refreshBookmarks],
  );

  // Download actions (store-backed so they survive container swaps)
  const handleDownloadOpen = useCallback((downloadId: string) => {
    void api.browser.downloadAction({ downloadId, action: "open" });
  }, []);
  const handleDownloadReveal = useCallback((downloadId: string) => {
    void api.browser.downloadAction({ downloadId, action: "reveal" });
  }, []);
  const handleDownloadDismiss = useCallback(
    (downloadId: string) => {
      const timer = downloadTimersRef.current.get(downloadId);
      if (timer) {
        clearTimeout(timer);
        downloadTimersRef.current.delete(downloadId);
      }
      removeDownload(downloadId);
    },
    [removeDownload],
  );

  const handleClearCache = useCallback(() => {
    void api.browser.clearCache();
  }, []);
  const handleClearCookies = useCallback(() => {
    void api.browser.clearCookies();
  }, []);

  useEffect(() => {
    const timers = downloadTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Navigation & actions
  const handleNavigate = useCallback(
    (raw: string) => {
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (!tab) return;
      const u = normalizeBrowserUrl(raw, searchEngine);
      if (isBlankBrowserUrl(u)) {
        if (tab.browserId) {
          void api.browser.hide({ browserId: tab.browserId });
          void api.browser.loadUrl({ browserId: tab.browserId, url: "about:blank" });
        }
        patchTabById(tab.id, { url: "", title: "", loading: false, loadError: null, crashed: false });
        return;
      }
      if (!tab.browserId) {
        const targetPid = useSessionStore.getState().activeProjectId;
        patchTabById(tab.id, { url: u, loading: true, loadError: null, crashed: false }, targetPid);
        void ensureTabView(tab, u).then((bid) => {
          if (
            bid &&
            activeTabIdRef.current === tab.id &&
            useSessionStore.getState().activeProjectId === targetPid
          ) {
            shouldShowNativeViewRef.current = true;
            showActiveView();
          }
        });
        return;
      }
      patchTabInStore(tab.browserId, {
        url: u,
        loading: true,
        loadError: null,
        crashed: false,
        consoleErrors: [],
      });
      void api.browser.loadUrl({ browserId: tab.browserId, url: u });
      shouldShowNativeViewRef.current = isActive;
      if (isActive) showActiveView();
    },
    [searchEngine, patchTabById, patchTabInStore, ensureTabView, showActiveView, isActive],
  );

  const handleOpenUrlSmart = useCallback(
    (raw: string) => {
      const active = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (active && isBlankBrowserUrl(active.url)) {
        handleNavigate(raw);
        return;
      }
      void createTab(normalizeBrowserUrl(raw, searchEngine));
    },
    [handleNavigate, createTab, searchEngine],
  );

  const handleOpenUrlNewTab = useCallback(
    (raw: string) => {
      void createTab(normalizeBrowserUrl(raw, searchEngine));
    },
    [createTab, searchEngine],
  );

  const handleBack = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (tab?.browserId) void api.browser.goBack({ browserId: tab.browserId });
  }, []);
  const handleForward = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (tab?.browserId) void api.browser.goForward({ browserId: tab.browserId });
  }, []);
  const handleReload = useCallback(
    (ignoreCache = false) => {
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (!tab) return;
      if (!tab.browserId) {
        if (!isBlankBrowserUrl(tab.url)) handleNavigate(tab.url);
        return;
      }
      patchTabInStore(tab.browserId, { loadError: null, crashed: false, loading: true });
      if (tab.crashed && tab.url) {
        void api.browser.loadUrl({ browserId: tab.browserId, url: tab.url });
      } else {
        void api.browser.reload({ browserId: tab.browserId, ignoreCache });
      }
      shouldShowNativeViewRef.current = isActive;
      if (isActive) showActiveView();
    },
    [handleNavigate, patchTabInStore, isActive, showActiveView],
  );
  const handleStop = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (tab?.browserId) void api.browser.stop({ browserId: tab.browserId });
  }, []);

  const applyZoom = useCallback(
    (nextFactor: number) => {
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (!tab?.browserId) return;
      const clamped = Math.round(Math.min(2.5, Math.max(0.5, nextFactor)) * 100) / 100;
      void api.browser.setZoom({ browserId: tab.browserId, factor: clamped }).then((res) => {
        if (res.ok) patchTabInStore(tab.browserId, { zoomFactor: res.factor ?? clamped });
      });
    },
    [patchTabInStore],
  );
  const handleZoomIn = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    applyZoom((tab?.zoomFactor ?? 1) + 0.1);
  }, [applyZoom]);
  const handleZoomOut = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    applyZoom((tab?.zoomFactor ?? 1) - 0.1);
  }, [applyZoom]);
  const handleZoomReset = useCallback(() => applyZoom(1), [applyZoom]);

  const handleOpenDevTools = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (tab?.browserId) {
      void api.browser.openDevTools({ browserId: tab.browserId, mode: "detach" });
    }
  }, []);

  const handleOpenExternal = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (tab && !isBlankBrowserUrl(tab.url)) {
      void api.browser.openExternal({ url: tab.url });
    }
  }, []);

  // Find in page
  const handleOpenFind = useCallback(() => {
    setFindOpen(true);
  }, []);
  const handleCloseFind = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindActiveMatch(0);
    setFindTotalMatches(0);
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (tab?.browserId) {
      void api.browser.stopFindInPage({ browserId: tab.browserId, action: "clearSelection" });
    }
  }, []);
  const runFind = useCallback(
    (text: string, opts?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }) => {
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (!tab?.browserId) return;
      if (!text) {
        setFindActiveMatch(0);
        setFindTotalMatches(0);
        void api.browser.stopFindInPage({ browserId: tab.browserId, action: "clearSelection" });
        return;
      }
      void api.browser.findInPage({
        browserId: tab.browserId,
        text,
        forward: opts?.forward ?? true,
        findNext: opts?.findNext ?? false,
        matchCase: opts?.matchCase ?? findMatchCase,
      });
    },
    [findMatchCase],
  );

  const pickBehaviorRef = useRef(pickBehavior);
  pickBehaviorRef.current = pickBehavior;

  const handleTogglePickMode = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (!tab?.browserId) return;
    const next = !tab.pickMode;
    void api.browser
      .setPickMode({
        browserId: tab.browserId,
        enabled: next,
        locale,
        behavior: pickBehaviorRef.current,
      })
      .then((res) => {
        if (res.ok) patchTabInStore(tab.browserId, { pickMode: next });
      });
  }, [locale, patchTabInStore]);

  const handleSelectPickBehavior = useCallback(
    (nextBehavior: BrowserPickBehavior) => {
      setPickBehavior(nextBehavior);
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (!tab?.browserId) return;
      void api.browser
        .setPickMode({
          browserId: tab.browserId,
          enabled: true,
          locale,
          behavior: nextBehavior,
        })
        .then((res) => {
          if (res.ok && !tab.pickMode) {
            patchTabInStore(tab.browserId, { pickMode: true });
          }
        });
    },
    [locale, patchTabInStore, setPickBehavior],
  );

  const handleDeviceMenuOpenChange = useCallback(
    (menuOpen: boolean) => {
      if (!isActive) return;
      if (menuOpen) void freezeViewForMenu();
      else unfreezeViewForMenu();
    },
    [isActive, freezeViewForMenu, unfreezeViewForMenu],
  );

  const handleViewportChange = useCallback(
    (
      device: BrowserDevicePreset,
      opts?: { width?: number; height?: number; orientation?: BrowserOrientation },
    ) => {
      const tab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      if (!tab?.browserId) return;
      const orientation = opts?.orientation ?? "portrait";
      const customWidth = device === "custom" ? opts?.width : undefined;
      const customHeight = device === "custom" ? opts?.height : undefined;
      if (
        tab.device === device &&
        (tab.orientation ?? "portrait") === orientation &&
        (device !== "custom" ||
          (tab.customWidth === customWidth && tab.customHeight === customHeight))
      ) {
        return;
      }
      void api.browser
        .setDevice({
          browserId: tab.browserId,
          device,
          width: opts?.width,
          height: opts?.height,
          orientation,
        })
        .then((res) => {
          if (!res.ok) return;
          patchTabInStore(tab.browserId, {
            device,
            ...(device === "custom"
              ? { customWidth, customHeight }
              : { customWidth: undefined, customHeight: undefined }),
            orientation,
          });
          lastBoundsRef.current = null;
          requestAnimationFrame(syncBounds);
        });
    },
    [patchTabInStore, syncBounds],
  );

  const handleToggleDeviceToolbar = useCallback(() => {
    const opening = !deviceToolbarOpenRef.current;
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    if (!opening && tab && tab.device !== "desktop") {
      void handleViewportChange("desktop");
    }
    setDeviceToolbarOpen(opening);
    lastBoundsRef.current = null;
    requestAnimationFrame(syncBounds);
  }, [setDeviceToolbarOpen, handleViewportChange, syncBounds]);

  const handleHistoryMenuOpenChange = useCallback(
    (menuOpen: boolean) => {
      if (!isActive) return;
      if (menuOpen) void freezeViewForMenu();
      else unfreezeViewForMenu();
    },
    [isActive, freezeViewForMenu, unfreezeViewForMenu],
  );

  const handleRemoveHistoryEntry = useCallback(
    (url: string) => {
      void api.browser.historyRemove({ url }).then(() => refreshHistory());
    },
    [refreshHistory],
  );
  const handleClearHistory = useCallback(() => {
    void api.browser.historyClear({}).then(() => refreshHistory());
  }, [refreshHistory]);

  const handleAuthClose = useCallback(() => {
    setAuthRequest(null);
    if (!isActive) return;
    if (shouldShowNativeViewRef.current) {
      lastBoundsRef.current = null;
      showActiveView();
    }
  }, [setAuthRequest, isActive, showActiveView]);

  const handleSelectTab = useCallback(
    (id: string) => {
      if (id === activeTabIdRef.current) return;
      const oldTab = activeTabIdRef.current
        ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
        : null;
      const newTab = tabsRef.current.find((item) => item.id === id);
      if (!newTab) return;
      if (oldTab?.browserId) {
        if (oldTab.pickMode) {
          void api.browser.setPickMode({ browserId: oldTab.browserId, enabled: false });
          patchTabInStore(oldTab.browserId, { pickMode: false });
        }
        void api.browser.hide({ browserId: oldTab.browserId });
      }
      setActiveTabId(id);
      activeTabIdRef.current = id;
    },
    [patchTabInStore, setActiveTabId],
  );

  const handleCloseTab = useCallback(
    (id: string) => {
      const idx = tabsRef.current.findIndex((item) => item.id === id);
      if (idx === -1) return;
      const closing = tabsRef.current[idx];
      if (!isBlankBrowserUrl(closing.url)) {
        pushClosedTab({ url: closing.url, title: closing.title });
      }
      if (closing.browserId) {
        void api.browser.close({ browserId: closing.browserId });
      }
      const remaining = tabsRef.current.filter((item) => item.id !== id);
      if (remaining.length === 0) {
        // Closing the last tab opens a fresh Start Page tab instead of kicking
        // the user out of the browser panel.
        const fresh: BrowserTab = {
          id: newTabId(),
          browserId: "",
          url: "",
          title: "",
          loading: false,
          canGoBack: false,
          canGoForward: false,
          pickMode: false,
          device: "desktop",
          zoomFactor: 1,
        };
        setTabs([fresh]);
        setActiveTabId(fresh.id);
        tabsRef.current = [fresh];
        activeTabIdRef.current = fresh.id;
        lastBoundsRef.current = null;
        return;
      }
      setTabs(remaining);
      if (id === activeTabIdRef.current) {
        const nextTab = remaining[Math.min(idx, remaining.length - 1)];
        setActiveTabId(nextTab.id);
        tabsRef.current = remaining;
        activeTabIdRef.current = nextTab.id;
      }
    },
    [setTabs, setActiveTabId, pushClosedTab],
  );

  const handleReopenClosedTab = useCallback(() => {
    const entry = popClosedTab();
    if (!entry) return;
    void createTab(entry.url);
  }, [popClosedTab, createTab]);

  const handleNewTab = useCallback(() => {
    void createTab();
  }, [createTab]);

  // Fixed state machine: Browser is a global fixed tab on RightPanel.
  const handleReturnToSidebar = useCallback(() => {
    setOpen(false);
    setRightOpen(true);
    setRightPanelTab("browser");
  }, [setOpen, setRightOpen, setRightPanelTab]);

  const handleClose = useCallback(() => {
    if (mode === "overlay") setOpen(false);
  }, [mode, setOpen]);

  const handleSwitchMode = useCallback(() => {
    if (mode === "sidebar") {
      setOpen(true);
    } else {
      handleReturnToSidebar();
    }
  }, [mode, handleReturnToSidebar, setOpen]);

  const handleFocusPickedOnPage = useCallback((id: string) => {
    const browserId = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)?.browserId
      : undefined;
    if (!browserId) return;
    void api.browser.focusPickPin({ browserId, pickId: id }).catch(() => {});
  }, []);

  const handleRemovePicked = useCallback(
    (id: string) => {
      removeBrowserPickedElement(id);
    },
    [removeBrowserPickedElement],
  );
  const handleClearPicked = useCallback(
    () => clearBrowserPickedElements(),
    [clearBrowserPickedElements],
  );
  const handleAddPicked = useCallback(() => {
    const items = useSessionStore.getState().browserPickedElements;
    if (items.length === 0) {
      if (mode === "overlay") handleReturnToSidebar();
      return;
    }
    enqueueChatElementAnnotations(items);
    clearBrowserPickedElements();
    if (mode === "overlay") handleReturnToSidebar();
  }, [clearBrowserPickedElements, enqueueChatElementAnnotations, handleReturnToSidebar, mode]);

  // Send captured page console errors directly to the chat composer
  const handleSendConsoleToAi = useCallback(() => {
    const tab = activeTabIdRef.current
      ? tabsRef.current.find((item) => item.id === activeTabIdRef.current)
      : null;
    const logs = tab?.consoleErrors ?? [];
    if (!tab || logs.length === 0) return;
    const formatted = logs
      .map((e) => {
        const loc = e.sourceId ? ` (${e.sourceId}${e.line ? `:${e.line}` : ""})` : "";
        return `[${e.level.toUpperCase()}] ${e.message}${loc}`;
      })
      .join("\n");
    enqueueChatElement({
      selector: `console (${logs.length})`,
      outerHTML: formatted.slice(0, 4000),
      url: tab.url || "about:blank",
      preview: `Console (${logs.length}): ${logs[logs.length - 1].message.slice(0, 48)}`,
    });
    useToastStore.getState().push({
      kind: "info",
      title: t("browser.consoleSentToAi"),
    });
  }, [enqueueChatElement, t]);

  // Dispatch shortcut actions (bridged from WebContentsView before-input-event)
  const dispatchShortcut = useCallback(
    (action: BrowserShortcutAction) => {
      switch (action) {
        case "focus-address":
          addressInputRef.current?.focus();
          addressInputRef.current?.select();
          break;
        case "new-tab":
          handleNewTab();
          break;
        case "close-tab":
          if (activeTabIdRef.current) handleCloseTab(activeTabIdRef.current);
          break;
        case "reopen-tab":
          handleReopenClosedTab();
          break;
        case "reload":
          handleReload(false);
          break;
        case "hard-reload":
          handleReload(true);
          break;
        case "find":
          handleOpenFind();
          break;
        case "zoom-in":
          handleZoomIn();
          break;
        case "zoom-out":
          handleZoomOut();
          break;
        case "zoom-reset":
          handleZoomReset();
          break;
        case "back":
          handleBack();
          break;
        case "forward":
          handleForward();
          break;
        case "devtools":
          handleOpenDevTools();
          break;
        case "toggle-browser": {
          const st = useSessionStore.getState();
          if (st.browserPanelOpen) st.setBrowserPanelOpen(false);
          else st.setRightPanelTab(st.browserLastGlobalTab || "files");
          break;
        }
        case "command-palette":
          setCommandPaletteOpen(true);
          break;
      }
    },
    [
      handleNewTab,
      handleCloseTab,
      handleReopenClosedTab,
      handleReload,
      handleOpenFind,
      handleZoomIn,
      handleZoomOut,
      handleZoomReset,
      handleBack,
      handleForward,
      handleOpenDevTools,
      setCommandPaletteOpen,
    ],
  );

  // Subscribe to main-process browser:event pushes while active
  useEffect(() => {
    if (!isActive) return;
    const unsub = api.on.browserEvent((msg) => {
      if (msg.type === "authRequest") {
        const req = msg.payload as BrowserAuthRequest;
        if (!req || typeof req.requestId !== "string") return;
        setAuthRequest(req);
        const tab = tabsRef.current.find((item) => item.browserId === msg.browserId);
        if (tab?.browserId) void api.browser.hide({ browserId: tab.browserId });
        return;
      }
      if (msg.type === "download") {
        const p = msg.payload as BrowserDownloadProgress;
        if (!p || typeof p.downloadId !== "string") return;
        upsertDownload({
          downloadId: p.downloadId,
          filename: p.filename,
          path: p.path,
          state: p.state,
          receivedBytes: p.receivedBytes,
          totalBytes: p.totalBytes,
        });
        if (p.state !== "progressing") {
          const existingTimer = downloadTimersRef.current.get(p.downloadId);
          if (existingTimer) clearTimeout(existingTimer);
          const timer = setTimeout(() => {
            downloadTimersRef.current.delete(p.downloadId);
            removeDownload(p.downloadId);
          }, 8000);
          downloadTimersRef.current.set(p.downloadId, timer);
        }
        return;
      }
      if (msg.type === "tabOpened") {
        const p =
          (msg.payload as {
            url?: string;
            title?: string;
            background?: boolean;
            projectPath?: string;
          }) ?? {};
        adoptWindowOpenTab(msg.browserId, p);
        return;
      }
      const tab = useSessionStore
        .getState()
        .browserTabs.find((item) => item.browserId === msg.browserId);
      if (!tab) return;
      if (msg.type === "navigation") {
        // Tab metadata itself is updated globally in App.tsx so background
        // tabs stay in sync; here we only refresh the active panel's history.
        refreshHistory();
      } else if (msg.type === "pickResult") {
        const el = msg.payload as PickedElement;
        if (el && typeof el.selector === "string") {
          if (pickBehaviorRef.current === "instant" && !el.pickId) {
            if (!useSessionStore.getState().activeSessionId) {
              useToastStore.getState().push({
                kind: "warning",
                title: t("browser.noSessionToast"),
              });
              return;
            }
            enqueueChatElement(el);
            setFlashPreview(el);
            setPickFlash((n) => n + 1);
            void api.browser.setPickMode({ browserId: msg.browserId, enabled: false });
            patchTabInStore(msg.browserId, { pickMode: false });
          } else {
            upsertBrowserPickedElement(el);
            if (el.action !== "remove") {
              setFlashPreview(el);
              setPickFlash((n) => n + 1);
              void api.browser.setPickMode({ browserId: msg.browserId, enabled: false });
              patchTabInStore(msg.browserId, { pickMode: false });
            }
          }
        }
      } else if (msg.type === "findResult") {
        const p = msg.payload as BrowserFindResultPayload;
        if (p && tab.id === activeTabIdRef.current) {
          setFindActiveMatch(p.activeMatchOrdinal ?? 0);
          setFindTotalMatches(p.matches ?? 0);
        }
      } else if (msg.type === "shortcut") {
        const p = msg.payload as { action?: BrowserShortcutAction };
        if (p?.action && tab.id === activeTabIdRef.current) {
          dispatchShortcut(p.action);
        }
      }
    });
    return unsub;
  }, [
    isActive,
    mode,
    setAuthRequest,
    upsertDownload,
    removeDownload,
    adoptWindowOpenTab,
    refreshHistory,
    enqueueChatElement,
    dispatchShortcut,
    patchTabInStore,
  ]);

  // Clear pick flash preview
  useEffect(() => {
    if (pickFlash === 0) return;
    const timer = setTimeout(() => {
      setPickFlash(0);
      setFlashPreview(null);
    }, 2400);
    return () => clearTimeout(timer);
  }, [pickFlash]);

  useEffect(() => {
    if (!isActive) return;
    setBrowserTabCount(tabs.length);
  }, [tabs.length, isActive, setBrowserTabCount]);

  if (mode === "overlay" && !open) return null;

  const displayTabs: BrowserTabDisplay[] = tabs.map((tab) => ({
    id: tab.id,
    title: tab.title,
    url: tab.url,
    loading: tab.loading,
    favicon: tab.favicon,
    errorCount: tab.consoleErrors?.filter((e) => e.level === "error").length ?? 0,
  }));

  const consoleEntries = activeTab?.consoleErrors ?? EMPTY_CONSOLE_ERRORS;
  const loadErr = activeTab?.loadError;
  const loadErrHint = (() => {
    if (!loadErr) return "";
    if (loadErr.errorCode === -102) return t("browser.loadFailedRefused");
    if (loadErr.errorCode === -105) return t("browser.loadFailedDns");
    if (loadErr.errorCode === -118) return t("browser.loadFailedTimeout");
    return `${loadErr.errorDescription} (${loadErr.errorCode})`;
  })();

  const rootClass =
    mode === "overlay"
      ? "fixed inset-x-0 top-10 bottom-0 z-40 flex flex-col bg-surface"
      : "flex h-full flex-col bg-surface";

  const localFilePath = useMemo(() => {
    const raw = (activeTab?.url ?? "").trim();
    if (!/^file:\/\//i.test(raw)) return null;
    const stripped = raw.split(/[?#]/)[0];
    return fileHrefToPath(stripped) || null;
  }, [activeTab?.url]);

  const handleOpenSource = useMemo(() => {
    if (!localFilePath) return undefined;
    return () => {
      const store = useSessionStore.getState();
      if (store.browserPanelOpen) store.setBrowserPanelOpen(false);
      if (store.rightPanelMaximized && store.tabsFilePreviewPlacement !== "sidebar") {
        store.setRightPanelMaximized(false);
      }
      store.openFileInIde(localFilePath);
    };
  }, [localFilePath]);

  return (
    <div className={rootClass}>
      <BrowserTabs
        mode={mode}
        tabs={displayTabs}
        activeTabId={activeTabId}
        isActive={isActive}
        onSelect={handleSelectTab}
        onClose={handleCloseTab}
        onNew={handleNewTab}
      />
      <BrowserToolbar
        mode={mode}
        url={activeTab?.url ?? ""}
        loading={activeTab?.loading ?? false}
        canGoBack={activeTab?.canGoBack ?? false}
        canGoForward={activeTab?.canGoForward ?? false}
        pickMode={activeTab?.pickMode ?? false}
        pickBehavior={pickBehavior}
        deviceToolbarOpen={deviceToolbarOpen}
        zoomFactor={activeTab?.zoomFactor ?? 1}
        consoleErrorCount={consoleEntries.length}
        consoleOpen={consoleOpen}
        canReopenClosedTab={closedTabs.length > 0}
        addressInputRef={addressInputRef}
        onNavigate={handleNavigate}
        onBack={handleBack}
        onForward={handleForward}
        onReload={() => handleReload(false)}
        onStop={handleStop}
        onTogglePickMode={handleTogglePickMode}
        onSelectPickBehavior={handleSelectPickBehavior}
        onPickMenuOpenChange={handleDeviceMenuOpenChange}
        onToggleDeviceToolbar={handleToggleDeviceToolbar}
        onToggleConsole={() => setConsoleOpen((v) => !v)}
        onZoomIn={handleZoomIn}
        onZoomOut={handleZoomOut}
        onZoomReset={handleZoomReset}
        onOpenDevTools={handleOpenDevTools}
        onOpenFind={handleOpenFind}
        onOpenExternal={handleOpenExternal}
        onOpenSource={handleOpenSource}
        onReopenClosedTab={handleReopenClosedTab}
        onClose={handleClose}
        onSwitchMode={handleSwitchMode}
        history={history}
        bookmarks={bookmarks}
        currentBookmarked={!!activeTab && bookmarks.some((b) => b.url === activeTab.url)}
        onToggleBookmark={handleToggleBookmark}
        onRemoveBookmark={handleRemoveBookmark}
        onOpenUrl={handleOpenUrlSmart}
        onOpenUrlNewTab={handleOpenUrlNewTab}
        downloads={downloads}
        onDownloadOpen={handleDownloadOpen}
        onDownloadReveal={handleDownloadReveal}
        onClearCache={handleClearCache}
        onClearCookies={handleClearCookies}
        onRemoveHistoryEntry={handleRemoveHistoryEntry}
        onClearHistory={handleClearHistory}
        onHistoryMenuOpenChange={handleHistoryMenuOpenChange}
        onMoreMenuOpenChange={handleMoreMenuOpenChange}
      />

      {deviceToolbarOpen && activeTab && (
        <DeviceToolbar
          device={activeTab.device}
          customWidth={activeTab.customWidth}
          customHeight={activeTab.customHeight}
          orientation={activeTab.orientation}
          fitScale={deviceFitScale}
          onViewportChange={handleViewportChange}
          onMenuOpenChange={handleDeviceMenuOpenChange}
          onClose={() => handleToggleDeviceToolbar()}
        />
      )}

      {findOpen && (
        <BrowserFindBar
          query={findQuery}
          matchCase={findMatchCase}
          activeMatch={findActiveMatch}
          totalMatches={findTotalMatches}
          onQueryChange={(q) => {
            setFindQuery(q);
            runFind(q, { forward: true, findNext: false });
          }}
          onToggleMatchCase={() => {
            const next = !findMatchCase;
            setFindMatchCase(next);
            if (findQuery) runFind(findQuery, { forward: true, findNext: false, matchCase: next });
          }}
          onPrev={() => runFind(findQuery, { forward: false, findNext: true })}
          onNext={() => runFind(findQuery, { forward: true, findNext: true })}
          onClose={handleCloseFind}
        />
      )}

      {/* Element picker banner — rendered OUTSIDE stageRef so the OS-level
          WebContentsView shrinks below it and NEVER covers the hint or the
          pick confirmation toast! */}
      {(activeTab?.pickMode || flashPreview) && (
        <div className="flex h-7 shrink-0 items-center gap-2 border-b border-edge bg-accent/10 px-2.5 text-[11px]">
          {flashPreview ? (
            <div className="flex min-w-0 flex-1 items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
              <span className="font-semibold">✓</span>
              <span className="shrink-0 font-medium">
                {pickBehavior === "instant" && !flashPreview.pickId
                  ? t("browser.addedToInput")
                  : t("browser.pickedToList")}
              </span>
              <span className="min-w-0 truncate font-mono text-[10px] opacity-80">
                {flashPreview.preview || flashPreview.selector}
              </span>
            </div>
          ) : (
            <div
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5",
                pickBehavior === "instant"
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-accent",
              )}
            >
              <IconTarget size={12} className="shrink-0" />
              <span className="min-w-0 truncate">
                {pickBehavior === "instant"
                  ? t("browser.pickInstantHint")
                  : mode === "sidebar"
                    ? t("browser.pickSidebarHint")
                    : t("browser.pickOverlayHint")}
              </span>
            </div>
          )}
          {activeTab?.pickMode && (
            <>
              <div className="flex shrink-0 items-center rounded border border-edge bg-surface/80 p-0.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => handleSelectPickBehavior("annotate")}
                  className={cn(
                    "rounded px-1.5 py-0.5 font-medium transition-colors",
                    pickBehavior === "annotate"
                      ? "bg-accent text-white"
                      : "text-content-muted hover:text-content",
                  )}
                  title={t("browser.pickModeAnnotateDesc")}
                >
                  {t("browser.pickModeAnnotateShort")}
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectPickBehavior("instant")}
                  className={cn(
                    "rounded px-1.5 py-0.5 font-medium transition-colors",
                    pickBehavior === "instant"
                      ? "bg-emerald-600 text-white"
                      : "text-content-muted hover:text-content",
                  )}
                  title={t("browser.pickModeInstantDesc")}
                >
                  {t("browser.pickModeInstantShort")}
                </button>
              </div>
              <button
                type="button"
                onClick={handleTogglePickMode}
                className="flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-medium text-accent transition-colors hover:bg-accent/20"
              >
                <IconX size={11} />
                <span>{t("browser.pickBannerExit")}</span>
              </button>
            </>
          )}
        </div>
      )}

      {/* Stage area: themed bg-surface (no harsh dark-mode white flash!) */}
      <div ref={stageRef} className="relative min-h-0 flex-1 overflow-hidden bg-surface">
        {/* Native DOM Start Page for blank tabs */}
        {isStartPage && !error && (
          <BrowserStartPage
            bookmarks={bookmarks}
            history={history}
            onNavigate={handleNavigate}
            onRemoveBookmark={handleRemoveBookmark}
          />
        )}

        {/* Native DOM Error / Crash Recovery Page */}
        {isErrorPage && !error && (
          <div className="flex h-full w-full items-center justify-center bg-surface p-6 text-content">
            <div className="flex max-w-sm flex-col items-center gap-3 text-center">
              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-danger/10 text-danger">
                <IconAlertTriangle size={22} />
              </div>
              <div className="text-sm font-semibold">
                {activeTab?.crashed ? t("browser.crashedTitle") : t("browser.loadFailedTitle")}
              </div>
              <p className="text-xs leading-relaxed text-content-muted">
                {activeTab?.crashed ? t("browser.crashedDesc") : loadErrHint}
              </p>
              {activeTab?.url && (
                <div className="max-w-full truncate rounded bg-surface-muted px-2 py-0.5 font-mono text-[11px] text-content-subtle">
                  {activeTab.url}
                </div>
              )}
              <div className="mt-1 flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => handleReload(false)}
                  className="flex items-center gap-1.5 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-accent/90"
                >
                  <IconRefresh size={13} />
                  <span>{t("browser.retry")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleNavigate("")}
                  className="rounded-md border border-edge bg-surface-muted px-3 py-1.5 text-xs font-medium text-content transition-colors hover:bg-surface-hover"
                >
                  {t("browser.backToStart")}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Frozen-frame snapshot placeholder while menus / popups / resize drag
            are active over the stage */}
        {freezeFrame && activeTab?.browserId === freezeFrame.browserId && shouldShowNativeView && (
          <img
            src={`data:image/png;base64,${freezeFrame.data}`}
            alt=""
            aria-hidden
            draggable={false}
            className="pointer-events-none absolute select-none"
            style={
              freezeFrame.rect
                ? {
                    left: freezeFrame.rect.left,
                    top: freezeFrame.rect.top,
                    width: freezeFrame.rect.width,
                    height: freezeFrame.rect.height,
                  }
                : { inset: 0, width: "100%", height: "100%" }
            }
          />
        )}

        {error && (
          <div className="absolute inset-0 flex items-center justify-center bg-surface p-4">
            <p className="text-sm text-content-muted">{error}</p>
          </div>
        )}
      </div>

      {/* Console errors drawer (P2 developer tool) */}
      {consoleOpen && (
        <BrowserConsoleDrawer
          entries={consoleEntries}
          onClear={() => activeTab?.browserId && clearConsoleErrors(activeTab.browserId)}
          onSendToAi={handleSendConsoleToAi}
          onClose={() => setConsoleOpen(false)}
        />
      )}

      <DownloadBar
        items={downloads}
        onOpen={handleDownloadOpen}
        onReveal={handleDownloadReveal}
        onDismiss={handleDownloadDismiss}
      />

      <PickedElementsBar
        items={pickedItems}
        activeId={activePickedId}
        isOverlay={mode === "overlay"}
        pickMode={activeTab?.pickMode}
        onSelect={setActiveBrowserPickedId}
        onFocusOnPage={handleFocusPickedOnPage}
        onUpdateComment={updateBrowserPickedComment}
        onRemove={handleRemovePicked}
        onClear={handleClearPicked}
        onAdd={handleAddPicked}
      />

      <AuthPromptDialog request={authRequest} onClose={handleAuthClose} />
    </div>
  );
}
