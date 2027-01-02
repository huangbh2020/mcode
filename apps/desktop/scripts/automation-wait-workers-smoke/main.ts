/**
 * Comprehensive headless smoke covering:
 * 1. 0-worker fast path (immediate success + webhook)
 * 2. Single-worker convergence (hold on first turn.done, clear dispatch preview,
 *    keep running, summarize on wakeup, single webhook with summary + total duration)
 * 3. Multi-worker parallel + serial secondary dispatch + peer-Bot delegation wait
 *    + failed worker summarized cleanly by coordinator -> success
 * 4. 50ms flushPendingWakeups race window using the REAL botWorkerDispatcher
 * 5. Wakeup skipped/failed (no remaining work vs remaining work) & wait timeout fallback
 * 6. Delete while waiting (cancelActiveRun + deletedAt guard) & non-Bot regression
 * 7. NotificationManager skips automation & bot routine/look-around/tidy sessions
 */
import type { Automation } from "@contracts/automation";
import type { Bot } from "@contracts/bot";
import { NOTIFICATION_PREFS_SETTING_KEY } from "@contracts/ipc";
import type { Project, Session } from "@contracts/session";
import {
  attachAutomationObservers,
  cancelActiveRun,
  disposeAutomationScheduler,
  fireTask,
  registerTaskSession,
  setWorkerWaitTimeoutMsForTests,
} from "@main/automation/AutomationScheduler.js";
import {
  disposeBotRuntimeObservers,
  hasPendingOrInFlightWakeupsForSession,
  initBotRuntimeObservers,
  wakeBotSession,
} from "@main/bots/botWorkerDispatcher.js";
import { notificationManager } from "@main/notifications/NotificationManager.js";
import { emitEvent, resetState, state } from "./stubs.js";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: string): void {
  if (cond) {
    passed += 1;
  } else {
    failed += 1;
    console.error(`FAIL: ${name}${detail ? ` (${detail})` : ""}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeProject(id: string, name = "Proj"): Project {
  return {
    id,
    name,
    path: `/tmp/${id}`,
    archived: false,
    group: null,
    sortOrder: 0,
    pinnedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeBot(id = "bot_1", paused = false): Bot {
  return {
    id,
    name: "WorkerBot",
    slug: "worker-bot",
    description: "",
    avatar: { icon: "sparkles", color: "#3b82f6" },
    defaultProjectId: "proj_1",
    authorizedProjectIds: ["proj_1"],
    providerId: "claude-sdk",
    model: "default",
    customModelId: null,
    antigravityAccountId: null,
    effort: "default",
    permissionMode: "default",
    paused,
    firstRunCompleted: true,
    homeSessionId: "home_1",
    prefs: {},
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeSession(
  id: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    id,
    projectId: "__mcode_bots_home__",
    providerId: "claude-sdk",
    claudeSessionId: null,
    kind: "bot",
    parentSessionId: null,
    botId: "bot_1",
    botRole: "routine",
    title: "Routine",
    status: "idle",
    model: "default",
    effort: "default",
    permissionMode: "default",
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
    ...overrides,
  };
}

function makeAuto(id: string, taskSessionId: string, overrides: Partial<Automation> = {}): Automation {
  const now = Date.now();
  return {
    id,
    projectId: "__mcode_bots_home__",
    title: `Task ${id}`,
    taskSessionId,
    parentSessionId: "home_1",
    prompt: "Run routine check",
    skillNames: [],
    filePaths: [],
    pluginRefs: [],
    providerId: "claude-sdk",
    model: "default",
    customModelId: null,
    antigravityAccountId: null,
    effort: "default",
    permissionMode: "default",
    schedule: { type: "interval", everyMinutes: 60 },
    enabled: true,
    keepRuns: 20,
    webhookConfig: null,
    lastRunAt: null,
    nextRunAt: now - 1000,
    lastStatus: null,
    runLog: [],
    lastSessionId: null,
    deletedAt: null,
    botId: "bot_1",
    triggerKind: "schedule",
    createdAt: now - 5000,
    updatedAt: now - 5000,
    ...overrides,
  };
}

function resetAll(): void {
  disposeAutomationScheduler();
  disposeBotRuntimeObservers();
  setWorkerWaitTimeoutMsForTests(null);
  resetState();
  initBotRuntimeObservers();
  attachAutomationObservers();
  state.projects.set("__mcode_bots_home__", makeProject("__mcode_bots_home__", "Bots"));
  state.projects.set("proj_1", makeProject("proj_1", "Main Project"));
  state.bots.set("bot_1", makeBot("bot_1"));
}

async function scenario1ZeroWorkerFastPath(): Promise<void> {
  resetAll();
  const sess = makeSession("s_zero");
  const auto = makeAuto("a_zero", sess.id);
  state.sessions.set(sess.id, sess);
  state.automations.set(auto.id, auto);
  registerTaskSession(sess.id, auto.id);

  await fireTask(auto, { advanceSchedule: true });
  emitEvent({ type: "text.delta", sessionId: sess.id, messageId: "m1", text: "All clear, no workers needed." });
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });

  check("S1: fast path marks session done", state.sessions.get(sess.id)?.status === "done");
  check("S1: fast path marks automation success", state.automations.get(auto.id)?.lastStatus === "success");
  check("S1: fast path sends 1 webhook immediately", state.webhooks.length === 1);
  check("S1: fast path webhook carries result text", state.webhooks[0]?.resultText === "All clear, no workers needed.");
}

async function scenario2SingleWorkerConvergence(): Promise<void> {
  resetAll();
  const sess = makeSession("s_single");
  const auto = makeAuto("a_single", sess.id);
  state.sessions.set(sess.id, sess);
  state.automations.set(auto.id, auto);
  registerTaskSession(sess.id, auto.id);

  await fireTask(auto, { advanceSchedule: true });
  emitEvent({ type: "text.delta", sessionId: sess.id, messageId: "m_disp", text: "已派发 Worker 检查仓库…" });
  // Simulate active delegation (wait gate shared with workers) before turn.done
  state.activeDelegationsByParent.set(sess.id, 1);
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });

  check("S2: holds webhook while worker/delegation running", state.webhooks.length === 0);
  check("S2: keeps session status running", state.sessions.get(sess.id)?.status === "running");
  check("S2: keeps automation lastStatus running", state.automations.get(auto.id)?.lastStatus === "running");

  await sleep(60);
  // Child finishes and coordinator summarizes
  state.activeDelegationsByParent.delete(sess.id);
  emitEvent({ type: "text.delta", sessionId: sess.id, messageId: "m_sum", text: "最终汇总：一切正常。" });
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });

  check("S2: sends exactly 1 webhook after convergence", state.webhooks.length === 1);
  check("S2: webhook status is success", state.webhooks[0]?.status === "success");
  check("S2: webhook contains ONLY final summary", state.webhooks[0]?.resultText === "最终汇总：一切正常。");
  check("S2: webhook duration spans wait window", (state.webhooks[0]?.durationMs ?? 0) >= 50);
  check("S2: session status transitions to done", state.sessions.get(sess.id)?.status === "done");
  check("S2: automation lastStatus transitions to success", state.automations.get(auto.id)?.lastStatus === "success");
}

async function scenario3MultiAndSerialDispatch(): Promise<void> {
  resetAll();
  const sess = makeSession("s_multi");
  const auto = makeAuto("a_multi", sess.id);
  state.sessions.set(sess.id, sess);
  state.automations.set(auto.id, auto);
  registerTaskSession(sess.id, auto.id);

  await fireTask(auto, { advanceSchedule: true });
  emitEvent({ type: "text.delta", sessionId: sess.id, messageId: "m1", text: "Dispatched A and B" });
  state.activeDelegationsByParent.set(sess.id, 2);
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });
  check("S3: holds after initial parallel dispatch", state.webhooks.length === 0);

  // Worker A completes while B still runs -> still held
  state.activeDelegationsByParent.set(sess.id, 1);
  emitEvent({ type: "text.delta", sessionId: sess.id, messageId: "m2", text: "A finished, dispatching C" });
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });
  check("S3: holds when B still running / C dispatched", state.webhooks.length === 0);

  // Abnormal turn error while child work still running -> keep waiting
  emitEvent({ type: "error", sessionId: sess.id, message: "transient coordinator glitch" });
  check("S3: holds on coordinator error while child work remains", state.webhooks.length === 0);
  check("S3: keeps session running on transient error while waiting", state.sessions.get(sess.id)?.status === "running");

  // All workers/delegations finish (including one that failed, summarized by coordinator)
  state.activeDelegationsByParent.delete(sess.id);
  emitEvent({ type: "text.delta", sessionId: sess.id, messageId: "m3", text: "汇总完成：A 成功，B 失败（原因：timeout），C 成功。" });
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });

  check("S3: emits exactly 1 webhook once all converged", state.webhooks.length === 1);
  check("S3: failed worker summarized by coordinator -> success", state.webhooks[0]?.status === "success");
  check("S3: webhook carries final summary", state.webhooks[0]?.resultText.includes("汇总完成：A 成功") === true);
}

async function scenario4FlushPendingWakeups50msRace(): Promise<void> {
  resetAll();
  const sess = makeSession("s_race");
  const auto = makeAuto("a_race", sess.id);
  state.sessions.set(sess.id, sess);
  state.automations.set(auto.id, auto);
  registerTaskSession(sess.id, auto.id);

  let releaseSendTurn: (() => void) | null = null;
  state.sendTurnHandler = async (raw) => {
    const input = raw as { sessionId: string; prompt: string };
    state.sentTurns.push({ sessionId: input.sessionId, prompt: input.prompt, sourceLabel: "bot-wakeup" });
    await new Promise<void>((resolve) => {
      releaseSendTurn = resolve;
    });
  };

  await fireTask(auto, { advanceSchedule: true });
  // Mark parent busy so wakeBotSession queues the report into pendingParentWakeups.
  state.busySessions.add(sess.id);
  await wakeBotSession(sess.id, "Worker A report ready");
  check("S4: queued wakeup detected", hasPendingOrInFlightWakeupsForSession(sess.id));

  // Turn ends -> botWorkerDispatcher's observer calls flushPendingWakeups (deletes queue, arms 50ms timer).
  // AutomationScheduler's observer runs right after in the same event loop turn!
  state.busySessions.delete(sess.id);
  emitEvent({ type: "text.delta", sessionId: sess.id, messageId: "m_disp", text: "已派发 Worker A" });
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });

  check("S4: scheduledWakeups bridges 50ms window", hasPendingOrInFlightWakeupsForSession(sess.id));
  check("S4: does NOT emit premature webhook during 50ms window", state.webhooks.length === 0);
  check("S4: session stays running during 50ms window", state.sessions.get(sess.id)?.status === "running");

  // Wait for 50ms timer to fire and enter inFlightWakeups (blocked on releaseSendTurn).
  await sleep(90);
  check("S4: wakeBotSession invoked after 50ms", state.sentTurns.some((t) => t.sourceLabel === "bot-wakeup"));
  check("S4: inFlightWakeups held while executeSendTurn pending", hasPendingOrInFlightWakeupsForSession(sess.id));

  // Release executeSendTurn and emit final summary turn.done.
  releaseSendTurn?.();
  await sleep(10);
  check("S4: inFlightWakeups released after executeSendTurn resolves", !hasPendingOrInFlightWakeupsForSession(sess.id));

  emitEvent({ type: "text.delta", sessionId: sess.id, messageId: "m_sum", text: "竞态汇总成功" });
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });
  check("S4: final webhook emitted once", state.webhooks.length === 1);
  check("S4: final webhook carries race summary", state.webhooks[0]?.resultText === "竞态汇总成功");
}

async function scenario5WakeupFailureAndTimeout(): Promise<void> {
  // 5a. Wakeup skipped (Bot paused) with no remaining child work -> failed webhook immediately.
  resetAll();
  const sessA = makeSession("s_wake_skip");
  const autoA = makeAuto("a_wake_skip", sessA.id);
  state.sessions.set(sessA.id, sessA);
  state.automations.set(autoA.id, autoA);
  registerTaskSession(sessA.id, autoA.id);

  await fireTask(autoA, { advanceSchedule: true });
  emitEvent({ type: "text.delta", sessionId: sessA.id, messageId: "m1", text: "阶段输出：已派发 Worker" });
  state.activeDelegationsByParent.set(sessA.id, 1);
  emitEvent({ type: "turn.done", sessionId: sessA.id, reason: "end_turn" });
  check("S5a: waiting before skip", state.webhooks.length === 0);

  // Worker ends, Bot paused so wakeup is skipped while no child remains.
  state.activeDelegationsByParent.delete(sessA.id);
  state.bots.set("bot_1", makeBot("bot_1", true));
  await wakeBotSession(sessA.id, "Worker finished");

  check("S5a: wakeup skip emits failed webhook", state.webhooks.length === 1 && state.webhooks[0]?.status === "failed");
  check("S5a: wakeup skip includes reason", (state.webhooks[0]?.errorMessage ?? "").includes("Bot 已暂停"));
  check("S5a: wakeup skip includes dispatch preview", state.webhooks[0]?.resultText === "阶段输出：已派发 Worker");
  check("S5a: wakeup skip releases session status", state.sessions.get(sessA.id)?.status === "errored");
  check("S5a: wakeup skip marks lastStatus failed", state.automations.get(autoA.id)?.lastStatus === "failed");

  // 5b. Wakeup throws non-"currently running" error -> failed webhook immediately.
  resetAll();
  const sessB = makeSession("s_wake_err");
  const autoB = makeAuto("a_wake_err", sessB.id);
  state.sessions.set(sessB.id, sessB);
  state.automations.set(autoB.id, autoB);
  registerTaskSession(sessB.id, autoB.id);
  state.sendTurnHandler = async () => {
    throw new Error("provider endpoint down");
  };

  await fireTask(autoB, { advanceSchedule: true });
  emitEvent({ type: "text.delta", sessionId: sessB.id, messageId: "m1", text: "阶段输出 B" });
  state.activeDelegationsByParent.set(sessB.id, 1);
  emitEvent({ type: "turn.done", sessionId: sessB.id, reason: "end_turn" });

  // While 1 delegation still remains, failure only records error and keeps waiting.
  await wakeBotSession(sessB.id, "First worker report");
  check("S5b: failure with remaining child keeps waiting", state.webhooks.length === 0);

  state.activeDelegationsByParent.delete(sessB.id);
  await wakeBotSession(sessB.id, "Last worker report");
  check("S5b: failure with zero remaining child emits failed webhook", state.webhooks.length === 1 && state.webhooks[0]?.status === "failed");
  check("S5b: error message preserved", (state.webhooks[0]?.errorMessage ?? "").includes("provider endpoint down"));
  check("S5b: dispatch preview preserved", state.webhooks[0]?.resultText === "阶段输出 B");

  // 5c. Wait timeout fallback.
  resetAll();
  setWorkerWaitTimeoutMsForTests(80);
  const sessC = makeSession("s_timeout");
  const autoC = makeAuto("a_timeout", sessC.id);
  state.sessions.set(sessC.id, sessC);
  state.automations.set(autoC.id, autoC);
  registerTaskSession(sessC.id, autoC.id);

  await fireTask(autoC, { advanceSchedule: true });
  emitEvent({ type: "text.delta", sessionId: sessC.id, messageId: "m1", text: "阶段输出：等待 2 个子任务" });
  state.activeDelegationsByParent.set(sessC.id, 2);
  emitEvent({ type: "turn.done", sessionId: sessC.id, reason: "end_turn" });
  check("S5c: still waiting right after turn.done", state.webhooks.length === 0);

  await sleep(140);
  check("S5c: timeout emits failed webhook", state.webhooks.length === 1 && state.webhooks[0]?.status === "failed");
  check("S5c: timeout message counts unfinished work", (state.webhooks[0]?.errorMessage ?? "").includes("等待子任务超时，仍有 2 个未结束"));
  check("S5c: timeout includes dispatch preview", state.webhooks[0]?.resultText === "阶段输出：等待 2 个子任务");
  check("S5c: timeout releases session status", state.sessions.get(sessC.id)?.status === "errored");
  check("S5c: timeout sets automation lastStatus failed", state.automations.get(autoC.id)?.lastStatus === "failed");
}

async function scenario6DeleteWhileWaitingAndNonBotRegression(): Promise<void> {
  // 6a. Deleting task while waiting cancels active run and emits zero late webhooks.
  resetAll();
  setWorkerWaitTimeoutMsForTests(80);
  const sessDel = makeSession("s_del");
  const autoDel = makeAuto("a_del", sessDel.id);
  state.sessions.set(sessDel.id, sessDel);
  state.automations.set(autoDel.id, autoDel);
  registerTaskSession(sessDel.id, autoDel.id);

  await fireTask(autoDel, { advanceSchedule: true });
  state.activeDelegationsByParent.set(sessDel.id, 1);
  emitEvent({ type: "turn.done", sessionId: sessDel.id, reason: "end_turn" });
  check("S6a: waiting before delete", state.webhooks.length === 0);

  // Soft delete + cancelActiveRun
  state.automations.set(autoDel.id, { ...autoDel, deletedAt: Date.now(), enabled: false });
  cancelActiveRun(autoDel.id);
  state.activeDelegationsByParent.delete(sessDel.id);
  emitEvent({ type: "turn.done", sessionId: sessDel.id, reason: "end_turn" });
  await sleep(120);
  check("S6a: cancelled/deleted task sends zero late webhooks", state.webhooks.length === 0);

  // 6b. Non-Bot ordinary project scheduled task never enters waiting_workers.
  resetAll();
  const regularSess = makeSession("s_regular", {
    projectId: "proj_1",
    kind: "automation",
    botId: null,
    botRole: null,
  });
  const regularAuto = makeAuto("a_regular", regularSess.id, {
    projectId: "proj_1",
    botId: null,
  });
  state.sessions.set(regularSess.id, regularSess);
  state.automations.set(regularAuto.id, regularAuto);
  registerTaskSession(regularSess.id, regularAuto.id);

  await fireTask(regularAuto, { advanceSchedule: true });
  // Even if something exists in activeDelegationsByParent, non-Bot tasks settle immediately.
  state.activeDelegationsByParent.set(regularSess.id, 2);
  emitEvent({ type: "text.delta", sessionId: regularSess.id, messageId: "m_reg", text: "普通定时任务完成" });
  emitEvent({ type: "turn.done", sessionId: regularSess.id, reason: "end_turn" });

  check("S6b: non-Bot task settles immediately", state.webhooks.length === 1);
  check("S6b: non-Bot task webhook is success", state.webhooks[0]?.status === "success");
  check("S6b: non-Bot task session marked done", state.sessions.get(regularSess.id)?.status === "done");
}

async function scenario7NotificationManagerSkipsBotRoutines(): Promise<void> {
  resetAll();
  state.settings.set(
    NOTIFICATION_PREFS_SETTING_KEY,
    JSON.stringify({
      osEnabled: false,
      webhookEnabled: true,
      webhookOnlyWhenUnfocused: false,
      webhookTurnComplete: true,
      webhookErrors: true,
      webhookBlocking: true,
      webhookBackgroundTasks: true,
      webhookMinTurnDurationSec: 0,
      webhookChannelIds: ["ch_1"],
    }),
  );
  notificationManager.start();
  notificationManager.reloadPrefs();

  const cases: Array<{ id: string; overrides: Partial<Session>; shouldSkip: boolean }> = [
    { id: "n_auto", overrides: { kind: "automation", botId: null, botRole: null }, shouldSkip: true },
    { id: "n_routine", overrides: { kind: "bot", botRole: "routine" }, shouldSkip: true },
    { id: "n_look", overrides: { kind: "bot", botRole: "look-around" }, shouldSkip: true },
    { id: "n_tidy", overrides: { kind: "bot", botRole: "tidy" }, shouldSkip: true },
    { id: "n_home", overrides: { kind: "bot", botRole: "home" }, shouldSkip: false },
    { id: "n_chat_bot", overrides: { kind: "bot", botRole: "chat" }, shouldSkip: false },
    { id: "n_plain", overrides: { kind: "chat", botId: null, botRole: null }, shouldSkip: false },
  ];

  for (const c of cases) {
    state.sessions.set(c.id, makeSession(c.id, c.overrides));
    state.sessionWebhooks.length = 0;
    emitEvent({ type: "text.delta", sessionId: c.id, messageId: `m_${c.id}`, text: "done" });
    emitEvent({ type: "turn.done", sessionId: c.id, reason: "end_turn" });
    const sent = state.sessionWebhooks.length;
    check(
      `S7: NotificationManager ${c.shouldSkip ? "skips" : "forwards"} ${c.id}`,
      c.shouldSkip ? sent === 0 : sent === 1,
      `sent=${sent}`,
    );
  }
}

async function scenario8ManualFollowUpHoldsWhileChildWorkRunning(): Promise<void> {
  // 8a. Manual follow-up inside a Bot routine session (not started via fireTask)
  // sets lastStatus=running on turn.started, holds running while child work runs,
  // settles to success with 0 webhooks once child work completes and summarizes.
  resetAll();
  const sess = makeSession("s_manual_followup", { status: "done" });
  const auto = makeAuto("a_manual_followup", sess.id, { lastStatus: "success" });
  state.sessions.set(sess.id, sess);
  state.automations.set(auto.id, auto);
  registerTaskSession(sess.id, auto.id);

  emitEvent({ type: "turn.started", sessionId: sess.id });
  check("S8a: manual follow-up turn.started marks automation running", state.automations.get(auto.id)?.lastStatus === "running");
  check("S8a: manual follow-up turn.started marks session running", state.sessions.get(sess.id)?.status === "running");

  state.activeDelegationsByParent.set(sess.id, 1);
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });
  check("S8a: holds automation running while child worker/delegation runs", state.automations.get(auto.id)?.lastStatus === "running");
  check("S8a: holds session running while child worker/delegation runs", state.sessions.get(sess.id)?.status === "running");
  check("S8a: emits zero webhooks on manual follow-up", state.webhooks.length === 0);

  state.activeDelegationsByParent.delete(sess.id);
  emitEvent({ type: "turn.done", sessionId: sess.id, reason: "end_turn" });
  check("S8a: settles automation to success after child completes", state.automations.get(auto.id)?.lastStatus === "success");
  check("S8a: settles session to done after child completes", state.sessions.get(sess.id)?.status === "done");
  check("S8a: still emits zero webhooks for manual follow-up", state.webhooks.length === 0);

  // 8b. Manual follow-up wakeup failure when no child remains settles failed so it never sticks running.
  resetAll();
  const sessFail = makeSession("s_manual_fail", { status: "done" });
  const autoFail = makeAuto("a_manual_fail", sessFail.id, { lastStatus: "success" });
  state.sessions.set(sessFail.id, sessFail);
  state.automations.set(autoFail.id, autoFail);
  registerTaskSession(sessFail.id, autoFail.id);

  emitEvent({ type: "turn.started", sessionId: sessFail.id });
  state.activeDelegationsByParent.set(sessFail.id, 1);
  emitEvent({ type: "turn.done", sessionId: sessFail.id, reason: "end_turn" });
  check("S8b: holding running before wakeup skip", state.automations.get(autoFail.id)?.lastStatus === "running");

  state.activeDelegationsByParent.delete(sessFail.id);
  state.bots.set("bot_1", makeBot("bot_1", true));
  await wakeBotSession(sessFail.id, "Worker finished");
  check("S8b: wakeup skip settles manual follow-up to failed", state.automations.get(autoFail.id)?.lastStatus === "failed");
  check("S8b: wakeup skip emits zero webhooks for manual follow-up", state.webhooks.length === 0);
}

async function main(): Promise<void> {
  try {
    await scenario1ZeroWorkerFastPath();
    await scenario2SingleWorkerConvergence();
    await scenario3MultiAndSerialDispatch();
    await scenario4FlushPendingWakeups50msRace();
    await scenario5WakeupFailureAndTimeout();
    await scenario6DeleteWhileWaitingAndNonBotRegression();
    await scenario7NotificationManagerSkipsBotRoutines();
    await scenario8ManualFollowUpHoldsWhileChildWorkRunning();
  } finally {
    disposeAutomationScheduler();
    disposeBotRuntimeObservers();
    setWorkerWaitTimeoutMsForTests(null);
  }

  console.log(`automation-wait-workers-smoke: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
