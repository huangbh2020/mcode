/**
 * Right-sidebar contextual overview tab for the active Bot session.
 *
 * Designed with low visual noise (zero nested border soup):
 *  - Soft bot-tinted header band with ghost utility buttons (New topic, Workbench)
 *  - Borderless 6-item semantic-tinted icon toolbar (Soul, Memory, Channels, Routines, Inspect, Settings)
 *  - Quiet single-line idle state for Work Items (expands only when Needs You items exist)
 *  - Clean flat row list for Workers with soft circular status glyphs, right-aligned timestamps,
 *    and concise project/worktree metadata
 */
import { memo, useEffect, useMemo, useState } from "react";
import type { Bot } from "@contracts/bot";
import type { Project, Session } from "@contracts/session";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconArrowLeft,
  IconBrain,
  IconChevronRight,
  IconCircleCheck,
  IconClock,
  IconExternalLink,
  IconEye,
  IconFileText,
  IconGitFork,
  IconListCheck,
  IconLoader2,
  IconPlayerStop,
  IconPlugConnected,
  IconRotateClockwise,
  IconSettings,
  IconShieldLock,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { formatRelativeTime } from "@renderer/lib/time.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import {
  EMPTY_NEEDS_YOU_SUMMARIES,
  useBotStore,
} from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { BotAvatarView } from "./BotAvatarView.js";
import {
  collectBotWorkerSessions,
  getBotAttentionSummary,
  getSessionPendingAttention,
} from "./botPendingAttention.js";

function formatScopeLabel(
  bot: Bot,
  projects: ReadonlyArray<Project>,
  t: ReturnType<typeof useI18n>["t"],
): string {
  const boundProjectName = bot.defaultProjectId
    ? (projects.find((p) => p.id === bot.defaultProjectId)?.name ?? null)
    : null;
  if (boundProjectName) return t("bots.boundProjectTag", { name: boundProjectName });
  if (bot.projectScope === "all") return t("bots.allProjectsTag");
  if (bot.projectScope === "selected" && bot.allowedProjectIds.length > 0) {
    return t("bots.selectedProjectsTag", { n: bot.allowedProjectIds.length });
  }
  return t("bots.noProjectTag");
}

function workerStatusRank(
  s: Session,
  isRunning: boolean,
  hasPending: boolean,
): number {
  if (hasPending) return 0;
  if (isRunning || s.status === "running" || s.status === "approving") return 1;
  if (s.status === "errored") return 2;
  return 3;
}

