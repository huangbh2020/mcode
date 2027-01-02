/**
 * Contact-style grouped "Bots" tree rendered at the top of LeftBar and StreamSidebar.
 *
 * Supports:
 * - Pinned section + collapsible user-defined groups (`Bot.folderGroup`, empty
 *   groups preserved in localStorage) + Ungrouped bucket.
 * - Collapsed group headers still surface live pending-approval / running dots.
 * - HTML5 drag-and-drop to move Bots across groups (or back to Ungrouped).
 * - Inline group creation, renaming, and dissolution (no native `window.prompt`).
 * - Uniform squircle avatars (`BotAvatarView`) where live status sits in the
 *   bottom-right badge so uploaded custom images stay crisp and unobstructed.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import type { Bot, BotNeedsYouSummary } from "@contracts/bot";
import type { Session } from "@contracts/session";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertCircle,
  IconCheck,
  IconChevronRight,
  IconDots,
  IconFolderPlus,
  IconPencil,
  IconPin,
  IconPinnedFilled,
  IconPlus,
  IconRobot,
  IconSettings,
  IconTrash,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  EMPTY_BOT_SESSIONS,
  EMPTY_NEEDS_YOU_SUMMARIES,
  getBotArchivedChatSessions,
  getBotChatSessions,
  useBotStore,
} from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { BotAvatarView, type BotAvatarStatus } from "./BotAvatarView.js";
import { BotCreateDialog } from "./BotCreateDialog.js";
import { BotDetailDialog } from "./BotDetailDialog.js";
import {
  BotArchivedChatsPopover,
  BotSidebarChats,
  EMPTY_SIDEBAR_ROUTINES,
  type SidebarRoutineItem,
} from "./BotSidebarChats.js";
import {
  buildBotSessionIndex,
  getBotAttentionSummaryFromIndex,
  getSessionSubtreeActivityFromIndex,
} from "./botPendingAttention.js";

const UNGROUPED_DROP_KEY = "__mcode_ungrouped__";
const FINISHED_ROUTINE_WINDOW_MS = 24 * 60 * 60 * 1000;

export const BotsSidebarSection = memo(function BotsSidebarSection() {
  const { t } = useI18n();
  const bots = useBotStore((s) => s.bots);
  const loaded = useBotStore((s) => s.loaded);
  const sectionOpen = useBotStore((s) => s.sectionOpen);
  const customGroups = useBotStore((s) => s.customGroups);
  const collapsedGroups = useBotStore((s) => s.collapsedGroups);
  const expandedBots = useBotStore((s) => s.expandedBots);
  const dismissedRoutineRuns = useBotStore((s) => s.dismissedRoutineRuns);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const needsYouSummariesByBot = useBotStore((s) => s.needsYouSummariesByBot);
  const loadBots = useBotStore((s) => s.loadBots);
  const loadBotSessions = useBotStore((s) => s.loadBotSessions);
  const toggleSectionOpen = useBotStore((s) => s.toggleSectionOpen);
  const toggleBotExpanded = useBotStore((s) => s.toggleBotExpanded);
  const setBotExpanded = useBotStore((s) => s.setBotExpanded);
  const addGroup = useBotStore((s) => s.addGroup);
  const renameGroup = useBotStore((s) => s.renameGroup);
  const deleteGroup = useBotStore((s) => s.deleteGroup);
  const toggleGroupCollapsed = useBotStore((s) => s.toggleGroupCollapsed);
  const moveBotToGroup = useBotStore((s) => s.moveBotToGroup);
  const openCreateDialog = useBotStore((s) => s.openCreateDialog);
  const openBotHomeChat = useBotStore((s) => s.openBotHomeChat);
  const openBotLastChat = useBotStore((s) => s.openBotLastChat);
  const openBotChatTab = useBotStore((s) => s.openBotChatTab);
  const startBotChat = useBotStore((s) => s.startBotChat);
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const openBotNeedsYou = useBotStore((s) => s.openBotNeedsYou);
  const setPinned = useBotStore((s) => s.setPinned);

  const projects = useSessionStore((s) => s.projects);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeWorkerOrigin = useBotStore((s) =>
    activeSessionId ? (s.workerOriginsById[activeSessionId] ?? null) : null,
  );
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const automations = useSessionStore((s) => s.automations);
  const automationsLoaded = useSessionStore((s) => s.automationsLoaded);
  const loadAutomations = useSessionStore((s) => s.loadAutomations);

  const [addingGroup, setAddingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [dragBotId, setDragBotId] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);

  const newGroupInputRef = useRef<HTMLInputElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const prefetchedBotIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!loaded) {
      void loadBots();
    }
  }, [loaded, loadBots]);

  useEffect(() => {
    if (sectionOpen && !automationsLoaded) {
      void loadAutomations();
    }
  }, [sectionOpen, automationsLoaded, loadAutomations]);

  // Hydrate each Bot's session list once so we know whether it has >= 2
  // unarchived chats (chevron visibility) and its archived chat count.
  useEffect(() => {
    if (!sectionOpen || !loaded) return;
    for (const bot of bots) {
      if (sessionsByBot[bot.id] !== undefined) continue;
      if (prefetchedBotIdsRef.current.has(bot.id)) continue;
      prefetchedBotIdsRef.current.add(bot.id);
      void loadBotSessions(bot.id);
    }
  }, [sectionOpen, loaded, bots, sessionsByBot, loadBotSessions]);

  useEffect(() => {
    if (addingGroup) newGroupInputRef.current?.focus();
  }, [addingGroup]);

  useEffect(() => {
    if (renamingGroup) {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }
  }, [renamingGroup]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const { botMetaById, totalNeedsYou, totalPendingApprovals } = useMemo(() => {
    const index = buildBotSessionIndex(sessionsByBot, orchWorkersById);
    const metaMap = new Map<
      string,
      {
        isContactActive: boolean;
        isHomeActive: boolean;
        runningWorkerCount: number;
        runningRoutines: ReadonlyArray<SidebarRoutineItem>;
        sidebarRoutines: ReadonlyArray<SidebarRoutineItem>;
        pendingApprovalCount: number;
        isAnyRunning: boolean;
        unreadCount: number;
        homeUnreadCount: number;
        botNeedsYou: number;
        needsYouSummaries: BotNeedsYouSummary[];
        avatarStatus: BotAvatarStatus;
        chatSessions: Session[];
        archivedSessions: Session[];
        homeSession: Session | null;
        hasChildChats: boolean;
      }
    >();
    const now = Date.now();
    const sidebarRoutinesByBot = new Map<string, SidebarRoutineItem[]>();
    const runningRoutinesByBot = new Map<string, SidebarRoutineItem[]>();
    for (const a of automations) {
      if (!a.botId || a.deletedAt != null) continue;
      const subtree = a.taskSessionId
        ? getSessionSubtreeActivityFromIndex(
            a.taskSessionId,
            index,
            runningBySession,
            pendingApprovals,
            pendingPlanApprovalBySession,
            pendingQuestionBySession,
          )
        : null;
      const waitingApproval = Boolean(subtree?.hasPending || a.lastStatus === "waiting-approval");
      const isRunning = Boolean(
        waitingApproval || subtree?.isRunning || a.lastStatus === "running",
      );

      let resolvedStatus: SidebarRoutineItem["status"] | null = null;
      if (waitingApproval) {
        resolvedStatus = "waiting-approval";
      } else if (isRunning) {
        resolvedStatus = "running";
      } else if (
        a.lastRunAt != null &&
        (a.lastStatus === "success" || a.lastStatus === "failed")
      ) {
        const dismissedAt = dismissedRoutineRuns[a.id] ?? 0;
        const isCurrentlyActive = Boolean(a.taskSessionId && activeSessionId === a.taskSessionId);
        const isRecent = now - a.lastRunAt < FINISHED_ROUTINE_WINDOW_MS;
        if (a.lastRunAt > dismissedAt && (isRecent || isCurrentlyActive)) {
          resolvedStatus = a.lastStatus;
        }
      }

      if (!resolvedStatus) continue;
      const entry: SidebarRoutineItem = { task: a, status: resolvedStatus };
      const allList = sidebarRoutinesByBot.get(a.botId);
      if (allList) allList.push(entry);
      else sidebarRoutinesByBot.set(a.botId, [entry]);

      if (resolvedStatus === "running" || resolvedStatus === "waiting-approval") {
        const runList = runningRoutinesByBot.get(a.botId);
        if (runList) runList.push(entry);
        else runningRoutinesByBot.set(a.botId, [entry]);
      }
    }
    const routineRank = (s: SidebarRoutineItem["status"]): number => {
      if (s === "waiting-approval") return 0;
      if (s === "running") return 1;
      if (s === "failed") return 2;
      return 3;
    };
    const sortRoutines = (list: SidebarRoutineItem[]) => {
      list.sort((a, b) => {
        const d = routineRank(a.status) - routineRank(b.status);
        if (d !== 0) return d;
        return (b.task.lastRunAt ?? b.task.updatedAt) - (a.task.lastRunAt ?? a.task.updatedAt);
      });
    };
    for (const list of sidebarRoutinesByBot.values()) sortRoutines(list);
    for (const list of runningRoutinesByBot.values()) sortRoutines(list);

    let pendingSum = 0;
    let needsSum = 0;
    for (const bot of bots) {
      const attention = getBotAttentionSummaryFromIndex(
        bot.id,
        bot.homeSessionId,
        index,
        runningBySession,
        pendingApprovals,
        pendingPlanApprovalBySession,
        pendingQuestionBySession,
      );
      const sidebarRoutines = sidebarRoutinesByBot.get(bot.id) ?? EMPTY_SIDEBAR_ROUTINES;
      const runningRoutines = runningRoutinesByBot.get(bot.id) ?? EMPTY_SIDEBAR_ROUTINES;
      const hasWaitingRoutine = runningRoutines.some((r) => r.status === "waiting-approval");
      const chatSessions = getBotChatSessions(bot, sessionsByBot[bot.id], orchWorkersById);
      const archivedSessions = getBotArchivedChatSessions(
        bot,
        sessionsByBot[bot.id],
        orchWorkersById,
      );
      const homeSession =
        chatSessions.find((cs) => cs.botRole === "home" || cs.id === bot.homeSessionId) ?? null;
      const homeSessionId = homeSession?.id ?? bot.homeSessionId ?? null;
      const hasChildChats = chatSessions.some(
        (cs) => !(cs.botRole === "home" || cs.id === bot.homeSessionId),
      );
      const ownChatIds =
        chatSessions.length > 0
          ? chatSessions.map((cs) => cs.id)
          : homeSessionId
            ? [homeSessionId]
            : [];
      const effectiveActiveId =
        activeSessionId && ownChatIds.includes(activeSessionId)
          ? activeSessionId
          : activeWorkerOrigin && ownChatIds.includes(activeWorkerOrigin)
            ? activeWorkerOrigin
            : null;
      const isContactActive = activeSessionId != null && ownChatIds.includes(activeSessionId);
      const isHomeActive = homeSessionId != null && effectiveActiveId === homeSessionId;
      const isHomeRunning = ownChatIds.some((sid) => !!runningBySession[sid]);
      const runningWorkerCount = attention.runningWorkers;
      const pendingApprovalCount =
        attention.totalPending > 0 ? attention.totalPending : hasWaitingRoutine ? 1 : 0;
      pendingSum += pendingApprovalCount;
      const isAnyRunning = isHomeRunning || runningWorkerCount > 0 || runningRoutines.length > 0;
      const unreadCount = ownChatIds.reduce((sum, sid) => sum + (unreadBySession[sid] ?? 0), 0);
      const homeUnreadCount = homeSessionId ? (unreadBySession[homeSessionId] ?? 0) : 0;
      const needsYouSummaries = needsYouSummariesByBot[bot.id] ?? EMPTY_NEEDS_YOU_SUMMARIES;
      const botNeedsYou = needsYouCounts[bot.id] ?? needsYouSummaries.length;
      needsSum += botNeedsYou;
      const avatarStatus: BotAvatarStatus =
        pendingApprovalCount > 0
          ? "approval"
          : isAnyRunning
            ? "running"
            : bot.paused
              ? "paused"
              : "online";
      metaMap.set(bot.id, {
        isContactActive,
        isHomeActive,
        runningWorkerCount,
        runningRoutines,
        sidebarRoutines,
        pendingApprovalCount,
        isAnyRunning,
        unreadCount,
        homeUnreadCount,
        botNeedsYou,
        needsYouSummaries,
        avatarStatus,
        chatSessions,
        archivedSessions,
        homeSession,
        hasChildChats,
      });
    }
    return { botMetaById: metaMap, totalNeedsYou: needsSum, totalPendingApprovals: pendingSum };
  }, [
    bots,
    sessionsByBot,
    orchWorkersById,
    activeSessionId,
    activeWorkerOrigin,
    runningBySession,
    unreadBySession,
    needsYouCounts,
    needsYouSummariesByBot,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
    automations,
    dismissedRoutineRuns,
  ]);

  const allGroups = useMemo(() => {
    const set = new Set<string>(customGroups);
    for (const b of bots) {
      if (b.folderGroup) set.add(b.folderGroup);
    }
    return Array.from(set);
  }, [customGroups, bots]);

  const describeSubtitle = (bot: Bot): string => {
    if (bot.defaultProjectId) {
      const name = projectNameById.get(bot.defaultProjectId);
      if (name) return t("bots.boundProjectTag", { name });
    }
    if (bot.description.trim()) return bot.description.trim();
    if (bot.projectScope === "all") return t("bots.allProjectsTag");
    if (bot.projectScope === "selected" && bot.allowedProjectIds.length > 0) {
      return t("bots.selectedProjectsTag", { n: bot.allowedProjectIds.length });
    }
    return t("bots.noProjectTag");
  };

  const getBotMeta = (bot: Bot) =>
    botMetaById.get(bot.id) ?? {
      isContactActive: false,
      isHomeActive: false,
      runningWorkerCount: 0,
      runningRoutines: EMPTY_SIDEBAR_ROUTINES,
      sidebarRoutines: EMPTY_SIDEBAR_ROUTINES,
      pendingApprovalCount: 0,
      isAnyRunning: false,
      unreadCount: 0,
      homeUnreadCount: 0,
      botNeedsYou: 0,
      needsYouSummaries: EMPTY_NEEDS_YOU_SUMMARIES,
      avatarStatus: (bot.paused ? "paused" : "online") as BotAvatarStatus,
      chatSessions: EMPTY_BOT_SESSIONS,
      archivedSessions: EMPTY_BOT_SESSIONS,
      homeSession: null,
      hasChildChats: false,
    };

  const formatNeedsYouTooltip = (summaries: BotNeedsYouSummary[], count: number): string => {
    if (summaries.length === 0) return t("bots.needsYouBadge", { n: count });
    const lines = summaries.slice(0, 2).map((item) => {
      const head = t("bots.needsYou.sidebarTooltipItem", { number: item.number, title: item.title });
      return item.firstQuestion ? `${head} — ${item.firstQuestion}` : head;
    });
    const remaining = Math.max(count, summaries.length) - Math.min(2, summaries.length);
    if (remaining > 0) {
      lines.push(t("bots.needsYou.sidebarTooltipMore", { n: remaining }));
    }
    return lines.join("\n");
  };

  const pinnedBots = bots.filter((b) => b.pinnedAt != null);
  const ungroupedBots = bots.filter((b) => b.pinnedAt == null && !b.folderGroup);
  const hasAnyExpandableBot = bots.some((b) => getBotMeta(b).hasChildChats);

  const commitAddGroup = () => {
    const created = addGroup(newGroupName);
    setAddingGroup(false);
    setNewGroupName("");
    if (created) {
      useToastStore.getState().push({
        kind: "info",
        title: t("bots.groups.createdToast", { name: created }),
      });
    }
  };

  const commitRenameGroup = async (oldName: string) => {
    const next = renameDraft.trim();
    setRenamingGroup(null);
    setRenameDraft("");
    if (!next || next === oldName) return;
    await renameGroup(oldName, next);
  };

  const handleDropOnGroup = async (targetKey: string) => {
    const botId = dragBotId;
    setDragBotId(null);
    setDragOverKey(null);
    if (!botId) return;
    const bot = bots.find((b) => b.id === botId);
    if (!bot) return;
    const nextGroup = targetKey === UNGROUPED_DROP_KEY ? null : targetKey;
    if (bot.pinnedAt == null && bot.folderGroup === nextGroup) return;
    await moveBotToGroup(botId, nextGroup);
    useToastStore.getState().push({
      kind: "info",
      title: t("bots.groups.movedToast", {
        name: bot.name,
        group: nextGroup ?? t("bots.groups.ungrouped"),
      }),
    });
  };

  const renderBotRow = (bot: Bot) => {
    const m = getBotMeta(bot);
    const hasChildChats = m.hasChildChats;
    const hasRunningRoutines = m.runningRoutines.length > 0;
    const hasSidebarRoutines = m.sidebarRoutines.length > 0;
    const isExpanded = Boolean(expandedBots[bot.id]);
    const showChildren = isExpanded && hasChildChats;
    const showNestedTree = showChildren || hasSidebarRoutines;
    // The Bot row itself represents the primary home chat: when expanded,
    // highlight it only when the home chat is active so a secondary child
    // doesn't double-highlight with its parent.
    const showParentHighlight = showChildren ? m.isHomeActive : m.isContactActive;
    const showParentUnreadDot = showChildren
      ? m.homeUnreadCount > 0 && !m.isHomeActive
      : m.unreadCount > 0 && !m.isContactActive;
    const firstNeedsYou = m.needsYouSummaries[0] ?? null;
    const needsYouTooltip =
      m.botNeedsYou > 0 ? formatNeedsYouTooltip(m.needsYouSummaries, m.botNeedsYou) : "";
    return (
      <div key={bot.id} className="space-y-0.5">
        <div
          draggable
          onDragStart={(e) => {
            setDragBotId(bot.id);
            e.dataTransfer.effectAllowed = "move";
          }}
          onDragEnd={() => {
            setDragBotId(null);
            setDragOverKey(null);
          }}
          className={cn(
            "group relative flex items-center gap-1 rounded-[9px] py-1.5 pl-1 pr-1.5 transition-colors",
            m.pendingApprovalCount > 0 && !showParentHighlight
              ? "bg-amber-500/[0.08] text-content hover:bg-amber-500/[0.13]"
              : m.botNeedsYou > 0 && !showParentHighlight
                ? "bg-amber-500/[0.05] text-content hover:bg-amber-500/[0.1]"
                : showParentHighlight
                  ? "bg-accent/[0.13] text-content"
                  : "text-content-muted hover:bg-surface-hover/55 hover:text-content",
          )}
        >
          {(showParentHighlight || m.pendingApprovalCount > 0 || m.botNeedsYou > 0) && (
            <span
              aria-hidden
              className={cn(
                "pointer-events-none absolute bottom-2 left-0.5 top-2 w-[2px] rounded-full",
                m.pendingApprovalCount > 0 && !showParentHighlight
                  ? "bg-amber-500"
                  : m.botNeedsYou > 0 && !showParentHighlight
                    ? "bg-amber-500/75"
                    : "bg-accent",
              )}
            />
          )}

          {hasChildChats ? (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                toggleBotExpanded(bot.id);
              }}
              aria-label={isExpanded ? t("layout.collapse") : t("layout.expand")}
              aria-expanded={isExpanded}
              className="flex h-5 w-4 shrink-0 items-center justify-center rounded text-content-subtle/75 transition-colors hover:bg-surface-hover hover:text-content"
            >
              <IconChevronRight
                size={11}
                className={cn("transition-transform", isExpanded && "rotate-90")}
              />
            </button>
          ) : hasAnyExpandableBot ? (
            <span aria-hidden className="h-5 w-4 shrink-0" />
          ) : null}

          <button
            type="button"
            onClick={() => {
              if (hasChildChats) setBotExpanded(bot.id, true);
              if (
                m.homeSession &&
                (bot.firstRunCompleted || bot.description.trim().length === 0)
              ) {
                void openBotChatTab(bot.id, m.homeSession.id);
              } else {
                void openBotHomeChat(bot.id);
              }
            }}
            title={needsYouTooltip || undefined}
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
          >
            <BotAvatarView
              avatar={bot.avatar}
              name={bot.name}
              size={28}
              radius={8}
              paused={bot.paused}
              status={m.avatarStatus}
            />

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1">
                <span
                  className={cn(
                    "truncate text-xs text-content",
                    showParentHighlight ? "font-semibold" : "font-medium",
                  )}
                >
                  {bot.name}
                </span>
                {bot.paused && (
                  <span className="shrink-0 rounded bg-surface-muted px-1 text-[9px] text-content-subtle">
                    {t("bots.paused")}
                  </span>
                )}
              </div>
              <div
                className={cn(
                  "truncate text-[10.5px]",
                  m.pendingApprovalCount > 0 || m.botNeedsYou > 0
                    ? "font-medium text-amber-500"
                    : m.runningWorkerCount > 0
                      ? "text-accent-strong"
                      : hasRunningRoutines
                        ? "text-teal-600 dark:text-teal-400"
                        : "text-content-subtle",
                )}
              >
                {m.pendingApprovalCount > 0
                  ? t("bots.approval.sidebarWaiting", { n: m.pendingApprovalCount })
                  : m.botNeedsYou > 0
                    ? firstNeedsYou
                      ? t("bots.needsYou.sidebarLine", { title: firstNeedsYou.title })
                      : t("bots.needsYou.sidebarCount", { n: m.botNeedsYou })
                    : m.runningWorkerCount > 0
                      ? t("bots.contact.workersActive", { n: m.runningWorkerCount })
                      : hasRunningRoutines
                        ? m.runningRoutines.length === 1
                          ? t("bots.routines.sidebarRunningSingle", {
                              title: m.runningRoutines[0]!.task.title,
                            })
                          : t("bots.routines.sidebarRunningMulti", {
                              n: m.runningRoutines.length,
                            })
                        : describeSubtitle(bot)}
              </div>
            </div>
          </button>

          {/* Priority badges — approval and needs-you coexist without swallowing each other */}
          {(m.pendingApprovalCount > 0 || m.botNeedsYou > 0) && (
            <div className="flex shrink-0 items-center gap-1 group-hover:hidden group-has-[[data-popup-open]]:hidden">
              {m.pendingApprovalCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setBotExpanded(bot.id, true);
                    void openBotLastChat(bot.id);
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-500 hover:bg-amber-500/30"
                  title={
                    m.botNeedsYou > 0
                      ? `${t("bots.approval.sidebarTooltip", { n: m.pendingApprovalCount })}\n${needsYouTooltip}`
                      : t("bots.approval.sidebarTooltip", { n: m.pendingApprovalCount })
                  }
                >
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" aria-hidden />
                  {m.pendingApprovalCount}
                </button>
              )}
              {m.botNeedsYou > 0 && (
                <button
                  type="button"
                  onClick={() => void openBotNeedsYou(bot.id, firstNeedsYou?.id)}
                  className={cn(
                    "inline-flex shrink-0 items-center gap-0.5 rounded-full border border-amber-500/35 bg-amber-500/15 py-0.5 text-[10px] font-semibold text-amber-500 hover:bg-amber-500/25",
                    m.pendingApprovalCount > 0 ? "px-1" : "px-1.5",
                  )}
                  title={needsYouTooltip}
                  aria-label={needsYouTooltip}
                >
                  <IconAlertCircle size={10.5} className="shrink-0" />
                  {m.pendingApprovalCount === 0 && <span>{m.botNeedsYou}</span>}
                </button>
              )}
            </div>
          )}

          {showParentUnreadDot &&
            m.botNeedsYou === 0 &&
            m.pendingApprovalCount === 0 && (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent group-hover:hidden group-has-[[data-popup-open]]:hidden" />
            )}

          {/* Hover actions: new chat + history + pin + move/more + profile/settings.
              Keep visible while a menu/popover is open (`has-[[data-popup-open]]:flex`);
              otherwise opening the modal Menu drops :hover, collapsing this container
              to `display: none` so Menu.Positioner measures a (0,0) anchor and jumps
              to the top-left corner. */}
          <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex has-[[data-popup-open]]:flex">
            <button
              type="button"
              onClick={() => {
                setBotExpanded(bot.id, true);
                void startBotChat(bot.id).catch((err) => {
                  useToastStore.getState().push({
                    kind: "error",
                    title: t("bots.tabs.createFailed", { error: (err as Error).message }),
                  });
                });
              }}
              className="flex h-5 w-5 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content"
              title={t("bots.tabs.newChat")}
              aria-label={t("bots.tabs.newChat")}
            >
              <IconPlus size={12} />
            </button>
            <BotArchivedChatsPopover
              bot={bot}
              chatSessions={m.chatSessions}
              archivedSessions={m.archivedSessions}
            />
            <button
              type="button"
              onClick={() => void setPinned(bot.id, bot.pinnedAt == null)}
              className="flex h-5 w-5 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content"
              title={bot.pinnedAt != null ? t("bots.unpin") : t("bots.pin")}
            >
              {bot.pinnedAt != null ? <IconPinnedFilled size={11} /> : <IconPin size={11} />}
            </button>
            <Menu.Root>
              <Menu.Trigger
                type="button"
                className="flex h-5 w-5 items-center justify-center rounded text-content-subtle outline-none hover:bg-surface-hover hover:text-content data-[popup-open]:bg-surface-hover data-[popup-open]:text-content"
                title={t("bots.groups.moveTo")}
              >
                <IconDots size={12} />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-50">
                  <Menu.Popup className="w-[172px] rounded-lg border border-edge/85 bg-surface-card p-1 shadow-xl outline-none">
                    <div className="px-2 py-1 text-[10px] font-semibold text-content-subtle select-none">
                      {t("bots.groups.moveTo")}
                    </div>
                    <Menu.Item
                      onClick={() => void moveBotToGroup(bot.id, null)}
                      className="flex cursor-pointer items-center justify-between rounded-md px-2 py-1 text-xs text-content outline-none hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
                    >
                      <span className="truncate">{t("bots.groups.ungrouped")}</span>
                      {!bot.folderGroup && bot.pinnedAt == null && (
                        <IconCheck size={12} className="text-accent" />
                      )}
                    </Menu.Item>
                    {allGroups.map((g) => (
                      <Menu.Item
                        key={g}
                        onClick={() => void moveBotToGroup(bot.id, g)}
                        className="flex cursor-pointer items-center justify-between rounded-md px-2 py-1 text-xs text-content outline-none hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
                      >
                        <span className="truncate">{g}</span>
                        {bot.folderGroup === g && bot.pinnedAt == null && (
                          <IconCheck size={12} className="text-accent" />
                        )}
                      </Menu.Item>
                    ))}
                    <div className="my-1 h-px bg-edge/50" />
                    <Menu.Item
                      onClick={() => openBotDetail(bot.id, "settings")}
                      className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-content outline-none hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
                    >
                      <IconSettings size={12} className="text-content-muted" />
                      <span>{t("bots.openDetail")}</span>
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </div>
        </div>

        {showNestedTree && (
          <BotSidebarChats
            bot={bot}
            activeSessionId={activeSessionId}
            showSecondaryChats={showChildren}
            sidebarRoutines={m.sidebarRoutines}
          />
        )}
      </div>
    );
  };

  const renderGroupSection = ({
    groupKey,
    title,
    items,
    isPinned = false,
    droppableKey,
    groupName,
  }: {
    groupKey: string;
    title: string;
    items: Bot[];
    isPinned?: boolean;
    droppableKey?: string;
    groupName?: string;
  }) => {
    const hasCustomGroup = Boolean(groupName);
    if (items.length === 0 && !hasCustomGroup) return null;
    const isCollapsed = Boolean(collapsedGroups[groupKey]);
    const isDragOver = droppableKey != null && dragOverKey === droppableKey;
    const gPending = items.reduce((s, b) => s + getBotMeta(b).pendingApprovalCount, 0);
    const gNeedsYou = items.reduce((s, b) => s + getBotMeta(b).botNeedsYou, 0);
    const gRunning = items.filter((b) => getBotMeta(b).isAnyRunning).length;

    return (
      <div
        key={groupKey}
        onDragOver={
          droppableKey
            ? (e) => {
                if (!dragBotId) return;
                e.preventDefault();
                if (dragOverKey !== droppableKey) setDragOverKey(droppableKey);
              }
            : undefined
        }
        onDragLeave={
          droppableKey
            ? () => {
                if (dragOverKey === droppableKey) setDragOverKey(null);
              }
            : undefined
        }
        onDrop={
          droppableKey
            ? (e) => {
                e.preventDefault();
                void handleDropOnGroup(droppableKey);
              }
            : undefined
        }
        className={cn(
          "rounded-lg transition-colors",
          isDragOver && "bg-accent/[0.08] ring-1 ring-inset ring-accent/45",
        )}
      >
        <div className="group/gh flex h-6 items-center justify-between gap-1 rounded-md px-1.5 text-content-subtle transition-colors hover:bg-surface-hover/40 hover:text-content-muted">
          {groupName && renamingGroup === groupName ? (
            <input
              ref={renameInputRef}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onBlur={() => void commitRenameGroup(groupName)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void commitRenameGroup(groupName);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setRenamingGroup(null);
                }
              }}
              className="h-5 min-w-0 flex-1 rounded border border-accent/60 bg-surface px-1.5 text-[11px] text-content outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => toggleGroupCollapsed(groupKey)}
              className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11px] font-semibold"
            >
              <IconChevronRight
                size={11}
                className={cn("shrink-0 opacity-75 transition-transform", !isCollapsed && "rotate-90")}
              />
              {isPinned && <IconPinnedFilled size={10} className="shrink-0 text-accent/85" />}
              <span className="truncate">{title}</span>
              <span className="text-[10px] font-medium tabular-nums opacity-65">{items.length}</span>
              {isCollapsed && (gPending > 0 || gNeedsYou > 0 || gRunning > 0) && (
                <span className="ml-0.5 inline-flex items-center gap-1">
                  {gPending > 0 && (
                    <span
                      className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500"
                      title={t("bots.approval.sidebarTooltip", { n: gPending })}
                    />
                  )}
                  {gNeedsYou > 0 && (
                    <span
                      className="h-1.5 w-1.5 rounded-full bg-amber-500/80 ring-1 ring-amber-500/40"
                      title={t("bots.needsYou.sidebarCount", { n: gNeedsYou })}
                    />
                  )}
                  {gRunning > 0 && <span className="h-1.5 w-1.5 rounded-full bg-accent" />}
                </span>
              )}
            </button>
          )}

          {groupName && renamingGroup !== groupName && (
            <div className="hidden shrink-0 items-center gap-0.5 group-hover/gh:flex has-[[data-popup-open]]:flex">
              <button
                type="button"
                onClick={() => openCreateDialog(groupName)}
                className="flex h-[18px] w-[18px] items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content"
                title={t("bots.groups.newInGroup")}
              >
                <IconPlus size={11} />
              </button>
              <Menu.Root>
                <Menu.Trigger
                  type="button"
                  className="flex h-[18px] w-[18px] items-center justify-center rounded text-content-subtle outline-none hover:bg-surface-hover hover:text-content data-[popup-open]:bg-surface-hover data-[popup-open]:text-content"
                >
                  <IconDots size={11} />
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-50">
                    <Menu.Popup className="w-[152px] rounded-lg border border-edge/85 bg-surface-card p-1 shadow-xl outline-none">
                      <Menu.Item
                        onClick={() => {
                          setRenameDraft(groupName);
                          setRenamingGroup(groupName);
                        }}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs text-content outline-none hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
                      >
                        <IconPencil size={12} className="text-content-muted" />
                        <span>{t("bots.groups.rename")}</span>
                      </Menu.Item>
                      <Menu.Item
                        onClick={() => void deleteGroup(groupName)}
                        className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs text-danger outline-none hover:bg-danger/10 data-[highlighted]:bg-danger/10"
                      >
                        <IconTrash size={12} />
                        <span>{t("bots.groups.dissolve")}</span>
                      </Menu.Item>
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>
            </div>
          )}
        </div>

        {!isCollapsed && (
          <div className={cn("space-y-0.5 pb-1 pt-0.5", !isPinned && "pl-1")}>
            {items.length > 0 ? (
              items.map(renderBotRow)
            ) : (
              <div className="px-2 py-1 text-[10.5px] text-content-subtle/70">
                {t("bots.groups.dropHint")}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const hasGroups = allGroups.length > 0 || pinnedBots.length > 0;

  return (
    <div className="mb-2 border-b border-edge/60 pb-2">
      {/* Section header */}
      <div className="flex items-center justify-between gap-1 px-1 py-0.5">
        <button
          type="button"
          onClick={toggleSectionOpen}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1 rounded px-0.5 py-0.5 font-medium uppercase tracking-wide [font-size:var(--rp-fs-md)]",
            "text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-content",
          )}
        >
          <IconChevronRight
            size={12}
            className={cn("shrink-0 transition-transform", sectionOpen && "rotate-90")}
          />
          <IconRobot size={12} className="shrink-0 text-accent/80" />
          <span className="truncate">
            {bots.length > 0 ? t("bots.sectionCount", { n: bots.length }) : t("bots.sectionTitle")}
          </span>
          {(totalPendingApprovals > 0 || totalNeedsYou > 0) && (
            <span
              className={cn(
                "ml-1 inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-1.5 text-[10px] font-semibold text-amber-500",
                totalPendingApprovals > 0
                  ? "ring-1 ring-amber-500/40"
                  : "border border-amber-500/35",
              )}
              title={
                totalPendingApprovals > 0 && totalNeedsYou > 0
                  ? t("bots.needsYou.sectionTooltipBoth", {
                      approvals: totalPendingApprovals,
                      needsYou: totalNeedsYou,
                    })
                  : totalPendingApprovals > 0
                    ? t("bots.approval.sidebarTooltip", { n: totalPendingApprovals })
                    : t("bots.needsYou.sidebarCount", { n: totalNeedsYou })
              }
            >
              {totalPendingApprovals > 0 ? (
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" aria-hidden />
              ) : (
                <IconAlertCircle size={10} className="shrink-0" aria-hidden />
              )}
              {totalPendingApprovals + totalNeedsYou}
            </span>
          )}
        </button>
        <div className="flex shrink-0 items-center gap-0.5">
          {bots.length > 0 && (
            <button
              type="button"
              onClick={() => setAddingGroup((v) => !v)}
              className="flex h-5 w-5 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
              title={t("bots.groups.new")}
              aria-label={t("bots.groups.new")}
            >
              <IconFolderPlus size={12.5} />
            </button>
          )}
          <button
            type="button"
            onClick={() => openCreateDialog()}
            className="flex h-5 w-5 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
            title={t("bots.newBot")}
            aria-label={t("bots.newBot")}
          >
            <IconPlus size={13} />
          </button>
        </div>
      </div>

      {sectionOpen && (
        <div className="mt-1 space-y-1.5">
          {addingGroup && (
            <div className="px-1">
              <input
                ref={newGroupInputRef}
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                placeholder={t("bots.groups.newPlaceholder")}
                maxLength={64}
                onBlur={commitAddGroup}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitAddGroup();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setAddingGroup(false);
                    setNewGroupName("");
                  }
                }}
                className="h-7 w-full rounded-lg border border-accent/60 bg-surface-card px-2 text-xs text-content outline-none"
              />
            </div>
          )}

          {bots.length === 0 ? (
            <button
              type="button"
              onClick={() => openCreateDialog()}
              className="w-full rounded-lg border border-dashed border-edge/80 px-2.5 py-2 text-left text-[11px] text-content-subtle transition-colors hover:border-accent/50 hover:bg-surface-hover/40 hover:text-content"
            >
              {t("bots.empty")}
            </button>
          ) : hasGroups ? (
            <div className="space-y-1">
              {renderGroupSection({
                groupKey: "__pinned__",
                title: t("bots.groups.pinned"),
                items: pinnedBots,
                isPinned: true,
              })}
              {allGroups.map((g) =>
                renderGroupSection({
                  groupKey: `g:${g}`,
                  title: g,
                  items: bots.filter((b) => b.pinnedAt == null && b.folderGroup === g),
                  droppableKey: g,
                  groupName: g,
                }),
              )}
              {renderGroupSection({
                groupKey: "__ungrouped__",
                title: t("bots.groups.ungrouped"),
                items: ungroupedBots,
                droppableKey: UNGROUPED_DROP_KEY,
              })}
            </div>
          ) : (
            <div className="space-y-0.5">{bots.map(renderBotRow)}</div>
          )}
        </div>
      )}

      <BotCreateDialog />
      <BotDetailDialog />
    </div>
  );
});
