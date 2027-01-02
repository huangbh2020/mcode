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
import { MobileBotWorkbenchScreen } from "./components/mobile/MobileBotWorkbenchScreen.js";
import { MobileViewerOverlay } from "./components/mobile/MobileViewerOverlay.js";
import { BotAvatarView } from "./components/bots/BotAvatarView.js";
import { BotCreateDialog } from "./components/bots/BotCreateDialog.js";
import { resolveBotIdForSession } from "./components/bots/botWorkerTabsLayout.js";
import { useClaudeEvents } from "./hooks/useClaudeEvents.js";
import { useMobileViewport } from "./hooks/useMobileViewport.js";
import { useMobileBackHandler } from "./hooks/useMobileBackStack.js";
import { useSessionStore, selectActiveEnvPath } from "./stores/sessionStore.js";
import { useActiveFilesWorkspace } from "./lib/activeFilesWorkspace.js";
import { EMPTY_NEEDS_YOU_SUMMARIES, useBotStore } from "./stores/botStore.js";
import { useToastStore } from "./stores/toastStore.js";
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
  IconArrowLeft,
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
  IconRobot,
  IconShieldLock,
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
  { id: "bot", labelKey: "layout.nav.bot", icon: IconRobot },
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
  const loadBots = useBotStore((s) => s.loadBots);
  useEffect(() => {
    void init();
    void loadBots();
  }, [init, loadBots]);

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
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const mobileViewer = useSessionStore((s) => s.mobileViewer);
  const mobileFilesRevealNonce = useSessionStore((s) => s.mobileFilesRevealNonce);
  const closeMobileViewer = useSessionStore((s) => s.closeMobileViewer);
  const activeFilesWs = useActiveFilesWorkspace();
  const startSession = useSessionStore((s) => s.startSession);
  const openTab = useSessionStore((s) => s.openTab);

  // Bot store slices (stable refs only)
  const bots = useBotStore((s) => s.bots);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const needsYouSummariesByBot = useBotStore((s) => s.needsYouSummariesByBot);
  const activeDetailBotId = useBotStore((s) => s.activeDetailBotId);
  const createDialogOpen = useBotStore((s) => s.createDialogOpen);
  const loadBotSessions = useBotStore((s) => s.loadBotSessions);
  const startBotChat = useBotStore((s) => s.startBotChat);
  const openBotChatTab = useBotStore((s) => s.openBotChatTab);
  const closeBotWorkerTab = useBotStore((s) => s.closeBotWorkerTab);
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const openBotNeedsYou = useBotStore((s) => s.openBotNeedsYou);
  const closeBotDetail = useBotStore((s) => s.closeBotDetail);
  const closeCreateDialog = useBotStore((s) => s.closeCreateDialog);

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

  const lookupSessionById = useCallback(
    (id: string): Session | null => {
      const workerHit = orchWorkersById[id];
      if (workerHit) return workerHit;
      for (const list of Object.values(sessionsByBot)) {
        const hit = list?.find((x) => x.id === id);
        if (hit) return hit;
      }
      for (const list of Object.values(sessionsByProject)) {
        const hit = list?.find((x) => x.id === id);
        if (hit) return hit;
      }
      const pinnedHit = pinnedSessions.find((x) => x.id === id);
      if (pinnedHit) return pinnedHit;
      const streamHit = streamSessions.find((x) => x.id === id);
      if (streamHit) return streamHit;
      if (pickedSessionHint && pickedSessionHint.id === id) return pickedSessionHint;
      return null;
    },
    [orchWorkersById, sessionsByBot, sessionsByProject, pinnedSessions, streamSessions, pickedSessionHint],
  );

  const activeSession = useMemo(
    () => (activeSessionId ? lookupSessionById(activeSessionId) : null),
    [activeSessionId, lookupSessionById],
  );

  const activeBot = useMemo(() => {
    if (!activeSessionId) return null;
    const resolvedId = resolveBotIdForSession(activeSession, bots, lookupSessionById);
    if (resolvedId) {
      return bots.find((b) => b.id === resolvedId) ?? null;
    }
    return bots.find((b) => b.homeSessionId === activeSessionId) ?? null;
  }, [activeSessionId, activeSession, bots, lookupSessionById]);

  const isBotWorkerSession =
    activeSession?.kind === "bot-worker" && Boolean(activeBot);
  const isDelegatedBotSession =
    activeSession?.kind === "bot" &&
    activeSession.botRole === "delegated" &&
    Boolean(activeSession.parentSessionId);

  const delegatedCallerInfo = useMemo(() => {
    if (!isDelegatedBotSession || !activeSession?.parentSessionId) return null;
    const parentId = activeSession.parentSessionId;
    const parentSess = lookupSessionById(parentId);
    const callerBot = parentSess?.botId
      ? (bots.find((b) => b.id === parentSess.botId) ?? null)
      : null;
    return { parentSessionId: parentId, callerBot };
  }, [isDelegatedBotSession, activeSession?.parentSessionId, lookupSessionById, bots]);

  // Lazily hydrate sessions for the currently active Bot so tabs & return targets stay fresh.
  useEffect(() => {
    if (!activeBot) return;
    if (sessionsByBot[activeBot.id] === undefined) {
      void loadBotSessions(activeBot.id);
    }
  }, [activeBot, sessionsByBot, loadBotSessions]);

  // Independent approval count (tool approvals + plan approvals + AskUserQuestion across all sessions & workers).
  const { totalPendingApprovals, firstPendingApprovalSessionId } = useMemo(() => {
    const ids = new Set<string>();
    let firstSid: string | null = null;
    for (const p of pendingApprovals) {
      ids.add(`a:${p.requestId}`);
      if (!firstSid) firstSid = p.sessionId;
    }
    for (const sid of Object.keys(pendingQuestionBySession)) {
      ids.add(`q:${sid}`);
      if (!firstSid) firstSid = sid;
    }
    for (const sid of Object.keys(pendingPlanApprovalBySession)) {
      ids.add(`p:${sid}`);
      if (!firstSid) firstSid = sid;
    }
    return { totalPendingApprovals: ids.size, firstPendingApprovalSessionId: firstSid };
  }, [pendingApprovals, pendingQuestionBySession, pendingPlanApprovalBySession]);

  // Independent Bot needs-you count & jump target (never merged into approvals).
  const { totalNeedsYou, firstNeedsYouTarget } = useMemo(() => {
    let total = 0;
    let first: { botId: string; itemId?: string } | null = null;
    for (const bot of bots) {
      const summaries = needsYouSummariesByBot[bot.id] ?? EMPTY_NEEDS_YOU_SUMMARIES;
      const count = needsYouCounts[bot.id] ?? summaries.length;
      if (count > 0) {
        total += count;
        if (!first) {
          first = { botId: bot.id, itemId: summaries[0]?.id };
        }
      }
    }
    return { totalNeedsYou: total, firstNeedsYouTarget: first };
  }, [bots, needsYouCounts, needsYouSummariesByBot]);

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

  const handleReturnFromSubSession = useCallback(() => {
    if (isBotWorkerSession && activeBot && activeSessionId) {
      void closeBotWorkerTab(activeBot.id, activeSessionId);
      setView("chat");
      return;
    }
    if (delegatedCallerInfo) {
      if (delegatedCallerInfo.callerBot) {
        void openBotChatTab(delegatedCallerInfo.callerBot.id, delegatedCallerInfo.parentSessionId);
      } else {
        void openTab(delegatedCallerInfo.parentSessionId);
      }
      setView("chat");
    }
  }, [
    isBotWorkerSession,
    activeBot,
    activeSessionId,
    closeBotWorkerTab,
    delegatedCallerInfo,
    openBotChatTab,
    openTab,
  ]);

  const canReturnFromSubSession = isBotWorkerSession || Boolean(delegatedCallerInfo);

  // Route any `openBotDetail` / `openBotNeedsYou` trigger (topbar, drawer,
  // `BotContactHeader`, `BotNeedsYouBanner`, or `needs-you` toast) straight
  // into the full-screen Mobile Bot Workbench view.
  useEffect(() => {
    if (activeDetailBotId) {
      setView("bot");
    }
  }, [activeDetailBotId]);

  // Route any `revealRightFilesPanel` / `openBotWorkspaceInFilesPanel` trigger
  // (e.g. tapping an `@project` chip in Bot chat) straight into the Files view.
  const prevFilesRevealNonceRef = useRef(mobileFilesRevealNonce);
  useEffect(() => {
    if (mobileFilesRevealNonce !== prevFilesRevealNonceRef.current) {
      prevFilesRevealNonceRef.current = mobileFilesRevealNonce;
      if (useBotStore.getState().activeDetailBotId) {
        useBotStore.getState().closeBotDetail();
      }
      setView("files");
    }
  }, [mobileFilesRevealNonce]);

  const leaveBotWorkbenchTo = useCallback(
    (nextView: Exclude<MobileView, "bot">) => {
      if (activeDetailBotId) closeBotDetail();
      setView(nextView);
    },
    [activeDetailBotId, closeBotDetail],
  );

  const openBotWorkbench = useCallback(
    (botIdOverride?: string | null) => {
      const targetId = botIdOverride ?? activeBot?.id ?? activeDetailBotId ?? bots[0]?.id ?? null;
      if (targetId) {
        openBotDetail(targetId, "overview");
      }
      setView("bot");
    },
    [activeBot?.id, activeDetailBotId, bots, openBotDetail],
  );

  const handlePickView = useCallback(
    (next: MobileView) => {
      if (next === "bot") {
        openBotWorkbench();
      } else {
        leaveBotWorkbenchTo(next);
      }
    },
    [openBotWorkbench, leaveBotWorkbenchTo],
  );

  const handleOpenWorktreeFiles = useCallback(
    (botId: string, worktreeBucketKey: string) => {
      const store = useSessionStore.getState();
      store.setBotFileWorkspace(botId, worktreeBucketKey);
      const cur = store.activeSessionId ? store.getSessionById(store.activeSessionId) : null;
      if (!cur || cur.kind !== "bot" || cur.botId !== botId) {
        void useBotStore.getState().openBotLastChat(botId);
      }
      leaveBotWorkbenchTo("files");
    },
    [leaveBotWorkbenchTo],
  );

  // Hardware/swipe Back button stack (registered from deepest layer to topmost overlay):
  // Worker/Delegated sub-session → return to originating Bot chat;
  // Non-chat view (including Bot workbench) → chat; Drawer / CreateDialog / Settings / Viewer → dismiss overlay.
  useMobileBackHandler(
    view === "chat" && canReturnFromSubSession,
    handleReturnFromSubSession,
  );
  useMobileBackHandler(view !== "chat", () => leaveBotWorkbenchTo("chat"));
  useMobileBackHandler(drawerOpen, () => setDrawerOpen(false));
  useMobileBackHandler(createDialogOpen, closeCreateDialog);
  useMobileBackHandler(settingsOpen, () => setSettingsOpen(false));
  useMobileBackHandler(!!mobileViewer, () => closeMobileViewer());

  const title = useMemo(() => {
    if (view === "bot") {
      const detailBot = activeDetailBotId
        ? (bots.find((b) => b.id === activeDetailBotId) ?? null)
        : (activeBot ?? bots[0] ?? null);
      return detailBot ? detailBot.name : t("layout.mobile.botWorkbenchTitle");
    }
    if (!activeSessionId) return "Mcode";
    if (activeBot && activeSession) {
      if (isBotWorkerSession) {
        return activeSession.title || "Worker";
      }
      const isHome =
        activeSession.botRole === "home" || activeSession.id === activeBot.homeSessionId;
      if (isHome) return activeBot.name;
      if (activeSession.title && activeSession.title !== "New session") {
        return activeSession.title;
      }
      return activeBot.name;
    }
    if (activeBot) return activeBot.name;
    if (activeSession) return activeSession.title;
    return "Mcode";
  }, [view, activeDetailBotId, bots, activeSessionId, activeBot, activeSession, isBotWorkerSession, t]);

  // Left-edge swipe-right gesture to open the session drawer.
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null);
  const onTouchStart = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      if (drawerOpen || settingsOpen || mobileViewer || createDialogOpen || e.touches.length !== 1) return;
      const touch = e.touches[0];
      if (touch.clientX <= 24) {
        swipeStartRef.current = { x: touch.clientX, y: touch.clientY };
      } else {
        swipeStartRef.current = null;
      }
    },
    [drawerOpen, settingsOpen, mobileViewer, createDialogOpen],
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
    if (activeBot && !isBotWorkerSession) {
      void startBotChat(activeBot.id).catch((err) => {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.tabs.createFailed", { error: (err as Error).message }),
        });
      });
      setView("chat");
      return;
    }
    if (!newSessionProjectId) return;
    void startSession(newSessionProjectId);
    setView("chat");
  }, [activeBot, isBotWorkerSession, startBotChat, newSessionProjectId, startSession, t]);

  const handleJumpFirstApproval = useCallback(() => {
    if (!firstPendingApprovalSessionId) {
      setDrawerOpen(true);
      return;
    }
    void openTab(firstPendingApprovalSessionId);
    leaveBotWorkbenchTo("chat");
  }, [firstPendingApprovalSessionId, openTab, leaveBotWorkbenchTo]);

  const handleJumpFirstNeedsYou = useCallback(() => {
    if (!firstNeedsYouTarget) {
      openBotWorkbench();
      return;
    }
    void openBotNeedsYou(firstNeedsYouTarget.botId, firstNeedsYouTarget.itemId);
    setView("bot");
  }, [firstNeedsYouTarget, openBotNeedsYou, openBotWorkbench]);

  const showConnBanner =
    conn.state === "reconnecting" || conn.state === "offline" || conn.state === "connecting";
  const activeGitWorkspaceLabel = useMemo(() => {
    if (!activeFilesWs.isBotContext) return null;
    if (activeFilesWs.activeOption?.kind !== "bot-home") {
      return activeFilesWs.activeOption?.name ?? null;
    }
    return (
      activeFilesWs.options.find((o) => o.kind !== "bot-home")?.name ?? null
    );
  }, [activeFilesWs.isBotContext, activeFilesWs.activeOption, activeFilesWs.options]);
  const contextLabel =
    view === "files" && activeFilesWs.isBotContext
      ? activeFilesWs.name ?? activeBot?.name ?? null
      : view === "git" && activeFilesWs.isBotContext
        ? activeGitWorkspaceLabel ?? activeBot?.name ?? null
        : activeBot
          ? isBotWorkerSession
            ? `${t("bots.workerHeader.badge")} · ${activeBot.name}`
            : isDelegatedBotSession
              ? activeBot.name
              : activeSession?.botRole === "home" || activeSession?.id === activeBot.homeSessionId
                ? t("bots.tabs.home")
                : activeBot.name
          : worktree
            ? worktree.name
            : activeProject?.name ?? null;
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

  const returnLabel = isBotWorkerSession
    ? t("layout.mobile.botBackToChat")
    : delegatedCallerInfo
      ? t("layout.mobile.botBackToCaller", {
          name: delegatedCallerInfo.callerBot?.name ?? "Bot",
        })
      : t("layout.mobile.back");

  return (
    <div
      className="mobile-shell-root flex w-full flex-col bg-surface text-content"
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* Clean 44px mobile header: drawer trigger (+ one-tap return when inside
          a Worker / Delegated session), Bot-aware title+context stack, independent
          Approval & Needs-You badges, quick "+" action, and ⋯ menu. */}
      <header className="flex h-11 shrink-0 items-center gap-1 border-b border-edge bg-surface-muted px-1.5">
        <button
          type="button"
          aria-label={t("layout.mobile.openDrawer")}
          onClick={() => setDrawerOpen(true)}
          className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
        >
          <IconMenu2 size={18} />
          {totalPendingApprovals > 0 && (
            <span
              aria-label={t("layout.mobile.approvalBadgeLabel", { n: totalPendingApprovals })}
              className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-warning ring-2 ring-surface-muted"
            />
          )}
          {totalNeedsYou > 0 && (
            <span
              aria-label={t("layout.mobile.needsYouBadgeLabel", { n: totalNeedsYou })}
              className={cn(
                "absolute right-1.5 h-2 w-2 rounded-full bg-rose-500 ring-2 ring-surface-muted",
                totalPendingApprovals > 0 ? "bottom-1.5" : "top-1.5",
              )}
            />
          )}
          {totalPendingApprovals === 0 && totalNeedsYou === 0 && otherRunningCount > 0 && (
            <span className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full bg-accent ring-2 ring-surface-muted" />
          )}
        </button>

        {view === "chat" && canReturnFromSubSession && (
          <button
            type="button"
            aria-label={returnLabel}
            title={returnLabel}
            onClick={handleReturnFromSubSession}
            className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-edge/80 bg-surface px-2 text-[11.5px] font-medium text-content active:bg-surface-hover"
          >
            <IconArrowLeft size={14} className="shrink-0" />
            <span className="max-w-[74px] truncate">{returnLabel}</span>
          </button>
        )}

        {/* Clean title + subtle second-line context (Bot-aware). */}
        <button
          type="button"
          onClick={() => setDrawerOpen(true)}
          className="flex min-w-0 flex-1 flex-col justify-center rounded-lg px-1 py-0.5 text-left active:bg-surface-hover/60"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {running && view !== "bot" ? (
              <SpinnerIcon size={12} className="shrink-0 animate-spin text-accent" />
            ) : view === "bot" ? (
              (() => {
                const wbBot = activeDetailBotId
                  ? (bots.find((b) => b.id === activeDetailBotId) ?? null)
                  : (activeBot ?? bots[0] ?? null);
                return wbBot ? (
                  <BotAvatarView
                    avatar={wbBot.avatar}
                    name={wbBot.name}
                    size={16}
                    radius={5}
                    paused={wbBot.paused}
                  />
                ) : (
                  <IconRobot size={15} className="shrink-0 text-accent" />
                );
              })()
            ) : activeBot ? (
              <BotAvatarView
                avatar={activeBot.avatar}
                name={activeBot.name}
                size={16}
                radius={5}
                paused={activeBot.paused}
              />
            ) : null}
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
                  {t(
                    view === "bot"
                      ? "layout.mobile.botWorkbenchTitle"
                      : view === "files"
                        ? "layout.nav.files"
                        : "layout.nav.git",
                  )}
                </span>
              )}
              {view !== "chat" && view !== "bot" && contextLabel && <span aria-hidden>·</span>}
              {view !== "bot" && !activeBot && worktree && (
                <IconGitFork size={9} className="shrink-0 text-accent" />
              )}
              {view !== "bot" && contextLabel && (
                <span className="min-w-0 truncate">{contextLabel}</span>
              )}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-0.5">
          {/* Independent Approval & Needs-You quick badges */}
          {totalPendingApprovals > 0 && (
            <button
              type="button"
              aria-label={t("layout.mobile.approvalBadgeLabel", { n: totalPendingApprovals })}
              title={t("layout.mobile.approvalBadgeLabel", { n: totalPendingApprovals })}
              onClick={handleJumpFirstApproval}
              className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-full border border-warning/40 bg-warning/16 px-1.5 text-[10.5px] font-bold tabular-nums text-warning active:opacity-75"
            >
              <IconShieldLock size={12} className="shrink-0 animate-pulse" />
              <span>{totalPendingApprovals}</span>
            </button>
          )}
          {totalNeedsYou > 0 && (
            <button
              type="button"
              aria-label={t("layout.mobile.needsYouBadgeLabel", { n: totalNeedsYou })}
              title={t("layout.mobile.needsYouBadgeLabel", { n: totalNeedsYou })}
              onClick={handleJumpFirstNeedsYou}
              className="inline-flex h-7 shrink-0 items-center gap-0.5 rounded-full border border-rose-500/40 bg-rose-500/14 px-1.5 text-[10.5px] font-bold tabular-nums text-rose-500 active:opacity-75"
            >
              <IconAlertCircle size={12} className="shrink-0" />
              <span>{totalNeedsYou}</span>
            </button>
          )}

          {view !== "bot" && (activeBot || bots.length > 0) && (
            <button
              type="button"
              aria-label={t("layout.mobile.botWorkbenchTitle")}
              title={t("layout.mobile.botWorkbenchTitle")}
              onClick={() => openBotWorkbench()}
              className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
            >
              <IconRobot size={18} />
            </button>
          )}

          {view === "chat" ? (
            ((activeBot && !isBotWorkerSession) || newSessionProjectId) && (
              <button
                type="button"
                aria-label={
                  activeBot && !isBotWorkerSession
                    ? t("bots.tabs.newChat")
                    : t("layout.newSession")
                }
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
              onClick={() => leaveBotWorkbenchTo("chat")}
              className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-accent active:bg-surface-hover"
            >
              <IconMessage size={18} />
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
                        onClick={() => handlePickView(id)}
                        className={cn(
                          "flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[13.5px] outline-none select-none",
                          "active:bg-surface-muted data-[highlighted]:bg-surface-muted",
                          active ? "font-semibold text-accent-strong" : "text-content",
                        )}
                      >
                        <span className="flex items-center gap-2">
                          <NavIcon size={16} className="shrink-0 opacity-85" />
                          <span>{t(labelKey)}</span>
                          {id === "chat" && totalPendingApprovals > 0 && (
                            <span className="inline-flex h-4 min-w-[16px] items-center justify-center gap-0.5 rounded-full bg-warning/20 px-1 text-[10px] font-bold leading-none text-warning">
                              <IconShieldLock size={9.5} />
                              {totalPendingApprovals}
                            </span>
                          )}
                          {id === "bot" && totalNeedsYou > 0 && (
                            <span className="inline-flex h-4 min-w-[16px] items-center justify-center gap-0.5 rounded-full bg-rose-500/18 px-1 text-[10px] font-bold leading-none text-rose-500">
                              <IconAlertCircle size={9.5} />
                              {totalNeedsYou}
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
            leaveBotWorkbenchTo("chat");
          }}
          view={view}
          onPickView={(v) => {
            handlePickView(v);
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
        ) : view === "bot" ? (
          <MobileBotWorkbenchScreen
            fallbackBotId={activeBot?.id ?? null}
            activeSessionId={activeSessionId}
            onNavigateToChat={() => leaveBotWorkbenchTo("chat")}
            onOpenWorktreeFiles={handleOpenWorktreeFiles}
          />
        ) : view === "files" ? (
          <MobileFilesScreen />
        ) : (
          <MobileGitScreen />
        )}
      </div>

      {/* Note: bottom tab bar removed — navigation lives in the 40px top pill.
          Reserve safe-area bottom padding on non-chat views when keyboard is closed. */}
      {!keyboardOpen && !mobileViewer && view !== "chat" && view !== "bot" && (
        <div className="pb-safe shrink-0 bg-surface" />
      )}

      <ModelConfigPrompt />
      <BotCreateDialog onCreated={() => leaveBotWorkbenchTo("chat")} />
      <MobileSettingsSheet open={settingsOpen} onClose={() => setSettingsOpen(false)} />
      <MobileViewerOverlay />
      <Toaster />
    </div>
  );
}
