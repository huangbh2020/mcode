/**
 * Per-Bot floating segmented pill tab bar rendered in the center slot of
 * BotContactHeader.
 *
 * Each Bot keeps its persistent Home chat (`botRole === "home"`) pinned first
 * plus any number of user-created chat windows (`botRole === "chat"`), ordered
 * stably by creation time. Switching tabs replaces the Bot's single slot in the
 * global titlebar (`openBotTab`) so multiple conversations per Bot never flood
 * the main window tab strip.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Bot } from "@contracts/bot";
import type { Session } from "@contracts/session";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconArrowLeft,
  IconHome,
  IconLoader2,
  IconMessage,
  IconPencil,
  IconPlugConnected,
  IconPlus,
  IconShieldLock,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { EMPTY_BOT_SESSIONS, getBotChatSessions, useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { getSessionPendingAttention } from "./botPendingAttention.js";

interface ContextMenuState {
  sessionId: string;
  x: number;
  y: number;
}

export const BotChatTabs = memo(function BotChatTabs({
  bot,
  activeSessionId,
}: {
  bot: Bot;
  activeSessionId: string;
}) {
  const { t } = useI18n();
  const rawSessions = useBotStore((s) => s.sessionsByBot[bot.id] ?? EMPTY_BOT_SESSIONS);
  const openBotChatTab = useBotStore((s) => s.openBotChatTab);
  const startBotChat = useBotStore((s) => s.startBotChat);
  const renameBotChat = useBotStore((s) => s.renameBotChat);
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

  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [confirmClose, setConfirmClose] = useState<Session | null>(null);
  const [confirmCloseOthers, setConfirmCloseOthers] = useState<string | null>(null);

  const tabRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const tabsScrollRef = useRef<HTMLDivElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }
  }, [editingId]);

  useEffect(() => {
    const scroller = tabsScrollRef.current;
    if (!scroller || scroller.scrollWidth <= scroller.clientWidth) return;
    const el = tabRefs.current.get(activeSessionId);
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeSessionId, chatSessions.length]);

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
    (s: Session, index: number): string => {
      const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
      if (isHome) {
        if (!s.title || s.title === bot.name || s.title === `${bot.name} · Home`) {
          return t("bots.tabs.home");
        }
        return s.title;
      }
      if (!s.title || s.title === "New session") {
        return t("bots.tabs.chatFallback", { n: index + 1 });
      }
      return s.title;
    },
    [bot.homeSessionId, bot.name, t],
  );

  const hasContentOrRunning = useCallback((s: Session): boolean => {
    const st = useSessionStore.getState();
    if (st.runningBySession[s.id]) return true;
    if (st.historyLoadedBySession[s.id]) {
      return (st.messagesBySession[s.id]?.length ?? 0) > 0;
    }
    return Boolean(s.claudeSessionId) || (Boolean(s.title) && s.title !== "New session");
  }, []);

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

  const requestCloseChat = useCallback(
    (s: Session) => {
      setCtxMenu(null);
      if (s.botRole !== "chat" || s.id === bot.homeSessionId) return;
      if (hasContentOrRunning(s)) {
        setConfirmClose(s);
      } else {
        void deleteBotChat(bot.id, s.id).catch((err) => {
          useToastStore.getState().push({
            kind: "error",
            title: t("bots.tabs.deleteFailed", { error: (err as Error).message }),
          });
        });
      }
    },
    [bot.homeSessionId, bot.id, deleteBotChat, hasContentOrRunning, t],
  );

  const executeCloseOthers = useCallback(
    async (keepSessionId: string) => {
      const targets = chatSessions.filter(
        (s) => s.botRole === "chat" && s.id !== bot.homeSessionId && s.id !== keepSessionId,
      );
      if (targets.some((s) => s.id === activeSessionId)) {
        await openBotChatTab(bot.id, keepSessionId);
      }
      for (const s of targets) {
        try {
          await deleteBotChat(bot.id, s.id);
        } catch (err) {
          useToastStore.getState().push({
            kind: "error",
            title: t("bots.tabs.deleteFailed", { error: (err as Error).message }),
          });
        }
      }
    },
    [activeSessionId, bot.homeSessionId, bot.id, chatSessions, deleteBotChat, openBotChatTab, t],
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

  return (
    <>
      <div
        className="bot-contact-pill-track bot-contact-center-tabs inline-flex min-w-0 items-center gap-0.5 rounded-full border border-edge/55 bg-surface-muted p-[2px]"
        role="tablist"
        aria-label={t("bots.tabs.ariaLabel", { name: bot.name })}
      >
        <div ref={tabsScrollRef} className="flex min-w-0 items-center gap-0.5 overflow-x-auto no-scrollbar">
          {chatSessions.map((s, idx) => {
            const isActive = s.id === activeSessionId;
            const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
            const isCloseable = !isHome && s.botRole === "chat";
            const isRunning = Boolean(runningBySession[s.id]);
            const unread = unreadBySession[s.id] ?? 0;
            const pending = getSessionPendingAttention(
              s.id,
              pendingApprovals,
              pendingPlanApprovalBySession,
              pendingQuestionBySession,
            );
            const label = getTabLabel(s, idx);
            const isEditing = editingId === s.id;

            return (
              <div
                key={s.id}
                ref={(node) => {
                  if (node) tabRefs.current.set(s.id, node);
                  else tabRefs.current.delete(s.id);
                }}
                role="tab"
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                onClick={() => {
                  if (!isEditing) void openBotChatTab(bot.id, s.id);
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
                title={label}
                className={cn(
                  "group relative flex h-[22px] max-w-[160px] shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-full px-2.5 text-[11.5px] transition-all duration-150",
                  isActive
                    ? "bot-contact-pill-active bg-surface-card font-semibold text-content"
                    : "font-medium text-content-subtle hover:bg-surface-hover/40 hover:text-content",
                )}
              >
                {pending ? (
                  <IconShieldLock size={11.5} className="shrink-0 animate-pulse text-amber-500" />
                ) : isRunning ? (
                  <IconLoader2 size={11.5} className="shrink-0 animate-spin text-accent" />
                ) : isHome ? (
                  <IconHome
                    size={12}
                    className={cn(
                      "shrink-0",
                      isActive ? "text-content-muted" : "text-content-subtle/85",
                    )}
                  />
                ) : s.botRole === "channel" ? (
                  <IconPlugConnected
                    size={11.5}
                    className={cn(
                      "shrink-0",
                      isActive ? "text-accent" : "text-content-subtle/85",
                    )}
                  />
                ) : s.botRole === "delegated" ? (
                  <IconArrowLeft
                    size={11.5}
                    className={cn(
                      "shrink-0",
                      isActive ? "text-sky-400" : "text-sky-400/75",
                    )}
                  />
                ) : (
                  <IconMessage
                    size={11.5}
                    className={cn(
                      "shrink-0",
                      isActive ? "text-content-muted" : "text-content-subtle/80",
                    )}
                  />
                )}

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
                    className="w-20 min-w-[48px] rounded-full border border-accent/60 bg-surface px-1.5 py-0 text-[11px] font-normal text-content outline-none"
                  />
                ) : (
                  <span className="truncate">{label}</span>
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
                      "-mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-content-subtle transition-colors hover:bg-surface-hover hover:text-content",
                      isActive ? "opacity-65 hover:opacity-100" : "hidden group-hover:flex",
                    )}
                  >
                    <IconX size={10.5} />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        {/* Inline new-chat button inside the floating pill */}
        <button
          type="button"
          onClick={() => void handleNewChat()}
          disabled={creating}
          title={t("bots.tabs.newChat")}
          aria-label={t("bots.tabs.newChat")}
          className={cn(
            "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full text-content-subtle transition-colors",
            creating
              ? "cursor-wait opacity-60"
              : "hover:bg-surface-hover/70 hover:text-content",
          )}
        >
          {creating ? <IconLoader2 size={12} className="animate-spin" /> : <IconPlus size={13.5} />}
        </button>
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
              top: Math.min(ctxMenu.y, window.innerHeight - 160),
              zIndex: 80,
            }}
            className="min-w-[160px] rounded-lg border border-edge bg-surface p-1 shadow-lg"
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
                <IconX size={13} className="text-content-muted" />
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
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-red-500 transition-colors hover:bg-red-500/10"
                >
                  <IconTrash size={13} />
                  <span>{t("bots.tabs.close")}</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}

      <ConfirmDialog
        open={confirmClose != null}
        onOpenChange={(open) => {
          if (!open) setConfirmClose(null);
        }}
        title={t("bots.tabs.deleteConfirmTitle")}
        description={t("bots.tabs.deleteConfirmDesc", {
          title: confirmClose
            ? getTabLabel(
                confirmClose,
                chatSessions.findIndex((c) => c.id === confirmClose.id),
              )
            : "",
        })}
        confirmText={t("bots.tabs.close")}
        danger
        onConfirm={() => {
          const target = confirmClose;
          setConfirmClose(null);
          if (!target) return;
          void deleteBotChat(bot.id, target.id).catch((err) => {
            useToastStore.getState().push({
              kind: "error",
              title: t("bots.tabs.deleteFailed", { error: (err as Error).message }),
            });
          });
        }}
      />

      <ConfirmDialog
        open={confirmCloseOthers != null}
        onOpenChange={(open) => {
          if (!open) setConfirmCloseOthers(null);
        }}
        title={t("bots.tabs.closeOthersConfirmTitle")}
        description={t("bots.tabs.closeOthersConfirmDesc")}
        confirmText={t("bots.tabs.closeOthers")}
        danger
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
