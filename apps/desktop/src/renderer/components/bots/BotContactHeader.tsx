/**
 * Contact-style header bar and empty-chat welcome card for Bot sessions.
 *
 * Rendered at the top of ChatPane whenever the active session belongs to a Bot
 * contact (`session.kind === "bot"`), giving direct one-click access to the
 * contact's Items/Needs You, active Worktree Workers, Soul/Memory, and Settings.
 */
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { cn } from "@renderer/lib/cn.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconBrain,
  IconCheck,
  IconChevronDown,
  IconDots,
  IconEye,
  IconFileText,
  IconFolder,
  IconGitFork,
  IconListCheck,
  IconLoader2,
  IconPlayerStop,
  IconRotateClockwise,
  IconSettings,
  IconShieldLock,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  EMPTY_NEEDS_YOU_SUMMARIES,
  useBotStore,
} from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { BotAvatarView } from "./BotAvatarView.js";
import { BotChatTabs } from "./BotChatTabs.js";
import { BotWorkerTabs } from "./BotWorkerTabs.js";
import { useWorkerEngineLabel } from "./workerModelLabel.js";
import { BotWorktreeControls } from "./BotWorktreeStatus.js";
import { collectBotWorkerSessions, getBotAttentionSummary } from "./botPendingAttention.js";
import type { Bot } from "@contracts/bot";
import type { Project } from "@contracts/session";

function formatBotScopeLabel(
  bot: Bot,
  projects: ReadonlyArray<Project>,
  t: ReturnType<typeof useI18n>["t"],
): string {
  const boundProjectName = bot.defaultProjectId
    ? projects.find((p) => p.id === bot.defaultProjectId)?.name ?? null
    : null;
  if (boundProjectName) return t("bots.boundProjectTag", { name: boundProjectName });
  if (bot.projectScope === "all") return t("bots.allProjectsTag");
  if (bot.projectScope === "selected" && bot.allowedProjectIds.length > 0) {
    return t("bots.selectedProjectsTag", { n: bot.allowedProjectIds.length });
  }
  return t("bots.noProjectTag");
}

/** Left-wing Titlebar identity chip shown in Scheme B when a Bot session is active.
 *  Replaces ActiveProjectChip (`Logo / BotName · Scope ⌄`) and opens a switcher menu
 *  across all Bots plus a direct shortcut to this Bot's scope/settings. */
