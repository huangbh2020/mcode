/**
 * Headless smoke for OrchestratorService core closed-loop fixes (Plan A):
 *  1. In-process text.delta capture produces authoritative worker summary
 *     even when SQLite MessageRepo has 0 rows (no renderer race).
 *  2. Single dispatchId alignment: endedAt/outcome populated, workers map cleaned.
 *  3. Upstream summary + modified files passed into downstream worker prompt.
 *  4. Synchronous failure inside sendTurn (error + turn.done before return)
 *     does NOT deadlock task in "running" and preserves real error text.
 *  5. updateTask / removeTask rollback atomically on invalid graph (cycle).
 *  6. reviewOf verdict=changes_requested reliably triggers rework loop.
 *  7. worktreePlanner auto policy isolates parallel tasks in git repos
 *     while keeping serial chains local.
 *  8. replacePlanningRun updates planning run in place; disposeByCoordinator
 *     cleans runs + emits run.deleted + disposes worker sessions.
 */
import { orchestrator } from "@main/orchestrator/OrchestratorService.js";
import { decideWorktree } from "@main/orchestrator/worktreePlanner.js";
import {
  emitRuntime,
  pushedEvents,
  sentTurns,
  setSendTurnHook,
  disposedSessions,
  deletedSessions,
} from "./stubs.js";

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    console.log(`ok - ${name}`);
  } else {
    failures++;
    console.error(`FAIL - ${name}`, detail === undefined ? "" : JSON.stringify(detail));
  }
}

const flush = () => new Promise((r) => setTimeout(r, 10));

await orchestrator.start();

// ── 1 & 2 & 3: 主进程摘要捕获 + 单一 dispatchId + 上下游摘要/产物传递 ──
const created = orchestrator.createRun({
  parentSessionId: "coord_1",
  projectId: "proj_git",
  goal: "设计并实现登录模块",
  worktreePolicy: "active_only",
  autoStart: false,
  tasks: [
    { id: "t1", spec: "调研现有鉴权方案", deps: [], profileId: null, customModelId: null, providerId: "claude-sdk", model: "opus", effort: "high", permissionMode: "bypassPermissions", reviewOf: null, variantGroup: null, tags: [], runner: "agent" },
    { id: "t2", spec: "实现 JWT 登录接口", deps: ["t1"], profileId: null, customModelId: null, providerId: "claude-sdk", model: "opus", effort: "high", permissionMode: "bypassPermissions", reviewOf: null, variantGroup: null, tags: [], runner: "agent" },
  ],
});
check("run created in planning status", "run" in created && created.run.status === "planning", created);
const run1 = ("run" in created ? created.run : null)!;

// ── 5: updateTask 环校验失败必须原子回滚，不能污染内存 ──
const badEdit = orchestrator.updateTask(run1.id, "t1", { deps: ["t2"] });
check("updateTask rejects cycle", !!badEdit.error, badEdit);
check("updateTask atomic rollback keeps t1.deps empty", orchestrator.getRun(run1.id)?.tasks[0]?.deps.length === 0, orchestrator.getRun(run1.id)?.tasks[0]?.deps);

// ── 8a: replacePlanningRun 就地修订保留同一 runId ──
const revised = orchestrator.replacePlanningRun(run1.id, {
  goal: "设计、实现并审查登录模块",
  tasks: [
    { id: "t1", spec: "调研现有鉴权方案", deps: [], profileId: null, customModelId: null, providerId: "claude-sdk", model: "opus", effort: "high", permissionMode: "bypassPermissions", reviewOf: null, variantGroup: null, tags: [], runner: "agent" },
    { id: "t2", spec: "实现 JWT 登录接口", deps: ["t1"], profileId: null, customModelId: null, providerId: "claude-sdk", model: "opus", effort: "high", permissionMode: "bypassPermissions", reviewOf: null, variantGroup: null, tags: [], runner: "agent" },
    { id: "t3", spec: "审查登录接口实现", deps: ["t2"], profileId: null, customModelId: null, providerId: "claude-sdk", model: "opus", effort: "high", permissionMode: "default", reviewOf: "t2", variantGroup: null, tags: ["review"], runner: "agent" },
  ],
});
check("replacePlanningRun updates tasks in place", "run" in revised && revised.run.id === run1.id && revised.run.tasks.length === 3);

