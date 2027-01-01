/**
 * Lightweight inline peer-Bot delegation timeline row rendered inside a caller
 * Bot's chat reply stream (`kind === "bot-delegation"`).
 *
 * Aligns visually with `BotWorkerCard` (Scheme B · 轻时间轴阅读流):
 *  - ~28px borderless title-first row connected along `.bot-worker-rail` with
 *    a matching left status dot. Uses the theme `--info` (violet) semantic tone
 *    for the node dot, running spinner, and hover outline — plus a compact peer
 *    Bot avatar/`@name` pill — so delegations stay gently distinguishable from
 *    Worker rows without breaking the unified reading rhythm.
 *  - Clicking anywhere on the row opens the delegated session (or the blocked
 *    descendant session when awaiting approval). Hover/focus reveals subtle
 *    border, surface tint, and trailing `↗` / report toggle actions.
 *  - Awaiting attention: keeps a soft amber tint + border, waiting label, and
 *    always-visible "Go approve" button so urgent blockers are never missed.
 *  - Completed: collapsed by default — click the chevron to expand the peer
 *    Bot's final markdown report inline.
 */
import { memo, useEffect, useMemo, useState } from "react";
import type { ApprovalRequestEvent, BotDelegationCardPayload } from "@contracts/runtime";
import type { Session } from "@contracts/session";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconExternalLink,
  IconLoader2,
  IconPlayerStop,
  IconShieldLock,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { toolDisplayName } from "@renderer/lib/toolNames.js";
import { Markdown } from "@renderer/components/chat/Markdown.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { BotAvatarView } from "./BotAvatarView.js";
import {
  getSessionSubtreePendingAttention,
  hasAnyPendingAttention,
  type PendingPlanMap,
  type PendingQuestionMap,
} from "./botPendingAttention.js";

