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
import { Menu } from "@base-ui/react/menu";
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
import type { Session } from "@contracts/session";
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
  IconDots,
  IconCheck,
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
  const [pickedSessionHint, setPickedSessionHint] = useState<Session | null>(null);
  const [conn, setConn] = useState<MobileConnectionSnapshot>(() => getMobileConnectionSnapshot());
  useEffect(() => onMobileConnectionState(setConn), []);

  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const running = activeSessionId ? !!runningBySession[activeSessionId] : false;
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const streamSessions = useSessionStore((s) => s.streamSessions);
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
    const streamHit = streamSessions.find((x) => x.id === activeSessionId);
    if (streamHit) return streamHit.title;
    if (pickedSessionHint && pickedSessionHint.id === activeSessionId) {
      return pickedSessionHint.title;
    }
    return "Mcode";
  }, [activeSessionId, sessionsByProject, pinnedSessions, streamSessions, pickedSessionHint]);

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
  const connStatusLabel =
    conn.state === "connected"
      ? t("layout.mobile.connConnected")
      : conn.state === "offline"
        ? t("layout.mobile.connOffline")
        : conn.state === "connecting"
          ? t("layout.mobile.connConnecting")
          : t("layout.mobile.connReconnecting");
  const connDotClass =
    conn.state === "connected"
      ? "bg-success"
      : conn.state === "offline"
        ? "bg-danger"
        : "bg-warning";

  return (
    <div
      className="mobile-shell-root flex w-full flex-col bg-surface text-content"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* Clean 44px mobile header: drawer trigger, two-line title+context
          stack, primary quick action (+ on chat, back-to-chat on Files/Git),
          and a single ⋯ menu hosting Chat/Files/Git switching & Settings. */}
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-edge bg-surface-muted px-1.5">
        <button
          type="button"
          aria-label={t("layout.mobile.openDrawer")}
          onClick={() => setDrawerOpen(true)}
          className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
        >
          <IconMenu2 size={18} />
          {(totalPendingCount > 0 || otherRunningCount > 0) && (
            <span
              className={cn(
                "absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full ring-2 ring-surface-muted",
                totalPendingCount > 0 ? "bg-warning" : "bg-accent",
              )}
            />
          )}
        </button>

        {/* Clean title + subtle second-line context (no cramped inline pills). */}
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="flex min-w-0 flex-1 flex-col justify-center rounded-lg px-1 py-0.5 text-left active:bg-surface-hover/60"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {running && (
              <SpinnerIcon size={12} className="shrink-0 animate-spin text-accent" />
            )}
            <span className="min-w-0 truncate text-[13.5px] font-semibold leading-tight text-content">
              {title}
            </span>
          </span>
          {(view !== "chat" || contextLabel) && (
            <span
              title={worktree ? worktree.path : activeProject?.path}
              className="flex min-w-0 items-center gap-1 text-[10.5px] leading-tight text-content-subtle"
            >
              {view !== "chat" && (
                <span className="shrink-0 font-medium text-accent">
                  {t(view === "files" ? "layout.nav.files" : "layout.nav.git")}
                </span>
              )}
              {view !== "chat" && contextLabel && <span aria-hidden>·</span>}
              {worktree && <IconGitFork size={9} className="shrink-0 text-accent" />}
              {contextLabel && <span className="min-w-0 truncate">{contextLabel}</span>}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          {view === "chat" ? (
            newSessionProjectId && (
              <button
                type="button"
                aria-label={t("layout.newSession")}
                onClick={handleQuickNewSession}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
              >
                <IconPlus size={18} />
              </button>
            )
          ) : (
            <button
              type="button"
              aria-label={t("layout.nav.chat")}
              onClick={() => setView("chat")}
              className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-accent active:bg-surface-hover"
            >
              <IconMessage size={18} />
              {totalPendingCount > 0 && (
                <span className="absolute right-1 top-1 flex h-3.5 min-w-[14px] items-center justify-center rounded-full bg-warning px-1 text-[9px] font-bold leading-none text-surface">
                  {totalPendingCount}
                </span>
              )}
            </button>
          )}

          <Menu.Root>
            <Menu.Trigger
              aria-label={t("layout.mobile.moreActions")}
              className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-content-muted outline-none active:bg-surface-hover"
            >
              <IconDots size={18} />
              {conn.state !== "connected" && (
                <span
                  aria-hidden
                  className={cn(
                    "absolute bottom-1.5 right-1.5 h-1.5 w-1.5 rounded-full ring-2 ring-surface-muted",
                    connDotClass,
                  )}
                />
              )}
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Positioner
                side="bottom"
                align="end"
                sideOffset={4}
                collisionPadding={{ top: 12, right: 8, bottom: 12, left: 8 }}
                className="z-50"
              >
                <Menu.Popup className="z-50 max-h-[min(var(--available-height,calc(100dvh-24px)),calc(100dvh-env(safe-area-inset-top,0px)-24px))] w-52 max-w-[calc(100vw-16px)] origin-top-right overflow-y-auto overscroll-contain rounded-2xl border border-edge bg-surface py-1.5 shadow-2xl transition-[transform,opacity] duration-100 data-[ending-style]:scale-95 data-[ending-style]:opacity-0 data-[starting-style]:scale-95 data-[starting-style]:opacity-0">
                  {BOTTOM_TABS.map(({ id, labelKey, icon: NavIcon }) => {
                    const active = view === id;
                    return (
                      <Menu.Item
                        key={id}
                        onClick={() => setView(id)}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[13.5px] outline-none select-none",
                          "active:bg-surface-muted data-[highlighted]:bg-surface-muted",
                          active ? "font-semibold text-accent-strong" : "text-content",
                        )}
                      >
                        <span className="flex items-center gap-2.5">
                          <NavIcon size={16} className="shrink-0 opacity-85" />
                          <span>{t(labelKey)}</span>
                          {id === "chat" && totalPendingCount > 0 && (
                            <span className="flex h-4 min-w-[16px] items-center justify-center rounded-full bg-warning px-1 text-[10px] font-bold leading-none text-surface">
                              {totalPendingCount}
                            </span>
                          )}
                        </span>
                        {active && <IconCheck size={15} className="shrink-0 text-accent" />}
                      </Menu.Item>
                    );
                  })}
                  <div className="my-1 border-t border-edge/70" />
                  <Menu.Item
                    onClick={() => setSettingsOpen(true)}
                    className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[13.5px] text-content outline-none select-none active:bg-surface-muted data-[highlighted]:bg-surface-muted"
                  >
                    <span className="flex items-center gap-2.5">
                      <IconSettings size={16} className="shrink-0 opacity-85" />
                      <span>{t("layout.settings")}</span>
                    </span>
                    <span className="flex items-center gap-1.5 text-[11px] text-content-subtle">
                      <span className={cn("h-1.5 w-1.5 rounded-full", connDotClass)} />
                      <span className="max-w-[72px] truncate">{connStatusLabel}</span>
                    </span>
                  </Menu.Item>
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          </Menu.Root>
        </div>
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
          onPickSession={(s) => {
            if (s) setPickedSessionHint(s);
            setView("chat");
          }}
          view={view}
          onPickView={(v) => {
            setView(v);
            setDrawerOpen(false);
          }}
          connState={conn.state}
          onOpenSettings={() => {
            setDrawerOpen(false);
            setSettingsOpen(true);
          }}
        />

        {view === "chat" ? (
          <div className="min-h-0 flex-1">
            {/* Explicitly pass chipsMode="mobile" so mobile keeps the model name
                & effort visible inline without the cramped desktop pill labels. */}
            <ChatPane
              key={activeSessionId ?? "empty"}
              sessionId={activeSessionId}
              chipsMode="mobile"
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