// 启动 run1 → 派发 t1
orchestrator.runControl(run1.id, "start");
await flush();
const t1 = orchestrator.getRun(run1.id)!.tasks[0]!;
const w1 = t1.dispatches[0]?.workerSessionId ?? "";
check("t1 dispatched and running", t1.status === "running" && !!w1, t1);

// 模拟 t1 发多条消息文本增量（中间过程废话 + 最终结论）然后 turn.done（DB 里无任何消息！）
emitRuntime({ type: "text.delta", sessionId: w1, messageId: "m_early", text: "我先看看代码..." });
emitRuntime({ type: "text.delta", sessionId: w1, messageId: "m_final", text: "调研结论：" });
emitRuntime({ type: "text.delta", sessionId: w1, messageId: "m_final", text: "采用 JWT + RefreshToken 方案。" });
emitRuntime({ type: "turn.files", sessionId: w1, files: [{ filePath: "docs/auth-spec.md", adds: 20, dels: 0 }] } as never);
emitRuntime({ type: "turn.done", sessionId: w1, reason: "end_turn" });
await flush();

const t1After = orchestrator.getRun(run1.id)!.tasks[0]!;
check("t1 completed with final message summary from memory", t1After.status === "completed" && t1After.result?.summary === "调研结论：采用 JWT + RefreshToken 方案。", t1After.result);
check("t1 dispatch record has endedAt & outcome='done' (dispatchId aligned)", typeof t1After.dispatches[0]?.endedAt === "number" && t1After.dispatches[0]?.outcome === "done", t1After.dispatches[0]);

// t2 应已自动派发，且 prompt 携带 t1 的结论摘要和改动文件！
const t2 = orchestrator.getRun(run1.id)!.tasks[1]!;
const w2 = t2.dispatches[0]?.workerSessionId ?? "";
const t2Turn = sentTurns.find((x) => x.sessionId === w2);
check("t2 automatically dispatched after t1", t2.status === "running" && !!w2, t2);
check("t2 prompt receives upstream summary (blackboard)", !!t2Turn?.prompt.includes("采用 JWT + RefreshToken 方案"), t2Turn?.prompt);
check("t2 prompt receives upstream file path", !!t2Turn?.prompt.includes("docs/auth-spec.md"), t2Turn?.prompt);

// 完成 t2 → 自动派发审查任务 t3 → t3 输出 VERDICT: changes_requested → t2 被打回重跑！
emitRuntime({ type: "text.delta", sessionId: w2, messageId: "m2", text: "已实现 auth.ts 登录接口。" });
emitRuntime({ type: "turn.done", sessionId: w2, reason: "end_turn" });
await flush();

const t3 = orchestrator.getRun(run1.id)!.tasks[2]!;
const w3 = t3.dispatches[0]?.workerSessionId ?? "";
check("review task t3 dispatched after t2", t3.status === "running" && !!w3, t3);

emitRuntime({ type: "text.delta", sessionId: w3, messageId: "m3", text: "缺少 token 过期校验。\nVERDICT: changes_requested" });
emitRuntime({ type: "turn.done", sessionId: w3, reason: "end_turn" });
await flush();

const t2AfterReview = orchestrator.getRun(run1.id)!.tasks[1]!;
check("review verdict=changes_requested parses and sends t2 back for rework", t2AfterReview.reviewRound === 1 && t2AfterReview.dispatches.length === 2 && t2AfterReview.spec.includes("缺少 token 过期校验"), {
  reviewRound: t2AfterReview.reviewRound,
  dispatches: t2AfterReview.dispatches.length,
  status: t2AfterReview.status,
});