export const BotTitlebarIdentityChip = memo(function BotTitlebarIdentityChip({
  botId,
  aligned = false,
}: {
  botId: string;
  aligned?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open, popupRef);

  const bots = useBotStore((s) => s.bots);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const openBotLastChat = useBotStore((s) => s.openBotLastChat);
  const openBotDetail = useBotStore((s) => s.openBotDetail);

  const projects = useSessionStore((s) => s.projects);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);
  if (!bot) return null;

  const scopeLabel = formatBotScopeLabel(bot, projects, t);

  return (
    <>
      <span className="shrink-0 select-none text-[13px] text-content-subtle/45" aria-hidden>
        /
      </span>
      <Menu.Root open={open} onOpenChange={setOpen}>
        <Menu.Trigger
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          title={
            bot.description
              ? `${bot.name} — ${bot.description}`
              : `${bot.name} · ${scopeLabel}`
          }
          className={cn(
            "inline-flex h-[30px] items-center gap-1.5 rounded-lg border pl-1.5 pr-2 text-left transition-all focus:outline-none",
            aligned ? "min-w-0 flex-1 max-w-[220px]" : "w-[176px] shrink-0",
            open
              ? "border-edge bg-surface shadow-sm"
              : "border-edge/65 bg-surface/65 hover:border-edge hover:bg-surface hover:shadow-sm",
          )}
        >
          <BotAvatarView avatar={bot.avatar} name={bot.name} size={20} radius={6} />
          <div className="flex min-w-0 flex-1 flex-col justify-center leading-none">
            <div className="flex min-w-0 items-center gap-1">
              <span className="truncate text-[12px] font-semibold leading-[14px] text-content">
                {bot.name}
              </span>
              {bot.paused && (
                <span className="shrink-0 rounded bg-surface-muted px-1 py-0 text-[9px] leading-[13px] text-content-subtle">
                  {t("bots.paused")}
                </span>
              )}
            </div>
            <span className="mt-px truncate text-[9.5px] leading-[11px] text-content-subtle">
              {scopeLabel}
            </span>
          </div>
          <IconChevronDown
            size={12}
            className={cn(
              "shrink-0 text-content-subtle transition-transform duration-150",
              open && "rotate-180",
            )}
          />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="bottom" align="start" sideOffset={6} className="z-[60]">
            <Menu.Popup
              ref={popupRef}
              className="flex w-[264px] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl outline-none"
            >
              <div className="flex items-center justify-between border-b border-edge/70 px-3 py-2 text-[10.5px] font-medium text-content-subtle">
                <span>{t("bots.contact.switchBot")}</span>
                <span className="tabular-nums">
                  {t("bots.contact.botCount", { n: bots.length })}
                </span>
              </div>
              <div className="max-h-[min(60vh,300px)] overflow-y-auto p-1">
                {bots.map((item) => {
                  const isSelected = item.id === bot.id;
                  const itemScope = formatBotScopeLabel(item, projects, t);
                  const needsYou = needsYouCounts[item.id] ?? 0;
                  const itemAttn = getBotAttentionSummary(
                    item.id,
                    item.homeSessionId,
                    sessionsByBot,
                    orchWorkersById,
                    runningBySession,
                    pendingApprovals,
                    pendingPlanApprovalBySession,
                    pendingQuestionBySession,
                  );
                  const hasAttn = needsYou > 0 || itemAttn.totalPending > 0;
                  const isRunning = itemAttn.runningWorkers > 0 || Boolean(runningBySession[item.homeSessionId ?? ""]);
                  return (
                    <Menu.Item
                      key={item.id}
                      onClick={() => {
                        if (!isSelected) void openBotLastChat(item.id);
                      }}
                      className={cn(
                        "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs outline-none select-none",
                        "data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                        isSelected
                          ? "bg-accent/10 font-medium text-accent-strong dark:text-accent"
                          : "text-content-muted",
                      )}
                    >
                      <BotAvatarView avatar={item.avatar} name={item.name} size={22} radius={6} />
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate">{item.name}</span>
                          {item.paused && (
                            <span className="shrink-0 rounded bg-surface-muted px-1 text-[9.5px] font-normal text-content-subtle">
                              {t("bots.paused")}
                            </span>
                          )}
                        </div>
                        <div className="truncate text-[10px] font-normal text-content-subtle">
                          {itemScope}
                        </div>
                      </div>
                      {hasAttn ? (
                        <span
                          aria-hidden
                          className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-500"
                        />
                      ) : isRunning ? (
                        <IconLoader2 size={12} className="shrink-0 animate-spin text-accent" />
                      ) : null}
                      {isSelected && <IconCheck size={13} className="shrink-0 text-accent" />}
                    </Menu.Item>
                  );
                })}
              </div>
              <div className="border-t border-edge/70 p-1">
                <Menu.Item
                  onClick={() => openBotDetail(bot.id, "settings")}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-content-muted outline-none select-none data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
                >
                  <IconSettings size={13} className="shrink-0" />
                  <span className="truncate">{t("bots.detail.tabSettings")}</span>
                </Menu.Item>
              </div>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </>
  );
});

/** Right-side Bot action group (Items/Needs You, Workers, Profile/More menu).
 *  Supports both the legacy mobile `"capsule"` look and the desktop `"titlebar"`
 *  flat rounded-lg button style matching Titlebar's right utility cluster. */
