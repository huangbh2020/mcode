/**
 * Nested conversation list rendered directly beneath an expanded Bot row in
 * `BotsSidebarSection`.
 *
 * Replaces the horizontal `BotChatTabs` bar inside the desktop editor area so
 * all Bot conversations (`home`, `chat`, `channel`, `delegated`, plus a
 * collapsible archived-history group) live naturally under their Bot in the
 * left sidebar tree — mirroring the Project → Session hierarchy.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Bot } from "@contracts/bot";
import type { Session } from "@contracts/session";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconArchive,
  IconArrowDownLeft,
  IconChevronRight,
  IconHome,
  IconLink,
  IconLoader2,
  IconMessageCircle,
  IconPencil,
  IconPlus,
  IconRotateClockwise,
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
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { getSessionPendingAttention } from "./botPendingAttention.js";

interface ContextMenuState {
  sessionId: string;
  x: number;
  y: number;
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

export const BotSidebarChats = memo(function BotSidebarChats({
  bot,
  activeSessionId,
}: {
  bot: Bot;
  activeSessionId: string | null;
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

  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);

  useEffect(() => {
    if (!hasLoadedSessions) {
      void loadBotSessions(bot.id);
    }
  }, [bot.id, hasLoadedSessions, loadBotSessions]);

  const chatSessions = useMemo(
    () => getBotChatSessions(bot, rawSessions, orchWorkersById),
    [bot, rawSessions, orchWorkersById],
  );
  const archivedSessions = useMemo(
    () => getBotArchivedChatSessions(bot, rawSessions, orchWorkersById),
    [bot, rawSessions, orchWorkersById],
  );

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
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

  const handleActivate = useCallback(
    (s: Session) => {
      const st = useSessionStore.getState();
      if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
      if (st.leftPeekOpen) st.setLeftPeekOpen(false);
      if (st.rightPeekOpen) st.setRightPeekOpen(false);
      if (st.planTabActiveBySession[s.id]) st.setPlanTabActive(s.id, false);
      if (st.centerTabFocus !== "chat") st.setCenterTabFocus("chat");
      void openBotChatTab(bot.id, s.id);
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

  const handleReopenChat = useCallback(
    async (s: Session) => {
      try {
        await archiveBotChat(bot.id, s.id, false);
        await openBotChatTab(bot.id, s.id);
        useToastStore.getState().push({
          kind: "info",
          title: t("bots.tabs.reopenedToast", { title: getLabel(s) }),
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
    [archiveBotChat, bot.id, getLabel, openBotChatTab, t],
  );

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
      if (s.botRole !== "chat" || s.id === bot.homeSessionId) return;
      if (runningBySession[s.id]) {
        setConfirmArchiveRunning(s);
        return;
      }
      if (!hasContentOrRunning(s)) {
        void deleteBotChat(bot.id, s.id).catch(() => undefined);
        return;
      }
      void performArchiveChat(s);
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

  const effectiveActiveId =
    activeSessionId && chatSessions.some((c) => c.id === activeSessionId)
      ? activeSessionId
      : workerOrigin && chatSessions.some((c) => c.id === workerOrigin)
        ? workerOrigin
        : null;

  return (
    <>
      <div
        className="ml-[21px] mt-0.5 space-y-0.5 border-l border-edge/60 pb-1 pl-2"
        role="group"
        aria-label={t("bots.tabs.ariaLabel", { name: bot.name })}
      >
        {chatSessions.map((s, idx) => {
          const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
          const isCloseable = !isHome && s.botRole === "chat";
          const isActive = s.id === effectiveActiveId;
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
                isHome={isHome}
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
                <span className="shrink-0 rounded bg-emerald-500/10 px-1 py-0 text-[9px] leading-[14px] text-emerald-600 group-hover/chat:hidden dark:text-emerald-400">
                  {t("bots.tabs.badgeChannel")}
                </span>
              )}
              {!isEditing && s.botRole === "delegated" && (
                <span className="shrink-0 rounded bg-sky-500/10 px-1 py-0 text-[9px] leading-[14px] text-sky-600 group-hover/chat:hidden dark:text-sky-400">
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

        {!hasLoadedSessions && chatSessions.length === 0 && (
          <div className="flex h-[24px] items-center gap-1.5 px-1.5 text-[11px] text-content-subtle/75">
            <IconLoader2 size={11} className="animate-spin" />
            <span>…</span>
          </div>
        )}

        {/* Collapsible archived/history conversations */}
        {archivedSessions.length > 0 && (
          <div className="pt-0.5">
            <button
              type="button"
              onClick={() => setHistoryOpen((v) => !v)}
              className="flex h-[22px] w-full items-center gap-1 rounded-md px-1.5 text-left text-[10.5px] font-medium text-content-subtle transition-colors hover:bg-surface-hover/40 hover:text-content-muted"
            >
              <IconChevronRight
                size={10.5}
                className={cn("shrink-0 transition-transform", historyOpen && "rotate-90")}
              />
              <IconArchive size={10.5} className="shrink-0 opacity-75" />
              <span className="truncate">{t("bots.tabs.popoverGroupArchived")}</span>
              <span className="tabular-nums opacity-65">{archivedSessions.length}</span>
            </button>

            {historyOpen && (
              <div className="mt-0.5 space-y-0.5 pl-2">
                {archivedSessions.map((s) => {
                  const label = getLabel(s);
                  const isRunning = Boolean(runningBySession[s.id]);
                  return (
                    <div
                      key={s.id}
                      onClick={() => void handleReopenChat(s)}
                      title={`${label} · ${formatRelativeTime(s.updatedAt ?? s.createdAt)}`}
                      className="group/arch flex h-[25px] cursor-pointer select-none items-center gap-1.5 rounded-md px-1.5 text-[11px] text-content-subtle transition-colors hover:bg-surface-hover/50 hover:text-content"
                    >
                      {isRunning ? (
                        <IconLoader2 size={11.5} className="shrink-0 animate-spin text-accent" />
                      ) : (
                        <IconRotateClockwise size={11} className="shrink-0 opacity-70" />
                      )}
                      <span className="min-w-0 flex-1 truncate">{label}</span>
                      {s.botRole === "chat" && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDelete(s);
                          }}
                          title={t("bots.tabs.closePermanent")}
                          aria-label={t("bots.tabs.closePermanent")}
                          className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-red-500/12 hover:text-red-500 group-hover/arch:flex"
                        >
                          <IconTrash size={10.5} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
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
                title: confirmDelete ? getLabel(confirmDelete) : "",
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
