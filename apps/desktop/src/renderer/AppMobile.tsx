/**
 * AppMobile — the touch-first phone/web shell sharing the desktop's store and
 * message pipeline, wrapped in a space-maximized single-column layout.
 *
 * Key architectural pillars:
 *  - Pairing gate runs before store hydration / SSE open.
 *  - `useMobileViewport()` keeps the root locked to `window.visualViewport`
 *    across iOS Safari and Android Chrome, exposing `keyboardOpen`.
 *  - Single unified 40px top bar integrates the segmented view switcher
 *    (Chat / Files / Git — active tab shows label+icon, inactive tabs collapse
 *    to icon-only), eliminating the 48px+safe bottom tab bar to reclaim
 *    56px–82px of vertical viewport height.
 *  - Left-edge swipe gesture to open the session drawer and browser History
 *    back-stack integration (`useMobileBackHandler`) so hardware/swipe Back
 *    dismisses overlays cleanly instead of leaving the app.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type TouchEvent } from "react";
import { ChatPane } from "./components/chat/ChatPane.js";
import { ModelConfigPrompt } from "./components/chat/ModelConfigPrompt.js";
import { Toaster } from "./components/layout/Toaster.js";
import { PairingScreen } from "./components/mobile/PairingScreen.js";
import { MobileSettingsSheet } from "./components/mobile/MobileSettingsSheet.js";
import { MobileSessionDrawer, type MobileView } from "./components/mobile/MobileSessionDrawer.js";
import { MobileFilesScreen } from "./components/mobile/MobileFilesScreen.js";
import { MobileGitScreen } from "./components/mobile/MobileGitScreen.js";
import { MobileViewerOverlay } from "./components/mobile/MobileViewerOverlay.js";
import { useClaudeEvents } from "./hooks/useClaudeEvents.js";
import { useMobileViewport } from "./hooks/useMobileViewport.js";
import { useMobileBackHandler } from "./hooks/useMobileBackStack.js";
import { useSessionStore, selectActiveEnvPath } from "./stores/sessionStore.js";
import { useTheme } from "./lib/theme.js";
import { useChatAppearance, useRightPanelAppearance, useThemeStyle } from "./lib/appearance.js";
import { useI18n } from "./lib/i18n/index.js";
import type { MessageId } from "./lib/i18n/core.js";
import { worktreeDisplayName } from "./lib/worktree.js";
import { cn } from "./lib/cn.js";
import {
  isPaired,
  onAuthLost,
  clearAuth,
  checkStoredAuth,
  hasShareTokenInUrl,
  adoptTokenFromUrl,
  stripShareTokenFromUrl,
  getMobileConnectionSnapshot,
  onMobileConnectionState,
  reconnectMobileSse,
  type MobileConnectionSnapshot,
} from "./lib/webApi.js";
import {
  IconMenu2,
  IconSettings,
  IconFolder,
  IconGitFork,
  IconMessage,
  IconGitBranch,
  IconPlus,
  IconRefresh,
  IconAlertCircle,
  SpinnerIcon,
  type TablerIconProps,
} from "./lib/icons.js";

type AuthState = "checking" | "paired" | "unpaired";

const SPLASH_DELAY_MS = 250;

const BOTTOM_TABS: ReadonlyArray<{
  id: MobileView;
  labelKey: MessageId;
  icon: ComponentType<TablerIconProps>;
}> = [
  { id: "chat", labelKey: "layout.nav.chat", icon: IconMessage },
  { id: "files", labelKey: "layout.nav.files", icon: IconFolder },
  { id: "git", labelKey: "layout.nav.git", icon: IconGitBranch },
];

function stripNonceFromUrl(): void {
  try {
    if (new URLSearchParams(window.location.search).has("nonce")) {
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    }
  } catch {
    // non-critical — ignore
  }
}

export function AppMobile() {
  const [authState, setAuthState] = useState<AuthState>(() =>
    isPaired() || hasShareTokenInUrl() ? "checking" : "unpaired",
  );
  useTheme();
  useChatAppearance();
  useRightPanelAppearance();
  useThemeStyle();
  const { t } = useI18n();

  useEffect(() => {
    let cancelled = false;
    const finish = (paired: boolean) => {
      if (!cancelled) setAuthState(paired ? "paired" : "unpaired");
    };
    void (async () => {
      if (isPaired()) {
        const state = await checkStoredAuth();
        if (cancelled) return;
        if (state !== "invalid") {
          stripNonceFromUrl();
          stripShareTokenFromUrl();
          finish(true);
          return;
        }
        clearAuth();
      }
      finish(await adoptTokenFromUrl());
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const [splashVisible, setSplashVisible] = useState(false);
  useEffect(() => {
    if (authState !== "checking") return;
    const timer = window.setTimeout(() => setSplashVisible(true), SPLASH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [authState]);

  useEffect(() => onAuthLost(() => setAuthState("unpaired")), []);

  const handlePaired = useCallback(() => {
    stripNonceFromUrl();
    setAuthState("paired");
  }, []);

  if (authState === "unpaired") {
    return <PairingScreen onPaired={handlePaired} />;
  }
  if (authState === "checking") {
    return splashVisible ? (
      <div className="mobile-shell-root flex w-full flex-col items-center justify-center gap-3 bg-surface text-content">
        <SpinnerIcon size={22} className="animate-spin text-accent" />
        <p className="text-sm text-content-muted">{t("layout.pairRestoring")}</p>
      </div>
    ) : (
      <div className="mobile-shell-root w-full bg-surface" />
    );
  }
  return <MobileShell />;
}

function MobileShell() {
  useClaudeEvents();
  const { keyboardOpen } = useMobileViewport();
  const init = useSessionStore((s) => s.init);
  useEffect(() => {
    void init();
  }, [init]);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [view, setView] = useState<MobileView>("chat");
  const [conn, setConn] = useState<MobileConnectionSnapshot>(() => getMobileConnectionSnapshot());
  useEffect(() => onMobileConnectionState(setConn), []);

  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const running = activeSessionId ? !!runningBySession[activeSessionId] : false;
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const mobileViewer = useSessionStore((s) => s.mobileViewer);
  const closeMobileViewer = useSessionStore((s) => s.closeMobileViewer);
  const startSession = useSessionStore((s) => s.startSession);

  const activeProject = useSessionStore((s) =>
    s.activeProjectId ? s.projects.find((p) => p.id === s.activeProjectId) ?? null : null,
  );
  const envPath = useSessionStore(selectActiveEnvPath);
  const worktreeNames = useSessionStore((s) => s.worktreeNames);
  const worktree = useMemo(
    () =>
      activeProject && envPath && envPath !== activeProject.path
        ? { path: envPath, name: worktreeDisplayName(envPath, worktreeNames) }
        : null,
    [activeProject, envPath, worktreeNames],
  );
  const settingsOpen = useSessionStore((s) => s.settingsOpen);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);
  const { t } = useI18n();

  // Count pending interactive decisions across all sessions (for attention dot).
  const totalPendingCount = useMemo(() => {
    const ids = new Set<string>();
    for (const p of pendingApprovals) ids.add(`a:${p.requestId}`);
    for (const sid of Object.keys(pendingQuestionBySession)) ids.add(`q:${sid}`);
    for (const sid of Object.keys(pendingPlanApprovalBySession)) ids.add(`p:${sid}`);
    return ids.size;
  }, [pendingApprovals, pendingQuestionBySession, pendingPlanApprovalBySession]);

  const otherRunningCount = useMemo(() => {
    let n = 0;
    for (const [sid, isRun] of Object.entries(runningBySession)) {
      if (isRun && sid !== activeSessionId) n++;
    }
    return n;
  }, [runningBySession, activeSessionId]);

  const newSessionProjectId = useMemo(
    () => activeProjectId ?? projects.find((p) => !p.archived)?.id ?? null,
    [activeProjectId, projects],
  );

  // Close drawer whenever a session is activated.
  useEffect(() => {
    setDrawerOpen(false);
  }, [activeSessionId]);

  // Hardware/swipe Back button stack:
  // Non-chat view → returns to chat; Drawer/Settings/Viewer → dismisses layer.
  useMobileBackHandler(view !== "chat", () => setView("chat"));
  useMobileBackHandler(drawerOpen, () => setDrawerOpen(false));
  useMobileBackHandler(settingsOpen, () => setSettingsOpen(false));
  useMobileBackHandler(!!mobileViewer, () => closeMobileViewer());

  const title = useMemo(() => {
    if (!activeSessionId) return "Mcode";
    for (const list of Object.values(sessionsByProject)) {
      const hit = list?.find((x) => x.id === activeSessionId);
      if (hit) return hit.title;
    }
    const pinnedHit = pinnedSessions.find((x) => x.id === activeSessionId);
    if (pinnedHit) return pinnedHit.title;
    return "Mcode";
  }, [activeSessionId, sessionsByProject, pinnedSessions]);

  // Left-edge swipe-right gesture to open the session drawer.
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      if (drawerOpen || settingsOpen || mobileViewer || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (touch.clientX <= 24) {
        swipeStartRef.current = { x: touch.clientX, y: touch.clientY };
      } else {
        swipeStartRef.current = null;
      }
    },
    [drawerOpen, settingsOpen, mobileViewer],
  );
  const onTouchEnd = useCallback((e: TouchEvent<HTMLDivElement>) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || e.changedTouches.length !== 1) return;
    const touch = e.changedTouches[0];
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (dx >= 56 && Math.abs(dx) > Math.abs(dy) * 1.8) {
      setDrawerOpen(true);
    }
  }, []);

  const handleQuickNewSession = useCallback(() => {
    if (!newSessionProjectId) return;
    void startSession(newSessionProjectId);
    setView("chat");
  }, [newSessionProjectId, startSession]);

  const showConnBanner =
    conn.state === "reconnecting" || conn.state === "offline" || conn.state === "connecting";
  const contextLabel = worktree ? worktree.name : activeProject?.name ?? null;

  return (
    <div
      className="mobile-shell-root flex w-full flex-col bg-surface text-content"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* Unified 40px top bar — hosts drawer trigger, single-line context pill,
          segmented Chat/Files/Git pill (replacing the bottom tab bar), quick
          new-session button, and settings/connection dot. */}
      <header className="flex h-10 shrink-0 items-center gap-1 border-b border-edge bg-surface-muted px-1.5">
        <button
          type="button"
          aria-label={t("layout.mobile.openDrawer")}
          onClick={() => setDrawerOpen(true)}
          className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
        >
          <IconMenu2 size={18} />
          {(totalPendingCount > 0 || otherRunningCount > 0) && (
            <span
              className={cn(
                "absolute right-1 top-1 h-1.5 w-1.5 rounded-full ring-2 ring-surface-muted",
                totalPendingCount > 0 ? "bg-warning" : "bg-accent",
              )}
            />
          )}
        </button>

        {/* Single-line compact context trigger (title + inline project/worktree badge). */}
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1 text-left active:bg-surface-hover/60"
        >
          {running && (
            <SpinnerIcon size={12} className="shrink-0 animate-spin text-accent" />
          )}
          <span className="min-w-0 flex-1 truncate text-[13px] font-semibold leading-none text-content">
            {title}
          </span>
          {contextLabel && (
            <span
              title={worktree ? worktree.path : activeProject?.path}
              className={cn(
                "hidden max-w-[68px] shrink-0 items-center gap-0.5 truncate rounded px-1 py-0.5 text-[10px] font-medium leading-none min-[360px]:inline-flex",
                worktree
                  ? "bg-accent/12 text-accent"
                  : "bg-surface-hover/80 text-content-subtle",
              )}
            >
              {worktree && <IconGitFork size={9} className="shrink-0" />}
              <span className="truncate">{contextLabel}</span>
            </span>
          )}
        </button>

        {/* Segmented pill view switcher — active tab shows icon + short label;
            inactive tabs collapse to icon-only to save horizontal space. */}
        <nav
          aria-label="Primary navigation"
          className="flex shrink-0 items-center gap-0.5 rounded-lg border border-edge/80 bg-surface-card-well p-0.5"
        >
          {BOTTOM_TABS.map(({ id, labelKey, icon: NavIcon }) => {
            const active = view === id;
            return (
              <button
                key={id}
                type="button"
                aria-label={t(labelKey)}
                aria-current={active ? "page" : undefined}
                onClick={() => setView(id)}
                className={cn(
                  "relative flex h-6 items-center justify-center gap-1 rounded-md text-[11px] font-semibold transition-colors active:opacity-80",
                  active
                    ? "bg-surface px-2 text-accent-strong shadow-sm"
                    : "px-1.5 text-content-subtle",
                )}
              >
                <NavIcon size={14} stroke={active ? 2.1 : 1.75} className="shrink-0" />
                {active && <span className="leading-none">{t(labelKey)}</span>}
                {id === "chat" && totalPendingCount > 0 && (
                  <span className="absolute -right-1 -top-1 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-warning px-1 text-[9px] font-bold leading-none text-surface">
                    {totalPendingCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Quick new-session action on the chat screen (one tap, no drawer detour). */}
        {view === "chat" && newSessionProjectId && (
          <button
            type="button"
            aria-label={t("layout.newSession")}
            onClick={handleQuickNewSession}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
          >
            <IconPlus size={17} />
          </button>
        )}

        <button
          type="button"
          aria-label={t("layout.settings")}
          onClick={() => setSettingsOpen(true)}
          className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
        >
          <IconSettings size={16} />
          <span
            aria-hidden
            className={cn(
              "absolute bottom-1.5 right-1.5 h-1.5 w-1.5 rounded-full",
              conn.state === "connected"
                ? "bg-success"
                : conn.state === "offline"
                  ? "bg-danger"
                  : "bg-warning",
            )}
          />
        </button>
      </header>

      {/* Non-intrusive live connection banner — zero height while connected. */}
      {showConnBanner && (
        <div
          className={cn(
            "flex shrink-0 items-center justify-between gap-2 border-b px-2.5 py-1 text-[11px]",
            conn.state === "offline"
              ? "border-danger/25 bg-danger/10 text-danger"
              : "border-warning/25 bg-warning/10 text-warning",
          )}
        >
          <div className="flex min-w-0 items-center gap-1.5">
            {conn.state === "offline" ? (
              <IconAlertCircle size={13} className="shrink-0" />
            ) : (
              <SpinnerIcon size={12} className="shrink-0 animate-spin" />
            )}
            <span className="truncate font-medium">
              {conn.state === "offline"
                ? t("layout.mobile.connOffline")
                : conn.state === "connecting"
                  ? t("layout.mobile.connConnecting")
                  : t("layout.mobile.connReconnecting")}
            </span>
          </div>
          <button
            type="button"
            onClick={reconnectMobileSse}
            className="flex h-6 shrink-0 items-center gap-1 rounded-md border border-current/25 bg-surface/60 px-2 text-[10.5px] font-medium active:opacity-80"
          >
            <IconRefresh size={11} />
            {t("layout.mobile.reconnectNow")}
          </button>
        </div>
      )}

      {/* Main viewport */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <MobileSessionDrawer
          open={drawerOpen}
          onClose={() => setDrawerOpen(false)}
          onPickSession={() => setView("chat")}
          view={view}
          onPickView={(v) => {
            setView(v);
            setDrawerOpen(false);
          }}
        />

        {view === "chat" ? (
          <div className="min-h-0 flex-1">
            {/* Explicitly pass chipsMode="collapsed" so mobile renders the compact
                collapsible composer bar instead of desktop's cramped pill row. */}
            <ChatPane
              key={activeSessionId ?? "empty"}
              sessionId={activeSessionId}
              chipsMode="collapsed"
            />
          </div>
        ) : view === "files" ? (
          <MobileFilesScreen />
        ) : (
          <MobileGitScreen />
        )}
      </div>

      {/* Note: bottom tab bar removed — navigation lives in the 40px top pill.
          Reserve safe-area bottom padding on non-chat views when keyboard is closed. */}
      {!keyboardOpen && !mobileViewer && view !== "chat" && (
        <div className="pb-safe shrink-0 bg-surface" />
      )}

      <ModelConfigPrompt />
      <MobileSettingsSheet open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <MobileViewerOverlay />
      <Toaster />
    </div>
  );
}
