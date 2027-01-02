/**
 * MobileBotWorkbenchScreen — full-screen, touch-first single-column Bot
 * workbench for the mobile shell (`AppMobile` `view === "bot"`).
 *
 * Mirrors the complete desktop Bot workbench surface by reusing the shared
 * panels (`BotOverviewPanel`, `BotItemsPanel`, `BotWorkersPanel`,
 * `BotRoutinesPanel`, `BotSoulPanel`, `BotMemoryPanel`, `BotChannelsPanel`,
 * `BotInspectPanel`, `BotSettingsPanel`) inside a single-column layout with:
 *  - Compact horizontal Bot switcher bar (+ quick jump to Bot chat & New Bot)
 *  - Sticky scrollable 9-tab navigation strip with live Needs-You, Worker
 *    approval/active, Routines (via `automationScope`), and Channels badges
 *  - Full `focusItemId` deep-linking into `BotItemsPanel` from topbar badges,
 *    drawer cards, `BotNeedsYouBanner`, and incoming `needs-you` toasts
 *  - Clean `onNavigateToChat` / `onOpenWorktreeFiles` callbacks so opening any
 *    session, worker, delegation, routine, or worktree file seamlessly leaves
 *    the workbench into the target mobile view.
 */
import { useEffect, useMemo, useRef, type ComponentType } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";
import { Button } from "@renderer/components/ui/index.js";
import {
  EMPTY_AUTOMATIONS,
  filterAutomationsForScope,
} from "@renderer/components/automation/automationScope.js";
import { BotAvatarView } from "@renderer/components/bots/BotAvatarView.js";
import { BotOverviewPanel } from "@renderer/components/bots/BotOverviewPanel.js";
import { BotItemsPanel } from "@renderer/components/bots/BotItemsPanel.js";
import { BotChannelsPanel } from "@renderer/components/bots/BotChannelsPanel.js";
import { BotRoutinesPanel } from "@renderer/components/bots/BotRoutinesPanel.js";
import { BotInspectPanel } from "@renderer/components/bots/BotInspectPanel.js";
import {
  BotMemoryPanel,
  BotSettingsPanel,
  BotSoulPanel,
  BotWorkersPanel,
} from "@renderer/components/bots/BotWorkbenchPanels.js";
import {
  collectBotWorkerSessions,
  getBotAttentionSummary,
  getSessionPendingAttention,
} from "@renderer/components/bots/botPendingAttention.js";
import {
  EMPTY_NEEDS_YOU_SUMMARIES,
  type BotDetailTab,
  useBotStore,
} from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import {
  IconBrain,
  IconClock,
  IconEye,
  IconFileText,
  IconGitFork,
  IconListCheck,
  IconMessage,
  IconPlugConnected,
  IconPlus,
  IconRobot,
  IconSettings,
  IconSparkles,
  type TablerIconProps,
} from "@renderer/lib/icons.js";

const WORKBENCH_TABS: ReadonlyArray<{
  id: BotDetailTab;
  labelKey: MessageId;
  Icon: ComponentType<TablerIconProps>;
}> = [
  { id: "overview", labelKey: "layout.mobile.botTabOverview", Icon: IconSparkles },
  { id: "items", labelKey: "bots.detail.tabItems", Icon: IconListCheck },
  { id: "workers", labelKey: "bots.detail.tabWorkers", Icon: IconGitFork },
  { id: "routines", labelKey: "bots.overview.routinesShort", Icon: IconClock },
  { id: "soul", labelKey: "bots.contact.soulShort", Icon: IconFileText },
  { id: "memory", labelKey: "bots.contact.memoryShort", Icon: IconBrain },
  { id: "channels", labelKey: "bots.detail.tabChannels", Icon: IconPlugConnected },
  { id: "inspect", labelKey: "bots.detail.tabInspect", Icon: IconEye },
  { id: "settings", labelKey: "bots.overview.openSettings", Icon: IconSettings },
];

