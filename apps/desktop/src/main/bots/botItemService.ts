/**
 * BotItemService — structured work items & "Needs You" decision queue for Bots.
 *
 * Mirrors Orca's Items model: each Bot tracks deliverables/decisions outside
 * the rolling chat transcript, links them to dispatched Worktree workers / PRs /
 * files, and surfaces `needs-you` items with interactive questions in the UI.
 */
import type {
  BotItem,
  BotItemAsk,
  BotItemComment,
  BotItemLink,
  BotItemStatus,
  BotNeedsYouSummary,
} from "@contracts/bot";
import { IPC } from "@contracts/ipc";
import { BotItemRepo, BotRepo } from "@main/store/botRepositories.js";
import { sendToRenderer } from "@main/window.js";
import { uid } from "@main/utils.js";

function emitItemsEvent(botId: string): void {
  sendToRenderer(IPC.BOT_EVENT, {
    channel: IPC.BOT_EVENT,
    botId,
    kind: "items",
  });
}

function toNeedsYouSummary(item: BotItem): BotNeedsYouSummary {
  const asks = item.question && Array.isArray(item.question.asks) ? item.question.asks : [];
  const firstRaw = asks[0]?.question;
  const firstQuestion =
    typeof firstRaw === "string" && firstRaw.trim().length > 0 ? firstRaw.trim() : null;
  return {
    id: item.id,
    botId: item.botId,
    number: item.number,
    title: item.title,
    sourceSessionId: item.sourceSessionId,
    firstQuestion,
    askCount: asks.length,
    updatedAt: item.updatedAt,
  };
}

function emitNeedsYouEvent(summary: BotNeedsYouSummary): void {
  sendToRenderer(IPC.BOT_EVENT, {
    channel: IPC.BOT_EVENT,
    botId: summary.botId,
    kind: "needs-you",
    needsYou: summary,
  });
}

function mergeLink(existing: BotItemLink[], incoming: BotItemLink): BotItemLink[] {
  const idx = existing.findIndex((l) => l.kind === incoming.kind && l.ref === incoming.ref);
  if (idx >= 0) {
    const copy = [...existing];
    copy[idx] = {
      ...copy[idx]!,
      ...incoming,
      meta: { ...(copy[idx]!.meta ?? {}), ...(incoming.meta ?? {}) },
    };
    return copy;
  }
  return [...existing, incoming];
}

export interface UpsertBotItemParams {
  number?: number;
  title?: string;
  description?: string | null;
  doneMeans?: string | null;
  status?: BotItemStatus;
  waitNote?: string | null;
  closeNote?: string | null;
  comment?: string;
  actor?: BotItemComment["actor"];
  link?: BotItemLink;
  expectedVersion?: number;
  /** Internal escape hatch used only by `markNeedsYou`. */
  allowNeedsYouWithoutQuestion?: boolean;
}

export interface MarkNeedsYouParams {
  number?: number;
  title?: string;
  doneMeans?: string | null;
  comment?: string;
  asks: BotItemAsk[];
}

type NeedsYouResolvedListener = (botId: string, sourceSessionId: string) => void;
let needsYouResolvedListener: NeedsYouResolvedListener | null = null;

export function registerNeedsYouResolvedListener(fn: NeedsYouResolvedListener | null): void {
  needsYouResolvedListener = fn;
}

type NeedsYouCreatedListener = (summary: BotNeedsYouSummary) => void;
let needsYouCreatedListener: NeedsYouCreatedListener | null = null;

export function registerNeedsYouCreatedListener(fn: NeedsYouCreatedListener | null): void {
  needsYouCreatedListener = fn;
}

