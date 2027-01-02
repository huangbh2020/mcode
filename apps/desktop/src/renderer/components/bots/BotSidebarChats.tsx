/**
 * Nested secondary conversation list rendered directly beneath an expanded Bot
 * row in `BotsSidebarSection`, plus the compact `BotArchivedChatsPopover`
 * triggered from the Bot row's right action bar.
 *
 * The Bot row itself represents the primary `home` chat, so only non-home
 * conversations (`chat`, `channel`, `delegated`) appear here. Hidden entirely
 * when the Bot has no secondary unarchived conversations.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Popover } from "@base-ui/react/popover";
import type { Automation } from "@contracts/automation";
import type { Bot } from "@contracts/bot";
import type { Session } from "@contracts/session";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconArchive,
  IconArrowDownLeft,
  IconCircleCheck,
  IconClock,
  IconHome,
  IconLink,
  IconLoader2,
  IconMessageCircle,
  IconPencil,
  IconPlayerStop,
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
  getBotChatSessions,
  isArchivableBotSession,
  useBotStore,
} from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { getSessionPendingAttention } from "./botPendingAttention.js";

interface ContextMenuState {
  sessionId: string;
  x: number;
  y: number;
}

type TranslateFn = ReturnType<typeof useI18n>["t"];

function getBotChatLabel(
  bot: Pick<Bot, "homeSessionId" | "name">,
  s: Session,
  chatSessions: ReadonlyArray<Session>,
  t: TranslateFn,
  index?: number,
): string {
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
}

function activateBotChatView(
  botId: string,
  sessionId: string,
  openBotChatTab: (botId: string, sessionId: string) => Promise<void>,
) {
  const st = useSessionStore.getState();
  if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
  if (st.leftPeekOpen) st.setLeftPeekOpen(false);
  if (st.rightPeekOpen) st.setRightPeekOpen(false);
  if (st.planTabActiveBySession[sessionId]) st.setPlanTabActive(sessionId, false);
  if (st.centerTabFocus !== "chat") st.setCenterTabFocus("chat");
  return openBotChatTab(botId, sessionId);
}

function BotChatDeleteDialog({
  target,
  title,
  isRunning,
  onClose,
  onConfirm,
}: {
  target: Session | null;
  title: string;
  isRunning: boolean;
  onClose: () => void;
  onConfirm: (session: Session) => void;
}) {
  const { t } = useI18n();
  return (
    <ConfirmDialog
      open={target != null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t("bots.tabs.deleteConfirmTitle")}
      description={
        <div className="space-y-2">
          <div>{t("bots.tabs.deleteConfirmDesc", { title })}</div>
          {isRunning && (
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
        if (!target) return;
        onClose();
        onConfirm(target);
      }}
    />
  );
}

function ChatRoleIcon({
  session,
  isHome,
  isActive,
  isRunning,
  hasPending,
}: {
  session: Session;
  isHome: boolean;
  isActive: boolean;
  isRunning: boolean;
  hasPending: boolean;
}) {
  if (hasPending) {
    return <IconShieldLock size={12.5} stroke={1.9} className="shrink-0 animate-pulse text-amber-500" />;
  }
  if (isRunning) {
    return <IconLoader2 size={12.5} stroke={2} className="shrink-0 animate-spin text-accent" />;
  }
  if (isHome) {
    return (
      <IconHome
        size={12.5}
        stroke={1.85}
        className={cn("shrink-0", isActive ? "text-accent-strong dark:text-accent" : "text-content-subtle")}
      />
    );
  }
  if (session.botRole === "channel") {
    return (
      <IconLink
        size={12.5}
        stroke={1.85}
        className={cn("shrink-0", isActive ? "text-emerald-500" : "text-content-subtle")}
      />
    );
  }
  if (session.botRole === "delegated") {
    return (
      <IconArrowDownLeft
        size={12.5}
        stroke={1.9}
        className={cn("shrink-0", isActive ? "text-sky-400" : "text-sky-400/75")}
      />
    );
  }
  return (
    <IconMessageCircle
      size={12.5}
      stroke={1.85}
      className={cn("shrink-0", isActive ? "text-accent-strong dark:text-accent" : "text-content-subtle")}
    />
  );
}

export interface SidebarRoutineItem {
  task: Automation;
  status: "running" | "waiting-approval" | "success" | "failed";
}

export const EMPTY_SIDEBAR_ROUTINES: ReadonlyArray<SidebarRoutineItem> = [];

function activateRoutineSessionView(taskSessionId: string) {
  const st = useSessionStore.getState();
  if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
  if (st.leftPeekOpen) st.setLeftPeekOpen(false);
  if (st.rightPeekOpen) st.setRightPeekOpen(false);
  if (st.planTabActiveBySession[taskSessionId]) st.setPlanTabActive(taskSessionId, false);
  if (st.centerTabFocus !== "chat") st.setCenterTabFocus("chat");
  return st.openTab(taskSessionId);
}

export const BotSidebarChats = memo(function BotSidebarChats({
  bot,
  activeSessionId,
  showSecondaryChats = true,
  sidebarRoutines = EMPTY_SIDEBAR_ROUTINES,
}: {
  bot: Bot;
  activeSessionId: string | null;
  showSecondaryChats?: boolean;
  sidebarRoutines?: ReadonlyArray<SidebarRoutineItem>;
}) {
  const { t } = useI18n();
  const hasLoadedSessions = useBotStore((s) => s.sessionsByBot[bot.id] !== undefined);
  const rawSessions = useBotStore((s) => s.sessionsByBot[bot.id] ?? EMPTY_BOT_SESSIONS);
  const workerOrigin = useBotStore((s) =>
    activeSessionId ? (s.workerOriginsById[activeSessionId] ?? null) : null,
  );
  const loadBotSessions = useBotStore((s) => s.loadBotSessions);
  const openBotChatTab = useBotStore((s) => s.openBotChatTab);
  const startBotChat = useBotStore((s) => s.startBotChat);
  const renameBotChat = useBotStore((s) => s.renameBotChat);
  const archiveBotChat = useBotStore((s) => s.archiveBotChat);
  const deleteBotChat = useBotStore((s) => s.deleteBotChat);
  const openBotHomeChat = useBotStore((s) => s.openBotHomeChat);
  const dismissSidebarRoutine = useBotStore((s) => s.dismissSidebarRoutine);
  const restoreSidebarRoutine = useBotStore((s) => s.restoreSidebarRoutine);

  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const stopAutomationRun = useSessionStore((s) => s.stopAutomationRun);

  useEffect(() => {
    if (!hasLoadedSessions) {
      void loadBotSessions(bot.id);
    }
  }, [bot.id, hasLoadedSessions, loadBotSessions]);

  const chatSessions = useMemo(
    () => getBotChatSessions(bot, rawSessions, orchWorkersById),
    [bot, rawSessions, orchWorkersById],
  );
  const secondaryChats = useMemo(
    () => chatSessions.filter((s) => !(s.botRole === "home" || s.id === bot.homeSessionId)),
    [bot.homeSessionId, chatSessions],
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [confirmArchiveRunning, setConfirmArchiveRunning] = useState<Session | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Session | null>(null);
  const [confirmCloseOthers, setConfirmCloseOthers] = useState<string | null>(null);

  const editInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }
  }, [editingId]);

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

  const getLabel = useCallback(
    (s: Session, index?: number): string =>
      getBotChatLabel(bot, s, chatSessions, t, index),
    [bot, chatSessions, t],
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

  const handleActivate = useCallback(
    (s: Session) => {
      void activateBotChatView(bot.id, s.id, openBotChatTab);
    },
    [bot.id, openBotChatTab],
  );

  const handleNewChat = useCallback(async () => {
    try {
      await startBotChat(bot.id);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.tabs.createFailed", { error: (err as Error).message }),
      });
    }
  }, [bot.id, startBotChat, t]);

  const startRename = useCallback(
    (s: Session, index: number) => {
      setCtxMenu(null);
      setEditingId(s.id);
      setEditDraft(getLabel(s, index));
    },
    [getLabel],
  );

  const commitRename = useCallback(async () => {
    if (!editingId) return;
    const id = editingId;
    const nextTitle = editDraft.trim();
    setEditingId(null);
    if (!nextTitle) return;
    const idx = chatSessions.findIndex((c) => c.id === id);
    const current = idx >= 0 ? chatSessions[idx] : null;
    if (current && getLabel(current, idx) === nextTitle) return;
    try {
      await renameBotChat(bot.id, id, nextTitle);
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.tabs.renameFailed", { error: (err as Error).message }),
      });
    }
  }, [bot.id, chatSessions, editDraft, editingId, getLabel, renameBotChat, t]);

  const performArchiveChat = useCallback(
    async (s: Session) => {
      const label = getLabel(s);
      const wasActive = useSessionStore.getState().activeSessionId === s.id;
      try {
        await archiveBotChat(bot.id, s.id, true);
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
      } catch (err) {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.tabs.archiveFailed", { error: (err as Error).message }),
        });
      }
    },
    [archiveBotChat, bot.id, getLabel, openBotChatTab, t],
  );

  const requestCloseChat = useCallback(
    (s: Session) => {
      setCtxMenu(null);
      if (!isArchivableBotSession(s, bot.homeSessionId)) return;
      if (runningBySession[s.id]) {
        if (s.botRole !== "chat") return;
        setConfirmArchiveRunning(s);
        return;
      }
      if (s.botRole === "chat" && !hasContentOrRunning(s)) {
        void deleteBotChat(bot.id, s.id).catch(() => undefined);
        return;
      }
      void performArchiveChat(s);
    },
    [bot.homeSessionId, bot.id, deleteBotChat, hasContentOrRunning, performArchiveChat, runningBySession],
  );

  const handleDismissRoutine = useCallback(
    (task: Automation) => {
      dismissSidebarRoutine(task.id, task.lastRunAt);
      if (task.taskSessionId && useSessionStore.getState().activeSessionId === task.taskSessionId) {
        void openBotHomeChat(bot.id);
      }
      useToastStore.getState().push({
        kind: "info",
        title: t("bots.routines.sidebarDismissedToast", { title: task.title }),
        dedupKey: `bot-routine-dismiss:${task.id}`,
        duration: 5000,
        actionLabel: t("bots.tabs.undo"),
        onAction: () => {
          restoreSidebarRoutine(task.id);
        },
      });
    },
    [bot.id, dismissSidebarRoutine, openBotHomeChat, restoreSidebarRoutine, t],
  );

  const isSessionCloseableNow = useCallback(
    (s: Session) => {
      if (!isArchivableBotSession(s, bot.homeSessionId)) return false;
      if (s.botRole === "chat") return true;
      return !runningBySession[s.id];
    },
    [bot.homeSessionId, runningBySession],
  );

  const executeCloseOthers = useCallback(
    async (keepSessionId: string) => {
      const targets = chatSessions.filter(
        (s) => isSessionCloseableNow(s) && s.id !== keepSessionId,
      );
      if (targets.some((s) => s.id === activeSessionId)) {
        await openBotChatTab(bot.id, keepSessionId);
      }
      let archivedCount = 0;
      for (const s of targets) {
        try {
          if (s.botRole === "chat" && !runningBySession[s.id] && !hasContentOrRunning(s)) {
            await deleteBotChat(bot.id, s.id);
          } else {
            await archiveBotChat(bot.id, s.id, true);
            archivedCount += 1;
          }
        } catch {
          // Toast already shown by store rollback.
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
      bot.id,
      chatSessions,
      deleteBotChat,
      hasContentOrRunning,
      isSessionCloseableNow,
      openBotChatTab,
      runningBySession,
      t,
    ],
  );

  const ctxSessionIdx = ctxMenu
    ? chatSessions.findIndex((s) => s.id === ctxMenu.sessionId)
    : -1;
  const ctxSession = ctxSessionIdx >= 0 ? chatSessions[ctxSessionIdx] : null;
  const ctxCanClose = ctxSession != null && isSessionCloseableNow(ctxSession);
  const ctxCanDelete =
    ctxSession != null && ctxSession.botRole === "chat" && ctxSession.id !== bot.homeSessionId;
  const ctxOtherCloseableCount = ctxSession
    ? chatSessions.filter((s) => isSessionCloseableNow(s) && s.id !== ctxSession.id).length
    : 0;

  const closeOthersTargets = confirmCloseOthers
    ? chatSessions.filter((s) => isSessionCloseableNow(s) && s.id !== confirmCloseOthers)
    : [];
  const closeOthersRunningCount = closeOthersTargets.filter((s) => runningBySession[s.id]).length;

  const effectiveActiveId =
    activeSessionId && chatSessions.some((c) => c.id === activeSessionId)
      ? activeSessionId
      : workerOrigin && chatSessions.some((c) => c.id === workerOrigin)
        ? workerOrigin
        : null;

  const visibleSecondaryChats =
    showSecondaryChats && hasLoadedSessions ? secondaryChats : EMPTY_BOT_SESSIONS;

  // Render nothing when neither visible scheduled routines nor expanded secondary chats exist.
  if (sidebarRoutines.length === 0 && visibleSecondaryChats.length === 0) {
    return null;
  }

  return (
    <>
      <div
        className="ml-[21px] mt-0.5 space-y-0.5 border-l border-edge/60 pb-1 pl-2"
        role="group"
        aria-label={t("bots.tabs.ariaLabel", { name: bot.name })}
      >
        {sidebarRoutines.map(({ task, status }) => {
          const isActive = Boolean(task.taskSessionId && activeSessionId === task.taskSessionId);
          const waitingApproval = status === "waiting-approval";
          const isLive = status === "running" || waitingApproval;
          const isFailed = status === "failed";
          const tooltip = waitingApproval
            ? t("bots.routines.sidebarWaitingTooltip", { title: task.title })
            : isLive
              ? t("bots.routines.sidebarTooltip", { title: task.title })
              : isFailed
                ? t("bots.routines.sidebarFailedTooltip", { title: task.title })
                : t("bots.routines.sidebarDoneTooltip", { title: task.title });
          return (
            <div
              key={`routine:${task.id}`}
              role="button"
              tabIndex={0}
              onClick={() => {
                if (task.taskSessionId) void activateRoutineSessionView(task.taskSessionId);
              }}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  if (task.taskSessionId) void activateRoutineSessionView(task.taskSessionId);
                }
              }}
              title={tooltip}
              className={cn(
                "group/routine relative flex h-[27px] cursor-pointer select-none items-center gap-1.5 rounded-[7px] px-1.5 text-[11.5px] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent",
                isActive
                  ? "bg-accent/[0.13] font-medium text-content"
                  : waitingApproval
                    ? "bg-amber-500/[0.08] font-medium text-content hover:bg-amber-500/[0.14]"
                    : isLive
                      ? "bg-teal-500/[0.07] font-medium text-content hover:bg-teal-500/[0.13]"
                      : isFailed
                        ? "bg-danger/[0.06] text-content hover:bg-danger/[0.11]"
                        : "text-content-muted hover:bg-surface-hover/55 hover:text-content",
              )}
            >
              {(isActive || waitingApproval) && (
                <span
                  aria-hidden
                  className={cn(
                    "pointer-events-none absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-full",
                    waitingApproval && !isActive ? "bg-amber-500" : "bg-accent",
                  )}
                />
              )}

              {waitingApproval ? (
                <IconShieldLock size={12.5} stroke={1.9} className="shrink-0 animate-pulse text-amber-500" />
              ) : isLive ? (
                <IconLoader2 size={12.5} stroke={2} className="shrink-0 animate-spin text-teal-600 dark:text-teal-400" />
              ) : isFailed ? (
                <IconAlertTriangle size={12.5} stroke={1.9} className="shrink-0 text-danger" />
              ) : (
                <IconCircleCheck size={12.5} stroke={1.9} className="shrink-0 text-emerald-500 dark:text-emerald-400" />
              )}

              <span className="min-w-0 flex-1 truncate">{task.title}</span>

              <span
                className={cn(
                  "inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0 text-[9px] font-medium leading-[14px] group-hover/routine:hidden",
                  waitingApproval
                    ? "bg-amber-500/20 text-amber-600 dark:text-amber-400"
                    : isFailed
                      ? "bg-danger/15 text-danger"
                      : "bg-teal-500/15 text-teal-600 dark:text-teal-400",
                )}
              >
                {!waitingApproval && <IconClock size={8.5} className="shrink-0" />}
                <span>
                  {waitingApproval
                    ? t("bots.approval.workerRowBadge")
                    : t("bots.routines.sidebarBadge")}
                </span>
              </span>

              {isLive ? (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    void stopAutomationRun(task.id);
                  }}
                  title={t("bots.workers.stop")}
                  aria-label={t("bots.workers.stop")}
                  className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-danger transition-colors hover:bg-danger/15 group-hover/routine:flex"
                >
                  <IconPlayerStop size={10} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    handleDismissRoutine(task);
                  }}
                  title={t("bots.routines.sidebarDismiss")}
                  aria-label={t("bots.routines.sidebarDismiss")}
                  className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content group-hover/routine:flex"
                >
                  <IconX size={10.5} />
                </button>
              )}
            </div>
          );
        })}

        {visibleSecondaryChats.map((s) => {
          const idx = chatSessions.findIndex((c) => c.id === s.id);
          const isActive = s.id === effectiveActiveId;
          const isRunning = Boolean(runningBySession[s.id]);
          const isCloseable = isSessionCloseableNow(s);
          const hasPending = Boolean(
            getSessionPendingAttention(
              s.id,
              pendingApprovals,
              pendingPlanApprovalBySession,
              pendingQuestionBySession,
            ),
          );
          const unread = !isActive ? (unreadBySession[s.id] ?? 0) : 0;
          const label = getLabel(s, idx);
          const isEditing = editingId === s.id;

          return (
            <div
              key={s.id}
              onClick={() => {
                if (!isEditing) handleActivate(s);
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
              title={label}
              className={cn(
                "group/chat relative flex h-[27px] cursor-pointer select-none items-center gap-1.5 rounded-[7px] px-1.5 text-[11.5px] transition-colors",
                isActive
                  ? "bg-accent/[0.13] font-medium text-content"
                  : "text-content-muted hover:bg-surface-hover/55 hover:text-content",
              )}
            >
              {isActive && (
                <span
                  aria-hidden
                  className="pointer-events-none absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-full bg-accent"
                />
              )}

              <ChatRoleIcon
                session={s}
                isHome={false}
                isActive={isActive}
                isRunning={isRunning}
                hasPending={hasPending}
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
                  className="h-5 min-w-0 flex-1 rounded border border-accent/60 bg-surface px-1.5 text-[11px] font-normal text-content outline-none"
                />
              ) : (
                <span className="min-w-0 flex-1 truncate">{label}</span>
              )}

              {!isEditing && s.botRole === "channel" && (
                <span
                  className={cn(
                    "shrink-0 rounded bg-emerald-500/10 px-1 py-0 text-[9px] leading-[14px] text-emerald-600 dark:text-emerald-400",
                    isCloseable && "group-hover/chat:hidden",
                  )}
                >
                  {t("bots.tabs.badgeChannel")}
                </span>
              )}
              {!isEditing && s.botRole === "delegated" && (
                <span
                  className={cn(
                    "shrink-0 rounded bg-sky-500/10 px-1 py-0 text-[9px] leading-[14px] text-sky-600 dark:text-sky-400",
                    isCloseable && "group-hover/chat:hidden",
                  )}
                >
                  {t("bots.tabs.badgeDelegated")}
                </span>
              )}

              {!isEditing && unread > 0 && !hasPending && (
                <span
                  aria-hidden
                  className={cn(
                    "h-1.5 w-1.5 shrink-0 rounded-full bg-accent",
                    isCloseable && "group-hover/chat:hidden",
                  )}
                />
              )}

              {!isEditing && isCloseable && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    requestCloseChat(s);
                  }}
                  title={t("bots.tabs.close")}
                  aria-label={t("bots.tabs.close")}
                  className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content group-hover/chat:flex"
                >
                  <IconX size={10.5} />
                </button>
              )}
            </div>
          );
        })}

      </div>

      {/* Right-click context menu */}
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
                {ctxCanDelete && (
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
                )}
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
          title: confirmArchiveRunning ? getLabel(confirmArchiveRunning) : "",
        })}
        confirmText={t("bots.tabs.archiveRunningConfirm")}
        onConfirm={() => {
          const target = confirmArchiveRunning;
          setConfirmArchiveRunning(null);
          if (!target) return;
          void performArchiveChat(target);
        }}
      />

      {/* Explicit permanent delete confirmation */}
      <BotChatDeleteDialog
        target={confirmDelete}
        title={confirmDelete ? getLabel(confirmDelete) : ""}
        isRunning={Boolean(confirmDelete && runningBySession[confirmDelete.id])}
        onClose={() => setConfirmDelete(null)}
        onConfirm={(target) => {
          void deleteBotChat(bot.id, target.id).catch(() => undefined);
        }}
      />

      {/* Close others confirmation */}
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

