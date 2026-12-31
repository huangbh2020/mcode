/**
 * IM-style quote-reply bar rendered at the top of a Bot's worker-completion
 * report turn (`turnMeta.replyTo`).
 *
 * Scheme A (Origin Direct Link + Hover Preview + Jump-Back Stack):
 *  - Keeps the calm, neutral single-card visual weight of Mcode's quote bar
 *    (zero extra top bars, zero lane stripes, zero focus chrome).
 *  - Directly surfaces the user's originating requirement (`#T{seq}` +
 *    1-line original prompt excerpt) so you immediately recognize which
 *    request a report belongs to.
 *  - Hovering the quote bar opens a zero-scroll floating preview card with
 *    the user's full original prompt (portaled to `document.body`).
 *  - Clicking the bar or "↑ Origin" smoothly jumps to the original user
 *    bubble, flashes it, and records a Jump-Back return point so you can
 *    bounce right back to the report in one click.
 */
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { TurnReplyQuote } from "@contracts/runtime";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconArrowUp,
  IconCheck,
  IconClock,
  IconExternalLink,
  IconPlayerStop,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { renderBotGlyph } from "./BotCreateDialog.js";
import { WorkerProviderBadge } from "./WorkerProviderBadge.js";
import { BotWorktreeControls } from "./BotWorktreeStatus.js";
import {
  taskLaneRgb,
  type BotTaskGraph,
  type BotTaskThread,
} from "./botTaskThreadModel.js";

