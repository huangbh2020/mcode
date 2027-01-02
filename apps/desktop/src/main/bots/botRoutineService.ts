/**
 * BotRoutineService — proactive Bot loops (`look-around`, `tidy`) and custom
 * scheduled routines backed directly by Mcode's existing `automations` table
 * and `AutomationScheduler` (Phase 4).
 */
import { computeNextRun, type Automation, type AutomationSchedule } from "@contracts/automation";
import {
  BOT_HOME_PROJECT_ID,
  type Bot,
  type BotBuiltinLoopConfigureInput,
  type BotRoutineSummary,
  type BotRoutineTriggerKind,
  type BotRoutineUpsertInput,
} from "@contracts/bot";
import { BotRepo } from "@main/store/botRepositories.js";
import { AutomationRepo, SessionRepo } from "@main/store/repositories.js";
import {
  cancelActiveRun,
  fireTask,
  registerTaskSession,
} from "@main/automation/AutomationScheduler.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import {
  broadcastAutomationEvent,
  broadcastBotEvent,
  broadcastSessionDeleted,
} from "@main/lib/sessionSync.js";
import { uid } from "@main/utils.js";
import { botManager } from "./BotManager.js";

const DEFAULT_LOOK_AROUND_SCHEDULE: AutomationSchedule = { type: "daily", time: "09:30" };
const DEFAULT_TIDY_SCHEDULE: AutomationSchedule = { type: "daily", time: "03:00" };

function buildLookAroundPrompt(bot: Bot): string {
  return [
    `[Proactive Look Around · ${bot.name}]`,
    "Brief check-in (keep output concise):",
    "1. Call `bot_item_list` for open/waiting/needs-you/stale items and scan `MEMORY.md` for due follow-ups.",
    "2. If anything is actionable, output 3–5 short bullet points max; otherwise reply in one line confirming all clear.",
    "Do NOT dispatch workers unless an item explicitly requires recurring execution.",
  ].join("\n");
}

function buildTidyPrompt(bot: Bot): string {
  return [
    `[Proactive Tidy Up · ${bot.name}]`,
    "Brief memory & tracker upkeep on your home files:",
    "1. Check `bot_item_list` for completed/stale items needing a brief note.",
    "2. From injected recent messages (if any), extract only durable facts/preferences into `MEMORY.md` (stay under ~200 lines, drop transient task status, preserve `## Never` rules).",
    "3. Summarize changes in 2–4 short bullets (or 1 line if unchanged).",
  ].join("\n");
}

function emitBotUpdated(botId: string): void {
  broadcastBotEvent(botId, "updated");
}

function emitAutomationUpdated(automationId: string | null): void {
  broadcastAutomationEvent(automationId);
}

function toSummary(a: Automation): BotRoutineSummary {
  return {
    id: a.id,
    botId: a.botId ?? "",
    triggerKind: a.triggerKind ?? "schedule",
    title: a.title,
    prompt: a.prompt,
    taskSessionId: a.taskSessionId,
    schedule: a.schedule,
    enabled: a.enabled,
    lastRunAt: a.lastRunAt,
    nextRunAt: a.nextRunAt,
    lastStatus: a.lastStatus,
    keepRuns: a.keepRuns,
    updatedAt: a.updatedAt,
  };
}

function roleForTrigger(kind: BotRoutineTriggerKind): "look-around" | "tidy" | "routine" {
  if (kind === "look-around") return "look-around";
  if (kind === "tidy") return "tidy";
  return "routine";
}

function ensureSessionForRoutine(
  bot: Bot,
  triggerKind: BotRoutineTriggerKind,
  title: string,
  existingSessionId?: string,
  opts?: { silent?: boolean },
): string {
  return botManager.ensureRoutineSession(
    {
      bot,
      role: roleForTrigger(triggerKind),
      title,
      existingSessionId,
    },
    opts,
  ).id;
}

export function listBotRoutines(botId: string): BotRoutineSummary[] {
  const bot = BotRepo.get(botId);
  if (!bot) throw new Error(`Bot not found: ${botId}`);
  return AutomationRepo.listByBot(bot.id).map(toSummary);
}

