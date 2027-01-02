/**
 * BotItemsPanel — structured deliverables & "Needs You" decision cards for a Bot.
 *
 * Groups items in action priority order:
 *  1. Needs you (amber highlight, inline answerable options + custom note → wakes Bot)
 *  2. In progress
 *  3. Waiting
 *  4. Planned
 *  5. Closed (done / cancelled / stale)
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { BotItem } from "@contracts/bot";
import { Button, Input } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertCircle,
  IconCheck,
  IconClock,
  IconGitFork,
  IconLink,
  IconMessageChatbot,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";
import { api, isWebTransport } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { EMPTY_BOT_ITEMS, useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { formatFullTime } from "@renderer/lib/time.js";

function NeedsYouCard({
  botId,
  item,
  isFocused = false,
  onFocusedHandled,
  onOpenSession,
}: {
  botId: string;
  item: BotItem;
  isFocused?: boolean;
  onFocusedHandled?: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const answerItem = useBotStore((s) => s.answerItem);
  const setItemStatus = useBotStore((s) => s.setItemStatus);
  const cardRef = useRef<HTMLDivElement>(null);
  const noteInputRef = useRef<HTMLInputElement>(null);
  const [highlighted, setHighlighted] = useState(false);
  const [selected, setSelected] = useState<Record<string, string | string[]>>(() => {
    const init: Record<string, string | string[]> = {};
    for (const ask of item.question?.asks ?? []) {
      if (ask.recommended && ask.options[ask.recommended - 1]) {
        init[ask.question] = ask.multi
          ? [ask.options[ask.recommended - 1]!]
          : ask.options[ask.recommended - 1]!;
      }
    }
    return init;
  });
  const [customNote, setCustomNote] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!isFocused) return;
    setHighlighted(true);
    cardRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
    const focusTimer = setTimeout(() => {
      noteInputRef.current?.focus({ preventScroll: true });
    }, 80);
    const fadeTimer = setTimeout(() => {
      setHighlighted(false);
    }, 2200);
    onFocusedHandled?.();
    return () => {
      clearTimeout(focusTimer);
      clearTimeout(fadeTimer);
    };
  }, [isFocused, onFocusedHandled]);

  const toggleOption = (question: string, option: string, multi?: boolean) => {
    setSelected((cur) => {
      if (!multi) {
        return { ...cur, [question]: option };
      }
      const prev = Array.isArray(cur[question]) ? (cur[question] as string[]) : [];
      const next = prev.includes(option) ? prev.filter((o) => o !== option) : [...prev, option];
      return { ...cur, [question]: next };
    });
  };

  const handleSubmit = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await answerItem(botId, item.id, selected, customNote.trim() || undefined);
      useToastStore.getState().push({ kind: "info", title: t("bots.items.answeredToast") });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.detail.saveFailedToast", { error: (err as Error).message }),
      });
    } finally {
      setSubmitting(false);
    }
  };

  const latestComment = item.comments[item.comments.length - 1];

  return (
    <div
      ref={cardRef}
      className={cn(
        "rounded-lg border p-3 space-y-2.5 transition-[box-shadow,background-color,border-color] duration-300",
        highlighted
          ? "border-amber-500/80 bg-amber-500/[0.11] ring-2 ring-amber-500/50"
          : "border-amber-500/40 bg-amber-500/5",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <IconAlertCircle size={14} className="shrink-0 text-amber-500" />
            <span className="font-mono text-[11px] text-amber-500">#{item.number}</span>
            <span className="truncate text-xs font-semibold text-content">{item.title}</span>
          </div>
          {latestComment && (
            <p className="mt-1 whitespace-pre-wrap text-xs text-content-muted">{latestComment.text}</p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onOpenSession(item.sourceSessionId)}
            className="flex h-8 w-8 items-center justify-center rounded text-[11px] text-content-subtle hover:bg-surface-hover hover:text-content sm:h-auto sm:w-auto sm:px-1.5 sm:py-0.5"
            title={t("bots.items.openChat")}
          >
            <IconMessageChatbot size={14} />
          </button>
          <button
            type="button"
            onClick={() => void setItemStatus(botId, item.id, "done")}
            className="flex h-8 w-8 items-center justify-center rounded text-[11px] text-content-subtle hover:bg-surface-hover hover:text-content sm:h-auto sm:w-auto sm:px-1.5 sm:py-0.5"
            title={t("bots.items.markDone")}
          >
            <IconCheck size={14} />
          </button>
        </div>
      </div>

      {/* Structured questions */}
      {item.question?.asks.map((ask) => {
        const curVal = selected[ask.question];
        return (
          <div key={ask.question} className="space-y-1.5 rounded-md border border-edge/70 bg-surface p-2.5">
            <div className="text-xs font-medium text-content">{ask.question}</div>
            {ask.options.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {ask.options.map((opt, idx) => {
                  const isChosen = Array.isArray(curVal) ? curVal.includes(opt) : curVal === opt;
                  const isRec = ask.recommended === idx + 1;
                  return (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => toggleOption(ask.question, opt, ask.multi)}
                      className={cn(
                        "inline-flex min-h-[34px] items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs transition-colors sm:min-h-0 sm:px-2 sm:py-1 sm:text-[11px]",
                        isChosen
                          ? "border-accent bg-accent/15 font-medium text-accent"
                          : "border-edge bg-surface-muted/40 text-content-muted hover:text-content",
                      )}
                    >
                      <span>{opt}</span>
                      {isRec && (
                        <span className="rounded bg-accent/20 px-1 text-[9px] text-accent">
                          {t("bots.items.recommended")}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <Input
          ref={noteInputRef}
          value={customNote}
          onChange={(e) => setCustomNote(e.target.value)}
          placeholder={t("bots.items.customAnswerPlaceholder")}
          className="h-10 flex-1 text-base sm:h-8 sm:text-xs"
        />
        <Button
          variant="primary"
          size="md"
          className="min-h-[38px] w-full sm:min-h-0 sm:w-auto"
          disabled={submitting}
          onClick={() => void handleSubmit()}
        >
          {t("bots.items.submitAnswer")}
        </Button>
      </div>
    </div>
  );
}

function StandardItemCard({
  botId,
  item,
  onOpenSession,
}: {
  botId: string;
  item: BotItem;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const setItemStatus = useBotStore((s) => s.setItemStatus);
  const deleteItem = useBotStore((s) => s.deleteItem);
  const isClosed = item.status === "done" || item.status === "cancelled";

  return (
    <div className="rounded-md border border-edge bg-surface-muted/30 p-2.5 space-y-1.5">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-[11px] text-content-subtle">#{item.number}</span>
            <span className={cn("truncate text-xs font-medium", isClosed ? "line-through text-content-subtle" : "text-content")}>
              {item.title}
            </span>
          </div>
          {item.doneMeans && (
            <div className="mt-0.5 text-[11px] text-content-subtle">
              <span className="font-medium">{t("bots.items.doneMeans")}:</span> {item.doneMeans}
            </div>
          )}
          {item.status === "waiting" && item.waitNote && (
            <div className="mt-0.5 flex items-center gap-1 text-[11px] text-sky-400">
              <IconClock size={11} />
              <span>
                {t("bots.items.waitingReason")}: {item.waitNote}
              </span>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onOpenSession(item.sourceSessionId)}
            className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-content"
            title={t("bots.items.openChat")}
          >
            <IconMessageChatbot size={12} />
          </button>
          {!isClosed ? (
            <>
              <button
                type="button"
                onClick={() => void setItemStatus(botId, item.id, "done")}
                className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-emerald-500"
                title={t("bots.items.markDone")}
              >
                <IconCheck size={12} />
              </button>
              <button
                type="button"
                onClick={() => void setItemStatus(botId, item.id, "cancelled")}
                className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-danger"
                title={t("bots.items.markCancelled")}
              >
                <IconX size={12} />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => void setItemStatus(botId, item.id, "in_progress")}
                className="rounded px-1.5 py-0.5 text-[10px] text-content-subtle hover:bg-surface-hover hover:text-content"
              >
                {t("bots.items.reopen")}
              </button>
              <button
                type="button"
                onClick={() => void deleteItem(botId, item.id)}
                className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-danger"
              >
                <IconTrash size={12} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Links (Workers, Delegations, PRs, URLs, Files) */}
      {item.links.length > 0 && (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {item.links.map((link) => {
            if (link.kind === "worker") {
              return (
                <button
                  key={`${link.kind}:${link.ref}`}
                  type="button"
                  onClick={() => onOpenSession(link.ref)}
                  className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-400 hover:bg-emerald-500/20"
                >
                  <IconGitFork size={10} />
                  <span>{link.label || t("bots.items.openWorker")}</span>
                </button>
              );
            }
            if (link.kind === "delegation") {
              return (
                <button
                  key={`${link.kind}:${link.ref}`}
                  type="button"
                  onClick={() => onOpenSession(link.ref)}
                  title={t("bots.items.openDelegation")}
                  className="inline-flex items-center gap-1 rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] text-indigo-400 hover:bg-indigo-500/20"
                >
                  <IconMessageChatbot size={10} />
                  <span className="max-w-[200px] truncate">{link.label || t("bots.items.openDelegation")}</span>
                </button>
              );
            }
            if ((link.kind === "pr" || link.kind === "url") && /^https?:\/\//i.test(link.ref)) {
              return (
                <button
                  key={`${link.kind}:${link.ref}`}
                  type="button"
                  onClick={() => {
                    if (isWebTransport) {
                      window.open(link.ref, "_blank", "noopener,noreferrer");
                    } else {
                      void api.browser.openExternal({ url: link.ref });
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-400 hover:bg-sky-500/20"
                >
                  <IconLink size={10} />
                  <span className="max-w-[200px] truncate">{link.label || link.ref}</span>
                </button>
              );
            }
            if (link.kind === "file") {
              return (
                <button
                  key={`${link.kind}:${link.ref}`}
                  type="button"
                  onClick={() => {
                    if (isWebTransport) {
                      const fileName = link.label || link.ref.split(/[\\/]/).pop() || link.ref;
                      useSessionStore.getState().openMobileViewer({
                        kind: "file",
                        name: fileName,
                        path: link.ref,
                      });
                    } else {
                      void api.shell.openPath({ path: link.ref });
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded border border-edge bg-surface px-1.5 py-0.5 text-[10px] text-content-muted hover:bg-surface-hover hover:text-content"
                >
                  <IconLink size={10} />
                  <span className="max-w-[200px] truncate">{link.label || link.ref}</span>
                </button>
              );
            }
            return (
              <span
                key={`${link.kind}:${link.ref}`}
                className="inline-flex items-center gap-1 rounded border border-edge bg-surface px-1.5 py-0.5 text-[10px] text-content-muted"
              >
                <IconLink size={10} />
                <span className="max-w-[200px] truncate">{link.label || link.ref}</span>
              </span>
            );
          })}
        </div>
      )}

      {item.comments.length > 0 && (
        <div className="border-t border-edge/50 pt-1 text-[11px] text-content-subtle">
          <span className="truncate">{item.comments[item.comments.length - 1]!.text}</span>
          <span className="ml-2 text-[10px] opacity-70">
            {formatFullTime(item.comments[item.comments.length - 1]!.createdAt)}
          </span>
        </div>
      )}
    </div>
  );
}

export function BotItemsPanel({
  botId,
  onAfterOpenSession,
}: {
  botId: string;
  onAfterOpenSession?: () => void;
}) {
  const { t } = useI18n();
  const items = useBotStore((s) => s.itemsByBot[botId] ?? EMPTY_BOT_ITEMS);
  const focusItemId = useBotStore((s) => s.focusItemId);
  const clearFocusItemId = useBotStore((s) => s.clearFocusItemId);
  const closeBotDetail = useBotStore((s) => s.closeBotDetail);
  const openTab = useSessionStore((s) => s.openTab);

  const grouped = useMemo(() => {
    const needsYou: BotItem[] = [];
    const inProgress: BotItem[] = [];
    const waiting: BotItem[] = [];
    const planned: BotItem[] = [];
    const stale: BotItem[] = [];
    const closed: BotItem[] = [];
    for (const item of items) {
      if (item.status === "needs-you") needsYou.push(item);
      else if (item.status === "in_progress") inProgress.push(item);
      else if (item.status === "waiting") waiting.push(item);
      else if (item.status === "planned") planned.push(item);
      else if (item.status === "stale") stale.push(item);
      else closed.push(item);
    }
    return { needsYou, inProgress, waiting, planned, stale, closed };
  }, [items]);

  const handleOpenSession = (sessionId: string) => {
    closeBotDetail();
    void openTab(sessionId);
    onAfterOpenSession?.();
  };

  if (items.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-xs text-content-subtle">
        {t("bots.items.empty")}
      </div>
    );
  }

  return (
    <div className="space-y-4 pr-1">
      {grouped.needsYou.length > 0 && (
        <section className="space-y-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-amber-500">
            {t("bots.items.groupNeedsYou", { n: grouped.needsYou.length })}
          </h4>
          {grouped.needsYou.map((item) => (
            <NeedsYouCard
              key={item.id}
              botId={botId}
              item={item}
              isFocused={focusItemId === item.id}
              onFocusedHandled={clearFocusItemId}
              onOpenSession={handleOpenSession}
            />
          ))}
        </section>
      )}

      {grouped.inProgress.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
            {t("bots.items.groupInProgress", { n: grouped.inProgress.length })}
          </h4>
          {grouped.inProgress.map((item) => (
            <StandardItemCard
              key={item.id}
              botId={botId}
              item={item}
              onOpenSession={handleOpenSession}
            />
          ))}
        </section>
      )}

      {grouped.waiting.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
            {t("bots.items.groupWaiting", { n: grouped.waiting.length })}
          </h4>
          {grouped.waiting.map((item) => (
            <StandardItemCard
              key={item.id}
              botId={botId}
              item={item}
              onOpenSession={handleOpenSession}
            />
          ))}
        </section>
      )}

      {grouped.planned.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
            {t("bots.items.groupPlanned", { n: grouped.planned.length })}
          </h4>
          {grouped.planned.map((item) => (
            <StandardItemCard
              key={item.id}
              botId={botId}
              item={item}
              onOpenSession={handleOpenSession}
            />
          ))}
        </section>
      )}

      {grouped.stale.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-amber-500/80">
            {t("bots.items.groupStale", { n: grouped.stale.length })}
          </h4>
          {grouped.stale.map((item) => (
            <StandardItemCard
              key={item.id}
              botId={botId}
              item={item}
              onOpenSession={handleOpenSession}
            />
          ))}
        </section>
      )}

      {grouped.closed.length > 0 && (
        <section className="space-y-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-content-subtle">
            {t("bots.items.groupClosed", { n: grouped.closed.length })}
          </h4>
          {grouped.closed.map((item) => (
            <StandardItemCard
              key={item.id}
              botId={botId}
              item={item}
              onOpenSession={handleOpenSession}
            />
          ))}
        </section>
      )}
    </div>
  );
}