export const botItemService = {
  list(botId: string): BotItem[] {
    return BotItemRepo.listByBot(botId);
  },

  needsYouCounts(): Record<string, number> {
    return BotItemRepo.countNeedsYouByBot();
  },

  needsYouSummaries(): {
    counts: Record<string, number>;
    summariesByBot: Record<string, BotNeedsYouSummary[]>;
  } {
    const rows = BotItemRepo.listNeedsYouSummaries();
    const counts: Record<string, number> = {};
    const summariesByBot: Record<string, BotNeedsYouSummary[]> = {};
    for (const s of rows) {
      counts[s.botId] = (counts[s.botId] ?? 0) + 1;
      const list = summariesByBot[s.botId];
      if (list) list.push(s);
      else summariesByBot[s.botId] = [s];
    }
    return { counts, summariesByBot };
  },

  getByNumber(botId: string, num: number): BotItem | null {
    return BotItemRepo.getByNumber(botId, num);
  },

  get(botId: string, itemId: string): BotItem | null {
    const item = BotItemRepo.get(itemId);
    return item && item.botId === botId ? item : null;
  },

  upsert(botId: string, sourceSessionId: string, params: UpsertBotItemParams): BotItem {
    const bot = BotRepo.get(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);

    const now = Date.now();
    if (params.number !== undefined) {
      const existing = BotItemRepo.getByNumber(botId, params.number);
      if (!existing) {
        throw new Error(`Item #${params.number} not found for bot ${bot.name}`);
      }
      const nextStatus = params.status ?? existing.status;
      if (
        nextStatus === "needs-you" &&
        !existing.question &&
        !params.allowNeedsYouWithoutQuestion
      ) {
        throw new Error(
          "Setting status to `needs-you` requires structured questions. Call `bot_item_needs_you` instead.",
        );
      }
      const isTerminal = nextStatus === "done" || nextStatus === "cancelled";
      const nextComments = params.comment?.trim()
        ? [
            ...existing.comments,
            {
              id: uid(),
              actor: params.actor ?? "bot",
              text: params.comment.trim(),
              createdAt: now,
            },
          ]
        : existing.comments;
      const nextLinks = params.link ? mergeLink(existing.links, params.link) : existing.links;

      const updated = BotItemRepo.update(
        existing.id,
        {
          ...(params.title !== undefined ? { title: params.title.trim() || existing.title } : {}),
          ...(params.description !== undefined ? { description: params.description } : {}),
          ...(params.doneMeans !== undefined ? { doneMeans: params.doneMeans } : {}),
          status: nextStatus,
          ...(params.waitNote !== undefined ? { waitNote: params.waitNote } : {}),
          ...(params.closeNote !== undefined ? { closeNote: params.closeNote } : {}),
          ...(isTerminal ? { question: null, closedAt: existing.closedAt ?? now } : { closedAt: null }),
          links: nextLinks,
          comments: nextComments,
        },
        params.expectedVersion,
      );
      if (!updated) {
        throw new Error(
          `Item #${params.number} version conflict (expected v${params.expectedVersion}); re-read before retrying.`,
        );
      }
      emitItemsEvent(botId);
      return updated;
    }

    const title = params.title?.trim();
    if (!title) {
      throw new Error("Creating a new item requires a non-empty `title`.");
    }
    const status: BotItemStatus = params.status ?? "in_progress";
    if (status === "needs-you" && !params.allowNeedsYouWithoutQuestion) {
      throw new Error(
        "Creating a `needs-you` item requires structured questions. Call `bot_item_needs_you` instead.",
      );
    }
    const isTerminal = status === "done" || status === "cancelled";
    const item: BotItem = {
      id: uid(),
      botId,
      number: BotItemRepo.nextNumber(botId),
      title,
      description: params.description ?? null,
      doneMeans: params.doneMeans ?? null,
      status,
      sourceSessionId,
      question: null,
      waitNote: params.waitNote ?? null,
      closeNote: params.closeNote ?? null,
      links: params.link ? [params.link] : [],
      comments: params.comment?.trim()
        ? [{ id: uid(), actor: params.actor ?? "bot", text: params.comment.trim(), createdAt: now }]
        : [],
      version: 1,
      snoozedUntil: null,
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
      closedAt: isTerminal ? now : null,
    };
    const created = BotItemRepo.create(item);
    emitItemsEvent(botId);
    return created;
  },

  markNeedsYou(botId: string, sourceSessionId: string, params: MarkNeedsYouParams): BotItem {
    if (!params.asks.length) {
      throw new Error("`asks` must contain at least one question.");
    }
    // Check prior status BEFORE upsert sets status="needs-you" so repeated updates
    // to an already-`needs-you` item do not spam Toast / OS notifications.
    const wasAlreadyNeedsYou =
      params.number !== undefined &&
      BotItemRepo.getByNumber(botId, params.number)?.status === "needs-you";

    const base =
      params.number !== undefined
        ? this.upsert(botId, sourceSessionId, {
            number: params.number,
            ...(params.title ? { title: params.title } : {}),
            ...(params.doneMeans !== undefined ? { doneMeans: params.doneMeans } : {}),
            status: "needs-you",
            comment: params.comment,
            actor: "bot",
            allowNeedsYouWithoutQuestion: true,
          })
        : this.upsert(botId, sourceSessionId, {
            title: params.title ?? params.asks[0]!.question.slice(0, 80),
            doneMeans: params.doneMeans ?? null,
            status: "needs-you",
            comment: params.comment,
            actor: "bot",
            allowNeedsYouWithoutQuestion: true,
          });

    const updated = BotItemRepo.update(base.id, {
      status: "needs-you",
      question: {
        asks: params.asks,
        askedAt: Date.now(),
      },
      closedAt: null,
    });
    if (!updated) throw new Error(`Failed to mark item #${base.number} as needs-you`);
    emitItemsEvent(botId);
    if (!wasAlreadyNeedsYou) {
      const summary = toNeedsYouSummary(updated);
      emitNeedsYouEvent(summary);
      needsYouCreatedListener?.(summary);
    }
    return updated;
  },

  /** Attach or update a link on an item (e.g. a dispatched Worktree worker). */
  attachLink(botId: string, itemNumber: number, link: BotItemLink, systemComment?: string): BotItem | null {
    const existing = BotItemRepo.getByNumber(botId, itemNumber);
    if (!existing) return null;
    const now = Date.now();
    const updated = BotItemRepo.update(existing.id, {
      links: mergeLink(existing.links, link),
      ...(systemComment?.trim()
        ? {
            comments: [
              ...existing.comments,
              { id: uid(), actor: "system", text: systemComment.trim(), createdAt: now },
            ],
          }
        : {}),
    });
    if (updated) emitItemsEvent(botId);
    return updated;
  },

  setStatus(botId: string, itemId: string, status: BotItemStatus, note?: string): BotItem {
    const existing = this.get(botId, itemId);
    if (!existing) throw new Error(`Item not found: ${itemId}`);
    const now = Date.now();
    const isTerminal = status === "done" || status === "cancelled";
    const nextComments = note?.trim()
      ? [
          ...existing.comments,
          { id: uid(), actor: "owner" as const, text: note.trim(), createdAt: now },
        ]
      : existing.comments;

    const updated = BotItemRepo.update(existing.id, {
      status,
      ...(status === "waiting" && note?.trim() ? { waitNote: note.trim() } : {}),
      ...(isTerminal ? { closeNote: note?.trim() || existing.closeNote, question: null, closedAt: now } : { closedAt: null }),
      ...(status !== "needs-you" ? { question: null } : {}),
      comments: nextComments,
    });
    if (!updated) throw new Error(`Failed to update item: ${itemId}`);
    emitItemsEvent(botId);
    if (existing.status === "needs-you" && status !== "needs-you") {
      needsYouResolvedListener?.(botId, existing.sourceSessionId);
    }
    return updated;
  },

  /** Record the owner's answer to a `needs-you` item, return it to `in_progress`,
   *  and return the formatted wake-up prompt so the caller can wake the bot session. */
  recordOwnerAnswer(
    botId: string,
    itemId: string,
    answers: Record<string, string | string[]>,
    comment?: string,
  ): { item: BotItem; wakePrompt: string } {
    const existing = this.get(botId, itemId);
    if (!existing) throw new Error(`Item not found: ${itemId}`);

    const lines: string[] = [];
    for (const [question, rawVal] of Object.entries(answers)) {
      const value = Array.isArray(rawVal) ? rawVal.join(", ") : rawVal;
      if (value.trim()) {
        lines.push(`- **${question}** → ${value.trim()}`);
      }
    }
    if (comment?.trim()) {
      lines.push(comment.trim());
    }
    const summaryText = lines.join("\n") || "(Approved / acknowledged by owner)";
    const now = Date.now();

    const updated = BotItemRepo.update(existing.id, {
      status: "in_progress",
      question: null,
      comments: [
        ...existing.comments,
        { id: uid(), actor: "owner", text: summaryText, createdAt: now },
      ],
    });
    if (!updated) throw new Error(`Failed to record answer for item: ${itemId}`);
    emitItemsEvent(botId);

    const wakePrompt = [
      `[Mcode Item Answer — #${updated.number} "${updated.title}"]`,
      "Your owner answered your Needs You request:",
      summaryText,
      "",
      "Continue working on this item and update its status via `bot_item_upsert` when progress changes.",
    ].join("\n");

    return { item: updated, wakePrompt };
  },

  delete(botId: string, itemId: string): void {
    const existing = this.get(botId, itemId);
    if (!existing) return;
    BotItemRepo.delete(existing.id);
    emitItemsEvent(botId);
    if (existing.status === "needs-you") {
      needsYouResolvedListener?.(botId, existing.sourceSessionId);
    }
  },

  /** Mark idle `in_progress` / `waiting` items older than each Bot's configured
   *  `prefs.itemsStaleDays` (default 5) as `stale`. */
  markStaleItems(botId?: string, now = Date.now()): number {
    const bots = botId ? [BotRepo.get(botId)].filter((b): b is NonNullable<typeof b> => Boolean(b)) : BotRepo.list();
    let changed = 0;
    for (const bot of bots) {
      const days = bot.prefs.itemsStaleDays ?? 5;
      const cutoff = now - Math.max(1, days) * 86_400_000;
      const items = BotItemRepo.listByBot(bot.id);
      let botChanged = false;
      for (const item of items) {
        if (item.status !== "in_progress" && item.status !== "waiting") continue;
        if (item.lastActivityAt > cutoff) continue;
        const updated = BotItemRepo.update(item.id, {
          status: "stale",
          comments: [
            ...item.comments,
            {
              id: uid(),
              actor: "system",
              text: `Auto-marked stale after ${days} day(s) without activity.`,
              createdAt: now,
            },
          ],
        });
        if (updated) {
          changed++;
          botChanged = true;
        }
      }
      if (botChanged) emitItemsEvent(bot.id);
    }
    return changed;
  },
};
