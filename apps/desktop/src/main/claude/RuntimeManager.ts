/**
 * RuntimeManager — per-session turn lifecycle, now provider-agnostic.
 *
 * Replaces the old ClaudeRuntime-based implementation. Instead of `new ClaudeRuntime()`,
 * it resolves a provider from the registry and constructs a ProviderContext that bridges
 * events to the renderer and async approval/user-input requests via ApprovalBridge.
 */
import { app } from "electron";
import { sendToRenderer } from "@main/window.js";
import { IPC, type ReferencedSessionInput, type PluginMentionRef } from "@contracts/ipc";
import {
  buildPluginContextSection,
  registerPluginToolsSession,
  unregisterPluginToolsSession,
} from "@main/pluginApp/aiBridge.js";
import type { RuntimeEvent, PermissionMode, EffortLevel, ContextSnapshot, TurnUsageRecord, TurnFileEntry, TurnReplyQuote, UserMessageEvent, UpstreamIssueEvent, SubagentTranscriptBlock, SubagentSnapshot, BashTaskSnapshot, SessionRevisedEvent } from "@contracts/runtime";
import type { Session, MessageRecord } from "@contracts/session";
import type { ProviderContext, TurnHandle, StartTurnRequest, UserInputAnswers, PlanApprovalDecision, RevisionGuiPrompt } from "@contracts/provider";
import { providerRegistry } from "@main/providers/registry.js";
import { SessionRepo, ProjectRepo, MessageRepo } from "@main/store/repositories.js";
import { CustomModelStore } from "@main/lib/secretStore.js";
import { resolveClaudeCliTurnConfig } from "@main/lib/claudeCliModels.js";
import { CLAUDE_CLI_CONFIG_ID, CLAUDE_CLI_DEFAULT_MODEL } from "@contracts/customModel";
import { ApprovalBridge } from "./ApprovalBridge.js";
import { getFileSnapshot, dropFileSnapshot, setFilePreListener } from "@main/lib/fileSnapshotRegistry.js";
import { restoreFiles } from "@main/lib/fileSnapshot.js";
import { extractMutatedFilePaths, registerExternalArtifact } from "@main/lib/externalArtifacts.js";
import { expandTilde } from "@main/lib/bashWriteGuard.js";
import { addReadGuardAllowedRoot } from "@main/lib/readGuard.js";
import {
  buildCarryoverSection,
  buildReferencedSessionsSection,
  composeTurnPromptWithContext,
  sliceMessagesUntil,
  type ReferencedSessionPayload,
} from "@main/lib/historyCarryover.js";
import { isAbsolute, join, resolve } from "node:path";
import { BridgeRegistry } from "@main/providers/bridge/bridgeRegistry.js";
import type { BridgeHandle } from "@main/providers/bridge/bridgeServer.js";
import { mobileEventBus } from "@main/mobile/MobileEventBus.js";
import { broadcastRuntimeEvent } from "@main/lib/sessionSync.js";
import { invalidateUsageStats } from "@main/lib/usageStats.js";
import { botManager } from "@main/bots/BotManager.js";
import { getBotMcpUrlForSession, unregisterBotMcpSession } from "@main/bots/botMcpHost.js";
import { applyTurnPluginMentions } from "@main/bots/botPluginForwarding.js";
import { unregisterDesktopSession } from "@main/desktop/desktopService.js";
import { closeHiddenAgentBrowserViewsForSession } from "@main/browser/agentBrowserTools.js";
import {
  buildBotCompactionRefreshBlock,
  buildBotMemoryDeltaBlock,
  sliceMessagesAfterLastContextDivider,
} from "@main/bots/botPreamble.js";
import {
  clearPendingRelayedReports,
  consumePendingRelayedReports,
  formatPendingRelayedReportsBlock,
  resolveCoordinatorOverrides,
} from "@main/bots/botTokenOpts.js";
import type { BotWorkerCapability } from "@contracts/bot";
import { log } from "@main/lib/logger.js";

interface SessionRuntime {
  /** The TurnHandle for the currently running turn, if any. */
  handle?: TurnHandle;
  /** The claude/provider session id captured from the system/init message. */
  providerSessionId: string | null;
  /** ProviderContext (long-lived for the session). */
  ctx: ProviderContext;
  /** Cwd of the most recent (or current) turn. Stashed so rewindTurn
   *  can resolve snapshot paths without having to ask the provider
   *  (the TurnHandle interface doesn't expose it). */
  lastCwd: string | null;
  /** Wall-clock ms when the current turn started (Date.now()). Used to
   *  compute `durationMs` in the per-turn usage history. */
  turnStartedAt: number;
  /** Set at `turn.done` with the turn's endedAt/durationMs; consumed by the
   *  next `token-usage.updated` (the turn-end context snapshot, which the
   *  adapter fires asynchronously OFF the turn's critical path, so it lands
   *  after turn.done) to append the per-turn usage-history record with the
   *  turn's final throughput/cost data. Flushed at the next sendTurn if no
   *  snapshot ever arrives (all-zero usage turn / abort before result). */
  pendingTurnEnd?: { endedAt: number; durationMs: number };
  /** Latest context snapshot emitted by the adapter (tracked from
   *  `token-usage.updated` events). Read at `turn.done` to build the
   *  per-turn usage history entry. */
  lastContextSnapshot?: ContextSnapshot;
  /** Last-known totalTokens per subagent taskId, from the REPLACE rosters in
   *  `subagent.update`. The adapter clamps gateway-noise collapses, so each
   *  agent's value is monotonic — per-turn consumption is the sum of positive
   *  deltas against this map. A background subagent that outlives its
   *  spawning turn accrues later growth to whichever turn is settling then. */
  subagentTokensByTask: Map<string, number>;
  /** Merged subagent transcripts, keyed by the spawning Task tool_use id.
   *  Updated (per key) from `subagent.transcript` events and persisted whole
   *  after each update. ACCUMULATES ACROSS TURNS — the side-panel subagent
   *  viewer is a review surface, entries live for the session's lifetime
   *  (replayed to the renderer at each turn start; see sendTurn). */
  subagentTranscripts: Map<string, SubagentTranscriptBlock[]>;
  /** Latest subagent roster (REPLACE snapshots from `subagent.update`).
   *  Accumulated across turns the same way as subagentTranscripts — a new
   *  turn's adapter starts with EMPTY state, so without this carry-over its
   *  first roster flush would REPLACE the renderer's/DB's history away. */
  lastSubagents: SubagentSnapshot[];
  /** Latest bash-task roster (REPLACE snapshots from `bash-tasks.update`).
   *  Same carry-over rationale as lastSubagents: a backgrounded command can
   *  outlive its spawning turn's adapter (the settle gate keeps the CLI
   *  alive for it), so the next turn replays this list until the fresh
   *  adapter's first event replaces it. Process-lifetime only — NOT
   *  persisted (the CLI dies with the app, taking its commands with it). */
  lastBashTasks: BashTaskSnapshot[];
  /** Settled task ids explicitly cleared by the user. Filtered out on every
   *  subsequent REPLACE flush so live adapters don't resurrect dismissed
   *  records. A taskId re-entering as `running` is automatically un-dismissed. */
  dismissedBashTaskIds: Set<string>;
  dismissedSubagentIds: Set<string>;
  /** Subagent token growth observed since the last usage-history record
   *  settled (i.e. during the current turn). Copied into the record as
   *  `subagentTokens` and reset by settlePendingTurnEnd. */
  turnSubagentTokens: number;
  /** Per-turn usage history for this session. Hydrated from the persisted
   *  session row at bind; appended at each `turn.done` and written back. */
  usageHistory: TurnUsageRecord[];
  /** 1-based turn counter, incremented at each sendTurn. Used to tag browser
   *  screenshots with a per-turn directory (`turn-<N>`). In-memory only —
   *  restarts restart the count, matching the per-session runtime lifetime. */
  turnCount: number;
  /** User message id of the currently dispatching/running turn (from
   *  `input.userMessage?.id`), excluded from `getPersistedMessages()` so an
   *  edit-resend's eager DB insert isn't duplicated inside carryover context. */
  activeUserMessageId?: string;
  /** When the session's config uses the OpenAI protocol, this holds the
   *  customModelId whose bridge we acquired (paired with a release on
   *  dispose). Undefined for anthropic-protocol / no-custom-model sessions. */
  bridgeConfigId?: string;
  /** The bridge handle when this session has acquired an OpenAI bridge. We
   *  keep it to read its localUrl when rewriting the apiConfig each turn, and
   *  to know the bridge is alive. Released in dispose(). */
  bridgeHandle?: { localUrl: string };
  /** Unsubscribe for the bridge status subscription below. The bridge is
   *  SHARED across sessions (one server per config), so its retry statuses
   *  fan out to every subscriber; we attribute them to this session as
   *  `upstream.issue` events (the renderer gates the hint on the session's
   *  running state, so a retry that belongs to another session's request is
   *  harmless noise). Paired with acquire/release above. */
  bridgeStatusUnsubscribe?: () => void;
  /** Delta-coalesced content events emitted during the currently running turn,
   *  replayed to mobile SSE clients that (re)connect mid-turn. Cleared on
   *  sendTurn / turn.done / error / dispose. */
  activeTurnEvents: RuntimeEvent[];
  /** Approximate character budget consumed by activeTurnEvents (safety cap). */
  activeTurnEventChars: number;
  /** Whether `handle.done` has settled. Used alongside `handle.isRunning()`
   *  because `interrupt()` flips `isRunning()` to false immediately while
   *  the provider's cleanup is still unwinding toward `turn.done`. */
  handleSettled: boolean;
  /** Monotonic turn-start sequence per session; lets `interrupt()` abort a
   *  turn that is still inside async setup / `provider.startTurn`. */
  turnStartSeq: number;
  interruptedBeforeStartSeq: number;
  inFlightStart?: Promise<void>;
  /** Plugin keys mentioned at any point in this session (keeps `on-mention`
   *  tools active across follow-up turns in the same conversation). */
  mentionedPluginKeys: Set<string>;
  /** Plugin `@` mentions attached to the latest non-wakeup (user) turn.
   *  Cleared on any normal turn without plugin mentions; preserved across
   *  `bot-wakeup` / internal automatic wakeups so a Bot coordinator can still
   *  forward them when dispatching or continuing a Worker. */
  lastTurnPluginMentions: PluginMentionRef[];
  /** Most recent resolved mention list seen per `pluginKey` in this session
   *  so explicit `pluginKeys` forwarding from a Bot can re-attach context. */
  lastMentionsByPluginKey: Map<string, PluginMentionRef[]>;
  /** Set when a `compact.result` event occurs on a `kind === "bot"` session;
   *  consumed on the next turn to re-anchor the bot on its latest SOUL.md,
   *  MEMORY.md, and bound project context across all providers. */
  needsBotCompactionRefresh: boolean;
  /** Last Coordinator stable system-prompt fingerprint & MEMORY.md hash seen
   *  on this live runtime. When only MEMORY.md changes, persistent-transport
   *  providers keep the warm host alive and receive an inline delta instead. */
  lastBotStableFingerprint?: string;
  lastBotMemoryHash?: string;
  /** Execution MCP capabilities enabled on a `kind === "bot-worker"` session
   *  (unioned across turns so follow-up messages keep active capabilities). */
  workerCapabilities: Set<BotWorkerCapability>;
}

