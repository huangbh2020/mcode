/**
 * Per-Bot floating segmented pill tab bar (Scheme A) rendered in the center slot
 * of BotContactHeader (`h-10` / 40px locked, single-line, zero wrapping).
 *
 * - Home chat (`botRole === "home"`) stays pinned first and cannot be closed or deleted.
 * - Remaining unarchived chats fill the measured track budget in stable creation order
 *   (active tab prioritized so it never scrolls out of sight); overflowing tabs fold
 *   into the searchable `⌄ N` dropdown popover (`AllBotChatsPopover`).
 * - Closing a non-empty `chat` tab archives it (`archived: true`, reversible with Undo
 *   toast) instead of hard-deleting. Empty untouched `chat` tabs clean up silently.
 *   Running `chat` tabs prompt before archiving because archiving disposes the runtime.
 * - Explicit permanent deletion lives in `⌄ N` (and the right-click menu) with a
 *   `ConfirmDialog` guard and an amber warning for running turns.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Popover } from "@base-ui/react/popover";
import type { Bot } from "@contracts/bot";
import type { Session } from "@contracts/session";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconArchive,
  IconArrowBackUp,
  IconArrowDownLeft,
  IconChevronDown,
  IconHome,
  IconLink,
  IconLoader2,
  IconLock,
  IconMessageCircle,
  IconPencil,
  IconPlus,
  IconRotateClockwise,
  IconSearch,
  IconShieldLock,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { formatRelativeTime } from "@renderer/lib/time.js";
import {
  EMPTY_BOT_SESSIONS,
  getBotArchivedChatSessions,
  getBotChatSessions,
  useBotStore,
} from "@renderer/stores/botStore.js";
import { useSessionStore, isCenterEditorFocused } from "@renderer/stores/sessionStore.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { getSessionPendingAttention } from "./botPendingAttention.js";
import {
  computeBotTabTrackBudget,
  computeBotTitlebarTabBudget,
  computeVisibleBotTabs,
  estimateBotTabWidth,
} from "./botChatTabsLayout.js";

interface ContextMenuState {
  sessionId: string;
  x: number;
  y: number;
}

type PopoverFilter = "all" | "open" | "archived" | "running";

function BotRoleIcon({
  session,
  isHome,
  isActive,
  isRunning,
  hasPending,
  size = 12.5,
}: {
  session: Session;
  isHome: boolean;
  isActive: boolean;
  isRunning: boolean;
  hasPending: boolean;
  size?: number;
}) {
  if (hasPending) {
    return <IconShieldLock size={size} stroke={1.9} className="shrink-0 animate-pulse text-amber-500" />;
  }
  if (isRunning) {
    return <IconLoader2 size={size} stroke={2} className="shrink-0 animate-spin text-accent" />;
  }
  if (isHome) {
    return (
      <IconHome
        size={size}
        stroke={1.9}
        className={cn("shrink-0", isActive ? "text-content-muted" : "text-content-subtle/85")}
      />
    );
  }
  if (session.botRole === "channel") {
    return (
      <IconLink
        size={size}
        stroke={1.85}
        className={cn("shrink-0", isActive ? "text-emerald-500" : "text-content-subtle/85")}
      />
    );
  }
  if (session.botRole === "delegated") {
    return (
      <IconArrowDownLeft
        size={size}
        stroke={1.9}
        className={cn("shrink-0", isActive ? "text-sky-400" : "text-sky-400/75")}
      />
    );
  }
  return (
    <IconMessageCircle
      size={size}
      stroke={1.85}
      className={cn("shrink-0", isActive ? "text-content-muted" : "text-content-subtle/85")}
    />
  );
}

export const BotChatTabs = memo(function BotChatTabs({
  bot,
  activeSessionId,
  variant = "pill",
}: {
  bot: Bot;
  activeSessionId: string;
  /** `"pill"` = legacy sunken rounded-full track (mobile BotContactHeader);
   *  `"titlebar"` = floating rounded-lg tabs matching regular SessionTabs in desktop Titlebar. */
  variant?: "pill" | "titlebar";
}) {
  const isTitlebar = variant === "titlebar";
  const { t } = useI18n();
  const { bucketKey: fileBucketKey } = useActiveFilesWorkspace();
  const editorFocused = useSessionStore((s) =>
    isTitlebar ? isCenterEditorFocused(s, fileBucketKey) : false,
  );
  const rawSessions = useBotStore((s) => s.sessionsByBot[bot.id] ?? EMPTY_BOT_SESSIONS);
  const openBotChatTab = useBotStore((s) => s.openBotChatTab);
  const startBotChat = useBotStore((s) => s.startBotChat);
  const renameBotChat = useBotStore((s) => s.renameBotChat);
  const archiveBotChat = useBotStore((s) => s.archiveBotChat);
  const deleteBotChat = useBotStore((s) => s.deleteBotChat);

  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);

  const chatSessions = useMemo(
    () => getBotChatSessions(bot, rawSessions, orchWorkersById),
    [bot, rawSessions, orchWorkersById],
  );
  const archivedSessions = useMemo(
    () => getBotArchivedChatSessions(bot, rawSessions, orchWorkersById),
    [bot, rawSessions, orchWorkersById],
  );

  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [confirmArchiveRunning, setConfirmArchiveRunning] = useState<Session | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Session | null>(null);
  const [confirmCloseOthers, setConfirmCloseOthers] = useState<string | null>(null);
  const [trackBudget, setTrackBudget] = useState(460);

  const rootRef = useRef<HTMLDivElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }
  }, [editingId]);

  useLayoutEffect(() => {
    const node = rootRef.current;
    if (!node) return;
    if (isTitlebar) {
      const centerEl = node.closest(".bot-titlebar-center") as HTMLElement | null;
      if (!centerEl) return;
      const measure = () => {
        const rightEl = centerEl.querySelector(".bot-titlebar-actions") as HTMLElement | null;
        const leadingEl = centerEl.querySelector(".bot-titlebar-leading") as HTMLElement | null;
        const workersEl = centerEl.querySelector(".bot-titlebar-workers") as HTMLElement | null;
        const next = computeBotTitlebarTabBudget(
          centerEl.clientWidth,
          rightEl?.offsetWidth ?? 150,
          leadingEl?.offsetWidth ?? 0,
          workersEl?.offsetWidth ?? 0,
        );
        setTrackBudget((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
      };
      measure();
      const ro = new ResizeObserver(measure);
      ro.observe(centerEl);
      const rightEl = centerEl.querySelector(".bot-titlebar-actions");
      if (rightEl) ro.observe(rightEl);
      const leadingEl = centerEl.querySelector(".bot-titlebar-leading");
      if (leadingEl) ro.observe(leadingEl);
      const workersEl = centerEl.querySelector(".bot-titlebar-workers");
      if (workersEl) ro.observe(workersEl);
      // Watch for `.bot-titlebar-workers` mounting/unmounting when the first
      // Worker chip opens or the last one closes so `trackBudget` updates immediately.
      const mo = new MutationObserver(() => {
        const nextWorkersEl = centerEl.querySelector(".bot-titlebar-workers");
        if (nextWorkersEl) ro.observe(nextWorkersEl);
        measure();
      });
      mo.observe(centerEl, { childList: true });
      return () => {
        mo.disconnect();
        ro.disconnect();
      };
    }

    const hdr = node.closest(".bot-contact-hdr") as HTMLElement | null;
    if (!hdr) return;

    const measure = () => {
      const hdrW = hdr.clientWidth;
      const grid = hdr.querySelector(".bot-contact-hdr-grid") as HTMLElement | null;
      const leftEl = grid?.children[0] as HTMLElement | undefined;
      const rightEl = grid?.children[2] as HTMLElement | undefined;
      const next = computeBotTabTrackBudget(
        hdrW,
        leftEl?.offsetWidth ?? 160,
        rightEl?.offsetWidth ?? 140,
      );
      setTrackBudget((prev) => (Math.abs(prev - next) >= 2 ? next : prev));
    };

    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(hdr);
    return () => ro.disconnect();
  }, [bot.id, isTitlebar]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onPointerDown = () => setCtxMenu(null);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [ctxMenu]);

  const getTabLabel = useCallback(
    (s: Session, index?: number): string => {
      const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
      if (isHome) {
        if (!s.title || s.title === bot.name || s.title === `${bot.name} · Home`) {
          return t("bots.tabs.home");
        }
        return s.title;
      }
      if (!s.title || s.title === "New session") {
        const resolvedIdx =
          index !== undefined && index >= 0
            ? index
            : chatSessions.findIndex((c) => c.id === s.id);
        return t("bots.tabs.chatFallback", { n: Math.max(1, resolvedIdx + 1) });
      }
      return s.title;
    },
    [bot.homeSessionId, bot.name, chatSessions, t],
  );

  const isSessionEmpty = useCallback((s: Session): boolean => {
    const st = useSessionStore.getState();
    if (st.runningBySession[s.id]) return false;
    if (st.historyLoadedBySession[s.id]) {
      if ((st.messagesBySession[s.id]?.length ?? 0) > 0) return false;
    }
    return !s.claudeSessionId && (!s.title || s.title === "New session");
  }, []);

  const hasContentOrRunning = useCallback(
    (s: Session): boolean => {
      if (runningBySession[s.id]) return true;
      return !isSessionEmpty(s);
    },
    [isSessionEmpty, runningBySession],
  );

  const handleNewChat = useCallback(async () => {
    if (creating) return;
    setCreating(true);
    try {
      await startBotChat(bot.id);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.tabs.createFailed", { error: (err as Error).message }),
      });
    } finally {
      setCreating(false);
    }
  }, [bot.id, creating, startBotChat, t]);

  const startRename = useCallback(
    (s: Session, index: number) => {
      setCtxMenu(null);
      setEditingId(s.id);
      setEditDraft(getTabLabel(s, index));
    },
    [getTabLabel],
  );

  const commitRename = useCallback(async () => {
    if (!editingId) return;
    const id = editingId;
    const nextTitle = editDraft.trim();
    setEditingId(null);
    if (!nextTitle) return;
    const idx = chatSessions.findIndex((c) => c.id === id);
    const current = idx >= 0 ? chatSessions[idx] : null;
    if (current && getTabLabel(current, idx) === nextTitle) return;
    try {
      await renameBotChat(bot.id, id, nextTitle);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.tabs.renameFailed", { error: (err as Error).message }),
      });
    }
  }, [bot.id, chatSessions, editDraft, editingId, getTabLabel, renameBotChat, t]);

  const handleReopenChat = useCallback(
    async (s: Session, activate = true) => {
      try {
        await archiveBotChat(bot.id, s.id, false);
        if (activate) {
          await openBotChatTab(bot.id, s.id);
        }
        useToastStore.getState().push({
          kind: "info",
          title: t("bots.tabs.reopenedToast", { title: getTabLabel(s) }),
          dedupKey: `bot-reopen:${s.id}`,
          duration: 3500,
        });
      } catch (err) {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.tabs.reopenFailed", { error: (err as Error).message }),
        });
      }
    },
    [archiveBotChat, bot.id, getTabLabel, openBotChatTab, t],
  );

  const performArchiveChat = useCallback(
    async (s: Session, opts?: { showUndo?: boolean }) => {
      const label = getTabLabel(s);
      const wasActive = useSessionStore.getState().activeSessionId === s.id;
      try {
        await archiveBotChat(bot.id, s.id, true);
        if (opts?.showUndo !== false) {
          useToastStore.getState().push({
            kind: "info",
            title: t("bots.tabs.closedToHistoryToast", { title: label }),
            dedupKey: `bot-archive:${s.id}`,
            duration: 6000,
            actionLabel: t("bots.tabs.undo"),
            onAction: () => {
              void archiveBotChat(bot.id, s.id, false)
                .then(() => {
                  if (wasActive) return openBotChatTab(bot.id, s.id);
                  return undefined;
                })
                .catch((err) => {
                  useToastStore.getState().push({
                    kind: "error",
                    title: t("bots.tabs.reopenFailed", { error: (err as Error).message }),
                  });
                });
            },
          });
        }
      } catch (err) {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.tabs.archiveFailed", { error: (err as Error).message }),
        });
      }
    },
    [archiveBotChat, bot.id, getTabLabel, openBotChatTab, t],
  );

  const requestCloseChat = useCallback(
    (s: Session) => {
      setCtxMenu(null);
      if (s.botRole !== "chat" || s.id === bot.homeSessionId) return;
      if (runningBySession[s.id]) {
        setConfirmArchiveRunning(s);
        return;
      }
      if (!hasContentOrRunning(s)) {
        // Empty untouched draft: delete silently instead of cluttering history.
        void deleteBotChat(bot.id, s.id).catch(() => undefined);
        return;
      }
      void performArchiveChat(s, { showUndo: true });
    },
    [bot.homeSessionId, bot.id, deleteBotChat, hasContentOrRunning, performArchiveChat, runningBySession],
  );

  const executeCloseOthers = useCallback(
    async (keepSessionId: string) => {
      const targets = chatSessions.filter(
        (s) => s.botRole === "chat" && s.id !== bot.homeSessionId && s.id !== keepSessionId,
      );
      if (targets.some((s) => s.id === activeSessionId)) {
        await openBotChatTab(bot.id, keepSessionId);
      }
      let archivedCount = 0;
      for (const s of targets) {
        try {
          if (!runningBySession[s.id] && !hasContentOrRunning(s)) {
            await deleteBotChat(bot.id, s.id);
          } else {
            await archiveBotChat(bot.id, s.id, true);
            archivedCount += 1;
          }
        } catch {
          // Error already surfaced via toast / store rollback.
        }
      }
      if (archivedCount > 0) {
        useToastStore.getState().push({
          kind: "info",
          title: t("bots.tabs.closedOthersToast", { n: archivedCount }),
          duration: 4500,
        });
      }
    },
    [
      activeSessionId,
      archiveBotChat,
      bot.homeSessionId,
      bot.id,
      chatSessions,
      deleteBotChat,
      hasContentOrRunning,
      openBotChatTab,
      runningBySession,
      t,
    ],
  );

  const totalChatCount = chatSessions.length + archivedSessions.length;
  const showOverflowTrigger = totalChatCount >= 2;

  const layoutItems = useMemo(
    () =>
      chatSessions.map((s, idx) => {
        const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
        const isCloseable = !isHome && s.botRole === "chat";
        const label = getTabLabel(s, idx);
        const pending = Boolean(
          getSessionPendingAttention(
            s.id,
            pendingApprovals,
            pendingPlanApprovalBySession,
            pendingQuestionBySession,
          ),
        );
        return {
          id: s.id,
          isHome,
          width: estimateBotTabWidth(label, { isHome, isCloseable }),
          running: Boolean(runningBySession[s.id]),
          pending,
        };
      }),
    [
      bot.homeSessionId,
      chatSessions,
      getTabLabel,
      pendingApprovals,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
      runningBySession,
    ],
  );

  const layout = useMemo(
    () =>
      computeVisibleBotTabs({
        items: layoutItems,
        activeId: activeSessionId,
        maxTrackWidth: trackBudget,
        showOverflowTrigger,
        totalCount: totalChatCount,
      }),
    [activeSessionId, layoutItems, showOverflowTrigger, totalChatCount, trackBudget],
  );

  const visibleIdSet = useMemo(() => new Set(layout.visibleIds), [layout.visibleIds]);
  const visibleSessions = useMemo(
    () => chatSessions.filter((s) => visibleIdSet.has(s.id)),
    [chatSessions, visibleIdSet],
  );

  const archivedHasPending = useMemo(
    () =>
      archivedSessions.some((s) =>
        Boolean(
          getSessionPendingAttention(
            s.id,
            pendingApprovals,
            pendingPlanApprovalBySession,
            pendingQuestionBySession,
          ),
        ),
      ),
    [archivedSessions, pendingApprovals, pendingPlanApprovalBySession, pendingQuestionBySession],
  );
  const archivedHasRunning = useMemo(
    () => archivedSessions.some((s) => Boolean(runningBySession[s.id])),
    [archivedSessions, runningBySession],
  );

  if (chatSessions.length === 0) return null;

  const ctxSessionIdx = ctxMenu
    ? chatSessions.findIndex((s) => s.id === ctxMenu.sessionId)
    : -1;
  const ctxSession = ctxSessionIdx >= 0 ? chatSessions[ctxSessionIdx] : null;
  const ctxCanClose =
    ctxSession != null && ctxSession.botRole === "chat" && ctxSession.id !== bot.homeSessionId;
  const ctxOtherCloseableCount = ctxSession
    ? chatSessions.filter(
        (s) => s.botRole === "chat" && s.id !== bot.homeSessionId && s.id !== ctxSession.id,
      ).length
    : 0;

  const closeOthersTargets = confirmCloseOthers
    ? chatSessions.filter(
        (s) => s.botRole === "chat" && s.id !== bot.homeSessionId && s.id !== confirmCloseOthers,
      )
    : [];
  const closeOthersRunningCount = closeOthersTargets.filter((s) => runningBySession[s.id]).length;

  const overflowDotPending = layout.hiddenPending || archivedHasPending;
  const overflowDotRunning = !overflowDotPending && (layout.hiddenRunning || archivedHasRunning);

  const handleActivateTab = useCallback(
    (s: Session) => {
      if (isTitlebar) {
        const st = useSessionStore.getState();
        if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
        if (st.leftPeekOpen) st.setLeftPeekOpen(false);
        if (st.rightPeekOpen) st.setRightPeekOpen(false);
        if (st.planTabActiveBySession[s.id]) st.setPlanTabActive(s.id, false);
        if (st.centerTabFocus !== "chat") st.setCenterTabFocus("chat");
      }
      void openBotChatTab(bot.id, s.id);
    },
    [bot.id, isTitlebar, openBotChatTab],
  );

  return (
    <>
      <div
        ref={rootRef}
        className={cn(
          isTitlebar
            ? "inline-flex h-full min-w-0 flex-nowrap items-center gap-0.5 overflow-hidden"
            : "bot-contact-pill-track bot-contact-center-tabs inline-flex h-[28px] min-w-0 flex-nowrap items-center gap-0.5 overflow-hidden rounded-full border border-edge/55 bg-surface-muted p-[2px]",
        )}
        style={{ maxWidth: trackBudget }}
        role="tablist"
        aria-label={t("bots.tabs.ariaLabel", { name: bot.name })}
      >
        {visibleSessions.map((s, visIdx) => {
          const idx = chatSessions.findIndex((c) => c.id === s.id);
          const isActive = s.id === activeSessionId;
          const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
          const isCloseable = !isHome && s.botRole === "chat";
          const isRunning = Boolean(runningBySession[s.id]);
          const unread = unreadBySession[s.id] ?? 0;
          const pending = Boolean(
            getSessionPendingAttention(
              s.id,
              pendingApprovals,
              pendingPlanApprovalBySession,
              pendingQuestionBySession,
            ),
          );
          const label = getTabLabel(s, idx);
          const isEditing = editingId === s.id;
          const showReturnAffordance = isTitlebar && isActive && editorFocused && !isEditing;
          const prevSession = visIdx > 0 ? visibleSessions[visIdx - 1] : null;
          const showInactiveDivider =
            isTitlebar && prevSession != null && !isActive && prevSession.id !== activeSessionId;

          return (
            <div key={s.id} className="flex min-w-0 shrink items-center">
              {showInactiveDivider && (
                <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-edge/65" />
              )}
              <div
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                style={
                  isTitlebar
                    ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
                    : undefined
                }
                onClick={() => {
                  if (!isEditing) handleActivateTab(s);
                }}
                onMouseDown={(e) => {
                  if (e.button === 1 && isCloseable) {
                    e.preventDefault();
                    requestCloseChat(s);
                  }
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  startRename(s, idx);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setCtxMenu({ sessionId: s.id, x: e.clientX, y: e.clientY });
                }}
                title={showReturnAffordance ? t("layout.backToChat") : label}
                className={cn(
                  "group relative flex min-w-0 cursor-pointer select-none items-center gap-1.5 text-[11.5px] transition-all duration-150",
                  isTitlebar
                    ? cn(
                        "h-[30px] px-2.5",
                        showReturnAffordance ? "rounded-full" : "rounded-lg",
                        isHome ? "shrink-0" : "min-w-[82px] max-w-[176px] shrink",
                        isCloseable && "pr-1.5",
                        showReturnAffordance
                          ? "session-return-capsule z-10 border border-accent/40 bg-accent/12 font-medium text-content shadow-[0_0_0_1px_rgb(var(--accent)/0.08)] hover:border-accent/65 hover:bg-accent/20"
                          : isActive
                            ? "z-10 border border-edge/90 bg-surface font-medium text-content shadow-[0_1px_2px_rgb(15_23_42/0.08)] dark:shadow-[0_1px_3px_rgb(0_0_0/0.3)]"
                            : "border border-transparent text-content-muted hover:bg-surface-hover/65 hover:text-content",
                      )
                    : cn(
                        "h-[22px] rounded-full",
                        isHome ? "shrink-0 px-2.5" : "max-w-[152px] shrink px-2.5",
                        isCloseable && "pr-1.5",
                        isActive
                          ? "bot-contact-pill-active bg-surface-card font-semibold text-content"
                          : "font-medium text-content-subtle hover:bg-surface-hover/40 hover:text-content",
                      ),
                )}
              >
                {isTitlebar && isActive && !showReturnAffordance && (
                  <span
                    aria-hidden
                    className="sk-tab-underline pointer-events-none absolute inset-x-2.5 -bottom-px h-[2px] rounded-full bg-accent/90"
                  />
                )}
                {showReturnAffordance && (
                  <IconArrowBackUp
                    size={12}
                    stroke={2.2}
                    className="session-return-arrow shrink-0 text-accent-strong dark:text-accent"
                  />
                )}
                <BotRoleIcon
                  session={s}
                  isHome={isHome}
                  isActive={isActive}
                  isRunning={isRunning}
                  hasPending={pending}
                  size={12.5}
                />

                {isEditing ? (
                  <input
                    ref={editInputRef}
                    type="text"
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                    onBlur={() => void commitRename()}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void commitRename();
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        setEditingId(null);
                      }
                    }}
                    className={cn(
                      "w-20 min-w-[48px] border border-accent/60 bg-surface px-1.5 py-0 text-[11px] font-normal text-content outline-none",
                      isTitlebar ? "rounded-md" : "rounded-full",
                    )}
                  />
                ) : (
                  <span className="min-w-0 truncate">{label}</span>
                )}

                {!isActive && unread > 0 && !pending && !isEditing && (
                  <span
                    aria-hidden
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full bg-accent",
                      isCloseable && "group-hover:hidden",
                    )}
                  />
                )}

                {isCloseable && !isEditing && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      requestCloseChat(s);
                    }}
                    aria-label={t("bots.tabs.close")}
                    title={t("bots.tabs.close")}
                    className={cn(
                      "-mr-0.5 flex h-4 w-4 shrink-0 items-center justify-center text-content-subtle transition-colors hover:bg-surface-hover hover:text-content",
                      isTitlebar ? "rounded-[5px]" : "rounded-full",
                      isActive ? "opacity-65 hover:opacity-100" : "hidden group-hover:flex",
                    )}
                  >
                    <IconX size={10.5} />
                  </button>
                )}
              </div>
            </div>
          );
        })}

        {!isTitlebar && <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-edge/60" />}

        {/* Inline new-chat button */}
        <button
          type="button"
          onClick={() => void handleNewChat()}
          disabled={creating}
          style={
            isTitlebar ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties) : undefined
          }
          title={t("bots.tabs.newChat")}
          aria-label={t("bots.tabs.newChat")}
          className={cn(
            "flex shrink-0 items-center justify-center text-content-subtle transition-colors",
            isTitlebar ? "ml-0.5 h-[26px] w-[26px] rounded-md" : "h-[22px] w-[22px] rounded-full",
            creating
              ? "cursor-wait opacity-60"
              : isTitlebar
                ? "hover:bg-surface-hover hover:text-content"
                : "hover:bg-surface-card hover:text-content",
          )}
        >
          {creating ? (
            <IconLoader2 size={isTitlebar ? 13 : 12} className="animate-spin" />
          ) : (
            <IconPlus size={isTitlebar ? 14 : 13} />
          )}
        </button>

        {/* All-chats searchable dropdown trigger (`N ⌄`) */}
        {showOverflowTrigger && (
          <AllBotChatsPopover
            variant={variant}
            open={popoverOpen}
            onOpenChange={setPopoverOpen}
            bot={bot}
            activeSessionId={activeSessionId}
            openSessions={chatSessions}
            archivedSessions={archivedSessions}
            totalCount={totalChatCount}
            hasOverflow={layout.hiddenCount > 0}
            dotPending={overflowDotPending}
            dotRunning={overflowDotRunning}
            getTabLabel={getTabLabel}
            isSessionEmpty={isSessionEmpty}
            onNewChat={() => void handleNewChat()}
            onActivate={(s) => {
              if (s.archived) {
                void handleReopenChat(s, true);
              } else {
                handleActivateTab(s);
              }
            }}
            onArchive={requestCloseChat}
            onDelete={(s) => {
              if (s.botRole !== "chat" || s.id === bot.homeSessionId) return;
              setConfirmDelete(s);
            }}
          />
        )}
      </div>

      {/* Right-click tab context menu */}
      {ctxMenu &&
        ctxSession &&
        createPortal(
          <div
            role="menu"
            onPointerDown={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              left: Math.min(ctxMenu.x, window.innerWidth - 180),
              top: Math.min(ctxMenu.y, window.innerHeight - 200),
              zIndex: 80,
            }}
            className="min-w-[168px] rounded-lg border border-edge bg-surface p-1 shadow-lg"
          >
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setCtxMenu(null);
                void handleNewChat();
              }}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-content transition-colors hover:bg-surface-hover"
            >
              <IconPlus size={13} className="text-content-muted" />
              <span>{t("bots.tabs.newChat")}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => startRename(ctxSession, ctxSessionIdx)}
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-content transition-colors hover:bg-surface-hover"
            >
              <IconPencil size={13} className="text-content-muted" />
              <span>{t("bots.tabs.rename")}</span>
            </button>
            {ctxOtherCloseableCount > 0 && (
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const keepId = ctxSession.id;
                  setCtxMenu(null);
                  setConfirmCloseOthers(keepId);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-content transition-colors hover:bg-surface-hover"
              >
                <IconArchive size={13} className="text-content-muted" />
                <span>{t("bots.tabs.closeOthers")}</span>
              </button>
            )}
            {ctxCanClose && (
              <>
                <div className="my-1 border-t border-edge/60" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => requestCloseChat(ctxSession)}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-content transition-colors hover:bg-surface-hover"
                >
                  <IconArchive size={13} className="text-content-muted" />
                  <span>{t("bots.tabs.close")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const target = ctxSession;
                    setCtxMenu(null);
                    setConfirmDelete(target);
                  }}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-red-500 transition-colors hover:bg-red-500/10"
                >
                  <IconTrash size={13} />
                  <span>{t("bots.tabs.closePermanent")}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}

      {/* Running-tab archive warning */}
      <ConfirmDialog
        open={confirmArchiveRunning != null}
        onOpenChange={(open) => {
          if (!open) setConfirmArchiveRunning(null);
        }}
        title={t("bots.tabs.archiveRunningTitle")}
        description={t("bots.tabs.archiveRunningDesc", {
          title: confirmArchiveRunning ? getTabLabel(confirmArchiveRunning) : "",
        })}
        confirmText={t("bots.tabs.archiveRunningConfirm")}
        onConfirm={() => {
          const target = confirmArchiveRunning;
          setConfirmArchiveRunning(null);
          if (!target) return;
          void performArchiveChat(target, { showUndo: true });
        }}
      />

      {/* Explicit permanent delete confirmation */}
      <ConfirmDialog
        open={confirmDelete != null}
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(null);
        }}
        title={t("bots.tabs.deleteConfirmTitle")}
        description={
          <div className="space-y-2">
            <div>
              {t("bots.tabs.deleteConfirmDesc", {
                title: confirmDelete ? getTabLabel(confirmDelete) : "",
              })}
            </div>
            {confirmDelete && runningBySession[confirmDelete.id] && (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11.5px] leading-snug text-amber-600 dark:text-amber-400">
                <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span>{t("bots.tabs.deleteRunningWarning")}</span>
              </div>
            )}
          </div>
        }
        confirmText={t("bots.tabs.closePermanent")}
        danger
        onConfirm={() => {
          const target = confirmDelete;
          setConfirmDelete(null);
          if (!target) return;
          void deleteBotChat(bot.id, target.id).catch(() => undefined);
        }}
      />

      {/* Close others (archive to history) confirmation */}
      <ConfirmDialog
        open={confirmCloseOthers != null}
        onOpenChange={(open) => {
          if (!open) setConfirmCloseOthers(null);
        }}
        title={t("bots.tabs.closeOthersConfirmTitle")}
        description={
          <div className="space-y-2">
            <div>{t("bots.tabs.closeOthersConfirmDesc")}</div>
            {closeOthersRunningCount > 0 && (
              <div className="flex items-start gap-2 rounded-md border border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11.5px] leading-snug text-amber-600 dark:text-amber-400">
                <IconAlertTriangle size={14} className="mt-0.5 shrink-0" />
                <span>
                  {t("bots.tabs.closeOthersRunningNote", { n: closeOthersRunningCount })}
                </span>
              </div>
            )}
          </div>
        }
        confirmText={t("bots.tabs.closeOthers")}
        onConfirm={() => {
          const keepId = confirmCloseOthers;
          setConfirmCloseOthers(null);
          if (!keepId) return;
          void executeCloseOthers(keepId);
        }}
      />
    </>
  );
});

