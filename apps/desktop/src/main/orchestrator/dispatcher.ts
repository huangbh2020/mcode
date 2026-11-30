/**
 * 派发器：把一个 ready 任务变成一个正在运行的 worker 子会话。
 *
 * - 结构化子会话（kind='orch-worker'，记 parentSessionId，orch_meta 列携带
 *   完成权威凭证），复用 Session 持久化/resume/usage/transcript；跨 provider
 *   由 providerRegistry 直接达成。
 * - worker 对编排协议零感知：完成由 OrchestratorService 从结构化事件
 *   （text.delta / error / turn.done / turn.files / token-usage）推导。
 * - 单一 dispatchId 由调用方传入，并在 sendTurn 之前通过 onSessionReady
 *   完成 worker 注册，彻底消除“启动即失败”竞态死锁。
 */
import type { DispatchContext, OrchestrationRun, TaskNode } from "@contracts/orchestration";
import { ProjectRepo, SessionRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { createOrReuseSession } from "@main/lib/sessionStart.js";
import { resolveSessionCwd } from "@main/lib/sessionCwd.js";
import { decideWorktree } from "./worktreePlanner.js";
import { estimateTokens } from "./taskStore.js";
import { log } from "@main/lib/logger.js";

const MAX_UPSTREAM_SUMMARY_CHARS = 1500;

export interface DispatchOutcome {
  ok: boolean;
  error?: string;
  workerSessionId?: string;
  dispatchId: string;
}

export interface UpstreamContextItem {
  id: string;
  title: string;
  summary: string;
  files: string[];
  worktreePath: string | null;
}

function taskTitleOf(task: TaskNode): string {
  return task.spec.split("\n")[0]?.trim().slice(0, 60) || task.id;
}

/** 上游产物的 blackboard 收集：直接依赖的已完成任务的结论摘要 + 改动文件 + worktree 路径。 */
export function collectUpstreamContext(run: OrchestrationRun, task: TaskNode): UpstreamContextItem[] {
  const byId = new Map(run.tasks.map((t) => [t.id, t]));
  const items: UpstreamContextItem[] = [];
  for (const depId of task.deps) {
    const dep = byId.get(depId);
    if (!dep || dep.status !== "completed") continue;
    const files = [...new Set([...dep.artifacts, ...(dep.result?.filesModified ?? [])])];
    const rawSummary = dep.result?.summary?.trim() ?? "";
    const summary =
      rawSummary.length > MAX_UPSTREAM_SUMMARY_CHARS
        ? `${rawSummary.slice(0, MAX_UPSTREAM_SUMMARY_CHARS)}…`
        : rawSummary;
    items.push({
      id: dep.id,
      title: taskTitleOf(dep),
      summary,
      files,
      worktreePath: dep.worktreePath,
    });
  }
  return items;
}

/** worker 简报模板：目标/约束/上游结论与产物/验收标准（blackboard 模式 ——
 *  节点间只传任务简报 + 上游摘要与产物路径，不传完整对话）。 */
export function buildWorkerPrompt(
  run: OrchestrationRun,
  task: TaskNode,
  upstream: UpstreamContextItem[],
): string {
  const sections: string[] = [];
  sections.push("你是 Mcode 编排系统的一个 worker agent。");
  sections.push(
    [
      "【总体目标】",
      run.goal || "(未填写)",
      "",
      "【你的任务简报】",
      task.spec,
    ].join("\n"),
  );
  if (upstream.length > 0) {
    const lines = ["【上游任务产出(blackboard)】"];
    for (const u of upstream) {
      lines.push(`### ${u.id} · ${u.title}`);
      if (u.summary) lines.push(`结论摘要:\n${u.summary}`);
      if (u.files.length > 0) {
        lines.push(`产出/改动文件:\n${u.files.map((f) => `- ${f}`).join("\n")}`);
      }
      if (u.worktreePath) {
        lines.push(`所在 worktree: ${u.worktreePath}`);
      }
    }
    sections.push(lines.join("\n"));
  }
  if (task.reviewOf) {
    const target = run.tasks.find((t) => t.id === task.reviewOf);
    if (target) {
      sections.push(
        [
          "【审查目标】",
          `你在审查任务 ${target.id}（${taskTitleOf(target)}）的产出。`,
          target.worktreePath ? `实现发生在 worktree: ${target.worktreePath}（请与主检出比对差异）` : "",
          target.result?.summary?.trim()
            ? `实现者摘要:\n${target.result.summary.trim().slice(0, MAX_UPSTREAM_SUMMARY_CHARS)}`
            : "",
          target.result?.filesModified?.length
            ? `改动文件:\n${target.result.filesModified.map((f) => `- ${f}`).join("\n")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n"),
      );
    }
  }
  sections.push(
    [
      "【工作纪律】",
      "- 只做简报内的事；产物写到简报指定的路径。",
      "- 遇到阻塞才提问(AskUserQuestion)；能自己查证的不要问。",
      task.reviewOf
        ? "- 你是审查者：只读不改。最后一行必须输出 `VERDICT: pass` 或 `VERDICT: changes_requested`。"
        : "- 结束时输出一段清晰简短的最终总结：做了什么、改了/产出哪些文件、关键结论或接口约定、如何验证。",
    ].join("\n"),
  );
  return sections.filter(Boolean).join("\n\n");
}

/** 派发一个 agent 任务：创建 worker 子会话，先通知调用方注册监听，再发送首轮简报。 */
export async function dispatchAgentTask(
  run: OrchestrationRun,
  task: TaskNode,
  dispatchId: string,
  onSessionReady?: (workerSessionId: string) => void,
): Promise<DispatchOutcome> {
  const project = ProjectRepo.get(run.projectId);
  if (!project) return { ok: false, dispatchId, error: `project not found: ${run.projectId}` };

  // 「跟随会话默认」= 继承协调者会话的执行配置（厂商/模型/网关/级别）。
  const coordinator = SessionRepo.get(run.parentSessionId);
  const wt = decideWorktree(run, task);
  const ctx: DispatchContext = {
    runId: run.id,
    taskId: task.id,
    dispatchId,
    coordinatorSessionId: run.parentSessionId,
  };
  const prompt = buildWorkerPrompt(run, task, collectUpstreamContext(run, task));

  const { session } = createOrReuseSession(
    {
      projectId: run.projectId,
      title: `${task.spec.slice(0, 30)}${task.spec.length > 30 ? "…" : ""}`.replace(/\s+/g, " "),
      providerId: task.providerId ?? coordinator?.providerId,
      model: task.model ?? coordinator?.model,
      effort: task.effort ?? coordinator?.effort ?? "default",
      permissionMode: task.permissionMode ?? coordinator?.permissionMode ?? "default",
      customModelId: task.customModelId ?? coordinator?.customModelId ?? undefined,
      kind: "orch-worker",
      parentSessionId: run.parentSessionId,
      orchMeta: ctx,
      ...(task.worktreePath
        ? { envMode: "worktree" as const, worktreePath: task.worktreePath }
        : wt.envMode === "worktree"
          ? { envMode: "worktree" as const, wtStyle: wt.wtStyle }
          : {}),
    },
    "desktop",
  );

  // 关键：在 sendTurn 之前先回调注册 worker 监听，防止 provider 在 startTurn
  // 返回前同步发出 error + turn.done（如 CLI 未安装/未登录）时事件被丢弃导致卡死。
  onSessionReady?.(session.id);

  try {
    SessionRepo.updateStatus(session.id, "running");
    const cwd = await resolveSessionCwd(session, project);
    const fresh = SessionRepo.get(session.id) ?? session;
    task.worktreePath = fresh.worktreePath ?? null;
    runtimeManager.bindSession(fresh);
    await runtimeManager.sendTurn(fresh, { prompt, cwd });
    log.info(`orch dispatch: run ${run.id} task ${task.id} -> worker ${fresh.id} (${dispatchId})`);
    return { ok: true, dispatchId, workerSessionId: fresh.id };
  } catch (err) {
    const message = (err as Error).message;
    log.warn(`orch dispatch failed: run ${run.id} task ${task.id}: ${message}`);
    return { ok: false, dispatchId, workerSessionId: session.id, error: message };
  }
}

export { estimateTokens };