export function MobileBotWorkbenchScreen({
  fallbackBotId,
  activeSessionId,
  onNavigateToChat,
  onOpenWorktreeFiles,
}: {
  /** Fallback Bot id when `botStore.activeDetailBotId` is null (e.g. active Bot chat). */
  fallbackBotId: string | null;
  activeSessionId: string | null;
  onNavigateToChat: () => void;
  onOpenWorktreeFiles: (botId: string, worktreeBucketKey: string) => void;
}) {
  const { t } = useI18n();
  const bots = useBotStore((s) => s.bots);
  const botsLoaded = useBotStore((s) => s.loaded);
  const activeDetailBotId = useBotStore((s) => s.activeDetailBotId);
  const detailTab = useBotStore((s) => s.detailTab);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const needsYouSummariesByBot = useBotStore((s) => s.needsYouSummariesByBot);
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const setDetailTab = useBotStore((s) => s.setDetailTab);
  const closeBotDetail = useBotStore((s) => s.closeBotDetail);
  const openBotLastChat = useBotStore((s) => s.openBotLastChat);
  const openCreateDialog = useBotStore((s) => s.openCreateDialog);
  const loadBots = useBotStore((s) => s.loadBots);

  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const automations = useSessionStore((s) => s.automations);
  const automationsLoaded = useSessionStore((s) => s.automationsLoaded);
  const loadAutomations = useSessionStore((s) => s.loadAutomations);

  const activeTabBtnRef = useRef<HTMLButtonElement | null>(null);

  const resolvedBotId = useMemo(() => {
    if (activeDetailBotId && bots.some((b) => b.id === activeDetailBotId)) {
      return activeDetailBotId;
    }
    if (fallbackBotId && bots.some((b) => b.id === fallbackBotId)) {
      return fallbackBotId;
    }
    return bots[0]?.id ?? null;
  }, [activeDetailBotId, fallbackBotId, bots]);

  const bot = useMemo(
    () => (resolvedBotId ? (bots.find((b) => b.id === resolvedBotId) ?? null) : null),
    [bots, resolvedBotId],
  );

  // Hydrate Bot roster & automations when entering workbench.
  useEffect(() => {
    if (!botsLoaded) void loadBots();
    if (!automationsLoaded) void loadAutomations();
  }, [botsLoaded, loadBots, automationsLoaded, loadAutomations]);

  // Keep `botStore.activeDetailBotId` synced to the displayed Bot so SSE
  // `bot:event` notifications auto-refresh items/files/sessions in place.
  useEffect(() => {
    if (!resolvedBotId) return;
    if (activeDetailBotId !== resolvedBotId) {
      openBotDetail(resolvedBotId, detailTab || "overview");
    }
  }, [resolvedBotId, activeDetailBotId, detailTab, openBotDetail]);

  // Scroll the active tab pill into view smoothly whenever `detailTab` changes.
  useEffect(() => {
    activeTabBtnRef.current?.scrollIntoView({
      behavior: "smooth",
      inline: "center",
      block: "nearest",
    });
  }, [detailTab, resolvedBotId]);

  const workerSessions = useMemo(
    () =>
      bot
        ? Array.from(collectBotWorkerSessions(bot.id, sessionsByBot, orchWorkersById).values())
        : [],
    [bot, sessionsByBot, orchWorkersById],
  );

  const workerPendingCount = useMemo(() => {
    let n = 0;
    for (const w of workerSessions) {
      const att = getSessionPendingAttention(
        w.id,
        pendingApprovals,
        pendingPlanApprovalBySession,
        pendingQuestionBySession,
      );
      if (att) n += att.count;
    }
    return n;
  }, [workerSessions, pendingApprovals, pendingPlanApprovalBySession, pendingQuestionBySession]);

  const scopedAutomations = useMemo(() => {
    if (!bot) return EMPTY_AUTOMATIONS;
    const filtered = filterAutomationsForScope(automations, { botId: bot.id });
    return filtered.length > 0 ? filtered : EMPTY_AUTOMATIONS;
  }, [automations, bot]);

  const enabledRoutinesCount = useMemo(
    () => scopedAutomations.filter((a) => a.enabled).length,
    [scopedAutomations],
  );

  // Resolve the Bot's active session id (if the currently active chat belongs to this Bot).
  const overviewSessionId = useMemo(() => {
    if (!bot) return null;
    if (activeSessionId) {
      const s =
        sessionsByBot[bot.id]?.find((x) => x.id === activeSessionId) ??
        orchWorkersById[activeSessionId];
      if (s && (s.botId === bot.id || s.id === bot.homeSessionId)) {
        return activeSessionId;
      }
    }
    return bot.homeSessionId ?? null;
  }, [bot, activeSessionId, sessionsByBot, orchWorkersById]);

  if (!bot) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 bg-surface px-6 text-center">
        <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-accent/12 text-accent">
          <IconRobot size={24} />
        </span>
        <div className="space-y-1">
          <div className="text-sm font-semibold text-content">
            {t("layout.mobile.botWorkbenchTitle")}
          </div>
          <p className="max-w-xs text-xs leading-relaxed text-content-subtle">
            {t("layout.mobile.noBotsWorkbenchHint")}
          </p>
        </div>
        <Button
          variant="primary"
          size="md"
          className="mt-1 min-h-[40px] px-4"
          onClick={() => openCreateDialog()}
        >
          <IconPlus size={15} />
          {t("bots.newBot")}
        </Button>
      </div>
    );
  }

  const needsYouSummaries = needsYouSummariesByBot[bot.id] ?? EMPTY_NEEDS_YOU_SUMMARIES;
  const needsYouCount = needsYouCounts[bot.id] ?? needsYouSummaries.length;

  const handleOpenBotChat = () => {
    closeBotDetail();
    void openBotLastChat(bot.id);
    onNavigateToChat();
  };

  const handleSwitchBot = (nextBotId: string) => {
    if (nextBotId === bot.id) return;
    openBotDetail(nextBotId, detailTab);
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface">
      {/* Top Bot Switcher & Quick Actions Bar */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-edge/80 bg-surface-muted/50 px-2.5 py-2">
        <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
          {bots.map((item) => {
            const selected = item.id === bot.id;
            const ny = needsYouCounts[item.id] ?? (needsYouSummariesByBot[item.id]?.length ?? 0);
            const att = getBotAttentionSummary(
              item.id,
              item.homeSessionId,
              sessionsByBot,
              orchWorkersById,
              runningBySession,
              pendingApprovals,
              pendingPlanApprovalBySession,
              pendingQuestionBySession,
            );
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => handleSwitchBot(item.id)}
                className={cn(
                  "relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border px-2 text-xs transition-colors active:opacity-80",
                  selected
                    ? "border-accent/55 bg-surface font-semibold text-content shadow-xs"
                    : "border-edge/70 bg-surface/55 text-content-muted",
                )}
              >
                <BotAvatarView
                  avatar={item.avatar}
                  name={item.name}
                  size={18}
                  radius={5}
                  paused={item.paused}
                />
                <span className="max-w-[96px] truncate">{item.name}</span>
                {att.totalPending > 0 && (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning" />
                )}
                {ny > 0 && (
                  <span className="inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-full bg-rose-500/18 px-1 text-[9.5px] font-bold tabular-nums leading-none text-rose-500">
                    {ny}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={handleOpenBotChat}
            title={t("layout.mobile.botOpenChat")}
            className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-edge/80 bg-surface px-2 text-[11.5px] font-medium text-content active:bg-surface-hover"
          >
            <IconMessage size={13.5} className="shrink-0 text-accent" />
            <span>{t("layout.nav.chat")}</span>
          </button>
          <button
            type="button"
            aria-label={t("bots.newBot")}
            title={t("bots.newBot")}
            onClick={() => openCreateDialog()}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent/14 text-accent-strong active:opacity-75"
          >
            <IconPlus size={15} />
          </button>
        </div>
      </div>

      {/* Sticky 9-tab horizontal navigation strip */}
      <div className="no-scrollbar flex shrink-0 flex-nowrap items-center gap-1 overflow-x-auto border-b border-edge bg-surface px-2 py-1.5">
        {WORKBENCH_TABS.map(({ id, labelKey, Icon }) => {
          const active = detailTab === id;
          const badge =
            id === "items"
              ? needsYouCount
              : id === "workers"
                ? workerPendingCount > 0
                  ? workerPendingCount
                  : workerSessions.length
                : id === "channels"
                  ? bot.channels.length
                  : id === "routines"
                    ? enabledRoutinesCount
                    : 0;
          const alertBadge =
            (id === "items" && needsYouCount > 0) ||
            (id === "workers" && workerPendingCount > 0);
          return (
            <button
              key={id}
              ref={active ? activeTabBtnRef : null}
              type="button"
              onClick={() => setDetailTab(id)}
              className={cn(
                "inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-medium transition-colors active:opacity-80",
                active
                  ? "bg-accent/15 font-semibold text-accent-strong dark:text-accent"
                  : "text-content-muted hover:bg-surface-hover/60",
              )}
            >
              <Icon size={14} className="shrink-0" />
              <span>{t(labelKey)}</span>
              {badge > 0 && (
                <span
                  className={cn(
                    "inline-flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums",
                    alertBadge
                      ? "bg-amber-500/20 text-amber-600 dark:text-amber-400"
                      : active
                        ? "bg-accent/20 text-accent-strong dark:text-accent"
                        : "bg-surface-muted text-content-subtle",
                  )}
                >
                  {badge}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Single-column touch-scrollable workbench content */}
      <div
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain",
          detailTab === "overview" ? "pb-safe-3" : "px-3 pb-safe-3 pt-3",
        )}
      >
        {detailTab === "overview" && (
          <BotOverviewPanel
            botId={bot.id}
            sessionId={overviewSessionId}
            hideOpenWorkbenchButton
            onSelectTab={(nextTab) => setDetailTab(nextTab)}
            onOpenNeedsYou={(itemId) =>
              openBotDetail(bot.id, "items", { focusItemId: itemId ?? null })
            }
            onAfterOpenSession={onNavigateToChat}
          />
        )}
        {detailTab === "items" && (
          <BotItemsPanel botId={bot.id} onAfterOpenSession={onNavigateToChat} />
        )}
        {detailTab === "workers" && (
          <BotWorkersPanel
            bot={bot}
            onAfterOpenSession={onNavigateToChat}
            onOpenWorktreeFiles={onOpenWorktreeFiles}
          />
        )}
        {detailTab === "routines" && (
          <BotRoutinesPanel bot={bot} onAfterOpenSession={onNavigateToChat} />
        )}
        {detailTab === "soul" && <BotSoulPanel bot={bot} />}
        {detailTab === "memory" && <BotMemoryPanel bot={bot} />}
        {detailTab === "channels" && (
          <BotChannelsPanel bot={bot} onAfterOpenSession={onNavigateToChat} />
        )}
        {detailTab === "inspect" && <BotInspectPanel botId={bot.id} />}
        {detailTab === "settings" && (
          <BotSettingsPanel
            bot={bot}
            mobile
            onDeleted={() => {
              const remaining = useBotStore.getState().bots;
              if (remaining.length > 0) {
                openBotDetail(remaining[0]!.id, "overview");
              } else {
                closeBotDetail();
                onNavigateToChat();
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