const approvalBridge = new ApprovalBridge();

function resolveSessionContextsDir(): string | undefined {
  try {
    const dir = join(app.getPath("userData"), "session-contexts");
    addReadGuardAllowedRoot(dir);
    return dir;
  } catch {
    return undefined;
  }
}

/** How long the turn.done handler waits before settling a stashed pending
 *  turn-end record with whatever snapshot is known. Must exceed the adapter's
 *  path-B control-channel race (CONTEXT_USAGE_PATH_B_TIMEOUT_MS = 3s) so an
 *  imminent REAL turn-end snapshot settles via the token-usage.updated branch
 *  first; the timer only backfills when no snapshot ever comes. */
const TURN_END_SETTLE_GRACE_MS = 4_000;
/** Main-process stream-delta coalescing window (~60 Hz). When multiple fast
 *  sessions output concurrently, per-token IPC sends flood Chromium's IPC pipe
 *  and renderer event loop. Merging adjacent same-(sessionId, messageId, type)
 *  deltas over a 16 ms window collapses hundreds/thousands of frames/sec down
 *  to at most ~60/sec per session while preserving exact intra-session causal
 *  ordering (any non-delta event flushes that session's queue synchronously). */
const DELTA_COALESCE_MS = 16;
const DELTA_COALESCE_MAX_CHARS = 32_768;
/** Safety caps for the per-session in-flight turn replay buffer. Adjacent
 *  same-message `text.delta`/`thinking` frames are coalesced in place, so even
 *  a long turn normally occupies only a handful of entries; the cap guards
 *  against pathological tool outputs eating unbounded heap. */
const ACTIVE_TURN_REPLAY_MAX_EVENTS = 2_000;
const ACTIVE_TURN_REPLAY_MAX_CHARS = 2 * 1024 * 1024;

type StreamDeltaEvent = Extract<RuntimeEvent, { type: "text.delta" | "thinking" | "stream.activity" }>;

class RuntimeManager {
  private sessions = new Map<string, SessionRuntime>();
  private pendingDeltas = new Map<string, StreamDeltaEvent[]>();
  private deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
  /** Optional observer fired for every emitted RuntimeEvent (after the
   *  renderer push + persistence). Used by the NotificationManager to decide
   *  whether an OS notification is warranted. Set via {@link setObserver}. */
  private observer: ((e: RuntimeEvent) => void) | null = null;
  /** Additional always-on observers (orchestrator worker lifecycle mapping).
   *  Unlike the single-slot {@link observer}, these survive independently —
   *  the NotificationManager's setObserver must not evict the orchestrator. */
  private observers = new Set<(e: RuntimeEvent) => void>();

  private recordActiveTurnEvent(e: RuntimeEvent): void {
    const rt = this.sessions.get(e.sessionId);
    if (!rt) return;
    if (e.type === "turn.done" || e.type === "error") {
      rt.activeTurnEvents = [];
      rt.activeTurnEventChars = 0;
      return;
    }
    const buf = rt.activeTurnEvents;
    if (e.type === "text.delta" || e.type === "thinking") {
      if (rt.activeTurnEventChars >= ACTIVE_TURN_REPLAY_MAX_CHARS) return;
      const budget = ACTIVE_TURN_REPLAY_MAX_CHARS - rt.activeTurnEventChars;
      const chunk = e.text.length > budget ? e.text.slice(0, budget) : e.text;
      if (!chunk) return;
      const last = buf[buf.length - 1];
      if (last && last.type === e.type && last.messageId === e.messageId) {
        buf[buf.length - 1] = { ...last, text: last.text + chunk };
      } else {
        if (buf.length >= ACTIVE_TURN_REPLAY_MAX_EVENTS) return;
        buf.push({ ...e, text: chunk });
      }
      rt.activeTurnEventChars += chunk.length;
      return;
    }
    if (e.type === "tool.use.update") {
      for (let i = buf.length - 1; i >= 0; i--) {
        const prev = buf[i];
        if (prev && prev.type === "tool.use" && prev.toolCallId === e.toolCallId) {
          buf[i] = {
            ...prev,
            ...(e.toolName ? { toolName: e.toolName } : {}),
            input: e.input,
          };
          return;
        }
      }
      if (buf.length < ACTIVE_TURN_REPLAY_MAX_EVENTS) buf.push(e);
      return;
    }
    if (e.type === "plan.update" || e.type === "turn.files") {
      const idx = buf.findIndex((item) => item.type === e.type);
      if (idx >= 0) {
        buf[idx] = e;
      } else if (buf.length < ACTIVE_TURN_REPLAY_MAX_EVENTS) {
        buf.push(e);
      }
      return;
    }
    if (
      e.type === "user.message" ||
      e.type === "tool.use" ||
      e.type === "tool.result" ||
      e.type === "compact.result" ||
      e.type === "browser.image" ||
      e.type === "tool.media"
    ) {
      if (buf.length >= ACTIVE_TURN_REPLAY_MAX_EVENTS) return;
      if (e.type === "tool.result" && rt.activeTurnEventChars >= ACTIVE_TURN_REPLAY_MAX_CHARS) {
        return;
      }
      buf.push(e);
      if (e.type === "tool.result") {
        rt.activeTurnEventChars += typeof e.content === "string" ? e.content.length : 256;
      }
    }
  }

  private deliverEventToConsumers(e: RuntimeEvent): void {
    this.recordActiveTurnEvent(e);
    sendToRenderer(IPC.CLAUDE_EVENT, { channel: IPC.CLAUDE_EVENT, sessionId: e.sessionId, event: e });
    // Fan out to mobile clients over SSE. Same fire-and-forget contract — a
    // thrown subscriber is swallowed inside broadcast(). No subscribers ⇒
    // cheap no-op, so this is safe even when the mobile feature is unused.
    try {
      mobileEventBus.broadcast(e);
    } catch (err) {
      log.error(`mobile event bus error: ${(err as Error).message}`);
    }
  }

  private notifyObservers(e: RuntimeEvent): void {
    // Notify the global observer (NotificationManager) after the renderer
    // push + persistence. Fire-and-forget; errors in the observer must not
    // disrupt the event stream.
    try {
      this.observer?.(e);
    } catch (err) {
      log.error(`notification observer error: ${(err as Error).message}`);
    }
    // Additional always-on observers (orchestrator). Same best-effort
    // contract, isolated per-subscriber so one broken observer can't starve
    // the rest.
    for (const fn of this.observers) {
      try {
        fn(e);
      } catch (err) {
        log.error(`runtime observer error: ${(err as Error).message}`);
      }
    }
  }

  private scheduleDeltaFlush(): void {
    if (this.deltaFlushTimer !== null) return;
    this.deltaFlushTimer = setTimeout(() => {
      this.deltaFlushTimer = null;
      this.flushAllDeltas();
    }, DELTA_COALESCE_MS);
    this.deltaFlushTimer.unref();
  }