export function upsertBotRoutine(
  input: BotRoutineUpsertInput,
  opts?: { silent?: boolean },
): BotRoutineSummary {
  const bot = BotRepo.get(input.botId);
  if (!bot) throw new Error(`Bot not found: ${input.botId}`);

  const triggerKind: BotRoutineTriggerKind = input.triggerKind ?? "schedule";
  const now = Date.now();
  const nextRunAt = input.enabled ? computeNextRun(input.schedule, new Date(now)) : null;

  if (input.id) {
    const existing = AutomationRepo.get(input.id);
    if (!existing || existing.botId !== bot.id || existing.deletedAt != null) {
      throw new Error(`Routine not found: ${input.id}`);
    }
    const taskSessionId = ensureSessionForRoutine(
      bot,
      triggerKind,
      input.title,
      existing.taskSessionId,
      opts,
    );
    registerTaskSession(taskSessionId, existing.id);
    const updated = AutomationRepo.update(existing.id, {
      title: input.title,
      prompt: input.prompt,
      schedule: input.schedule,
      enabled: input.enabled,
      triggerKind,
      keepRuns: input.keepRuns ?? existing.keepRuns,
      providerId: bot.providerId,
      model: bot.model,
      customModelId: bot.customModelId,
      antigravityAccountId: bot.antigravityAccountId,
      effort: bot.effort === "default" ? "low" : bot.effort,
      permissionMode: bot.permissionMode,
      nextRunAt,
    });
    if (!updated) throw new Error(`Routine update failed: ${existing.id}`);
    if (!opts?.silent) {
      emitBotUpdated(bot.id);
      emitAutomationUpdated(updated.id);
    }
    return toSummary(updated);
  }

  const id = uid("auto_");
  const taskSessionId = ensureSessionForRoutine(bot, triggerKind, input.title, undefined, opts);
  const created: Automation = {
    id,
    projectId: BOT_HOME_PROJECT_ID,
    title: input.title,
    taskSessionId,
    parentSessionId: bot.homeSessionId ?? null,
    prompt: input.prompt,
    skillNames: [],
    filePaths: [],
    pluginRefs: [],
    providerId: bot.providerId,
    model: bot.model,
    customModelId: bot.customModelId,
    antigravityAccountId: bot.antigravityAccountId,
    effort: bot.effort,
    permissionMode: bot.permissionMode,
    schedule: input.schedule,
    enabled: input.enabled,
    keepRuns: input.keepRuns ?? 20,
    webhookConfig: null,
    lastRunAt: null,
    nextRunAt,
    lastStatus: null,
    runLog: [],
    lastSessionId: null,
    deletedAt: null,
    botId: bot.id,
    triggerKind,
    createdAt: now,
    updatedAt: now,
  };
  AutomationRepo.create(created);
  registerTaskSession(taskSessionId, id);
  if (!opts?.silent) {
    emitBotUpdated(bot.id);
    emitAutomationUpdated(created.id);
  }
  return toSummary(created);
}

export function toggleBotRoutine(
  botId: string,
  routineId: string,
  enabled: boolean,
): BotRoutineSummary {
  const bot = BotRepo.get(botId);
  if (!bot) throw new Error(`Bot not found: ${botId}`);
  const existing = AutomationRepo.get(routineId);
  if (!existing || existing.botId !== bot.id || existing.deletedAt != null) {
    throw new Error(`Routine not found: ${routineId}`);
  }
  const nextRunAt = enabled ? computeNextRun(existing.schedule, new Date()) : null;
  const updated = AutomationRepo.update(existing.id, { enabled, nextRunAt });
  if (!updated) throw new Error(`Routine update failed: ${routineId}`);

  if (existing.triggerKind === "look-around") {
    BotRepo.update(bot.id, { prefs: { ...bot.prefs, lookAroundEnabled: enabled } });
  } else if (existing.triggerKind === "tidy") {
    BotRepo.update(bot.id, { prefs: { ...bot.prefs, tidyUpEnabled: enabled } });
  }
  emitBotUpdated(bot.id);
  emitAutomationUpdated(updated.id);
  return toSummary(updated);
}

export function deleteBotRoutine(botId: string, routineId: string): { ok: true } {
  const existing = AutomationRepo.get(routineId);
  if (!existing || existing.botId !== botId) return { ok: true };
  cancelActiveRun(existing.id);
  if (existing.taskSessionId) {
    runtimeManager.dispose(existing.taskSessionId);
    SessionRepo.delete(existing.taskSessionId);
    broadcastSessionDeleted(existing.taskSessionId);
  }
  AutomationRepo.delete(existing.id);

  const bot = BotRepo.get(botId);
  if (bot) {
    if (existing.triggerKind === "look-around") {
      BotRepo.update(bot.id, { prefs: { ...bot.prefs, lookAroundEnabled: false } });
    } else if (existing.triggerKind === "tidy") {
      BotRepo.update(bot.id, { prefs: { ...bot.prefs, tidyUpEnabled: false } });
    }
  }
  emitBotUpdated(botId);
  emitAutomationUpdated(null);
  return { ok: true };
}

