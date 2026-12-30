/**
 * Lightweight inline Bot Worker timeline row rendered inside a Bot contact's
 * chat reply stream (`kind === "bot-worker"`).
 *
 * Scheme B (轻时间轴阅读流):
 *  - Completed / Interrupted / Failed: ~28px single-line borderless row that
 *    blends directly into the Bot turn flow (aligned along the 1.5px left
 *    guide line when rendered inside `.bot-worker-rail`). Clicking anywhere on
 *    the row jumps directly to the Worker's full session. On hover/focus-within,
 *    a subtle 1px border, light surface fill, and trailing `↗` affordance fade in.
 *  - Running: compact row with subtle spinner, live activity text, elapsed
 *    timer, and reachable Stop / Open actions.
 *  - Awaiting attention: keeps a soft amber tint + border and always-visible
 *    "Go approve" button so urgent blockers are never missed.
 */
import { memo, useEffect, useState } from "react";
import type { BotWorkerCardPayload } from "@contracts/runtime";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconExternalLink,
  IconFileCode,
  IconLoader2,
  IconPlayerStop,
  IconShieldLock,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { toolDisplayName } from "@renderer/lib/toolNames.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { useWorkerEngineLabel } from "./workerModelLabel.js";
import { resolveWorkerProviderId } from "./WorkerProviderBadge.js";