/* ───────────────────── Searchable `N ⌄` Popover ───────────────────── */

function AllBotChatsPopover({
  variant = "pill",
  open,
  onOpenChange,
  bot,
  activeSessionId,
  openSessions,
  archivedSessions,
  totalCount,
  hasOverflow,
  dotPending,
  dotRunning,
  getTabLabel,
  isSessionEmpty,
  onNewChat,
  onActivate,
  onArchive,
  onDelete,
}: {
  variant?: "pill" | "titlebar";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bot: Bot;
  activeSessionId: string;
  openSessions: ReadonlyArray<Session>;
  archivedSessions: ReadonlyArray<Session>;
  totalCount: number;
  hasOverflow: boolean;
  dotPending: boolean;
  dotRunning: boolean;
  getTabLabel: (s: Session, index?: number) => string;
  isSessionEmpty: (s: Session) => boolean;
  onNewChat: () => void;
  onActivate: (s: Session) => void;
  onArchive: (s: Session) => void;
  onDelete: (s: Session) => void;
}) {
  const { t } = useI18n();
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<PopoverFilter>("all");
  const popupRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useSuppressBrowserView(open, popupRef);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setFilter("all");
      return;
    }
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open]);

  const runningCount = useMemo(() => {
    let n = 0;
    for (const s of openSessions) if (runningBySession[s.id]) n += 1;
    for (const s of archivedSessions) if (runningBySession[s.id]) n += 1;
    return n;
  }, [archivedSessions, openSessions, runningBySession]);

  const matchRow = useCallback(
    (s: Session, isArchived: boolean, q: string) => {
      if (filter === "open" && isArchived) return false;
      if (filter === "archived" && !isArchived) return false;
      if (filter === "running" && !runningBySession[s.id]) return false;
      if (q) {
        const label = getTabLabel(s).toLowerCase();
        if (!label.includes(q)) return false;
      }
      return true;
    },
    [filter, getTabLabel, runningBySession],
  );

  const q = query.trim().toLowerCase();
  const filteredOpen = useMemo(() => {
    const out = openSessions.filter((s) => matchRow(s, false, q));
    out.sort((a, b) => {
      const aHome = a.botRole === "home" || a.id === bot.homeSessionId ? 0 : 1;
      const bHome = b.botRole === "home" || b.id === bot.homeSessionId ? 0 : 1;
      if (aHome !== bHome) return aHome - bHome;
      return (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt);
    });
    return out;
  }, [bot.homeSessionId, matchRow, openSessions, q]);

  const filteredArchived = useMemo(
    () => archivedSessions.filter((s) => matchRow(s, true, q)),
    [archivedSessions, matchRow, q],
  );

  const renderRow = (s: Session, isArchived: boolean) => {
    const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
    const canManage = !isHome && s.botRole === "chat";
    const isActive = !isArchived && s.id === activeSessionId;
    const isRunning = Boolean(runningBySession[s.id]);
    const hasPending = Boolean(
      getSessionPendingAttention(
        s.id,
        pendingApprovals,
        pendingPlanApprovalBySession,
        pendingQuestionBySession,
      ),
    );
    const unread = !isActive ? (unreadBySession[s.id] ?? 0) : 0;
    const isEmpty = !isHome && isSessionEmpty(s);
    const label = getTabLabel(s);

    return (
      <div
        key={s.id}
        role="option"
        aria-selected={isActive}
        onClick={() => {
          onOpenChange(false);
          onActivate(s);
        }}
        className={cn(
          "group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 transition-colors",
          isActive
            ? "bg-accent/12 text-content"
            : "text-content hover:bg-surface-hover/65",
          isArchived && "opacity-80 hover:opacity-100",
        )}
      >
        <div className="flex h-4 w-4 shrink-0 items-center justify-center">
          <BotRoleIcon
            session={s}
            isHome={isHome}
            isActive={isActive}
            isRunning={isRunning}
            hasPending={hasPending}
            size={13.5}
          />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={cn(
                "truncate text-xs",
                isActive ? "font-semibold text-content" : "font-medium text-content",
              )}
            >
              {label}
            </span>
            {isHome && (
              <span className="shrink-0 rounded border border-edge/60 bg-surface-muted px-1 py-0 text-[9.5px] leading-[15px] text-content-subtle">
                {t("bots.tabs.home")}
              </span>
            )}
            {s.botRole === "channel" && (
              <span className="shrink-0 rounded border border-emerald-500/30 bg-emerald-500/10 px-1 py-0 text-[9.5px] leading-[15px] text-emerald-600 dark:text-emerald-400">
                {t("bots.tabs.badgeChannel")}
              </span>
            )}
            {s.botRole === "delegated" && (
              <span className="shrink-0 rounded border border-sky-500/30 bg-sky-500/10 px-1 py-0 text-[9.5px] leading-[15px] text-sky-600 dark:text-sky-400">
                {t("bots.tabs.badgeDelegated")}
              </span>
            )}
            {hasPending && (
              <span className="shrink-0 rounded bg-amber-500/15 px-1 py-0 text-[9.5px] font-medium leading-[15px] text-amber-600 dark:text-amber-400">
                {t("bots.tabs.badgePending")}
              </span>
            )}
            {!hasPending && isRunning && (
              <span className="shrink-0 rounded bg-accent/15 px-1 py-0 text-[9.5px] font-medium leading-[15px] text-accent-strong">
                {t("bots.tabs.badgeRunning")}
              </span>
            )}
            {isEmpty && (
              <span className="shrink-0 rounded border border-edge/60 bg-surface-muted px-1 py-0 text-[9.5px] leading-[15px] text-content-subtle">
                {t("bots.tabs.badgeEmpty")}
              </span>
            )}
            {unread > 0 && !hasPending && (
              <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
            )}
          </div>
          <div className="flex items-center gap-1.5 text-[10.5px] tabular-nums text-content-subtle">
            <span>{formatRelativeTime(s.updatedAt ?? s.createdAt)}</span>
            {isArchived && (
              <>
                <span>·</span>
                <span>{t("bots.tabs.badgeArchived")}</span>
              </>
            )}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          {isHome ? (
            <span
              className="flex h-6 w-6 items-center justify-center text-content-subtle/55"
              title={t("bots.tabs.homeLocked")}
              aria-label={t("bots.tabs.homeLocked")}
            >
              <IconLock size={12} />
            </span>
          ) : canManage ? (
            <>
              {isArchived ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenChange(false);
                    onActivate(s);
                  }}
                  title={t("bots.tabs.reopen")}
                  aria-label={t("bots.tabs.reopen")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                >
                  <IconRotateClockwise size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onArchive(s);
                  }}
                  title={t("bots.tabs.close")}
                  aria-label={t("bots.tabs.close")}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-content-subtle opacity-0 transition-all hover:bg-surface-hover hover:text-content group-hover:opacity-100 focus:opacity-100"
                >
                  <IconArchive size={13} />
                </button>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenChange(false);
                  onDelete(s);
                }}
                title={t("bots.tabs.closePermanent")}
                aria-label={t("bots.tabs.closePermanent")}
                className={cn(
                  "flex h-6 w-6 items-center justify-center rounded-md text-content-subtle transition-all hover:bg-red-500/12 hover:text-red-500",
                  !isArchived && "opacity-0 group-hover:opacity-100 focus:opacity-100",
                )}
              >
                <IconTrash size={13} />
              </button>
            </>
          ) : null}
        </div>
      </div>
    );
  };

  const isTitlebar = variant === "titlebar";

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger
        type="button"
        style={
          isTitlebar ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties) : undefined
        }
        title={t("bots.tabs.popoverTriggerTitle", { n: totalCount })}
        aria-label={t("bots.tabs.popoverTriggerTitle", { n: totalCount })}
        className={cn(
          "inline-flex shrink-0 items-center gap-1 text-[11px] tabular-nums outline-none transition-colors",
          isTitlebar
            ? cn(
                "ml-0.5 h-[26px] rounded-md border px-1.5 font-medium",
                dotPending
                  ? "border-amber-500/45 bg-amber-500/15 text-amber-600 hover:bg-amber-500/20 dark:text-amber-400"
                  : open
                    ? "border-edge bg-surface text-content shadow-sm"
                    : "border-edge/70 bg-surface-hover/55 text-content-muted hover:bg-surface-hover hover:text-content",
              )
            : cn(
                "h-[22px] rounded-full pl-2 pr-1.5 font-semibold",
                open
                  ? "bot-contact-pill-active bg-surface-card text-content"
                  : hasOverflow || archivedSessions.length > 0
                    ? "text-content-muted hover:bg-surface-card hover:text-content"
                    : "text-content-subtle hover:bg-surface-card hover:text-content",
              ),
        )}
      >
        {dotPending ? (
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-500" />
        ) : dotRunning ? (
          <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
        ) : null}
        <span>{totalCount}</span>
        <IconChevronDown size={11} className="shrink-0 opacity-75" />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner
          side="bottom"
          align={isTitlebar ? "start" : "end"}
          sideOffset={8}
          className="z-[60]"
        >
          <Popover.Popup
            ref={popupRef}
            className="flex w-[328px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl outline-none"
          >
            {/* Search bar */}
            <div className="flex items-center gap-1.5 border-b border-edge/80 px-2.5 py-2">
              <IconSearch size={13} className="shrink-0 text-content-subtle" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.stopPropagation();
                    onOpenChange(false);
                  } else if (e.key === "Enter") {
                    const first = filteredOpen[0] ?? filteredArchived[0];
                    if (first) {
                      onOpenChange(false);
                      onActivate(first);
                    }
                  }
                }}
                placeholder={t("bots.tabs.popoverSearchPlaceholder")}
                className="min-w-0 flex-1 bg-transparent text-xs text-content placeholder:text-content-subtle focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  aria-label={t("bots.tabs.popoverClearSearch")}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content"
                >
                  <IconX size={11} />
                </button>
              )}
            </div>

            {/* Filter chips */}
            <div className="flex items-center gap-1 border-b border-edge/55 bg-surface-card/55 px-2 py-1.5">
              {(
                [
                  ["all", t("bots.tabs.popoverFilterAll"), totalCount],
                  ["open", t("bots.tabs.popoverFilterOpen"), openSessions.length],
                  ["archived", t("bots.tabs.popoverFilterArchived"), archivedSessions.length],
                  ...(runningCount > 0
                    ? ([["running", t("bots.tabs.popoverFilterRunning"), runningCount]] as const)
                    : []),
                ] as const
              ).map(([id, label, count]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setFilter(id)}
                  className={cn(
                    "inline-flex h-[21px] items-center gap-1 rounded-md px-1.5 text-[11px] font-medium tabular-nums transition-colors",
                    filter === id
                      ? "bg-accent/15 font-semibold text-accent-strong"
                      : "text-content-subtle hover:bg-surface-hover/70 hover:text-content",
                  )}
                >
                  <span>{label}</span>
                  <span className="opacity-70">{count}</span>
                </button>
              ))}
            </div>

            {/* Grouped list */}
            <div className="max-h-[min(60vh,348px)] overflow-y-auto p-1.5" role="listbox">
              {filteredOpen.length > 0 && (
                <div>
                  <div className="flex items-center justify-between px-2 pb-1 pt-1 text-[10px] font-semibold tracking-wide text-content-subtle select-none">
                    <span>{t("bots.tabs.popoverGroupOpen")}</span>
                    <span className="tabular-nums">{filteredOpen.length}</span>
                  </div>
                  <div className="space-y-0.5">
                    {filteredOpen.map((s) => renderRow(s, false))}
                  </div>
                </div>
              )}

              {filteredArchived.length > 0 && (
                <div className={cn(filteredOpen.length > 0 && "mt-1.5 border-t border-edge/55 pt-1")}>
                  <div className="flex items-center justify-between px-2 pb-1 pt-1 text-[10px] font-semibold tracking-wide text-content-subtle select-none">
                    <span>{t("bots.tabs.popoverGroupArchived")}</span>
                    <span className="tabular-nums">{filteredArchived.length}</span>
                  </div>
                  <div className="space-y-0.5">
                    {filteredArchived.map((s) => renderRow(s, true))}
                  </div>
                </div>
              )}

              {filteredOpen.length === 0 && filteredArchived.length === 0 && (
                <div className="px-3 py-6 text-center text-xs text-content-subtle">
                  {t("bots.tabs.popoverEmpty")}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between gap-2 border-t border-edge/65 bg-surface-card/65 px-2.5 py-1.5 text-[10.5px] text-content-subtle">
              <span className="truncate">{t("bots.tabs.popoverFooterHint")}</span>
              <button
                type="button"
                onClick={() => {
                  onOpenChange(false);
                  onNewChat();
                }}
                className="inline-flex h-[22px] shrink-0 items-center gap-1 rounded-md bg-accent/12 px-2 text-[11px] font-semibold text-accent-strong transition-colors hover:bg-accent/20"
              >
                <IconPlus size={11} />
                <span>{t("bots.tabs.newChat")}</span>
              </button>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
