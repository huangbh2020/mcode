/**
 * BotDelegationDispatcher — peer-Bot delegation lifecycle, multi-turn
 * coordinator settling, cycle/depth guards, cascade stop, and parent wakeups.
 *
 * When Bot A delegates a task to peer Bot B via `bot_delegate_start`:
 *  1. Validates caller & target Bots (exists, not paused, not self, no cycle,
 *     and hop depth within `MAX_DELEGATION_HOPS`).
 *  2. Creates an isolated `kind="bot", botRole="delegated"` session owned by
 *     Bot B (using Bot B's own SOUL, MEMORY, engine, model, permission mode,
 *     and authorized project scope — zero privilege leakage from Bot A).
 *  3. Renders a live inline `BotDelegationCard` (`bd_<runId>`) inside Bot A's
 *     chat stream and propagates nested Worker/sub-delegation progress upward.
 *  4. Multi-turn Coordinator Settling: because Bot B is a pure Coordinator, its
 *     first turn often only dispatches a `bot-worker` (or another peer Bot) and
 *     ends (`turn.done`). We MUST NOT settle on that first `turn.done` while
 *     Bot B still has active child workers, child delegations, queued wakeups,
 *     or `needs-you` items; we settle only once all child work has converged
 *     and Bot B completes its final summary turn, then wake Bot A with a
 *     `<mcode-delegation-report>` and IM-style quote bar.
 */
import type { BotDelegationCardPayload, RuntimeEvent, TurnReplyQuote } from "@contracts/runtime";
import type { Bot } from "@contracts/bot";
import type { MessageRecord, Session } from "@contracts/session";
import { BotRepo } from "@main/store/botRepositories.js";
import { MessageRepo, SessionRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { executeSendTurn } from "@main/claude/sessionActions.js";
import {
  broadcastBotEvent,
  broadcastRuntimeEvent,
  broadcastSessionChanged,
} from "@main/lib/sessionSync.js";
import { uid } from "@main/utils.js";
import { log } from "@main/lib/logger.js";
import { botManager } from "./BotManager.js";
import { botItemService, registerNeedsYouResolvedListener } from "./botItemService.js";
import { resolveBotTaskOriginPrompt } from "./botOriginPrompt.js";
import { getDb } from "@main/store/db.js";
import {
  clearPendingWakeupsForSession,
  hasActiveWorkersForParent,
  hasPendingOrInFlightWakeupsForSession,
  listBotParentSessionIds,
  registerWorkerObserverBridge,
  stopAllWorkersForParent,
  wakeBotSession,
} from "./botWorkerDispatcher.js";

export const MAX_DELEGATION_HOPS = 3;
const DELEGATION_TEXT_CAPTURE_CAP = 24_000;
const DELEGATION_WAKEUP_EXCERPT_CAP = 12_000;
const DELEGATION_LIVE_ACTIVITY_THROTTLE_MS = 600;

interface ActiveDelegationTrack {
  runId: string;
  messageId: string;
  /** Caller Bot id (whose chat stream displays the card). */
  botId: string;
  callerBotName: string;
  parentSessionId: string;
  /** Target peer Bot id executing the delegated task. */
  targetBotId: string;
  targetBotName: string;
  targetBotAvatar?: { icon: string; color: string };
  title: string;
  isFollowUp: boolean;
  startedAt: number;
  lastActivityPushAt: number;
  liveActivity?: string;
  itemNumber?: number;
  originUserMessageId?: string;
  originPromptSnippet?: string;
  messages: Map<string, string>;
  settled: boolean;
}

export interface DispatchDelegationInput {
  botId: string;
  parentSessionId: string;
  targetBotId: string;
  title: string;
  spec: string;
  itemNumber?: number;
}

export interface DispatchDelegationResult {
  delegationSessionId: string;
  targetBotId: string;
  targetBotName: string;
  targetBotSlug: string;
  status: "running";
  itemNumber?: number;
}

export interface BotDelegationSummary {
  delegationSessionId: string;
  targetBotId: string;
  targetBotName: string;
  targetBotSlug: string;
  title: string;
  status: Session["status"];
  running: boolean;
  botItemId: string | null;
  updatedAt: number;
}

const activeDelegations = new Map<string, ActiveDelegationTrack>();
let observerAttached = false;
let detachObserver: (() => void) | null = null;

function emitBotUpdated(botId: string): void {
  broadcastBotEvent(botId, "updated");
}

function summarizeToolActivity(toolName: string, input: unknown): string {
  const cleanName = toolName.replace(/^mcp_[^_]+_/, "").replace(/^mcp__[^_]+__/, "");
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    if (typeof rec.title === "string" && rec.title.trim()) {
      return `${cleanName} · ${rec.title.trim().slice(0, 48)}`;
    }
    const summaryVal =
      typeof rec.toolSummary === "string"
        ? rec.toolSummary
        : typeof rec.description === "string"
          ? rec.description
          : undefined;
    if (summaryVal && summaryVal.trim()) {
      return summaryVal.trim().slice(0, 60);
    }
  }
  return cleanName;
}