function formatCompactDuration(ms: number | undefined): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m${rem.toString().padStart(2, "0")}s`;
}

function formatShortClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface PreviewState {
  task: BotTaskThread;
  rect: DOMRect;
}

const PREVIEW_OPEN_DELAY_MS = 180;

export const TurnReplyQuoteBar = memo(function TurnReplyQuoteBar({
  quotes,
  onJumpToCard,
  taskGraph,
  sourceMessageId,
  onJumpToOrigin,
}: {
  quotes: readonly TurnReplyQuote[];
  onJumpToCard?: (cardMessageId: string) => void;
  taskGraph?: BotTaskGraph;
  sourceMessageId?: string;
  onJumpToOrigin?: (
    targetMessageId: string,
    meta?: { fromMessageId?: string; fromLabel?: string },
  ) => void;
}) {
  const { t } = useI18n();
  const openTab = useSessionStore((s) => s.openTab);
  const providers = useSessionStore((s) => s.providers);

  const [preview, setPreview] = useState<PreviewState | null>(null);
  const hoverTimerRef = useRef<number | null>(null);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimerRef.current !== null) {
      window.clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearHoverTimer, [clearHoverTimer]);

  const schedulePreview = useCallback(
    (task: BotTaskThread | null, el: HTMLElement) => {
      clearHoverTimer();
      if (!task || !task.originUserMessageId) {
        setPreview(null);
        return;
      }
      hoverTimerRef.current = window.setTimeout(() => {
        hoverTimerRef.current = null;
        if (!el.isConnected) return;
        setPreview({ task, rect: el.getBoundingClientRect() });
      }, PREVIEW_OPEN_DELAY_MS);
    },
    [clearHoverTimer],
  );

  const dismissPreview = useCallback(() => {
    clearHoverTimer();
    setPreview(null);
  }, [clearHoverTimer]);

  if (quotes.length === 0) return null;

  return (
    <>
      <div className="mb-1.5 flex flex-col gap-1">
        {quotes.map((q) => {
          const isCompleted = q.outcome === "completed";
          const isFailed = q.outcome === "failed";
          const duration = formatCompactDuration(q.durationMs);
          const isDelegation = q.kind === "bot-delegation";
          const targetSessionId = isDelegation ? q.delegationSessionId : q.workerSessionId;
          const task = taskGraph?.resolveQuoteTask(q) ?? null;
          const originTargetId =
            task?.originUserMessageId ?? q.originUserMessageId ?? q.cardMessageId;
          const hasUserOrigin = Boolean(task?.originUserMessageId ?? q.originUserMessageId);
          const originSnippet =
            (hasUserOrigin
              ? task?.originPromptSnippet || q.originPromptSnippet || ""
              : "") || null;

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

          const handleJump = () => {
            dismissPreview();
            if (onJumpToOrigin) {
              onJumpToOrigin(originTargetId, {
                fromMessageId: sourceMessageId,
                fromLabel: task ? `#T${task.seq} ${task.shortTitle}` : q.title,
              });
            } else if (onJumpToCard) {
              onJumpToCard(originTargetId);
            }
          };

          const canJump = Boolean(onJumpToOrigin || onJumpToCard);

          return (
            <div
              key={`${q.cardMessageId}:${targetSessionId}`}
              role={canJump ? "button" : undefined}
              tabIndex={canJump ? 0 : undefined}
              onClick={canJump ? handleJump : undefined}
              onMouseEnter={(e) => schedulePreview(task, e.currentTarget)}
              onMouseLeave={dismissPreview}
              onKeyDown={
                canJump
                  ? (e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        handleJump();
                      }
                    }
                  : undefined
              }
              title={
                canJump
                  ? hasUserOrigin
                    ? t("bots.replyQuote.locateOriginTooltip")
                    : isDelegation
                      ? t("bots.replyQuote.jumpDelegationTooltip")
                      : t("bots.replyQuote.jumpTooltip")
                  : undefined
              }
              className={cn(
                "bot-inline-card group/quote relative flex items-center justify-between gap-2.5 overflow-hidden rounded-[10px] border border-edge/50 bg-surface-card/45 py-1.5 pl-3 pr-2 text-[11px] transition-colors",
                canJump && "cursor-pointer hover:border-edge/85 hover:bg-surface-card/80",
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
                {originSnippet ? (
                  <>
                    {/* Primary line: user's originating requirement */}
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-content-subtle">
                        <IconArrowBackUp size={11.5} className="shrink-0 opacity-80" />
                        <span>{t("bots.replyQuote.originLabel")}:</span>
                      </span>
                      {task && (
                        <span
                          style={{
                            color: taskLaneRgb(task.laneIndex),
                            backgroundColor: taskLaneRgb(task.laneIndex, 0.13),
                          }}
                          className="shrink-0 rounded px-1 py-0.5 font-mono text-[9.5px] font-semibold leading-none tabular-nums"
                        >
                          #T{task.seq}
                        </span>
                      )}
                      <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-content-muted group-hover/quote:text-content">
                        “{originSnippet}”
                      </span>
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

                    {/* Quiet secondary line: Worker / Peer Bot provenance */}
                    <div className="mt-0.5 flex min-w-0 items-center gap-1.5 pl-[15px] text-[10.5px] text-content-subtle/90">
                      {isDelegation ? (
                        <span className="inline-flex shrink-0 items-center gap-1 font-medium text-content-muted">
                          <span
                            className="flex h-3.5 w-3.5 items-center justify-center rounded-full text-white"
                            style={{ backgroundColor: q.targetBotAvatar?.color || "#6366f1" }}
                          >
                            {renderBotGlyph(q.targetBotAvatar?.icon || "robot", 8)}
                          </span>
                          <span>@{q.targetBotName}</span>
                        </span>
                      ) : (
                        <WorkerProviderBadge
                          providerId={q.providerId}
                          providerName={q.providerName}
                          providers={providers}
                          status={q.outcome}
                          size={15}
                          iconSize={9}
                          title={workerMetaTitle}
                        />
                      )}
                      <span className="truncate" title={q.title}>
                        {q.title}
                      </span>
                      {!isDelegation && q.projectName && (
                        <>
                          <span aria-hidden className="bot-card-hide-sm opacity-45">·</span>
                          <span className="bot-card-hide-sm shrink-0">
                            {q.projectName}
                          </span>
                        </>
                      )}
                      {!isDelegation && q.modelLabel && (
                        <>
                          <span aria-hidden className="bot-card-hide-sm opacity-45">·</span>
                          <span className="bot-card-hide-sm max-w-[130px] truncate font-mono text-[10px]">
                            {q.modelLabel}
                          </span>
                        </>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-content-subtle">
                        <IconArrowBackUp size={11.5} className="shrink-0 opacity-80" />
                        <span>
                          {isDelegation
                            ? t("bots.replyQuote.delegationLabel")
                            : t("bots.replyQuote.label")}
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
                  </>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1 text-content-subtle">
                {!isDelegation && (
                  <WorkerQuoteWorktreeSlot
                    workerSessionId={q.workerSessionId}
                    projectId={q.projectId}
                    worktreePath={q.worktreePath}
                    worktreeState={q.worktreeState}
                    worktreeBranch={q.worktreeBranch}
                  />
                )}
                {duration && (
                  <>
                    <span
                      className={cn(
                        "bot-card-hide-sm inline-flex items-center gap-1 font-mono text-[10.5px] tabular-nums",
                        isFailed ? "text-rose-400" : "text-content-subtle",
                      )}
                    >
                      <IconClock size={11} className="shrink-0 opacity-75" />
                      {duration}
                    </span>
                    <span aria-hidden className="bot-card-hide-sm mx-0.5 h-3.5 w-px shrink-0 bg-edge/55" />
                  </>
                )}

                {canJump && hasUserOrigin && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleJump();
                    }}
                    className="inline-flex h-6 items-center gap-0.5 rounded-md px-1.5 text-[11px] font-medium text-accent-strong transition-colors hover:bg-accent/12"
                    title={t("bots.replyQuote.locateOriginTooltip")}
                  >
                    <IconArrowUp size={11.5} />
                    <span className="hidden sm:inline">{t("bots.replyQuote.locateOrigin")}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    dismissPreview();
                    void openTab(targetSessionId);
                  }}
                  className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-content-muted transition-colors hover:bg-surface-hover/70 hover:text-content"
                  title={t("bots.workerCard.openSession")}
                >
                  <IconExternalLink size={11.5} />
                  <span className="hidden md:inline">{t("bots.workerCard.openSession")}</span>
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Zero-scroll Hover Preview Card for the originating user requirement */}
      {preview &&
        typeof document !== "undefined" &&
        createPortal(<OriginHoverPreviewCard preview={preview} />, document.body)}
    </>
  );
});

