/**
 * Automation scheduler (v2「任务即会话」) — fires scheduled tasks by appending
 * one TURN to the task's own visible session (kind="automation"), entirely
 * inside the main process. The session was created together with the task
 * (automation.save); every fire is `bindSession → resolveSessionCwd →
 * sendTurn` into that same session, so the transcript accumulates across
 * runs — "history" is the session's turn list, "running" is its live turn.
 *
 * Scheduling model (unchanged from v1):
 *  - Poll: a 30s tick scans `listDue(now)` over the precomputed next_run_at
 *    index — one interval for every task, config changes land via the row.
 *  - Write-before-run: due tasks advance lastRunAt/nextRunAt in the same tick
 *    that dispatches, so a crash can't double-fire an occurrence.
 *  - Missed runs are SKIPPED (boot reconcile recomputes nextRunAt from now;
 *    past-due once-tasks auto-disable). Stale "running" task sessions left by
 *    a dead process are marked interrupted.
 *  - Overlap protection: a fire is skipped while the task session is still
 *    running/approving; the schedule keeps advancing, nothing queues.
 *  - Retention: after each terminal event, turns beyond keepRuns are deleted
 *    (MessageRepo.trimTurns — everything before the kept turns' first user
 *    message). In-flight turns are never evicted.
 *
 * Status tracking rides addObserver (never setObserver — that would evict
 * NotificationManager) with a taskSessionId→automationId map seeded from the
 * registry at start + on every task creation, so the hot chat path pays one
 * Map lookup per event.
 */
import { computeNextRun, RUN_HEADER_PREFIX, type Automation, type AutomationPluginRef, type AutomationRunEntry, type AutomationRunStatus } from "@contracts/automation";
import type { Session } from "@contracts/session";
import type { RuntimeEvent } from "@contracts/runtime";
import { IPC, type PluginMentionRef } from "@contracts/ipc";
import { AutomationRepo, MessageRepo, ProjectRepo, SessionRepo } from "@main/store/repositories.js";
import { BotRepo } from "@main/store/botRepositories.js";
import { botManager } from "@main/bots/BotManager.js";
import {
  buildTidyRunPrompt,
  buildTidyTranscriptDigest,
  patchTidyState,
  readTidyState,
} from "@main/bots/botTidyService.js";
import { awaitDb } from "@main/store/db.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { resolveSessionCwd } from "@main/lib/sessionCwd.js";
import { sendToRenderer } from "@main/window.js";
import { log } from "@main/lib/logger.js";
import { uid } from "@main/utils.js";
import { getEnabledPluginApps } from "@main/pluginApp/store.js";
import { prebootPluginToolWorkers } from "@main/pluginApp/aiBridge.js";
import { resolvePluginMention } from "@main/pluginApp/workerManager.js";
import { dispatchAutomationWebhook } from "@main/notifications/webhooks/registry.js";

/** Tick cadence. Sub-minute schedules fire within 30s of their mark —
 *  precise enough for agent runs that take minutes themselves. */
const TICK_INTERVAL_MS = 30_000;
/** Delay before the first tick after boot — lets the window/DB settle. */
const FIRST_TICK_DELAY_MS = 20_000;

let initialized = false;
let timer: ReturnType<typeof setInterval> | null = null;
let detachObserver: (() => void) | null = null;
/** Task session id → owning task id, for the runtime-event observer. */
const watched = new Map<string, string>();
/** Task ids with a dispatch in flight — guards double-fire across ticks. */
const dispatching = new Set<string>();

/** Per-message text cap when capturing assistant output for webhook delivery. */
const WEBHOOK_CAPTURE_MAX_CHARS = 60_000;

interface ActiveRunCapture {
  automationId: string;
  projectName: string;
  firedAt: number;
  manual: boolean;
  /** Assistant text chunks keyed by messageId (insertion order = chronological). */
  messages: Map<string, string>;
  dispatched: boolean;
}

/** Active scheduler-initiated runs keyed by taskSessionId. Only populated by
 *  `fireTask`, so manual follow-up chats inside an automation session never
 *  trigger outbound webhook notifications. */
const activeRuns = new Map<string, ActiveRunCapture>();

interface PendingTidyMeta {
  homeDir: string;
  firedAt: number;
  latestMessageAt: number | null;
  messageCount: number;
}