function extractFinalOutput(messages: Map<string, string>): string {
  const vals = Array.from(messages.values());
  for (let i = vals.length - 1; i >= 0; i--) {
    const trimmed = vals[i]!.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function buildQuoteExcerpt(text: string | undefined, maxLen = 96): string | undefined {
  if (!text) return undefined;
  const lines = text
    .split(/\r?\n/)
    .map((l) =>
      l
        .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s*)/, "")
        .replace(/[`*_~]/g, "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .trim(),
    )
    .filter((l) => l.length > 0 && !/^[-=]{3,}$/.test(l));
  const first = lines[0];
  if (!first) return undefined;
  return first.length > maxLen ? `${first.slice(0, maxLen - 1)}…` : first;
}

function publishDelegationCard(
  parentSessionId: string,
  card: BotDelegationCardPayload,
  persist: boolean,
): void {
  if (persist) {
    try {
      const record: MessageRecord = {
        id: card.messageId,
        sessionId: parentSessionId,
        role: "system",
        content: {
          blocks: [{ kind: "bot-delegation", ...card }],
        },
        createdAt: card.startedAt,
      };
      MessageRepo.upsertMany([record]);
    } catch (err) {
      log.warn(
        `bot-delegation: failed to persist card ${card.messageId}: ${(err as Error).message}`,
      );
    }
  }
  broadcastRuntimeEvent({
    type: "bot.delegation.update",
    sessionId: parentSessionId,
    card,
  });
}

function pushLiveActivity(delegationSessionId: string, activity: string): void {
  const track = activeDelegations.get(delegationSessionId);
  if (!track || track.settled) return;
  const now = Date.now();
  if (
    activity === track.liveActivity ||
    now - track.lastActivityPushAt < DELEGATION_LIVE_ACTIVITY_THROTTLE_MS
  ) {
    return;
  }
  track.liveActivity = activity;
  track.lastActivityPushAt = now;
  publishDelegationCard(
    track.parentSessionId,
    {
      runId: track.runId,
      messageId: track.messageId,
      botId: track.botId,
      targetBotId: track.targetBotId,
      targetBotName: track.targetBotName,
      ...(track.targetBotAvatar ? { targetBotAvatar: track.targetBotAvatar } : {}),
      delegationSessionId,
      title: track.title,
      status: "running",
      ...(track.isFollowUp ? { isFollowUp: true } : {}),
      startedAt: track.startedAt,
      liveActivity: activity,
      ...(track.originUserMessageId ? { originUserMessageId: track.originUserMessageId } : {}),
      ...(track.originPromptSnippet ? { originPromptSnippet: track.originPromptSnippet } : {}),
    },
    false,
  );
  // Propagate upward if our parent session is itself a delegated peer-Bot session.
  if (activeDelegations.has(track.parentSessionId)) {
    pushLiveActivity(track.parentSessionId, `@${track.targetBotName} · ${activity}`);
  }
}

/** Walk `parentSessionId` links upward to collect all Bot ids already on the
 *  delegation chain and count how many delegated hops deep we are. */
export function computeDelegationAncestry(sessionId: string): {
  botIds: Set<string>;
  hops: number;
} {
  const botIds = new Set<string>();
  const visited = new Set<string>();
  let hops = 0;
  let cur: string | null = sessionId;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const sess = SessionRepo.get(cur);
    if (!sess) break;
    if (sess.kind === "bot" && sess.botId) {
      botIds.add(sess.botId);
    }
    if (sess.kind === "bot" && sess.botRole === "delegated") {
      hops += 1;
    }
    cur = sess.parentSessionId;
  }
  return { botIds, hops };
}

function resolveTargetPeerBot(callerBotId: string, rawTarget: string): Bot | null {
  const needle = rawTarget.trim();
  if (!needle) return null;
  const all = BotRepo.list();
  const byId = all.find((b) => b.id === needle);
  if (byId) return byId;
  const lower = needle.toLowerCase().replace(/^@/, "");
  const bySlug = all.find((b) => b.slug.toLowerCase() === lower);
  if (bySlug) return bySlug;
  const byName = all.filter((b) => b.id !== callerBotId && b.name.toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!;
  return null;
}

export function hasActiveDelegationsForParent(parentSessionId: string): boolean {
  for (const track of activeDelegations.values()) {
    if (!track.settled && track.parentSessionId === parentSessionId) return true;
  }
  return false;
}

export function countActiveDelegationsForParent(parentSessionId: string): number {
  let count = 0;
  for (const track of activeDelegations.values()) {
    if (!track.settled && track.parentSessionId === parentSessionId) count++;
  }
  return count;
}

function hasPendingNeedsYouForSession(botId: string, sessionId: string): boolean {
  return botItemService
    .list(botId)
    .some((item) => item.sourceSessionId === sessionId && item.status === "needs-you");
}

function isWaitingForSubwork(delegationSessionId: string, targetBotId: string): string | null {
  if (hasActiveWorkersForParent(delegationSessionId)) {
    return "Waiting for Worker";
  }
  if (hasActiveDelegationsForParent(delegationSessionId)) {
    return "Waiting for peer Bot";
  }
  if (hasPendingOrInFlightWakeupsForSession(delegationSessionId)) {
    return "Synthesizing results";
  }
  if (hasPendingNeedsYouForSession(targetBotId, delegationSessionId)) {
    return "Waiting for owner decision";
  }
  return null;
}

function settleDelegation(
  delegationSessionId: string,
  track: ActiveDelegationTrack,
  outcome: "completed" | "failed" | "interrupted",
  errorMessage?: string,
): void {
  if (track.settled) return;
  track.settled = true;
  activeDelegations.delete(delegationSessionId);

  const finalText = extractFinalOutput(track.messages);
  const excerpt =
    finalText.length > DELEGATION_WAKEUP_EXCERPT_CAP
      ? `${finalText.slice(0, DELEGATION_WAKEUP_EXCERPT_CAP)}\n...[truncated]`
      : finalText;

  const finishedAt = Date.now();

  publishDelegationCard(
    track.parentSessionId,
    {
      runId: track.runId,
      messageId: track.messageId,
      botId: track.botId,
      targetBotId: track.targetBotId,
      targetBotName: track.targetBotName,
      ...(track.targetBotAvatar ? { targetBotAvatar: track.targetBotAvatar } : {}),
      delegationSessionId,
      title: track.title,
      status: outcome,
      ...(track.isFollowUp ? { isFollowUp: true } : {}),
      startedAt: track.startedAt,
      finishedAt,
      report: finalText || undefined,
      ...(track.originUserMessageId ? { originUserMessageId: track.originUserMessageId } : {}),
      ...(track.originPromptSnippet ? { originPromptSnippet: track.originPromptSnippet } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    },
    true,
  );

  if (track.itemNumber !== undefined) {
    const commentLine =
      outcome === "failed"
        ? `Delegated task "${track.title}" to @${track.targetBotName} failed: ${errorMessage ?? "unknown error"}`
        : outcome === "interrupted"
          ? `Delegated task "${track.title}" to @${track.targetBotName} was stopped.`
          : `Delegated task "${track.title}" completed by @${track.targetBotName}.`;
    botItemService.attachLink(
      track.botId,
      track.itemNumber,
      {
        kind: "delegation",
        ref: delegationSessionId,
        label: `@${track.targetBotName}: ${track.title}`,
        meta: {
          targetBotId: track.targetBotId,
          targetBotName: track.targetBotName,
          outcome,
        },
      },
      commentLine,
    );
  }

  emitBotUpdated(track.botId);
  emitBotUpdated(track.targetBotId);

  const reportLines = [
    `<mcode-delegation-report delegationSessionId="${delegationSessionId}" targetBot="${track.targetBotName}" targetBotId="${track.targetBotId}" outcome="${outcome}">`,
    `Peer Bot: **@${track.targetBotName}** (\`${track.targetBotId}\`)`,
    `Task: **${track.title}**`,
    ...(track.itemNumber !== undefined ? [`Linked Item: #${track.itemNumber}`] : []),
    ...(errorMessage ? [`Error: ${errorMessage}`] : []),
    "",
    "### Peer Bot Report",
    excerpt || "(No text output returned)",
    "</mcode-delegation-report>",
    "",
    `The peer Bot's delegation card is collapsed by default in the chat stream (the owner can expand it or open the delegated session). Reply cleanly and naturally to your owner with a well-structured summary of **@${track.targetBotName}**'s findings/results and any next steps; update any linked Bot Item (\`bot_item_upsert\`) if applicable. Keep \`delegationSessionId="${delegationSessionId}"\` in mind so any follow-up feedback for @${track.targetBotName} on this task can be forwarded via \`bot_delegate_send\`.`,
  ];

  const replyQuote: TurnReplyQuote = {
    kind: "bot-delegation",
    cardMessageId: track.messageId,
    delegationSessionId,
    targetBotId: track.targetBotId,
    targetBotName: track.targetBotName,
    ...(track.targetBotAvatar ? { targetBotAvatar: track.targetBotAvatar } : {}),
    title: track.title,
    outcome,
    durationMs: Math.max(0, finishedAt - track.startedAt),
    ...(buildQuoteExcerpt(outcome === "failed" ? errorMessage || finalText : finalText)
      ? { excerpt: buildQuoteExcerpt(outcome === "failed" ? errorMessage || finalText : finalText) }
      : {}),
    ...(track.originUserMessageId ? { originUserMessageId: track.originUserMessageId } : {}),
    ...(track.originPromptSnippet ? { originPromptSnippet: track.originPromptSnippet } : {}),
  };

  void wakeBotSession(track.parentSessionId, reportLines.join("\n"), [replyQuote]);
  scheduleDelegationDispose(delegationSessionId);
}

/** Grace period before disposing a finished peer-Bot delegation session's live
 *  provider process and RuntimeManager state (follow-ups via
 *  `bot_delegate_send` resume seamlessly from the persisted session row). */
const DELEGATION_IDLE_DISPOSE_MS = 60_000;
const delegationDisposeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function cancelDelegationDispose(delegationSessionId: string): void {
  const timer = delegationDisposeTimers.get(delegationSessionId);
  if (timer) {
    clearTimeout(timer);
    delegationDisposeTimers.delete(delegationSessionId);
  }
}

function scheduleDelegationDispose(delegationSessionId: string): void {
  cancelDelegationDispose(delegationSessionId);
  const timer = setTimeout(() => {
    delegationDisposeTimers.delete(delegationSessionId);
    if (activeDelegations.has(delegationSessionId)) return;
    if (runtimeManager.runningSessionIds().includes(delegationSessionId)) return;
    try {
      runtimeManager.dispose(delegationSessionId);
    } catch {
      // ignore disposal errors on background teardown
    }
  }, DELEGATION_IDLE_DISPOSE_MS);
  timer.unref?.();
  delegationDisposeTimers.set(delegationSessionId, timer);
}

function handleRuntimeEvent(e: RuntimeEvent): void {
  const track = activeDelegations.get(e.sessionId);
  if (!track || track.settled) return;

  if (e.type === "tool.use") {
    const activity = summarizeToolActivity(e.toolName, e.input);
    pushLiveActivity(e.sessionId, activity);
    return;
  }

  if (e.type === "text.delta") {
    const prev = track.messages.get(e.messageId) ?? "";
    if (prev.length < DELEGATION_TEXT_CAPTURE_CAP) {
      const room = DELEGATION_TEXT_CAPTURE_CAP - prev.length;
      track.messages.set(e.messageId, prev + e.text.slice(0, room));
    }
    return;
  }

  if (e.type === "turn.done") {
    if (e.reason === "interrupted") {
      settleDelegation(e.sessionId, track, "interrupted");
      return;
    }
    if (e.reason === "error") {
      settleDelegation(e.sessionId, track, "failed");
      return;
    }
    // Multi-turn coordinator check: do NOT settle prematurely while target Bot
    // is still waiting on its own Workers, sub-delegations, queued wakeups, or
    // Needs-You owner decisions.
    const waitingReason = isWaitingForSubwork(e.sessionId, track.targetBotId);
    if (waitingReason) {
      pushLiveActivity(e.sessionId, waitingReason);
      log.info(
        `bot-delegation: holding settlement for ${e.sessionId} (${waitingReason})`,
      );
      return;
    }
    settleDelegation(e.sessionId, track, "completed");
    return;
  }

  if (e.type === "error") {
    settleDelegation(e.sessionId, track, "failed", e.message);
  }
}

/** Startup reconcile: mark any persisted `bot-delegation` inline cards and
 *  delegated sessions orphaned in `running` state from a prior restart as
 *  `interrupted` / `idle`. */
export function reconcileOrphanedBotDelegations(
  prefetchedBotParentIds?: string[],
): {
  reconciledCards: number;
  reconciledSessions: number;
} {
  const t0 = performance.now();
  const runningSet = new Set(runtimeManager.runningSessionIds());
  let reconciledCards = 0;
  let reconciledSessions = 0;

  try {
    const db = getDb();
    // Scope message lookup strictly to Bot coordinator sessions (`kind = 'bot'`)
    // so SQLite probes `idx_messages_session_created` instead of full-scanning
    // the entire `messages` table.
    const botParentIds = prefetchedBotParentIds ?? listBotParentSessionIds();

    const cardRows: Array<{ id: string; session_id: string; role: string; content: string; created_at: number }> = [];
    const CHUNK_SIZE = 400;
    for (let i = 0; i < botParentIds.length; i += CHUNK_SIZE) {
      const chunk = botParentIds.slice(i, i + CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT id, session_id, role, content, created_at FROM messages WHERE session_id IN (${placeholders}) AND id LIKE 'bd_%' AND content LIKE '%"running"%'`,
        )
        .all(...chunk) as Array<{ id: string; session_id: string; role: string; content: string; created_at: number }>;
      cardRows.push(...rows);
    }

    const updates: MessageRecord[] = [];
    for (const row of cardRows) {
      let parsed: { blocks?: Array<Record<string, unknown>> };
      try {
        parsed = JSON.parse(row.content) as { blocks?: Array<Record<string, unknown>> };
      } catch {
        continue;
      }
      const blocks = parsed.blocks;
      if (!Array.isArray(blocks) || blocks.length === 0) continue;
      const first = blocks[0];
      if (!first || first.kind !== "bot-delegation" || first.status !== "running") continue;
      const delegationSessionId =
        typeof first.delegationSessionId === "string" ? first.delegationSessionId : "";
      if (
        delegationSessionId &&
        (activeDelegations.has(delegationSessionId) || runningSet.has(delegationSessionId))
      ) {
        continue;
      }
      const nextBlock = {
        ...first,
        status: "interrupted",
        finishedAt: Date.now(),
        errorMessage: "应用在跨 Bot 委派运行期间重启或中断，未自动续跑。",
      };
      updates.push({
        id: row.id,
        sessionId: row.session_id,
        role: row.role as MessageRecord["role"],
        content: { ...parsed, blocks: [nextBlock, ...blocks.slice(1)] },
        createdAt: row.created_at,
      });
      reconciledCards++;
    }
    if (updates.length > 0) {
      MessageRepo.upsertMany(updates);
    }

    const stuckSessions = db
      .prepare("SELECT id FROM sessions WHERE kind = 'bot' AND bot_role = 'delegated' AND status = 'running'")
      .all() as Array<{ id: string }>;
    for (const s of stuckSessions) {
      if (activeDelegations.has(s.id) || runningSet.has(s.id)) continue;
      SessionRepo.updateStatus(s.id, "idle");
      reconciledSessions++;
    }
  } catch (err) {
    log.warn(`bot-delegation: startup reconcile failed: ${(err as Error).message}`);
  }

  const dt = performance.now() - t0;
  log.info(
    `bot-delegation: startup reconcile done in ${dt.toFixed(1)}ms (cards=${reconciledCards}, sessions=${reconciledSessions})`,
  );
  return { reconciledCards, reconciledSessions };
}

/** Attach the RuntimeManager observer and nested-Worker activity bridge for
 *  peer-Bot delegations. Idempotent; called once during main-process boot. */
export function initBotDelegationObservers(prefetchedBotParentIds?: string[]): void {
  if (observerAttached) return;
  observerAttached = true;
  reconcileOrphanedBotDelegations(prefetchedBotParentIds);
  detachObserver = runtimeManager.addObserver(handleRuntimeEvent);
  registerNeedsYouResolvedListener((botId, sourceSessionId) => {
    const track = activeDelegations.get(sourceSessionId);
    if (!track || track.settled || track.targetBotId !== botId) return;
    if (runtimeManager.runningSessionIds().includes(sourceSessionId)) return;
    const waitingReason = isWaitingForSubwork(sourceSessionId, track.targetBotId);
    if (!waitingReason) {
      log.info(
        `bot-delegation: settling ${sourceSessionId} after needs-you item resolved manually`,
      );
      settleDelegation(sourceSessionId, track, "completed");
    }
  });
  registerWorkerObserverBridge({
    onWorkerActivity: (parentSessionId, workerTitle, activity) => {
      if (activeDelegations.has(parentSessionId)) {
        pushLiveActivity(parentSessionId, `${workerTitle} · ${activity}`);
      }
    },
    onWorkerSettled: (parentSessionId) => {
      if (activeDelegations.has(parentSessionId)) {
        pushLiveActivity(parentSessionId, "Summarizing worker report");
      }
    },
  });
  log.info("Bot delegation observers attached (multi-turn coordinator settling + activity bridge)");
}

export function disposeBotDelegationObservers(): void {
  detachObserver?.();
  detachObserver = null;
  observerAttached = false;
  registerWorkerObserverBridge(null);
  registerNeedsYouResolvedListener(null);
  activeDelegations.clear();
}

/** Stop and clear outgoing/incoming active delegations associated with a deleted Bot. */
export function cleanupDelegationsForBot(botId: string): void {
  for (const [delegationSessionId, track] of Array.from(activeDelegations.entries())) {
    if (track.botId === botId || track.targetBotId === botId) {
      track.settled = true;
      activeDelegations.delete(delegationSessionId);
      cascadeStopChildren(delegationSessionId);
      try {
        runtimeManager.interrupt(delegationSessionId);
      } catch {
        // ignore
      }
    }
  }
}

export async function dispatchBotDelegation(
  input: DispatchDelegationInput,
): Promise<DispatchDelegationResult> {
  const callerBot = BotRepo.get(input.botId);
  if (!callerBot) throw new Error(`Caller Bot not found: ${input.botId}`);
  if (callerBot.paused) throw new Error(`Bot "${callerBot.name}" is currently paused.`);

  const targetBot = resolveTargetPeerBot(callerBot.id, input.targetBotId);
  if (!targetBot) {
    const peers = botManager.listPeerBots(callerBot.id);
    const available =
      peers.map((p) => `${p.name} (id: ${p.id}, slug: ${p.slug})`).join(", ") || "none";
    throw new Error(
      `Peer Bot "${input.targetBotId}" not found. Available peer Bots: ${available}`,
    );
  }
  if (targetBot.id === callerBot.id) {
    throw new Error(`Cannot delegate a task to yourself ("${callerBot.name}").`);
  }
  if (targetBot.paused) {
    throw new Error(`Peer Bot "${targetBot.name}" is currently paused and cannot accept tasks.`);
  }

  // Cycle & depth guard along the parentSessionId chain
  const ancestry = computeDelegationAncestry(input.parentSessionId);
  ancestry.botIds.add(callerBot.id);
  if (ancestry.botIds.has(targetBot.id)) {
    throw new Error(
      `Delegation cycle rejected: "${targetBot.name}" is already in the active delegation chain.`,
    );
  }
  if (ancestry.hops >= MAX_DELEGATION_HOPS) {
    throw new Error(
      `Maximum delegation depth (${MAX_DELEGATION_HOPS}) reached; cannot delegate further to "${targetBot.name}".`,
    );
  }

  let linkedItemId: string | null = null;
  if (input.itemNumber !== undefined) {
    const item = botItemService.getByNumber(callerBot.id, input.itemNumber);
    if (!item) {
      throw new Error(`Item #${input.itemNumber} not found for bot "${callerBot.name}".`);
    }
    linkedItemId = item.id;
  }

  const cleanTitle = input.title.trim() || `Delegated from ${callerBot.name}`;
  const delegationSession = botManager.createDelegatedSession({
    targetBot,
    parentSessionId: input.parentSessionId,
    title: cleanTitle,
    botItemId: linkedItemId,
  });

  if (input.itemNumber !== undefined) {
    botItemService.attachLink(callerBot.id, input.itemNumber, {
      kind: "delegation",
      ref: delegationSession.id,
      label: `@${targetBot.name}: ${cleanTitle}`,
      meta: {
        targetBotId: targetBot.id,
        targetBotName: targetBot.name,
        outcome: "running",
      },
    });
  }

  const runId = uid();
  const messageId = `bd_${runId}`;
  const startedAt = Date.now();
  const originRef = resolveBotTaskOriginPrompt(input.parentSessionId);
  const track: ActiveDelegationTrack = {
    runId,
    messageId,
    botId: callerBot.id,
    callerBotName: callerBot.name,
    parentSessionId: input.parentSessionId,
    targetBotId: targetBot.id,
    targetBotName: targetBot.name,
    targetBotAvatar: targetBot.avatar,
    title: cleanTitle,
    isFollowUp: false,
    startedAt,
    lastActivityPushAt: startedAt,
    itemNumber: input.itemNumber,
    ...(originRef ? { originUserMessageId: originRef.originUserMessageId, originPromptSnippet: originRef.originPromptSnippet } : {}),
    messages: new Map(),
    settled: false,
  };
  activeDelegations.set(delegationSession.id, track);

  publishDelegationCard(
    input.parentSessionId,
    {
      runId,
      messageId,
      botId: callerBot.id,
      targetBotId: targetBot.id,
      targetBotName: targetBot.name,
      targetBotAvatar: targetBot.avatar,
      delegationSessionId: delegationSession.id,
      title: cleanTitle,
      status: "running",
      startedAt,
      ...(originRef ? { originUserMessageId: originRef.originUserMessageId, originPromptSnippet: originRef.originPromptSnippet } : {}),
    },
    true,
  );

  const visibleUserText = `[Delegated by @${callerBot.name}] ${cleanTitle}\n\n${input.spec}`;
  const modelPrompt = [
    `<mcode-delegated-task fromBot="${callerBot.name}" fromBotId="${callerBot.id}" delegationSessionId="${delegationSession.id}">`,
    `Delegated by peer Bot **${callerBot.name}** (slug: \`${callerBot.slug}\`).`,
    `Task: **${cleanTitle}**`,
    "",
    "### Specification",
    input.spec,
    "</mcode-delegated-task>",
    "",
    `Handle this task using your own persona (SOUL.md), memory (MEMORY.md), and authorized project scope (dispatch your own isolated Workers via \`bot_worker_start\` for any hands-on work as usual). Once you and any Workers you dispatched finish, write a clear, self-contained final report for **${callerBot.name}** — Mcode will automatically deliver your final response back to ${callerBot.name}.`,
  ].join("\n");

  try {
    const promptMsgId = `u_${uid()}`;
    const promptAt = Date.now();
    const promptBlocks = [{ kind: "text", text: visibleUserText }];
    MessageRepo.upsertMany([
      {
        id: promptMsgId,
        sessionId: delegationSession.id,
        role: "user",
        content: promptBlocks,
        createdAt: promptAt,
      },
    ]);
    await executeSendTurn(
      {
        sessionId: delegationSession.id,
        prompt: modelPrompt,
        userMessage: {
          id: promptMsgId,
          createdAt: promptAt,
          blocks: promptBlocks,
        },
      },
      "bot-delegation",
    );
    emitBotUpdated(callerBot.id);
    emitBotUpdated(targetBot.id);
    log.info(
      `bot-delegation dispatched: ${callerBot.slug} -> ${targetBot.slug} (session=${delegationSession.id}, title=${cleanTitle})`,
    );
    return {
      delegationSessionId: delegationSession.id,
      targetBotId: targetBot.id,
      targetBotName: targetBot.name,
      targetBotSlug: targetBot.slug,
      status: "running",
      ...(input.itemNumber !== undefined ? { itemNumber: input.itemNumber } : {}),
    };
  } catch (err) {
    activeDelegations.delete(delegationSession.id);
    publishDelegationCard(
      input.parentSessionId,
      {
        runId,
        messageId,
        botId: callerBot.id,
        targetBotId: targetBot.id,
        targetBotName: targetBot.name,
        targetBotAvatar: targetBot.avatar,
        delegationSessionId: delegationSession.id,
        title: cleanTitle,
        status: "failed",
        startedAt,
        finishedAt: Date.now(),
        errorMessage: (err as Error).message,
      },
      true,
    );
    throw err;
  }
}

export async function sendMessageToBotDelegation(input: {
  botId: string;
  parentSessionId: string;
  delegationSessionId: string;
  message: string;
}): Promise<{ delegationSessionId: string; targetBotId: string; targetBotName: string; status: "running" }> {
  cancelDelegationDispose(input.delegationSessionId);
  const callerBot = BotRepo.get(input.botId);
  if (!callerBot) throw new Error(`Caller Bot not found: ${input.botId}`);

  const delegation = SessionRepo.get(input.delegationSessionId);
  if (!delegation || delegation.kind !== "bot" || delegation.botRole !== "delegated") {
    throw new Error(`Delegated session not found: ${input.delegationSessionId}`);
  }
  const parentSess = delegation.parentSessionId ? SessionRepo.get(delegation.parentSessionId) : null;
  if (!parentSess || parentSess.botId !== callerBot.id) {
    throw new Error(`Delegated session does not belong to this Bot: ${input.delegationSessionId}`);
  }
  if (activeDelegations.has(delegation.id) || runtimeManager.runningSessionIds().includes(delegation.id)) {
    throw new Error(
      `Delegated session ${delegation.id} is currently busy; wait for it to finish before sending a follow-up.`,
    );
  }
  const targetBot = delegation.botId ? BotRepo.get(delegation.botId) : null;
  if (!targetBot) throw new Error(`Target peer Bot no longer exists.`);
  if (targetBot.paused) {
    throw new Error(`Peer Bot "${targetBot.name}" is currently paused.`);
  }

  // If the owner previously archived/hid this finished delegation in the left
  // panel, restore it so the live follow-up is visible while running.
  if (delegation.archived) {
    SessionRepo.setArchived(delegation.id, false);
    const restored = SessionRepo.get(delegation.id);
    if (restored) broadcastSessionChanged(restored);
  }

  const itemNumber = delegation.botItemId
    ? botItemService.get(callerBot.id, delegation.botItemId)?.number
    : undefined;

  const effectiveParentSessionId = delegation.parentSessionId ?? input.parentSessionId;
  const runId = uid();
  const messageId = `bd_${runId}`;
  const startedAt = Date.now();
  const originRef = resolveBotTaskOriginPrompt(effectiveParentSessionId, delegation.id);
  activeDelegations.set(delegation.id, {
    runId,
    messageId,
    botId: callerBot.id,
    callerBotName: callerBot.name,
    parentSessionId: effectiveParentSessionId,
    targetBotId: targetBot.id,
    targetBotName: targetBot.name,
    targetBotAvatar: targetBot.avatar,
    title: delegation.title,
    isFollowUp: true,
    startedAt,
    lastActivityPushAt: startedAt,
    itemNumber,
    ...(originRef ? { originUserMessageId: originRef.originUserMessageId, originPromptSnippet: originRef.originPromptSnippet } : {}),
    messages: new Map(),
    settled: false,
  });

  publishDelegationCard(
    effectiveParentSessionId,
    {
      runId,
      messageId,
      botId: callerBot.id,
      targetBotId: targetBot.id,
      targetBotName: targetBot.name,
      targetBotAvatar: targetBot.avatar,
      delegationSessionId: delegation.id,
      title: delegation.title,
      status: "running",
      isFollowUp: true,
      startedAt,
      ...(originRef ? { originUserMessageId: originRef.originUserMessageId, originPromptSnippet: originRef.originPromptSnippet } : {}),
    },
    true,
  );

  const visibleFollowUp = `[Follow-up from @${callerBot.name}]\n\n${input.message}`;
  const modelPrompt = [
    `<mcode-delegated-followup fromBot="${callerBot.name}" fromBotId="${callerBot.id}">`,
    input.message,
    "</mcode-delegated-followup>",
    "",
    `Handle this follow-up instruction for **${callerBot.name}** (forward to your existing Worker via \`bot_worker_send\` if continuing prior project work) and return a concise final update once done.`,
  ].join("\n");

  try {
    const followUpId = `u_${uid()}`;
    const followUpAt = Date.now();
    const followUpBlocks = [{ kind: "text", text: visibleFollowUp }];
    MessageRepo.upsertMany([
      {
        id: followUpId,
        sessionId: delegation.id,
        role: "user",
        content: followUpBlocks,
        createdAt: followUpAt,
      },
    ]);
    await executeSendTurn(
      {
        sessionId: delegation.id,
        prompt: modelPrompt,
        userMessage: {
          id: followUpId,
          createdAt: followUpAt,
          blocks: followUpBlocks,
        },
      },
      "bot-delegation-followup",
    );
    emitBotUpdated(callerBot.id);
    emitBotUpdated(targetBot.id);
    return {
      delegationSessionId: delegation.id,
      targetBotId: targetBot.id,
      targetBotName: targetBot.name,
      status: "running",
    };
  } catch (err) {
    activeDelegations.delete(delegation.id);
    publishDelegationCard(
      effectiveParentSessionId,
      {
        runId,
        messageId,
        botId: callerBot.id,
        targetBotId: targetBot.id,
        targetBotName: targetBot.name,
        targetBotAvatar: targetBot.avatar,
        delegationSessionId: delegation.id,
        title: delegation.title,
        status: "failed",
        isFollowUp: true,
        startedAt,
        finishedAt: Date.now(),
        errorMessage: (err as Error).message,
      },
      true,
    );
    throw err;
  }
}

export function listAllDelegationsForBot(botId: string): Array<{
  delegationSessionId: string;
  direction: "outgoing" | "incoming";
  callerBotId?: string;
  callerBotName?: string;
  targetBotId: string;
  targetBotName: string;
  targetBotSlug: string;
  title: string;
  status: Session["status"];
  running: boolean;
  parentSessionId: string | null;
  updatedAt: number;
}> {
  const botsById = new Map(BotRepo.list().map((b) => [b.id, b]));
  const runningSet = new Set(runtimeManager.runningSessionIds());
  const out = SessionRepo.listDelegationsByCallerBotSlim(botId, true).map((s) => {
    const targetBot = s.botId ? botsById.get(s.botId) : undefined;
    return {
      delegationSessionId: s.id,
      direction: "outgoing" as const,
      callerBotId: botId,
      callerBotName: botsById.get(botId)?.name,
      targetBotId: s.botId ?? "",
      targetBotName: targetBot?.name ?? s.botId ?? "Bot",
      targetBotSlug: targetBot?.slug ?? "",
      title: s.title,
      status: s.status,
      running: activeDelegations.has(s.id) || runningSet.has(s.id),
      parentSessionId: s.parentSessionId ?? null,
      updatedAt: s.updatedAt,
    };
  });
  const selfBot = botsById.get(botId);
  const incoming = SessionRepo.listByBotSlim(botId, false, true)
    .filter((s) => s.botRole === "delegated")
    .map((s) => {
      const parentSess = s.parentSessionId ? SessionRepo.getSlim(s.parentSessionId) : null;
      const callerBot = parentSess?.botId ? botsById.get(parentSess.botId) : undefined;
      return {
        delegationSessionId: s.id,
        direction: "incoming" as const,
        ...(callerBot ? { callerBotId: callerBot.id, callerBotName: callerBot.name } : {}),
        targetBotId: botId,
        targetBotName: selfBot?.name ?? botId,
        targetBotSlug: selfBot?.slug ?? "",
        title: s.title,
        status: s.status,
        running: activeDelegations.has(s.id) || runningSet.has(s.id),
        parentSessionId: s.parentSessionId ?? null,
        updatedAt: s.updatedAt,
      };
    });
  return [...out, ...incoming].sort((a, b) => b.updatedAt - a.updatedAt);
}

export function listBotDelegations(callerBotId: string): BotDelegationSummary[] {
  const botsById = new Map(BotRepo.list().map((b) => [b.id, b]));
  const runningSet = new Set(runtimeManager.runningSessionIds());
  return SessionRepo.listDelegationsByCallerBotSlim(callerBotId).map((s) => {
    const targetBot = s.botId ? botsById.get(s.botId) : undefined;
    return {
      delegationSessionId: s.id,
      targetBotId: s.botId ?? "",
      targetBotName: targetBot?.name ?? s.botId ?? "Bot",
      targetBotSlug: targetBot?.slug ?? "",
      title: s.title,
      status: s.status,
      running: activeDelegations.has(s.id) || runningSet.has(s.id),
      botItemId: s.botItemId ?? null,
      updatedAt: s.updatedAt,
    };
  });
}

function cascadeStopChildren(sessionId: string): void {
  // 1. Recursively stop nested downstream delegations
  const nested: Array<{ delegationSessionId: string; callerBotId: string }> = [];
  for (const [childSessId, childTrack] of activeDelegations.entries()) {
    if (!childTrack.settled && childTrack.parentSessionId === sessionId) {
      nested.push({ delegationSessionId: childSessId, callerBotId: childTrack.botId });
    }
  }
  for (const n of nested) {
    stopBotDelegation(n.callerBotId, n.delegationSessionId);
  }
  // 2. Stop all active Workers spawned by this delegated session
  stopAllWorkersForParent(sessionId);
  // 3. Drop any queued wakeups targeting this session
  clearPendingWakeupsForSession(sessionId);
}

export function stopBotDelegation(callerBotId: string, delegationSessionId: string): void {
  const track = activeDelegations.get(delegationSessionId);
  const delegation = SessionRepo.get(delegationSessionId);
  const parentSess = delegation?.parentSessionId ? SessionRepo.get(delegation.parentSessionId) : null;

  const ownedByCaller =
    (track && track.botId === callerBotId) ||
    (delegation &&
      delegation.kind === "bot" &&
      delegation.botRole === "delegated" &&
      parentSess?.botId === callerBotId);

  if (!ownedByCaller) {
    throw new Error(`Delegated session not found for this Bot: ${delegationSessionId}`);
  }

  cascadeStopChildren(delegationSessionId);
  runtimeManager.interrupt(delegationSessionId);

  // If the delegated Bot was idle waiting on a Worker/child delegation, `interrupt`
  // won't emit `turn.done` — settle immediately so the card & caller Bot recover.
  if (track && !track.settled) {
    settleDelegation(delegationSessionId, track, "interrupted");
  } else {
    emitBotUpdated(callerBotId);
    if (delegation?.botId) emitBotUpdated(delegation.botId);
  }
}
