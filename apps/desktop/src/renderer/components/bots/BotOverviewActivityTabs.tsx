/**
 * Tabbed activity section for the right-sidebar `BotOverviewPanel`.
 *
 * Replaces the single Workers list with a 3-tab switcher:
 *  1. Workers      — time-grouped `bot-worker` sessions with live worktree
 *                    status & one-click merge-back (`BotWorktreeControls`).
 *  2. Routines     — Bot scheduled tasks' live running status + chronological
 *                    run history (`Automation.runLog`), click-to-inspect & jump
 *                    to the exact run anchor in the routine's session.
 *  3. Delegations  — Outgoing & incoming peer-Bot delegation records with live
 *                    running / subtree-approval status, stop control & click-to-open.
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import type { Automation, AutomationRunStatus } from "@contracts/automation";
import type { Bot, BotDelegationSummaryItem } from "@contracts/bot";
import type { Session } from "@contracts/session";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconArrowLeft,
  IconArrowRight,
  IconArrowsExchange,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconCircleCheck,
  IconClock,
  IconGitFork,
  IconLoader2,
  IconPlayerPlay,
  IconPlayerStop,
  IconShieldLock,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { formatFullTime, formatRelativeTime } from "@renderer/lib/time.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import {
  describeSchedule,
  findRunAnchor,
  fmtClock,
  taskNextLine,
} from "@renderer/components/automation/automationFormat.js";
import { type BotDetailTab, useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { BotAvatarView } from "./BotAvatarView.js";
import { BotWorktreeControls } from "./BotWorktreeStatus.js";
import {
  buildBotSessionIndex,
  collectBotWorkerSessions,
  getSessionPendingAttention,
  getSessionSubtreeActivityFromIndex,
  getSessionSubtreePendingAttention,
} from "./botPendingAttention.js";

const ONE_HOUR_MS = 60 * 60 * 1000;
const INITIAL_VISIBLE_ITEMS = 6;
const EXPAND_STEP_ITEMS = 10;

type OverviewActivityTab = "workers" | "routines" | "delegations";
type ActivityTimeBucket = "recent" | "today" | "earlier";

const TIME_BUCKET_ORDER: readonly ActivityTimeBucket[] = ["recent", "today", "earlier"];
const BUCKET_RANK: Record<ActivityTimeBucket, number> = {
  recent: 0,
  today: 1,
  earlier: 2,
};

interface WorkerEntry {
  session: Session;
  isLive: boolean;
  hasPending: boolean;
  rank: number;
  timestamp: number;
  bucket: ActivityTimeBucket;
}

interface RoutineTaskEntry {
  task: Automation;
  effectiveStatus: AutomationRunStatus | null;
  isLive: boolean;
  hasPending: boolean;
  rank: number;
  runCount: number;
}

interface RoutineRunEntry {
  key: string;
  task: Automation;
  runNumber: number;
  firedAt: number;
  manual: boolean;
  status: AutomationRunStatus | null;
  durationMs?: number;
  isLive: boolean;
  hasPending: boolean;
  rank: number;
  bucket: ActivityTimeBucket;
}

interface DelegationEntry {
  item: BotDelegationSummaryItem;
  liveStatus: string;
  isLive: boolean;
  hasPending: boolean;
  targetOpenSessionId: string;
  peerBot: Bot | null;
  timestamp: number;
  rank: number;
  bucket: ActivityTimeBucket;
}

function getTimeBucket(
  timestamp: number,
  isLive: boolean,
  hasPending: boolean,
  now: number,
  startOfToday: number,
): ActivityTimeBucket {
  if (hasPending || isLive) return "recent";
  if (now - timestamp < ONE_HOUR_MS) return "recent";
  if (timestamp >= startOfToday) return "today";
  return "earlier";
}

function timeBucketLabel(
  bucket: ActivityTimeBucket,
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

function statusUrgencyRank(
  status: string | null | undefined,
  isLive: boolean,
  hasPending: boolean,
): number {
  if (hasPending) return 0;
  if (isLive) return 1;
  if (status === "errored" || status === "failed") return 2;
  return 3;
}

function formatRunDuration(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 1) return "<1s";
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m${rem > 0 ? String(rem).padStart(2, "0") + "s" : ""}`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h${remMin > 0 ? String(remMin).padStart(2, "0") + "m" : ""}`;
}

function routineStatusBadge(
  status: AutomationRunStatus | null,
  enabled: boolean,
  t: ReturnType<typeof useI18n>["t"],
): { label: string; toneClass: string } {
  if (status === "waiting-approval") {
    return {
      label: t("bots.routines.statusWaiting"),
      toneClass: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
    };
  }
  if (status === "running") {
    return {
      label: t("bots.routines.statusRunning"),
      toneClass: "bg-accent/15 text-accent-strong dark:text-accent",
    };
  }
  if (status === "failed") {
    return {
      label: t("bots.routines.statusFailed"),
      toneClass: "bg-danger/15 text-danger",
    };
  }
  if (status === "success") {
    return {
      label: t("bots.routines.statusSuccess"),
      toneClass: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
    };
  }
  if (!enabled) {
    return {
      label: t("bots.overview.routineDisabled"),
      toneClass: "bg-content/[0.07] text-content-subtle",
    };
  }
  return {
    label: t("bots.overview.routineStatusIdle"),
    toneClass: "bg-content/[0.07] text-content-subtle",
  };
}

function paginateGrouped<T extends { bucket: ActivityTimeBucket; isLive: boolean; hasPending: boolean }>(
  items: ReadonlyArray<T>,
  visibleLimit: number,
): {
  groups: Array<{ key: ActivityTimeBucket; items: T[] }>;
  remainingCount: number;
  canCollapse: boolean;
} {
  let activeCount = 0;
  for (const item of items) {
    if (item.hasPending || item.isLive) activeCount += 1;
  }
  const baseLimit = Math.max(INITIAL_VISIBLE_ITEMS, activeCount);
  const effectiveLimit = Math.max(visibleLimit, baseLimit);
  const visible = items.slice(0, effectiveLimit);
  const groups: Array<{ key: ActivityTimeBucket; items: T[] }> = [];

  for (const bucket of TIME_BUCKET_ORDER) {
    const matching = visible.filter((entry) => entry.bucket === bucket);
    if (matching.length > 0) groups.push({ key: bucket, items: matching });
  }

  return {
    groups,
    remainingCount: Math.max(0, items.length - visible.length),
    canCollapse: visibleLimit > INITIAL_VISIBLE_ITEMS && items.length > baseLimit,
  };
}

function HistoryPaginationControls({
  remainingCount,
  canCollapse,
  onExpand,
  onCollapse,
}: {
  remainingCount: number;
  canCollapse: boolean;
  onExpand: () => void;
  onCollapse: () => void;
}) {
  const { t } = useI18n();
  if (remainingCount === 0 && !canCollapse) return null;
  return (
    <div className="flex items-center gap-1.5 px-1.5 pt-1">
      {remainingCount > 0 && (
        <button
          type="button"
          onClick={onExpand}
          className="flex flex-1 items-center justify-center gap-1 rounded-lg bg-content/[0.04] px-2.5 py-1.5 text-xs font-medium text-content-muted transition-colors hover:bg-content/[0.08] hover:text-content"
        >
          <IconChevronDown size={13} className="shrink-0" />
          <span className="truncate">
            {remainingCount > EXPAND_STEP_ITEMS
              ? t("bots.overview.workersShowMoreStep", {
                  step: EXPAND_STEP_ITEMS,
                  n: remainingCount,
                })
              : t("bots.overview.workersShowMore", {
                  n: remainingCount,
                })}
          </span>
        </button>
      )}
      {canCollapse && (
        <button
          type="button"
          onClick={onCollapse}
          className={cn(
            "flex items-center justify-center gap-1 rounded-lg bg-content/[0.04] px-2.5 py-1.5 text-xs font-medium text-content-muted transition-colors hover:bg-content/[0.08] hover:text-content",
            remainingCount === 0 && "flex-1",
          )}
        >
          <IconChevronUp size={13} className="shrink-0" />
          <span className="truncate">{t("bots.overview.workersCollapse")}</span>
        </button>
      )}
    </div>
  );
}

export const BotOverviewActivityTabs = memo(function BotOverviewActivityTabs({
  bot,
  sessionId,
  onSelectTab,
  onAfterOpenSession,
}: {
  bot: Bot;
  sessionId: string | null;
  onSelectTab?: (tab: BotDetailTab) => void;
  onAfterOpenSession?: () => void;
}) {
  const { t } = useI18n();
  const botId = bot.id;

  const bots = useBotStore((s) => s.bots);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const botSessions = sessionsByBot[botId];
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const openBotWorkerTab = useBotStore((s) => s.openBotWorkerTab);
  const stopWorker = useBotStore((s) => s.stopWorker);
  const stopDelegation = useBotStore((s) => s.stopDelegation);

  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const openTab = useSessionStore((s) => s.openTab);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const automations = useSessionStore((s) => s.automations);
  const automationsLoaded = useSessionStore((s) => s.automationsLoaded);
  const loadAutomations = useSessionStore((s) => s.loadAutomations);
  const runAutomationNow = useSessionStore((s) => s.runAutomationNow);
  const stopAutomationRun = useSessionStore((s) => s.stopAutomationRun);

  const [activeTab, setActiveTab] = useState<OverviewActivityTab>("workers");
  const [visibleWorkerLimit, setVisibleWorkerLimit] = useState(INITIAL_VISIBLE_ITEMS);
  const [visibleRoutineRunLimit, setVisibleRoutineRunLimit] = useState(INITIAL_VISIBLE_ITEMS);
  const [visibleDelegationLimit, setVisibleDelegationLimit] = useState(INITIAL_VISIBLE_ITEMS);
  const [delegations, setDelegations] = useState<BotDelegationSummaryItem[]>([]);
  const [delegationsLoading, setDelegationsLoading] = useState(false);
  const [busyRoutineId, setBusyRoutineId] = useState<string | null>(null);

  useEffect(() => {
    setVisibleWorkerLimit(INITIAL_VISIBLE_ITEMS);
    setVisibleRoutineRunLimit(INITIAL_VISIBLE_ITEMS);
    setVisibleDelegationLimit(INITIAL_VISIBLE_ITEMS);
  }, [botId]);

  useEffect(() => {
    if (!automationsLoaded) {
      void loadAutomations();
    }
  }, [automationsLoaded, loadAutomations]);

  const fetchDelegations = useCallback(async () => {
    try {
      const res = await api.bot.listDelegations({ id: botId });
      setDelegations(res.delegations);
    } catch {
      // ignore transient IPC failures
    }
  }, [botId]);

  useEffect(() => {
    let cancelled = false;
    setDelegationsLoading(true);
    void api.bot
      .listDelegations({ id: botId })
      .then((res) => {
        if (!cancelled) setDelegations(res.delegations);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setDelegationsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botId, botSessions]);

  useEffect(() => {
    const unsub = api.on.botEvent((msg) => {
      if (msg.botId === botId && msg.kind === "updated") {
        void fetchDelegations();
      }
    });
    return () => unsub();
  }, [botId, fetchDelegations]);

  /* ── Workers data ── */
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
    ).filter((s) => s.kind === "bot-worker");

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
          isLive,
          hasPending,
          rank: statusUrgencyRank(s.status, isLive, hasPending),
          timestamp,
          bucket: getTimeBucket(timestamp, isLive, hasPending, now, startOfToday),
        };
      })
      .sort((a, b) => {
        if (BUCKET_RANK[a.bucket] !== BUCKET_RANK[b.bucket]) {
          return BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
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

  const workerStats = useMemo(() => {
    let running = 0;
    let pending = 0;
    for (const w of workers) {
      if (w.hasPending) pending += 1;
      if (w.isLive) running += 1;
    }
    return { running, pending };
  }, [workers]);

  const pagedWorkers = useMemo(
    () => paginateGrouped(workers, visibleWorkerLimit),
    [workers, visibleWorkerLimit],
  );

  /* ── Routines data (tasks + chronological run records) ── */
  const { routineTasks, routineRuns, routineStats } = useMemo(() => {
    const now = Date.now();
    const today = new Date(now);
    const startOfToday = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate(),
    ).getTime();

    const sessionIndex = buildBotSessionIndex(sessionsByBot, orchWorkersById);
    const owned = automations.filter((a) => a.botId === botId && a.deletedAt == null);
    const tasks: RoutineTaskEntry[] = [];
    const runs: RoutineRunEntry[] = [];
    let runningCount = 0;
    let pendingCount = 0;

    for (const task of owned) {
      const subtree = task.taskSessionId
        ? getSessionSubtreeActivityFromIndex(
            task.taskSessionId,
            sessionIndex,
            runningBySession,
            pendingApprovals,
            pendingPlanApprovalBySession,
            pendingQuestionBySession,
          )
        : null;
      const effectiveStatus: AutomationRunStatus | null =
        subtree?.hasPending || task.lastStatus === "waiting-approval"
          ? "waiting-approval"
          : subtree?.isRunning || task.lastStatus === "running"
            ? "running"
            : task.lastStatus;
      const isLive = effectiveStatus === "running" || effectiveStatus === "waiting-approval";
      const isWaiting = effectiveStatus === "waiting-approval";

      if (isWaiting) pendingCount += 1;
      if (isLive) runningCount += 1;

      const taskRank = isWaiting
        ? 0
        : isLive
          ? 1
          : effectiveStatus === "failed"
            ? 2
            : task.enabled
              ? 3
              : 4;

      const runLog = task.runLog ?? [];
      tasks.push({
        task,
        effectiveStatus,
        isLive,
        hasPending: isWaiting,
        rank: taskRank,
        runCount: runLog.length > 0 ? runLog.length : task.lastRunAt != null ? 1 : 0,
      });

      if (runLog.length > 0) {
        for (let idx = 0; idx < runLog.length; idx += 1) {
          const entry = runLog[idx]!;
          const isLatest = idx === runLog.length - 1;
          const runStatus: AutomationRunStatus | null =
            isLatest && isLive
              ? effectiveStatus
              : (entry.status ?? (isLatest ? effectiveStatus : null));
          const runWaiting = runStatus === "waiting-approval";
          const runLive = runStatus === "running" || runWaiting;
          runs.push({
            key: `${task.id}:${entry.firedAt}:${idx}`,
            task,
            runNumber: idx + 1,
            firedAt: entry.firedAt,
            manual: entry.manual,
            status: runStatus,
            durationMs: entry.durationMs,
            isLive: runLive,
            hasPending: runWaiting,
            rank: statusUrgencyRank(runStatus, runLive, runWaiting),
            bucket: getTimeBucket(entry.firedAt, runLive, runWaiting, now, startOfToday),
          });
        }
      } else if (task.lastRunAt != null) {
        const runWaiting = effectiveStatus === "waiting-approval";
        const runLive = effectiveStatus === "running" || runWaiting;
        runs.push({
          key: `${task.id}:${task.lastRunAt}:fallback`,
          task,
          runNumber: 1,
          firedAt: task.lastRunAt,
          manual: false,
          status: effectiveStatus,
          isLive: runLive,
          hasPending: runWaiting,
          rank: statusUrgencyRank(effectiveStatus, runLive, runWaiting),
          bucket: getTimeBucket(task.lastRunAt, runLive, runWaiting, now, startOfToday),
        });
      }
    }

    tasks.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      if (a.rank === 3) {
        const an = a.task.nextRunAt ?? Number.MAX_SAFE_INTEGER;
        const bn = b.task.nextRunAt ?? Number.MAX_SAFE_INTEGER;
        if (an !== bn) return an - bn;
      }
      return b.task.updatedAt - a.task.updatedAt;
    });

    runs.sort((a, b) => {
      if (BUCKET_RANK[a.bucket] !== BUCKET_RANK[b.bucket]) {
        return BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
      }
      if (a.rank !== b.rank) return a.rank - b.rank;
      return b.firedAt - a.firedAt;
    });

    return {
      routineTasks: tasks,
      routineRuns: runs,
      routineStats: { running: runningCount, pending: pendingCount },
    };
  }, [
    automations,
    botId,
    sessionsByBot,
    orchWorkersById,
    runningBySession,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
  ]);

  const pagedRoutineRuns = useMemo(
    () => paginateGrouped(routineRuns, visibleRoutineRunLimit),
    [routineRuns, visibleRoutineRunLimit],
  );

  /* ── Delegations data ── */
  const { delegationEntries, delegationStats } = useMemo(() => {
    const now = Date.now();
    const today = new Date(now);
    const startOfToday = new Date(
      today.getFullYear(),
      today.getMonth(),
      today.getDate(),
    ).getTime();

    const botsById = new Map(bots.map((b) => [b.id, b]));
    let runningCount = 0;
    let pendingCount = 0;
    let outgoingCount = 0;
    let incomingCount = 0;

    const entries: DelegationEntry[] = delegations
      .map((item): DelegationEntry => {
        if (item.direction === "outgoing") outgoingCount += 1;
        else incomingCount += 1;

        const liveSession =
          orchWorkersById[item.delegationSessionId] ??
          sessionsByBot[item.targetBotId]?.find((s) => s.id === item.delegationSessionId) ??
          null;
        const liveStatus = liveSession?.status ?? item.status;
        const isRunning = Boolean(runningBySession[item.delegationSessionId]) || item.running;
        const isLive = isRunning || liveStatus === "running" || liveStatus === "approving";

        const subtreeAttention = getSessionSubtreePendingAttention(
          item.delegationSessionId,
          sessionsByBot,
          orchWorkersById,
          pendingApprovals,
          pendingPlanApprovalBySession,
          pendingQuestionBySession,
        );
        const hasPending = subtreeAttention !== null;
        if (hasPending) pendingCount += 1;
        if (isLive) runningCount += 1;

        const peerId = item.direction === "outgoing" ? item.targetBotId : item.callerBotId;
        const peerBot = peerId ? (botsById.get(peerId) ?? null) : null;
        const timestamp = liveSession?.updatedAt ?? item.updatedAt;

        return {
          item,
          liveStatus,
          isLive,
          hasPending,
          targetOpenSessionId: subtreeAttention?.sessionId ?? item.delegationSessionId,
          peerBot,
          timestamp,
          rank: statusUrgencyRank(liveStatus, isLive, hasPending),
          bucket: getTimeBucket(timestamp, isLive, hasPending, now, startOfToday),
        };
      })
      .sort((a, b) => {
        if (BUCKET_RANK[a.bucket] !== BUCKET_RANK[b.bucket]) {
          return BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
        }
        if (a.rank !== b.rank) return a.rank - b.rank;
        return b.timestamp - a.timestamp;
      });

    return {
      delegationEntries: entries,
      delegationStats: {
        running: runningCount,
        pending: pendingCount,
        outgoing: outgoingCount,
        incoming: incomingCount,
      },
    };
  }, [
    delegations,
    bots,
    sessionsByBot,
    orchWorkersById,
    runningBySession,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
  ]);

  const pagedDelegations = useMemo(
    () => paginateGrouped(delegationEntries, visibleDelegationLimit),
    [delegationEntries, visibleDelegationLimit],
  );

  const handleOpenRoutineRun = useCallback(
    async (task: Automation, firedAt?: number) => {
      if (!task.taskSessionId) return;
      await openTab(task.taskSessionId);
      onAfterOpenSession?.();
      if (firedAt == null) return;
      const st = useSessionStore.getState();
      if (!st.historyLoadedBySession[task.taskSessionId]) {
        await st.prefetchSessionMessages(task.taskSessionId);
      }
      const msgs = useSessionStore.getState().messagesBySession[task.taskSessionId] ?? [];
      const anchor = findRunAnchor(msgs, firedAt);
      if (anchor) {
        useSessionStore.getState().setPendingBookmarkJump({
          sessionId: task.taskSessionId,
          messageId: anchor.id,
        });
      }
    },
    [openTab, onAfterOpenSession],
  );

  const handleRunRoutineNow = useCallback(
    async (e: React.MouseEvent, task: Automation) => {
      e.stopPropagation();
      if (busyRoutineId || bot.paused) return;
      setBusyRoutineId(task.id);
      try {
        const res = await runAutomationNow(task.id);
        if (res) {
          useToastStore.getState().push({
            kind: "info",
            title: t("bots.routines.startedToast"),
          });
        }
      } finally {
        setBusyRoutineId(null);
      }
    },
    [busyRoutineId, bot.paused, runAutomationNow, t],
  );

  const tabs: ReadonlyArray<{
    id: OverviewActivityTab;
    label: string;
    title: string;
    count: number;
    running: number;
    pending: number;
  }> = [
    {
      id: "workers",
      label: t("bots.detail.tabWorkers"),
      title: t("bots.detail.tabWorkers"),
      count: workers.length,
      running: workerStats.running,
      pending: workerStats.pending,
    },
    {
      id: "routines",
      label: t("bots.overview.tabRoutines"),
      title: t("bots.detail.tabRoutines"),
      count: routineTasks.length,
      running: routineStats.running,
      pending: routineStats.pending,
    },
    {
      id: "delegations",
      label: t("bots.overview.tabDelegations"),
      title: t("bots.detail.delegationsTitle"),
      count: delegationEntries.length,
      running: delegationStats.running,
      pending: delegationStats.pending,
    },
  ];

  const jumpToTab = (tab: BotDetailTab) => {
    if (onSelectTab) {
      onSelectTab(tab);
      return;
    }
    openBotDetail(bot.id, tab);
  };

  const handleOpenAllForActiveTab = () => {
    if (activeTab === "routines") {
      jumpToTab("routines");
    } else {
      jumpToTab("workers");
    }
  };

  return (
    <section className="flex min-h-0 flex-1 flex-col px-2 pb-3 pt-1.5">
      {/* 3-Tab Segmented Switcher: Workers / Routines / Delegations */}
      <div
        role="tablist"
        aria-label={t("bots.overview.tabTitle")}
        className="mx-1.5 mb-2 grid shrink-0 grid-cols-3 gap-0.5 rounded-xl bg-content/[0.045] p-0.5 ring-1 ring-inset ring-edge/45"
      >
        {tabs.map((tab) => {
          const selected = activeTab === tab.id;
          const badgeText =
            tab.running > 0
              ? `${tab.running}/${tab.count}`
              : tab.count > 0
                ? String(tab.count)
                : null;
          return (
            <button
              key={tab.id}
              role="tab"
              type="button"
              aria-selected={selected}
              title={tab.title}
              onClick={() => setActiveTab(tab.id)}
              className={cn(
                "flex min-w-0 items-center justify-center gap-1 rounded-[9px] px-1.5 py-1.5 text-[11.5px] font-medium transition-colors",
                selected
                  ? "bg-surface text-content shadow-sm ring-1 ring-inset ring-edge/60"
                  : "text-content-subtle hover:text-content",
              )}
            >
              {(tab.pending > 0 || tab.running > 0) && (
                <span
                  aria-hidden
                  className={cn(
                    "h-1.5 w-1.5 shrink-0 rounded-full",
                    tab.pending > 0
                      ? "animate-pulse bg-amber-500"
                      : tab.id === "delegations"
                        ? "animate-pulse bg-info"
                        : "animate-pulse bg-accent",
                  )}
                />
              )}
              <span className="truncate">{tab.label}</span>
              {badgeText && (
                <span
                  className={cn(
                    "shrink-0 font-mono text-[10.5px] tabular-nums",
                    tab.pending > 0
                      ? "font-semibold text-amber-600 dark:text-amber-400"
                      : tab.running > 0
                        ? tab.id === "delegations"
                          ? "font-semibold text-info"
                          : "font-semibold text-accent-strong dark:text-accent"
                        : selected
                          ? "text-content-muted"
                          : "opacity-75",
                  )}
                >
                  {badgeText}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Contextual sub-header row with summary + "View all >" */}
      <div className="mb-1 flex shrink-0 items-center justify-between gap-2 px-1.5">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-content-subtle">
          {activeTab === "workers" ? (
            <>
              <IconGitFork size={12.5} className="shrink-0 opacity-80" />
              <span className="truncate">{t("bots.detail.tabWorkers")}</span>
            </>
          ) : activeTab === "routines" ? (
            <>
              <IconClock size={12.5} className="shrink-0 opacity-80" />
              <span className="truncate">
                {routineTasks.length > 0
                  ? t("bots.overview.routinesSummary", {
                      tasks: routineTasks.length,
                      runs: routineRuns.length,
                    })
                  : t("bots.detail.tabRoutines")}
              </span>
            </>
          ) : (
            <>
              <IconArrowsExchange size={12.5} className="shrink-0 opacity-80" />
              <span className="truncate">
                {delegationEntries.length > 0
                  ? t("bots.overview.delegationsSummary", {
                      out: delegationStats.outgoing,
                      in: delegationStats.incoming,
                    })
                  : t("bots.detail.delegationsTitle")}
              </span>
            </>
          )}
        </div>
        <button
          type="button"
          onClick={handleOpenAllForActiveTab}
          className="inline-flex shrink-0 items-center gap-0.5 text-xs font-medium text-content-subtle transition-colors hover:text-content"
        >
          <span>{t("bots.overview.viewAll")}</span>
          <IconChevronRight size={13} />
        </button>
      </div>

      {/* ── Tab 1: Workers ── */}
      {activeTab === "workers" && (
        workers.length > 0 ? (
          <div className="flex flex-col gap-2">
            {pagedWorkers.groups.map(({ key: bucketKey, items }) => (
              <div key={bucketKey} className="space-y-0.5">
                <div className="px-2 pb-0.5 pt-1 text-xs font-medium text-content-subtle">
                  {timeBucketLabel(bucketKey, t)}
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
                        if (e.target !== e.currentTarget) return;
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
                              <span className="shrink-0 rounded bg-content/[0.06] px-1.5 py-px font-mono text-[10.5px] leading-tight text-content-subtle">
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

                        {/* Live worktree status + one-click merge-back into main branch */}
                        {isWorktree && (
                          <div
                            className="mt-1.5 flex flex-wrap items-center gap-1.5 empty:hidden"
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => e.stopPropagation()}
                          >
                            <BotWorktreeControls
                              workerSessionId={w.id}
                              projectId={w.projectId}
                              worktreePath={w.worktreePath}
                              running={isLive}
                              compact
                            />
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}

            <HistoryPaginationControls
              remainingCount={pagedWorkers.remainingCount}
              canCollapse={pagedWorkers.canCollapse}
              onExpand={() => setVisibleWorkerLimit((prev) => prev + EXPAND_STEP_ITEMS)}
              onCollapse={() => setVisibleWorkerLimit(INITIAL_VISIBLE_ITEMS)}
            />
          </div>
        ) : (
          <div className="px-2 py-4 text-center text-xs text-content-subtle/80">
            {t("bots.overview.noWorkers")}
          </div>
        )
      )}

      {/* ── Tab 2: Routines (Scheduled tasks status + clickable run history) ── */}
      {activeTab === "routines" && (
        routineTasks.length > 0 ? (
          <div className="flex flex-col gap-3">
            {/* Part A: Current status of each scheduled task */}
            <div className="space-y-0.5">
              <div className="px-2 pb-0.5 pt-0.5 text-xs font-medium text-content-subtle">
                {t("bots.overview.routinesTasksTitle")}
              </div>
              {routineTasks.map(({ task, effectiveStatus, isLive, hasPending }) => {
                const isInspecting = Boolean(task.taskSessionId && task.taskSessionId === sessionId);
                const badge = routineStatusBadge(effectiveStatus, task.enabled, t);
                const nextHint = taskNextLine(task);
                const triggerTag =
                  task.triggerKind === "look-around"
                    ? t("bots.overview.routineKindLookAround")
                    : task.triggerKind === "tidy"
                      ? t("bots.overview.routineKindTidy")
                      : null;

                return (
                  <div
                    key={task.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => void handleOpenRoutineRun(task)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void handleOpenRoutineRun(task);
                      }
                    }}
                    className={cn(
                      "group relative flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent",
                      isInspecting
                        ? "bg-accent/[0.12] text-content"
                        : hasPending
                          ? "bg-amber-500/[0.08] hover:bg-amber-500/[0.14]"
                          : "hover:bg-surface-hover/60",
                      !task.enabled && !isLive && "opacity-75",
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
                            : effectiveStatus === "failed"
                              ? "bg-danger/15 text-danger ring-danger/25"
                              : effectiveStatus === "success"
                                ? "bg-emerald-500/15 text-emerald-500 ring-emerald-500/25 dark:text-emerald-400"
                                : "bg-content/[0.06] text-content-subtle ring-edge/70",
                      )}
                    >
                      {hasPending ? (
                        <IconShieldLock size={13} className="animate-pulse" />
                      ) : isLive ? (
                        <IconLoader2 size={13} className="animate-spin" />
                      ) : effectiveStatus === "failed" ? (
                        <IconAlertTriangle size={13} />
                      ) : effectiveStatus === "success" ? (
                        <IconCircleCheck size={13.5} stroke={1.9} />
                      ) : (
                        <IconClock size={13} />
                      )}
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-start justify-between gap-1.5">
                        <div
                          className={cn(
                            "min-w-0 flex-1 whitespace-normal break-words text-balance text-[12.5px] leading-[1.35] text-content",
                            isLive || hasPending || isInspecting ? "font-semibold" : "font-medium",
                          )}
                        >
                          {task.title}
                        </div>
                        <span
                          className={cn(
                            "mt-0.5 shrink-0 rounded-full px-1.5 py-px text-[10px] font-medium leading-tight",
                            badge.toneClass,
                          )}
                        >
                          {badge.label}
                        </span>
                      </div>

                      <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-content-subtle">
                        <div className="flex min-w-0 items-center gap-1.5 truncate">
                          {triggerTag && (
                            <span className="shrink-0 rounded bg-teal-500/12 px-1 py-px text-[10px] font-medium text-teal-600 dark:text-teal-400">
                              {triggerTag}
                            </span>
                          )}
                          <span className="truncate">{describeSchedule(task.schedule)}</span>
                          {nextHint && (
                            <>
                              <span aria-hidden className="opacity-50">·</span>
                              <span className="truncate opacity-85">{nextHint}</span>
                            </>
                          )}
                        </div>

                        {isLive ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void stopAutomationRun(task.id);
                            }}
                            title={t("bots.workers.stop")}
                            aria-label={t("bots.workers.stop")}
                            className="flex h-5 shrink-0 items-center gap-1 rounded bg-danger/15 px-1.5 text-[11px] font-medium text-danger transition-colors hover:bg-danger/25"
                          >
                            <IconPlayerStop size={10.5} />
                            <span>{t("bots.workers.stop")}</span>
                          </button>
                        ) : (
                          !bot.paused && (
                            <button
                              type="button"
                              disabled={busyRoutineId === task.id}
                              onClick={(e) => void handleRunRoutineNow(e, task)}
                              title={t("bots.routines.runNow")}
                              aria-label={t("bots.routines.runNow")}
                              className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle opacity-0 transition-all hover:bg-surface-hover hover:text-content group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                            >
                              {busyRoutineId === task.id ? (
                                <IconLoader2 size={11} className="animate-spin" />
                              ) : (
                                <IconPlayerPlay size={11} />
                              )}
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Part B: Chronological run records across this Bot's routines */}
            <div className="border-t border-edge/45 pt-2">
              <div className="px-2 pb-1 text-xs font-medium text-content-subtle">
                {t("bots.overview.routinesRunsTitle")}
                {routineRuns.length > 0 && (
                  <span className="ml-1.5 font-mono text-[11px] tabular-nums opacity-75">
                    {routineRuns.length}
                  </span>
                )}
              </div>

              {routineRuns.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {pagedRoutineRuns.groups.map(({ key: bucketKey, items }) => (
                    <div key={bucketKey} className="space-y-0.5">
                      <div className="px-2 pb-0.5 pt-0.5 text-[11px] font-medium text-content-subtle/85">
                        {timeBucketLabel(bucketKey, t)}
                      </div>

                      {items.map((run) => {
                        const runBadge = routineStatusBadge(run.status, true, t);
                        return (
                          <div
                            key={run.key}
                            role="button"
                            tabIndex={0}
                            onClick={() => void handleOpenRoutineRun(run.task, run.firedAt)}
                            onKeyDown={(e) => {
                              if (e.target !== e.currentTarget) return;
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                void handleOpenRoutineRun(run.task, run.firedAt);
                              }
                            }}
                            title={`${run.task.title} #${run.runNumber} · ${formatFullTime(run.firedAt)}`}
                            className={cn(
                              "group relative flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent",
                              run.hasPending
                                ? "bg-amber-500/[0.08] hover:bg-amber-500/[0.14]"
                                : "hover:bg-surface-hover/60",
                            )}
                          >
                            <span
                              className={cn(
                                "mt-0.5 flex h-[20px] w-[20px] shrink-0 items-center justify-center rounded-[6px] ring-1 ring-inset",
                                run.hasPending
                                  ? "bg-amber-500/15 text-amber-500 ring-amber-500/25"
                                  : run.isLive
                                    ? "bg-accent/15 text-accent ring-accent/25"
                                    : run.status === "failed"
                                      ? "bg-danger/15 text-danger ring-danger/25"
                                      : run.status === "success"
                                        ? "bg-emerald-500/15 text-emerald-500 ring-emerald-500/25 dark:text-emerald-400"
                                        : "bg-content/[0.06] text-content-subtle ring-edge/70",
                              )}
                            >
                              {run.hasPending ? (
                                <IconShieldLock size={12} className="animate-pulse" />
                              ) : run.isLive ? (
                                <IconLoader2 size={12} className="animate-spin" />
                              ) : run.status === "failed" ? (
                                <IconAlertTriangle size={12} />
                              ) : run.status === "success" ? (
                                <IconCircleCheck size={12.5} stroke={1.9} />
                              ) : (
                                <IconClock size={12} />
                              )}
                            </span>

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={cn(
                                    "min-w-0 flex-1 truncate text-[12px] text-content",
                                    run.isLive || run.hasPending ? "font-semibold" : "font-medium",
                                  )}
                                >
                                  {run.task.title}
                                </span>
                                <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-content-subtle">
                                  #{run.runNumber}
                                </span>
                                {run.manual && (
                                  <span className="shrink-0 rounded bg-content/[0.07] px-1 py-px text-[10px] text-content-subtle">
                                    {t("bots.overview.routineManual")}
                                  </span>
                                )}
                              </div>

                              <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-content-subtle">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <span
                                    className={cn(
                                      "shrink-0 rounded px-1 py-px text-[10px] font-medium leading-tight",
                                      runBadge.toneClass,
                                    )}
                                  >
                                    {runBadge.label}
                                  </span>
                                  {run.durationMs !== undefined && (
                                    <span className="shrink-0 font-mono text-[10.5px] tabular-nums opacity-85">
                                      {formatRunDuration(run.durationMs)}
                                    </span>
                                  )}
                                </div>
                                <span
                                  title={formatFullTime(run.firedAt)}
                                  className="shrink-0 font-mono text-[11px] tabular-nums text-content-subtle/80"
                                >
                                  {fmtClock(run.firedAt)}
                                </span>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ))}

                  <HistoryPaginationControls
                    remainingCount={pagedRoutineRuns.remainingCount}
                    canCollapse={pagedRoutineRuns.canCollapse}
                    onExpand={() => setVisibleRoutineRunLimit((prev) => prev + EXPAND_STEP_ITEMS)}
                    onCollapse={() => setVisibleRoutineRunLimit(INITIAL_VISIBLE_ITEMS)}
                  />
                </div>
              ) : (
                <div className="px-2 py-3 text-center text-xs text-content-subtle/80">
                  {t("bots.overview.noRoutineRuns")}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 px-2 py-5 text-center">
            <span className="text-xs text-content-subtle/80">
              {t("bots.overview.noRoutines")}
            </span>
            <button
              type="button"
              onClick={() => jumpToTab("routines")}
              className="rounded-lg bg-content/[0.05] px-2.5 py-1 text-xs font-medium text-content-muted transition-colors hover:bg-content/[0.1] hover:text-content"
            >
              {t("bots.overview.configureRoutines")}
            </button>
          </div>
        )
      )}

      {/* ── Tab 3: Delegations (Outgoing & incoming peer-Bot records + live status) ── */}
      {activeTab === "delegations" && (
        delegationsLoading && delegationEntries.length === 0 ? (
          <div className="flex items-center justify-center py-6 text-content-subtle">
            <IconLoader2 size={15} className="animate-spin" />
          </div>
        ) : delegationEntries.length > 0 ? (
          <div className="flex flex-col gap-2">
            {pagedDelegations.groups.map(({ key: bucketKey, items }) => (
              <div key={bucketKey} className="space-y-0.5">
                <div className="px-2 pb-0.5 pt-1 text-xs font-medium text-content-subtle">
                  {timeBucketLabel(bucketKey, t)}
                </div>

                {items.map((entry) => {
                  const { item: d, liveStatus, isLive, hasPending, targetOpenSessionId, peerBot, timestamp } = entry;
                  const isInspecting = d.delegationSessionId === sessionId;
                  const isOutgoing = d.direction === "outgoing";
                  const peerLabel = isOutgoing
                    ? t("bots.detail.delegationOutgoing", { name: d.targetBotName })
                    : t("bots.detail.delegationIncoming", { name: d.callerBotName ?? "Bot" });

                  return (
                    <div
                      key={`${d.direction}-${d.delegationSessionId}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        void openTab(targetOpenSessionId);
                        onAfterOpenSession?.();
                      }}
                      onKeyDown={(e) => {
                        if (e.target !== e.currentTarget) return;
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          void openTab(targetOpenSessionId);
                          onAfterOpenSession?.();
                        }
                      }}
                      className={cn(
                        "group relative flex cursor-pointer items-start gap-2.5 rounded-lg px-2 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent",
                        isInspecting
                          ? "bg-info/[0.12] text-content"
                          : hasPending
                            ? "bg-amber-500/[0.08] hover:bg-amber-500/[0.14]"
                            : "hover:bg-surface-hover/60",
                      )}
                    >
                      {isInspecting && (
                        <span
                          aria-hidden
                          className="pointer-events-none absolute bottom-2 left-0 top-2 w-[2px] rounded-full bg-info"
                        />
                      )}

                      <span
                        className={cn(
                          "mt-0.5 flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[7px] ring-1 ring-inset",
                          hasPending
                            ? "bg-amber-500/15 text-amber-500 ring-amber-500/25"
                            : isLive
                              ? "bg-info/15 text-info ring-info/25"
                              : liveStatus === "errored"
                                ? "bg-danger/15 text-danger ring-danger/25"
                                : liveStatus === "interrupted"
                                  ? "bg-surface-hover text-content-subtle ring-edge/80"
                                  : "bg-emerald-500/15 text-emerald-500 ring-emerald-500/25 dark:text-emerald-400",
                        )}
                      >
                        {hasPending ? (
                          <IconShieldLock size={13} className="animate-pulse" />
                        ) : isLive ? (
                          <IconLoader2 size={13} className="animate-spin" />
                        ) : liveStatus === "errored" ? (
                          <IconAlertTriangle size={13} />
                        ) : liveStatus === "interrupted" ? (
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
                          {d.title?.trim() || peerLabel}
                        </div>

                        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-content-subtle">
                          <span
                            className={cn(
                              "inline-flex min-w-0 max-w-full items-center gap-1 rounded-full px-1.5 py-0.5 text-[11px] font-medium leading-tight",
                              isOutgoing
                                ? "bg-info/[0.1] text-info"
                                : "bg-sky-500/[0.1] text-sky-600 dark:text-sky-400",
                            )}
                          >
                            {isOutgoing ? (
                              <IconArrowRight size={10.5} className="shrink-0" />
                            ) : (
                              <IconArrowLeft size={10.5} className="shrink-0" />
                            )}
                            {peerBot && (
                              <BotAvatarView
                                avatar={peerBot.avatar}
                                name={peerBot.name}
                                size={13}
                                radius={4}
                              />
                            )}
                            <span className="truncate">{peerLabel}</span>
                          </span>

                          {hasPending ? (
                            <span className="shrink-0 rounded bg-amber-500/20 px-1.5 py-px text-[10.5px] font-semibold text-amber-600 dark:text-amber-400">
                              {t("bots.approval.workerRowBadge")}
                            </span>
                          ) : isLive && isOutgoing ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void stopDelegation(bot.id, d.delegationSessionId).then(() =>
                                  useToastStore.getState().push({
                                    kind: "info",
                                    title: t("bots.delegationCard.stoppedToast"),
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
                          ) : isLive ? (
                            <span className="shrink-0 rounded bg-info/15 px-1.5 py-px text-[10.5px] font-medium text-info">
                              {t("bots.workers.running")}
                            </span>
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

            <HistoryPaginationControls
              remainingCount={pagedDelegations.remainingCount}
              canCollapse={pagedDelegations.canCollapse}
              onExpand={() => setVisibleDelegationLimit((prev) => prev + EXPAND_STEP_ITEMS)}
              onCollapse={() => setVisibleDelegationLimit(INITIAL_VISIBLE_ITEMS)}
            />
          </div>
        ) : (
          <div className="px-2 py-4 text-center text-xs text-content-subtle/80">
            {t("bots.overview.noDelegations")}
          </div>
        )
      )}
    </section>
  );
});
