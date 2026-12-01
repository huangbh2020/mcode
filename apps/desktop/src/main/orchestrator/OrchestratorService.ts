/**
 * OrchestratorService —— 编排"哑"基础设施的总装（不含规划智能）。
 *
 * 职责:
 *  - Run 生命周期 + 状态持久化（settings 表 JSON key，容量上限截断）
 *  - 调度器：按 ready 队列波次派发；熔断（连败 3 次 → blocked + escalation gate）；
 *    单次失败自动重试
 *  - worker 生命周期映射：观察 RuntimeEvent，在主进程实时捕获 text.delta / error /
 *    turn.done / turn.files / token-usage，不依赖 renderer 异步落库即可提取权威摘要
 *  - 决策门（gate）：熔断升级 / 多方案竞争择优
 *  - 审查打回循环：review 型任务 verdict=changes_requested → 派回原实现者
 *    （reviewLoopLimit 上限，超限升级人工）
 *  - 断点续跑：reconcileOnBoot 把应用重启时在途的任务按持久化状态收敛
 *  - 所有权卫生：协调者会话删除时联动中断并清理关联的 run 与 worker 子会话
 */
import type {
  Gate,
  OrchestrationRun,
  OrchestratorEvent,
  OrchSettings,
  TaskNode,
  TaskResult,
  TaskSpecInput,
  WorktreePolicy,
} from "@contracts/orchestration";
import { OrchestrationRunSchema, TaskNodeSchema, TaskResultSchema } from "@contracts/orchestration";
import type { RuntimeEvent } from "@contracts/runtime";
import type { Session } from "@contracts/session";
import { IPC } from "@contracts/ipc";
import { MessageRepo, ProjectRepo, SessionRepo, SettingRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { resolveSessionCwd } from "@main/lib/sessionCwd.js";
import { sendToRenderer } from "@main/window.js";
import { log } from "@main/lib/logger.js";
import { uid } from "@main/utils.js";
import { mergeBackWorktree } from "@main/lib/worktreeOps.js";
import { awaitDb } from "@main/store/db.js";
import { readyTasks, runSettled, validateTaskGraph, downstreamTasks, BREAKER_LIMIT, estimateTokens } from "./taskStore.js";
import { dispatchAgentTask } from "./dispatcher.js";

const RUNS_KEY = "orch.runs.v1";
const SETTINGS_KEY = "orch.settings.v1";
const MAX_PERSISTED_RUNS = 50;
const MAX_SUMMARY_CHARS = 4000;

interface WorkerRef {
  runId: string;
  taskId: string;
  dispatchId: string;
  /** 本派发内累计的文件改动（turn.files 收集）。 */
  filesModified: Set<string>;
  /** 本派发内最近一次 token 快照。 */
  lastCostUsd: number;
  lastTokens: number;
  /** 主进程实时捕获的 assistant 文本（按 messageId 累加，保证 turn.done 瞬间
   *  就能拿到最终回复，无需等待 renderer 异步 upsertMessages）。 */
  textByMessageId: Map<string, string>;
  messageOrder: string[];
  /** 最近一次 error 事件文案（失败时透传真实原因）。 */
  lastError: string | null;
}

class OrchestratorService {
  private runs = new Map<string, OrchestrationRun>();
  private workers = new Map<string, WorkerRef>();
  private started = false;
  private detachObserver: (() => void) | null = null;

  /* ── 启动与持久化 ── */

  /** 幂等启动：加载 runs → 断点收敛 → 挂 runtime 观察者。 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await awaitDb();
    this.load();
    this.reconcileOnBoot();
    this.detachObserver = runtimeManager.addObserver((e) => this.handleRuntimeEvent(e));
    log.info(`orchestrator started: ${this.runs.size} run(s) loaded`);
  }

  private load(): void {
    const raw = SettingRepo.get(RUNS_KEY);
    if (!raw) return;
    try {
      const arr = JSON.parse(raw) as unknown[];
      for (const item of arr) {
        const parsed = OrchestrationRunSchema.safeParse(item);
        if (parsed.success && !this.runs.has(parsed.data.id)) this.runs.set(parsed.data.id, parsed.data);
      }
    } catch (err) {
      log.warn(`orch runs load failed: ${(err as Error).message}`);
    }
  }

  private persist(): void {
    const arr = [...this.runs.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_PERSISTED_RUNS);
    try {
      SettingRepo.set(RUNS_KEY, JSON.stringify(arr));
    } catch (err) {
      log.warn(`orch runs persist failed: ${(err as Error).message}`);
    }
  }

  private emit(event: OrchestratorEvent): void {
    pushEvent(event);
  }

  /* ── 设置 ── */

  getSettings(): OrchSettings {
    const raw = SettingRepo.get(SETTINGS_KEY);
    const fallback: OrchSettings = {
      defaultWorktreePolicy: "auto",
      triggerMode: "off",
      concurrency: 4,
      budgetUsd: 0,
    };
    if (!raw) return fallback;
    try {
      const v = JSON.parse(raw) as Partial<OrchSettings>;
      const defaultWorktreePolicy: WorktreePolicy =
        v.defaultWorktreePolicy === "always_new" || v.defaultWorktreePolicy === "active_only"
          ? v.defaultWorktreePolicy
          : "auto";
      return {
        defaultWorktreePolicy,
        triggerMode: v.triggerMode === "off" || v.triggerMode === "auto" || v.triggerMode === "ask" ? v.triggerMode : "off",
        concurrency: typeof v.concurrency === "number" && v.concurrency > 0 ? Math.floor(v.concurrency) : 4,
        budgetUsd: typeof v.budgetUsd === "number" && v.budgetUsd >= 0 ? v.budgetUsd : 0,
      };
    } catch {
      return fallback;
    }
  }

  saveSettings(settings: OrchSettings): OrchSettings {
    SettingRepo.set(SETTINGS_KEY, JSON.stringify(settings));
    return this.getSettings();
  }

  /* ── Run 创建、查询与修订 ── */

  listRuns(parentSessionId: string): OrchestrationRun[] {
    return [...this.runs.values()]
      .filter((r) => r.parentSessionId === parentSessionId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  getRun(runId: string): OrchestrationRun | undefined {
    return this.runs.get(runId);
  }

  /** 查找该会话最新处于 planning 态的 run（用于多轮就地修订同一画布）。 */
  findLatestPlanningRun(parentSessionId: string): OrchestrationRun | undefined {
    return this.listRuns(parentSessionId).find((r) => r.status === "planning");
  }

  createRun(input: {
    parentSessionId: string;
    projectId: string;
    title?: string;
    goal: string;
    tasks: TaskSpecInput[];
    budgetUsd?: number | null;
    concurrency?: number;
    worktreePolicy?: WorktreePolicy;
    templateId?: string | null;
    autoStart?: boolean;
  }): { run: OrchestrationRun } | { error: string } {
    const errors = validateTaskGraph(input.tasks);
    if (errors.length > 0) return { error: errors.join(";\n") };
    if (!SessionRepo.get(input.parentSessionId)) return { error: `coordinator session not found: ${input.parentSessionId}` };
    const now = Date.now();
    const goal = input.goal.trim();
    const settings = this.getSettings();
    const run = OrchestrationRunSchema.parse({
      id: `run_${uid()}`,
      parentSessionId: input.parentSessionId,
      projectId: input.projectId,
      title: input.title?.trim() || goal.slice(0, 40) || "编排运行",
      goal,
      status: input.autoStart === false ? "planning" : "running",
      tasks: input.tasks.map((t) => ({
        ...t,
        status: "pending",
        artifacts: [],
        result: null,
        failureCount: 0,
        dispatches: [],
        worktreePath: null,
        reviewRound: 0,
        estTokens: estimateTokens(t.spec),
      })),
      gates: [],
      budgetUsd: input.budgetUsd ?? null,
      spentUsd: 0,
      concurrency: input.concurrency ?? settings.concurrency ?? 4,
      worktreePolicy: input.worktreePolicy ?? settings.defaultWorktreePolicy ?? "auto",
      heartbeat: {},
      templateId: input.templateId ?? null,
      createdAt: now,
      updatedAt: now,
    });
    this.runs.set(run.id, run);
    this.persist();
    this.emit({ kind: "run.updated", run });
    if (run.status === "running") this.tick(run.id);
    return { run };
  }

  /** 就地修订处于 planning 态的 run（保留同一 runId 与画布位置，避免反复建废弃画布）。 */
  replacePlanningRun(
    runId: string,
    input: { goal: string; title?: string; tasks: TaskSpecInput[] },
  ): { run: OrchestrationRun } | { error: string } {
    const run = this.runs.get(runId);
    if (!run) return { error: `run not found: ${runId}` };
    if (run.status !== "planning") return { error: `run ${runId} is ${run.status} — 仅规划中的画布可以就地修订` };
    const errors = validateTaskGraph(input.tasks);
    if (errors.length > 0) return { error: errors.join(";\n") };
    const goal = input.goal.trim();
    const nextTasks = input.tasks.map((t) =>
      TaskNodeSchema.parse({
        ...t,
        status: "pending",
        artifacts: [],
        result: null,
        failureCount: 0,
        dispatches: [],
        worktreePath: null,
        reviewRound: 0,
        estTokens: estimateTokens(t.spec),
      }),
    );
    run.goal = goal;
    run.title = input.title?.trim() || goal.slice(0, 40) || run.title;
    run.tasks = nextTasks;
    this.touch(run);
    return { run };
  }

  /** 规划态 run 级配置编辑（工作区隔离策略 / 目标 / 标题）。 */
  updateRun(
    runId: string,
    patch: { worktreePolicy?: WorktreePolicy; goal?: string; title?: string },
  ): { run?: OrchestrationRun; error?: string } {
    const run = this.runs.get(runId);
    if (!run) return { error: `run not found: ${runId}` };
    if (patch.worktreePolicy !== undefined) {
      if (run.status !== "planning") {
        return { error: `run ${runId} is ${run.status} — 仅规划中可切换工作区隔离策略` };
      }
      run.worktreePolicy = patch.worktreePolicy;
    }
    if (patch.goal !== undefined) {
      run.goal = patch.goal.trim();
      if (!patch.title && run.goal) run.title = run.goal.slice(0, 40);
    }
    if (patch.title !== undefined && patch.title.trim()) {
      run.title = patch.title.trim();
    }
    this.touch(run);
    return { run };
  }

  /* ── 调度器 ── */

  /** 波次派发：每一波 ready 任务全部派出（依赖关系本身就是波次边界）。 */
  private tick(runId: string): void {
    const run = this.runs.get(runId);
    if (!run || run.status !== "running") return;
    for (const task of readyTasks(run)) {
      task.status = "dispatched";
      void this.dispatchTask(run, task);
    }
    this.touch(run);
  }

  private async dispatchTask(run: OrchestrationRun, task: TaskNode): Promise<void> {
    const dispatchId = uid("disp_");
    const entry = { dispatchId, workerSessionId: "", injectedAt: Date.now() };
    task.dispatches.push(entry);

    const res = await dispatchAgentTask(run, task, dispatchId, (workerSessionId) => {
      entry.workerSessionId = workerSessionId;
      this.workers.set(workerSessionId, {
        runId: run.id,
        taskId: task.id,
        dispatchId,
        filesModified: new Set(),
        lastCostUsd: 0,
        lastTokens: 0,
        textByMessageId: new Map(),
        messageOrder: [],
        lastError: null,
      });
      task.status = "running";
      run.heartbeat[workerSessionId] = Date.now();
      this.touch(run);
    });

    if (!res.ok) {
      if (res.workerSessionId) this.workers.delete(res.workerSessionId);
      // 若同步 turn.done 已经将本派发收敛为终态，不再二次失败。
      if (task.status === "dispatched" || task.status === "running") {
        this.failTask(run, task, `派发失败:${res.error ?? "unknown"}`);
        this.checkRunCompletion(run);
        this.touch(run);
        this.tick(run.id);
      }
      return;
    }
    // sendTurn 成功返回时同步一次（可能带回新物化的 worktreePath）；
    // 不回写 task.status，避免覆盖已被同步 turn.done 收敛的终态。
    this.touch(run);
  }

  /* ── worker 生命周期映射（完成权威） ── */

  private handleRuntimeEvent(e: RuntimeEvent): void {
    const ref = this.workers.get(e.sessionId);
    if (!ref) return;
    const run = this.runs.get(ref.runId);
    if (run) run.heartbeat[e.sessionId] = Date.now();

    switch (e.type) {
      case "text.delta": {
        const prev = ref.textByMessageId.get(e.messageId);
        if (prev === undefined) {
          ref.messageOrder.push(e.messageId);
          ref.textByMessageId.set(e.messageId, e.text);
        } else {
          ref.textByMessageId.set(e.messageId, prev + e.text);
        }
        return;
      }
      case "error": {
        if (e.message) ref.lastError = e.message;
        return;
      }
      case "token-usage.updated": {
        if (!run) return;
        if (ref.lastTokens === e.snapshot.totalProcessedTokens && ref.lastCostUsd === (e.snapshot.costUsd ?? 0)) return;
        ref.lastTokens = e.snapshot.totalProcessedTokens;
        ref.lastCostUsd = e.snapshot.costUsd ?? 0;
        const task = run.tasks.find((t) => t.id === ref.taskId);
        if (task) {
          const prevCost = task.result?.usage?.costUsd ?? 0;
          const dCost = Math.max(0, ref.lastCostUsd - prevCost);
          task.result = TaskResultSchema.parse({
            ...(task.result ?? {}),
            usage: { inputTokens: ref.lastTokens, outputTokens: e.snapshot.outputTokens, costUsd: ref.lastCostUsd },
          });
          run.spentUsd = Math.round((run.spentUsd + dCost) * 1e6) / 1e6;
          this.emit({ kind: "run.updated", run });
        }
        return;
      }
      case "turn.files": {
        for (const f of e.files) ref.filesModified.add(f.filePath);
        return;
      }
      case "turn.done": {
        if (!run) return;
        const task = run.tasks.find((t) => t.id === ref.taskId);
        if (!task || (task.status !== "running" && task.status !== "dispatched")) return;
        const success = e.reason === "end_turn" || e.reason === "tool_use";
        const summary = success
          ? extractWorkerMemorySummary(ref) || extractWorkerSummaryFromDb(e.sessionId)
          : ref.lastError || `回合结束原因:${e.reason}`;
        this.finishDispatch(run, task, ref.dispatchId, success, {
          summary,
          filesModified: [...ref.filesModified],
          usage: task.result?.usage,
        });
        return;
      }
      default:
        return;
    }
  }

  /** 派发收敛（完成权威的唯一出口）：成功 → 审查回路/收尾；失败 → 重试梯/熔断。 */
  private finishDispatch(
    run: OrchestrationRun,
    task: TaskNode,
    dispatchId: string,
    success: boolean,
    extra: {
      summary?: string;
      filesModified?: string[];
      usage?: TaskResult["usage"];
    },
  ): void {
    const entry = task.dispatches.find((d) => d.dispatchId === dispatchId) ?? task.dispatches[task.dispatches.length - 1];
    if (entry) {
      entry.endedAt = Date.now();
      entry.outcome = success ? "done" : "failed";
      if (entry.workerSessionId) {
        this.workers.delete(entry.workerSessionId);
        // Release the worker's RUNTIME (not its DB row): every dispatch
        // creates a fresh session, so nothing reuses this one's turn handle,
        // adapter, file snapshot or bridge. Without this the main process
        // kept one SessionRuntime + the last turn's object graph per worker
        // for the whole app lifetime — a run with 30 tasks left 30 idle
        // runtimes behind. The session ROW stays, so the transcript is still
        // viewable.
        try {
          runtimeManager.dispose(entry.workerSessionId);
        } catch {
          /* already gone */
        }
      }
    }
    if (success) {
      task.status = "completed";
      task.result = TaskResultSchema.parse({
        ...(task.result ?? {}),
        summary: extra.summary ?? task.result?.summary,
        filesModified: extra.filesModified ?? task.result?.filesModified ?? [],
        usage: extra.usage ?? task.result?.usage,
      });
      task.artifacts = [...new Set([...task.artifacts, ...(extra.filesModified ?? [])])];
      this.emit({
        kind: "worker_done",
        payload: {
          runId: run.id,
          taskId: task.id,
          dispatchId,
          coordinatorSessionId: run.parentSessionId,
          status: "done",
          summary: extra.summary ?? "",
          filesModified: extra.filesModified ?? [],
          reportPath: task.result?.reportPath,
        },
      });
      this.afterTaskCompleted(run, task);
    } else {
      task.result = TaskResultSchema.parse({ ...(task.result ?? {}), summary: extra.summary ?? task.result?.summary });
      this.failTask(run, task, extra.summary ?? "unknown failure");
    }
    this.checkRunCompletion(run);
    this.touch(run);
    this.tick(run.id);
  }

  /** 失败收敛：自动重试直至达到熔断阈值 → blocked + escalation gate。 */
  private failTask(run: OrchestrationRun, task: TaskNode, reason: string): void {
    task.failureCount += 1;
    const entry = task.dispatches[task.dispatches.length - 1];
    if (entry) {
      entry.endedAt = Date.now();
      entry.outcome = "failed";
    }
    if (entry) {
      this.emit({
        kind: "worker_done",
        payload: {
          runId: run.id,
          taskId: task.id,
          dispatchId: entry.dispatchId,
          coordinatorSessionId: run.parentSessionId,
          status: "failed",
          summary: reason,
          filesModified: [],
        },
      });
    }
    if (task.failureCount < BREAKER_LIMIT) {
      task.status = "pending";
      log.warn(`orch task ${run.id}/${task.id} failed (${task.failureCount}/${BREAKER_LIMIT}): ${reason} — requeueing`);
      return;
    }
    task.status = "blocked";
    const gate: Gate = {
      id: uid("gate_"),
      taskId: task.id,
      kind: "escalation",
      question: `任务 ${task.id} 连续失败 ${task.failureCount} 次：${reason.slice(0, 300)}（可在右侧面板调整模型/简报后点击重试）`,
      options: ["重试", "放弃该任务"],
      status: "open",
      createdAt: Date.now(),
    };
    run.gates.push(gate);
    this.emit({ kind: "gate.created", runId: run.id, gate });
    log.warn(`orch task ${run.id}/${task.id} breaker tripped — blocked, escalation gate ${gate.id}`);
  }

  /** 任务成功后的编排语义：审查打回回路 + 竞争组收口。 */
  private afterTaskCompleted(run: OrchestrationRun, task: TaskNode): void {
    if (task.reviewOf) {
      const verdict = parseVerdict(task.result?.summary ?? "");
      task.result = TaskResultSchema.parse({ ...(task.result ?? {}), verdict });
      const target = run.tasks.find((t) => t.id === task.reviewOf);
      if (target && verdict !== "pass") {
        const round = (target.reviewRound ?? 0) + 1;
        target.reviewRound = round;
        if (round > run.reviewLoopLimit) {
          target.status = "blocked";
          const gate: Gate = {
            id: uid("gate_"),
            taskId: target.id,
            kind: "escalation",
            question: `审查打回超过 ${run.reviewLoopLimit} 轮，任务 ${target.id} 升级人工处理。`,
            options: ["重试", "放弃该任务"],
            status: "open",
            createdAt: Date.now(),
          };
          run.gates.push(gate);
          this.emit({ kind: "gate.created", runId: run.id, gate });
          return;
        }
        target.status = "pending";
        target.spec = `${target.spec}\n\n【第 ${round} 轮审查打回,需修复】\n${(task.result?.summary ?? "").slice(0, 2000)}`;
        log.info(`orch review loop: task ${target.id} sent back (round ${round})`);
      }
      return;
    }
    if (task.variantGroup) {
      const group = run.tasks.filter((t) => t.variantGroup === task.variantGroup);
      if (group.every((t) => t.status === "completed" || t.status === "superseded" || t.status === "canceled")) {
        const candidates = group.filter((t) => t.status === "completed");
        if (candidates.length > 1) {
          const gate: Gate = {
            id: uid("gate_"),
            taskId: null,
            kind: "review_pick",
            question: `多方案竞争完成(${group.length} 个方案),选择胜出方案:`,
            options: candidates.map((c) => c.id),
            status: "open",
            createdAt: Date.now(),
          };
          run.gates.push(gate);
          this.emit({ kind: "gate.created", runId: run.id, gate });
        }
      }
    }
  }

  private checkRunCompletion(run: OrchestrationRun): void {
    if (run.status !== "running") return;
    if (!runSettled(run)) return;
    if (run.gates.some((g) => g.status === "open")) {
      run.status = "paused";
      return;
    }
    run.status = run.tasks.some((t) => t.status === "failed" || t.status === "blocked") ? "failed" : "completed";
    log.info(`orch run ${run.id} ${run.status}`);
    if (run.status === "completed") void this.scheduleSynthesis(run);
  }

  /* ── 结果整理：run 完成后向协调者会话发一轮汇总回合 ── */

  private async scheduleSynthesis(run: OrchestrationRun, retry = 0): Promise<void> {
    if (run.synthesizedAt) return;
    const coordinator = SessionRepo.get(run.parentSessionId);
    if (!coordinator) return;
    if (runtimeManager.runningSessionIds().includes(run.parentSessionId)) {
      if (retry >= 1) {
        log.warn(`orch run ${run.id}: synthesis skipped — coordinator busy`);
        return;
      }
      setTimeout(() => void this.scheduleSynthesis(run, retry + 1), 60_000);
      return;
    }
    run.synthesizedAt = Date.now();
    const titleOf = (t: TaskNode) => t.spec.split("\n")[0]?.trim().slice(0, 40) || t.id;
    const lines = run.tasks.map((t) => {
      const summary = t.result?.summary?.trim() || "(无结果摘要)";
      const files = [...new Set([...(t.result?.filesModified ?? []), ...t.artifacts])];
      return [
        `- ${t.id} ${titleOf(t)} [${t.status}]`,
        `  结果:${summary}`,
        files.length > 0 ? `  产物:${files.join("、")}` : "",
        t.worktreePath ? `  待合并 worktree:${t.worktreePath}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    });
    const prompt = [
      "你所在的会话刚完成一次编排运行(run)的全部任务。请基于以下各任务产出,",
      "面向用户整理一条最终结果汇总:做了什么、每个任务的关键产出、合并的产物/改动文件、结论与建议下一步。",
      "用中文,条理化,不要复述任务编号以外的过程细节。",
      "",
      `【总体目标】${run.goal || run.title}`,
      "",
      "【各任务产出】",
      ...lines,
    ].join("\n");
    try {
      const project = ProjectRepo.get(run.projectId);
      if (!project) throw new Error(`project not found: ${run.projectId}`);
      SessionRepo.updateStatus(coordinator.id, "running");
      const cwd = await resolveSessionCwd(coordinator, project);
      runtimeManager.bindSession(coordinator);
      await runtimeManager.sendTurn(coordinator, {
        prompt,
        cwd,
      });
      this.touch(run);
      log.info(`orch run ${run.id}: synthesis turn dispatched to coordinator ${coordinator.id}`);
    } catch (err) {
      log.warn(`orch run ${run.id}: synthesis failed — ${(err as Error).message}`);
    }
  }

  private touch(run: OrchestrationRun): void {
    run.updatedAt = Date.now();
    this.persist();
    this.emit({ kind: "run.updated", run });
  }

  /* ── 控制面（IPC） ── */

  runControl(
    runId: string,
    action: "start" | "pause" | "resume" | "cancel" | "delete" | "restart",
  ): { run?: OrchestrationRun; error?: string } {
    const run = this.runs.get(runId);
    if (!run) return { error: `run not found: ${runId}` };
    switch (action) {
      case "start":
        if (run.status === "planning") {
          run.status = "running";
          this.tick(run.id);
        }
        break;
      case "restart": {
        if (run.status !== "completed" && run.status !== "canceled" && run.status !== "failed") break;
        for (const t of run.tasks) {
          const entry = t.dispatches[t.dispatches.length - 1];
          if (entry?.workerSessionId && (t.status === "running" || t.status === "dispatched")) {
            runtimeManager.interrupt(entry.workerSessionId);
            this.workers.delete(entry.workerSessionId);
          }
          t.status = "pending";
          t.result = null;
          t.failureCount = 0;
          t.dispatches = [];
          t.worktreePath = null;
          t.reviewRound = 0;
          t.artifacts = [];
        }
        run.gates = run.gates.filter((g) => g.status !== "open");
        run.synthesizedAt = null;
        run.status = "running";
        this.tick(run.id);
        break;
      }
      case "pause":
        if (run.status === "running") run.status = "paused";
        break;
      case "resume":
        if (run.status === "paused") {
          run.status = "running";
          this.tick(run.id);
        }
        break;
      case "cancel": {
        run.status = "canceled";
        for (const t of run.tasks) {
          if (t.status === "pending" || t.status === "ready" || t.status === "dispatched" || t.status === "running") {
            t.status = "canceled";
            const entry = t.dispatches[t.dispatches.length - 1];
            if (entry?.workerSessionId) {
              runtimeManager.interrupt(entry.workerSessionId);
              entry.outcome = "canceled";
              entry.endedAt = Date.now();
              this.workers.delete(entry.workerSessionId);
            }
          }
        }
        for (const g of run.gates) if (g.status === "open") g.status = "canceled";
        break;
      }
      case "delete": {
        this.runControl(runId, "cancel");
        const parentSessionId = run.parentSessionId;
        for (const t of run.tasks) {
          for (const d of t.dispatches) {
            if (d.workerSessionId) {
              runtimeManager.dispose(d.workerSessionId);
              SessionRepo.delete(d.workerSessionId);
            }
          }
        }
        this.runs.delete(runId);
        this.persist();
        this.emit({ kind: "run.deleted", runId, parentSessionId });
        return {};
      }
    }
    if (this.runs.has(runId)) {
      this.checkRunCompletion(run);
      this.touch(run);
    }
    return { run: this.runs.get(runId) };
  }

  /** 所有权卫生：协调者会话删除时联动中断并清理其全部 run 与 worker 子会话。 */
  disposeByCoordinator(parentSessionId: string): void {
    const owned = [...this.runs.values()].filter((r) => r.parentSessionId === parentSessionId);
    for (const r of owned) {
      this.runControl(r.id, "delete");
    }
  }

  /** 所有权卫生：项目删除时联动清理该项目下全部编排 run 与 worker 子会话。 */
  disposeByProject(projectId: string): void {
    const owned = [...this.runs.values()].filter((r) => r.projectId === projectId);
    for (const r of owned) {
      this.runControl(r.id, "delete");
    }
  }

  taskControl(
    runId: string,
    taskId: string,
    action: "pause" | "resume" | "retry" | "cancel" | "rerun" | "markCompleted",
  ): { run?: OrchestrationRun; error?: string } {
    const run = this.runs.get(runId);
    if (!run) return { error: `run not found: ${runId}` };
    const task = run.tasks.find((t) => t.id === taskId);
    if (!task) return { error: `task not found: ${taskId}` };
    switch (action) {
      case "pause":
        if (task.status === "pending" || task.status === "ready") task.status = "paused";
        else if (task.status === "running" || task.status === "dispatched") {
          const entry = task.dispatches[task.dispatches.length - 1];
          if (entry?.workerSessionId) {
            runtimeManager.interrupt(entry.workerSessionId);
            this.workers.delete(entry.workerSessionId);
          }
          task.status = "paused";
        }
        break;
      case "resume":
        if (task.status === "paused") {
          task.status = "pending";
          this.tick(run.id);
        }
        break;
      case "retry":
      case "rerun": {
        const startedDownstream = downstreamTasks(run.tasks, taskId).filter(
          (t) => t.status !== "pending" && t.status !== "ready" && t.status !== "canceled",
        );
        if (startedDownstream.length > 0) {
          return {
            error: `下游任务已开始(${startedDownstream.map((x) => x.id).join("、")}),${taskId} 不能重跑;请先重跑/取消下游任务,或用画布右上角「重新运行」整体重置`,
          };
        }
        task.status = "pending";
        task.failureCount = 0;
        if (run.status === "canceled" || run.status === "completed" || run.status === "failed") {
          run.status = "running";
        }
        this.tick(run.id);
        break;
      }
      case "cancel":
        if (task.status === "running" || task.status === "dispatched") {
          const entry = task.dispatches[task.dispatches.length - 1];
          if (entry?.workerSessionId) {
            runtimeManager.interrupt(entry.workerSessionId);
            entry.outcome = "canceled";
            entry.endedAt = Date.now();
            this.workers.delete(entry.workerSessionId);
          }
        }
        task.status = "canceled";
        break;
      case "markCompleted":
        task.status = "completed";
        if (!task.result) task.result = { filesModified: [] };
        break;
    }
    this.checkRunCompletion(run);
    this.touch(run);
    return { run };
  }

  /** 画布节点配置编辑（原子校验：不合法则绝不修改内存 run.tasks）。 */
  updateTask(
    runId: string,
    taskId: string,
    patch: {
      spec?: string;
      deps?: string[];
      customModelId?: string | null;
      providerId?: string | null;
      model?: string | null;
      effort?: string | null;
      permissionMode?: string | null;
    },
  ): { run?: OrchestrationRun; error?: string } {
    const run = this.runs.get(runId);
    if (!run) return { error: `run not found: ${runId}` };
    const idx = run.tasks.findIndex((t) => t.id === taskId);
    if (idx < 0) return { error: `task not found: ${taskId}` };
    const task = run.tasks[idx]!;
    if (
      task.status !== "pending" &&
      task.status !== "blocked" &&
      task.status !== "canceled" &&
      task.status !== "paused" &&
      task.status !== "failed"
    ) {
      return { error: `task ${taskId} is ${task.status} — 只有未在运行的任务可以编辑` };
    }
    const candidate: TaskNode = {
      ...task,
      ...(patch.spec !== undefined ? { spec: patch.spec } : {}),
      ...(patch.deps !== undefined ? { deps: [...patch.deps] } : {}),
      ...(patch.customModelId !== undefined ? { customModelId: patch.customModelId } : {}),
      ...(patch.providerId !== undefined ? { providerId: patch.providerId } : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
    };
    const nextTasks = run.tasks.map((t, i) => (i === idx ? candidate : t));
    const errors = validateTaskGraph(nextTasks);
    if (errors.length > 0) {
      return { error: errors.join(";\n") };
    }
    run.tasks = nextTasks;
    this.touch(run);
    return { run };
  }

  /** 画布移除任务（仅 pending；原子校验，失败不修改内存）。 */
  removeTask(runId: string, taskId: string): { run?: OrchestrationRun; error?: string } {
    const run = this.runs.get(runId);
    if (!run) return { error: `run not found: ${runId}` };
    const task = run.tasks.find((t) => t.id === taskId);
    if (!task) return { error: `task not found: ${taskId}` };
    if (task.status !== "pending") return { error: `task ${taskId} is ${task.status} — 只有待运行的任务可以删除` };
    const nextTasks = run.tasks
      .filter((t) => t.id !== taskId)
      .map((t) => ({ ...t, deps: t.deps.filter((d) => d !== taskId) }));
    const errors = validateTaskGraph(nextTasks);
    if (errors.length > 0) return { error: errors.join(";\n") };
    run.tasks = nextTasks;
    this.touch(run);
    return { run };
  }

  resolveGate(runId: string, gateId: string, resolution: string): { run?: OrchestrationRun; error?: string } {
    const run = this.runs.get(runId);
    if (!run) return { error: `run not found: ${runId}` };
    const gate = run.gates.find((g) => g.id === gateId);
    if (!gate) return { error: `gate not found: ${gateId}` };
    if (gate.status !== "open") return { error: "gate already resolved" };
    gate.status = "resolved";
    gate.resolution = resolution;
    gate.resolvedAt = Date.now();
    this.emit({ kind: "gate.resolved", runId, gateId, resolution });

    if (gate.kind === "review_pick") {
      for (const t of run.tasks) {
        if (t.variantGroup && t.status === "completed" && t.id !== resolution) t.status = "superseded";
      }
    } else if (gate.kind === "budget") {
      if (resolution === "继续运行") {
        run.status = "running";
        this.tick(run.id);
      } else {
        this.runControl(runId, "cancel");
      }
    } else if (gate.kind === "escalation" && gate.taskId) {
      if (resolution === "重试" || resolution === "继续重试") {
        this.taskControl(runId, gate.taskId, "retry");
      } else {
        this.taskControl(runId, gate.taskId, "cancel");
      }
    }
    this.checkRunCompletion(run);
    this.touch(run);
    return { run: this.runs.get(runId) ?? run };
  }

  /** worktree merge-back（合并仲裁入口）。 */
  async mergeTask(runId: string, taskId: string): Promise<{ ok: boolean; error?: string }> {
    const run = this.runs.get(runId);
    if (!run) return { ok: false, error: `run not found: ${runId}` };
    const task = run.tasks.find((t) => t.id === taskId);
    if (!task?.worktreePath) return { ok: false, error: "task has no worktree" };
    const project = ProjectRepo.get(run.projectId);
    if (!project) return { ok: false, error: "project not found" };
    const res = await mergeBackWorktree(project.path, task.worktreePath, {
      message: `mcode orchestration: ${run.title} / ${task.id}`,
    });
    if (!res.ok) return { ok: false, error: res.error };
    task.worktreePath = null;
    this.touch(run);
    return { ok: true };
  }

  /** 任务骨架附加到运行中的 run（画布「＋ 任务」）。 */
  addTasks(runId: string, tasks: TaskSpecInput[]): { run?: OrchestrationRun; error?: string } {
    const run = this.runs.get(runId);
    if (!run) return { error: `run not found: ${runId}` };
    const existing = new Set(run.tasks.map((t) => t.id));
    const fresh = tasks.filter((t) => !existing.has(t.id));
    if (fresh.length === 0) return { error: "no new tasks (ids already exist)" };
    const errors = validateTaskGraph([...run.tasks, ...fresh]);
    if (errors.length > 0) return { error: errors.join(";\n") };
    run.tasks.push(
      ...fresh.map((t) => ({
        ...t,
        status: "pending" as const,
        artifacts: [],
        result: null,
        failureCount: 0,
        dispatches: [],
        worktreePath: null,
        reviewRound: 0,
        estTokens: estimateTokens(t.spec),
      })),
    );
    this.touch(run);
    this.tick(run.id);
    return { run };
  }

  /* ── 断点续跑（boot reconcile） ── */

  private reconcileOnBoot(): void {
    for (const run of this.runs.values()) {
      if (run.status !== "running" && run.status !== "paused") continue;
      let dirty = false;
      for (const task of run.tasks) {
        if (task.status !== "dispatched" && task.status !== "running") continue;
        const entry = task.dispatches[task.dispatches.length - 1];
        const worker = entry?.workerSessionId ? SessionRepo.get(entry.workerSessionId) : undefined;
        if (!worker) {
          this.failTask(run, task, "应用重启导致 worker 中断");
          dirty = true;
          continue;
        }
        const runtimeAlive = runtimeManager.runningSessionIds().includes(worker.id);
        if (runtimeAlive || worker.status === "running") {
          this.failTask(run, task, "应用重启导致 worker 中断");
          dirty = true;
          continue;
        }
        if (worker.status === "done" || worker.status === "interrupted" || worker.status === "idle") {
          task.status = "completed";
          const files = worker.turnFiles?.map((f) => f.filePath) ?? [];
          task.result = {
            summary: extractWorkerSummaryFromDb(worker.id) || "(worker 已完成,摘要不可用)",
            filesModified: files,
            usage: undefined,
          };
          task.artifacts = [...new Set([...task.artifacts, ...files])];
          if (entry) {
            entry.outcome = "done";
            entry.endedAt = worker.updatedAt;
          }
          dirty = true;
        } else {
          this.failTask(run, task, `worker 会话状态异常:${worker.status}`);
          dirty = true;
        }
      }
      if (dirty) {
        this.checkRunCompletion(run);
        this.touch(run);
        this.tick(run.id);
      }
    }
  }

  /** worker 会话行查询（面板打开 transcript 用）。 */
  workerSession(sessionId: string): Session | null {
    return SessionRepo.get(sessionId) ?? null;
  }

  disposeAll(): void {
    for (const run of this.runs.values()) {
      for (const t of run.tasks) {
        for (const d of t.dispatches) {
          if (d.workerSessionId) runtimeManager.interrupt(d.workerSessionId);
        }
      }
    }
    this.workers.clear();
    this.detachObserver?.();
    this.detachObserver = null;
    this.started = false;
  }
}

/* ── 模块级单例 + 推送 + 摘要提取 ── */

function pushEvent(event: OrchestratorEvent): void {
  sendToRenderer(IPC.ORCH_EVENT, { channel: IPC.ORCH_EVENT, event });
}

/** 从主进程实时捕获的 text.delta 缓冲中提取最后一条非空回复（权威，零时序竞争）。 */
function extractWorkerMemorySummary(ref: WorkerRef): string {
  for (let i = ref.messageOrder.length - 1; i >= 0; i--) {
    const mid = ref.messageOrder[i]!;
    const text = ref.textByMessageId.get(mid)?.trim();
    if (text) return text.slice(0, MAX_SUMMARY_CHARS);
  }
  return "";
}

/** 兜底：从 worker 会话持久化消息中逆序提取最后一条非空 assistant 文本。 */
function extractWorkerSummaryFromDb(sessionId: string): string {
  try {
    const page = MessageRepo.listBySession(sessionId, { limit: 20 });
    for (let i = page.messages.length - 1; i >= 0; i--) {
      const m = page.messages[i];
      if (!m || m.role !== "assistant") continue;
      const text = extractTextBlocks(m.content).trim();
      if (text) return text.slice(0, MAX_SUMMARY_CHARS);
    }
    return "";
  } catch {
    return "";
  }
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && "kind" in b) {
      const block = b as { kind: string; text?: unknown };
      if (block.kind === "text" && typeof block.text === "string") parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/** 解析审查结论行（VERDICT: pass / changes_requested / fail）。 */
function parseVerdict(summary: string): "pass" | "fail" | "changes_requested" {
  const m = summary.match(/VERDICT:\s*(pass|changes_requested|fail)/i);
  if (!m) return "pass";
  const v = m[1]!.toLowerCase();
  return v === "changes_requested" ? "changes_requested" : v === "fail" ? "fail" : "pass";
}

export const orchestrator = new OrchestratorService();