export async function runBotRoutineNow(
  botId: string,
  routineId: string,
): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
  const bot = BotRepo.get(botId);
  if (!bot) return { ok: false, error: `Bot not found: ${botId}` };
  const existing = AutomationRepo.get(routineId);
  if (!existing || existing.botId !== bot.id || existing.deletedAt != null) {
    return { ok: false, error: `Routine not found: ${routineId}` };
  }
  if (bot.paused) {
    return { ok: false, error: "Bot is paused." };
  }
  registerTaskSession(existing.taskSessionId, existing.id);
  const sess = await fireTask(existing, { advanceSchedule: false });
  if (!sess) {
    return { ok: false, error: "Routine is already running or could not be dispatched." };
  }
  return { ok: true, sessionId: sess.id };
}

export function configureBuiltinBotLoop(
  input: BotBuiltinLoopConfigureInput,
  opts?: { silent?: boolean },
): { routine: BotRoutineSummary; bot: Bot } {
  const bot = BotRepo.get(input.botId);
  if (!bot) throw new Error(`Bot not found: ${input.botId}`);

  const existing = AutomationRepo.listByBot(bot.id).find(
    (a) => a.triggerKind === input.kind,
  );
  const defaultSchedule =
    input.kind === "look-around" ? DEFAULT_LOOK_AROUND_SCHEDULE : DEFAULT_TIDY_SCHEDULE;
  const schedule = input.schedule ?? existing?.schedule ?? defaultSchedule;
  const title =
    input.kind === "look-around"
      ? `${bot.name} · Look Around`
      : `${bot.name} · Tidy Up`;
  const prompt =
    input.kind === "look-around"
      ? buildLookAroundPrompt(bot)
      : buildTidyPrompt(bot);

  const routine = upsertBotRoutine(
    {
      botId: bot.id,
      id: existing?.id,
      title,
      prompt,
      schedule,
      enabled: input.enabled,
      triggerKind: input.kind,
      keepRuns: 15,
    },
    { silent: true },
  );

  const prefPatch =
    input.kind === "look-around"
      ? { lookAroundEnabled: input.enabled }
      : { tidyUpEnabled: input.enabled };
  const updatedBot = BotRepo.update(bot.id, {
    prefs: { ...bot.prefs, ...prefPatch },
  });
  if (!updatedBot) throw new Error(`Bot update failed: ${bot.id}`);
  if (!opts?.silent) {
    emitBotUpdated(bot.id);
    emitAutomationUpdated(routine.id);
  }
  return { routine, bot: updatedBot };
}

export async function runBuiltinBotLoopNow(
  botId: string,
  kind: "look-around" | "tidy",
): Promise<{ ok: boolean; sessionId?: string; error?: string }> {
  const bot = BotRepo.get(botId);
  if (!bot) return { ok: false, error: `Bot not found: ${botId}` };
  if (bot.paused) return { ok: false, error: "Bot is paused." };

  let existing = AutomationRepo.listByBot(bot.id).find((a) => a.triggerKind === kind);
  if (!existing) {
    const res = configureBuiltinBotLoop({
      botId,
      kind,
      enabled: kind === "look-around" ? Boolean(bot.prefs.lookAroundEnabled) : Boolean(bot.prefs.tidyUpEnabled),
    });
    existing = AutomationRepo.get(res.routine.id) ?? undefined;
  }
  if (!existing) return { ok: false, error: "Failed to create built-in loop." };
  return runBotRoutineNow(bot.id, existing.id);
}

export function cleanupRoutinesForBot(botId: string): void {
  const routines = AutomationRepo.listByBot(botId);
  for (const r of routines) {
    cancelActiveRun(r.id);
    if (r.taskSessionId) {
      runtimeManager.dispose(r.taskSessionId);
      SessionRepo.delete(r.taskSessionId);
      broadcastSessionDeleted(r.taskSessionId);
    }
    AutomationRepo.delete(r.id);
  }
  if (routines.length > 0) {
    emitAutomationUpdated(null);
  }
}
