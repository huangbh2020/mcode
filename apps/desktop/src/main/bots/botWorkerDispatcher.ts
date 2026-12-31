/**
 * BotWorkerDispatcher — coordinator-to-worktree-worker lifecycle & wakeups.
 *
 * When a Bot coordinator delegates repository work via `bot_worker_start`:
 *  1. Validates the target project is within the Bot's authorized project scope.
 *  2. Creates an isolated `kind="bot-worker"` session with `envMode="worktree"`
 *     and `wtStyle="branch"` so the worker runs in its own `mcode/*` git branch
 *     without touching the user's active checkout.
 *  3. Watches `RuntimeManager.addObserver` for worker completion (`turn.done` /
 *     `error`), records the summary on any linked `BotItem`, and wakes the
 *     parent Bot coordinator session (queuing if the parent is currently busy).
 *  4. Also runs the post-turn `enforceForgetBlocklist` memory guard whenever
 *     any `kind="bot"` session finishes a turn.
 */
import { IPC } from "@contracts/ipc";
import { BOT_HOME_PROJECT_ID, type Bot, type BotWorkerCapability } from "@contracts/bot";
import type {
  BotWorkerCardPayload,
  BotWorkerWorktreeState,
  RuntimeEvent,
  TurnReplyQuote,
} from "@contracts/runtime";
import type { MessageRecord, Session } from "@contracts/session";
import { BotRepo } from "@main/store/botRepositories.js";
import { MessageRepo, ProjectRepo, SessionRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { executeSendTurn } from "@main/claude/sessionActions.js";
import { broadcastRuntimeEvent, broadcastSessionChanged } from "@main/lib/sessionSync.js";
import { providerRegistry } from "@main/providers/registry.js";
import { sendToRenderer } from "@main/window.js";
import { uid } from "@main/utils.js";
import { log } from "@main/lib/logger.js";
import { getEnabledPluginApps } from "@main/pluginApp/store.js";
import { listWorktrees, removeWorktree, worktreeStatus } from "@main/lib/worktreeOps.js";
import { botManager } from "./BotManager.js";
import { botItemService } from "./botItemService.js";
import { reconcileBotHomeAfterTurn } from "./botMemoryService.js";
import { resolveBotTaskOriginPrompt } from "./botOriginPrompt.js";
import { resolveWorkerForwardedPlugins } from "./botPluginForwarding.js";
import { patchTidyState } from "./botTidyService.js";
import { getDb } from "@main/store/db.js";
import {
  BOT_HOME_DEFAULT_AUTO_ROLLOVER_TOKENS,
  buildSoulBootstrapFallbackGreeting,
  buildSoulBootstrapPrompt,
  buildSoulBootstrapVisibleText,
} from "./botPreamble.js";
import {
  buildCompactWorkerExcerpt,
  formatWorktreeReportLine,
  mergeWorkerCapabilities,
  recordPendingRelayedReport,
} from "./botTokenOpts.js";
import {
  formatCompactModelName,
  probeWorkerProviders,
  resolveWorkerModelDisplay,
  resolveWorkerProviderSelection,
} from "./botWorkerProviders.js";

export const MAX_CONCURRENT_WORKERS_PER_BOT = 5;
const WORKER_TEXT_CAPTURE_CAP = 24_000;
/** Cap the excerpt injected into Coordinator wakeup prompts so `bot:home` does
 *  not balloon to 250K–350K context from verbose Worker reports (full output
 *  remains persisted on the Worker card and inside the Worker session). */
const WORKER_WAKEUP_EXCERPT_CAP = 2_000;
/** Debounce window to coalesce back-to-back completions from parallel Workers
 *  into a single Coordinator wakeup turn. */
const WORKER_WAKEUP_COALESCE_MS = 2_500;
const WORKER_LIVE_ACTIVITY_THROTTLE_MS = 600;

interface ActiveWorkerTrack {
  runId: string;
  messageId: string;
  botId: string;
  parentSessionId: string;
  projectId: string;
  projectName: string;
  title: string;
  providerId: string;
  providerName: string;
  model: string;
  modelLabel?: string;
  isFollowUp: boolean;
  isInit?: boolean;
  startedAt: number;
  lastActivityPushAt: number;
  liveActivity?: string;
  itemNumber?: number;
  originUserMessageId?: string;
  originPromptSnippet?: string;
  messages: Map<string, string>;
  settled: boolean;
}

export interface DispatchWorkerInput {
  botId: string;
  parentSessionId: string;
  projectId?: string;
  title: string;
  spec: string;
  /** Execution isolation mode: `"local"` skips creating a Git worktree/branch
   *  for lightweight read-only / browser / research tasks; `"worktree"` (default)
   *  isolates edits on a dedicated `mcode/*` branch. */
  mode?: "worktree" | "local";
  itemNumber?: number;
  providerId?: string;
  model?: string;
  effort?: string;
  pluginKeys?: string[];
  capabilities?: BotWorkerCapability[];
}

export interface DispatchWorkerResult {
  workerSessionId: string;
  projectId: string;
  projectName: string;
  providerId: string;
  providerName: string;
  model: string;
  worktreePath: string | null;
  worktreeBranch?: string | null;
  worktreeState?: BotWorkerWorktreeState | null;
  executionMode: "worktree" | "local";
  status: "running";
  itemNumber?: number;
  pluginKeys?: string[];
}

export interface BotWorkerSummary {
  sessionId: string;
  title: string;
  projectId: string;
  projectName: string;
  providerId: string;
  providerName: string;
  model: string;
  status: Session["status"];
  running: boolean;
  worktreePath: string | null;
  worktreeBranch?: string | null;
  worktreeState?: BotWorkerWorktreeState | null;
  executionMode: "worktree" | "local";
  botItemId: string | null;
  modifiedFiles: string[];
  /** Latest reported context-window occupancy (helps Coordinator decide whether
   *  to reuse via `bot_worker_send` or start a fresh Worker). */
  usedTokens?: number;
  updatedAt: number;
}

interface PendingWakeupEntry {
  prompt: string;
  replyTo?: TurnReplyQuote[];
  userMessage?: {
    id: string;
    createdAt: number;
    blocks: unknown[];
  };
}

const activeWorkers = new Map<string, ActiveWorkerTrack>();
const pendingParentWakeups = new Map<string, PendingWakeupEntry[]>();
/** Count of `flushPendingWakeups` 50ms timers currently in flight per session. */
const scheduledWakeups = new Map<string, number>();
const scheduledWakeupTimers = new Map<string, Set<ReturnType<typeof setTimeout>>>();
/** Count of `wakeBotSession` calls currently awaiting `executeSendTurn` per session. */
const inFlightWakeups = new Map<string, number>();
/** In-memory record of `on-mention` plugin keys activated on each Worker
 *  session so follow-up `bot_worker_send` calls keep them active even after
 *  `WORKER_IDLE_DISPOSE_MS` tears down `RuntimeManager` state. (Zero SQLite
 *  migration — cleared on bot cleanup or app restart.) */
const workerActivatedPluginKeys = new Map<string, Set<string>>();
/** In-memory record of scoped execution MCP capabilities activated on each
 *  Worker session so follow-up `bot_worker_send` turns keep them even after
 *  `WORKER_IDLE_DISPOSE_MS` tears down `RuntimeManager` state. */
const workerActivatedCapabilities = new Map<string, Set<BotWorkerCapability>>();
/** Debounced auto-rollover timers for `bot:home` sessions after a turn finishes. */
const autoRolloverTimers = new Map<string, ReturnType<typeof setTimeout>>();
let observerAttached = false;
let detachObserver: (() => void) | null = null;

function listEnabledApprovedPluginKeys(): Set<string> {
  return new Set(
    getEnabledPluginApps()
      .filter((entry) => entry.info.approved)
      .map((entry) => entry.info.key),
  );
}

function recordWorkerPluginKeys(workerSessionId: string, pluginKeys: readonly string[]): void {
  if (pluginKeys.length === 0) return;
  const set = workerActivatedPluginKeys.get(workerSessionId) ?? new Set<string>();
  for (const key of pluginKeys) {
    if (key) set.add(key);
  }
  if (set.size > 0) {
    workerActivatedPluginKeys.set(workerSessionId, set);
  }
}

export function clearWorkerPluginState(workerSessionId: string): void {
  workerActivatedPluginKeys.delete(workerSessionId);
  workerActivatedCapabilities.delete(workerSessionId);
}

function recordWorkerCapabilities(
  workerSessionId: string,
  capabilities: readonly BotWorkerCapability[],
): void {
  if (capabilities.length === 0) return;
  const set = workerActivatedCapabilities.get(workerSessionId) ?? new Set<BotWorkerCapability>();
  for (const cap of capabilities) set.add(cap);
  if (set.size > 0) workerActivatedCapabilities.set(workerSessionId, set);
}

interface WorkerObserverBridge {
  onWorkerActivity?: (parentSessionId: string, workerTitle: string, activity: string) => void;
  onWorkerSettled?: (parentSessionId: string) => void;
}
let workerObserverBridge: WorkerObserverBridge | null = null;

/** Allow peer-bot delegation tracking to observe nested worker activity & settlement
 *  without introducing circular module dependencies. */
export function registerWorkerObserverBridge(bridge: WorkerObserverBridge | null): void {
  workerObserverBridge = bridge;
}

export type WakeupFailureListener = (sessionId: string, reason: string) => void;
const wakeupFailureListeners = new Set<WakeupFailureListener>();

/** Subscribe to skipped/failed coordinator wakeups so `AutomationScheduler`
 *  can re-check waiting runs without introducing circular module dependencies.
 *  Returns an unsubscribe callback. */
export function addWakeupFailureListener(fn: WakeupFailureListener): () => void {
  wakeupFailureListeners.add(fn);
  return () => {
    wakeupFailureListeners.delete(fn);
  };
}

function notifyWakeupFailure(sessionId: string, reason: string): void {
  for (const fn of Array.from(wakeupFailureListeners)) {
    try {
      fn(sessionId, reason);
    } catch (err) {
      log.warn(`bot-worker: wakeup failure listener threw: ${(err as Error).message}`);
    }
  }
}

function incrementCount(map: Map<string, number>, sessionId: string): void {
  map.set(sessionId, (map.get(sessionId) ?? 0) + 1);
}

function decrementCount(map: Map<string, number>, sessionId: string): void {
  const cur = map.get(sessionId) ?? 0;
  if (cur <= 1) map.delete(sessionId);
  else map.set(sessionId, cur - 1);
}

function clearScheduledWakeupsForSession(sessionId: string): void {
  const timers = scheduledWakeupTimers.get(sessionId);
  if (timers) {
    for (const t of timers) clearTimeout(t);
    scheduledWakeupTimers.delete(sessionId);
  }
  scheduledWakeups.delete(sessionId);
}

export function hasActiveWorkersForParent(parentSessionId: string): boolean {
  for (const track of activeWorkers.values()) {
    if (!track.settled && track.parentSessionId === parentSessionId) return true;
  }
  return false;
}

export function countActiveWorkersForParent(parentSessionId: string): number {
  let count = 0;
  for (const track of activeWorkers.values()) {
    if (!track.settled && track.parentSessionId === parentSessionId) count++;
  }
  return count;
}

export function hasPendingWakeupsForSession(sessionId: string): boolean {
  const q = pendingParentWakeups.get(sessionId);
  return Boolean(q && q.length > 0);
}

export function hasPendingOrInFlightWakeupsForSession(sessionId: string): boolean {
  if (hasPendingWakeupsForSession(sessionId)) return true;
  if ((scheduledWakeups.get(sessionId) ?? 0) > 0) return true;
  if ((inFlightWakeups.get(sessionId) ?? 0) > 0) return true;
  return false;
}

export function clearPendingWakeupsForSession(sessionId: string): void {
  pendingParentWakeups.delete(sessionId);
  clearScheduledWakeupsForSession(sessionId);
}

/** Stop active workers and drop in-memory tracking / queued wakeups owned by `botId`. */
export function cleanupWorkersForBot(botId: string): void {
  for (const [workerSessionId, track] of Array.from(activeWorkers.entries())) {
    if (track.botId === botId) {
      track.settled = true;
      activeWorkers.delete(workerSessionId);
      workerActivatedPluginKeys.delete(workerSessionId);
      try {
        runtimeManager.interrupt(workerSessionId);
      } catch {
        // ignore
      }
    }
  }
  const ownedSessionIds = new Set(SessionRepo.listByBot(botId, true, true).map((s) => s.id));
  for (const sid of ownedSessionIds) {
    pendingParentWakeups.delete(sid);
    clearScheduledWakeupsForSession(sid);
    workerActivatedPluginKeys.delete(sid);
    cancelWorkerDispose(sid);
  }
}

/** Interrupt every active worker session directly parented by `parentSessionId`. */
export function stopAllWorkersForParent(parentSessionId: string): number {
  const targets: Array<{ workerSessionId: string; botId: string }> = [];
  for (const [workerSessionId, track] of activeWorkers.entries()) {
    if (!track.settled && track.parentSessionId === parentSessionId) {
      targets.push({ workerSessionId, botId: track.botId });
    }
  }
  for (const t of targets) {
    try {
      runtimeManager.interrupt(t.workerSessionId);
      emitBotUpdated(t.botId);
    } catch {
      // ignore
    }
  }
  return targets.length;
}

function emitBotUpdated(botId: string): void {
  sendToRenderer(IPC.BOT_EVENT, {
    channel: IPC.BOT_EVENT,
    botId,
    kind: "updated",
  });
}

function summarizeToolActivity(toolName: string, input: unknown): string {
  const cleanName = toolName.replace(/^mcp_[^_]+_/, "").replace(/^mcp__[^_]+__/, "");
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    const pathVal =
      typeof rec.file_path === "string"
        ? rec.file_path
        : typeof rec.Path === "string"
          ? rec.Path
          : typeof rec.path === "string"
            ? rec.path
            : undefined;
    if (pathVal) {
      const base = pathVal.split(/[\\/]/).pop() || pathVal;
      return `${cleanName} · ${base}`;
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

/** Persist (when `persist=true`) and broadcast the inline Worker status/report
 *  card into the parent Bot contact's chat stream. */
function publishWorkerCard(
  parentSessionId: string,
  card: BotWorkerCardPayload,
  persist: boolean,
): void {
  if (persist) {
    try {
      const record: MessageRecord = {
        id: card.messageId,
        sessionId: parentSessionId,
        role: "system",
        content: {
          blocks: [{ kind: "bot-worker", ...card }],
        },
        createdAt: card.startedAt,
      };
      MessageRepo.upsertMany([record]);
    } catch (err) {
      log.warn(`bot-worker: failed to persist worker card ${card.messageId}: ${(err as Error).message}`);
    }
  }
  broadcastRuntimeEvent({
    type: "bot.worker.update",
    sessionId: parentSessionId,
    card,
  });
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

/** Deliver a wakeup prompt to a Bot coordinator session; queues it if the
 *  parent session is currently mid-turn so we never collide on `sendTurn`. */
export async function wakeBotSession(
  sessionId: string,
  prompt: string,
  replyTo?: TurnReplyQuote[],
  userMessage?: {
    id: string;
    createdAt: number;
    blocks: unknown[];
  },
): Promise<void> {
  const sess = SessionRepo.getSlim(sessionId);
  if (!sess) {
    log.info(`bot-worker: skipped wakeup for missing session ${sessionId}`);
    notifyWakeupFailure(sessionId, "会话不存在");
    return;
  }
  if (sess.archived) {
    log.info(`bot-worker: skipped wakeup for archived session ${sessionId}`);
    notifyWakeupFailure(sessionId, "会话已归档");
    return;
  }
  if (sess.kind === "bot" && sess.botId) {
    const ownerBot = BotRepo.get(sess.botId);
    if (!ownerBot || ownerBot.paused) {
      const reason = !ownerBot ? "Bot 已删除" : "Bot 已暂停";
      log.info(
        `bot-worker: skipped wakeup for ${!ownerBot ? "missing" : "paused"} bot session ${sessionId}`,
      );
      notifyWakeupFailure(sessionId, reason);
      return;
    }
  }

  const enqueueWakeup = () => {
    const q = pendingParentWakeups.get(sessionId) ?? [];
    q.push({
      prompt,
      ...(replyTo && replyTo.length > 0 ? { replyTo } : {}),
      ...(userMessage ? { userMessage } : {}),
    });
    pendingParentWakeups.set(sessionId, q);
    log.info(`bot-worker: queued wakeup for busy bot session ${sessionId} (queue=${q.length})`);
  };

  if (runtimeManager.isSessionBusy(sessionId)) {
    enqueueWakeup();
    return;
  }

  incrementCount(inFlightWakeups, sessionId);
  let inFlightReleased = false;
  const releaseInFlight = () => {
    if (inFlightReleased) return;
    inFlightReleased = true;
    decrementCount(inFlightWakeups, sessionId);
  };

  const wakeT0 = performance.now();
  try {
    await executeSendTurn(
      { sessionId, prompt, ...(userMessage ? { userMessage } : {}) },
      "bot-wakeup",
      replyTo && replyTo.length > 0 ? { replyTo } : undefined,
    );
    const wakeDt = performance.now() - wakeT0;
    if (wakeDt >= 100) {
      log.info(`perf: bot-wakeup ${sessionId} ${wakeDt.toFixed(1)}ms`);
    }
  } catch (err) {
    const msg = (err as Error).message;
    // Narrow race between `isSessionBusy()` and `sendTurn()` acquiring `inFlightStart`:
    // re-queue instead of silently dropping the worker/delegation completion report.
    if (/currently running/i.test(msg)) {
      enqueueWakeup();
      releaseInFlight();
      if (!runtimeManager.isSessionBusy(sessionId)) {
        flushPendingWakeups(sessionId);
      }
      return;
    }
    releaseInFlight();
    log.warn(`bot-worker: failed to wake bot session ${sessionId}: ${msg}`);
    notifyWakeupFailure(sessionId, msg);
  } finally {
    releaseInFlight();
  }
}

function flushPendingWakeups(sessionId: string, delayMs = 50): void {
  const q = pendingParentWakeups.get(sessionId);
  if (!q || q.length === 0) return;
  pendingParentWakeups.delete(sessionId);
  const combined = q.map((item) => item.prompt).join("\n\n---\n\n");
  const mergedReplyTo = q.flatMap((item) => item.replyTo ?? []);
  const queuedUserBlocks = q.flatMap((item) => item.userMessage?.blocks ?? []);
  const firstUserMsg = q.find((item) => item.userMessage)?.userMessage;
  const mergedUserMessage =
    firstUserMsg && queuedUserBlocks.length > 0
      ? {
          id: firstUserMsg.id,
          createdAt: firstUserMsg.createdAt,
          blocks: queuedUserBlocks,
        }
      : undefined;
  // Hold the session in `scheduledWakeups` across the macrotask handoff
  // so `hasPendingOrInFlightWakeupsForSession` never observes a false empty gap.
  incrementCount(scheduledWakeups, sessionId);
  const timerSet =
    scheduledWakeupTimers.get(sessionId) ?? new Set<ReturnType<typeof setTimeout>>();
  const timer = setTimeout(() => {
    timerSet.delete(timer);
    if (timerSet.size === 0) scheduledWakeupTimers.delete(sessionId);
    // Decrement synchronously before calling `wakeBotSession` so a synchronous
    // skip/failure notification observes the true remaining wakeup count.
    decrementCount(scheduledWakeups, sessionId);
    void wakeBotSession(
      sessionId,
      combined,
      mergedReplyTo.length > 0 ? mergedReplyTo : undefined,
      mergedUserMessage,
    );
  }, delayMs);
  timerSet.add(timer);
  scheduledWakeupTimers.set(sessionId, timerSet);
}

/** Queue a worker completion report and flush after `WORKER_WAKEUP_COALESCE_MS`
 *  so parallel workers finishing close together coalesce into ONE Coordinator
 *  wakeup turn instead of multiple full-context round-trips. */
function enqueueCoalescedWakeup(
  sessionId: string,
  prompt: string,
  replyTo?: TurnReplyQuote[],
): void {
  const q = pendingParentWakeups.get(sessionId) ?? [];
  q.push({
    prompt,
    ...(replyTo && replyTo.length > 0 ? { replyTo } : {}),
  });
  pendingParentWakeups.set(sessionId, q);
  if (runtimeManager.isSessionBusy(sessionId)) {
    log.info(`bot-worker: queued coalesced wakeup for busy bot session ${sessionId} (queue=${q.length})`);
    return;
  }
  // Reset any existing debounce timer for this session so newly arriving sibling
  // completions join the same coalesced batch.
  clearScheduledWakeupsForSession(sessionId);
  incrementCount(scheduledWakeups, sessionId);
  const timerSet = new Set<ReturnType<typeof setTimeout>>();
  const timer = setTimeout(() => {
    timerSet.delete(timer);
    if (timerSet.size === 0) scheduledWakeupTimers.delete(sessionId);
    decrementCount(scheduledWakeups, sessionId);
    flushPendingWakeups(sessionId, 0);
  }, WORKER_WAKEUP_COALESCE_MS);
  timerSet.add(timer);
  scheduledWakeupTimers.set(sessionId, timerSet);
}

function cancelAutoRollover(sessionId: string): void {
  const existing = autoRolloverTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
    autoRolloverTimers.delete(sessionId);
  }
}

/** Check after an idle `bot:home` turn settles whether its context window has
 *  crossed `autoRolloverTokens` (default 70K). If idle with no active workers
 *  or pending wakeups, inserts a `context-divider` and disposes the bloated
 *  provider host so subsequent turns start fresh at ~15K–25K instead of
 *  snowballing to 250K–350K. */
function scheduleAutoRolloverIfNeeded(sessionId: string, botId: string): void {
  cancelAutoRollover(sessionId);
  const timer = setTimeout(() => {
    autoRolloverTimers.delete(sessionId);
    const bot = BotRepo.get(botId);
    if (!bot || bot.paused) return;
    const threshold = bot.prefs.autoRolloverTokens ?? BOT_HOME_DEFAULT_AUTO_ROLLOVER_TOKENS;
    if (threshold <= 0) return;

    const sess = SessionRepo.get(sessionId);
    if (!sess || sess.archived || sess.kind !== "bot" || sess.botRole !== "home") return;
    const usedTokens = sess.contextSnapshot?.usedTokens ?? 0;
    if (usedTokens < threshold) return;
    if (
      runtimeManager.isSessionBusy(sessionId) ||
      hasActiveWorkersForParent(sessionId) ||
      hasPendingOrInFlightWakeupsForSession(sessionId)
    ) {
      return;
    }

    log.info(
      `bot-home: auto-rolling over context for ${bot.slug} (session=${sessionId}, usedTokens=${usedTokens} >= ${threshold})`,
    );
    void botManager
      .resetContext(
        { id: bot.id, sessionId, reason: "auto" },
        {
          isRunning: (id) => runtimeManager.isSessionBusy(id),
          disposeSession: (id) => runtimeManager.dispose(id),
        },
      )
      .catch((err) => {
        log.warn(`bot-home: auto-rollover skipped for ${sessionId}: ${(err as Error).message}`);
      });
  }, 4_500);
  timer.unref?.();
  autoRolloverTimers.set(sessionId, timer);
}

interface WorkerWorktreeSnapshot {
  worktreePath: string | null;
  worktreeBranch: string | null;
  worktreeState: BotWorkerWorktreeState | null;
}

function deriveWorktreeSnapshotState(
  wtInfo: { missing: boolean; dirty: boolean; merged: boolean; branch: string } | null,
): { state: BotWorkerWorktreeState; branch: string | null } {
  if (!wtInfo) return { state: "missing", branch: null };
  if (wtInfo.missing) return { state: "missing", branch: wtInfo.branch || null };
  if (wtInfo.dirty) return { state: "dirty", branch: wtInfo.branch || null };
  if (wtInfo.merged) return { state: "merged", branch: wtInfo.branch || null };
  return { state: "unmerged", branch: wtInfo.branch || null };
}

async function probeWorkerWorktreeInfo(
  workerSession: Session | undefined,
): Promise<WorkerWorktreeSnapshot> {
  if (
    !workerSession ||
    workerSession.envMode !== "worktree" ||
    !workerSession.worktreePath
  ) {
    return { worktreePath: null, worktreeBranch: null, worktreeState: null };
  }
  const worktreePath = workerSession.worktreePath;
  const project = ProjectRepo.get(workerSession.projectId);
  if (!project?.path) {
    return { worktreePath, worktreeBranch: null, worktreeState: null };
  }
  try {
    const wtInfo = await worktreeStatus(project.path, worktreePath);
    const derived = deriveWorktreeSnapshotState(wtInfo);
    return {
      worktreePath,
      worktreeBranch: derived.branch,
      worktreeState: derived.state,
    };
  } catch (err) {
    log.warn(
      `bot-worker: failed to probe worktree status for ${workerSession.id} (${worktreePath}): ${(err as Error).message}`,
    );
    return { worktreePath, worktreeBranch: null, worktreeState: null };
  }
}

function settleWorker(
  workerSessionId: string,
  track: ActiveWorkerTrack,
  outcome: "completed" | "failed" | "interrupted",
  errorMessage?: string,
): void {
  if (track.settled) return;
  track.settled = true;
  activeWorkers.delete(workerSessionId);

  const workerSession = SessionRepo.get(workerSessionId);
  const worktreePath = workerSession?.worktreePath ?? null;
  if (
    !track.isInit &&
    workerSession?.envMode === "worktree" &&
    worktreePath
  ) {
    void probeWorkerWorktreeInfo(workerSession).then((wt) => {
      finalizeWorkerSettlement(workerSessionId, workerSession, track, outcome, wt, errorMessage);
    });
    return;
  }
  finalizeWorkerSettlement(
    workerSessionId,
    workerSession,
    track,
    outcome,
    { worktreePath, worktreeBranch: null, worktreeState: null },
    errorMessage,
  );
}

function finalizeWorkerSettlement(
  workerSessionId: string,
  workerSession: Session | undefined,
  track: ActiveWorkerTrack,
  outcome: "completed" | "failed" | "interrupted",
  wt: WorkerWorktreeSnapshot,
  errorMessage?: string,
): void {
  const worktreePath = wt.worktreePath;
  const modifiedFiles = (workerSession?.turnFiles ?? []).map((f) => f.filePath);
  const finalText = extractFinalOutput(track.messages);
  const excerpt = buildCompactWorkerExcerpt(finalText, WORKER_WAKEUP_EXCERPT_CAP);

  const finalModel =
    (track.model && track.model !== "default" ? track.model : null) ??
    workerSession?.contextSnapshot?.model ??
    (workerSession?.model && workerSession.model !== "default" ? workerSession.model : null) ??
    track.model;
  const finalModelLabel = track.modelLabel ?? formatCompactModelName(finalModel);

  const finishedAt = Date.now();
  // Update the inline Worker/Init card inside the Bot's chat reply stream with the
  // settled status and full report (persisted in SQLite so reload keeps it).
  publishWorkerCard(
    track.parentSessionId,
    {
      runId: track.runId,
      messageId: track.messageId,
      botId: track.botId,
      workerSessionId,
      projectId: track.projectId,
      projectName: track.projectName,
      title: track.title,
      providerId: track.providerId,
      providerName: track.providerName,
      ...(finalModel && finalModel !== "default" ? { model: finalModel } : {}),
      ...(finalModelLabel ? { modelLabel: finalModelLabel } : {}),
      status: outcome,
      ...(track.isFollowUp ? { isFollowUp: true } : {}),
      ...(track.isInit ? { isInit: true } : {}),
      startedAt: track.startedAt,
      finishedAt,
      report: finalText || undefined,
      ...(track.originUserMessageId ? { originUserMessageId: track.originUserMessageId } : {}),
      ...(track.originPromptSnippet ? { originPromptSnippet: track.originPromptSnippet } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      ...(track.isInit
        ? {}
        : {
            ...(modifiedFiles.length > 0 ? { modifiedFiles } : {}),
            worktreePath,
            ...(wt.worktreeBranch ? { worktreeBranch: wt.worktreeBranch } : {}),
            ...(wt.worktreeState ? { worktreeState: wt.worktreeState } : {}),
            executionMode:
              workerSession?.envMode === "worktree" && worktreePath ? "worktree" : "local",
          }),
    },
    true,
  );

  // Isolated first-launch SOUL initialization session: reconcile SOUL.md guards,
  // do NOT wake a second LLM turn, and post the closing greeting directly into
  // the Home Chat.
  if (track.isInit) {
    const ownerBot = BotRepo.get(track.botId);
    if (ownerBot) {
      const homeDir = botManager.getBotHomeDir(ownerBot);
      const baseline = botManager.consumeTurnBaseline(workerSessionId);
      void reconcileBotHomeAfterTurn(homeDir, baseline, workerSessionId, { isTidyTurn: false })
        .then((res) => {
          if (res.restoredNeverCount > 0) {
            log.warn(`bot-soul: restored ${res.restoredNeverCount} dropped ## Never rule(s) during init for ${ownerBot.slug}`);
          }
        })
        .catch((err) => {
          log.warn(`bot-init: post-init SOUL reconcile failed: ${(err as Error).message}`);
        });
    }
    if (outcome === "completed") {
      botManager.markFirstRunCompleted(track.botId);
      const greetingText =
        finalText ||
        (ownerBot
          ? buildSoulBootstrapFallbackGreeting(ownerBot)
          : "你好！我已完成初始化，有什么我可以帮你处理的？");
      const greetingId = `msg_init_${track.runId}`;
      const greetingAt = finishedAt + 1;
      try {
        MessageRepo.upsertMany([
          {
            id: greetingId,
            sessionId: track.parentSessionId,
            role: "assistant",
            content: { blocks: [{ kind: "text", text: greetingText }] },
            createdAt: greetingAt,
          },
        ]);
      } catch (err) {
        log.warn(`bot-init: failed to persist greeting message: ${(err as Error).message}`);
      }
      broadcastRuntimeEvent({
        type: "text.delta",
        sessionId: track.parentSessionId,
        messageId: greetingId,
        text: greetingText,
      });
      if (!runtimeManager.runningSessionIds().includes(track.parentSessionId)) {
        broadcastRuntimeEvent({
          type: "turn.done",
          sessionId: track.parentSessionId,
          reason: "end_turn",
          endedAt: greetingAt,
        });
      }
    }
    emitBotUpdated(track.botId);
    workerObserverBridge?.onWorkerSettled?.(track.parentSessionId);
    // Release the one-shot `init` provider host process on the next macrotask
    // (after `turn.done` unwinds cleanly) so it never squats in the LRU pool
    // for 10 minutes or duplicates the Home Chat's host process.
    setTimeout(() => {
      try {
        runtimeManager.dispose(workerSessionId);
      } catch {
        // ignore disposal errors on teardown
      }
    }, 0);
    return;
  }

  const linkMeta: Record<string, unknown> = {
    projectId: track.projectId,
    projectName: track.projectName,
    providerId: track.providerId,
    providerName: track.providerName,
    model: finalModel,
    ...(finalModelLabel ? { modelLabel: finalModelLabel } : {}),
    worktreePath,
    ...(wt.worktreeBranch ? { worktreeBranch: wt.worktreeBranch } : {}),
    ...(wt.worktreeState ? { worktreeState: wt.worktreeState } : {}),
    outcome,
    modifiedFileCount: modifiedFiles.length,
  };

  if (track.itemNumber !== undefined) {
    const commentLine =
      outcome === "failed"
        ? `Worker "${track.title}" failed: ${errorMessage ?? "unknown error"}`
        : outcome === "interrupted"
          ? `Worker "${track.title}" was stopped.`
          : `Worker "${track.title}" finished (${modifiedFiles.length} file(s) touched).`;
    botItemService.attachLink(
      track.botId,
      track.itemNumber,
      {
        kind: "worker",
        ref: workerSessionId,
        label: track.title,
        meta: linkMeta,
      },
      commentLine,
    );
  }

  emitBotUpdated(track.botId);

  const replyQuote: TurnReplyQuote = {
    kind: "bot-worker",
    cardMessageId: track.messageId,
    workerSessionId,
    projectId: track.projectId,
    title: track.title,
    projectName: track.projectName,
    providerId: track.providerId,
    providerName: track.providerName,
    ...(finalModelLabel ? { modelLabel: finalModelLabel } : {}),
    outcome,
    durationMs: Math.max(0, finishedAt - track.startedAt),
    ...(buildQuoteExcerpt(outcome === "failed" ? errorMessage || finalText : finalText)
      ? { excerpt: buildQuoteExcerpt(outcome === "failed" ? errorMessage || finalText : finalText) }
      : {}),
    ...(worktreePath ? { worktreePath } : {}),
    ...(wt.worktreeBranch ? { worktreeBranch: wt.worktreeBranch } : {}),
    ...(wt.worktreeState ? { worktreeState: wt.worktreeState } : {}),
    ...(track.originUserMessageId ? { originUserMessageId: track.originUserMessageId } : {}),
    ...(track.originPromptSnippet ? { originPromptSnippet: track.originPromptSnippet } : {}),
  };

  // Zero-Wakeup Direct Relay (P1-5): when a single Worker completes cleanly for
  // an idle interactive Coordinator (`home`/`chat`) with no linked BotItem, no
  // sibling Workers, and no pending wakeups, surface the Worker's final answer
  // directly into the chat stream instead of paying a second Coordinator LLM
  // turn just to paraphrase it. A compact summary is buffered so the Coordinator
  // seamlessly sees it on the owner's next message (if any).
  const parentSession = SessionRepo.getSlim(track.parentSessionId);
  const ownerBot = BotRepo.get(track.botId);
  const canDirectRelay =
    outcome === "completed" &&
    finalText.trim().length > 0 &&
    track.itemNumber === undefined &&
    !hasActiveWorkersForParent(track.parentSessionId) &&
    !hasPendingOrInFlightWakeupsForSession(track.parentSessionId) &&
    !runtimeManager.isSessionBusy(track.parentSessionId) &&
    Boolean(
      parentSession &&
        !parentSession.archived &&
        parentSession.kind === "bot" &&
        (parentSession.botRole === "home" || parentSession.botRole === "chat"),
    ) &&
    Boolean(ownerBot && !ownerBot.paused && ownerBot.prefs.zeroWakeupRelay !== false);

  if (canDirectRelay) {
    const relayMsgId = `msg_relay_${track.runId}`;
    const relayAt = finishedAt + 1;
    try {
      MessageRepo.upsertMany([
        {
          id: relayMsgId,
          sessionId: track.parentSessionId,
          role: "assistant",
          content: {
            blocks: [{ kind: "text", text: finalText }],
            turnMeta: {
              startedAt: track.startedAt,
              endedAt: finishedAt,
              replyTo: [replyQuote],
            },
          },
          createdAt: relayAt,
        },
      ]);
    } catch (err) {
      log.warn(`bot-worker: failed to persist zero-wakeup relay message: ${(err as Error).message}`);
    }
    recordPendingRelayedReport(track.parentSessionId, {
      workerSessionId,
      title: track.title,
      projectName: track.projectName,
      providerId: track.providerId,
      modifiedFiles,
      ...(worktreePath ? { worktreePath } : {}),
      ...(wt.worktreeBranch ? { worktreeBranch: wt.worktreeBranch } : {}),
      ...(wt.worktreeState ? { worktreeState: wt.worktreeState } : {}),
      excerpt: buildCompactWorkerExcerpt(finalText, 1_200),
      finishedAt,
    });
    broadcastRuntimeEvent({
      type: "turn.started",
      sessionId: track.parentSessionId,
      startedAt: track.startedAt,
      replyTo: [replyQuote],
    });
    broadcastRuntimeEvent({
      type: "text.delta",
      sessionId: track.parentSessionId,
      messageId: relayMsgId,
      text: finalText,
    });
    broadcastRuntimeEvent({
      type: "message.complete",
      sessionId: track.parentSessionId,
      messageId: relayMsgId,
    });
    broadcastRuntimeEvent({
      type: "turn.done",
      sessionId: track.parentSessionId,
      reason: "end_turn",
      endedAt: relayAt,
    });
    log.info(
      `bot-worker: zero-wakeup relay ${workerSessionId} -> ${track.parentSessionId} (saved 1 Coordinator turn)`,
    );
    workerObserverBridge?.onWorkerSettled?.(track.parentSessionId);
    scheduleWorkerDispose(workerSessionId, track.botId);
    return;
  }

  const engineDesc =
    finalModelLabel || (finalModel && finalModel !== "default")
      ? `${track.providerName} (\`${track.providerId}\`, model: \`${finalModelLabel ?? finalModel}\`)`
      : `${track.providerName} (\`${track.providerId}\`)`;
  const worktreeLine = formatWorktreeReportLine(wt);
  const needsMergeReminder = wt.worktreeState === "dirty" || wt.worktreeState === "unmerged";
  const reportLines = [
    `<mcode-worker-report workerSessionId="${workerSessionId}" project="${track.projectName}" provider="${track.providerId}" outcome="${outcome}"${wt.worktreeState ? ` worktreeState="${wt.worktreeState}"` : ""}>`,
    `Worker: **${track.title}**`,
    `Project: ${track.projectName} (\`${track.projectId}\`)`,
    `Engine: ${engineDesc}`,
    ...(worktreeLine ? [worktreeLine] : []),
    ...(track.itemNumber !== undefined ? [`Linked Item: #${track.itemNumber}`] : []),
    ...(modifiedFiles.length > 0
      ? [`Modified files (${modifiedFiles.length}): ${modifiedFiles.slice(0, 20).join(", ")}`]
      : []),
    ...(errorMessage ? [`Error: ${errorMessage}`] : []),
    "",
    "### Worker Summary",
    excerpt || "(No text output returned)",
    "</mcode-worker-report>",
    "",
    `Summarize the result for the owner concisely (3–5 lines; do NOT copy large code blocks or full tables into coordinator history — the full report is on the Worker card).${needsMergeReminder ? " Clearly state that this worktree has NOT been merged back yet (and remind the owner they can click the Merge button on the card/quote bar to merge it in one click; NEVER auto-merge without explicit confirmation)." : wt.worktreeState === "merged" ? " Note briefly that the worktree has already been merged back (or has no pending changes)." : ""} Update any linked Bot Item (\`bot_item_upsert\`) if needed. Forward any follow-up on this task via \`bot_worker_send({ workerSessionId: "${workerSessionId}", message: "..." })\`.`,
  ];

  // Coalesce parallel worker completions into a single Coordinator wakeup when
  // sibling workers are still active or a coalesced batch is already pending.
  if (
    hasActiveWorkersForParent(track.parentSessionId) ||
    hasPendingWakeupsForSession(track.parentSessionId)
  ) {
    enqueueCoalescedWakeup(track.parentSessionId, reportLines.join("\n"), [replyQuote]);
  } else {
    void wakeBotSession(track.parentSessionId, reportLines.join("\n"), [replyQuote]);
  }
  workerObserverBridge?.onWorkerSettled?.(track.parentSessionId);
  scheduleWorkerDispose(workerSessionId, track.botId);
}

/** Grace period before tearing down a finished Bot Worker's live provider
 *  process, MCP servers, hidden browser views, and RuntimeManager buffers.
 *  15 minutes lets normal read-report → follow-up replies reuse the warm
 *  Worker process & prompt cache instead of cold-starting a new Worker. */
const WORKER_IDLE_DISPOSE_MS = 15 * 60_000;
const MAX_WARM_WORKERS_PER_BOT = 3;

interface IdleWorkerTimerEntry {
  timer: ReturnType<typeof setTimeout>;
  botId: string;
  scheduledAt: number;
}

const workerDisposeTimers = new Map<string, IdleWorkerTimerEntry>();
const worktreeCleanupInFlight = new Set<string>();

function cancelWorkerDispose(workerSessionId: string): void {
  const entry = workerDisposeTimers.get(workerSessionId);
  if (entry) {
    clearTimeout(entry.timer);
    workerDisposeTimers.delete(workerSessionId);
  }
}

/** Check whether a now-disposed `bot-worker` worktree is completely untouched
 *  (clean index/working tree AND HEAD still an ancestor of the main checkout's
 *  HEAD, i.e., zero new commits) and safely remove it + its empty `mcode/*`
 *  branch via `removeWorktree` (never with `force`). */
async function cleanupUntouchedWorkerWorktree(workerSessionId: string): Promise<void> {
  if (worktreeCleanupInFlight.has(workerSessionId)) return;
  if (activeWorkers.has(workerSessionId)) return;
  if (runtimeManager.runningSessionIds().includes(workerSessionId)) return;

  const session = SessionRepo.getSlim(workerSessionId);
  if (
    !session ||
    session.kind !== "bot-worker" ||
    session.envMode !== "worktree" ||
    !session.worktreePath
  ) {
    return;
  }
  const project = ProjectRepo.get(session.projectId);
  if (!project?.path) return;
  const worktreePath = session.worktreePath;

  worktreeCleanupInFlight.add(workerSessionId);
  try {
    const simpleGit = (await import("simple-git")).default;
    const wtGit = simpleGit(worktreePath);
    const statusOut = await wtGit.raw(["--no-optional-locks", "status", "--porcelain"]);
    const isDirty = statusOut.split("\n").some((l) => l.trim().length > 0);
    if (isDirty) return;

    const mainGit = simpleGit(project.path);
    const [wtHead, mainHead] = await Promise.all([
      wtGit.revparse(["HEAD"]).then((s) => s.trim()),
      mainGit.revparse(["HEAD"]).then((s) => s.trim()),
    ]);
    if (!wtHead || !mainHead) return;
    // Use merge-base equality instead of `--is-ancestor` (simple-git raw()
    // resolves silently on exit 1 with empty stderr).
    const mergeBase = (await mainGit.raw(["merge-base", wtHead, mainHead])).trim();
    if (!mergeBase || mergeBase.toLowerCase() !== wtHead.toLowerCase()) return;

    // Re-check before removing in case a follow-up turn started during probes.
    if (activeWorkers.has(workerSessionId)) return;
    if (runtimeManager.runningSessionIds().includes(workerSessionId)) return;

    const res = await removeWorktree(project.path, worktreePath);
    if (res.ok) {
      log.info(
        `bot-worker: auto-cleaned untouched worktree for ${workerSessionId} (${worktreePath})`,
      );
    }
  } catch (err) {
    log.info(
      `bot-worker: skipped auto-clean of worktree ${worktreePath}: ${(err as Error).message}`,
    );
  } finally {
    worktreeCleanupInFlight.delete(workerSessionId);
  }
}

function disposeIdleWorkerNow(workerSessionId: string): void {
  cancelWorkerDispose(workerSessionId);
  if (activeWorkers.has(workerSessionId)) return;
  if (runtimeManager.runningSessionIds().includes(workerSessionId)) return;
  try {
    runtimeManager.dispose(workerSessionId);
  } catch {
    // ignore disposal errors on background teardown
  }
  // Safe post-dispose moment: no live CLI process holds locks on the directory,
  // and any follow-up within the warm window already cancelled disposal.
  void cleanupUntouchedWorkerWorktree(workerSessionId);
}

function scheduleWorkerDispose(workerSessionId: string, botId?: string): void {
  cancelWorkerDispose(workerSessionId);
  const resolvedBotId = botId ?? SessionRepo.getSlim(workerSessionId)?.botId ?? "";
  const timer = setTimeout(() => {
    disposeIdleWorkerNow(workerSessionId);
  }, WORKER_IDLE_DISPOSE_MS);
  timer.unref?.();
  workerDisposeTimers.set(workerSessionId, {
    timer,
    botId: resolvedBotId,
    scheduledAt: Date.now(),
  });

  // Enforce per-Bot warm worker cap (evict oldest idle worker immediately).
  if (resolvedBotId) {
    const botWarm = Array.from(workerDisposeTimers.entries())
      .filter(([, entry]) => entry.botId === resolvedBotId)
      .sort((a, b) => a[1].scheduledAt - b[1].scheduledAt);
    while (botWarm.length > MAX_WARM_WORKERS_PER_BOT) {
      const oldest = botWarm.shift();
      if (!oldest || oldest[0] === workerSessionId) continue;
      disposeIdleWorkerNow(oldest[0]);
    }
  }
}

function handleRuntimeEvent(e: RuntimeEvent): void {
  // 1. Track active bot-worker output & completion
  const workerTrack = activeWorkers.get(e.sessionId);
  if (workerTrack && !workerTrack.settled) {
    if (e.type === "token-usage.updated") {
      const runtimeModel = e.snapshot.model?.trim();
      if (runtimeModel && runtimeModel !== "default" && runtimeModel !== workerTrack.model) {
        workerTrack.model = runtimeModel;
        const workerSess = SessionRepo.getSlim(e.sessionId);
        void resolveWorkerModelDisplay({
          providerId: workerTrack.providerId,
          model: runtimeModel,
          customModelId: workerSess?.customModelId,
          antigravityAccountId: workerSess?.antigravityAccountId,
        }).then(({ modelLabel }) => {
          workerTrack.modelLabel = modelLabel ?? formatCompactModelName(runtimeModel);
          if (workerSess && (!workerSess.model || workerSess.model === "default")) {
            SessionRepo.updateSettings(e.sessionId, { model: runtimeModel });
            const fresh = SessionRepo.getSlim(e.sessionId);
            if (fresh) broadcastSessionChanged(fresh);
          }
          if (!workerTrack.settled) {
            publishWorkerCard(
              workerTrack.parentSessionId,
              {
                runId: workerTrack.runId,
                messageId: workerTrack.messageId,
                botId: workerTrack.botId,
                workerSessionId: e.sessionId,
                projectId: workerTrack.projectId,
                projectName: workerTrack.projectName,
                title: workerTrack.title,
                providerId: workerTrack.providerId,
                providerName: workerTrack.providerName,
                model: workerTrack.model,
                ...(workerTrack.modelLabel ? { modelLabel: workerTrack.modelLabel } : {}),
                status: "running",
                ...(workerTrack.isFollowUp ? { isFollowUp: true } : {}),
                ...(workerTrack.isInit ? { isInit: true } : {}),
                startedAt: workerTrack.startedAt,
                ...(workerTrack.liveActivity ? { liveActivity: workerTrack.liveActivity } : {}),
                ...(workerTrack.originUserMessageId ? { originUserMessageId: workerTrack.originUserMessageId } : {}),
                ...(workerTrack.originPromptSnippet ? { originPromptSnippet: workerTrack.originPromptSnippet } : {}),
              },
              false,
            );
          }
        });
      }
      return;
    }
    if (e.type === "tool.use") {
      const activity = summarizeToolActivity(e.toolName, e.input);
      const now = Date.now();
      if (
        activity !== workerTrack.liveActivity &&
        now - workerTrack.lastActivityPushAt >= WORKER_LIVE_ACTIVITY_THROTTLE_MS
      ) {
        workerTrack.liveActivity = activity;
        workerTrack.lastActivityPushAt = now;
        publishWorkerCard(
          workerTrack.parentSessionId,
          {
            runId: workerTrack.runId,
            messageId: workerTrack.messageId,
            botId: workerTrack.botId,
            workerSessionId: e.sessionId,
            projectId: workerTrack.projectId,
            projectName: workerTrack.projectName,
            title: workerTrack.title,
            providerId: workerTrack.providerId,
            providerName: workerTrack.providerName,
            ...(workerTrack.model && workerTrack.model !== "default" ? { model: workerTrack.model } : {}),
            ...(workerTrack.modelLabel ? { modelLabel: workerTrack.modelLabel } : {}),
            status: "running",
            ...(workerTrack.isFollowUp ? { isFollowUp: true } : {}),
            ...(workerTrack.isInit ? { isInit: true } : {}),
            startedAt: workerTrack.startedAt,
            liveActivity: activity,
            ...(workerTrack.originUserMessageId ? { originUserMessageId: workerTrack.originUserMessageId } : {}),
            ...(workerTrack.originPromptSnippet ? { originPromptSnippet: workerTrack.originPromptSnippet } : {}),
          },
          false,
        );
        workerObserverBridge?.onWorkerActivity?.(
          workerTrack.parentSessionId,
          workerTrack.title,
          activity,
        );
      }
      return;
    }
    if (e.type === "text.delta") {
      const prev = workerTrack.messages.get(e.messageId) ?? "";
      if (prev.length < WORKER_TEXT_CAPTURE_CAP) {
        const room = WORKER_TEXT_CAPTURE_CAP - prev.length;
        workerTrack.messages.set(e.messageId, prev + e.text.slice(0, room));
      }
      return;
    }
    if (e.type === "turn.done") {
      const outcome =
        e.reason === "interrupted"
          ? "interrupted"
          : e.reason === "error"
            ? "failed"
            : "completed";
      settleWorker(e.sessionId, workerTrack, outcome);
      return;
    }
    if (e.type === "error") {
      settleWorker(e.sessionId, workerTrack, "failed", e.message);
      return;
    }
    return;
  }

  // 2. Post-turn hooks for Bot coordinator sessions (`kind === "bot"`)
  if (e.type === "turn.done" || e.type === "error") {
    const sess = SessionRepo.getSlim(e.sessionId);
    if (sess && sess.kind === "bot" && sess.botId) {
      const bot = BotRepo.get(sess.botId);
      if (bot) {
        const homeDir = botManager.getBotHomeDir(bot);
        const baseline = botManager.consumeTurnBaseline(e.sessionId);
        const isTidyTurn = sess.botRole === "tidy";
        void reconcileBotHomeAfterTurn(homeDir, baseline, e.sessionId, { isTidyTurn })
          .then((res) => {
            if (res.memoryChanged || res.strippedLines > 0 || res.restoredNeverCount > 0 || res.tidyReverted) {
              botManager.invalidateHomeFilesCache(bot.id);
            }
            if (isTidyTurn && e.type === "turn.done" && e.reason !== "error" && e.reason !== "interrupted") {
              const outcome = res.tidyReverted
                ? "reverted-guard"
                : res.memoryChanged
                  ? "updated"
                  : "unchanged";
              void patchTidyState(homeDir, { lastOutcome: outcome }).catch(() => undefined);
            }
            if (res.tidyReverted) {
              log.warn(`bot-tidy: reverted unsafe MEMORY.md edit for ${bot.slug}`);
            }
            if (res.strippedLines > 0) {
              log.info(`bot-memory: readd-guard stripped ${res.strippedLines} forgotten line(s) from ${bot.slug}`);
            }
            if (res.restoredNeverCount > 0) {
              log.warn(`bot-soul: restored ${res.restoredNeverCount} dropped ## Never rule(s) for ${bot.slug}`);
            }
          })
          .catch((err) => {
            log.warn(`bot-memory: post-turn reconcile failed: ${(err as Error).message}`);
          });
      }
      flushPendingWakeups(e.sessionId);
      if (e.type === "turn.done" && sess.botRole === "home" && sess.botId) {
        scheduleAutoRolloverIfNeeded(e.sessionId, sess.botId);
      }
    }
  }
}

/** List all Bot coordinator session ids (`kind = 'bot'`). Served directly by
 *  the partial index `idx_sessions_kind_role_status`. */
export function listBotParentSessionIds(): string[] {
  const db = getDb();
  return (
    db
      .prepare("SELECT id FROM sessions WHERE kind = 'bot'")
      .all() as Array<{ id: string }>
  ).map((r) => r.id);
}

/** Startup reconcile: mark any persisted `bot-worker` inline cards and
 *  sessions orphaned in `running` state from a prior crash/restart as
 *  `interrupted` / `idle` so the UI never shows phantom live tasks. */
export function reconcileOrphanedBotWorkers(
  prefetchedBotParentIds?: string[],
): { reconciledCards: number; reconciledSessions: number } {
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
          `SELECT id, session_id, role, content, created_at FROM messages WHERE session_id IN (${placeholders}) AND id LIKE 'bw_%' AND content LIKE '%"running"%'`,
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
      if (!first || first.kind !== "bot-worker" || first.status !== "running") continue;
      const workerSessionId = typeof first.workerSessionId === "string" ? first.workerSessionId : "";
      if (workerSessionId && (activeWorkers.has(workerSessionId) || runningSet.has(workerSessionId))) {
        continue;
      }
      const nextBlock = {
        ...first,
        status: "interrupted",
        finishedAt: Date.now(),
        errorMessage: "应用在任务运行期间重启或中断，未自动续跑。",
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

    // Separate simple predicates so SQLite cleanly probes the partial index
    // `idx_sessions_kind_role_status` for both cases instead of scanning sessions.
    const stuckWorkers = db
      .prepare("SELECT id FROM sessions WHERE kind = 'bot-worker' AND status = 'running'")
      .all() as Array<{ id: string }>;
    const stuckInits = db
      .prepare("SELECT id FROM sessions WHERE kind = 'bot' AND bot_role = 'init' AND status = 'running'")
      .all() as Array<{ id: string }>;
    const seenStuck = new Set<string>();
    for (const s of [...stuckWorkers, ...stuckInits]) {
      if (seenStuck.has(s.id)) continue;
      seenStuck.add(s.id);
      if (activeWorkers.has(s.id) || runningSet.has(s.id)) continue;
      SessionRepo.updateStatus(s.id, "idle");
      reconciledSessions++;
    }
  } catch (err) {
    log.warn(`bot-worker: startup reconcile failed: ${(err as Error).message}`);
  }

  const dt = performance.now() - t0;
  log.info(
    `bot-worker: startup reconcile done in ${dt.toFixed(1)}ms (cards=${reconciledCards}, sessions=${reconciledSessions})`,
  );
  return { reconciledCards, reconciledSessions };
}

/** Attach the always-on RuntimeManager observer for Bot workers & memory guard.
 *  Idempotent; called once during main-process boot after DB init. */
export function initBotRuntimeObservers(prefetchedBotParentIds?: string[]): void {
  if (observerAttached) return;
  observerAttached = true;
  reconcileOrphanedBotWorkers(prefetchedBotParentIds);
  botItemService.markStaleItems();
  detachObserver = runtimeManager.addObserver(handleRuntimeEvent);
  log.info("Bot runtime observers attached (worker completion + memory/soul governance)");
}

export function disposeBotRuntimeObservers(): void {
  detachObserver?.();
  detachObserver = null;
  observerAttached = false;
  for (const entry of workerDisposeTimers.values()) {
    clearTimeout(entry.timer);
  }
  workerDisposeTimers.clear();
  worktreeCleanupInFlight.clear();
  activeWorkers.clear();
  pendingParentWakeups.clear();
  for (const timers of scheduledWakeupTimers.values()) {
    for (const t of timers) clearTimeout(t);
  }
  scheduledWakeupTimers.clear();
  scheduledWakeups.clear();
  inFlightWakeups.clear();
  for (const t of autoRolloverTimers.values()) clearTimeout(t);
  autoRolloverTimers.clear();
  wakeupFailureListeners.clear();
  workerActivatedPluginKeys.clear();
  workerActivatedCapabilities.clear();
}

export async function dispatchBotWorker(input: DispatchWorkerInput): Promise<DispatchWorkerResult> {
  const bot = BotRepo.get(input.botId);
  if (!bot) throw new Error(`Bot not found: ${input.botId}`);
  if (bot.paused) throw new Error(`Bot "${bot.name}" is currently paused.`);

  let activeCountForBot = 0;
  for (const t of activeWorkers.values()) {
    if (!t.settled && t.botId === bot.id) activeCountForBot++;
  }
  if (activeCountForBot >= MAX_CONCURRENT_WORKERS_PER_BOT) {
    throw new Error(
      `Concurrency limit reached: Bot "${bot.name}" already has ${activeCountForBot} active Workers (max ${MAX_CONCURRENT_WORKERS_PER_BOT}). Wait for an existing Worker to complete or send a follow-up via bot_worker_send instead.`,
    );
  }

  const { defaultProject, authorizedProjects } = botManager.resolveAuthorizedProjects(bot);
  const requestedProject = input.projectId?.trim();
  const targetProject = requestedProject
    ? (authorizedProjects.find((p) => p.id === requestedProject) ??
        (() => {
          const byName = authorizedProjects.filter(
            (p) => p.name.toLowerCase() === requestedProject.toLowerCase(),
          );
          return byName.length === 1 ? byName[0]! : null;
        })())
    : defaultProject ?? (authorizedProjects.length === 1 ? authorizedProjects[0]! : null);

  if (!targetProject) {
    const allowedList = authorizedProjects.map((p) => `${p.name} (${p.id})`).join(", ") || "none";
    throw new Error(
      input.projectId
        ? `Project "${input.projectId}" is not authorized for bot "${bot.name}". Authorized projects: ${allowedList}`
        : `No default project bound to bot "${bot.name}". Specify a projectId from authorized projects: ${allowedList}`,
    );
  }

  let linkedItemId: string | null = null;
  if (input.itemNumber !== undefined) {
    const item = botItemService.getByNumber(bot.id, input.itemNumber);
    if (!item) {
      throw new Error(`Item #${input.itemNumber} not found for bot "${bot.name}".`);
    }
    linkedItemId = item.id;
  }

  // Inherit the parent Bot contact session's active composer settings (e.g. if
  // the user switched the Bot chat's model or effort in the toolbar) rather
  // than stale defaults on the `bots` row.
  const parentSession = SessionRepo.get(input.parentSessionId);
  const effectiveBotDefaults = parentSession
    ? {
        providerId: parentSession.providerId || bot.providerId,
        model: parentSession.model || bot.model,
        effort: parentSession.effort || bot.effort,
        customModelId:
          parentSession.providerId === bot.providerId
            ? (parentSession.customModelId ?? bot.customModelId)
            : (parentSession.customModelId ?? null),
        antigravityAccountId:
          parentSession.providerId === bot.providerId
            ? (parentSession.antigravityAccountId ?? bot.antigravityAccountId)
            : (parentSession.antigravityAccountId ?? null),
        permissionMode: parentSession.permissionMode || bot.permissionMode,
      }
    : bot;

  const availableProviders = await probeWorkerProviders();
  const launch = resolveWorkerProviderSelection({
    requestedProvider: input.providerId,
    requestedModel: input.model,
    requestedEffort: input.effort,
    bot: effectiveBotDefaults,
    availableProviders,
  });
  const modelDisplay = await resolveWorkerModelDisplay({
    providerId: launch.providerId,
    model: launch.model,
    customModelId: launch.customModelId,
    antigravityAccountId: launch.antigravityAccountId,
  });

  const requestedMode: "worktree" | "local" = input.mode === "local" ? "local" : "worktree";
  const now = Date.now();
  const workerSession: Session = {
    id: uid(),
    projectId: targetProject.id,
    providerId: launch.providerId,
    claudeSessionId: null,
    kind: "bot-worker",
    parentSessionId: input.parentSessionId,
    botId: bot.id,
    botRole: "worker",
    botItemId: linkedItemId,
    channelSource: null,
    channelExternalId: null,
    title: input.title.trim() || "Bot worker",
    status: "idle",
    model: launch.model,
    effort: launch.effort,
    permissionMode: launch.permissionMode,
    customModelId: launch.customModelId,
    antigravityAccountId: launch.antigravityAccountId,
    archived: false,
    pinnedAt: null,
    contextSnapshot: null,
    todos: null,
    subagents: null,
    planDraft: null,
    turnFiles: null,
    usageHistory: null,
    bookmarks: null,
    subagentTranscripts: null,
    // Isolate edits in a dedicated `mcode/*` worktree branch by default;
    // allow `mode: "local"` for lightweight read-only / research / browser tasks.
    envMode: requestedMode,
    worktreePath: null,
    wtStyle: requestedMode === "worktree" ? "branch" : null,
    createdAt: now,
    updatedAt: now,
  };

  SessionRepo.create(workerSession);
  broadcastSessionChanged(workerSession);

  if (input.itemNumber !== undefined) {
    botItemService.attachLink(bot.id, input.itemNumber, {
      kind: "worker",
      ref: workerSession.id,
      label: workerSession.title,
      meta: {
        projectId: targetProject.id,
        projectName: targetProject.name,
        outcome: "running",
      },
    });
  }

  const runId = uid();
  const messageId = `bw_${runId}`;
  const startedAt = Date.now();
  const originRef = resolveBotTaskOriginPrompt(input.parentSessionId);
  const track: ActiveWorkerTrack = {
    runId,
    messageId,
    botId: bot.id,
    parentSessionId: input.parentSessionId,
    projectId: targetProject.id,
    projectName: targetProject.name,
    title: workerSession.title,
    providerId: launch.providerId,
    providerName: launch.providerName,
    model: modelDisplay.model,
    modelLabel: modelDisplay.modelLabel,
    isFollowUp: false,
    startedAt,
    lastActivityPushAt: startedAt,
    itemNumber: input.itemNumber,
    ...(originRef ? { originUserMessageId: originRef.originUserMessageId, originPromptSnippet: originRef.originPromptSnippet } : {}),
    messages: new Map(),
    settled: false,
  };
  activeWorkers.set(workerSession.id, track);

  publishWorkerCard(
    input.parentSessionId,
    {
      runId,
      messageId,
      botId: bot.id,
      workerSessionId: workerSession.id,
      projectId: targetProject.id,
      projectName: targetProject.name,
      title: workerSession.title,
      providerId: launch.providerId,
      providerName: launch.providerName,
      ...(modelDisplay.model && modelDisplay.model !== "default" ? { model: modelDisplay.model } : {}),
      ...(modelDisplay.modelLabel ? { modelLabel: modelDisplay.modelLabel } : {}),
      status: "running",
      startedAt,
      ...(requestedMode === "local" ? { executionMode: "local" as const } : {}),
      ...(originRef ? { originUserMessageId: originRef.originUserMessageId, originPromptSnippet: originRef.originPromptSnippet } : {}),
    },
    true,
  );

  const parentPluginState = runtimeManager.getSessionPluginMentionState(input.parentSessionId);
  const forwardedPlugins = resolveWorkerForwardedPlugins({
    requestedPluginKeys: input.pluginKeys,
    parentMentionedPluginKeys: parentPluginState.mentionedPluginKeys,
    parentLastTurnPluginMentions: parentPluginState.lastTurnPluginMentions,
    parentLastMentionsByPluginKey: parentPluginState.lastMentionsByPluginKey,
    enabledPluginKeys: listEnabledApprovedPluginKeys(),
  });

  const resolvedCapabilities = mergeWorkerCapabilities(input.capabilities, input.spec);
  if (resolvedCapabilities.length > 0) {
    recordWorkerCapabilities(workerSession.id, resolvedCapabilities);
  }

  try {
    // Persist the Bot's task specification as a standard user message inside
    // the Worker session so inspecting the Worker shows both Bot→Worker input
    // and Worker output just like an ordinary session.
    const workerPromptId = `u_${uid()}`;
    const workerPromptAt = Date.now();
    const workerPromptBlocks = [{ kind: "text", text: input.spec }];
    MessageRepo.upsertMany([
      {
        id: workerPromptId,
        sessionId: workerSession.id,
        role: "user",
        content: { blocks: workerPromptBlocks },
        createdAt: workerPromptAt,
      },
    ]);
    const sendExtras =
      forwardedPlugins.pluginKeys.length > 0 ||
      forwardedPlugins.pluginMentions.length > 0 ||
      resolvedCapabilities.length > 0
        ? {
            ...(forwardedPlugins.pluginKeys.length > 0
              ? { activePluginToolKeys: forwardedPlugins.pluginKeys }
              : {}),
            ...(forwardedPlugins.pluginMentions.length > 0
              ? { pluginMentions: forwardedPlugins.pluginMentions }
              : {}),
            ...(resolvedCapabilities.length > 0
              ? { workerCapabilities: resolvedCapabilities }
              : {}),
          }
        : undefined;
    const { session: started } = await executeSendTurn(
      {
        sessionId: workerSession.id,
        prompt: input.spec,
        userMessage: {
          id: workerPromptId,
          createdAt: workerPromptAt,
          blocks: workerPromptBlocks,
        },
      },
      "bot-worker",
      sendExtras,
    );
    if (forwardedPlugins.pluginKeys.length > 0) {
      recordWorkerPluginKeys(workerSession.id, forwardedPlugins.pluginKeys);
      log.info(
        `bot-worker plugins forwarded: ${workerSession.id} keys=[${forwardedPlugins.pluginKeys.join(",")}] mentions=${forwardedPlugins.pluginMentions.length}`,
      );
    }
    const executionMode: "worktree" | "local" =
      started.envMode === "worktree" && started.worktreePath ? "worktree" : "local";
    if (executionMode === "local" && requestedMode !== "local") {
      publishWorkerCard(
        input.parentSessionId,
        {
          runId,
          messageId,
          botId: bot.id,
          workerSessionId: workerSession.id,
          projectId: targetProject.id,
          projectName: targetProject.name,
          title: workerSession.title,
          providerId: launch.providerId,
          providerName: launch.providerName,
          ...(modelDisplay.model && modelDisplay.model !== "default" ? { model: modelDisplay.model } : {}),
          ...(modelDisplay.modelLabel ? { modelLabel: modelDisplay.modelLabel } : {}),
          status: "running",
          startedAt,
          executionMode: "local",
        },
        true,
      );
    }
    emitBotUpdated(bot.id);
    log.info(
      `bot-worker dispatched: ${workerSession.id} for bot ${bot.slug} in project ${targetProject.name} (provider=${launch.providerId}, model=${launch.model}, mode=${executionMode}, worktree=${started.worktreePath ?? "local"})`,
    );
    return {
      workerSessionId: workerSession.id,
      projectId: targetProject.id,
      projectName: targetProject.name,
      providerId: launch.providerId,
      providerName: launch.providerName,
      model: launch.model,
      worktreePath: started.worktreePath ?? null,
      executionMode,
      status: "running",
      ...(input.itemNumber !== undefined ? { itemNumber: input.itemNumber } : {}),
      ...(forwardedPlugins.pluginKeys.length > 0 ? { pluginKeys: forwardedPlugins.pluginKeys } : {}),
    };
  } catch (err) {
    activeWorkers.delete(workerSession.id);
    publishWorkerCard(
      input.parentSessionId,
      {
        runId,
        messageId,
        botId: bot.id,
        workerSessionId: workerSession.id,
        projectId: targetProject.id,
        projectName: targetProject.name,
        title: workerSession.title,
        providerId: launch.providerId,
        providerName: launch.providerName,
        ...(modelDisplay.model && modelDisplay.model !== "default" ? { model: modelDisplay.model } : {}),
        ...(modelDisplay.modelLabel ? { modelLabel: modelDisplay.modelLabel } : {}),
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

export async function sendMessageToBotWorker(input: {
  botId: string;
  parentSessionId: string;
  workerSessionId: string;
  message: string;
  providerId?: string;
  model?: string;
  effort?: string;
  pluginKeys?: string[];
  capabilities?: BotWorkerCapability[];
}): Promise<{
  workerSessionId: string;
  status: "running";
  providerId: string;
  switchedProvider?: boolean;
  pluginKeys?: string[];
}> {
  const bot = BotRepo.get(input.botId);
  if (!bot) throw new Error(`Bot not found: ${input.botId}`);
  if (bot.paused) throw new Error(`Bot "${bot.name}" is currently paused.`);

  let worker = SessionRepo.getSlim(input.workerSessionId);
  if (!worker || worker.kind !== "bot-worker" || worker.botId !== input.botId) {
    throw new Error(`Worker session not found for this bot: ${input.workerSessionId}`);
  }
  if (activeWorkers.has(worker.id) || runtimeManager.runningSessionIds().includes(worker.id)) {
    throw new Error(
      `Worker session ${worker.id} is currently running; wait for it to finish or stop it before sending a follow-up.`,
    );
  }
  cancelWorkerDispose(worker.id);
  let activeCountForBot = 0;
  for (const t of activeWorkers.values()) {
    if (!t.settled && t.botId === bot.id) activeCountForBot++;
  }
  if (activeCountForBot >= MAX_CONCURRENT_WORKERS_PER_BOT) {
    throw new Error(
      `Concurrency limit reached: Bot "${bot.name}" already has ${activeCountForBot} active Workers (max ${MAX_CONCURRENT_WORKERS_PER_BOT}).`,
    );
  }

  let switchedProvider = false;
  if (input.providerId?.trim() || input.model?.trim() || input.effort?.trim()) {
    const availableProviders = await probeWorkerProviders();
    const launch = resolveWorkerProviderSelection({
      requestedProvider: input.providerId?.trim() || worker.providerId,
      requestedModel: input.model,
      requestedEffort: input.effort,
      bot: {
        providerId: worker.providerId,
        model: worker.model,
        effort: worker.effort,
        customModelId: worker.customModelId ?? null,
        antigravityAccountId: worker.antigravityAccountId ?? null,
        permissionMode: worker.permissionMode,
      },
      availableProviders,
    });
    const res = await botManager.switchSessionProvider(
      {
        id: bot.id,
        sessionId: worker.id,
        providerId: launch.providerId,
        model: launch.model,
        effort: launch.effort,
        customModelId: launch.customModelId,
        antigravityAccountId: launch.antigravityAccountId,
        permissionMode: launch.permissionMode,
      },
      {
        isRunning: (sid) => runtimeManager.runningSessionIds().includes(sid),
        disposeSession: (sid) => runtimeManager.dispose(sid),
      },
    );
    worker = res.session;
    switchedProvider = res.switched;
  }
  const project = ProjectRepo.get(worker.projectId);
  const itemNumber = worker.botItemId
    ? botItemService.get(input.botId, worker.botItemId)?.number
    : undefined;

  const runId = uid();
  const messageId = `bw_${runId}`;
  const startedAt = Date.now();
  const projectName = project?.name ?? worker.projectId;
  const providerName = providerRegistry.get(worker.providerId)?.displayName ?? worker.providerId;
  const rawWorkerModel =
    (worker.model && worker.model !== "default" ? worker.model : null) ??
    SessionRepo.getContextModel(worker.id) ??
    "default";
  const modelDisplay = await resolveWorkerModelDisplay({
    providerId: worker.providerId,
    model: rawWorkerModel,
    customModelId: worker.customModelId,
    antigravityAccountId: worker.antigravityAccountId,
  });
  const originRef = resolveBotTaskOriginPrompt(input.parentSessionId, worker.id);
  activeWorkers.set(worker.id, {
    runId,
    messageId,
    botId: input.botId,
    parentSessionId: input.parentSessionId,
    projectId: worker.projectId,
    projectName,
    title: worker.title,
    providerId: worker.providerId,
    providerName,
    model: modelDisplay.model,
    modelLabel: modelDisplay.modelLabel,
    isFollowUp: true,
    startedAt,
    lastActivityPushAt: startedAt,
    itemNumber,
    ...(originRef ? { originUserMessageId: originRef.originUserMessageId, originPromptSnippet: originRef.originPromptSnippet } : {}),
    messages: new Map(),
    settled: false,
  });

  publishWorkerCard(
    input.parentSessionId,
    {
      runId,
      messageId,
      botId: input.botId,
      workerSessionId: worker.id,
      projectId: worker.projectId,
      projectName,
      title: worker.title,
      providerId: worker.providerId,
      providerName,
      ...(modelDisplay.model !== "default" ? { model: modelDisplay.model } : {}),
      ...(modelDisplay.modelLabel ? { modelLabel: modelDisplay.modelLabel } : {}),
      status: "running",
      isFollowUp: true,
      startedAt,
      ...(originRef ? { originUserMessageId: originRef.originUserMessageId, originPromptSnippet: originRef.originPromptSnippet } : {}),
    },
    true,
  );

  const parentPluginState = runtimeManager.getSessionPluginMentionState(input.parentSessionId);
  const existingWorkerPluginKeys = Array.from(workerActivatedPluginKeys.get(worker.id) ?? []);
  const forwardedPlugins = resolveWorkerForwardedPlugins({
    requestedPluginKeys: input.pluginKeys,
    parentMentionedPluginKeys: parentPluginState.mentionedPluginKeys,
    parentLastTurnPluginMentions: parentPluginState.lastTurnPluginMentions,
    parentLastMentionsByPluginKey: parentPluginState.lastMentionsByPluginKey,
    existingWorkerPluginKeys,
    enabledPluginKeys: listEnabledApprovedPluginKeys(),
  });

  const existingCaps = Array.from(workerActivatedCapabilities.get(worker.id) ?? []);
  const resolvedCapabilities = mergeWorkerCapabilities(
    [...existingCaps, ...(input.capabilities ?? [])],
    input.message,
  );
  if (resolvedCapabilities.length > 0) {
    recordWorkerCapabilities(worker.id, resolvedCapabilities);
  }

  try {
    const followUpId = `u_${uid()}`;
    const followUpAt = Date.now();
    const followUpBlocks = [{ kind: "text", text: input.message }];
    MessageRepo.upsertMany([
      {
        id: followUpId,
        sessionId: worker.id,
        role: "user",
        content: { blocks: followUpBlocks },
        createdAt: followUpAt,
      },
    ]);
    const followUpExtras =
      forwardedPlugins.pluginKeys.length > 0 ||
      forwardedPlugins.pluginMentions.length > 0 ||
      resolvedCapabilities.length > 0
        ? {
            ...(forwardedPlugins.pluginKeys.length > 0
              ? { activePluginToolKeys: forwardedPlugins.pluginKeys }
              : {}),
            ...(forwardedPlugins.pluginMentions.length > 0
              ? { pluginMentions: forwardedPlugins.pluginMentions }
              : {}),
            ...(resolvedCapabilities.length > 0
              ? { workerCapabilities: resolvedCapabilities }
              : {}),
          }
        : undefined;
    await executeSendTurn(
      {
        sessionId: worker.id,
        prompt: input.message,
        userMessage: {
          id: followUpId,
          createdAt: followUpAt,
          blocks: followUpBlocks,
        },
      },
      "bot-worker-followup",
      followUpExtras,
    );
    if (forwardedPlugins.addedPluginKeys.length > 0) {
      recordWorkerPluginKeys(worker.id, forwardedPlugins.addedPluginKeys);
      log.info(
        `bot-worker plugins added: ${worker.id} added=[${forwardedPlugins.addedPluginKeys.join(",")}] total=[${forwardedPlugins.pluginKeys.join(",")}] mentions=${forwardedPlugins.pluginMentions.length}`,
      );
    }
    emitBotUpdated(input.botId);
    return {
      workerSessionId: worker.id,
      status: "running",
      providerId: worker.providerId,
      ...(switchedProvider ? { switchedProvider: true } : {}),
      ...(forwardedPlugins.pluginKeys.length > 0 ? { pluginKeys: forwardedPlugins.pluginKeys } : {}),
    };
  } catch (err) {
    activeWorkers.delete(worker.id);
    publishWorkerCard(
      input.parentSessionId,
      {
        runId,
        messageId,
        botId: input.botId,
        workerSessionId: worker.id,
        projectId: worker.projectId,
        projectName,
        title: worker.title,
        providerId: worker.providerId,
        providerName,
        ...(modelDisplay.model !== "default" ? { model: modelDisplay.model } : {}),
        ...(modelDisplay.modelLabel ? { modelLabel: modelDisplay.modelLabel } : {}),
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

export function listBotWorkers(botId: string): BotWorkerSummary[] {
  const projects = new Map(ProjectRepo.list().map((p) => [p.id, p.name]));
  const runningSet = new Set(runtimeManager.runningSessionIds());
  return SessionRepo.listBotWorkersForSummary(botId)
    .map((s) => ({
      sessionId: s.id,
      title: s.title,
      projectId: s.projectId,
      projectName: projects.get(s.projectId) ?? s.projectId,
      providerId: s.providerId,
      providerName: providerRegistry.get(s.providerId)?.displayName ?? s.providerId,
      model:
        (s.model && s.model !== "default" ? s.model : null) ??
        s.contextSnapshot?.model ??
        "default",
      status: s.status,
      running: runningSet.has(s.id),
      worktreePath: s.worktreePath ?? null,
      executionMode: s.envMode === "worktree" && s.worktreePath ? "worktree" : "local",
      botItemId: s.botItemId ?? null,
      modifiedFiles: (s.turnFiles ?? []).map((f) => f.filePath),
      ...(s.contextSnapshot?.usedTokens !== undefined
        ? { usedTokens: s.contextSnapshot.usedTokens }
        : {}),
      updatedAt: s.updatedAt,
    }));
}

/** Enrich `listBotWorkers` with live worktree merge state (one `listWorktrees`
 *  call per unique project repo) for the `bot_worker_list` Coordinator tool. */
export async function listBotWorkersWithStatus(botId: string): Promise<BotWorkerSummary[]> {
  const workers = listBotWorkers(botId);
  const projectPaths = new Map(ProjectRepo.list().map((p) => [p.id, p.path]));
  const repoPathsToProbe = new Set<string>();
  for (const w of workers) {
    if (w.executionMode === "worktree" && w.worktreePath) {
      const repoPath = projectPaths.get(w.projectId);
      if (repoPath) repoPathsToProbe.add(repoPath);
    }
  }
  if (repoPathsToProbe.size === 0) return workers;

  const { normPathKey } = await import("@main/lib/pathNorm.js");
  const wtByRepoAndKey = new Map<
    string,
    Map<string, { missing: boolean; dirty: boolean; merged: boolean; branch: string }>
  >();
  await Promise.all(
    Array.from(repoPathsToProbe).map(async (repoPath) => {
      try {
        const list = await listWorktrees(repoPath);
        const byPath = new Map<
          string,
          { missing: boolean; dirty: boolean; merged: boolean; branch: string }
        >();
        for (const info of list) {
          byPath.set(normPathKey(info.path), info);
        }
        wtByRepoAndKey.set(repoPath, byPath);
      } catch {
        // Leave unset so workers gracefully omit worktreeState on probe failure.
      }
    }),
  );

  return workers.map((w) => {
    if (w.executionMode !== "worktree" || !w.worktreePath) return w;
    const repoPath = projectPaths.get(w.projectId);
    if (!repoPath) return w;
    const repoMap = wtByRepoAndKey.get(repoPath);
    if (!repoMap) return w;
    const match = repoMap.get(normPathKey(w.worktreePath)) ?? null;
    const derived = deriveWorktreeSnapshotState(match);
    return {
      ...w,
      ...(derived.branch ? { worktreeBranch: derived.branch } : {}),
      worktreeState: derived.state,
    };
  });
}

export function stopBotWorker(botId: string, workerSessionId: string): void {
  const worker = SessionRepo.getSlim(workerSessionId);
  if (
    !worker ||
    worker.botId !== botId ||
    (worker.kind !== "bot-worker" && worker.botRole !== "init")
  ) {
    throw new Error(`Worker session not found for this bot: ${workerSessionId}`);
  }
  runtimeManager.interrupt(workerSessionId);
  emitBotUpdated(botId);
}

/** Launch an isolated `kind="bot", botRole="init"` session to analyze the
 *  owner's role brief and refine `SOUL.md`, attached as a compact inline card
 *  inside `homeSession`. When it completes, the closing reply is posted
 *  directly into `homeSession` as the Bot's first greeting. */
export async function startSoulBootstrapSession(
  bot: Bot,
  homeSession: Session,
  homeDir: string,
): Promise<Session> {
  const now = Date.now();
  const isZh = /[\u4e00-\u9fff]/.test(`${bot.name}${bot.description}`);
  const title = isZh ? "初始化人设" : "Initial SOUL Setup";
  const providerName = providerRegistry.get(bot.providerId)?.displayName ?? bot.providerId;
  const initSession: Session = {
    id: uid(),
    projectId: BOT_HOME_PROJECT_ID,
    providerId: bot.providerId,
    claudeSessionId: null,
    kind: "bot",
    parentSessionId: homeSession.id,
    botId: bot.id,
    botRole: "init",
    botItemId: null,
    channelSource: null,
    channelExternalId: null,
    title,
    status: "idle",
    model: bot.model,
    effort: bot.effort,
    permissionMode: bot.permissionMode,
    customModelId: bot.customModelId,
    antigravityAccountId: bot.antigravityAccountId,
    archived: false,
    pinnedAt: null,
    contextSnapshot: null,
    todos: null,
    subagents: null,
    planDraft: null,
    turnFiles: null,
    usageHistory: null,
    bookmarks: null,
    subagentTranscripts: null,
    envMode: "local",
    worktreePath: null,
    wtStyle: null,
    createdAt: now,
    updatedAt: now,
  };
  SessionRepo.create(initSession);
  broadcastSessionChanged(initSession);

  const modelDisplay = await resolveWorkerModelDisplay({
    providerId: bot.providerId,
    model: bot.model,
    customModelId: bot.customModelId,
    antigravityAccountId: bot.antigravityAccountId,
  });
  const runId = uid();
  const messageId = `bw_${runId}`;
  const startedAt = Date.now();
  const track: ActiveWorkerTrack = {
    runId,
    messageId,
    botId: bot.id,
    parentSessionId: homeSession.id,
    projectId: BOT_HOME_PROJECT_ID,
    projectName: "SOUL.md",
    title,
    providerId: bot.providerId,
    providerName,
    model: modelDisplay.model,
    modelLabel: modelDisplay.modelLabel,
    isFollowUp: false,
    isInit: true,
    startedAt,
    lastActivityPushAt: 0,
    messages: new Map(),
    settled: false,
  };
  activeWorkers.set(initSession.id, track);

  publishWorkerCard(
    homeSession.id,
    {
      runId,
      messageId,
      botId: bot.id,
      workerSessionId: initSession.id,
      projectId: BOT_HOME_PROJECT_ID,
      projectName: "SOUL.md",
      title,
      providerId: bot.providerId,
      providerName,
      ...(modelDisplay.model && modelDisplay.model !== "default" ? { model: modelDisplay.model } : {}),
      ...(modelDisplay.modelLabel ? { modelLabel: modelDisplay.modelLabel } : {}),
      status: "running",
      isInit: true,
      startedAt,
    },
    true,
  );
  emitBotUpdated(bot.id);

  const prompt = buildSoulBootstrapPrompt(bot, homeDir);
  const visibleText = buildSoulBootstrapVisibleText(bot);
  const promptId = `u_${uid()}`;
  const promptAt = Date.now();
  const promptBlocks = [{ kind: "text", text: visibleText }];
  MessageRepo.upsertMany([
    {
      id: promptId,
      sessionId: initSession.id,
      role: "user",
      content: { blocks: promptBlocks },
      createdAt: promptAt,
    },
  ]);

  try {
    await executeSendTurn(
      {
        sessionId: initSession.id,
        prompt,
        userMessage: {
          id: promptId,
          createdAt: promptAt,
          blocks: promptBlocks,
        },
      },
      "bot-init",
    );
  } catch (err) {
    activeWorkers.delete(initSession.id);
    publishWorkerCard(
      homeSession.id,
      {
        runId,
        messageId,
        botId: bot.id,
        workerSessionId: initSession.id,
        projectId: BOT_HOME_PROJECT_ID,
        projectName: "SOUL.md",
        title,
        providerId: bot.providerId,
        providerName,
        ...(modelDisplay.model && modelDisplay.model !== "default" ? { model: modelDisplay.model } : {}),
        ...(modelDisplay.modelLabel ? { modelLabel: modelDisplay.modelLabel } : {}),
        status: "failed",
        isInit: true,
        startedAt,
        finishedAt: Date.now(),
        errorMessage: (err as Error).message,
      },
      true,
    );
    emitBotUpdated(bot.id);
    throw err;
  }

  return initSession;
}