/** Pending tidy-up runs keyed by taskSessionId so the watermark advances only
 *  when the upkeep turn finishes cleanly (failed/interrupted runs retry). */
const pendingTidyRuns = new Map<string, PendingTidyMeta>();

function extractFinalResultText(messages: Map<string, string>): string {
  const all = Array.from(messages.values());
  for (let i = all.length - 1; i >= 0; i--) {
    const trimmed = all[i].trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function fireRunWebhook(
  automationId: string,
  run: ActiveRunCapture,
  status: "success" | "failed",
  errorMessage?: string,
): void {
  if (run.dispatched) return;
  run.dispatched = true;
  const freshTask = AutomationRepo.get(automationId);
  if (!freshTask) return;
  const finishedAt = Date.now();
  const resultText = extractFinalResultText(run.messages);
  void dispatchAutomationWebhook(freshTask, {
    projectName: run.projectName,
    status,
    manual: run.manual,
    firedAt: run.firedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - run.firedAt),
    resultText,
    ...(errorMessage ? { errorMessage } : {}),
  });
}

function notifyRenderer(automationId: string): void {
  sendToRenderer(IPC.AUTOMATION_EVENT, { channel: IPC.AUTOMATION_EVENT, automationId });
}

/* ── Run ledger (Automation.runLog, newest last) ────────────────────────
 * One entry per fire, appended write-before-run in fireTask and settled in
 * place as the run's turn progresses. Terminal entries are frozen — a late
 * event for a previous run can never overwrite them. */

/** Flip the newest non-terminal entry to `status` (no-op when absent,
 *  already terminal, or already in that state — approval gates re-fire). */
function settleRun(automationId: string, status: AutomationRunStatus): void {
  const t = AutomationRepo.get(automationId);
  if (!t || t.runLog.length === 0) return;
  const last = t.runLog[t.runLog.length - 1];
  if (!last || last.status === status) return;
  if (last.status === "success" || last.status === "failed") return;
  const terminal = status === "success" || status === "failed";
  const settled: AutomationRunEntry = {
    ...last,
    status,
    ...(terminal ? { durationMs: Math.max(0, Date.now() - last.firedAt) } : {}),
  };
  AutomationRepo.update(automationId, {
    runLog: [...t.runLog.slice(0, -1), settled],
  });
}

/** "09-19 08:30" — locale-neutral run stamp for run-turn titles. */
function formatRunStamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Seed the watched map from the registry. Called at start and after every
 *  task creation (ipc → registerTaskSession) so status tracking covers
 *  tasks made without a restart. */
function seedWatched(): void {
  for (const t of AutomationRepo.list()) {
    if (t.taskSessionId) watched.set(t.taskSessionId, t.id);
  }
}

/** IPC-created tasks register their session here (start() seeds the rest). */
export function registerTaskSession(taskSessionId: string, automationId: string): void {
  if (taskSessionId) watched.set(taskSessionId, automationId);
}

/** Boot reconciliation: apply the missed-run policy and heal stale rows.
 *  Runs once after the DB is ready, before the first tick. */
function reconcileOnBoot(): void {
  for (const t of AutomationRepo.list()) {
    // A task session left "running"/"approving" by a dead process is not
    // running anymore — mark it so the history never shows phantom activity.
    if (t.taskSessionId) {
      const sess = SessionRepo.get(t.taskSessionId);
      if (sess && (sess.status === "running" || sess.status === "approving")) {
        SessionRepo.updateStatus(sess.id, "interrupted");
        if (t.lastStatus === "running" || t.lastStatus === "waiting-approval") {
          AutomationRepo.update(t.id, { lastStatus: "failed" });
        }
        settleRun(t.id, "failed");
        log.warn(`automation ${t.id}: run orphaned by shutdown — marked interrupted`);
      }
    }
    backfillRunLog(t);
    if (t.deletedAt != null || !t.enabled) continue;
    const next = computeNextRun(t.schedule, new Date());
    if (next === null) {
      // A once-task whose moment passed while we were closed — auto-disable
      // (the row and its history stay; the user re-enables with a new time).
      if (t.schedule.type === "once") {
        AutomationRepo.update(t.id, { enabled: false, nextRunAt: null });
        log.info(`automation ${t.id}: once schedule expired — disabled`);
      }
      continue;
    }
    if (t.nextRunAt !== next) AutomationRepo.update(t.id, { nextRunAt: next });
  }
}

/** Seed a task's ledger from its transcript (rows created before the ledger
 *  existed): every user message carrying the dated run header is one fire.
 *  Entries carry no status (unknowable retroactively); runs once per task —
 *  the write-back makes the empty check the "already done" guard. */
function backfillRunLog(t: Automation): void {
  if (!t.taskSessionId || t.runLog.length > 0) return;
  try {
    const anchors = MessageRepo.listRunAnchors(t.taskSessionId);
    if (anchors.length === 0) return;
    AutomationRepo.update(t.id, {
      runLog: anchors.map((firedAt) => ({ firedAt, manual: false })),
    });
    log.info(`automation ${t.id}: backfilled ${anchors.length} run ledger entries`);
  } catch (err) {
    log.warn(`automation run-log backfill failed (${t.id}): ${(err as Error).message}`);
  }
}

/** One scheduler pass. Fire-and-forget per task: a slow sendTurn (worktree
 *  resolution, model bind) must not delay the other due tasks. */
async function tick(): Promise<void> {
  await awaitDb();
  for (const t of AutomationRepo.listDue(Date.now())) {
    if (dispatching.has(t.id)) continue;
    void fireTask(t, { advanceSchedule: true }).catch((err) =>
      log.error(`automation tick dispatch failed (${t.id}): ${(err as Error).message}`),
    );
  }
}

function routineRoleForTrigger(
  kind: Automation["triggerKind"],
): "look-around" | "tidy" | "routine" {
  if (kind === "look-around") return "look-around";
  if (kind === "tidy") return "tidy";
  return "routine";
}

function failMissingTaskSession(
  t: Automation,
  reason: string,
  opts: { advanceSchedule: boolean },
): null {
  const patch: Partial<Automation> = { lastStatus: "failed" };
  if (opts.advanceSchedule) {
    const next = computeNextRun(t.schedule, new Date());
    patch.nextRunAt = next;
    if (next === null && t.schedule.type === "once") patch.enabled = false;
  }
  AutomationRepo.update(t.id, patch);
  notifyRenderer(t.id);
  log.warn(`automation ${t.id}: ${reason} — marked failed`);
  const nowMs = Date.now();
  void dispatchAutomationWebhook(t, {
    projectName: t.projectId,
    status: "failed",
    manual: !opts.advanceSchedule,
    firedAt: nowMs,
    finishedAt: nowMs,
    durationMs: 0,
    resultText: "",
    errorMessage: reason,
  });
  return null;
}

/**
 * Dispatch one run of `task`: append one turn to the task's own session.
 * Returns the task session, or null when the trigger was skipped (overlap
 * guard / missing session / dispatch error).
 *
 * `advanceSchedule` is true for scheduled fires (advances lastRunAt +
 * nextRunAt, disables an exhausted once-task) and false for manual
 * "run now" (records the run, leaves the schedule untouched so the next
 * planned occurrence still happens on time).
 */
export async function fireTask(
  task: Automation,
  opts: { advanceSchedule: boolean },
): Promise<Session | null> {
  dispatching.add(task.id);
  let activeTaskSessionId = task.taskSessionId;
  try {
    const freshTask = AutomationRepo.get(task.id);
    if (!freshTask) return null; // deleted between tick and dispatch
    let t = freshTask;
    activeTaskSessionId = t.taskSessionId;

    // Phase 4: Respect Bot pause/deletion for Bot-linked routines & loops
    // before attempting session recovery or dispatch.
    const owningBot = t.botId ? BotRepo.get(t.botId) : null;
    if (t.botId) {
      if (!owningBot) {
        return failMissingTaskSession(t, `owning bot ${t.botId} missing`, opts);
      }
      if (owningBot.paused) {
        if (opts.advanceSchedule) {
          const next = computeNextRun(t.schedule, new Date());
          AutomationRepo.update(t.id, { nextRunAt: next });
        }
        log.info(`automation ${t.id}: owning bot ${t.botId} paused — trigger skipped`);
        return null;
      }
    }

    let sess = t.taskSessionId ? SessionRepo.get(t.taskSessionId) : null;
    if (!sess) {
      if (owningBot) {
        const previousId = t.taskSessionId;
        log.warn(
          `automation ${t.id}: task session ${previousId || "(empty)"} missing — rebuilding for bot ${owningBot.id}`,
        );
        try {
          const rebuilt = botManager.ensureRoutineSession({
            bot: owningBot,
            role: routineRoleForTrigger(t.triggerKind),
            title: t.title,
          });
          const updated = AutomationRepo.update(t.id, { taskSessionId: rebuilt.id });
          if (previousId && previousId !== rebuilt.id) {
            watched.delete(previousId);
          }
          registerTaskSession(rebuilt.id, t.id);
          t = updated ?? { ...t, taskSessionId: rebuilt.id };
          activeTaskSessionId = rebuilt.id;
          sess = rebuilt;
          notifyRenderer(t.id);
          log.info(`automation ${t.id}: rebuilt missing routine session -> ${rebuilt.id}`);
        } catch (err) {
          const message = (err as Error).message || String(err);
          return failMissingTaskSession(
            t,
            `task session ${previousId || "(empty)"} missing and rebuild failed (${message})`,
            opts,
          );
        }
      } else {
        const reason = t.taskSessionId
          ? `task session ${t.taskSessionId} missing`
          : "task session id is empty";
        return failMissingTaskSession(t, reason, opts);
      }
    }

    // Overlap protection: the previous turn is still going (running or
    // blocked on an unattended approval). Skip this occurrence — nextRunAt
    // has already advanced, so nothing queues up behind it.
    if (sess.status === "running" || sess.status === "approving") {
      log.info(`automation ${t.id}: previous run still in flight — trigger skipped`);
      return null;
    }
    const project = ProjectRepo.get(t.projectId);
    if (!project) {
      AutomationRepo.update(t.id, { lastStatus: "failed" });
      notifyRenderer(t.id);
      log.warn(`automation ${t.id}: project ${t.projectId} missing — run failed`);
      const nowMs = Date.now();
      void dispatchAutomationWebhook(t, {
        projectName: t.projectId,
        status: "failed",
        manual: !opts.advanceSchedule,
        firedAt: nowMs,
        finishedAt: nowMs,
        durationMs: 0,
        resultText: "",
        errorMessage: `Project not found (${t.projectId})`,
      });
      return null;
    }

    const now = Date.now();
    let tidyPromptOverride: string | null = null;
    let pendingTidyMeta: PendingTidyMeta | null = null;
    if (owningBot && t.triggerKind === "tidy") {
      const homeDir = botManager.getBotHomeDir(owningBot);
      const tidyState = await readTidyState(homeDir);
      const botSessions = SessionRepo.listByBot(owningBot.id, false).filter(
        (s) => s.botRole !== "tidy" && s.botRole !== "look-around" && s.botRole !== "routine",
      );
      const digestSessions = botSessions.map((s) => ({
        sessionId: s.id,
        title: s.title,
        role: s.botRole,
        messages: MessageRepo.listBySession(s.id).messages,
      }));
      const digest = buildTidyTranscriptDigest(digestSessions, {
        sinceTimestamp: tidyState.lastTidyAt,
      });

      // Scheduled automatic runs skip silently when no new chats arrived since
      // the last completed tidy run (zero LLM tokens wasted). Manual "Run now"
      // still executes a memory-hygiene pass over existing MEMORY.md.
      if (opts.advanceSchedule && digest.messageCount === 0) {
        const next = computeNextRun(t.schedule, new Date());
        AutomationRepo.update(t.id, { nextRunAt: next });
        void patchTidyState(homeDir, { lastOutcome: "skipped-empty" }).catch(() => undefined);
        notifyRenderer(t.id);
        log.info(
          `automation ${t.id}: bot tidy skipped — no new messages since ${tidyState.lastTidyAt}`,
        );
        return null;
      }

      tidyPromptOverride = buildTidyRunPrompt(owningBot.name, digest);
      pendingTidyMeta = {
        homeDir,
        firedAt: now,
        latestMessageAt: digest.latestMessageAt,
        messageCount: digest.messageCount,
      };
    }

    const runCapture: ActiveRunCapture = {
      automationId: t.id,
      projectName: project.name,
      firedAt: now,
      manual: !opts.advanceSchedule,
      messages: new Map(),
      dispatched: false,
    };
    activeRuns.set(sess.id, runCapture);
    if (pendingTidyMeta) {
      pendingTidyRuns.set(sess.id, pendingTidyMeta);
    }
    const patch: Partial<Automation> = {
      lastRunAt: now,
      lastStatus: "running",
      runLog: [...t.runLog, { firedAt: now, manual: !opts.advanceSchedule, status: "running" }],
    };
    if (opts.advanceSchedule) {
      const next = computeNextRun(t.schedule, new Date());
      patch.nextRunAt = next;
      // A once-task has fired its only shot — auto-disable, keep the row.
      if (next === null && t.schedule.type === "once") patch.enabled = false;
    }
    AutomationRepo.update(t.id, patch);
    notifyRenderer(t.id);

    // One fire = one turn: the run's prompt (with a dated run header so the
    // transcript reads as a sequence of dated runs).
    SessionRepo.updateStatus(sess.id, "running");
    // Re-apply the task's exec config onto the session row on EVERY fire —
    // sendTurn resolves the run's endpoint credentials from the SESSION row
    // (customModelId → apiConfig), so this is what makes「编辑任务」reach the
    // next run, and what repairs rows created before the config was passed
    // at creation (they read claude-sdk/default and failed "Not logged in"
    // on custom-endpoint setups).
    SessionRepo.updateSettings(sess.id, {
      providerId: owningBot?.providerId ?? t.providerId,
      model: owningBot?.model ?? t.model,
      effort: owningBot?.effort ?? t.effort,
      permissionMode: owningBot?.permissionMode ?? t.permissionMode,
      customModelId: owningBot ? owningBot.customModelId : t.customModelId,
      antigravityAccountId: owningBot
        ? (owningBot.antigravityAccountId ?? null)
        : (t.antigravityAccountId ?? null),
    });
    const cwd = await resolveSessionCwd(sess, project);
    const fresh = SessionRepo.get(sess.id) ?? sess;
    runtimeManager.bindSession(fresh);

    // 持久化定时任务输出给模型的内容作为 User 消息，对齐普通会话
    const runPrompt = tidyPromptOverride
      ? composeRunPrompt({ ...t, prompt: tidyPromptOverride }, now)
      : composeRunPrompt(t, now);
    const pluginPrep = await prepareAutomationPluginContext(t.pluginRefs ?? []);
    if (pluginPrep.pluginCount > 0 || pluginPrep.pluginFailed.length > 0) {
      const latestTask = AutomationRepo.get(t.id);
      if (latestTask && latestTask.runLog.length > 0) {
        const lastIdx = latestTask.runLog.length - 1;
        const updatedEntry: AutomationRunEntry = {
          ...latestTask.runLog[lastIdx],
          pluginCount: pluginPrep.pluginCount,
          ...(pluginPrep.pluginFailed.length > 0 ? { pluginFailed: pluginPrep.pluginFailed } : {}),
        };
        AutomationRepo.update(t.id, {
          runLog: [...latestTask.runLog.slice(0, lastIdx), updatedEntry],
        });
        notifyRenderer(t.id);
      }
    }
    const userMsgId = uid("msg_");
    const userBlocks = [{ kind: "text", text: runPrompt }];
    try {
      MessageRepo.upsertMany([
        {
          id: userMsgId,
          sessionId: sess.id,
          role: "user",
          content: userBlocks,
          createdAt: now,
        },
      ]);
    } catch (err) {
      log.warn(`automation: failed to persist user message for ${t.id}: ${(err as Error).message}`);
    }

    await runtimeManager.sendTurn(fresh, {
      prompt: runPrompt,
      cwd,
      // "/"-menu skills ride the SDK skills allowlist — stream-json input
      // never re-parses the "/name" literals left in the prompt text.
      ...(t.skillNames.length > 0 ? { skills: t.skillNames } : {}),
      ...(pluginPrep.pluginMentions.length > 0 ? { pluginMentions: pluginPrep.pluginMentions } : {}),
      ...(pluginPrep.activePluginToolKeys.length > 0
        ? { activePluginToolKeys: pluginPrep.activePluginToolKeys }
        : {}),
      ...(pluginPrep.extraPluginContext ? { extraPluginContext: pluginPrep.extraPluginContext } : {}),
      userMessage: {
        id: userMsgId,
        createdAt: now,
        blocks: userBlocks,
      },
    });
    log.info(`automation fired: task ${t.id} -> turn in ${sess.id}`);
    return sess;
  } catch (err) {
    const message = (err as Error).message;
    log.warn(`automation dispatch failed (${task.id}): ${message}`);
    AutomationRepo.update(task.id, { lastStatus: "failed" });
    settleRun(task.id, "failed");
    // The session may already be flipped to "running" (the flip happens
    // before cwd resolution / sendTurn) — release the overlap guard or every
    // later trigger would skip forever.
    if (activeTaskSessionId) {
      SessionRepo.updateStatus(activeTaskSessionId, "errored");
      const run = activeRuns.get(activeTaskSessionId);
      activeRuns.delete(activeTaskSessionId);
      const tidyMeta = pendingTidyRuns.get(activeTaskSessionId);
      pendingTidyRuns.delete(activeTaskSessionId);
      if (tidyMeta) {
        void patchTidyState(tidyMeta.homeDir, { lastOutcome: "error" }).catch(() => undefined);
      }
      if (run) {
        fireRunWebhook(task.id, run, "failed", message);
      }
    }
    notifyRenderer(task.id);
    return null;
  } finally {
    dispatching.delete(task.id);
  }
}

/** Prompt for a run: task text first (with a dated run header), then one
 *  bare "@path" line per attached file — the exact representation the chat
 *  composer sends for file tags (composePromptWithTags' file branch). The
 *  model reads current file content via its tools at run time. */
function composeRunPrompt(t: Automation, now: number): string {
  const header = `${RUN_HEADER_PREFIX} ${formatRunStamp(now)}]`;
  const text = t.prompt.trim();
  const body = text ? `${header}\n\n${text}` : header;
  if (t.filePaths.length === 0) return body;
  return `${body}\n\n${t.filePaths.map((p) => `@${p}`).join("\n")}`;
}

/** Live-resolve all plugin references bound to a scheduled task at fire time.
 *  Never relies on stale snapshots: `item` refs call `resolvePluginMention`
 *  fresh on every run; `plugin` refs activate the plugin's MCP tools and emit
 *  a `<plugin_binding>` hint. Disabled/missing plugins degrade gracefully by
 *  emitting a warning block instead of aborting the entire run. */
async function prepareAutomationPluginContext(refs: readonly AutomationPluginRef[]): Promise<{
  pluginMentions: PluginMentionRef[];
  activePluginToolKeys: string[];
  extraPluginContext: string | null;
  pluginCount: number;
  pluginFailed: string[];
}> {
  if (refs.length === 0) {
    return {
      pluginMentions: [],
      activePluginToolKeys: [],
      extraPluginContext: null,
      pluginCount: 0,
      pluginFailed: [],
    };
  }

  const enabledApps = getEnabledPluginApps().filter((e) => e.info.approved);
  const enabledByKey = new Map(enabledApps.map((e) => [e.info.key, e]));
  const onlineKeys = new Set<string>();
  const pluginMentions: PluginMentionRef[] = [];
  const bindingLines: string[] = [];
  const warningLines: string[] = [];
  const pluginFailed: string[] = [];

  for (const ref of refs) {
    if (enabledByKey.has(ref.pluginKey)) {
      onlineKeys.add(ref.pluginKey);
    }
  }

  if (onlineKeys.size > 0) {
    try {
      await prebootPluginToolWorkers(Array.from(onlineKeys));
    } catch (err) {
      log.warn(`automation: plugin worker preboot failed: ${(err as Error).message}`);
    }
  }

  for (const ref of refs) {
    const labelText = ref.mode === "plugin" ? `@${ref.prefix}` : `@${ref.prefix}:${ref.label}`;
    const enabled = enabledByKey.get(ref.pluginKey);
    if (!enabled) {
      pluginFailed.push(labelText);
      warningLines.push(
        `- ${labelText} (plugin ${ref.pluginKey}) is currently disabled, removed, or not approved. Skip this data source and explicitly note it in your response.`,
      );
      continue;
    }

    if (ref.mode === "plugin") {
      bindingLines.push(
        `- ${labelText} (${ref.displayName}, pluginKey="${ref.pluginKey}"): plugin tools are activated in this run under mcp__mcode-plugins__plugin_${ref.pluginId}_*. Use them to fetch the latest live data as needed.`,
      );
      continue;
    }

    try {
      const res = await resolvePluginMention(ref.pluginKey, ref.mentionId, ref.itemId);
      if (res.ok && res.result?.contextText) {
        pluginMentions.push({
          pluginKey: ref.pluginKey,
          mentionId: ref.mentionId,
          itemId: ref.itemId,
          label: ref.label,
          prefix: ref.prefix,
          contextText: res.result.contextText,
          summary: res.result.summary,
          suggestedTools: res.result.suggestedTools,
        });
      } else {
        pluginFailed.push(labelText);
        warningLines.push(
          `- ${labelText} failed to resolve live data at run time (${res.error ?? "empty context"}). Continue with the remaining context and explicitly mention this failure.`,
        );
      }
    } catch (err) {
      pluginFailed.push(labelText);
      warningLines.push(
        `- ${labelText} threw while resolving live data (${(err as Error).message}). Continue with the remaining context and explicitly mention this failure.`,
      );
    }
  }

  const sections: string[] = [];
  if (bindingLines.length > 0) {
    sections.push(`<plugin_bindings>\n${bindingLines.join("\n")}\n</plugin_bindings>`);
  }
  if (warningLines.length > 0) {
    sections.push(`<plugin_warnings>\n${warningLines.join("\n")}\n</plugin_warnings>`);
  }

  return {
    pluginMentions,
    activePluginToolKeys: Array.from(onlineKeys),
    extraPluginContext: sections.length > 0 ? sections.join("\n\n") : null,
    pluginCount: refs.length - pluginFailed.length,
    pluginFailed,
  };
}

/** Runtime-event observer: track the watched task session's lifecycle into
 *  the task's lastStatus. Non-automation sessions cost one Map lookup.
 *
 *  The SESSION row's status is written here too (approving / done / errored):
 *  fireTask flips it to "running" at dispatch and the overlap guard reads it
 *  back — without these terminal writes the row would stay "running" forever
 *  and every later trigger would be skipped as "still in flight" (nothing in
 *  the chat path ever resets it either; only automation re-fires expose
 *  that). */
function onRuntimeEvent(e: RuntimeEvent): void {
  const sessionId = (e as { sessionId?: string }).sessionId;
  if (!sessionId) return;
  const automationId = watched.get(sessionId);
  if (!automationId) return;

  if (e.type === "text.delta") {
    const run = activeRuns.get(sessionId);
    if (run && e.text) {
      const prev = run.messages.get(e.messageId) ?? "";
      if (prev.length < WEBHOOK_CAPTURE_MAX_CHARS) {
        run.messages.set(e.messageId, prev + e.text.slice(0, WEBHOOK_CAPTURE_MAX_CHARS - prev.length));
      }
    }
    return;
  }

  if (
    e.type === "approval.request" ||
    e.type === "question.ask" ||
    e.type === "plan.approval_request"
  ) {
    // Blocked on the user. The OS notification already went out through the
    // NotificationManager (window unfocused); the task badge follows along.
    SessionRepo.updateStatus(sessionId, "approving");
    if (AutomationRepo.get(automationId)?.lastStatus !== "waiting-approval") {
      AutomationRepo.update(automationId, { lastStatus: "waiting-approval" });
      notifyRenderer(automationId);
    }
    settleRun(automationId, "waiting-approval");
    return;
  }

  if (e.type === "error") {
    SessionRepo.updateStatus(sessionId, "errored");
    AutomationRepo.update(automationId, { lastStatus: "failed" });
    settleRun(automationId, "failed");
    notifyRenderer(automationId);
    const run = activeRuns.get(sessionId);
    activeRuns.delete(sessionId);
    const tidyMeta = pendingTidyRuns.get(sessionId);
    pendingTidyRuns.delete(sessionId);
    if (tidyMeta) {
      void patchTidyState(tidyMeta.homeDir, { lastOutcome: "error" }).catch(() => undefined);
    }
    if (run) {
      fireRunWebhook(automationId, run, "failed", e.message);
    }
    scheduleAutomationSessionDispose(sessionId);
    return;
  }

  if (e.type === "turn.done") {
    // reason=tool_use is the intermediate "main loop continues" boundary
    // (background subagents may still be running) — not terminal.
    if (e.reason === "tool_use") return;
    const ok = e.reason === "end_turn" || e.reason === "max_tokens";
    SessionRepo.updateStatus(sessionId, ok ? "done" : "errored");
    AutomationRepo.update(automationId, { lastStatus: ok ? "success" : "failed" });
    settleRun(automationId, ok ? "success" : "failed");
    notifyRenderer(automationId);
    const run = activeRuns.get(sessionId);
    activeRuns.delete(sessionId);
    const tidyMeta = pendingTidyRuns.get(sessionId);
    pendingTidyRuns.delete(sessionId);
    if (tidyMeta) {
      if (ok) {
        void patchTidyState(tidyMeta.homeDir, {
          ...(tidyMeta.latestMessageAt != null ? { lastTidyAt: tidyMeta.latestMessageAt } : {}),
          lastDigestAt: tidyMeta.firedAt,
          lastRunMessageCount: tidyMeta.messageCount,
        }).catch(() => undefined);
      } else {
        void patchTidyState(tidyMeta.homeDir, { lastOutcome: "error" }).catch(() => undefined);
      }
    }
    // User-initiated stop (`interrupted`) does not fire an automated alert.
    if (run && e.reason !== "interrupted") {
      fireRunWebhook(
        automationId,
        run,
        ok ? "success" : "failed",
        ok ? undefined : `Turn ended with reason: ${e.reason}`,
      );
    }
    pruneExpiredTurns(automationId);
    scheduleAutomationSessionDispose(sessionId);
  }
}

/** Release the live provider process & in-memory runtime state shortly after a
 *  background automation / Bot routine run completes so idle child processes
 *  never accumulate across scheduled fires. */
function scheduleAutomationSessionDispose(sessionId: string): void {
  const timer = setTimeout(() => {
    if (runtimeManager.runningSessionIds().includes(sessionId)) return;
    try {
      runtimeManager.dispose(sessionId);
    } catch {
      // ignore teardown errors
    }
  }, 2_000);
  timer.unref?.();
}

/** Retention sweep for one task: trim TURN history beyond keepRuns (a turn
 *  anchors on its user message — see MessageRepo.trimTurns). The run ledger
 *  trims to the same cap so entries can't outlive their transcript. */
function pruneExpiredTurns(automationId: string): void {
  try {
    const t = AutomationRepo.get(automationId);
    if (!t?.taskSessionId) return;
    const removed = MessageRepo.trimTurns(t.taskSessionId, t.keepRuns);
    if (t.runLog.length > t.keepRuns) {
      AutomationRepo.update(automationId, { runLog: t.runLog.slice(-t.keepRuns) });
    }
    if (removed > 0) log.info(`automation ${automationId}: trimmed ${removed} old message(s)`);
  } catch (err) {
    log.warn(`automation prune failed (${automationId}): ${(err as Error).message}`);
  }
}

async function start(): Promise<void> {
  await awaitDb();
  reconcileOnBoot();
  seedWatched();
  detachObserver = runtimeManager.addObserver(onRuntimeEvent);
  timer = setInterval(() => {
    void tick().catch((err) => log.error(`automation tick failed: ${(err as Error).message}`));
  }, TICK_INTERVAL_MS);
  log.info("automation scheduler started");
}

/** Wire the delayed first tick. Idempotent (mirrors initAutoArchiver). */
export function initAutomationScheduler(): void {
  if (initialized) return;
  initialized = true;
  setTimeout(() => {
    void start().catch((err) => log.error(`automation scheduler start failed: ${(err as Error).message}`));
  }, FIRST_TICK_DELAY_MS);
}

/** Shutdown: stop ticking, detach the observer. In-flight runs die with the
 *  process — reconcileOnBoot marks them interrupted on the next start. */
export function disposeAutomationScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
  detachObserver?.();
  detachObserver = null;
  watched.clear();
  dispatching.clear();
  activeRuns.clear();
  pendingTidyRuns.clear();
  initialized = false;
}