function WorkerQuoteWorktreeSlot({
  workerSessionId,
  projectId,
  worktreePath,
  worktreeState,
  worktreeBranch,
}: {
  workerSessionId: string;
  projectId?: string;
  worktreePath?: string | null;
  worktreeState?: "dirty" | "unmerged" | "merged" | "missing" | null;
  worktreeBranch?: string | null;
}) {
  const cachedWorktreePath = useSessionStore(
    (s) => s.orchWorkersById[workerSessionId]?.worktreePath ?? null,
  );
  const cachedRunning = useSessionStore((s) => Boolean(s.runningBySession[workerSessionId]));
  const effectivePath = worktreePath ?? cachedWorktreePath;
  if (!effectivePath) return null;
  return (
    <BotWorktreeControls
      workerSessionId={workerSessionId}
      projectId={projectId}
      worktreePath={effectivePath}
      fallbackState={worktreeState}
      fallbackBranch={worktreeBranch}
      running={cachedRunning}
      compact
    />
  );
}

function OriginHoverPreviewCard({ preview }: { preview: PreviewState }) {
  const { t } = useI18n();
  const { task, rect } = preview;
  const laneSolid = taskLaneRgb(task.laneIndex);
  const showAbove = rect.top > 210;
  const left = Math.min(window.innerWidth - 376, Math.max(12, rect.left));
  const positionStyle: React.CSSProperties = showAbove
    ? { left, bottom: window.innerHeight - rect.top + 8 }
    : { left, top: rect.bottom + 8 };

  return (
    <div
      style={positionStyle}
      className="pointer-events-none fixed z-[90] w-[360px] max-w-[calc(100vw-24px)] rounded-xl border border-edge bg-surface-card p-3 shadow-2xl"
    >
      <div className="mb-2 flex items-center justify-between gap-2 border-b border-edge/65 pb-2 text-[11px] text-content-subtle">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            style={{
              color: laneSolid,
              backgroundColor: taskLaneRgb(task.laneIndex, 0.14),
            }}
            className="inline-flex h-[18px] shrink-0 items-center rounded px-1.5 font-mono text-[10px] font-semibold"
          >
            #T{task.seq}
          </span>
          <span className="truncate font-semibold text-content">
            {t("bots.replyQuote.previewHeader")}
          </span>
        </div>
        <span className="shrink-0 font-mono text-[10.5px] tabular-nums">
          {formatShortClock(task.originCreatedAt)}
        </span>
      </div>

      <p className="mb-2 line-clamp-6 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-content">
        {task.originPromptFull}
      </p>

      <div className="flex items-center justify-between gap-2 text-[10.5px] text-content-subtle">
        <span className="truncate">
          {[task.projectName, task.modelLabel].filter(Boolean).join(" · ") || task.title}
        </span>
        <span className="shrink-0 font-medium text-accent-strong">
          {t("bots.replyQuote.previewFooter", { n: task.reportCount })}
        </span>
      </div>
    </div>
  );
}