export const BotOverviewPanel = memo(function BotOverviewPanel({
  botId,
  sessionId,
}: {
  botId: string;
  sessionId: string | null;
}) {
  const { t } = useI18n();
  const bots = useBotStore((s) => s.bots);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const needsYouSummaries = useBotStore(
    (s) => s.needsYouSummariesByBot[botId] ?? EMPTY_NEEDS_YOU_SUMMARIES,
  );
  const loadBotSessions = useBotStore((s) => s.loadBotSessions);
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const openBotNeedsYou = useBotStore((s) => s.openBotNeedsYou);
  const openBotWorkerTab = useBotStore((s) => s.openBotWorkerTab);
  const stopWorker = useBotStore((s) => s.stopWorker);
  const resetBotContext = useBotStore((s) => s.resetBotContext);

  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const openTab = useSessionStore((s) => s.openTab);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const hasResettableMessages = useSessionStore((s) => {
    if (!sessionId) return false;
    const list = s.messagesBySession[sessionId];
    if (!list || list.length === 0) return false;
    const last = list[list.length - 1];
    return !(
      last?.role === "system" &&
      last.blocks.length === 1 &&
      last.blocks[0]?.kind === "context-divider"
    );
  });

  const [resetting, setResetting] = useState(false);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);

  useEffect(() => {
    if (useBotStore.getState().sessionsByBot[botId] === undefined) {
      void loadBotSessions(botId);
    }
  }, [botId, loadBotSessions]);

  const currentSession = useMemo(() => {
    if (!sessionId) return null;
    const listed = sessionsByBot[botId]?.find((s) => s.id === sessionId);
    return listed ?? orchWorkersById[sessionId] ?? null;
  }, [sessionsByBot, botId, sessionId, orchWorkersById]);

  const delegatedParentInfo = useMemo(() => {
    if (currentSession?.botRole !== "delegated" || !currentSession.parentSessionId) return null;
    const parentId = currentSession.parentSessionId;
    let parentSess = orchWorkersById[parentId] ?? null;
    if (!parentSess) {
      for (const list of Object.values(sessionsByBot)) {
        const hit = list.find((s) => s.id === parentId);
        if (hit) {
          parentSess = hit;
          break;
        }
      }
    }
    const callerBot = parentSess?.botId ? (bots.find((b) => b.id === parentSess.botId) ?? null) : null;
    return { parentSessionId: parentId, callerBot };
  }, [currentSession, orchWorkersById, sessionsByBot, bots]);

  const attention = useMemo(
    () =>
      getBotAttentionSummary(
        botId,
        bot?.homeSessionId,
        sessionsByBot,
        orchWorkersById,
        runningBySession,
        pendingApprovals,
        pendingPlanApprovalBySession,
        pendingQuestionBySession,
      ),
    [
      botId,
      bot?.homeSessionId,
      sessionsByBot,
      orchWorkersById,
      runningBySession,
      pendingApprovals,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
    ],
  );

  const workers = useMemo(() => {
    const all = Array.from(
      collectBotWorkerSessions(botId, sessionsByBot, orchWorkersById).values(),
    );
    return all
      .map((s) => {
        const isRunning = Boolean(runningBySession[s.id]);
        const hasPending = Boolean(
          getSessionPendingAttention(
            s.id,
            pendingApprovals,
            pendingPlanApprovalBySession,
            pendingQuestionBySession,
          ),
        );
        return {
          session: s,
          isRunning,
          hasPending,
          rank: workerStatusRank(s, isRunning, hasPending),
        };
      })
      .sort((a, b) => {
        if (a.rank !== b.rank) return a.rank - b.rank;
        return (b.session.updatedAt ?? b.session.createdAt) - (a.session.updatedAt ?? a.session.createdAt);
      });
  }, [
    botId,
    sessionsByBot,
    orchWorkersById,
    runningBySession,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
  ]);

  if (!bot) return null;

  const scopeLabel = formatScopeLabel(bot, projects, t);
  const needsYou = needsYouCounts[bot.id] ?? needsYouSummaries.length;
  const isSessionRunning = sessionId ? Boolean(runningBySession[sessionId]) : false;
  const isBotChatSession = currentSession?.kind === "bot" && currentSession.botRole !== "init";
  const canStartNewTopic =
    Boolean(sessionId) && isBotChatSession && !isSessionRunning && !resetting && hasResettableMessages;
  const hasEnabledChannels = bot.channels.some((c) => c.enabled);

  const handleNewTopic = async () => {
    if (!sessionId || !canStartNewTopic) return;
    setResetting(true);
    try {
      await resetBotContext(bot.id, sessionId);
      useToastStore.getState().push({
        kind: "info",
        title: t("bots.contact.contextResetToast"),
      });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.contact.contextResetFailed", { error: (err as Error).message }),
      });
    } finally {
      setResetting(false);
    }
  };

  const quickLinks = [
    {
      key: "soul" as const,
      label: t("bots.contact.soulShort"),
      title: t("bots.detail.tabSoul"),
      Icon: IconFileText,
      toneClass: "bg-indigo-500/15 text-indigo-500 ring-1 ring-inset ring-indigo-500/25 dark:text-indigo-400",
      dot: false,
    },
    {
      key: "memory" as const,
      label: t("bots.contact.memoryShort"),
      title: t("bots.detail.tabMemory"),
      Icon: IconBrain,
      toneClass: "bg-violet-500/15 text-violet-500 ring-1 ring-inset ring-violet-500/25 dark:text-violet-400",
      dot: false,
    },
    {
      key: "channels" as const,
      label: t("bots.detail.tabChannels"),
      title: t("bots.detail.tabChannels"),
      Icon: IconPlugConnected,
      toneClass: "bg-emerald-500/15 text-emerald-500 ring-1 ring-inset ring-emerald-500/25 dark:text-emerald-400",
      dot: hasEnabledChannels,
    },
    {
      key: "routines" as const,
      label: t("bots.overview.routinesShort"),
      title: t("bots.detail.tabRoutines"),
      Icon: IconClock,
      toneClass: "bg-teal-500/15 text-teal-600 ring-1 ring-inset ring-teal-500/25 dark:text-teal-400",
      dot: false,
    },
    {
      key: "inspect" as const,
      label: t("bots.detail.tabInspect"),
      title: t("bots.detail.tabInspect"),
      Icon: IconEye,
      toneClass: "bg-sky-500/15 text-sky-600 ring-1 ring-inset ring-sky-500/25 dark:text-sky-400",
      dot: false,
    },
    {
      key: "settings" as const,
      label: t("bots.overview.openSettings"),
      title: t("bots.detail.tabSettings"),
      Icon: IconSettings,
      toneClass: "bg-content/[0.08] text-content-muted ring-1 ring-inset ring-edge/70",
      dot: false,
    },
  ];

  const statusMeta =
    attention.workerPending > 0
      ? t("bots.approval.sidebarWaiting", { n: attention.workerPending })
      : attention.runningWorkers > 0
        ? t("bots.contact.workersActive", { n: attention.runningWorkers })
        : null;

  return (
    <div className="flex h-full flex-col overflow-y-auto text-xs">
      {/* Identity Header — borderless surface with a whisper of the Bot's avatar color */}
      <div
        className="shrink-0 px-3.5 pb-3 pt-3"
        style={{
          backgroundImage: `radial-gradient(240px 110px at 26px 26px, color-mix(in srgb, ${bot.avatar.color} 14%, transparent), transparent 72%)`,
        }}
      >
        {delegatedParentInfo && (
          <button
            type="button"
            onClick={() => void openTab(delegatedParentInfo.parentSessionId)}
            className="mb-2 inline-flex h-[22px] items-center gap-1 rounded-md bg-indigo-500/15 px-2 text-[10.5px] font-medium text-indigo-400 transition-colors hover:bg-indigo-500/25"
          >
            <IconArrowLeft size={11} />
            <span>
              {t("bots.delegationHeader.backToCaller", {
                name: delegatedParentInfo.callerBot?.name ?? "Bot",
              })}
            </span>
          </button>
        )}

        <div className="flex items-center gap-2.5">
          <BotAvatarView
            avatar={bot.avatar}
            name={bot.name}
            size={36}
            radius={10}
            paused={bot.paused}
            status={
              attention.totalPending > 0
                ? "approval"
                : isSessionRunning || attention.runningWorkers > 0
                  ? "running"
                  : bot.paused
                    ? "paused"
                    : "online"
            }
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-content">
                {bot.name}
              </span>
              {bot.paused && (
                <span className="shrink-0 rounded bg-surface-muted px-1 py-0 text-[9.5px] text-content-subtle">
                  {t("bots.paused")}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => openBotDetail(bot.id, "settings")}
              title={bot.description ? `${bot.description} · ${scopeLabel}` : scopeLabel}
              className="mt-0.5 flex max-w-full items-center gap-1.5 truncate text-[11px] text-content-subtle transition-colors hover:text-content"
            >
              <span className="truncate">{scopeLabel}</span>
              {statusMeta && (
                <>
                  <span aria-hidden className="opacity-50">·</span>
                  <span
                    className={cn(
                      "shrink-0 font-medium",
                      attention.workerPending > 0
                        ? "text-amber-500"
                        : "text-accent-strong dark:text-accent",
                    )}
                  >
                    {statusMeta}
                  </span>
                </>
              )}
            </button>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <button
              type="button"
              disabled={!canStartNewTopic}
              onClick={() => void handleNewTopic()}
              title={t("bots.contact.newTopicTitle")}
              aria-label={t("bots.contact.newTopicMenu")}
              className={cn(
                "flex h-7 w-7 items-center justify-center rounded-lg transition-colors",
                canStartNewTopic
                  ? "text-content-muted hover:bg-surface-hover/80 hover:text-content"
                  : "cursor-not-allowed text-content-subtle/40",
              )}
            >
              <IconRotateClockwise size={14} />
            </button>
            <button
              type="button"
              onClick={() => openBotDetail(bot.id, "settings")}
              title={t("bots.overview.openWorkbench")}
              aria-label={t("bots.overview.openWorkbench")}
              className="flex h-7 w-7 items-center justify-center rounded-lg text-content-muted transition-colors hover:bg-surface-hover/80 hover:text-content"
            >
              <IconExternalLink size={14} />
            </button>
          </div>
        </div>

        {/* Borderless 6-icon semantic toolbar */}
        <div className="mt-3 grid grid-cols-6 gap-1">
          {quickLinks.map(({ key, label, title, Icon, toneClass, dot }) => (
            <button
              key={key}
              type="button"
              onClick={() => openBotDetail(bot.id, key)}
              title={title}
              aria-label={title}
              className="group flex min-w-0 flex-col items-center gap-1.5 rounded-xl px-0.5 py-1.5 transition-colors hover:bg-surface-hover/70"
            >
              <span
                className={cn(
                  "relative flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[9px] transition-transform duration-150 group-hover:scale-[1.05]",
                  toneClass,
                )}
              >
                <Icon size={15} stroke={1.85} />
                {dot && (
                  <span
                    aria-hidden
                    className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-surface"
                  />
                )}
              </span>
              <span className="whitespace-nowrap text-[10.5px] font-medium leading-[1.3] text-content-muted transition-colors group-hover:text-content">
                {label}
              </span>
            </button>
          ))}
        </div>
      </div>

      <div className="mx-3.5 h-px shrink-0 bg-edge/70" />

      {/* Needs You / Work Items — ultra-quiet single row when idle */}
      <section className="shrink-0 px-3.5 py-2.5">
        {needsYouSummaries.length > 0 ? (
          <>
            <div className="mb-1.5 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-500">
                <IconAlertCircle size={13} />
                <span>{t("bots.needsYou.shortLabel")}</span>
                <span className="font-mono text-[10.5px] opacity-90">{needsYou}</span>
              </div>
              <button
                type="button"
                onClick={() => openBotDetail(bot.id, "items")}
                className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-content-subtle transition-colors hover:text-content"
              >
                <span>{t("bots.overview.viewAll")}</span>
                <IconChevronRight size={11} />
              </button>
            </div>
            <div className="space-y-1">
              {needsYouSummaries.slice(0, 5).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => void openBotNeedsYou(bot.id, item.id)}
                  className="relative w-full overflow-hidden rounded-lg bg-amber-500/[0.08] py-2 pl-3 pr-2.5 text-left transition-colors hover:bg-amber-500/[0.14]"
                >
                  <span
                    aria-hidden
                    className="pointer-events-none absolute bottom-1.5 left-0 top-1.5 w-[2.5px] rounded-full bg-amber-500"
                  />
                  <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-content">
                    <span className="shrink-0 font-mono text-[10px] text-amber-500">
                      #{item.number}
                    </span>
                    <span className="truncate">{item.title}</span>
                  </div>
                  {item.firstQuestion && (
                    <p className="mt-0.5 line-clamp-2 text-[10.5px] leading-snug text-content-muted">
                      {item.firstQuestion}
                    </p>
                  )}
                </button>
              ))}
            </div>
          </>
        ) : (
          <button
            type="button"
            onClick={() => openBotDetail(bot.id, "items")}
            className="flex w-full items-center justify-between rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-surface-hover/60"
          >
            <span className="inline-flex items-center gap-1.5 text-[11.5px] text-content-subtle">
              <IconListCheck size={13} className="opacity-70" />
              <span>{t("bots.overview.noPendingItems")}</span>
            </span>
            <IconChevronRight size={12} className="text-content-subtle/60" />
          </button>
        )}
      </section>

      <div className="mx-3.5 h-px shrink-0 bg-edge/70" />

      {/* Workers — clean flat rows (no card borders around every row) */}
      <section className="flex min-h-0 flex-1 flex-col px-2 py-2.5">
        <div className="mb-1 flex shrink-0 items-center justify-between px-1.5">
          <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
            <IconGitFork size={12} className="opacity-80" />
            <span>{t("bots.detail.tabWorkers")}</span>
            {workers.length > 0 && (
              <span className="font-mono text-[10.5px] tabular-nums opacity-75">
                {attention.runningWorkers > 0
                  ? `${attention.runningWorkers}/${workers.length}`
                  : workers.length}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => openBotDetail(bot.id, "workers")}
            className="inline-flex items-center gap-0.5 text-[10.5px] font-medium text-content-subtle transition-colors hover:text-content"
          >
            <span>{t("bots.overview.viewAll")}</span>
            <IconChevronRight size={11} />
          </button>
        </div>

        {workers.length > 0 ? (
          <div className="space-y-px">
            {workers.map(({ session: w, isRunning, hasPending }) => {
              const isInspecting = w.id === sessionId;
              const proj = projects.find((p) => p.id === w.projectId);
              const projName =
                w.projectId === "__mcode_bots_home__"
                  ? "SOUL.md"
                  : (proj?.name ?? w.projectId);
              const projColor = proj ? projectDisplayColor(proj, projectColors) : "#94a3b8";
              const isWorktree = w.envMode === "worktree" && Boolean(w.worktreePath);
              const isLive = isRunning || w.status === "running" || w.status === "approving";

              return (
                <div
                  key={w.id}
                  onClick={() =>
                    void openBotWorkerTab(bot.id, w.id, { originSessionId: sessionId })
                  }
                  className={cn(
                    "group relative flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 transition-colors",
                    isInspecting
                      ? "bg-accent/[0.12] text-content"
                      : hasPending
                        ? "bg-amber-500/[0.08] hover:bg-amber-500/[0.14]"
                        : "hover:bg-surface-hover/60",
                  )}
                >
                  {isInspecting && (
                    <span
                      aria-hidden
                      className="pointer-events-none absolute bottom-2 left-0 top-2 w-[2px] rounded-full bg-accent"
                    />
                  )}

                  {/* Crisp soft-tinted squircle status badge (valid Tailwind v3 opacity) */}
                  <span
                    className={cn(
                      "flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[7px] ring-1 ring-inset",
                      hasPending
                        ? "bg-amber-500/15 text-amber-500 ring-amber-500/25"
                        : isLive
                          ? "bg-accent/15 text-accent ring-accent/25"
                          : w.status === "errored"
                            ? "bg-danger/15 text-danger ring-danger/25"
                            : w.status === "interrupted"
                              ? "bg-surface-hover text-content-subtle ring-edge/80"
                              : "bg-emerald-500/15 text-emerald-500 ring-emerald-500/25 dark:text-emerald-400",
                    )}
                  >
                    {hasPending ? (
                      <IconShieldLock size={12.5} className="animate-pulse" />
                    ) : isLive ? (
                      <IconLoader2 size={12.5} className="animate-spin" />
                    ) : w.status === "errored" ? (
                      <IconAlertTriangle size={12.5} />
                    ) : w.status === "interrupted" ? (
                      <IconPlayerStop size={11} />
                    ) : (
                      <IconCircleCheck size={13} stroke={1.9} />
                    )}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate text-[12px] leading-snug text-content",
                          isLive || hasPending || isInspecting ? "font-semibold" : "font-medium",
                        )}
                      >
                        {w.title?.trim() || "Worker"}
                      </span>
                      {isLive ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void stopWorker(bot.id, w.id).then(() =>
                              useToastStore.getState().push({
                                kind: "info",
                                title: t("bots.workers.stoppedToast"),
                              }),
                            );
                          }}
                          title={t("bots.workers.stop")}
                          aria-label={t("bots.workers.stop")}
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-danger/15 text-danger transition-colors hover:bg-danger/25"
                        >
                          <IconPlayerStop size={9.5} />
                        </button>
                      ) : (
                        <span className="shrink-0 text-[10px] tabular-nums text-content-subtle/75">
                          {formatRelativeTime(w.updatedAt ?? w.createdAt)}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-content-subtle">
                      <span
                        aria-hidden
                        className="h-1.5 w-1.5 shrink-0 rounded-[2px] opacity-85"
                        style={{ backgroundColor: projColor }}
                      />
                      <span className="truncate">{projName}</span>
                      {isWorktree && (
                        <span className="shrink-0 rounded bg-content/[0.06] px-1 py-px font-mono text-[9px] leading-none text-content-subtle">
                          WT
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="px-2 py-4 text-center text-[11px] text-content-subtle/80">
            {t("bots.overview.noWorkers")}
          </div>
        )}
      </section>
    </div>
  );
});
