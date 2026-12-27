/**
 * IM-style quote-reply bar rendered at the top of a Bot's worker-completion
 * report turn (`turnMeta.replyTo`).
 *
 * Visually aligned with `BotWorkerCard` (Scheme B · refined single-line fusion):
 *  - Left vertical accent stripe (emerald = completed, indigo = delegation,
 *    rose = failed, amber = stopped)
 *  - Header: reply arrow + authentic provider icon tile (with status corner) +
 *    Worker title + quiet dot-separated `project · model` metadata
 *  - Optional 1-line truncated preview excerpt from the worker's output
 *  - Right side: clock icon + duration + divider + "Inspect" button
 *  - Clicking the quote jumps smoothly to and flashes the original `BotWorkerCard`
 */
import { memo } from "react";
import type { TurnReplyQuote } from "@contracts/runtime";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconCheck,
  IconClock,
  IconExternalLink,
  IconPlayerStop,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { renderBotGlyph } from "./BotCreateDialog.js";
import { WorkerProviderBadge } from "./WorkerProviderBadge.js";

function formatCompactDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem.toString().padStart(2, "0")}s`;
}

export const TurnReplyQuoteBar = memo(function TurnReplyQuoteBar({
  quotes,
  onJumpToCard,
}: {
  quotes: readonly TurnReplyQuote[];
  onJumpToCard?: (cardMessageId: string) => void;
}) {
  const { t } = useI18n();
  const openTab = useSessionStore((s) => s.openTab);
  const providers = useSessionStore((s) => s.providers);

  if (quotes.length === 0) return null;

  return (
    <div className="mb-1.5 flex flex-col gap-1">
      {quotes.map((q) => {
        const isCompleted = q.outcome === "completed";
        const isFailed = q.outcome === "failed";
        const duration = formatCompactDuration(q.durationMs);
        const isDelegation = q.kind === "bot-delegation";
        const targetSessionId = isDelegation ? q.delegationSessionId : q.workerSessionId;
        const workerMetaTitle = !isDelegation
          ? [
              q.projectName,
              q.providerName && q.modelLabel
                ? `${q.providerName} · ${q.modelLabel}`
                : (q.providerName ?? q.modelLabel ?? null),
            ]
              .filter(Boolean)
              .join(" · ")
          : undefined;

        return (
          <div
            key={`${q.cardMessageId}:${targetSessionId}`}
            role={onJumpToCard ? "button" : undefined}
            tabIndex={onJumpToCard ? 0 : undefined}
            onClick={onJumpToCard ? () => onJumpToCard(q.cardMessageId) : undefined}
            onKeyDown={
              onJumpToCard
                ? (e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onJumpToCard(q.cardMessageId);
                    }
                  }
                : undefined
            }
            title={
              onJumpToCard
                ? isDelegation
                  ? t("bots.replyQuote.jumpDelegationTooltip")
                  : t("bots.replyQuote.jumpTooltip")
                : undefined
            }
            className={cn(
              "bot-inline-card group/quote relative flex items-center justify-between gap-2.5 overflow-hidden rounded-[10px] border border-edge/50 bg-surface-card/45 py-1.5 pl-3 pr-2 text-[11px] transition-colors",
              onJumpToCard && "cursor-pointer hover:border-edge/85 hover:bg-surface-card/80",
            )}
          >
            {/* Left IM-style quote accent bar */}
            <span
              aria-hidden
              className={cn(
                "absolute inset-y-1.5 left-1 w-[2.5px] rounded-full",
                isCompleted
                  ? isDelegation
                    ? "bg-indigo-500/80"
                    : "bg-emerald-500/75"
                  : isFailed
                    ? "bg-rose-500/80"
                    : "bg-amber-500/80",
              )}
            />

            <div className="min-w-0 flex-1 pl-0.5">
              <div className="flex min-w-0 items-center gap-2">
                <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-content-subtle">
                  <IconArrowBackUp size={11.5} className="shrink-0 opacity-80" />
                  <span>
                    {isDelegation ? t("bots.replyQuote.delegationLabel") : t("bots.replyQuote.label")}
                  </span>
                </span>

                {isDelegation ? (
                  <>
                    {isCompleted ? (
                      <IconCheck size={11} className="shrink-0 text-emerald-500" />
                    ) : isFailed ? (
                      <IconAlertTriangle size={11} className="shrink-0 text-rose-500" />
                    ) : (
                      <IconPlayerStop size={10} className="shrink-0 text-amber-500" />
                    )}
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-content/[0.06] py-0.5 pl-0.5 pr-1.5 text-[10px] font-medium text-content">
                      <span
                        className="flex h-3.5 w-3.5 items-center justify-center rounded-full text-white"
                        style={{ backgroundColor: q.targetBotAvatar?.color || "#6366f1" }}
                      >
                        {renderBotGlyph(q.targetBotAvatar?.icon || "robot", 8)}
                      </span>
                      <span className="max-w-[96px] truncate">@{q.targetBotName}</span>
                    </span>
                  </>
                ) : (
                  <WorkerProviderBadge
                    providerId={q.providerId}
                    providerName={q.providerName}
                    providers={providers}
                    status={q.outcome}
                    size={21}
                    iconSize={11.5}
                    title={workerMetaTitle}
                  />
                )}

                <span
                  className="truncate text-[12px] font-medium text-content-muted group-hover/quote:text-content"
                  title={q.title}
                >
                  {q.title}
                </span>

                {!isDelegation && (
                  <span
                    className="inline-flex shrink-0 items-center gap-1.5 text-[10.5px] text-content-subtle"
                    title={workerMetaTitle}
                  >
                    <span className="bot-card-hide-sm font-medium text-content-muted/85">
                      {q.projectName}
                    </span>
                    {q.modelLabel && (
                      <>
                        <span aria-hidden className="bot-card-hide-sm opacity-45">·</span>
                        <span className="bot-card-hide-sm max-w-[150px] truncate font-mono text-[10px]">
                          {q.modelLabel}
                        </span>
                      </>
                    )}
                  </span>
                )}

                {!isCompleted && (
                  <span
                    className={cn(
                      "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                      isFailed
                        ? "bg-rose-500/15 text-rose-400"
                        : "bg-amber-500/15 text-amber-400",
                    )}
                  >
                    {isFailed
                      ? t("bots.replyQuote.failed")
                      : t("bots.replyQuote.interrupted")}
                  </span>
                )}
              </div>

              {q.excerpt && (
                <p className="mt-1 truncate pl-[17px] text-[11px] leading-snug text-content-subtle/90">
                  {q.excerpt}
                </p>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5 text-content-subtle">
              {duration && (
                <>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums",
                      isFailed ? "text-rose-400" : "text-content-subtle",
                    )}
                  >
                    <IconClock size={11} className="shrink-0 opacity-75" />
                    {duration}
                  </span>
                  <span aria-hidden className="h-3.5 w-px shrink-0 bg-edge/55" />
                </>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void openTab(targetSessionId);
                }}
                className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-content-muted transition-colors hover:bg-surface-hover/70 hover:text-content"
                title={t("bots.workerCard.openSession")}
              >
                <IconExternalLink size={11.5} />
                <span className="hidden sm:inline">{t("bots.workerCard.openSession")}</span>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
});
