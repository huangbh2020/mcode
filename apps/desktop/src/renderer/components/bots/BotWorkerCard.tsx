/**
 * Lightweight inline Bot Worker disclosure bar rendered inside a Bot contact's
 * chat reply stream.
 *
 * Designed to stay visually quiet so the contact conversation remains the star:
 *  - Running: compact single-line bar with subtle spinner, live activity text,
 *    elapsed timer, and quick "Inspect" / "Stop" buttons.
 *  - Completed: compact single-line bar, COLLAPSED BY DEFAULT — users can click
 *    the bar (or "Report") to expand the Worker's markdown report inline, or
 *    click "Inspect" to open the Worker's full session (Bot prompt + tool trace
 *    + output).
 *  - Failed / Interrupted: compact bar with subtle status color and expandable
 *    error details.
 */
import { memo, useEffect, useState } from "react";
import type { BotWorkerCardPayload } from "@contracts/runtime";
import { cn } from "@renderer/lib/cn.js";
import {
  IconChevronDown,
  IconChevronUp,
  IconClock,
  IconExternalLink,
  IconFileCode,
  IconPlayerStop,
  IconShieldLock,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { toolDisplayName } from "@renderer/lib/toolNames.js";
import { Markdown } from "@renderer/components/chat/Markdown.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { useWorkerEngineLabel } from "./workerModelLabel.js";
import { WorkerProviderBadge, type WorkerBadgeStatus } from "./WorkerProviderBadge.js";

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem.toString().padStart(2, "0")}s`;
}

export const BotWorkerCard = memo(function BotWorkerCard({
  card,
}: {
  card: BotWorkerCardPayload;
}) {
  const { t } = useI18n();
  const openTab = useSessionStore((s) => s.openTab);
  const providers = useSessionStore((s) => s.providers);
  const stopWorker = useBotStore((s) => s.stopWorker);
  const engine = useWorkerEngineLabel({
    workerSessionId: card.workerSessionId,
    providerId: card.providerId,
    providerName: card.providerName,
    model: card.model,
    modelLabel: card.modelLabel,
  });

  const isRunning = card.status === "running";
  const isCompleted = card.status === "completed";
  const isFailed = card.status === "failed";
  // Narrow per-worker attention selector: returns primitive key so historical
  // completed cards don't re-render when unrelated sessions' prompts change.
  const workerApprovalTool = useSessionStore((s) => {
    for (const ap of s.pendingApprovals) {
      if (ap.sessionId === card.workerSessionId) return ap.toolName;
    }
    return null;
  });
  const hasWorkerPlan = useSessionStore((s) =>
    Boolean(s.pendingPlanApprovalBySession[card.workerSessionId]),
  );
  const hasWorkerQuestion = useSessionStore((s) =>
    Boolean(s.pendingQuestionBySession[card.workerSessionId]),
  );
  const awaitingApproval =
    workerApprovalTool !== null || hasWorkerPlan || hasWorkerQuestion;
  const waitingLabel =
    workerApprovalTool !== null
      ? t("bots.approval.cardWaitingTool", { tool: toolDisplayName(t, workerApprovalTool) })
      : hasWorkerPlan
        ? t("bots.approval.cardWaitingPlan")
        : hasWorkerQuestion
          ? t("bots.approval.cardWaitingQuestion")
          : null;

  const [now, setNow] = useState(() => Date.now());
  // Collapsed by default once finished so the Bot's conversational reply stays
  // clean and scannable; user clicks to peek at the raw Worker report.
  const [expanded, setExpanded] = useState(false);
  const projectPath = useSessionStore((s) =>
    expanded ? (s.projects.find((p) => p.id === card.projectId)?.path ?? null) : null,
  );

  useEffect(() => {
    if (!isRunning) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [isRunning]);

  const elapsedMs = (card.finishedAt ?? now) - card.startedAt;
  const reportText = card.report?.trim() ?? "";
  const hasExpandableBody = !isRunning && (reportText.length > 0 || Boolean(card.errorMessage));
  const modifiedCount = card.modifiedFiles?.length ?? 0;

  const handleStop = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await stopWorker(card.botId, card.workerSessionId);
      useToastStore.getState().push({ kind: "info", title: t("bots.workers.stoppedToast") });
    } catch {
      // ignore
    }
  };

  const badgeStatus: WorkerBadgeStatus = awaitingApproval
    ? "awaiting"
    : isRunning
      ? "running"
      : isCompleted
        ? "completed"
        : isFailed
          ? "failed"
          : "interrupted";

  const engineTooltip =
    engine.combined && card.model && card.model !== "default"
      ? `${card.projectName} · ${engine.providerLabel ?? ""} (${card.model})`
      : engine.combined
        ? `${card.projectName} · ${engine.combined}`
        : card.projectName;

  const timerTone = awaitingApproval
    ? "font-medium text-amber-500"
    : isRunning
      ? "font-medium text-accent-strong"
      : isFailed
        ? "text-rose-400"
        : "text-content-subtle";

  return (
    <div
      className={cn(
        "bot-inline-card my-1.5 overflow-hidden rounded-[10px] border transition-colors",
        awaitingApproval
          ? "border-amber-500/55 bg-amber-500/[0.08]"
          : isRunning
            ? "border-accent/40 bg-accent/[0.055]"
            : isFailed
              ? "border-rose-500/40 bg-rose-500/[0.055]"
              : "border-edge/50 bg-surface-card/55 hover:border-edge/85 hover:bg-surface-card/90",
      )}
    >
      {/* Scheme B · refined single-line fusion bar with provider icon anchor */}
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
          "flex min-h-[42px] items-center justify-between gap-2.5 py-[5px] pl-2.5 pr-2 text-xs",
          hasExpandableBody && "cursor-pointer select-none",
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <WorkerProviderBadge
            providerId={card.providerId}
            providerName={engine.providerLabel}
            providers={providers}
            status={badgeStatus}
            size={24}
            iconSize={13}
            title={engineTooltip}
          />

          <span className="truncate text-[12.5px] font-medium text-content" title={card.title}>
            {card.title}
          </span>

          <span
            className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-content-subtle"
            title={engineTooltip}
          >
            <span className="font-medium text-content-muted">{card.projectName}</span>
            {engine.modelLabel && (
              <>
                <span aria-hidden className="bot-card-hide-sm opacity-45">·</span>
                <span className="bot-card-hide-sm max-w-[160px] truncate font-mono text-[10.5px]">
                  {engine.modelLabel}
                </span>
              </>
            )}
          </span>

          {!card.isInit && card.executionMode === "local" && (
            <span
              className="bot-card-hide-sm shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-500"
              title={t("bots.detail.workerModeLocalTip")}
            >
              {t("bots.detail.workerModeLocal")}
            </span>
          )}

          {card.isFollowUp && (
            <span className="bot-card-hide-sm shrink-0 text-[10.5px] text-accent-strong/85">
              {t("bots.workerCard.followUp")}
            </span>
          )}

          {awaitingApproval && waitingLabel ? (
            <span className="bot-card-hide-sm min-w-0 truncate text-[11px] font-medium text-amber-500">
              {waitingLabel}
            </span>
          ) : isRunning ? (
            <span className="bot-card-hide-sm min-w-0 truncate text-[11px] text-accent-strong/90">
              {card.liveActivity ? card.liveActivity : t("bots.workerCard.statusRunning")}
            </span>
          ) : null}

          {!isRunning && isFailed && card.errorMessage && (
            <span className="bot-card-hide-sm min-w-0 truncate text-[11px] text-rose-400/90">
              {card.errorMessage}
            </span>
          )}

          {!isRunning && modifiedCount > 0 && (
            <span className="bot-card-hide-sm inline-flex shrink-0 items-center gap-0.5 text-[10.5px] text-content-subtle">
              <IconFileCode size={11} />
              {modifiedCount}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-content-subtle">
          <span
            className={cn(
              "inline-flex items-center gap-1 pr-1 font-mono text-[10.5px] tabular-nums",
              timerTone,
            )}
          >
            <IconClock size={11} className="shrink-0 opacity-75" />
            {formatElapsed(elapsedMs)}
          </span>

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
              void openTab(card.workerSessionId);
            }}
            className={cn(
              "inline-flex h-6 items-center justify-center rounded-md text-[11px] transition-colors",
              awaitingApproval
                ? "gap-1 border border-amber-500/30 bg-amber-500/20 px-2 font-semibold text-amber-500 hover:bg-amber-500/30"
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
              <IconPlayerStop size={11} />
            </button>
          )}
        </div>
      </div>

      {/* On-demand expanded Worker report (never open by default) */}
      {expanded && hasExpandableBody && (
        <div className="border-t border-edge/45 bg-surface-card-well/75">
          {card.errorMessage && (
            <div className="border-b border-rose-500/20 bg-rose-500/[0.06] px-3.5 py-2 text-xs text-rose-400">
              {card.errorMessage}
            </div>
          )}
          {reportText.length > 0 && (
            <div className="max-h-[420px] overflow-y-auto px-3.5 py-3 text-[var(--chat-fs-sm)]">
              <Markdown projectPath={projectPath}>{reportText}</Markdown>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