  private flushSessionDeltas(sessionId: string): void {
    const list = this.pendingDeltas.get(sessionId);
    if (!list || list.length === 0) return;
    this.pendingDeltas.delete(sessionId);
    for (const delta of list) {
      this.deliverEventToConsumers(delta);
      this.notifyObservers(delta);
    }
    if (this.pendingDeltas.size === 0 && this.deltaFlushTimer !== null) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = null;
    }
  }

  private flushAllDeltas(): void {
    if (this.pendingDeltas.size === 0) return;
    const entries = Array.from(this.pendingDeltas.entries());
    this.pendingDeltas.clear();
    for (const [, list] of entries) {
      for (const delta of list) {
        this.deliverEventToConsumers(delta);
        this.notifyObservers(delta);
      }
    }
  }

  private enqueueDelta(e: StreamDeltaEvent): void {
    let list = this.pendingDeltas.get(e.sessionId);
    if (!list) {
      list = [e];
      this.pendingDeltas.set(e.sessionId, list);
    } else {
      const last = list[list.length - 1];
      if (last && last.type === "stream.activity" && e.type === "stream.activity") {
        list[list.length - 1] = {
          ...last,
          estimatedTokens: last.estimatedTokens + e.estimatedTokens,
        };
      } else if (
        last &&
        last.type !== "stream.activity" &&
        e.type !== "stream.activity" &&
        last.type === e.type &&
        last.messageId === e.messageId
      ) {
        list[list.length - 1] = { ...last, text: last.text + e.text };
      } else {
        list.push(e);
      }
    }
    const tail = list[list.length - 1];
    if (tail && tail.type !== "stream.activity" && tail.text.length >= DELTA_COALESCE_MAX_CHARS) {
      this.flushSessionDeltas(e.sessionId);
      return;
    }
    this.scheduleDeltaFlush();
  }

  /** Register a global event observer. Only one at a time (the
   *  NotificationManager). Pass null to detach. */
  setObserver(fn: ((e: RuntimeEvent) => void) | null): void {
    this.observer = fn;
  }

  /** Register an additional broadcast observer; returns a detach function.
   *  Observers are fired AFTER persistence, best-effort (exceptions are
   *  swallowed so a broken observer can't kill a turn's event fan-out). */
  addObserver(fn: (e: RuntimeEvent) => void): () => void {
    this.observers.add(fn);
    return () => this.observers.delete(fn);
  }

  /** Create or reuse the runtime state for a GUI session. Idempotent. */
  bindSession(session: Session): void {
    if (this.sessions.has(session.id)) return;

    const pendingToolCalls = new Map<string, { toolName: string; paths: string[] }>();

    const emit = (rawEvent: RuntimeEvent) => {
      if (rawEvent.type === "text.delta" || rawEvent.type === "thinking") {
        if (!rawEvent.text) return;
        this.enqueueDelta(rawEvent);
        return;
      }
      if (rawEvent.type === "stream.activity") {
        if (!Number.isFinite(rawEvent.estimatedTokens) || rawEvent.estimatedTokens <= 0) return;
        this.enqueueDelta(rawEvent);
        return;
      }
      // Flush any buffered stream deltas for THIS session synchronously so
      // non-delta events (tool.use, turn.done, approval, error, ...) strictly
      // preserve intra-session causal order.
      this.flushSessionDeltas(rawEvent.sessionId);

      // Stamp the turn-end wall-clock ONCE and share it with both consumers:
      // the usage record filed below (keyed by this timestamp) and the renderer
      // (which adopts it as turnMeta.endedAt). The renderer uses the match to
      // show the turn's token count, and two independent Date.now() calls would
      // never be equal. Stamped here because this is the single exit every
      // provider event passes through — no per-adapter bookkeeping.
      const stamped: RuntimeEvent =
        rawEvent.type === "turn.done" && rawEvent.endedAt === undefined
          ? { ...rawEvent, endedAt: Date.now() }
          : rawEvent;
      const e = this.filterDismissedRoster(session.id, stamped);
      this.deliverEventToConsumers(e);
      // Persist capsule state so the top-right status pill reloads on
      // session reopen. Each event type → one Repo call, fire-and-forget.
      // contextSnapshot / todos / subagents / planDraft are all JSON blobs.
      if (e.type === "turn.started") {
        // Provider-initiated turn resume (e.g. Claude CLI auto-resuming after
        // a background bash task finished). Flush any pending usage record from
        // the prior turn first, mark the session running, and reset the
        // mobile reconnect replay buffer for the resumed turn.
        const rt = this.sessions.get(session.id);
        if (rt) {
          this.settlePendingTurnEnd(session.id, rt);
          rt.turnStartedAt = e.startedAt;
          rt.handleSettled = false;
          rt.activeUserMessageId = undefined;
          rt.activeTurnEvents = [];
          rt.activeTurnEventChars = 0;
          rt.turnCount++;
        }
        try {
          SessionRepo.updateStatus(session.id, "running");
        } catch (err) {
          log.error(`failed to persist running status: ${(err as Error).message}`);
        }
      } else if (e.type === "token-usage.updated") {
        try {
          SessionRepo.updateSnapshot(session.id, e.snapshot);
        } catch (err) {
          log.error(`failed to persist context snapshot: ${(err as Error).message}`);
        }
        // Track the latest snapshot; if a turn just ended, its deferred
        // usage-history record settles now (the adapter fires the turn-end
        // snapshot asynchronously, AFTER turn.done — see pendingTurnEnd).
        const rt = this.sessions.get(session.id);
        if (rt) {
          rt.lastContextSnapshot = e.snapshot;
          this.settlePendingTurnEnd(session.id, rt);
        }
      } else if (e.type === "turn.done") {
        try {
          SessionRepo.updateStatus(session.id, e.reason === "error" ? "errored" : "idle");
        } catch (err) {
          log.error(`failed to persist idle status: ${(err as Error).message}`);
        }
        const rtDone = this.sessions.get(session.id);
        if (rtDone) rtDone.activeUserMessageId = undefined;
        // Mark a new Bot's first-run onboarding done after its first normal
        // completed turn so `<mcode-bot-first-run>` stops riding later turns.
        if (session.kind === "bot" && session.botId && e.reason === "end_turn") {
          botManager.markFirstRunCompleted(session.botId);
        }
        // Persist the per-turn token/cost history. The turn's FINAL snapshot
        // (throughput/cost from result.usage) is published asynchronously by
        // the adapter after turn.done — it must never delay turn.done, as
        // slow gateway control channels used to stall it for tens of seconds.
        // So: stash the timings here, append the record when the turn-end
        // snapshot lands (settlePendingTurnEnd above), and let the next
        // sendTurn flush it with the last-known snapshot if none ever does.
        const rt = this.sessions.get(session.id);
        if (rt && rt.turnStartedAt > 0) {
          // Reuse the event's stamped instant (NOT a fresh Date.now()) so the
          // usage record's endedAt is exactly the value the renderer stored on
          // turnMeta — that equality is how the receipt finds this turn's
          // tokens.
          const endedAt = e.endedAt ?? Date.now();
          rt.pendingTurnEnd = {
            endedAt,
            durationMs: Math.max(0, endedAt - rt.turnStartedAt),
          };
          // Ordering, as observed in production (usage history silently lost on
          // single-turn sessions): the adapter emits the turn-end snapshot from
          // handleResult BEFORE flushFinal's turn.done, so this stash used to
          // sit forever — the earlier token-usage.updated found nothing pending,
          // and single-turn sessions (side chats) had no next sendTurn to
          // backfill. Two settle paths now cover both orders:
          //  - the snapshot already landed → settle on a short grace timer
          //    (path C publishes synchronously; only a slow path-B control
          //    request lands later, ≤ its 3s race). Waiting the grace out lets
          //    an imminent REAL snapshot win via the branch below instead of
          //    freezing a stale mid-turn path-A value into the record.
          //  - the snapshot truly never arrives → the same timer backfills with
          //    the last-known snapshot rather than dropping the turn entirely.
          setTimeout(() => {
            try {
              this.settlePendingTurnEnd(session.id, rt);
            } catch {
              /* settle already logs its own persistence errors */
            }
          }, TURN_END_SETTLE_GRACE_MS).unref();
        }
      } else if (e.type === "compact.result") {
        if (session.kind === "bot") {
          const rt = this.sessions.get(session.id);
          if (rt) {
            rt.needsBotCompactionRefresh = true;
            log.info(
              `bot: compaction (${e.trigger}) observed on session ${session.id}; queued SOUL/MEMORY re-anchor for next turn`,
            );
          }
        }
      } else if (e.type === "todo.update") {
        try {
          SessionRepo.updateTodos(session.id, e.todos);
        } catch (err) {
          log.error(`failed to persist todos: ${(err as Error).message}`);
        }
      } else if (e.type === "subagent.update") {
        try {
          SessionRepo.updateSubagents(session.id, e.agents);
        } catch (err) {
          log.error(`failed to persist subagents: ${(err as Error).message}`);
        }
        const rt = this.sessions.get(session.id);
        if (rt) {
          // Carry the roster across turns (a fresh adapter starts empty —
          // see sendTurn's replay).
          rt.lastSubagents = e.agents;
          // Attribute each agent's token growth to the turn that is currently
          // settling (see subagentTokensByTask). Values are monotonic per agent
          // (adapter-clamped), so positive deltas are the agent's real burn;
          // a decrease never arrives but is defensively ignored anyway.
          for (const a of e.agents) {
            const tok = typeof a.totalTokens === "number" && a.totalTokens > 0 ? a.totalTokens : 0;
            const prev = rt.subagentTokensByTask.get(a.taskId) ?? 0;
            if (tok > prev) {
              rt.turnSubagentTokens += tok - prev;
              rt.subagentTokensByTask.set(a.taskId, tok);
            }
          }
        }
      } else if (e.type === "subagent.transcript") {
        // Merge the per-agent replace-semantics array into the turn's map and
        // persist the whole map. Event rate is message-level (a few per tool
        // call), and persist() is coalesced — cheap enough to write through
        // every time, which keeps the DB row recoverable even if the app dies
        // mid-turn.
        const rt = this.sessions.get(session.id);
        if (rt) {
          rt.subagentTranscripts.set(e.parentToolUseId, e.blocks);
          try {
            SessionRepo.updateSubagentTranscripts(
              session.id,
              Object.fromEntries(rt.subagentTranscripts),
            );
          } catch (err) {
            log.error(`failed to persist subagent transcripts: ${(err as Error).message}`);
          }
        }
      } else if (e.type === "bash-tasks.update") {
        // Carry the bash-task roster across turns (mirror of lastSubagents;
        // NOT persisted — the roster dies with the CLI process).
        const rt = this.sessions.get(session.id);
        if (rt) rt.lastBashTasks = e.tasks;
      } else if (e.type === "plan.update") {
        try {
          SessionRepo.updatePlanDraft(session.id, { plan: e.plan, phase: e.phase });
        } catch (err) {
          log.error(`failed to persist plan draft: ${(err as Error).message}`);
        }
      } else if (e.type === "turn.files") {
        // Persist the per-turn modified-files snapshot so the "本轮修改" card
        // survives a session reopen. The payload already carries adds/dels/before
        // (computed in FileSnapshot.freeze), so we store it verbatim.
        try {
          SessionRepo.updateTurnFiles(session.id, e.files);
        } catch (err) {
          log.error(`failed to persist turn files: ${(err as Error).message}`);
        }
      } else if (e.type === "tool.use") {
        const paths = extractMutatedFilePaths(e.toolName, e.input);
        pendingToolCalls.set(e.toolCallId, { toolName: e.toolName, paths });
      } else if (e.type === "tool.use.update") {
        const prev = pendingToolCalls.get(e.toolCallId);
        const toolName = e.toolName ?? prev?.toolName ?? "";
        if (toolName) {
          const paths = extractMutatedFilePaths(toolName, e.input);
          pendingToolCalls.set(e.toolCallId, {
            toolName,
            paths: paths.length > 0 ? paths : (prev?.paths ?? []),
          });
        }
      } else if (e.type === "tool.result") {
        const tracked = pendingToolCalls.get(e.toolCallId);
        pendingToolCalls.delete(e.toolCallId);
        if (!e.isError && tracked && tracked.paths.length > 0) {
          const rt = this.sessions.get(session.id);
          const cwd = rt?.lastCwd ?? ProjectRepo.get(session.projectId)?.path ?? null;
          for (const rawPath of tracked.paths) {
            const expanded = expandTilde(rawPath);
            const abs = isAbsolute(expanded)
              ? resolve(expanded)
              : cwd
                ? resolve(cwd, expanded)
                : null;
            if (abs) registerExternalArtifact(abs, session.id);
          }
        }
      }
      // NOTE: `turn.rewound` is NOT handled here — it is a host action
      // (RuntimeManager.rewindTurn), not a provider event; it never flows
      // through this emit pipeline. Its persistence (clearing the
      // latest-turn turn_files column) lives in rewindTurn itself, gated
      // on the renderer-declared `latest` flag.
      this.notifyObservers(e);
    };

    const onProviderSessionId = (id: string) => {
      const rt = this.sessions.get(session.id);
      if (!rt) return;
      if (rt.providerSessionId === id) return;
      rt.providerSessionId = id;
      try {
        SessionRepo.updateClaudeSessionId(session.id, id);
      } catch (err) {
        log.error(`failed to persist provider session id: ${(err as Error).message}`);
      }
    };

    const clearProviderSessionId = () => {
      const rt = this.sessions.get(session.id);
      if (rt) rt.providerSessionId = null;
      try {
        SessionRepo.updateClaudeSessionId(session.id, null);
      } catch (err) {
        log.error(`failed to clear provider session id: ${(err as Error).message}`);
      }
    };

    const ctx: ProviderContext = {
      emit,
      onProviderSessionId,
      clearProviderSessionId,
      getPersistedMessages: () => {
        const rt = this.sessions.get(session.id);
        const excludeId = rt?.activeUserMessageId;
        const rows = sliceMessagesAfterLastContextDivider(
          MessageRepo.listBySession(session.id).messages,
        );
        return excludeId ? rows.filter((m) => m.id !== excludeId) : rows;
      },
      log,
      requestApproval: approvalBridge.makeApprovalHandler(session.id, emit),
      requestUserInput: approvalBridge.makeUserInputHandler(session.id, emit),
      requestPlanApproval: approvalBridge.makePlanApprovalHandler(session.id, emit),
      // Expose the per-session always-allow set + current permission mode so
      // the provider's canUseTool can short-circuit without prompting the
      // renderer. Both read the live bridge state, so a mid-turn mode flip
      // (setPermissionMode) is visible to the next tool call immediately.
      isToolAlwaysAllowed: (toolName: string) => approvalBridge.isAlwaysAllowed(session.id, toolName),
      getPermissionMode: () => approvalBridge.getPermissionMode(session.id),
    };
    // Seed the session's permission mode so canUseTool sees the right value
    // from the first tool call (subsequent flips via setPermissionMode update it).
    approvalBridge.setPermissionMode(session.id, session.permissionMode);

    this.sessions.set(session.id, {
      providerSessionId: session.claudeSessionId,
      ctx,
      lastCwd: null,
      turnStartedAt: 0,
      usageHistory: session.usageHistory ?? [],
      turnCount: 0,
      subagentTokensByTask: new Map(),
      turnSubagentTokens: 0,
      // Rehydrate the session-scoped subagent state from the persisted row so
      // sendTurn's cross-turn replay works after ANY rebind — app restart,
      // dispose-on-archive → unarchive, etc. Without this, a fresh bind's
      // empty map means the new turn's first adapter flush would REPLACE the
      // renderer's/DB's accumulated roster away (the replay exists precisely
      // to prevent that, so it must have data to replay).
      subagentTranscripts: new Map(Object.entries(session.subagentTranscripts ?? {})),
      lastSubagents: session.subagents ?? [],
      // Bash tasks are process-lifetime only (nothing persisted on the row —
      // the CLI dies with the app), so a fresh bind always starts empty.
      lastBashTasks: [],
      dismissedBashTaskIds: new Set(),
      dismissedSubagentIds: new Set(),
      activeTurnEvents: [],
      activeTurnEventChars: 0,
      handleSettled: true,
      turnStartSeq: 0,
      interruptedBeforeStartSeq: 0,
      mentionedPluginKeys: new Set(),
      lastTurnPluginMentions: [],
      lastMentionsByPluginKey: new Map(),
      needsBotCompactionRefresh: false,
      workerCapabilities: new Set(),
    });
  }

  /** Read-only snapshot of a session's plugin `@` mention state for Bot-to-Worker forwarding. */
  getSessionPluginMentionState(sessionId: string): {
    mentionedPluginKeys: string[];
    lastTurnPluginMentions: PluginMentionRef[];
    lastMentionsByPluginKey: Map<string, PluginMentionRef[]>;
  } {
    const rt = this.sessions.get(sessionId);
    if (!rt) {
      return {
        mentionedPluginKeys: [],
        lastTurnPluginMentions: [],
        lastMentionsByPluginKey: new Map(),
      };
    }
    const byKey = new Map<string, PluginMentionRef[]>();
    for (const [k, list] of rt.lastMentionsByPluginKey.entries()) {
      byKey.set(k, [...list]);
    }
    return {
      mentionedPluginKeys: Array.from(rt.mentionedPluginKeys),
      lastTurnPluginMentions: [...rt.lastTurnPluginMentions],
      lastMentionsByPluginKey: byKey,
    };
  }

  /** IDs of every session with a currently running turn. Used by the mobile
   *  SSE endpoint to publish a running-state snapshot on (re)connect, so a
   *  phone that missed `turn.done` while backgrounded can self-correct its
   *  client-side running state. */
  runningSessionIds(): string[] {
    const ids: string[] = [];
    for (const [id, rt] of this.sessions) {
      if (rt.handle?.isRunning()) ids.push(id);
    }
    return ids;
  }

  /** True when a session either has an active turn handle OR is mid-way
   *  through `sendTurn` startup (`inFlightStart`, e.g. during Bot turn prep).
   *  Prevents concurrent Bot worker wakeups from colliding with `sendTurn`. */
  isSessionBusy(sessionId: string): boolean {
    const rt = this.sessions.get(sessionId);
    return Boolean(rt && (rt.inFlightStart || rt.handle?.isRunning()));
  }

  /** Snapshot the coalesced in-flight turn events for every currently running
   *  session. Called by the mobile SSE endpoint right before subscribing to
   *  live bus events so a phone connecting mid-turn receives the user prompt
   *  and all streamed content produced so far with no gap and no duplicates. */
  listActiveTurnReplays(): Array<{ sessionId: string; turnStartedAt: number; events: RuntimeEvent[] }> {
    const replays: Array<{ sessionId: string; turnStartedAt: number; events: RuntimeEvent[] }> = [];
    for (const [id, rt] of this.sessions) {
      if (!rt.handle?.isRunning()) continue;
      // Flush any buffered 16ms deltas for this session synchronously so they
      // are folded into activeTurnEvents before we snapshot it.
      this.flushSessionDeltas(id);
      if (rt.activeTurnEvents.length === 0) continue;
      replays.push({
        sessionId: id,
        turnStartedAt: rt.turnStartedAt,
        events: rt.activeTurnEvents.slice(),
      });
    }
    return replays;
  }

  /** Reverse lookup for the service scanner: the GUI session id owning the
   *  given provider (claude CLI) session id. The scanner parses
   *  `--resume=<cliSid>` off the CLI process's command line and needs the
   *  GUI side of that mapping; `providerSessionId` is kept current by
   *  onProviderSessionId, so this always reflects the newest CLI session. */
  findSessionIdByProviderId(providerSessionId: string): string | null {
    for (const [id, rt] of this.sessions) {
      if (rt.providerSessionId === providerSessionId) return id;
    }
    return null;
  }

  /** Append the deferred per-turn usage-history record (stashed by the
   *  turn.done handler in `pendingTurnEnd`) using the latest context
   *  snapshot. No-op when nothing is pending; skips silently when no
   *  snapshot ever arrived (nothing meaningful to record). */
  private settlePendingTurnEnd(sessionId: string, rt: SessionRuntime): void {
    const pending = rt.pendingTurnEnd;
    if (!pending) return;
    rt.pendingTurnEnd = undefined;
    const snap = rt.lastContextSnapshot;
    // Consume this turn's subagent token growth no matter which settle path
    // fired (snapshot arrival / grace timer / next-turn flush) — even when no
    // snapshot means no record is written, the turn is over and the next
    // turn's growth must start from zero.
    const subagentTokens = rt.turnSubagentTokens;
    rt.turnSubagentTokens = 0;
    if (!snap) return;
    try {
      const record: TurnUsageRecord = {
        endedAt: pending.endedAt,
        durationMs: pending.durationMs,
        totalProcessedTokens: snap.totalProcessedTokens,
        outputTokens: snap.outputTokens,
        cacheReadTokens: snap.cacheReadTokens ?? 0,
        cacheCreationTokens: snap.cacheCreationTokens ?? 0,
        costUsd: snap.costUsd,
        subagentTokens: subagentTokens > 0 ? subagentTokens : undefined,
        usedTokens: snap.usedTokens,
        model: snap.model,
      };
      rt.usageHistory = [...rt.usageHistory, record];
      SessionRepo.updateUsageHistory(sessionId, rt.usageHistory);
      invalidateUsageStats();
    } catch (err) {
      log.error(`failed to persist usage history: ${(err as Error).message}`);
    }
  }

  /** Send a user message to the provider and stream events back. */
  async sendTurn(
    session: Session,
    input: {
      prompt: string;
      cwd: string;
      skills?: string[];
      images?: { data: string; mimeType: string }[];
      /** Historical sessions explicitly referenced in this turn (Phase 2). */
      referencedSessions?: ReferencedSessionInput[];
      /** Plugin `@<prefix>` mentions attached to this turn. */
      pluginMentions?: PluginMentionRef[];
      /** Extra plugin keys whose `on-mention` tools should be activated for
       *  this turn (e.g. whole-plugin bindings on scheduled tasks). */
      activePluginToolKeys?: string[];
      /** When true (e.g. `bot-wakeup` / internal auto-wakeup turns), do not
       *  clear `rt.lastTurnPluginMentions` if this turn carries no mentions. */
      preserveLastTurnPluginMentions?: boolean;
      /** Pre-built supplemental plugin context XML (e.g. `<plugin_binding>`
       *  or degraded-plugin warning notes from AutomationScheduler). */
      extraPluginContext?: string | null;
      /** The originating client's user message (id / createdAt / display
       *  blocks). Echoed to every client as a `user.message` RuntimeEvent so
       *  a prompt typed on one device (phone ⇄ PC) renders on the others in
       *  real time; the originator dedupes by id (it appended optimistically
       *  at send). Absent for callers that predate the field — no echo.
       *  `editedMessageId`, when set, marks this as an EDIT and lets the other
       *  clients truncate their own stale tail at that message. */
      userMessage?: {
        id: string;
        createdAt: number;
        blocks: unknown[];
        editedMessageId?: string;
      };
      /** 会话内编排拆解标记(composer 自动编排开关):透传到 StartTurnRequest,
       *  provider 为该回合注入规划者提示 + orch_submit_plan 工具(见
       *  orchestrator/planTool.ts)。支持该能力的 provider 之外忽略。 */
      orchestration?: boolean;
      /** Quote-reply references attached to a main-process-triggered wakeup
       *  turn (e.g. Bot worker completion report). Broadcast on `turn.started`. */
      replyTo?: TurnReplyQuote[];
      /** Scoped execution MCP capabilities for `bot-worker` turns. */
      workerCapabilities?: readonly BotWorkerCapability[];
    },
  ): Promise<void> {
    const rt = this.sessions.get(session.id);
    if (!rt) {
      log.warn(`sendTurn: no runtime bound for session ${session.id}`);
      return;
    }
    if (rt.inFlightStart) {
      log.info(`sendTurn: session ${session.id} startTurn in flight, waiting...`);
      const WAIT_MS = 2500;
      const settled = await Promise.race([
        rt.inFlightStart.then(
          () => true,
          () => true,
        ),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), WAIT_MS)),
      ]);
      if (!settled) {
        log.warn(`sendTurn: session ${session.id} startTurn still in flight after ${WAIT_MS}ms wait, rejecting`);
        throw new Error(`session ${session.id} is currently running`);
      }
    }
    if (rt.handle?.isRunning()) {
      // 上一轮的 SDK 生成器可能处于 flushFinal() 收尾阶段（异步微任务尚未
      // 落地 `finished = true`），而渲染进程在收到 turn.done 后立即通过
      // drainPromptQueueIfIdle 发起了下一轮的 sendTurn IPC。
      // 直接 ignore 会导致整个队列项被渲染进程移除却在主进程被丢弃。
      // 此处等待其真正结束（最长 2500ms），若超时则说明确有并发冲突，
      // 抛出错误让 IPC 层返回失败，渲染进程 catch 分支会保留队列并提示。
      log.info(`sendTurn: session ${session.id} still closing, waiting for handle to finish...`);
      const WAIT_MS = 2500;
      const settled = await Promise.race([
        rt.handle.done.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), WAIT_MS)),
      ]);
      if (!settled || rt.handle?.isRunning()) {
        log.warn(`sendTurn: session ${session.id} still running after ${WAIT_MS}ms wait, rejecting`);
        throw new Error(`session ${session.id} is currently running`);
      }
      log.info(`sendTurn: session ${session.id} handle finished, proceeding`);
    } else if (rt.handle && !rt.handleSettled) {
      // Previous handle was aborted (isRunning() flips false immediately on
      // ac.abort()) or just finished, while its finally/finalize() is still
      // emitting turn.done. Wait briefly so the old turn's turn.done lands
      // BEFORE we reset turnStartedAt / activeTurnEvents for the new turn.
      log.info(`sendTurn: session ${session.id} waiting for closing handle to settle...`);
      const WAIT_MS = 2500;
      await Promise.race([
        rt.handle.done.catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, WAIT_MS)),
      ]);
    }

    const seq = ++rt.turnStartSeq;
    let resolveInFlight!: () => void;
    const inFlightPromise = new Promise<void>((resolve) => {
      resolveInFlight = resolve;
    });
    rt.inFlightStart = inFlightPromise;
    try {

    const provider = providerRegistry.resolve(session.providerId);

    // A previous turn that ended without any turn-end snapshot (all-zero
    // usage / abort before result) left its usage-history record pending —
    // flush it with the last-known snapshot before this turn starts.
    this.settlePendingTurnEnd(session.id, rt);

    // Record turn start time for per-turn usage history persistence.
    rt.turnStartedAt = Date.now();
    rt.activeUserMessageId = input.userMessage?.id;
    rt.activeTurnEvents = [];
    rt.activeTurnEventChars = 0;
    // 1-based turn counter for per-turn artifacts (browser screenshot dirs).
    rt.turnCount++;

    // Reset the per-turn file snapshot before the new turn. This is
    // what makes "rewind last turn" work correctly across consecutive
    // turns: turn N's snapshot is taken from the state at the *start*
    // of turn N (i.e. end of turn N-1), which is what the user
    // expects when clicking 撤销本轮. Without the clear, turn N-1's
    // files would still be in the snapshot and rewind would partially
    // undo turn N-1 instead of fully undoing turn N.
    //
    // DROP the registry entry instead of clear()-ing it in place: an
    // INTERRUPTED previous turn's adapter is still unwinding toward its
    // flushFinal() (ac.abort() resolves the interrupt IPC long before the
    // SDK generator actually rejects), and that adapter holds this
    // session's snapshot instance. An in-place clear() here would (a)
    // empty its records before freeze() runs — the aborted turn's
    // "本轮修改" card is lost — and (b) leave freeze()'s `frozen=true`
    // flag stuck on the SHARED instance, so every recordPre() of this
    // new turn is silently dropped and the new turn's card is lost too
    // (2026-09-04 bug report: both turns' cards missing after
    // interrupt-then-send). Replacing the instance lets the old
    // adapter's late freeze() work on its own (stale) records while
    // this turn starts from a virgin snapshot.
    dropFileSnapshot(session.id);
    setFilePreListener(session.id, (filePath, before) => {
      rt.ctx.emit({
        type: "turn.filePre",
        sessionId: session.id,
        filePath,
        before,
      });
    });

    // Subagent history is SESSION-scoped, not turn-scoped: replay the
    // accumulated roster + transcripts so the fresh turn's adapter (which
    // starts with EMPTY state) can't REPLACE them away with its first
    // flush — the capsule and the side-panel viewer keep showing earlier
    // turns' subagents, running ones first, until the session is deleted.
    if (rt.lastSubagents.length > 0) {
      rt.ctx.emit({
        type: "subagent.update",
        sessionId: session.id,
        agents: rt.lastSubagents,
      });
    }
    // Same cross-turn replay for the bash-task roster: a backgrounded command
    // that outlived the previous turn's adapter must stay visible until the
    // fresh adapter's own events replace the list.
    if (rt.lastBashTasks.length > 0) {
      rt.ctx.emit({
        type: "bash-tasks.update",
        sessionId: session.id,
        tasks: rt.lastBashTasks,
      });
    }
    for (const [parentToolUseId, blocks] of rt.subagentTranscripts) {
      rt.ctx.emit({
        type: "subagent.transcript",
        sessionId: session.id,
        parentToolUseId,
        blocks,
      });
    }

    // If the session is bound to a custom-model config, decrypt its
    // credentials (main-process only) and pass them through to the provider
    // so the turn runs against the user's endpoint. `session.model` carries
    // the selected model id (e.g. "deepseek-v4-pro"); resolveApiConfig
    // validates it against the config's model list (falling back to the first
    // entry if it's been removed). Cleartext lives only in this request
    // object for the duration of the turn.
    let apiConfig: StartTurnRequest["apiConfig"];
    let cliExtraEnv: StartTurnRequest["cliExtraEnv"];
    let shadowMcodeManagedEnv = false;
    // The model id to pass to the SDK `model` option. For a custom config we
    // deliberately leave this undefined: buildCustomEnv pins
    // ANTHROPIC_MODEL from the selected model (with the `[1m]` suffix when it
    // declares 1M context). The binary reads ANTHROPIC_MODEL as its native
    // model-override channel, so passing --model too would just risk
    // disagreeing with the env var.
    // For the built-in path it's the session's model unless "default" (or the
    // Claude CLI default sentinel).
    let modelForReq: string | undefined =
      session.model !== "default" && session.model !== CLAUDE_CLI_DEFAULT_MODEL
        ? session.model
        : undefined;
    if (session.customModelId === CLAUDE_CLI_CONFIG_ID) {
      const cliTurn = await resolveClaudeCliTurnConfig(session.model);
      apiConfig = cliTurn.apiConfig;
      modelForReq = cliTurn.modelForReq;
      cliExtraEnv = cliTurn.cliExtraEnv;
      shadowMcodeManagedEnv = cliTurn.shadowMcodeManagedEnv;
    } else if (session.customModelId) {
      const cfg = CustomModelStore.resolveApiConfig(session.customModelId, session.model);
      if (!cfg) {
        log.warn(`sendTurn: custom model ${session.customModelId} not found, token undecryptable, or no model configured; falling back to default endpoint`);
      } else {
        // OpenAI-protocol endpoints need an in-process bridge that impersonates
        // Anthropic /v1/messages. We rewrite the apiConfig to point at the
        // local bridge, so the rest of the pipeline (buildCustomEnv, the binary)
        // is completely unaware anything special is happening — it just sees an
        // Anthropic-compatible endpoint on localhost. The bridge is shared
        // across sessions via the registry (keyed by config id, ref-counted).
        if (cfg.protocol === "openai") {
          // Surface transient upstream-transport retries (connect timeout /
          // reset / refused) to this session's UI. Without it, a 10s+ retry
          // loop mid-turn looks like an unexplained hang — the final failure
          // does reach the user (502 → API-error card), but the WAITING
          // doesn't. kind:"ok" after a successful retry clears the hint.
          const subscribeBridgeStatus = (handle: BridgeHandle): (() => void) =>
            handle.onStatus((s) => {
              rt.ctx.emit({
                type: "upstream.issue",
                sessionId: session.id,
                kind: s.kind,
                cause: s.cause,
                attempt: s.attempt,
                attempts: s.attempts,
              } satisfies UpstreamIssueEvent);
            });

          // Release any bridge we're holding for a DIFFERENT config (the user
          // may have switched custom models mid-session), then acquire for the
          // current one. We hold exactly one bridge per session; same-config
          // repeats across turns reuse the existing handle without bumping the
          // ref count again.
          if (rt.bridgeConfigId && rt.bridgeConfigId !== session.customModelId) {
            rt.bridgeStatusUnsubscribe?.();
            rt.bridgeStatusUnsubscribe = undefined;
            BridgeRegistry.release(rt.bridgeConfigId);
            rt.bridgeConfigId = undefined;
            rt.bridgeHandle = undefined;
          }
          if (!rt.bridgeConfigId) {
            const handle = await BridgeRegistry.acquire(session.customModelId, cfg);
            rt.bridgeConfigId = session.customModelId;
            rt.bridgeHandle = { localUrl: handle.localUrl };
            rt.bridgeStatusUnsubscribe = subscribeBridgeStatus(handle);
          } else {
            // Same config as last turn — but its CONTENT may have been edited
            // in the settings (thinking declaration, token, headers) while
            // this session kept the bridge. Re-validate and rebuild in place
            // on drift; without this the server keeps translating with the
            // closure it was built with (observed 2026-09-28: an edited
            // thinking declaration made the provider validate the effort
            // against the NEW declaration while the bridge rejected it with
            // the OLD one — "thinking effort ... not applicable ... dropped").
            const handle = await BridgeRegistry.ensureCurrent(rt.bridgeConfigId, cfg);
            if (handle && rt.bridgeHandle && handle.localUrl !== rt.bridgeHandle.localUrl) {
              // Rebuilt on a new port: refresh the cached url + subscription.
              rt.bridgeStatusUnsubscribe?.();
              rt.bridgeHandle = { localUrl: handle.localUrl };
              rt.bridgeStatusUnsubscribe = subscribeBridgeStatus(handle);
            }
          }
          // rt.bridgeHandle is now guaranteed set (we just ensured it above);
          // bind to a local so TS keeps it narrowed through the rewrite below.
          const localUrl = rt.bridgeHandle?.localUrl;
          // Rewrite the apiConfig to point at the local bridge so the rest of
          // the pipeline (buildCustomEnv, the binary) is completely unaware —
          // it just sees an Anthropic-compatible endpoint on localhost.
          apiConfig = { ...cfg, baseUrl: localUrl ?? cfg.baseUrl };
        } else {
          apiConfig = cfg;
        }
        modelForReq = undefined; // env pins ANTHROPIC_MODEL via buildCustomEnv
      }
    }

    // Cross-client user-message echo — emitted BEFORE the provider turn
    // starts so the bubble lands on other clients ahead of the first
    // assistant event. The originator ignores it by id match (see
    // UserMessageEvent); every other client appends it verbatim.
    // Also persist non-edit user messages eagerly so a client fetching DB
    // history mid-turn (or after a crash) never misses the user's prompt;
    // `getPersistedMessages()` already excludes `activeUserMessageId` so
    // provider carryover context will not duplicate it.
    if (input.userMessage) {
      if (!input.userMessage.editedMessageId) {
        try {
          MessageRepo.upsertMany([
            {
              id: input.userMessage.id,
              sessionId: session.id,
              role: "user",
              content: input.userMessage.blocks,
              createdAt: input.userMessage.createdAt,
            },
          ]);
        } catch (err) {
          log.error(`failed to persist user message eagerly: ${(err as Error).message}`);
        }
      }
      rt.ctx.emit({
        type: "user.message",
        sessionId: session.id,
        messageId: input.userMessage.id,
        createdAt: input.userMessage.createdAt,
        blocks: input.userMessage.blocks,
        // Edit marker: receiving clients truncate their stale tail at this
        // message before appending (see store ingestEvent).
        editedMessageId: input.userMessage.editedMessageId,
      } satisfies UserMessageEvent);
    }

    // Unified context assembly for two provider-neutral scenarios:
    //   1. Carryover (Phase 1): session has no live backend `providerSessionId`
    //      yet, but already has persisted SQLite history (e.g. cross-provider
    //      fork or non-Claude fork). Inject `<restored_conversation_context>`
    //      into the model prompt once; once the backend replies with its own
    //      session id, subsequent turns resume natively.
    //   2. Explicit session references (Phase 2): load 1..5 referenced
    //      historical sessions from SQLite and inject `<referenced_sessions>`.
    // Neither wrapper ever touches `input.userMessage` or session titles.
    const overflowDir = resolveSessionContextsDir();
    let carryoverSection: string | null = null;
    let historyCarryoverApplied = false;
    if (!rt.providerSessionId) {
      const persistedPrior = rt.ctx.getPersistedMessages?.() ?? [];
      if (persistedPrior.length > 0) {
        const parentRow = session.parentSessionId ? SessionRepo.get(session.parentSessionId) : null;
        const isCrossFork = Boolean(parentRow && parentRow.providerId !== session.providerId);
        const built = buildCarryoverSection(persistedPrior, {
          reason: isCrossFork ? "cross-provider-fork" : "fork-or-fresh",
          sourceProviderId: isCrossFork ? parentRow?.providerId : undefined,
          overflowDir,
          sessionId: session.id,
          title: session.title,
        });
        if (built) {
          carryoverSection = built.section;
          historyCarryoverApplied = true;
          log.info(
            `runtime: carrying over ${built.messageCount} persisted message(s) into fresh ${session.providerId} session ${session.id} (crossFork=${isCrossFork}, truncated=${built.truncated})`,
          );
        }
      }
    }

    let referencedSection: string | null = null;
    if (input.referencedSessions && input.referencedSessions.length > 0) {
      const seenRefIds = new Set<string>();
      const payloads: ReferencedSessionPayload[] = [];
      for (const ref of input.referencedSessions) {
        const refId = ref.sessionId;
        if (!refId || refId === session.id || seenRefIds.has(refId)) continue;
        seenRefIds.add(refId);
        const refSession = SessionRepo.get(refId);
        if (!refSession || refSession.kind === "terminal") {
          log.warn(`sendTurn: skipping unavailable or terminal referenced session ${refId}`);
          continue;
        }
        const allRefMessages = MessageRepo.listBySession(refId).messages;
        const sliced = sliceMessagesUntil(allRefMessages, ref.untilMessageId);
        if (sliced.length === 0) continue;
        payloads.push({
          sessionId: refSession.id,
          title: refSession.title,
          providerId: refSession.providerId,
          messages: sliced,
        });
      }
      if (payloads.length > 0) {
        const builtRef = buildReferencedSessionsSection(payloads, { overflowDir });
        if (builtRef) {
          referencedSection = builtRef.section;
          log.info(
            `runtime: injecting ${builtRef.count} referenced session(s) into turn for session ${session.id} (${session.providerId})`,
          );
        }
      }
    }

    let pluginContextsSection: string | null = null;
    applyTurnPluginMentions(rt, {
      pluginMentions: input.pluginMentions,
      activePluginToolKeys: input.activePluginToolKeys,
      preserveLastTurnPluginMentions: input.preserveLastTurnPluginMentions,
    });
    const pluginSectionParts: string[] = [];
    if (input.pluginMentions && input.pluginMentions.length > 0) {
      const builtPlugin = await buildPluginContextSection(input.pluginMentions);
      if (builtPlugin.section) {
        pluginSectionParts.push(builtPlugin.section);
        log.info(
          `runtime: injecting ${builtPlugin.count} plugin mention context(s) into turn for session ${session.id}${builtPlugin.truncated ? " (truncated)" : ""}`,
        );
      }
    }
    if (input.extraPluginContext && input.extraPluginContext.trim().length > 0) {
      pluginSectionParts.push(input.extraPluginContext.trim());
    }
    if (pluginSectionParts.length > 0) {
      pluginContextsSection = pluginSectionParts.join("\n\n");
    }

    const effectivePrompt = composeTurnPromptWithContext(input.prompt, {
      carryover: carryoverSection,
      referencedSessions: referencedSection,
      pluginContexts: pluginContextsSection,
    });

    if (session.kind === "bot-worker" && input.workerCapabilities) {
      for (const cap of input.workerCapabilities) {
        rt.workerCapabilities.add(cap);
      }
    }

    let botSystemAppend: string | undefined;
    let botStableFingerprint: string | undefined;
    let botMemoryDeltaBlock: string | undefined;
    let botMcpUrl: string | undefined;
    let coordinatorModelOverride: string | undefined;
    let coordinatorEffortOverride: EffortLevel | undefined;
    const isBotInit = session.kind === "bot" && session.botRole === "init";
    const botPrepT0 = session.kind === "bot" ? performance.now() : 0;
    if (session.kind === "bot" && session.botId) {
      const bot = botManager.get(session.botId);
      const coordOverrides = resolveCoordinatorOverrides(session, bot);
      coordinatorModelOverride = coordOverrides.model;
      coordinatorEffortOverride = coordOverrides.effort;
      if (isBotInit) {
        // Lightweight SOUL initialization: skip mcode-bot MCP server startup,
        // `probeWorkerProviders()`, and bound project `AGENTS.md`/`CLAUDE.md`.
        // Still capture the pre-turn SOUL/MEMORY baseline so post-turn guards
        // snapshot changes and restore any dropped `## Never` rules.
        if (bot) {
          await botManager.captureTurnBaseline(session.id, bot);
        }
      } else {
        try {
          botMcpUrl = await getBotMcpUrlForSession(session.botId, session.id);
        } catch (err) {
          log.warn(`bot-mcp: init failed for session ${session.id}: ${(err as Error).message}`);
        }
        const parts = await botManager.buildSystemAppendPartsForSession(session, Boolean(botMcpUrl));
        if (parts) {
          botSystemAppend = parts.full;
          botStableFingerprint = parts.stableFingerprint;
          if (
            rt.lastBotStableFingerprint === parts.stableFingerprint &&
            rt.lastBotMemoryHash &&
            rt.lastBotMemoryHash !== parts.memoryHash &&
            !rt.needsBotCompactionRefresh
          ) {
            botMemoryDeltaBlock = buildBotMemoryDeltaBlock(parts.cappedMemory);
            log.info(`bot: injecting inline MEMORY.md delta on warm session ${session.id} (preserving host cache)`);
          }
          rt.lastBotStableFingerprint = parts.stableFingerprint;
          rt.lastBotMemoryHash = parts.memoryHash;
        }
      }
      const botPrepDt = performance.now() - botPrepT0;
      if (botPrepDt >= 100) {
        log.info(`perf: bot-turn-prep ${session.id} ${botPrepDt.toFixed(1)}ms init=${isBotInit ? 1 : 0}`);
      }
    }

    const promptPrefixes: string[] = [];
    let botRefreshApplied = false;
    if (session.kind === "bot" && !isBotInit && rt.needsBotCompactionRefresh && botSystemAppend) {
      promptPrefixes.push(buildBotCompactionRefreshBlock(botSystemAppend));
      botRefreshApplied = true;
      log.info(`bot: injecting post-compaction SOUL/MEMORY re-anchor on session ${session.id}`);
    } else if (botMemoryDeltaBlock) {
      promptPrefixes.push(botMemoryDeltaBlock);
    }
    if (session.kind === "bot" && !isBotInit) {
      const relayed = consumePendingRelayedReports(session.id);
      if (relayed.length > 0) {
        promptPrefixes.push(formatPendingRelayedReportsBlock(relayed));
        log.info(`bot: attaching ${relayed.length} zero-wakeup relayed report(s) to next turn on session ${session.id}`);
      }
    }
    const finalPrompt =
      promptPrefixes.length > 0
        ? `${promptPrefixes.join("\n\n")}\n\n${effectivePrompt}`
        : effectivePrompt;

    const effectiveModelForReq =
      coordinatorModelOverride && !apiConfig ? coordinatorModelOverride : modelForReq;
    const effectiveEffortForReq =
      coordinatorEffortOverride ?? (session.effort !== "default" ? session.effort : undefined);

    const req: StartTurnRequest = {
      sessionId: session.id,
      prompt: finalPrompt,
      cwd: input.cwd,
      model: effectiveModelForReq,
      effort: effectiveEffortForReq,
      permissionMode: session.permissionMode !== "default" ? session.permissionMode : undefined,
      resumeProviderSessionId: rt.providerSessionId,
      apiConfig,
      ...(cliExtraEnv ? { cliExtraEnv } : {}),
      ...(shadowMcodeManagedEnv ? { shadowMcodeManagedEnv } : {}),
      projectId: session.projectId,
      antigravityAccountId: session.antigravityAccountId ?? null,
      skills: input.skills,
      // User-attached images (base64 content blocks) — forwarded verbatim to
      // the provider; each adapter maps them onto its SDK's image shape.
      images: input.images,
      // Seed the adapter with the persisted todo list so that incremental
      // TaskUpdate(taskId=N) calls in this turn can resolve against tasks
      // created in earlier turns (the adapter is recreated fresh each turn).
      initialTodos: session.todos ?? undefined,
      // Tag the turn for per-turn artifacts (browser screenshot dirs).
      turnNumber: rt.turnCount,
      historyCarryoverApplied: historyCarryoverApplied || undefined,
      activePluginToolKeys:
        rt.mentionedPluginKeys.size > 0 ? Array.from(rt.mentionedPluginKeys) : undefined,
      ...(botSystemAppend ? { botSystemAppend } : {}),
      ...(botStableFingerprint ? { botStableFingerprint } : {}),
      ...(botMcpUrl ? { botMcpUrl } : {}),
      ...(isBotInit ? { isBotInit: true } : {}),
      ...(session.kind === "bot-worker"
        ? {
            isBotWorker: true,
            workerCapabilities: Array.from(rt.workerCapabilities),
          }
        : {}),
    };

    if (rt.interruptedBeforeStartSeq >= seq) {
      log.info(`sendTurn: session ${session.id} interrupted before startTurn, skipping launch`);
      rt.ctx.emit({ type: "turn.done", sessionId: session.id, reason: "interrupted" });
      return;
    }

    // Register this session's live plugin-tools binding in the unified
    // `mcode-plugins` MCP host before starting the turn so every provider
    // (per-session or process-shared) resolves the right active plugins,
    // permission mode, always-allow grants, and approval bridge.
    registerPluginToolsSession({
      sessionId: session.id,
      providerId: session.providerId,
      getActivePluginToolKeys: () => Array.from(rt.mentionedPluginKeys),
      getPermissionMode: () => approvalBridge.getPermissionMode(session.id),
      isToolAlwaysAllowed: (toolName) => approvalBridge.isAlwaysAllowed(session.id, toolName),
      requestApproval: rt.ctx.requestApproval,
    });

    const handle = await provider.startTurn(req, rt.ctx);
    if (botRefreshApplied) {
      rt.needsBotCompactionRefresh = false;
    }
    rt.handle = handle;
    rt.handleSettled = false;
    // Notify every client (desktop + mobile) that this session is now running,
    // including main-process-driven turns (Bot wakeups, Workers, Automations)
    // where the renderer never called sendPrompt itself.
    broadcastRuntimeEvent({
      type: "turn.started",
      sessionId: session.id,
      startedAt: rt.turnStartedAt || Date.now(),
      ...(input.replyTo && input.replyTo.length > 0 ? { replyTo: input.replyTo } : {}),
    });
    // Remember the cwd for the rewind path (see rewindTurn below).
    rt.lastCwd = input.cwd;

    // Run in background; errors are caught inside the provider's done loop.
    handle.done
      .catch((err) => {
        log.error(`turn failed: ${(err as Error).message}`);
      })
      .finally(() => {
        if (rt.handle === handle) {
          rt.handleSettled = true;
        }
      });

    if (rt.interruptedBeforeStartSeq >= seq) {
      log.info(`sendTurn: session ${session.id} interrupted during startTurn, aborting newly started handle`);
      try {
        handle.interrupt();
      } catch {
        /* ignore */
      }
    }
    } finally {
      if (rt.inFlightStart === inFlightPromise) {
        rt.inFlightStart = undefined;
      }
      resolveInFlight();
    }
  }

  interrupt(sessionId: string): void {
    const rt = this.sessions.get(sessionId);
    if (!rt) return;
    rt.interruptedBeforeStartSeq = rt.turnStartSeq;
    if (!rt.handle) return;
    rt.handle.interrupt();
  }

  /** Stop ONE running CLI task (a long-running bash command the agent
   *  started) without aborting the turn — routes to the provider's
   *  TurnHandle.stopTask (SDK `stop_task` control request). Returns false
   *  when there is nothing that can stop the task (no live turn, or the
   *  provider has no task-level control); throws the provider's error
   *  otherwise (e.g. unknown task id, turn just finished). */
  /** Strip settled roster items that the user previously cleared so live
   *  provider REPLACE flushes don't resurrect dismissed records. A taskId
   *  that re-appears as `running` is automatically un-dismissed. */
  private filterDismissedRoster(sessionId: string, e: RuntimeEvent): RuntimeEvent {
    const rt = this.sessions.get(sessionId);
    if (!rt) return e;
    if (e.type === "bash-tasks.update" && rt.dismissedBashTaskIds.size > 0) {
      let changed = false;
      const tasks = e.tasks.filter((t) => {
        if (t.status === "running") {
          rt.dismissedBashTaskIds.delete(t.taskId);
          return true;
        }
        if (rt.dismissedBashTaskIds.has(t.taskId)) {
          changed = true;
          return false;
        }
        return true;
      });
      return changed ? { ...e, tasks } : e;
    }
    if (e.type === "subagent.update" && rt.dismissedSubagentIds.size > 0) {
      let changed = false;
      const agents = e.agents.filter((a) => {
        if (a.status === "running") {
          rt.dismissedSubagentIds.delete(a.taskId);
          return true;
        }
        if (rt.dismissedSubagentIds.has(a.taskId)) {
          changed = true;
          return false;
        }
        return true;
      });
      return changed ? { ...e, agents } : e;
    }
    return e;
  }

  /** Clear settled (non-running) bash-task or subagent records for a session.
   *  Running entries are preserved. Also remembers dismissed ids in memory so
   *  subsequent REPLACE events from a live provider don't resurrect them. */
  clearSettledTasks(sessionId: string, kind: "commands" | "subagents"): void {
    const rt = this.sessions.get(sessionId);
    if (kind === "commands") {
      if (!rt) return;
      for (const t of rt.lastBashTasks) {
        if (t.status !== "running") rt.dismissedBashTaskIds.add(t.taskId);
      }
      const remaining = rt.lastBashTasks.filter((t) => t.status === "running");
      rt.lastBashTasks = remaining;
      rt.ctx.emit({ type: "bash-tasks.update", sessionId, tasks: remaining });
      return;
    }
    // kind === "subagents"
    if (rt) {
      for (const a of rt.lastSubagents) {
        if (a.status !== "running") rt.dismissedSubagentIds.add(a.taskId);
      }
      const remaining = rt.lastSubagents.filter((a) => a.status === "running");
      rt.lastSubagents = remaining;
      rt.ctx.emit({ type: "subagent.update", sessionId, agents: remaining });
      return;
    }
    const session = SessionRepo.get(sessionId);
    if (!session) return;
    const remaining = (session.subagents ?? []).filter((a) => a.status === "running");
    try {
      SessionRepo.updateSubagents(sessionId, remaining);
    } catch (err) {
      log.error(`failed to persist cleared subagents: ${(err as Error).message}`);
    }
    this.deliverEventToConsumers({ type: "subagent.update", sessionId, agents: remaining });
  }

  async stopTask(sessionId: string, taskId: string): Promise<boolean> {
    const rt = this.sessions.get(sessionId);
    const stop = rt?.handle?.stopTask;
    if (!stop) return false;
    // No isRunning() gate here on purpose: a turn whose background service
    // keeps the CLI process alive is already "done" (turn.done fired), yet
    // the 运行命令 panel must still be able to stop that service. The
    // provider throws when the process is really gone; that maps to false.
    try {
      await stop.call(rt.handle, taskId);
      return true;
    } catch {
      return false;
    }
  }

  dispose(sessionId: string): void {
    this.pendingDeltas.delete(sessionId);
    if (this.pendingDeltas.size === 0 && this.deltaFlushTimer !== null) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = null;
    }
    const rt = this.sessions.get(sessionId);
    if (!rt) return;
    try {
      rt.handle?.interrupt();
    } catch {
      /* ignore */
    }
    const row = SessionRepo.getSlim(sessionId);
    if (row) {
      try {
        providerRegistry.get(row.providerId)?.disposeSession?.(sessionId);
      } catch {
        /* ignore */
      }
    }
    unregisterPluginToolsSession(sessionId);
    unregisterBotMcpSession(sessionId);
    clearPendingRelayedReports(sessionId);
    unregisterDesktopSession(sessionId);
    closeHiddenAgentBrowserViewsForSession(sessionId);
    approvalBridge.rejectAll(sessionId);
    // Release any OpenAI bridge this session was holding, so the ref count
    // drops and the shared server can shut down when no session needs it.
    if (rt.bridgeConfigId) {
      rt.bridgeStatusUnsubscribe?.();
      rt.bridgeStatusUnsubscribe = undefined;
      BridgeRegistry.release(rt.bridgeConfigId);
      rt.bridgeConfigId = undefined;
      rt.bridgeHandle = undefined;
    }
    // Drop the snapshot too — keep memory bounded as sessions come
    // and go. The registry holds onto the per-session FileSnapshot
    // for the lifetime of the app otherwise.
    dropFileSnapshot(sessionId);
    this.sessions.delete(sessionId);
  }

  /** Dispose every session runtime bound to a project. Called BEFORE a
   *  project hard-delete: the SQL cascade removes the session rows, so this
   *  is the last chance to look up which runtimes to release (otherwise each
   *  cascaded session leaks its transcripts/usage history/snapshot exactly
   *  like a never-disposed session). */
  disposeProject(projectId: string): void {
    for (const id of SessionRepo.idsByProject(projectId)) {
      this.dispose(id);
    }
  }

  /** Rewind a turn for a session: restore the given `files` to their
   *  pre-turn state, then emit a `turn.rewound` event so the renderer
   *  can update its "本轮文件" card. Returns the list of paths actually
   *  restored (failed paths are logged in main but not surfaced).
   *
   *  The caller passes the explicit entries to restore — this works for
   *  the latest turn (entries from the live snapshot), ANY historical
   *  turn (entries persisted on the message), and a session reopened
   *  after restart (entries rehydrated from the DB). None of these
   *  cases depend on the in-memory FileSnapshot being present.
   *
   *  `targetFiles` (the requested path set) is forwarded on the event so
   *  the renderer can locate the exact card and mark it `rewound: true`
   *  in place — for BOTH latest-turn and historical rewinds. The card is
   *  never removed: it stays in the stream as a visible trace that the
   *  user rolled this turn back.
   *
   *  `latest` (declared by the renderer from the clicked card's
   *  `isLatestTurn` flag) gates the live-state cleanup. Path sets alone
   *  cannot identify a turn — rounds 1/2/3 may all have touched the same
   *  file — so only a latest-turn rewind clears the in-memory snapshot
   *  and the persisted latest-turn `turn_files` column; a historical
   *  rewind of round 1 must leave round 3's live state (snapshot +
   *  column) intact. */
  async rewindTurn(
    sessionId: string,
    files: TurnFileEntry[],
    targetFiles: string[],
    latest = false,
  ): Promise<string[]> {
    const rt = this.sessions.get(sessionId);
    // Resolve the cwd: prefer the live runtime's lastCwd (set on the first
    // sendTurn). When that's missing - the common case for the "会话重开后
    // 仍可撤回" feature, where the user reopens a session and immediately
    // clicks 撤销本轮 WITHOUT sending a new turn first - fall back to the
    // session row's project path. This is what makes the DB-driven rewind
    // path actually work: restoreFiles only needs cwd + entries, never the
    // in-memory FileSnapshot.
    const cwd =
      rt?.lastCwd ??
      (() => {
        const session = SessionRepo.get(sessionId);
        const project = session ? ProjectRepo.get(session.projectId) : undefined;
        return project?.path ?? null;
      })();
    if (!cwd) {
      log.warn(`rewindTurn: cwd not available for session ${sessionId} (no runtime, no project?)`);
      return [];
    }
    const restored = await restoreFiles(cwd, files);
    // After a successful restore, drop the in-memory snapshot ONLY when
    // this was a latest-turn rewind (renderer-declared `latest`, with the
    // snapshot's own path set as a cross-client staleness guard). The
    // snapshot holds exactly the LATEST turn's files, so a historical
    // rewind — even of a turn whose paths coincide — must leave it alone
    // (the next sendTurn clears it anyway). When `rt` is absent (reopened
    // session) the snapshot is empty, so hasPaths can't match.
    const snapshot = getFileSnapshot(sessionId);
    if (rt && latest && restored.length > 0 && snapshot.hasPaths(files.map((f) => f.filePath))) {
      snapshot.clear();
    }
    if (latest) {
      // The rewound card IS the latest turn → also clear the persisted
      // latest-turn column (written by the emit pipeline on every
      // `turn.files`), or a session reopen would resurrect the
      // `turnFilesBySession` bucket (file-tree dots, diff sources) for
      // files that are no longer on disk. Historical rewinds keep the
      // column — it belongs to a later, still-live turn. Works for the
      // reopened-session path too (no rt required — the column lives in
      // the DB, not in memory).
      try {
        SessionRepo.updateTurnFiles(sessionId, null);
      } catch (err) {
        log.error(`failed to clear turn files after rewind: ${(err as Error).message}`);
      }
    }
    // Notify the renderer AND connected mobile clients so every UI marks
    // the matching "本轮文件" card as rewound. `targetFiles` (the
    // requested path set, before any failure dropped entries) is ALWAYS
    // forwarded so the renderer can locate the exact card to mark in
    // place — the card stays in the stream as the rewind trace.
    broadcastRuntimeEvent({
      type: "turn.rewound",
      sessionId,
      files: restored,
      targetFiles,
    });
    return restored;
  }

  /** Text of a persisted user message row — text blocks joined, mirroring
   *  what the renderer displays (attachments/images carry no prose). Used as
   *  the alignment signal every provider's revision matches against. */
  private static userRowText(content: unknown): string {
    if (!Array.isArray(content)) return typeof content === "string" ? content : "";
    const parts: string[] = [];
    for (const b of content) {
      if (
        b &&
        typeof b === "object" &&
        (b as { kind?: unknown }).kind === "text" &&
        typeof (b as { text?: unknown }).text === "string"
      ) {
        parts.push((b as { text: string }).text);
      }
    }
    return parts.join("\n");
  }

  /**
   * Conversation-level revision at a sent user message (2026-10-20): the
   *  edit/retract feature's main-process half. Edit-resend and retract share
   *  this path — both rewind the conversation to just before the target
   *  message was sent; the edit flow immediately follows with a fresh
   *  sendTurn carrying the edited text.
   *
   *  Division of labor: the PROVIDER rewinds its own conversation state (its
   *  reviseConversation implementation — claude truncates its transcript
   *  jsonl, pi branches the session tree, codex calls the protocol's native
   *  thread/revert), and this method performs the DB row surgery + client
   *  broadcast AFTER that resolves — provider first, so a refusal aborts
   *  with nothing changed instead of splitting the GUI view from the
   *  model's context.
   *
   *  Works for a reopened session with no live runtime (providerSessionId
   *  falls back to the persisted row). Gated on the session being idle and
   *  on the provider declaring supportsConversationRevision. Throws on
   *  refusal; the renderer toasts the message.
   */
  async reviseConversation(sessionId: string, messageId: string): Promise<{ removed: number }> {
    const rt = this.sessions.get(sessionId);
    if (rt?.handle?.isRunning()) {
      throw new Error("session is running");
    }
    const session = SessionRepo.get(sessionId);
    if (!session) {
      throw new Error("session not found");
    }
    const provider = providerRegistry.resolve(session.providerId);
    if (!provider.capabilities.supportsConversationRevision) {
      throw new Error(`provider ${session.providerId} does not support conversation revision`);
    }
    const revise = provider.reviseConversation;
    if (!revise) {
      throw new Error(`provider ${session.providerId} declares revision support but implements no reviseConversation`);
    }

    // The DB is authoritative (renderer buckets can be paginated windows).
    const rows = MessageRepo.listBySession(sessionId).messages;
    const mIdx = rows.findIndex((r) => r.id === messageId);
    if (mIdx < 0) throw new Error("message not found");
    const target = rows[mIdx] as MessageRecord;
    if (target.role !== "user") throw new Error("only user messages can be revised");

    // GUI user rows (order preserved) — the alignment source every provider
    // matches its own history against.
    const guiUserRows: RevisionGuiPrompt[] = [];
    let guiIndex = -1;
    for (const r of rows) {
      if (r.role !== "user") continue;
      if (r.id === messageId) guiIndex = guiUserRows.length;
      guiUserRows.push({ id: r.id, createdAt: r.createdAt, text: RuntimeManager.userRowText(r.content) });
    }
    if (guiIndex < 0) throw new Error("target is not a user message row");

    // ── Provider-side rewind (throws = refuse, nothing changed) ──
    const cwd =
      rt?.lastCwd ??
      (() => {
        const project = session.projectId ? ProjectRepo.get(session.projectId) : undefined;
        return project?.path ?? "";
      })();
    const reviseResult = await revise.call(provider, {
      sessionId,
      providerSessionId: rt?.providerSessionId ?? session.claudeSessionId ?? null,
      cwd,
      target: guiUserRows[guiIndex],
      guiUserRows,
      log,
    });
    if (reviseResult.cleared) {
      // The provider wiped its conversation back to before the first
      // message: drop the session binding (runtime + DB) so the next turn
      // starts a fresh provider session instead of resuming a dead id.
      if (rt) rt.providerSessionId = null;
      try {
        SessionRepo.updateClaudeSessionId(sessionId, null);
      } catch (err) {
        log.error(`reviseConversation: failed to clear provider session id: ${(err as Error).message}`);
      }
    }

    // ── DB row surgery (everything from the target to the end) ──
    const removed = MessageRepo.deleteRange(sessionId, {
      createdAt: target.createdAt,
      id: target.id,
    });

    // ── Tell every client (including the initiator — the splice handler is
    //    idempotent, so the ordering with the initiator's own optimistic
    //    update doesn't matter). ──
    const event: SessionRevisedEvent = {
      type: "session.revised",
      sessionId,
      messageId,
      scope: "from-message",
    };
    broadcastRuntimeEvent(event);
    return { removed };
  }

  /** Resolve an approval request from the renderer. On success, broadcast the
   *  cross-client `request.resolved` sync event so every OTHER client closes
   *  its copy of the approval dialog (the Deferred resolves exactly once).
   *  `always` + `alwaysScope` record the grant: session-scoped (in-memory,
   *  this session) or global (persisted, every session — see ApprovalBridge). */
  resolveApproval(
    requestId: string,
    allow: boolean,
    reason?: string,
    always?: boolean,
    alwaysScope?: "session" | "global",
    grantDomain?: string,
    grantDesktopApp?: string,
  ): boolean {
    const sessionId = approvalBridge.resolveApproval(
      requestId,
      { allow, reason },
      always,
      alwaysScope,
      grantDomain,
      grantDesktopApp,
    );
    if (!sessionId) return false;
    this.notifyRequestResolved(sessionId, requestId, "approval");
    return true;
  }

  /** Read the persisted global always-allow tool list (settings editor). */
  getGlobalAllowedTools(): string[] {
    return approvalBridge.getGlobalAllowedTools();
  }

  /** Replace the persisted global always-allow tool list (settings editor).
   *  Applies immediately to every session — canUseTool consults the set on
   *  each tool call. */
  setGlobalAllowedTools(tools: string[]): void {
    approvalBridge.setGlobalAllowedTools(tools);
  }

  /** Update a session's permission mode mid-turn. The bridge records it and
   *  canUseTool reads the live value on every subsequent tool call, so the
   *  change takes effect immediately for approvals (the SDK's own
   *  `permissionMode` option can't be hot-swapped, but our host-side gate can). */
  setPermissionMode(sessionId: string, mode: PermissionMode): void {
    approvalBridge.setPermissionMode(sessionId, mode);
  }

  /** Resolve a user-input request (AskUserQuestion answer). On success,
   *  broadcasts `request.resolved{kind:"question"}` so other clients close
   *  their copy of the question card. */
  resolveUserInput(requestId: string, answers: UserInputAnswers): boolean {
    const sessionId = approvalBridge.resolveUserInput(requestId, answers);
    if (!sessionId) return false;
    this.notifyRequestResolved(sessionId, requestId, "question");
    return true;
  }

  /** Resolve a pending AskUserQuestion Deferred as DISMISSED (user closed the
   *  question card) so the model's turn continues instead of blocking. Also
   *  broadcasts the cross-client close event. */
  dismissUserInput(requestId: string): boolean {
    const sessionId = approvalBridge.dismissUserInput(requestId);
    if (!sessionId) return false;
    this.notifyRequestResolved(sessionId, requestId, "question");
    return true;
  }

  /** Resolve a plan-approval request (ExitPlanMode approve/reject). On
   *  success, broadcasts `request.resolved{kind:"plan"}` so other clients
   *  close their copy of the plan-approval sheet. */
  resolvePlanApproval(requestId: string, decision: PlanApprovalDecision): boolean {
    const sessionId = approvalBridge.resolvePlanApproval(requestId, decision);
    if (!sessionId) return false;
    this.notifyRequestResolved(sessionId, requestId, "plan");
    return true;
  }

  /** Snapshot of all currently-pending approval / question / plan-approval
   *  events, replayed to reconnecting mobile SSE clients right after
   *  `session.runningSnapshot` so sleep/disconnect never deadlocks a turn. */
  listPendingEvents(): RuntimeEvent[] {
    return approvalBridge.listPendingEvents();
  }

  /** Broadcast a pending-request resolution to every client. Public so the
   *  legacy sentinel question path (which has no Deferred to resolve) can
   *  still tell other clients to close their question cards. */
  notifyRequestResolved(
    sessionId: string,
    requestId: string,
    kind: "approval" | "question" | "plan",
  ): void {
    broadcastRuntimeEvent({ type: "request.resolved", sessionId, requestId, kind });
  }
}

export const runtimeManager = new RuntimeManager();