/**
 * Compact archive/history trigger + popover placed in the Bot row's right
 * action bar (next to `+` / pin / `…`). Replaces the always-present
 * "History N" tree row inside `BotSidebarChats`.
 */
export const BotArchivedChatsPopover = memo(function BotArchivedChatsPopover({
  bot,
  chatSessions,
  archivedSessions,
}: {
  bot: Bot;
  chatSessions: ReadonlyArray<Session>;
  archivedSessions: ReadonlyArray<Session>;
}) {
  const { t } = useI18n();
  const archiveBotChat = useBotStore((s) => s.archiveBotChat);
  const openBotChatTab = useBotStore((s) => s.openBotChatTab);
  const deleteBotChat = useBotStore((s) => s.deleteBotChat);
  const runningBySession = useSessionStore((s) => s.runningBySession);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<Session | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const showSearch = archivedSessions.length >= 4;

  useEffect(() => {
    if (open && showSearch) {
      const id = window.setTimeout(() => inputRef.current?.focus(), 0);
      return () => window.clearTimeout(id);
    }
    return undefined;
  }, [open, showSearch]);

  const getLabel = useCallback(
    (s: Session): string => getBotChatLabel(bot, s, chatSessions, t),
    [bot, chatSessions, t],
  );

  const handleOpenOrRestore = useCallback(
    async (s: Session) => {
      setOpen(false);
      setQuery("");
      try {
        if (isArchivableBotSession(s, bot.homeSessionId)) {
          await archiveBotChat(bot.id, s.id, false);
        }
        await activateBotChatView(bot.id, s.id, openBotChatTab);
        if (isArchivableBotSession(s, bot.homeSessionId)) {
          useToastStore.getState().push({
            kind: "info",
            title: t("bots.tabs.reopenedToast", { title: getLabel(s) }),
            dedupKey: `bot-reopen:${s.id}`,
            duration: 3500,
          });
        }
      } catch (err) {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.tabs.reopenFailed", { error: (err as Error).message }),
        });
      }
    },
    [archiveBotChat, bot.id, getLabel, openBotChatTab, t],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return archivedSessions;
    return archivedSessions.filter((s) => getLabel(s).toLowerCase().includes(q));
  }, [archivedSessions, getLabel, query]);

  if (archivedSessions.length === 0 && !open && !confirmDelete) {
    return null;
  }

  const triggerLabel = t("bots.tabs.historyButtonTitle", { n: archivedSessions.length });

  return (
    <>
      {(archivedSessions.length > 0 || open) && (
        <Popover.Root
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setQuery("");
          }}
        >
          <Popover.Trigger
            type="button"
            onClick={(e) => e.stopPropagation()}
            title={triggerLabel}
            aria-label={triggerLabel}
            className="flex h-5 shrink-0 items-center gap-0.5 rounded px-1 text-content-subtle outline-none transition-colors hover:bg-surface-hover hover:text-content data-[popup-open]:bg-surface-hover data-[popup-open]:text-content"
          >
            <IconArchive size={11.5} />
            <span className="text-[10px] font-medium leading-none tabular-nums">
              {archivedSessions.length}
            </span>
          </Popover.Trigger>

          <Popover.Portal>
            <Popover.Positioner
              side="bottom"
              align="end"
              sideOffset={6}
              className="z-[70]"
            >
              <Popover.Popup
                onClick={(e) => e.stopPropagation()}
                className="flex w-[280px] max-w-[90vw] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl outline-none"
              >
                <div className="flex items-center justify-between gap-2 border-b border-edge/70 bg-surface-card/65 px-2.5 py-2">
                  <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-content">
                    <IconArchive size={13} className="shrink-0 text-content-muted" />
                    <span className="truncate">{t("bots.tabs.popoverGroupArchived")}</span>
                    <span className="rounded bg-surface-muted px-1.5 py-0 text-[10px] font-medium tabular-nums text-content-subtle">
                      {archivedSessions.length}
                    </span>
                  </div>
                </div>

                {showSearch && (
                  <div className="flex items-center gap-1.5 border-b border-edge/65 px-2.5 py-1.5">
                    <IconSearch size={12.5} className="shrink-0 text-content-subtle" />
                    <input
                      ref={inputRef}
                      type="text"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.stopPropagation();
                          setOpen(false);
                        } else if (e.key === "Enter") {
                          const first = filtered[0];
                          if (first) void handleOpenOrRestore(first);
                        }
                      }}
                      placeholder={t("bots.tabs.historySearchPlaceholder")}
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
                )}

                <div className="max-h-[min(56vh,300px)] overflow-y-auto p-1.5" role="listbox">
                  {filtered.length > 0 ? (
                    <div className="space-y-0.5">
                      {filtered.map((s) => {
                        const label = getLabel(s);
                        const isRunning = Boolean(runningBySession[s.id]);
                        const canReopen = isArchivableBotSession(s, bot.homeSessionId);
                        const canDelete = s.botRole === "chat";
                        return (
                          <div
                            key={s.id}
                            role="option"
                            aria-selected={false}
                            onClick={() => void handleOpenOrRestore(s)}
                            title={label}
                            className="group/item flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-content transition-colors hover:bg-surface-hover/65"
                          >
                            <div className="flex h-4 w-4 shrink-0 items-center justify-center">
                              <ChatRoleIcon
                                session={s}
                                isHome={false}
                                isActive={false}
                                isRunning={isRunning}
                                hasPending={false}
                              />
                            </div>

                            <div className="min-w-0 flex-1">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className="truncate text-xs font-medium text-content">
                                  {label}
                                </span>
                                {s.botRole === "channel" && (
                                  <span className="shrink-0 rounded border border-emerald-500/30 bg-emerald-500/10 px-1 py-0 text-[9.5px] leading-[14px] text-emerald-600 dark:text-emerald-400">
                                    {t("bots.tabs.badgeChannel")}
                                  </span>
                                )}
                                {s.botRole === "delegated" && (
                                  <span className="shrink-0 rounded border border-sky-500/30 bg-sky-500/10 px-1 py-0 text-[9.5px] leading-[14px] text-sky-600 dark:text-sky-400">
                                    {t("bots.tabs.badgeDelegated")}
                                  </span>
                                )}
                                {isRunning && (
                                  <span className="shrink-0 rounded bg-accent/15 px-1 py-0 text-[9.5px] font-medium leading-[14px] text-accent-strong">
                                    {t("bots.tabs.badgeRunning")}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center gap-1 text-[10.5px] tabular-nums text-content-subtle">
                                <span>{formatRelativeTime(s.updatedAt ?? s.createdAt)}</span>
                              </div>
                            </div>

                            {canReopen && (
                              <div className="flex shrink-0 items-center gap-0.5">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleOpenOrRestore(s);
                                  }}
                                  title={t("bots.tabs.reopen")}
                                  aria-label={t("bots.tabs.reopen")}
                                  className="flex h-6 w-6 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                                >
                                  <IconRotateClockwise size={13} />
                                </button>
                                {canDelete && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setOpen(false);
                                      setConfirmDelete(s);
                                    }}
                                    title={t("bots.tabs.closePermanent")}
                                    aria-label={t("bots.tabs.closePermanent")}
                                    className="flex h-6 w-6 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-red-500/12 hover:text-red-500"
                                  >
                                    <IconTrash size={13} />
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="px-3 py-5 text-center text-xs text-content-subtle">
                      {t("bots.tabs.popoverEmpty")}
                    </div>
                  )}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      )}

      <BotChatDeleteDialog
        target={confirmDelete}
        title={confirmDelete ? getLabel(confirmDelete) : ""}
        isRunning={Boolean(confirmDelete && runningBySession[confirmDelete.id])}
        onClose={() => setConfirmDelete(null)}
        onConfirm={(target) => {
          void deleteBotChat(bot.id, target.id).catch(() => undefined);
        }}
      />
    </>
  );
});
