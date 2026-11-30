/**
 * worktree 决策表。
 *
 * 规则：
 *  - 审查节点（reviewOf 非空）不越权：始终在本地主检出上只读审查；
 *  - 非 git 仓库项目：自动退化为本地，不硬失败；
 *  - 打回重做的实现节点（已有 worktreePath）：继续绑定同一 worktree；
 *  - run.worktreePolicy = always_new  → 独立 branch worktree；
 *  - run.worktreePolicy = active_only → 共享本地检出；
 *  - run.worktreePolicy = auto（默认）→ git 仓库且存在可并行非审查任务时
 *    自动开启独立 branch worktree（防并发写码互踩），单任务/纯串行留在本地。
 */
import type { OrchestrationRun, TaskNode } from "@contracts/orchestration";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ProjectRepo } from "@main/store/repositories.js";
import { hasParallelTasks } from "./taskStore.js";

export interface WorktreeDecision {
  envMode: "local" | "worktree";
  wtStyle: "detached" | "branch";
}

const LOCAL: WorktreeDecision = { envMode: "local", wtStyle: "detached" };
const NEW_BRANCH: WorktreeDecision = { envMode: "worktree", wtStyle: "branch" };

export function decideWorktree(
  run: OrchestrationRun,
  task: TaskNode,
): WorktreeDecision {
  // 审查者不越权：只读审查留在主检出（简报里带目标任务的 worktree 路径供比对）。
  if (task.reviewOf) return LOCAL;

  // 非 git 仓库项目无法创建 worktree，退化为本地检出。
  if (!projectIsRepo(run.projectId)) return LOCAL;

  // 打回重做的实现节点：沿用既有 worktree。
  if (task.worktreePath) return NEW_BRANCH;

  if (run.worktreePolicy === "always_new") return NEW_BRANCH;
  if (run.worktreePolicy === "active_only") return LOCAL;

  // auto：存在可并行执行的非审查任务 → 独立 worktree 隔离写冲突。
  return hasParallelTasks(run.tasks) ? NEW_BRANCH : LOCAL;
}

/** 项目根是否为 git 仓库（含 .git 目录或 worktree 的 .git 文件）。 */
export function projectIsRepo(projectId: string): boolean {
  const project = ProjectRepo.get(projectId);
  if (!project) return false;
  return existsSync(join(project.path, ".git"));
}
