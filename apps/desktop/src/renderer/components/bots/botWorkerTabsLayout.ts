/**
 * Pure layout & resolution helpers for Bot Worker inspection tabs (Scheme A).
 *
 * Zero React/Zustand imports so both the renderer UI and headless smoke tests
 * (`scripts/bots-smoke/main.ts`) exercise the exact same rules:
 *  - Adaptive visible Worker chip cap across 1440 / 1280 / 960 / 720 windows
 *  - Active-first + pending-approval-priority visibility selection preserving order
 *  - Owning Bot resolution (`session.botId` → `parentSessionId` ancestor chain)
 *  - Safe close-view fallback target (`originSessionId` → `lastActiveChatId` → `homeSessionId`)
 */
import type { Bot } from "@contracts/bot";
import type { Session } from "@contracts/session";

export type BotWorkerTabStatus =
  | "running"
  | "approval"
  | "completed"
  | "failed"
  | "interrupted";

export interface BotWorkerTabLayoutItem {
  id: string;
  status: BotWorkerTabStatus;
}

export interface BotWorkerTabLayoutInput {
  items: ReadonlyArray<BotWorkerTabLayoutItem>;
  activeId: string | null;
  maxVisible: number;
}

export interface BotWorkerTabLayoutResult {
  visibleIds: string[];
  hiddenIds: string[];
  hiddenCount: number;
  hiddenHasApproval: boolean;
  hiddenHasRunning: boolean;
}

/** Adaptive visible Worker chip cap inside the 40px merged Bot titlebar:
 *  - <= 720px: 0 (fold all into compact `N Worker ⌄` pill)
 *  - <= 960px: 1
 *  - < 1440px (incl. 1280px default): 2
 *  - >= 1440px: 3 (drops to 2 when an active worktree chip crowds the utility bar) */
export function maxVisibleWorkerTabsForWidth(
  windowWidth: number,
  opts?: { hasActiveWorktreeChip?: boolean },
): number {
  if (!Number.isFinite(windowWidth) || windowWidth <= 0) return 2;
  if (windowWidth <= 720) return 0;
  if (windowWidth <= 960) return 1;
  if (windowWidth < 1440) return 2;
  return opts?.hasActiveWorktreeChip ? 2 : 3;
}

/** Pick up to `maxVisible` Worker chips to render inline, preserving open order
 *  among visible chips. Always prioritizes the currently inspected Worker first,
 *  then any Worker awaiting approval so urgent blockers stay visible. */
export function computeVisibleWorkerTabs(
  input: BotWorkerTabLayoutInput,
): BotWorkerTabLayoutResult {
  const { items, activeId, maxVisible } = input;
  if (items.length === 0) {
    return {
      visibleIds: [],
      hiddenIds: [],
      hiddenCount: 0,
      hiddenHasApproval: false,
      hiddenHasRunning: false,
    };
  }

  const cap = Math.max(0, Math.floor(maxVisible));
  if (cap === 0) {
    return {
      visibleIds: [],
      hiddenIds: items.map((it) => it.id),
      hiddenCount: items.length,
      hiddenHasApproval: items.some((it) => it.status === "approval"),
      hiddenHasRunning: items.some((it) => it.status === "running"),
    };
  }

  if (items.length <= cap) {
    return {
      visibleIds: items.map((it) => it.id),
      hiddenIds: [],
      hiddenCount: 0,
      hiddenHasApproval: false,
      hiddenHasRunning: false,
    };
  }

  const chosen = new Set<string>();
  // 1. Always keep the actively inspected Worker visible.
  if (activeId && items.some((it) => it.id === activeId)) {
    chosen.add(activeId);
  }
  // 2. Prioritize Workers blocked on approval / plan / question.
  for (const it of items) {
    if (chosen.size >= cap) break;
    if (it.status === "approval") chosen.add(it.id);
  }
  // 3. Fill remaining slots in open order.
  for (const it of items) {
    if (chosen.size >= cap) break;
    chosen.add(it.id);
  }

  const visibleIds: string[] = [];
  const hiddenIds: string[] = [];
  let hiddenHasApproval = false;
  let hiddenHasRunning = false;
  for (const it of items) {
    if (chosen.has(it.id)) {
      visibleIds.push(it.id);
    } else {
      hiddenIds.push(it.id);
      if (it.status === "approval") hiddenHasApproval = true;
      if (it.status === "running") hiddenHasRunning = true;
    }
  }

  return {
    visibleIds,
    hiddenIds,
    hiddenCount: hiddenIds.length,
    hiddenHasApproval,
    hiddenHasRunning,
  };
}

/** Resolve the owning Bot id for a `bot` or `bot-worker` session.
 *  Checks `session.botId` first, then walks `parentSessionId` (with cycle guard)
 *  and finally matches `bot.homeSessionId`. Returns null if no live Bot owns it. */
export function resolveBotIdForSession(
  session: Session | null | undefined,
  bots: ReadonlyArray<Pick<Bot, "id" | "homeSessionId">>,
  lookupSession: (id: string) => Session | null | undefined,
): string | null {
  if (!session) return null;
  if (session.kind === "bot" && session.botRole === "init") return null;

  const botIds = new Set(bots.map((b) => b.id));
  if (
    (session.kind === "bot" || session.kind === "bot-worker") &&
    session.botId &&
    botIds.has(session.botId)
  ) {
    return session.botId;
  }

  if (session.kind === "bot-worker" || session.kind === "bot") {
    const visited = new Set<string>([session.id]);
    let parentId = session.parentSessionId ?? null;
    for (let depth = 0; depth < 6 && parentId; depth += 1) {
      if (visited.has(parentId)) break;
      visited.add(parentId);
      const homeMatch = bots.find((b) => b.homeSessionId === parentId);
      if (homeMatch) return homeMatch.id;
      const parent = lookupSession(parentId);
      if (!parent) break;
      if (parent.botId && botIds.has(parent.botId)) return parent.botId;
      parentId = parent.parentSessionId ?? null;
    }
  }

  const directHome = bots.find((b) => b.homeSessionId === session.id);
  return directHome ? directHome.id : null;
}

/** Pick the chat session to return to after dismissing an active Worker chip:
 *  `originSessionId` → `lastActiveChatId` → `homeSessionId`. Never returns the
 *  closed Worker id itself. */
export function resolveWorkerCloseTarget(opts: {
  closedWorkerId: string;
  originSessionId?: string | null;
  lastActiveChatId?: string | null;
  homeSessionId?: string | null;
  validChatIds: ReadonlySet<string>;
}): string | null {
  const { closedWorkerId, originSessionId, lastActiveChatId, homeSessionId, validChatIds } = opts;
  if (
    originSessionId &&
    originSessionId !== closedWorkerId &&
    validChatIds.has(originSessionId)
  ) {
    return originSessionId;
  }
  if (
    lastActiveChatId &&
    lastActiveChatId !== closedWorkerId &&
    validChatIds.has(lastActiveChatId)
  ) {
    return lastActiveChatId;
  }
  if (homeSessionId && homeSessionId !== closedWorkerId) {
    return homeSessionId;
  }
  return null;
}