const EMPTY_SESSIONS_BY_BOT: Record<string, Session[]> = {};
const EMPTY_ORCH_WORKERS: Record<string, Session> = {};
const EMPTY_PENDING_APPROVALS: ApprovalRequestEvent[] = [];
const EMPTY_PENDING_PLANS: PendingPlanMap = {};
const EMPTY_PENDING_QUESTIONS: PendingQuestionMap = {};

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem.toString().padStart(2, "0")}s`;
}

export const BotDelegationCard = memo(function BotDelegationCard({
  card,
  inRail = false,
}: {
  card: BotDelegationCardPayload;
  /** True when rendered inside `.bot-worker-rail` — draws the aligned status dot on the left guide line. */
  inRail?: boolean;
}) {
  const { t } = useI18n();
  const openTab = useSessionStore((s) => s.openTab);
  const hasAnyPending = useSessionStore((s) =>
    hasAnyPendingAttention(
      s.pendingApprovals,
      s.pendingPlanApprovalBySession,
      s.pendingQuestionBySession,
    ),
  );
  // Only subscribe to heavy session maps when at least one prompt is actually
  // pending somewhere; historical cards otherwise stay completely idle across
  // `sessionsByBot` and `orchWorkersById` churn.
  const orchWorkersById = useSessionStore((s) =>
    hasAnyPending ? s.orchWorkersById : EMPTY_ORCH_WORKERS,
  );
  const pendingApprovals = useSessionStore((s) =>
    hasAnyPending ? s.pendingApprovals : EMPTY_PENDING_APPROVALS,
  );
  const pendingPlanApprovalBySession = useSessionStore((s) =>
    hasAnyPending ? s.pendingPlanApprovalBySession : EMPTY_PENDING_PLANS,
  );
  const pendingQuestionBySession = useSessionStore((s) =>
    hasAnyPending ? s.pendingQuestionBySession : EMPTY_PENDING_QUESTIONS,
  );
  const sessionsByBot = useBotStore((s) =>
    hasAnyPending ? s.sessionsByBot : EMPTY_SESSIONS_BY_BOT,
  );
  const liveTargetBot = useBotStore((s) =>
    s.bots.find((b) => b.id === card.targetBotId),
  );
  const stopDelegation = useBotStore((s) => s.stopDelegation);

  const avatarColor = liveTargetBot?.avatar.color ?? card.targetBotAvatar?.color ?? "#6366f1";
  const avatarIcon = liveTargetBot?.avatar.icon ?? card.targetBotAvatar?.icon ?? "robot";
  const targetBotName = liveTargetBot?.name ?? card.targetBotName;

  const isRunning = card.status === "running";
  const isCompleted = card.status === "completed";
  const isFailed = card.status === "failed";

  const subtreeAttention = useMemo(
    () =>
      hasAnyPending
        ? getSessionSubtreePendingAttention(
            card.delegationSessionId,
            sessionsByBot,
            orchWorkersById,
            pendingApprovals,
            pendingPlanApprovalBySession,
            pendingQuestionBySession,
          )
        : null,
    [
      hasAnyPending,
      card.delegationSessionId,
      sessionsByBot,
      orchWorkersById,
      pendingApprovals,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
    ],
  );
  const pendingAttention = subtreeAttention?.attention ?? null;
  const attentionTargetSessionId = subtreeAttention?.sessionId ?? card.delegationSessionId;
  const awaitingApproval = pendingAttention !== null;
  const waitingLabel =
    pendingAttention?.kind === "approval"
      ? t("bots.approval.cardWaitingTool", { tool: toolDisplayName(t, pendingAttention.toolName) })
      : pendingAttention?.kind === "plan"
        ? t("bots.approval.cardWaitingPlan")
        : pendingAttention?.kind === "question"
          ? t("bots.approval.cardWaitingQuestion")
          : null;

  const [now, setNow] = useState(() => Date.now());
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (!isRunning) return;
    setNow(Date.now());
    const id = window.setInterval(() => {
      if (document.hidden) return;
      setNow(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const elapsedMs = (card.finishedAt ?? now) - card.startedAt;
  const reportText = card.report?.trim() ?? "";
  const hasExpandableBody = !isRunning && (reportText.length > 0 || Boolean(card.errorMessage));

  const handleOpenSession = () => {
    void openTab(awaitingApproval ? attentionTargetSessionId : card.delegationSessionId);
  };

  const handleStop = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await stopDelegation(card.botId, card.delegationSessionId);
      useToastStore.getState().push({ kind: "info", title: t("bots.delegationCard.stoppedToast") });
    } catch {
      // ignore
    }
  };

  const openActionLabel = awaitingApproval
    ? t("bots.approval.cardGoApprove")
    : t("bots.workerCard.openSession");

  const rowTooltip = [
    card.title,
    `@${targetBotName}`,
    card.isFollowUp ? t("bots.workerCard.followUp") : null,
    awaitingApproval && waitingLabel
      ? waitingLabel
      : isRunning
        ? card.liveActivity || t("bots.delegationCard.statusRunning")
        : isFailed && card.errorMessage
          ? card.errorMessage
          : null,
    openActionLabel,
  ]
    .filter(Boolean)
    .join(" · ");

  const timerTone = awaitingApproval
    ? "font-medium text-warning"
    : isRunning
      ? "font-medium text-info"
      : isFailed
        ? "text-danger"
        : "text-content-subtle opacity-80";

  const railDotTone = awaitingApproval
    ? "bg-warning animate-pulse"
    : isRunning
      ? "bg-info"
      : isCompleted
        ? "bg-info/85"
        : isFailed
          ? "bg-danger"
          : "bg-content-subtle";

  // Keep actions immediately visible for actionable or expanded states; reveal on hover otherwise.
  const keepActionsVisible = awaitingApproval || isRunning || expanded;

  return (
    <div className={cn("bot-inline-card", !inRail && "my-0.5")}>
      <div
        role="button"
        tabIndex={0}
        onClick={handleOpenSession}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleOpenSession();
          }
        }}
        title={rowTooltip}
        aria-label={`${card.title} — ${openActionLabel}`}
        className={cn(
          "group/delegation relative -mx-1.5 flex min-h-[28px] cursor-pointer select-none items-center justify-between gap-2 rounded-[7px] border px-[7px] py-[3px] text-xs transition-colors duration-150",
          awaitingApproval
            ? "border-warning/45 bg-warning/[0.08] hover:border-warning/65 hover:bg-warning/[0.11]"
            : isRunning
              ? "border-transparent bg-transparent hover:border-info/45 hover:bg-info/[0.06]"
              : isFailed
                ? "border-transparent bg-transparent hover:border-danger/40 hover:bg-danger/[0.06]"
                : "border-transparent bg-transparent hover:border-info/35 hover:bg-info/[0.05]",
        )}
      >
        {inRail && (
          <span
            aria-hidden
            className={cn(
              "pointer-events-none absolute -left-[13px] top-1/2 h-[5px] w-[5px] -translate-y-1/2 rounded-full ring-[2.5px] ring-surface",
              railDotTone,
            )}
          />
        )}

        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {/* Compact status glyph */}
          <span
            aria-hidden
            className={cn(
              "inline-flex h-[15px] w-[15px] shrink-0 items-center justify-center",
              awaitingApproval
                ? "text-warning animate-pulse"
                : isRunning
                  ? "text-info"
                  : isCompleted
                    ? "text-info"
                    : isFailed
                      ? "text-danger"
                      : "text-content-subtle",
            )}
          >
            {awaitingApproval ? (
              <IconShieldLock size={12.5} stroke={2.3} />
            ) : isRunning ? (
              <IconLoader2 size={12} stroke={2.5} className="animate-spin" />
            ) : isCompleted ? (
              <IconCheck size={12.5} stroke={2.8} />
            ) : isFailed ? (
              <IconAlertTriangle size={12} stroke={2.4} />
            ) : (
              <IconPlayerStop size={11} />
            )}
          </span>

          {/* Compact target peer Bot avatar + @name tag */}
          <span
            className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full bg-info/[0.08] pl-[2px] pr-1.5 text-[10.5px] font-medium text-info"
            title={`@${targetBotName}`}
          >
            <BotAvatarView
              avatar={{
                icon: avatarIcon,
                color: avatarColor,
                imageUrl: liveTargetBot?.avatar.imageUrl,
              }}
              name={targetBotName}
              size={14}
              radius={4}
            />
            <span className="max-w-[96px] truncate">@{targetBotName}</span>
          </span>

          <span
            className={cn(
              "min-w-0 flex-1 line-clamp-2 break-words text-[12px] font-medium leading-[1.35] transition-colors",
              awaitingApproval
                ? "text-content"
                : "text-content-muted group-hover/delegation:text-content",
            )}
          >
            {card.title}
          </span>

          {awaitingApproval && waitingLabel && (
            <span className="bot-card-hide-sm max-w-[160px] shrink-0 truncate text-[11px] font-medium text-warning">
              {waitingLabel}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-content-subtle">
          <span
            className={cn(
              "inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums transition-opacity group-hover/delegation:opacity-100",
              timerTone,
            )}
          >
            <IconClock size={10.5} className="shrink-0 opacity-75" />
            {formatElapsed(elapsedMs)}
          </span>

          <div
            className={cn(
              "flex items-center gap-0.5 transition-[opacity,transform] duration-150",
              keepActionsVisible
                ? "translate-x-0 opacity-100"
                : "pointer-events-none translate-x-0.5 opacity-0 group-hover/delegation:pointer-events-auto group-hover/delegation:translate-x-0 group-hover/delegation:opacity-100 group-focus-within/delegation:pointer-events-auto group-focus-within/delegation:translate-x-0 group-focus-within/delegation:opacity-100",
            )}
          >
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleOpenSession();
              }}
              className={cn(
                "inline-flex h-5 items-center justify-center rounded-[5px] text-[10.5px] transition-colors",
                awaitingApproval
                  ? "gap-1 border border-warning/40 bg-warning/15 px-1.5 font-semibold text-warning hover:bg-warning/25"
                  : "w-5 text-content-muted hover:bg-surface-hover hover:text-content",
              )}
              title={openActionLabel}
              aria-label={openActionLabel}
            >
              {awaitingApproval ? (
                <>
                  <IconShieldLock size={11} />
                  <span>{openActionLabel}</span>
                </>
              ) : (
                <IconExternalLink size={12} />
              )}
            </button>

            {hasExpandableBody && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setExpanded((v) => !v);
                }}
                className="inline-flex h-5 items-center gap-0.5 rounded-[5px] px-1 text-[10.5px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                title={expanded ? t("bots.workerCard.collapse") : t("bots.workerCard.expand")}
                aria-label={expanded ? t("bots.workerCard.collapse") : t("bots.workerCard.expand")}
                aria-expanded={expanded}
              >
                <IconChevronDown
                  size={12}
                  className={cn("transition-transform duration-150", expanded && "rotate-180")}
                />
              </button>
            )}

            {isRunning && (
              <button
                type="button"
                onClick={(e) => void handleStop(e)}
                className="inline-flex h-5 w-5 items-center justify-center rounded-[5px] text-danger transition-colors hover:bg-danger/15"
                title={t("bots.workers.stop")}
                aria-label={t("bots.workers.stop")}
              >
                <IconPlayerStop size={10.5} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* On-demand expanded peer Bot report */}
      {expanded && hasExpandableBody && (
        <div
          className={cn(
            "mt-1 rounded-lg border border-edge/65 bg-surface-muted/45 px-2.5 py-2 text-[11.5px] leading-relaxed text-content-muted",
            inRail && "ml-1",
          )}
        >
          {card.errorMessage && (
            <div className="mb-2 rounded-md border border-danger/25 bg-danger/[0.06] px-2.5 py-1.5 text-[11.5px] text-danger">
              {card.errorMessage}
            </div>
          )}
          <div className="max-h-[420px] overflow-y-auto">
            {reportText ? (
              <Markdown>{reportText}</Markdown>
            ) : (
              <p className="text-xs text-content-subtle">{t("bots.delegationCard.noReport")}</p>
            )}
          </div>
          <div className="mt-1.5 flex items-center justify-end border-t border-edge/45 pt-1">
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                handleOpenSession();
              }}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            >
              <IconExternalLink size={11} />
              <span>{t("bots.workerCard.openSession")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
});
