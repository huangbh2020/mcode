/**
 * Right-sidebar contextual overview tab for the active Bot session.
 *
 * Designed with low visual noise and comfortable touch targets (min 12px text):
 *  - Soft bot-tinted header band with ghost utility buttons (New topic, Workbench)
 *  - 3×2 semantic-tinted card grid (Soul, Memory, Channels, Routines, Inspect, Settings)
 *  - Independent pending-items card row (subtle surface fill + right count badge, incl. 0 state)
 *  - Time-grouped Workers list (Last hour / Earlier today / Earlier) with wrapped balanced titles,
 *    bottom metadata row (project, WT, monospace timestamp), and progressive history expand/collapse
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
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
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
import { formatFullTime, formatRelativeTime } from "@renderer/lib/time.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import {
  EMPTY_NEEDS_YOU_SUMMARIES,
  type BotDetailTab,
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

const ONE_HOUR_MS = 60 * 60 * 1000;
const INITIAL_VISIBLE_WORKERS = 6;
const EXPAND_STEP_WORKERS = 10;

type WorkerTimeBucket = "recent" | "today" | "earlier";

const WORKER_BUCKET_ORDER: readonly WorkerTimeBucket[] = ["recent", "today", "earlier"];

interface WorkerEntry {
  session: Session;
  isRunning: boolean;
  isLive: boolean;
  hasPending: boolean;
  rank: number;
  timestamp: number;
  bucket: WorkerTimeBucket;
}

function getWorkerTimeBucket(
  timestamp: number,
  isLive: boolean,
  hasPending: boolean,
  now: number,
  startOfToday: number,
): WorkerTimeBucket {
  if (hasPending || isLive) return "recent";
  if (now - timestamp < ONE_HOUR_MS) return "recent";
  if (timestamp >= startOfToday) return "today";
  return "earlier";
}

function workerBucketLabel(
  bucket: WorkerTimeBucket,
  t: ReturnType<typeof useI18n>["t"],
): string {
  switch (bucket) {
    case "recent":
      return t("bots.overview.workersGroupRecent");
    case "today":
      return t("bots.overview.workersGroupToday");
    case "earlier":
      return t("bots.overview.workersGroupEarlier");
  }
}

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
  isLive: boolean,
  hasPending: boolean,
): number {
  if (hasPending) return 0;
  if (isLive) return 1;
  if (s.status === "errored") return 2;
  return 3;
}

export const BotOverviewPanel = memo(function BotOverviewPanel({
  botId,
  sessionId,
  onSelectTab,
  onOpenNeedsYou,
  onAfterOpenSession,
  hideOpenWorkbenchButton = false,
}: {
  botId: string;
  sessionId: string | null;
  /** Optional inline tab jump override (used by `MobileBotWorkbenchScreen`). */
  onSelectTab?: (tab: BotDetailTab) => void;
  /** Optional inline Needs-You item focus override (used by `MobileBotWorkbenchScreen`). */
  onOpenNeedsYou?: (itemId?: string) => void;
  /** Optional hook fired after opening a Worker or delegated parent session. */
  onAfterOpenSession?: () => void;
  hideOpenWorkbenchButton?: boolean;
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
  const [visibleWorkerLimit, setVisibleWorkerLimit] = useState(INITIAL_VISIBLE_WORKERS);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);

  useEffect(() => {
    setVisibleWorkerLimit(INITIAL_VISIBLE_WORKERS);
  }, [botId]);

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

  const workers = useMemo<WorkerEntry[]>(() => {
    const now = Date.now();
    const today = new Date(now);
    const startOfToday = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate(),
    ).getTime();

    const all = Array.from(
      collectBotWorkerSessions(botId, sessionsByBot, orchWorkersById).values(),
    );
    const bucketRank: Record<WorkerTimeBucket, number> = {
      recent: 0,
      today: 1,
      earlier: 2,
    };

    return all
      .map((s): WorkerEntry => {
        const isRunning = Boolean(runningBySession[s.id]);
        const isLive = isRunning || s.status === "running" || s.status === "approving";
        const hasPending = Boolean(
          getSessionPendingAttention(
            s.id,
            pendingApprovals,
            pendingPlanApprovalBySession,
            pendingQuestionBySession,
          ),
        );
        const timestamp = s.updatedAt ?? s.createdAt;
        return {
          session: s,
          isRunning,
          isLive,
          hasPending,
          rank: workerStatusRank(s, isLive, hasPending),
          timestamp,
          bucket: getWorkerTimeBucket(timestamp, isLive, hasPending, now, startOfToday),
        };
      })
      .sort((a, b) => {
        if (bucketRank[a.bucket] !== bucketRank[b.bucket]) {
          return bucketRank[a.bucket] - bucketRank[b.bucket];
        }
        if (a.rank !== b.rank) return a.rank - b.rank;
        return b.timestamp - a.timestamp;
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

  const { groupedWorkers, remainingWorkersCount, canCollapseWorkers } = useMemo(() => {
    let activeCount = 0;
    for (const w of workers) {
      if (w.hasPending || w.isLive) activeCount += 1;
    }
    const baseLimit = Math.max(INITIAL_VISIBLE_WORKERS, activeCount);
    const effectiveLimit = Math.max(visibleWorkerLimit, baseLimit);
    const visible = workers.slice(0, effectiveLimit);
    const groups: Array<{ key: WorkerTimeBucket; items: WorkerEntry[] }> = [];

    for (const bucket of WORKER_BUCKET_ORDER) {
      const items = visible.filter((w) => w.bucket === bucket);
      if (items.length > 0) groups.push({ key: bucket, items });
    }

    return {
      groupedWorkers: groups,
      remainingWorkersCount: Math.max(0, workers.length - visible.length),
      canCollapseWorkers: visibleWorkerLimit > INITIAL_VISIBLE_WORKERS && workers.length > baseLimit,
    };
  }, [workers, visibleWorkerLimit]);

  if (!bot) return null;

  const scopeLabel = formatScopeLabel(bot, projects, t);
  const needsYou = needsYouCounts[bot.id] ?? needsYouSummaries.length;
  const hasPendingItems = needsYou > 0 || needsYouSummaries.length > 0;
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

  const jumpToTab = (tab: BotDetailTab) => {
    if (onSelectTab) {
      onSelectTab(tab);
      return;
    }
    openBotDetail(bot.id, tab);
  };

  const jumpToNeedsYou = (itemId?: string) => {
    if (onOpenNeedsYou) {
      onOpenNeedsYou(itemId);
      return;
    }
    void openBotNeedsYou(bot.id, itemId);
  };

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
            onClick={() => {
              void openTab(delegatedParentInfo.parentSessionId);
              onAfterOpenSession?.();
            }}
            className="mb-2 inline-flex h-6 items-center gap-1 rounded-md bg-indigo-500/15 px-2 text-xs font-medium text-indigo-500 transition-colors hover:bg-indigo-500/25 dark:text-indigo-400"
          >
            <IconArrowLeft size={12} />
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
            size={38}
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
              <span className="truncate text-[14px] font-semibold tracking-[-0.01em] text-content">
                {bot.name}
              </span>
              {bot.paused && (
                <span className="shrink-0 rounded bg-surface-muted px-1.5 py-0.5 text-xs leading-none text-content-subtle">
                  {t("bots.paused")}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => jumpToTab("settings")}
              title={bot.description ? `${bot.description} · ${scopeLabel}` : scopeLabel}
              className="mt-0.5 flex max-w-full items-center gap-1.5 truncate text-xs text-content-subtle transition-colors hover:text-content"
            >
              <span className="truncate">{scopeLabel}</span>
              {statusMeta && (
                <>
                  <span aria-hidden className="opacity-50">·</span>
                  <span
                    className={cn(
                      "shrink-0 font-medium",
                      attention.workerPending > 0
                        ? "text-amber-600 dark:text-amber-400"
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
              <IconRotateClockwise size={15} />
            </button>
            {!hideOpenWorkbenchButton && (
              <button
                type="button"
                onClick={() => jumpToTab("settings")}
                title={t("bots.overview.openWorkbench")}
                aria-label={t("bots.overview.openWorkbench")}
                className="flex h-7 w-7 items-center justify-center rounded-lg text-content-muted transition-colors hover:bg-surface-hover/80 hover:text-content"
              >
                <IconExternalLink size={15} />
              </button>
            )}
          </div>
        </div>

        {/* 3×2 semantic-tinted quick action cards */}
        <div className="mt-3.5 grid grid-cols-3 gap-2">
          {quickLinks.map(({ key, label, title, Icon, toneClass, dot }) => (
            <button
              key={key}
              type="button"
              onClick={() => jumpToTab(key)}
              title={title}
              aria-label={title}
              className="group flex min-h-[64px] min-w-0 flex-col items-center justify-center gap-1.5 rounded-xl bg-content/[0.035] px-2 py-2.5 ring-1 ring-inset ring-edge/45 transition-colors hover:bg-content/[0.075] hover:ring-edge/70"
            >
              <span
                className={cn(
                  "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-[10px] transition-transform duration-150 group-hover:scale-[1.05]",
                  toneClass,
                )}
              >
                <Icon size={16} stroke={1.85} />
                {dot && (
                  <span
                    aria-hidden
                    className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-surface"
                  />
                )}
              </span>
              <span className="max-w-full truncate text-xs font-medium leading-tight text-content-muted transition-colors group-hover:text-content">
                {label}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Needs You / Work Items — independent card row (subtle fill + right count badge, incl. 0 state) */}
      <section className="shrink-0 px-3.5 pb-2 pt-0.5">
        <button
          type="button"
          onClick={() => jumpToTab("items")}
          className={cn(
            "flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2.5 text-left ring-1 ring-inset transition-colors",
            hasPendingItems
              ? "bg-amber-500/[0.09] ring-amber-500/25 hover:bg-amber-500/[0.15]"
              : "bg-content/[0.035] ring-edge/45 hover:bg-content/[0.07] hover:ring-edge/70",
          )}
        >
          <span
            className={cn(
              "flex min-w-0 items-center gap-2 text-xs font-medium",
              hasPendingItems
                ? "text-amber-700 dark:text-amber-300"
                : "text-content-muted",
            )}
          >
            {hasPendingItems ? (
              <IconAlertCircle size={15} className="shrink-0 text-amber-500" />
            ) : (
              <IconListCheck size={15} className="shrink-0 text-content-subtle" />
            )}
            <span className="truncate">
              {hasPendingItems
                ? t("bots.needsYou.shortLabel")
                : t("bots.overview.noPendingItems")}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <span
              className={cn(
                "min-w-[22px] rounded-full px-2 py-0.5 text-center font-mono text-xs font-semibold leading-none tabular-nums",
                hasPendingItems
                  ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                  : "bg-content/[0.08] text-content-subtle",
              )}
            >
              {needsYou}
            </span>
            <IconChevronRight
              size={14}
              className={cn(
                hasPendingItems
                  ? "text-amber-600/75 dark:text-amber-400/75"
                  : "text-content-subtle/70",
              )}
            />
          </span>
        </button>

        {needsYouSummaries.length > 0 && (
          <div className="mt-1.5 space-y-1">
            {needsYouSummaries.slice(0, 5).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => jumpToNeedsYou(item.id)}
                className="relative w-full overflow-hidden rounded-lg bg-amber-500/[0.07] py-2 pl-3 pr-2.5 text-left transition-colors hover:bg-amber-500/[0.13]"
              >
                <span
                  aria-hidden
                  className="pointer-events-none absolute bottom-1.5 left-0 top-1.5 w-[2.5px] rounded-full bg-amber-500"
                />
                <div className="flex items-start gap-1.5 text-xs font-medium text-content">
                  <span className="shrink-0 font-mono text-xs text-amber-600 dark:text-amber-400">
                    #{item.number}
                  </span>
                  <span className="min-w-0 flex-1 whitespace-normal break-words text-balance leading-snug">
                    {item.title}
                  </span>
                </div>
                {item.firstQuestion && (
                  <p className="mt-1 line-clamp-2 text-xs leading-snug text-content-muted">
                    {item.firstQuestion}
                  </p>
                )}
              </button>
            ))}
          </div>
        )}
      </section>

      {/* Workers — time-grouped rows with wrapped balanced titles and progressive history toggle */}
      <section className="flex min-h-0 flex-1 flex-col px-2 pb-3 pt-2">
        <div className="mb-1 flex shrink-0 items-center justify-between px-1.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-content-subtle">
            <IconGitFork size={13} className="opacity-80" />
            <span>{t("bots.detail.tabWorkers")}</span>
            {workers.length > 0 && (
              <span className="font-mono text-xs tabular-nums opacity-75">
                {attention.runningWorkers > 0
                  ? `${attention.runningWorkers}/${workers.length}`
                  : workers.length}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => jumpToTab("workers")}
            className="inline-flex items-center gap-0.5 text-xs font-medium text-content-subtle transition-colors hover:text-content"
          >
            <span>{t("bots.overview.viewAll")}</span>
            <IconChevronRight size={13} />
          </button>
        </div>

        {workers.length > 0 ? (
          <div className="flex flex-col gap-2">
            {groupedWorkers.map(({ key: bucketKey, items }) => (
              <div key={bucketKey} className="space-y-0.5">
                <div className="px-2 pb-0.5 pt-1 text-xs font-medium text-content-subtle">
                  {workerBucketLabel(bucketKey, t)}
                </div>

                {items.map(({ session: w, isLive, hasPending, timestamp }) => {
                  const isInspecting = w.id === sessionId;
                  const proj = projects.find((p) => p.id === w.projectId);
                  const projName =
                    w.projectId === "__mcode_bots_home__"
                      ? "SOUL.md"
                      : (proj?.name ?? w.projectId);
                  const projColor = proj ? projectDisplayColor(proj, projectColors) : "#94a3b8";
                  const isWorktree = w.envMode === "worktree" && Boolean(w.worktreePath);

                  return (
                    <div
                      key={w.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        void openBotWorkerTab(bot.id, w.id, { originSessionId: sessionId });
                        onAfterOpenSession?.();
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void openBotWorkerTab(bot.id, w.id, { originSessionId: sessionId });
                          onAfterOpenSession?.();
                        }
                      }}
                      className={cn(
                        "group relative flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent",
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

                      <span
                        className={cn(
                          "mt-0.5 flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[7px] ring-1 ring-inset",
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
                          <IconShieldLock size={13} className="animate-pulse" />
                        ) : isLive ? (
                          <IconLoader2 size={13} className="animate-spin" />
                        ) : w.status === "errored" ? (
                          <IconAlertTriangle size={13} />
                        ) : w.status === "interrupted" ? (
                          <IconPlayerStop size={11.5} />
                        ) : (
                          <IconCircleCheck size={13.5} stroke={1.9} />
                        )}
                      </span>

                      <div className="min-w-0 flex-1">
                        <div
                          className={cn(
                            "whitespace-normal break-words text-balance text-[12.5px] leading-[1.4] text-content",
                            isLive || hasPending || isInspecting ? "font-semibold" : "font-medium",
                          )}
                        >
                          {w.title?.trim() || "Worker"}
                        </div>

                        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-content-subtle">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span
                              aria-hidden
                              className="h-2 w-2 shrink-0 rounded-[2px] opacity-85"
                              style={{ backgroundColor: projColor }}
                            />
                            <span className="truncate">{projName}</span>
                            {isWorktree && (
                              <span className="shrink-0 rounded bg-content/[0.06] px-1.5 py-px font-mono text-xs leading-tight text-content-subtle">
                                WT
                              </span>
                            )}
                          </div>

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
                              className="flex h-5 shrink-0 items-center gap-1 rounded bg-danger/15 px-1.5 text-xs font-medium text-danger transition-colors hover:bg-danger/25"
                            >
                              <IconPlayerStop size={11} />
                              <span>{t("bots.workers.stop")}</span>
                            </button>
                          ) : (
                            <span
                              title={formatFullTime(timestamp)}
                              className="shrink-0 font-mono text-xs tabular-nums text-content-subtle/80"
                            >
                              {formatRelativeTime(timestamp)}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}

            {(remainingWorkersCount > 0 || canCollapseWorkers) && (
              <div className="flex items-center gap-1.5 px-1.5 pt-1">
                {remainingWorkersCount > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setVisibleWorkerLimit((prev) => prev + EXPAND_STEP_WORKERS)
                    }
                    className="flex flex-1 items-center justify-center gap-1 rounded-lg bg-content/[0.04] px-2.5 py-1.5 text-xs font-medium text-content-muted transition-colors hover:bg-content/[0.08] hover:text-content"
                  >
                    <IconChevronDown size={13} className="shrink-0" />
                    <span className="truncate">
                      {remainingWorkersCount > EXPAND_STEP_WORKERS
                        ? t("bots.overview.workersShowMoreStep", {
                            step: EXPAND_STEP_WORKERS,
                            n: remainingWorkersCount,
                          })
                        : t("bots.overview.workersShowMore", {
                            n: remainingWorkersCount,
                          })}
                    </span>
                  </button>
                )}
                {canCollapseWorkers && (
                  <button
                    type="button"
                    onClick={() => setVisibleWorkerLimit(INITIAL_VISIBLE_WORKERS)}
                    className={cn(
                      "flex items-center justify-center gap-1 rounded-lg bg-content/[0.04] px-2.5 py-1.5 text-xs font-medium text-content-muted transition-colors hover:bg-content/[0.08] hover:text-content",
                      remainingWorkersCount === 0 && "flex-1",
                    )}
                  >
                    <IconChevronUp size={13} className="shrink-0" />
                    <span className="truncate">{t("bots.overview.workersCollapse")}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="px-2 py-4 text-center text-xs text-content-subtle/80">
            {t("bots.overview.noWorkers")}
          </div>
        )}
      </section>
    </div>
  );
});