const MINI_PROVIDER_BG: Record<string, string> = {
  "claude-sdk": "bg-[#D97757]/[0.14]",
  "codex-sdk": "bg-[#10A37F]/[0.13]",
  "pi-sdk": "bg-[#A78BFA]/[0.14]",
  antigravity: "bg-[#3186FF]/[0.12]",
  "antigravity-acp": "bg-[#3186FF]/[0.12]",
  opencode: "bg-[#9CA3AF]/[0.13]",
  "opencode-sdk": "bg-[#9CA3AF]/[0.13]",
};

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem.toString().padStart(2, "0")}s`;
}

export const BotWorkerCard = memo(function BotWorkerCard({
  card,
  inRail = false,
}: {
  card: BotWorkerCardPayload;
  /** True when rendered inside `.bot-worker-rail` — draws the aligned status dot on the left guide line. */
  inRail?: boolean;
}) {
  const { t } = useI18n();
  const openBotWorkerTab = useBotStore((s) => s.openBotWorkerTab);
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
  const [expanded, setExpanded] = useState(false);

  const hasReport = !isRunning && !card.isInit && Boolean(card.report?.trim());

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
  const modifiedCount = card.modifiedFiles?.length ?? 0;

  const handleOpenSession = () => {
    const activeSid = useSessionStore.getState().activeSessionId;
    const originSessionId =
      activeSid && activeSid !== card.workerSessionId ? activeSid : undefined;
    void openBotWorkerTab(card.botId, card.workerSessionId, { originSessionId });
  };

  const handleStop = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await stopWorker(card.botId, card.workerSessionId);
      useToastStore.getState().push({ kind: "info", title: t("bots.workers.stoppedToast") });
    } catch {
      // ignore
    }
  };

  const resolvedProviderId = resolveWorkerProviderId(
    card.providerId,
    engine.providerLabel,
    providers,
  );
  const providerMeta = getProviderIcon(resolvedProviderId);
  const ProviderIcon = providerMeta.Icon;
  const miniBg =
    (resolvedProviderId && MINI_PROVIDER_BG[resolvedProviderId]) || "bg-surface-muted/80";

  const engineTooltip =
    engine.combined && card.model && card.model !== "default"
      ? `${card.projectName} · ${engine.providerLabel ?? ""} (${card.model})`
      : engine.combined
        ? `${card.projectName} · ${engine.combined}`
        : card.projectName;

  const openActionLabel = awaitingApproval
    ? t("bots.approval.cardGoApprove")
    : t("bots.workerCard.openSession");

  const timerTone = awaitingApproval
    ? "font-medium text-warning"
    : isRunning
      ? "font-medium text-accent-strong"
      : isFailed
        ? "text-danger"
        : "text-content-subtle opacity-80";

  const railDotTone = awaitingApproval
    ? "bg-warning animate-pulse"
    : isRunning
      ? "bg-accent"
      : isCompleted
        ? "bg-success"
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
        title={openActionLabel}
        aria-label={`${card.title} — ${openActionLabel}`}
        className={cn(
          "group/worker relative -mx-1.5 flex min-h-[28px] cursor-pointer select-none items-center justify-between gap-2 rounded-[7px] border px-[7px] py-[2px] text-xs transition-colors duration-150",
          awaitingApproval
            ? "border-warning/45 bg-warning/[0.08] hover:border-warning/65 hover:bg-warning/[0.11]"
            : isRunning
              ? "border-transparent bg-transparent hover:border-accent/40 hover:bg-accent/[0.06]"
              : isFailed
                ? "border-transparent bg-transparent hover:border-danger/40 hover:bg-danger/[0.06]"
                : "border-transparent bg-transparent hover:border-edge/70 hover:bg-surface-card/70",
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
                  ? "text-accent-strong"
                  : isCompleted
                    ? "text-success"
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

          {/* Borderless mini provider mark (16×16) */}
          <span
            className={cn(
              "inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-[4.5px]",
              miniBg,
            )}
            title={engineTooltip}
          >
            <ProviderIcon size={10.5} className={cn("shrink-0", providerMeta.color)} />
          </span>

          <span
            className={cn(
              "truncate text-[12px] font-medium transition-colors",
              awaitingApproval
                ? "text-content"
                : "text-content-muted group-hover/worker:text-content",
            )}
            title={card.title}
          >
            {card.title}
          </span>

          <span
            className="inline-flex shrink-0 items-center gap-1 text-[11px] text-content-subtle opacity-75 transition-opacity group-hover/worker:opacity-100"
            title={engineTooltip}
          >
            <span>{card.projectName}</span>
            {engine.modelLabel && (
              <>
                <span aria-hidden className="bot-card-hide-sm opacity-45">·</span>
                <span className="bot-card-hide-sm max-w-[150px] truncate font-mono text-[10.5px]">
                  {engine.modelLabel}
                </span>
              </>
            )}
          </span>

          {!card.isInit && card.executionMode === "local" && (
            <span
              className="bot-card-hide-sm shrink-0 rounded bg-warning/15 px-1 py-0.2 text-[10px] font-medium text-warning"
              title={t("bots.detail.workerModeLocalTip")}
            >
              {t("bots.detail.workerModeLocal")}
            </span>
          )}

          {card.isFollowUp && (
            <span className="bot-card-hide-sm shrink-0 text-[10px] text-accent-strong/85">
              {t("bots.workerCard.followUp")}
            </span>
          )}

          {awaitingApproval && waitingLabel ? (
            <span className="bot-card-hide-sm min-w-0 truncate text-[11px] font-medium text-warning">
              {waitingLabel}
            </span>
          ) : isRunning ? (
            <span className="bot-card-hide-sm min-w-0 truncate text-[11px] text-accent-strong/90">
              {card.liveActivity ? card.liveActivity : t("bots.workerCard.statusRunning")}
            </span>
          ) : null}

          {!isRunning && isFailed && card.errorMessage && (
            <span
              className="bot-card-hide-sm min-w-0 truncate text-[11px] text-danger/90"
              title={card.errorMessage}
            >
              {card.errorMessage}
            </span>
          )}

          {!isRunning && modifiedCount > 0 && (
            <span className="bot-card-hide-sm inline-flex shrink-0 items-center gap-0.5 text-[10.5px] text-content-subtle opacity-75 transition-opacity group-hover/worker:opacity-100">
              <IconFileCode size={11} />
              {modifiedCount}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 text-content-subtle">
          <span
            className={cn(
              "inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums transition-opacity group-hover/worker:opacity-100",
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
                : "pointer-events-none translate-x-0.5 opacity-0 group-hover/worker:pointer-events-auto group-hover/worker:translate-x-0 group-hover/worker:opacity-100 group-focus-within/worker:pointer-events-auto group-focus-within/worker:translate-x-0 group-focus-within/worker:opacity-100",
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

            {hasReport && (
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

      {expanded && hasReport && (
        <div
          className={cn(
            "mt-1 rounded-lg border border-edge/65 bg-surface-muted/45 px-2.5 py-2 text-[11.5px] leading-relaxed text-content-muted",
            inRail && "ml-1",
          )}
        >
          <div className="max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words font-sans">
            {card.report?.trim()}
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