export const BotToolbarActions = memo(function BotToolbarActions({
  botId,
  sessionId,
  variant = "capsule",
}: {
  botId: string;
  sessionId: string;
  variant?: "capsule" | "titlebar";
}) {
  const isTitlebar = variant === "titlebar";
  const { t } = useI18n();
  const bots = useBotStore((s) => s.bots);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const needsYouSummaries = useBotStore(
    (s) => s.needsYouSummariesByBot[botId] ?? EMPTY_NEEDS_YOU_SUMMARIES,
  );
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const openBotNeedsYou = useBotStore((s) => s.openBotNeedsYou);
  const resetBotContext = useBotStore((s) => s.resetBotContext);

  const runningBySession = useSessionStore((s) => s.runningBySession);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const hasResettableMessages = useSessionStore((s) => {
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
  const [menuOpen, setMenuOpen] = useState(false);
  const menuPopupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(menuOpen, menuPopupRef);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);
  const isSessionRunning = Boolean(runningBySession[sessionId]);
  const canStartNewTopic = !isSessionRunning && !resetting && hasResettableMessages;

  const handleNewTopic = async () => {
    if (!bot || !canStartNewTopic) return;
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

  const workers = useMemo(
    () => Array.from(collectBotWorkerSessions(botId, sessionsByBot, orchWorkersById).values()),
    [botId, sessionsByBot, orchWorkersById],
  );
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
  const runningWorkerCount = attention.runningWorkers;
  const workerApprovalCount = attention.workerPending;
  const needsYou = needsYouCounts[botId] ?? needsYouSummaries.length;
  const firstNeedsYou = needsYouSummaries[0] ?? null;

  if (!bot) return null;

  const noDragStyle = isTitlebar
    ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
    : undefined;

  return (
    <div
      className={cn(
        isTitlebar
          ? "bot-titlebar-actions inline-flex shrink-0 items-center gap-0.5"
          : "inline-flex items-center gap-0.5 rounded-full border border-edge/50 bg-surface-muted/75 p-[2px]",
      )}
    >
      <button
        type="button"
        style={noDragStyle}
        onClick={() =>
          needsYou > 0
            ? void openBotNeedsYou(bot.id, firstNeedsYou?.id)
            : openBotDetail(bot.id, "items")
        }
        title={
          needsYou > 0
            ? firstNeedsYou
              ? t("bots.needsYou.headerTooltip", { n: needsYou, title: firstNeedsYou.title })
              : t("bots.needsYouBadge", { n: needsYou })
            : t("bots.detail.tabItems")
        }
        className={cn(
          "inline-flex items-center gap-1 text-[11.5px] font-medium transition-colors",
          isTitlebar
            ? "h-[28px] rounded-[7px] border px-2"
            : "h-[22px] rounded-full px-2",
          needsYou > 0
            ? "border border-amber-500/35 bg-amber-500/15 text-amber-500 hover:bg-amber-500/25"
            : isTitlebar
              ? "border-transparent text-content-muted hover:bg-surface-hover hover:text-content"
              : "text-content-muted hover:bg-surface-card hover:text-content",
        )}
      >
        {needsYou > 0 ? (
          <IconAlertCircle size={12.5} className="shrink-0" />
        ) : (
          <IconListCheck size={13} className="shrink-0" />
        )}
        <span className={isTitlebar ? "hidden min-[1180px]:inline" : "bot-contact-hide-compact"}>
          {needsYou > 0 ? t("bots.needsYou.shortLabel") : t("bots.detail.tabItems")}
        </span>
        {needsYou > 0 && (
          <span
            className={cn(
              "inline-flex h-4 min-w-[16px] items-center justify-center bg-amber-500/25 px-1 text-[10px] font-semibold tabular-nums leading-none",
              isTitlebar ? "rounded-[5px]" : "rounded-full",
            )}
          >
            {needsYou}
          </span>
        )}
      </button>

      <button
        type="button"
        style={noDragStyle}
        onClick={() => openBotDetail(bot.id, "workers")}
        className={cn(
          "inline-flex items-center gap-1 text-[11.5px] font-medium transition-colors",
          isTitlebar
            ? "h-[28px] rounded-[7px] border px-2"
            : "h-[22px] rounded-full px-2",
          workerApprovalCount > 0
            ? isTitlebar
              ? "border-amber-500/35 bg-amber-500/15 text-amber-500 hover:bg-amber-500/25"
              : "bg-amber-500/15 text-amber-500 hover:bg-amber-500/25"
            : runningWorkerCount > 0
              ? isTitlebar
                ? "border-accent/30 bg-accent/15 text-accent-strong hover:bg-accent/25 dark:text-accent"
                : "bg-accent/15 text-accent-strong hover:bg-accent/25"
              : isTitlebar
                ? "border-transparent text-content-muted hover:bg-surface-hover hover:text-content"
                : "text-content-muted hover:bg-surface-card hover:text-content",
        )}
        title={
          workerApprovalCount > 0
            ? t("bots.approval.sidebarTooltip", { n: workerApprovalCount })
            : t("bots.detail.tabWorkers")
        }
      >
        {workerApprovalCount > 0 ? (
          <IconShieldLock size={12.5} className="shrink-0 animate-pulse" />
        ) : runningWorkerCount > 0 ? (
          <IconLoader2 size={12.5} className="shrink-0 animate-spin" />
        ) : (
          <IconGitFork size={12.5} className="shrink-0" />
        )}
        {workerApprovalCount > 0 ? (
          <span
            className={cn(
              "inline-flex h-4 min-w-[16px] items-center justify-center bg-amber-500/25 px-1 text-[10px] font-semibold tabular-nums leading-none text-amber-500",
              isTitlebar ? "rounded-[5px]" : "rounded-full",
            )}
          >
            {workerApprovalCount}
          </span>
        ) : workers.length > 0 ? (
          <span
            className={cn(
              "inline-flex h-4 min-w-[16px] items-center justify-center px-1 text-[10px] font-semibold tabular-nums leading-none",
              isTitlebar ? "rounded-[5px]" : "rounded-full",
              runningWorkerCount > 0
                ? "bg-accent/20 text-accent-strong dark:text-accent"
                : "bg-content/[0.08] text-content-subtle",
            )}
          >
            {runningWorkerCount > 0 ? `${runningWorkerCount}/${workers.length}` : workers.length}
          </span>
        ) : null}
      </button>

      {!isTitlebar && <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-edge/60" />}

      <Menu.Root open={menuOpen} onOpenChange={setMenuOpen}>
        <Menu.Trigger
          type="button"
          style={noDragStyle}
          title={t("bots.contact.moreMenu")}
          aria-label={t("bots.contact.moreMenu")}
          className={cn(
            "flex shrink-0 items-center justify-center outline-none transition-colors",
            isTitlebar
              ? "h-[28px] w-[28px] rounded-[7px] border"
              : "h-[22px] w-[22px] rounded-full",
            menuOpen
              ? isTitlebar
                ? "border-edge bg-surface text-content shadow-sm"
                : "bg-surface-card text-content"
              : isTitlebar
                ? "border-transparent text-content-muted hover:bg-surface-hover hover:text-content"
                : "text-content-muted hover:bg-surface-card hover:text-content",
          )}
        >
          <IconDots size={14} />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner side="bottom" align="end" sideOffset={8} className="z-[60]">
            <Menu.Popup
              ref={menuPopupRef}
              className={cn(
                "w-[216px] origin-top-right rounded-[10px] border border-edge/85 bg-surface-card p-1.5 shadow-2xl outline-none",
                "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                "transition-[transform,opacity] duration-100",
              )}
            >
              <div className="px-2 pb-1 pt-0.5 text-[10px] font-semibold tracking-wide text-content-subtle select-none">
                {t("bots.contact.menuSectionChat")}
              </div>
              <Menu.Item
                disabled={!canStartNewTopic}
                onClick={() => void handleNewTopic()}
                title={t("bots.contact.newTopicTitle")}
                className={cn(
                  "flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs outline-none select-none transition-colors",
                  canStartNewTopic
                    ? "cursor-pointer text-content hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
                    : "cursor-not-allowed text-content-subtle/55",
                )}
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  <IconRotateClockwise size={13} className="shrink-0 opacity-85" />
                  <span className="truncate">{t("bots.contact.newTopicMenu")}</span>
                </span>
                <span className="shrink-0 font-mono text-[10.5px] text-content-subtle">/new</span>
              </Menu.Item>

              <div className="my-1.5 h-px bg-edge/55" />

              <div className="px-2 pb-1 pt-0.5 text-[10px] font-semibold tracking-wide text-content-subtle select-none">
                {t("bots.contact.menuSectionProfile")}
              </div>
              <Menu.Item
                onClick={() => openBotDetail(bot.id, "soul")}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content outline-none select-none transition-colors hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
              >
                <span className="inline-flex items-center gap-2">
                  <IconFileText size={13} className="shrink-0 text-content-muted" />
                  <span>{t("bots.contact.soulShort")}</span>
                </span>
                <span className="font-mono text-[10px] text-content-subtle">SOUL.md</span>
              </Menu.Item>
              <Menu.Item
                onClick={() => openBotDetail(bot.id, "memory")}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content outline-none select-none transition-colors hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
              >
                <span className="inline-flex items-center gap-2">
                  <IconBrain size={13} className="shrink-0 text-content-muted" />
                  <span>{t("bots.contact.memoryShort")}</span>
                </span>
                <span className="font-mono text-[10px] text-content-subtle">MEMORY.md</span>
              </Menu.Item>
              <Menu.Item
                onClick={() => openBotDetail(bot.id, "inspect")}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content outline-none select-none transition-colors hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
              >
                <span className="inline-flex items-center gap-2">
                  <IconEye size={13} className="shrink-0 text-content-muted" />
                  <span>{t("bots.detail.tabInspect")}</span>
                </span>
              </Menu.Item>

              <div className="my-1.5 h-px bg-edge/55" />

              <Menu.Item
                onClick={() => openBotDetail(bot.id, "settings")}
                className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content outline-none select-none transition-colors hover:bg-surface-hover/70 data-[highlighted]:bg-surface-hover/70"
              >
                <IconSettings size={13} className="shrink-0 text-content-muted" />
                <span>{t("bots.detail.tabSettings")}</span>
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </div>
  );
});

/** Center Titlebar strip for Scheme B when a Bot session is active:
 *  renders regular-style Bot chat tabs (no other regular session tabs!) +
 *  mandatory window drag spacer + flat right-side Bot action controls. */
export const BotTitlebarCenter = memo(function BotTitlebarCenter({
  botId,
  sessionId,
}: {
  botId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const bots = useBotStore((s) => s.bots);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const loadBotSessions = useBotStore((s) => s.loadBotSessions);
  const openTab = useSessionStore((s) => s.openTab);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);

  useEffect(() => {
    if (useBotStore.getState().sessionsByBot[botId] === undefined) {
      void loadBotSessions(botId);
    }
  }, [botId, loadBotSessions]);

  const currentSession = useMemo(() => {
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
    const callerBot = parentSess?.botId ? bots.find((b) => b.id === parentSess.botId) ?? null : null;
    return { parentSessionId: parentId, callerBot };
  }, [currentSession, orchWorkersById, sessionsByBot, bots]);

  if (!bot) {
    return <div className="h-full min-w-[44px] flex-1" aria-hidden />;
  }

  return (
    <div className="bot-titlebar-center relative flex min-w-0 flex-1 items-center gap-1.5 self-stretch overflow-hidden">
      {delegatedParentInfo && (
        <button
          type="button"
          style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
          onClick={() => void openTab(delegatedParentInfo.parentSessionId)}
          className="bot-titlebar-leading inline-flex h-[24px] shrink-0 items-center gap-1 rounded-md border border-indigo-500/35 bg-indigo-500/10 px-2 text-[10.5px] font-medium leading-none text-indigo-400 transition-colors hover:bg-indigo-500/20"
        >
          <IconArrowLeft size={11} />
          <span>
            {t("bots.delegationHeader.backToCaller", {
              name: delegatedParentInfo.callerBot?.name ?? "Bot",
            })}
          </span>
        </button>
      )}
      <BotChatTabs bot={bot} activeSessionId={sessionId} variant="titlebar" />
      <BotWorkerTabs bot={bot} activeSessionId={sessionId} />
      <div className="h-full min-w-[44px] flex-1" aria-hidden />
      <BotToolbarActions botId={botId} sessionId={sessionId} variant="titlebar" />
    </div>
  );
});

export const BotContactHeader = memo(function BotContactHeader({
  botId,
  sessionId,
}: {
  botId: string;
  sessionId: string;
}) {
  const { t } = useI18n();
  const bots = useBotStore((s) => s.bots);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const loadBotSessions = useBotStore((s) => s.loadBotSessions);
  const openBotDetail = useBotStore((s) => s.openBotDetail);

  const projects = useSessionStore((s) => s.projects);
  const openTab = useSessionStore((s) => s.openTab);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);
  const currentSession = useMemo(() => {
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
    const callerBot = parentSess?.botId ? bots.find((b) => b.id === parentSess.botId) ?? null : null;
    return { parentSessionId: parentId, callerBot };
  }, [currentSession, orchWorkersById, sessionsByBot, bots]);

  useEffect(() => {
    if (useBotStore.getState().sessionsByBot[botId] === undefined) {
      void loadBotSessions(botId);
    }
  }, [botId, loadBotSessions]);

  if (!bot) return null;

  const scopeLabel = formatBotScopeLabel(bot, projects, t);

  return (
    <div
      className="bot-contact-hdr relative flex h-10 shrink-0 items-center border-b border-edge bg-surface px-3 transition-colors"
      style={{
        backgroundImage: `radial-gradient(280px 80px at 36px 50%, color-mix(in srgb, ${bot.avatar.color} 10%, transparent), transparent 72%)`,
      }}
    >
      <div className="bot-contact-hdr-grid w-full min-w-0">
        {/* Left: Bot identity & clickable scope */}
        <div className="flex min-w-0 items-center gap-2">
          <BotAvatarView avatar={bot.avatar} name={bot.name} size={26} radius={8} />
          <div className="bot-contact-meta flex min-w-0 flex-col justify-center">
            <div className="flex min-w-0 items-center gap-1.5 leading-[15px]">
              {delegatedParentInfo && (
                <button
                  type="button"
                  onClick={() => void openTab(delegatedParentInfo.parentSessionId)}
                  className="inline-flex h-4 shrink-0 items-center gap-1 rounded border border-indigo-500/35 bg-indigo-500/10 px-1.5 text-[10px] font-medium leading-none text-indigo-400 transition-colors hover:bg-indigo-500/20"
                >
                  <IconArrowLeft size={10} />
                  <span>
                    {t("bots.delegationHeader.backToCaller", {
                      name: delegatedParentInfo.callerBot?.name ?? "Bot",
                    })}
                  </span>
                </button>
              )}
              <span className="truncate text-[12.5px] font-semibold leading-[15px] tracking-[-0.01em] text-content">
                {bot.name}
              </span>
              {bot.paused && (
                <span className="shrink-0 rounded bg-surface-muted px-1 py-0 text-[9.5px] leading-[14px] text-content-subtle">
                  {t("bots.paused")}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => openBotDetail(bot.id, "settings")}
              title={bot.description ? `${bot.description} · ${t("bots.contact.scopeTooltip")}` : t("bots.contact.scopeTooltip")}
              className="mt-px inline-flex max-w-full items-center gap-1 self-start rounded px-0.5 text-[10px] leading-[13px] text-content-subtle transition-colors hover:text-content"
            >
              <IconFolder size={10} className="shrink-0 opacity-80" />
              <span className="truncate">{scopeLabel}</span>
            </button>
          </div>
        </div>

        {/* Center: Floating segmented pill chat tabs */}
        <div className="flex min-w-0 justify-center">
          <BotChatTabs bot={bot} activeSessionId={sessionId} />
        </div>

        {/* Right: Merged status + profile overflow capsule */}
        <div className="flex shrink-0 items-center justify-end">
          <BotToolbarActions botId={bot.id} sessionId={sessionId} variant="capsule" />
        </div>
      </div>
    </div>
  );
});

/** Slim metadata & action bar shown inside ChatPane when inspecting a Bot
 *  Worker session (`kind === "bot-worker"`). Navigation back to Bot chats now
 *  lives in the persistent 40px merged Bot titlebar (`BotChatTabs` + `BotWorkerTabs`),
 *  so this bar avoids duplicating the old `← Back to {name}` button. */
export function BotWorkerHeader({
  sessionId,
  botId,
  projectId,
  title,
  providerId,
  model,
  customModelId,
  antigravityAccountId,
  contextSnapshotModel,
  worktreePath,
}: {
  sessionId: string;
  botId: string;
  parentSessionId?: string | null;
  projectId: string;
  title: string;
  providerId?: string;
  model?: string | null;
  customModelId?: string | null;
  antigravityAccountId?: string | null;
  contextSnapshotModel?: string | null;
  worktreePath?: string | null;
}) {
  const { t } = useI18n();
  const stopWorker = useBotStore((s) => s.stopWorker);
  const closeBotWorkerTab = useBotStore((s) => s.closeBotWorkerTab);
  const isRunning = useSessionStore((s) => Boolean(s.runningBySession[sessionId]));
  const projects = useSessionStore((s) => s.projects);

  const projectName = useMemo(() => {
    if (projectId === "__mcode_bots_home__") return "SOUL.md";
    return projects.find((p) => p.id === projectId)?.name ?? projectId;
  }, [projects, projectId]);
  const engine = useWorkerEngineLabel({
    workerSessionId: sessionId,
    providerId,
    model: model && model !== "default" ? model : contextSnapshotModel,
    customModelId,
    antigravityAccountId,
  });

  const handleStop = () => {
    void stopWorker(botId, sessionId).then(() =>
      useToastStore.getState().push({ kind: "info", title: t("bots.workers.stoppedToast") }),
    );
  };

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge/70 bg-surface-card/50 px-4 py-1.5">
      <div className="flex min-w-0 items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-edge/80 bg-surface-card-well px-1.5 py-0.5 font-mono text-[9.5px] font-semibold tracking-wide text-content-subtle">
          <IconGitFork size={10.5} className="shrink-0" />
          <span>{t("bots.workerHeader.badge")}</span>
        </span>
        <span className="min-w-0 truncate text-xs font-medium text-content" title={title}>
          {title}
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-edge bg-surface-muted/60 px-2 py-0.5 text-[10px] text-content-muted">
          <IconFolder size={10} className="shrink-0" />
          <span>{projectName}</span>
        </span>
        {engine.combined && (
          <span className="shrink-0 rounded-full bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent-strong">
            {engine.combined}
          </span>
        )}
        {worktreePath ? (
          <BotWorktreeControls
            workerSessionId={sessionId}
            projectId={projectId}
            worktreePath={worktreePath}
            running={isRunning}
          />
        ) : (
          <span className="shrink-0 rounded-full border border-warning/35 bg-warning/10 px-2 py-0.5 text-[10px] font-medium text-warning">
            {t("bots.workerHeader.isolatedSession")}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isRunning && (
          <button
            type="button"
            onClick={handleStop}
            className="inline-flex h-[22px] items-center gap-1 rounded-md border border-danger/35 bg-danger/10 px-2 text-[10.5px] font-medium text-danger transition-colors hover:bg-danger/18"
          >
            <IconPlayerStop size={10} />
            <span>{t("bots.workers.stop")}</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => void closeBotWorkerTab(botId, sessionId)}
          title={t("bots.workerTabs.closeView")}
          className="inline-flex h-[22px] items-center rounded-md border border-edge/80 bg-surface px-2 text-[10.5px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          {t("bots.workerHeader.dismissView")}
        </button>
      </div>
    </div>
  );
}

export function BotContactWelcome({ botId }: { botId: string }) {
  const { t } = useI18n();
  const bots = useBotStore((s) => s.bots);
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const projects = useSessionStore((s) => s.projects);

  const bot = useMemo(() => bots.find((b) => b.id === botId) ?? null, [bots, botId]);
  const boundProjectName = useMemo(() => {
    if (!bot?.defaultProjectId) return null;
    return projects.find((p) => p.id === bot.defaultProjectId)?.name ?? null;
  }, [bot?.defaultProjectId, projects]);

  if (!bot) return null;

  return (
    <div className="flex h-full flex-col items-center justify-center px-6 text-center">
      <BotAvatarView avatar={bot.avatar} name={bot.name} size={56} radius={16} />
      <h2 className="mt-3 text-base font-semibold text-content">{bot.name}</h2>
      {bot.description && (
        <p className="mt-1 max-w-md text-xs text-content-muted">{bot.description}</p>
      )}
      <p className="mt-2 max-w-md text-xs leading-relaxed text-content-subtle">
        {boundProjectName
          ? t("bots.contact.welcomeBound", { name: bot.name, project: boundProjectName })
          : t("bots.contact.welcomeGeneric", { name: bot.name })}
      </p>
      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        <button
          type="button"
          onClick={() => openBotDetail(bot.id, "soul")}
          className="inline-flex items-center gap-1.5 rounded-md border border-edge bg-surface px-3 py-1.5 text-xs text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconFileText size={13} />
          {t("bots.detail.tabSoul")}
        </button>
        <button
          type="button"
          onClick={() => openBotDetail(bot.id, "settings")}
          className="inline-flex items-center gap-1.5 rounded-md border border-edge bg-surface px-3 py-1.5 text-xs text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconSettings size={13} />
          {t("bots.contact.configureProject")}
        </button>
      </div>
    </div>
  );
}
