/**
 * Scheme A right-side Bot Worker inspection tab strip mounted inside the
 * merged 40px `BotTitlebarCenter`, immediately to the right of `BotChatTabs`.
 *
 * Visually subordinate and unmistakably distinct from permanent Bot chat tabs:
 *  - Height `26px`, pill shape (`rounded-full`) vs `30px` `rounded-lg` chat tabs
 *  - Recessed dashed frame (`border-dashed`) when inactive; solid state-tinted
 *    border when active — deliberately NO bottom `2px` accent bar
 *  - Mono `W` micro-badge + semantic status icon (approval / running / done /
 *    failed / interrupted)
 *  - Closing (`×`) ONLY dismisses the inspection view and returns to the
 *    originating Bot chat — NEVER stops, archives, or deletes the Worker.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import type { Bot } from "@contracts/bot";
import type { Session } from "@contracts/session";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconGitFork,
  IconLoader2,
  IconPlayerStop,
  IconShieldLock,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  EMPTY_BOT_SESSIONS,
  EMPTY_WORKER_IDS,
  useBotStore,
} from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { getSessionPendingAttention } from "./botPendingAttention.js";
import {
  computeVisibleWorkerTabs,
  maxVisibleWorkerTabsForWidth,
  type BotWorkerTabStatus,
} from "./botWorkerTabsLayout.js";

function resolveWorkerStatus(
  session: Session | null,
  isRunning: boolean,
  hasPending: boolean,
): BotWorkerTabStatus {
  if (hasPending) return "approval";
  if (isRunning || session?.status === "running" || session?.status === "approving") {
    return "running";
  }
  if (session?.status === "errored") return "failed";
  if (session?.status === "interrupted") return "interrupted";
  return "completed";
}

function WorkerStatusGlyph({
  status,
  size = 11,
}: {
  status: BotWorkerTabStatus;
  size?: number;
}) {
  if (status === "approval") {
    return <IconShieldLock size={size} stroke={2.1} className="shrink-0 animate-pulse text-warning" />;
  }
  if (status === "running") {
    return <IconLoader2 size={size} stroke={2.2} className="shrink-0 animate-spin text-accent-strong" />;
  }
  if (status === "failed") {
    return <IconAlertTriangle size={size} stroke={2.1} className="shrink-0 text-danger" />;
  }
  if (status === "interrupted") {
    return <IconPlayerStop size={size} className="shrink-0 text-content-subtle" />;
  }
  return <IconCheck size={size} stroke={2.4} className="shrink-0 text-success" />;
}

function statusLabelKey(status: BotWorkerTabStatus) {
  switch (status) {
    case "approval":
      return "bots.workerTabs.statusApproval" as const;
    case "running":
      return "bots.workerTabs.statusRunning" as const;
    case "failed":
      return "bots.workerTabs.statusFailed" as const;
    case "interrupted":
      return "bots.workerTabs.statusInterrupted" as const;
    default:
      return "bots.workerTabs.statusCompleted" as const;
  }
}

function useWindowWidth(): number {
  const [width, setWidth] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

export const BotWorkerTabs = memo(function BotWorkerTabs({
  bot,
  activeSessionId,
}: {
  bot: Bot;
  activeSessionId: string;
}) {
  const { t } = useI18n();
  const windowWidth = useWindowWidth();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(popoverOpen, popupRef);

  const openWorkerIds = useBotStore((s) => s.openWorkerTabsByBot[bot.id] ?? EMPTY_WORKER_IDS);
  const botSessions = useBotStore((s) => s.sessionsByBot[bot.id] ?? EMPTY_BOT_SESSIONS);
  const openBotWorkerTab = useBotStore((s) => s.openBotWorkerTab);
  const closeBotWorkerTab = useBotStore((s) => s.closeBotWorkerTab);
  const closeAllBotWorkerTabs = useBotStore((s) => s.closeAllBotWorkerTabs);

  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const projects = useSessionStore((s) => s.projects);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);

  const activeWorktreePath = useSessionStore((s) => {
    const sess = s.orchWorkersById[activeSessionId];
    return sess?.worktreePath ?? null;
  });

  const resolvedEntries = useMemo(() => {
    if (openWorkerIds.length === 0) return [];
    const botById = new Map<string, Session>();
    for (const s of botSessions) botById.set(s.id, s);
    return openWorkerIds.map((id) => {
      const session = orchWorkersById[id] ?? botById.get(id) ?? null;
      const isRunning = Boolean(runningBySession[id]);
      const hasPending = Boolean(
        getSessionPendingAttention(
          id,
          pendingApprovals,
          pendingPlanApprovalBySession,
          pendingQuestionBySession,
        ),
      );
      const status = resolveWorkerStatus(session, isRunning, hasPending);
      const projectName = session
        ? session.projectId === "__mcode_bots_home__"
          ? "SOUL.md"
          : (projects.find((p) => p.id === session.projectId)?.name ?? session.projectId)
        : "";
      const isWorktree = Boolean(session?.envMode === "worktree" && session?.worktreePath);
      const title = session?.title?.trim() || "Worker";
      return {
        id,
        session,
        title,
        status,
        projectName,
        isWorktree,
        isLive: isRunning || status === "running" || status === "approval",
      };
    });
  }, [
    botSessions,
    openWorkerIds,
    orchWorkersById,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
    projects,
    runningBySession,
  ]);

  const maxVisible = maxVisibleWorkerTabsForWidth(windowWidth, {
    hasActiveWorktreeChip: Boolean(activeWorktreePath),
  });

  const layout = useMemo(
    () =>
      computeVisibleWorkerTabs({
        items: resolvedEntries.map((e) => ({ id: e.id, status: e.status })),
        activeId: activeSessionId,
        maxVisible,
      }),
    [activeSessionId, maxVisible, resolvedEntries],
  );

  const visibleEntries = useMemo(() => {
    const set = new Set(layout.visibleIds);
    return resolvedEntries.filter((e) => set.has(e.id));
  }, [layout.visibleIds, resolvedEntries]);

  const handleDismiss = useCallback(
    (entry: (typeof resolvedEntries)[number], e?: React.MouseEvent) => {
      e?.stopPropagation();
      void closeBotWorkerTab(bot.id, entry.id);
      useToastStore.getState().push({
        kind: entry.status === "approval" ? "warning" : "info",
        title: t("bots.workerTabs.dismissedToast", { title: entry.title }),
        body: entry.isLive
          ? t("bots.workerTabs.dismissedRunningNote")
          : t("bots.workerTabs.dismissedIdleNote"),
        dedupKey: `worker-dismiss:${entry.id}`,
        duration: 3600,
      });
    },
    [bot.id, closeBotWorkerTab, t],
  );

  if (resolvedEntries.length === 0) return null;

  const showProjectTag = windowWidth >= 1440;
  const noDragStyle = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

  return (
    <div
      className="bot-titlebar-workers flex shrink-0 items-center gap-1"
      role="tablist"
      aria-label={t("bots.workerTabs.ariaLabel", { name: bot.name })}
    >
      <span
        aria-hidden
        className="mx-0.5 h-[18px] w-px shrink-0 bg-gradient-to-b from-transparent via-edge to-transparent"
      />

      {visibleEntries.map((entry) => {
        const isActive = entry.id === activeSessionId;
        const modeLabel = entry.isWorktree
          ? t("bots.workerTabs.modeWorktree")
          : t("bots.workerTabs.modeLocal");
        const statusText = t(statusLabelKey(entry.status));
        const tooltip = t("bots.workerTabs.tooltip", {
          title: entry.title,
          project: entry.projectName || "—",
          mode: modeLabel,
          status: statusText,
        });

        const stateClass =
          entry.status === "approval"
            ? isActive
              ? "border-solid border-warning/90 bg-warning/18 text-warning shadow-[0_0_0_1px_rgb(var(--warning)/0.22)]"
              : "border-solid border-warning/60 bg-warning/10 text-warning hover:bg-warning/16"
            : entry.status === "failed"
              ? isActive
                ? "border-solid border-danger/85 bg-danger/12 text-danger shadow-[0_0_0_1px_rgb(var(--danger)/0.18)]"
                : "border-dashed border-danger/55 bg-surface-card-well/75 text-danger hover:bg-danger/10"
              : entry.status === "running"
                ? isActive
                  ? "border-solid border-accent/80 bg-accent/14 text-content shadow-[0_0_0_1px_rgb(var(--accent)/0.18)]"
                  : "border-dashed border-accent/45 bg-surface-card-well/75 text-content-muted hover:border-accent/70 hover:bg-surface-hover/70 hover:text-content"
                : entry.status === "completed"
                  ? isActive
                    ? "border-solid border-success/65 bg-success/12 text-content shadow-[0_0_0_1px_rgb(var(--success)/0.18)]"
                    : "border-dashed border-edge/90 bg-surface-card-well/75 text-content-muted hover:border-content-subtle/70 hover:bg-surface-hover/70 hover:text-content"
                  : isActive
                    ? "border-solid border-edge bg-surface-card text-content shadow-sm"
                    : "border-dashed border-edge/90 bg-surface-card-well/75 text-content-muted hover:border-content-subtle/70 hover:bg-surface-hover/70 hover:text-content";

        const badgeClass =
          entry.status === "approval"
            ? "bg-warning/20 text-warning"
            : entry.status === "failed"
              ? "bg-danger/18 text-danger"
              : "bg-content/[0.08] text-content-subtle";

        return (
          <div
            key={entry.id}
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            style={noDragStyle}
            title={tooltip}
            onClick={() => void openBotWorkerTab(bot.id, entry.id)}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                handleDismiss(entry);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                void openBotWorkerTab(bot.id, entry.id);
              }
            }}
            className={cn(
              "group relative flex h-[26px] max-w-[164px] shrink-0 cursor-pointer select-none items-center gap-1 rounded-full border pl-[7px] pr-[5px] text-[11px] transition-all duration-150",
              isActive ? "font-semibold" : "font-medium",
              stateClass,
            )}
          >
            <span
              aria-hidden
              className={cn(
                "shrink-0 rounded-[4px] px-1 py-[1.5px] font-mono text-[9px] font-bold leading-none tracking-[0.02em]",
                badgeClass,
              )}
            >
              {t("bots.workerTabs.prefix")}
            </span>
            <WorkerStatusGlyph status={entry.status} size={11} />
            <span className="min-w-0 truncate">{entry.title}</span>
            {showProjectTag && entry.projectName && (
              <span className="shrink-0 rounded-[4px] bg-content/[0.06] px-1 py-[1px] text-[9.5px] leading-none text-content-subtle">
                {entry.projectName}
              </span>
            )}
            <button
              type="button"
              style={noDragStyle}
              onClick={(e) => handleDismiss(entry, e)}
              onMouseDown={(e) => e.stopPropagation()}
              title={t("bots.workerTabs.closeView")}
              aria-label={t("bots.workerTabs.closeView")}
              className="ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-content-subtle opacity-70 transition-colors hover:bg-content/15 hover:text-content hover:opacity-100"
            >
              <IconX size={10} />
            </button>
          </div>
        );
      })}

      {layout.hiddenCount > 0 && (
        <Popover.Root open={popoverOpen} onOpenChange={setPopoverOpen}>
          <Popover.Trigger
            type="button"
            style={noDragStyle}
            title={t("bots.workerTabs.popoverTitle", { n: resolvedEntries.length })}
            aria-label={t("bots.workerTabs.popoverTitle", { n: resolvedEntries.length })}
            className={cn(
              "inline-flex h-[24px] shrink-0 items-center gap-1 rounded-full border px-2 text-[10.5px] font-semibold tabular-nums outline-none transition-colors",
              layout.hiddenHasApproval
                ? "border-solid border-warning/60 bg-warning/14 text-warning hover:bg-warning/20"
                : popoverOpen
                  ? "border-solid border-edge bg-surface text-content shadow-sm"
                  : "border-dashed border-edge/90 bg-surface-card-well/75 text-content-muted hover:bg-surface-hover hover:text-content",
            )}
          >
            {layout.hiddenHasApproval ? (
              <IconShieldLock size={11} className="shrink-0 animate-pulse text-warning" />
            ) : layout.hiddenHasRunning ? (
              <IconLoader2 size={10.5} className="shrink-0 animate-spin text-accent-strong" />
            ) : (
              <IconGitFork size={10.5} className="shrink-0" />
            )}
            <span>
              {visibleEntries.length === 0
                ? t("bots.workerTabs.collapsedCount", { n: layout.hiddenCount })
                : t("bots.workerTabs.moreCount", { n: layout.hiddenCount })}
            </span>
            <IconChevronDown size={10} className="shrink-0 opacity-75" />
          </Popover.Trigger>

          <Popover.Portal>
            <Popover.Positioner side="bottom" align="end" sideOffset={8} className="z-[60]">
              <Popover.Popup
                ref={popupRef}
                className="flex w-[320px] max-w-[92vw] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl outline-none"
              >
                <div className="flex items-center justify-between border-b border-edge/70 px-3 py-2 text-[11px] font-semibold text-content-subtle">
                  <span>{t("bots.workerTabs.popoverTitle", { n: resolvedEntries.length })}</span>
                </div>
                <div className="max-h-[min(56vh,280px)] space-y-0.5 overflow-y-auto p-1.5">
                  {resolvedEntries.map((entry) => {
                    const isActive = entry.id === activeSessionId;
                    const modeLabel = entry.isWorktree
                      ? t("bots.workerTabs.modeWorktree")
                      : t("bots.workerTabs.modeLocal");
                    return (
                      <div
                        key={entry.id}
                        role="option"
                        aria-selected={isActive}
                        onClick={() => {
                          setPopoverOpen(false);
                          void openBotWorkerTab(bot.id, entry.id);
                        }}
                        className={cn(
                          "group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 transition-colors",
                          isActive ? "bg-accent/12 text-content" : "hover:bg-surface-hover/65",
                        )}
                      >
                        <WorkerStatusGlyph status={entry.status} size={13} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-xs font-medium text-content">
                            {entry.title}
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-content-subtle">
                            {entry.projectName && <span className="truncate">{entry.projectName}</span>}
                            <span aria-hidden>·</span>
                            <span className="shrink-0">{modeLabel}</span>
                            <span aria-hidden>·</span>
                            <span className="shrink-0">{t(statusLabelKey(entry.status))}</span>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            if (resolvedEntries.length <= 1) setPopoverOpen(false);
                            handleDismiss(entry, e);
                          }}
                          title={t("bots.workerTabs.closeView")}
                          aria-label={t("bots.workerTabs.closeView")}
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                        >
                          <IconX size={11.5} />
                        </button>
                      </div>
                    );
                  })}
                </div>
                <div className="flex items-center justify-between gap-2 border-t border-edge/65 bg-surface-card/60 px-2.5 py-1.5 text-[10.5px] text-content-subtle">
                  <span className="truncate">{t("bots.workerTabs.popoverHint")}</span>
                  <button
                    type="button"
                    onClick={() => {
                      setPopoverOpen(false);
                      void closeAllBotWorkerTabs(bot.id);
                    }}
                    className="shrink-0 rounded-md px-2 py-0.5 text-[10.5px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                  >
                    {t("bots.workerTabs.closeAllViews")}
                  </button>
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      )}
    </div>
  );
});