// ── 4: 启动即同步失败（sendTurn 内同步 emit error + turn.done）绝不卡死 ──
let syncFailCalls = 0;
setSendTurnHook((session) => {
  syncFailCalls += 1;
  emitRuntime({ type: "error", sessionId: String(session.id), message: "Codex CLI 未登录，请先运行 codex login", code: "AUTH_ERR" });
  emitRuntime({ type: "turn.done", sessionId: String(session.id), reason: "error" });
});

const syncFailRunRes = orchestrator.createRun({
  parentSessionId: "coord_1",
  projectId: "proj_git",
  goal: "测试同步失败不卡死",
  worktreePolicy: "active_only",
  autoStart: true,
  tasks: [
    { id: "t1", spec: "跑一个会同步报错的 worker", deps: [], profileId: null, customModelId: null, providerId: "codex-sdk", model: "gpt-5", effort: "high", permissionMode: "full-access", reviewOf: null, variantGroup: null, tags: [], runner: "agent" },
  ],
});
await flush();
setSendTurnHook(null);

const syncFailRun = orchestrator.getRun(("run" in syncFailRunRes ? syncFailRunRes.run.id : "") )!;
const failTask = syncFailRun.tasks[0]!;
check("sync failure inside sendTurn does NOT hang in running (retries & trips breaker)", failTask.status === "blocked" && failTask.failureCount === 3 && syncFailCalls === 3, { status: failTask.status, failureCount: failTask.failureCount, syncFailCalls });
check("real error message preserved in task summary & escalation gate", failTask.result?.summary === "Codex CLI 未登录，请先运行 codex login" && syncFailRun.gates[0]?.question.includes("Codex CLI 未登录"), {
  summary: failTask.result?.summary,
  gate: syncFailRun.gates[0],
});
check("escalation gate omits fake '换 agent 重跑' option", !syncFailRun.gates[0]?.options.includes("换 agent 重跑"), syncFailRun.gates[0]?.options);

// ── 7: worktreePlanner auto 策略判定 ──
const parallelRun = {
  ...run1,
  worktreePolicy: "auto" as const,
  tasks: [
    { ...run1.tasks[0]!, id: "a", deps: [], reviewOf: null, worktreePath: null },
    { ...run1.tasks[1]!, id: "b", deps: [], reviewOf: null, worktreePath: null },
  ],
};
const serialRun = {
  ...run1,
  worktreePolicy: "auto" as const,
  tasks: [
    { ...run1.tasks[0]!, id: "a", deps: [], reviewOf: null, worktreePath: null },
    { ...run1.tasks[1]!, id: "b", deps: ["a"], reviewOf: null, worktreePath: null },
  ],
};
check("auto policy creates branch worktree for parallel tasks in git repo", decideWorktree(parallelRun, parallelRun.tasks[0]!).envMode === "worktree");
check("auto policy stays local for serial chain", decideWorktree(serialRun, serialRun.tasks[0]!).envMode === "local");
check("auto policy stays local for non-git project", decideWorktree({ ...parallelRun, projectId: "proj_nogit" }, parallelRun.tasks[0]!).envMode === "local");

// ── 8b: disposeByCoordinator 联动清理 run、推 run.deleted、清理 worker 会话 ──
orchestrator.disposeByCoordinator("coord_1");
check("disposeByCoordinator removes all runs of coordinator", orchestrator.listRuns("coord_1").length === 0);
const deletedEvents = pushedEvents
  .map((p) => p.event as { kind?: string; runId?: string })
  .filter((e) => e.kind === "run.deleted");
check("run.deleted emitted for each removed run", deletedEvents.length === 2, deletedEvents);
check("worker sessions disposed & deleted from DB", disposedSessions.includes(w1) && deletedSessions.includes(w1));

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed`);
  process.exit(1);
}
console.log("\nall assertions passed");
