/**
 * Lightweight inline peer-Bot delegation card rendered inside a caller Bot's
 * chat reply stream (`kind === "bot-delegation"`).
 *
 * Mirrors `BotWorkerCard` so the contact conversation stays visually quiet:
 *  - Running: compact single-line bar with target Bot avatar, task title,
 *    live activity (including nested Worker progress), elapsed timer, and
 *    quick "Inspect" / "Stop" buttons.
 *  - Awaiting attention: highlights in amber when the delegated Bot or any of
 *    its nested Workers/sub-delegations is blocked on approval / plan / question,
 *    with a one-click jump directly to the blocked session.
 *  - Completed: collapsed by default — click to expand the peer Bot's final
 *    markdown report inline, or click "Inspect" to open its delegated session.
 */
import { memo, useEffect, useMemo, useState } from "react";
import type { ApprovalRequestEvent, BotDelegationCardPayload } from "@contracts/runtime";
import type { Session } from "@contracts/session";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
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
}: {
  card: BotDelegationCardPayload;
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

  const handleStop = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await stopDelegation(card.botId, card.delegationSessionId);
      useToastStore.getState().push({ kind: "info", title: t("bots.delegationCard.stoppedToast") });
    } catch {
      // ignore
    }
  };

  return (
    <div
      className={cn(
        "bot-inline-card my-1.5 overflow-hidden rounded-[10px] border transition-colors",
        awaitingApproval
          ? "border-amber-500/55 bg-amber-500/[0.075]"
          : isRunning
            ? "border-indigo-500/35 bg-indigo-500/[0.045]"
            : isFailed
              ? "border-rose-500/35 bg-rose-500/[0.045]"
              : "border-edge/50 bg-surface-card/55 hover:border-edge/85 hover:bg-surface-card/85",
      )}
    >
      {/* Refined single-line pill bar */}
      <div
        role={hasExpandableBody ? "button" : undefined}
        tabIndex={hasExpandableBody ? 0 : undefined}
        onClick={hasExpandableBody ? () => setExpanded((v) => !v) : undefined}
        onKeyDown={
          hasExpandableBody
            ? (e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  setExpanded((v) => !v);
                }
              }
            : undefined
        }
        className={cn(
          "flex h-[38px] items-center justify-between gap-2.5 pl-2.5 pr-2 text-xs",
          hasExpandableBody && "cursor-pointer select-none",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {awaitingApproval ? (
            <IconShieldLock size={13} className="shrink-0 animate-pulse text-amber-500" />
          ) : isRunning ? (
            <IconLoader2 size={13} className="shrink-0 animate-spin text-indigo-400" />
          ) : isCompleted ? (
            <IconCheck size={13} className="shrink-0 text-emerald-500" />
          ) : isFailed ? (
            <IconAlertTriangle size={13} className="shrink-0 text-rose-500" />
          ) : (
            <IconPlayerStop size={12} className="shrink-0 text-amber-500" />
          )}

          <span className="truncate text-xs font-medium text-content">{card.title}</span>

          {/* Target peer Bot neutral metadata pill */}
          <span className="inline-flex h-5 shrink-0 items-center gap-1 rounded-full bg-content/[0.055] pl-1 pr-2 text-[10.5px] font-medium text-content-muted">
            <BotAvatarView
              avatar={{
                icon: avatarIcon,
                color: avatarColor,
                imageUrl: liveTargetBot?.avatar.imageUrl,
              }}
              name={targetBotName}
              size={14}
              radius={5}
            />
            <span className="max-w-[110px] truncate">@{targetBotName}</span>
          </span>

          {card.isFollowUp && (
            <span className="bot-card-hide-sm shrink-0 text-[10.5px] text-accent-strong/80">
              {t("bots.workerCard.followUp")}
            </span>
          )}

          {awaitingApproval && waitingLabel ? (
            <span className="min-w-0 truncate text-[11px] font-medium text-amber-500">
              {waitingLabel}
            </span>
          ) : isRunning ? (
            <span className="bot-card-hide-sm min-w-0 truncate text-[11px] text-indigo-400/90">
              {card.liveActivity ? card.liveActivity : t("bots.delegationCard.statusRunning")}
            </span>
          ) : null}

          {!isRunning && isFailed && card.errorMessage && (
            <span className="bot-card-hide-sm min-w-0 truncate text-[11px] text-rose-400/90">
              {card.errorMessage}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-content-subtle">
          <span className="pr-1 font-mono text-[10.5px] tabular-nums">{formatElapsed(elapsedMs)}</span>

          <span aria-hidden className="h-3.5 w-px shrink-0 bg-edge/55" />

          {hasExpandableBody && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setExpanded((v) => !v);
              }}
              className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-[11px] font-medium text-content-muted transition-colors hover:bg-surface-hover/70 hover:text-content"
            >
              <span>{expanded ? t("bots.workerCard.collapse") : t("bots.workerCard.expand")}</span>
              {expanded ? <IconChevronUp size={11.5} /> : <IconChevronDown size={11.5} />}
            </button>
          )}

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void openTab(awaitingApproval ? attentionTargetSessionId : card.delegationSessionId);
            }}
            className={cn(
              "inline-flex h-6 items-center justify-center rounded-md text-[11px] transition-colors",
              awaitingApproval
                ? "gap-1 bg-amber-500/20 px-2 font-semibold text-amber-500 hover:bg-amber-500/30"
                : "w-6 text-content-muted hover:bg-surface-hover/70 hover:text-content",
            )}
            title={awaitingApproval ? t("bots.approval.cardGoApprove") : t("bots.workerCard.openSession")}
            aria-label={awaitingApproval ? t("bots.approval.cardGoApprove") : t("bots.workerCard.openSession")}
          >
            {awaitingApproval ? (
              <>
                <IconShieldLock size={11.5} />
                <span>{t("bots.approval.cardGoApprove")}</span>
              </>
            ) : (
              <IconExternalLink size={12.5} />
            )}
          </button>

          {isRunning && (
            <button
              type="button"
              onClick={(e) => void handleStop(e)}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md text-rose-400 transition-colors hover:bg-rose-500/15"
              title={t("bots.workers.stop")}
              aria-label={t("bots.workers.stop")}
            >
              <IconPlayerStop size={11.5} />
            </button>
          )}
        </div>
      </div>

      {/* On-demand expanded peer Bot report */}
      {expanded && hasExpandableBody && (
        <div className="border-t border-edge/45 bg-surface-card-well/75">
          {card.errorMessage && (
            <div className="border-b border-rose-500/20 bg-rose-500/[0.06] px-3.5 py-2 text-xs text-rose-400">
              {card.errorMessage}
            </div>
          )}
          <div className="max-h-[420px] overflow-y-auto px-3.5 py-3 text-[12.5px]">
            {reportText ? (
              <Markdown>{reportText}</Markdown>
            ) : (
              <p className="text-xs text-content-subtle">{t("bots.delegationCard.noReport")}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
