/**
 * Headless smoke verifying:
 * 1. Bot routine with missing taskSessionId / deleted session auto-rebuilds with
 *    the right botRole ("routine" for schedule, "look-around", "tidy"), persists
 *    the new taskSessionId, and dispatches the turn.
 * 2. Dispatch error after rebuild updates the rebuilt session (not the stale id).
 * 3. Missing owning Bot, rebuild failure, and non-Bot missing/empty taskSessionId
 *    mark lastStatus="failed", advance nextRunAt (disabling expired once-tasks),
 *    log a warning, notify renderer, and emit a failed webhook.
 * 4. buildTidyTranscriptDigest excludes role="routine".
 * 5. IPC session:delete blocks sessions referenced by active automations
 *    (deletedAt == null) and allows soft-deleted / unbound sessions.
 */
import { AUTOMATION_SESSION_PROTECTED_PREFIX, type Automation } from "@contracts/automation";
import type { Bot } from "@contracts/bot";
import { IPC } from "@contracts/ipc";
import type { Project, Session } from "@contracts/session";
import { fireTask } from "@main/automation/AutomationScheduler.js";
import { buildTidyTranscriptDigest } from "@main/bots/botTidyService.js";
import { registerProjectHandlers } from "@main/ipc/projects.js";
import type { IpcMain } from "electron";
import { ipcMain, state, resetState } from "./stubs.js";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean): void {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL: ${name}`);
  }
}

function makeProject(id = "__mcode_bots_home__"): Project {
  return {
    id,
    name: "Bots",
    path: "/tmp/bots",
    archived: false,
    group: null,
    sortOrder: 0,
    pinnedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeBot(id = "bot_1"): Bot {
  return {
    id,
    name: "Assistant",
    slug: "assistant",
    description: "",
    avatar: { icon: "sparkles", color: "#3b82f6" },
    defaultProjectId: "proj_1",
    authorizedProjectIds: ["proj_1"],
    providerId: "antigravity-acp",
    model: "gemini-helium",
    customModelId: null,
    antigravityAccountId: null,
    effort: "high",
    permissionMode: "bypassPermissions",
    paused: false,
    firstRunCompleted: true,
    homeSessionId: "home_1",
    prefs: {},
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeAuto(overrides: Partial<Automation>): Automation {
  const now = Date.now();
  return {
    id: "auto_1",
    projectId: "__mcode_bots_home__",
    title: "Hourly reminder",
    taskSessionId: "deleted_sess",
    parentSessionId: "home_1",
    prompt: "Check todos",
    skillNames: [],
    filePaths: [],
    pluginRefs: [],
    providerId: "antigravity-acp",
    model: "gemini-helium",
    customModelId: null,
    antigravityAccountId: null,
    effort: "high",
    permissionMode: "bypassPermissions",
    schedule: { type: "interval", everyMinutes: 60 },
    enabled: true,
    keepRuns: 20,
    webhookConfig: null,
    lastRunAt: null,
    nextRunAt: now - 60_000,
    lastStatus: null,
    runLog: [],
    lastSessionId: null,
    deletedAt: null,
    botId: "bot_1",
    triggerKind: "schedule",
    createdAt: now - 120_000,
    updatedAt: now - 120_000,
    ...overrides,
  };
}

function makeSession(id: string, botRole: Session["botRole"] = "chat"): Session {
  return {
    id,
    projectId: "__mcode_bots_home__",
    providerId: "antigravity-acp",
    claudeSessionId: null,
    kind: "bot",
    parentSessionId: null,
    botId: "bot_1",
    botRole,
    title: "Session",
    status: "idle",
    model: "gemini-helium",
    effort: "high",
    permissionMode: "bypassPermissions",
    customModelId: null,
    antigravityAccountId: null,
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
    createdAt: 1,
    updatedAt: 1,
  };
}

async function main(): Promise<void> {
  // 1. Bot schedule task with deleted session rebuilds as role="routine" and fires.
  resetState();
  state.projects.set("__mcode_bots_home__", makeProject());
  state.bots.set("bot_1", makeBot("bot_1"));
  const t1 = makeAuto({ id: "auto_bot_sched", taskSessionId: "gone_1", triggerKind: "schedule" });
  state.automations.set(t1.id, t1);
  const res1 = await fireTask(t1, { advanceSchedule: true });
  check("bot missing session rebuilt and returned", res1 !== null);
  check("rebuilt role is routine", state.createdRoutineSessions[0]?.role === "routine");
  check("automation row updated with new taskSessionId", state.automations.get(t1.id)?.taskSessionId === res1?.id);
  check("sendTurn dispatched into rebuilt session", state.sentTurns[0]?.sessionId === res1?.id);
  check("nextRunAt advanced after rebuild fire", (state.automations.get(t1.id)?.nextRunAt ?? 0) > Date.now());
  check("warning logged for missing session rebuild", state.logs.warn.some((l) => l.includes("rebuilding")));

  // 2. Dispatch error after rebuild marks the REBUILT session errored (not old gone_2).
  resetState();
  state.projects.set("__mcode_bots_home__", makeProject());
  state.bots.set("bot_1", makeBot("bot_1"));
  state.failNextSendTurn = new Error("boom");
  const t2 = makeAuto({ id: "auto_bot_err", taskSessionId: "gone_2", triggerKind: "look-around" });
  state.automations.set(t2.id, t2);
  const res2 = await fireTask(t2, { advanceSchedule: true });
  const rebuiltId2 = state.createdRoutineSessions[0]?.id ?? "";
  check("sendTurn failure returns null", res2 === null);
  check("look-around rebuild keeps look-around role", state.createdRoutineSessions[0]?.role === "look-around");
  check("rebuilt session marked errored on sendTurn failure", state.sessions.get(rebuiltId2)?.status === "errored");
  check("stale session id not recreated", !state.sessions.has("gone_2"));

  // 3. Bot missing -> failed + nextRunAt advanced + renderer notified + webhook sent.
  resetState();
  const pastNext = Date.now() - 10_000;
  const t3 = makeAuto({ id: "auto_no_bot", botId: "bot_deleted", taskSessionId: "gone_3", nextRunAt: pastNext });
  state.automations.set(t3.id, t3);
  const res3 = await fireTask(t3, { advanceSchedule: true });
  const after3 = state.automations.get(t3.id);
  check("missing owning bot returns null", res3 === null);
  check("missing owning bot marks failed", after3?.lastStatus === "failed");
  check("missing owning bot advances nextRunAt", (after3?.nextRunAt ?? 0) > Date.now());
  check("missing owning bot notifies renderer", state.notifications.includes(t3.id));
  check("missing owning bot sends failed webhook", state.webhooks.some((w) => w.automationId === t3.id && w.status === "failed"));

  // 4. Bot rebuild throws -> failed + nextRunAt advanced (once-task auto-disables).
  resetState();
  state.projects.set("__mcode_bots_home__", makeProject());
  state.bots.set("bot_1", makeBot("bot_1"));
  state.failNextEnsureRoutineSession = new Error("disk full");
  const t4 = makeAuto({
    id: "auto_rebuild_fail",
    taskSessionId: "",
    schedule: { type: "once", at: Date.now() - 5_000 },
    nextRunAt: Date.now() - 5_000,
  });
  state.automations.set(t4.id, t4);
  const res4 = await fireTask(t4, { advanceSchedule: true });
  const after4 = state.automations.get(t4.id);
  check("rebuild error returns null", res4 === null);
  check("rebuild error marks failed", after4?.lastStatus === "failed");
  check("expired once task disabled on rebuild error", after4?.enabled === false && after4?.nextRunAt === null);

  // 5. Non-Bot missing session -> failed + nextRunAt advanced + warn log.
  resetState();
  const t5 = makeAuto({
    id: "auto_nonbot_missing",
    botId: null,
    projectId: "proj_1",
    taskSessionId: "missing_regular",
    nextRunAt: Date.now() - 30_000,
  });
  state.automations.set(t5.id, t5);
  const res5 = await fireTask(t5, { advanceSchedule: true });
  const after5 = state.automations.get(t5.id);
  check("non-bot missing session returns null", res5 === null);
  check("non-bot missing session marks failed", after5?.lastStatus === "failed");
  check("non-bot missing session advances nextRunAt", (after5?.nextRunAt ?? 0) > Date.now());
  check("non-bot missing session logs warn", state.logs.warn.some((l) => l.includes("auto_nonbot_missing")));

  // 6. Non-Bot empty taskSessionId -> failed + nextRunAt advanced.
  resetState();
  const t6 = makeAuto({
    id: "auto_nonbot_empty",
    botId: null,
    projectId: "proj_1",
    taskSessionId: "",
    nextRunAt: Date.now() - 30_000,
  });
  state.automations.set(t6.id, t6);
  const res6 = await fireTask(t6, { advanceSchedule: true });
  check("non-bot empty taskSessionId marks failed", res6 === null && state.automations.get(t6.id)?.lastStatus === "failed");
  check("non-bot empty taskSessionId advances nextRunAt", (state.automations.get(t6.id)?.nextRunAt ?? 0) > Date.now());

  // 7. Tidy digest excludes role="routine".
  const digest = buildTidyTranscriptDigest(
    [
      {
        sessionId: "s_routine",
        title: "Hourly reminder",
        role: "routine",
        messages: [{ role: "assistant", content: [{ kind: "text", text: "ROUTINE_LOG_MARKER" }], createdAt: 1000 }],
      },
      {
        sessionId: "s_home",
        title: "Home",
        role: "home",
        messages: [{ role: "user", content: [{ kind: "text", text: "HOME_MSG_MARKER" }], createdAt: 1000 }],
      },
    ],
    { sinceTimestamp: 0 },
  );
  check("tidy digest excludes routine session", !digest.text.includes("ROUTINE_LOG_MARKER"));
  check("tidy digest keeps home session", digest.text.includes("HOME_MSG_MARKER"));

  // 8. IPC session:delete blocks active automation sessions, allows soft-deleted and unbound.
  resetState();
  state.ipcHandlers.clear();
  registerProjectHandlers(ipcMain as unknown as IpcMain);
  const deleteHandler = state.ipcHandlers.get(IPC.SESSION_DELETE);
  check("session:delete handler registered", typeof deleteHandler === "function");

  state.sessions.set("s_active", makeSession("s_active", "routine"));
  state.sessions.set("s_softdel", makeSession("s_softdel", "routine"));
  state.sessions.set("s_plain", makeSession("s_plain", "chat"));
  state.automations.set("a_active", makeAuto({ id: "a_active", title: "Active Routine", taskSessionId: "s_active", deletedAt: null }));
  state.automations.set("a_softdel", makeAuto({ id: "a_softdel", title: "Deleted Routine", taskSessionId: "s_softdel", deletedAt: Date.now() }));

  let blockedErr = "";
  try {
    deleteHandler?.({}, { id: "s_active" });
  } catch (err) {
    blockedErr = (err as Error).message;
  }
  check("active routine session delete rejected", blockedErr.startsWith(AUTOMATION_SESSION_PROTECTED_PREFIX));
  check("active routine session still exists", state.sessions.has("s_active"));

  deleteHandler?.({}, { id: "s_softdel" });
  check("soft-deleted routine session delete allowed", !state.sessions.has("s_softdel"));

  deleteHandler?.({}, { id: "s_plain" });
  check("plain chat session delete allowed", !state.sessions.has("s_plain"));

  console.log(`automation-missing-session-smoke: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
