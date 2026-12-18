/**
 * 编排面板(右栏「编排」tab)—— 双视图。
 *
 * 总览:当前会话(协调者)的 OrchestrationRun 卡片列表(状态/成本/决策门/
 *   任务清单),数据来自 store 的 orchRunsBySession(run.updated 推送保鲜)。
 * 节点详情:画布点节点(store.orchNodeSelection)后进入 —— 「配置」页编辑
 *   spec/agent/模型/依赖(pending 才可改),「运行输出」页看统计/产物/
 *   worker 输出控制台(worker 会话消息桶:prefetch 水合 + 实时事件天然续流)。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { api } from "@renderer/lib/api.js";
import { MessageBlocks } from "@renderer/components/chat/MessageBlocks.js";
import { ModelDropdown } from "@renderer/components/chat/ModelDropdown.js";
import { ProviderDropdown } from "@renderer/components/chat/ProviderDropdown.js";
import { PermissionChip } from "@renderer/components/chat/EffortPermissionControl.js";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import type { ChatMessage } from "@renderer/stores/sessionStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { isElectron } from "@renderer/lib/platform.js";
import { planEdgeDelete, taskEditable } from "@renderer/lib/orchGraph.js";
import type { Gate, OrchestrationRun, TaskNode } from "@contracts/orchestration";
import { CLAUDE_CLI_CONFIG_ID, CLAUDE_CLI_DEFAULT_MODEL, type CustomModelPublic } from "@contracts/customModel";
import {
  coerceEffortValue,
  defaultEffortForLevels,
  resolveEffortLevels,
} from "@renderer/lib/thinkingLevels.js";
import {
  IconArrowLeft,
  IconCheck,
  IconExternalLink,
  IconGitFork,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";

const STATUS_DOT: Record<TaskNode["status"], string> = {
  pending: "bg-content-subtle/50",
  ready: "bg-info/80",
  dispatched: "bg-accent/70",
  running: "bg-accent animate-pulse",
  completed: "bg-success",
  failed: "bg-danger",
  blocked: "bg-warning",
  paused: "bg-content-subtle",
  canceled: "bg-content-subtle/40",
  superseded: "bg-content-subtle/40",
};

const STATUS_TEXT: Record<TaskNode["status"], string> = {
  pending: "text-content-muted",
  ready: "text-info",
  dispatched: "text-accent",
  running: "text-accent",
  completed: "text-success",
  failed: "text-danger",
  blocked: "text-warning",
  paused: "text-content-muted",
  canceled: "text-content-subtle",
  superseded: "text-content-subtle",
};

const RUN_BADGE: Record<OrchestrationRun["status"], string> = {
  planning: "text-content-subtle",
  running: "text-accent",
  paused: "text-warning",
  completed: "text-success",
  failed: "text-danger",
  canceled: "text-content-subtle",
};

/** 执行者标签:节点级 厂商/模型 覆盖(优先展示 provider.displayName 而非裸 id)。 */
function execLabelOf(
  task: TaskNode,
  customModels: CustomModelPublic[],
  providers: ReadonlyArray<{ id: string; displayName: string }>,
  cliDefaultLabel: string,
): string {
  if (task.providerId) {
    if (task.customModelId === CLAUDE_CLI_CONFIG_ID) {
      if (!task.model || task.model === "default") return "Claude CLI";
      const display = task.model === CLAUDE_CLI_DEFAULT_MODEL ? cliDefaultLabel : task.model;
      return `Claude CLI · ${display}`;
    }
    if (task.customModelId) {
      const cfg = customModels.find((c) => c.id === task.customModelId);
      if (cfg) return task.model && task.model !== "default" ? `${cfg.name} · ${task.model}` : cfg.name;
    }
    const displayName = providers.find((p) => p.id === task.providerId)?.displayName ?? task.providerId;
    if (task.model && task.model !== "default") return `${displayName} · ${task.model}`;
    return displayName;
  }
  if (task.profileId) return task.profileId;
  return "";
}

/** 节点展示标题 = spec 首行(与画布节点卡、结果整理同一口径)。 */
function taskTitle(task: TaskNode): string {
  return task.spec.split("\n")[0].trim() || task.id;
}

export function OrchPanel() {
  const { t } = useI18n();
  const sessionId = useSessionStore((s) => s.activeSessionId);
  const runs = useSessionStore((s) => (sessionId ? s.orchRunsBySession[sessionId] : undefined));
  const loadOrchRuns = useSessionStore((s) => s.loadOrchRuns);
  const orchCreateManualRun = useSessionStore((s) => s.orchCreateManualRun);
  const selection = useSessionStore((s) => s.orchNodeSelection);
  // 选中可能来自后台 keep-alive 画布/整理卡 —— 跨会话桶按 id 找 run,
  // 不止看当前会话(找不到 = run 已被清理或 selection 过期 → 回落列表)。
  const runsMap = useSessionStore((s) => s.orchRunsBySession);
  const selectedRun = useMemo(() => {
    if (!selection) return undefined;
    for (const list of Object.values(runsMap)) {
      const hit = list.find((r) => r.id === selection.runId);
      if (hit) return hit;
    }
    return undefined;
  }, [runsMap, selection]);
  const selectedTask =
    selectedRun && selection?.taskId
      ? selectedRun.tasks.find((x) => x.id === selection.taskId)
      : undefined;

  useEffect(() => {
    if (sessionId) void loadOrchRuns(sessionId);
  }, [sessionId, loadOrchRuns, runs === undefined]);

  // 三级视图:节点详情(taskId 非空)→ 连线详情(edge 存在)→ 运行总览
  // (点画布空白/整理卡进入)→ 会话级 runs 列表。切会话时 selection 指向
  // 别的会话的 run 也能命中(跨桶查找),不再静默回落。
  if (selectedRun && selectedTask && selection?.taskId) {
    return (
      <NodeDetail
        key={`${selectedRun.id}:${selectedTask.id}`}
        run={selectedRun}
        task={selectedTask}
      />
    );
  }

  // 连线详情:edge 指向的两端任一已不存在(被删/被重跑清空)→ 回落总览。
  if (selectedRun && selection && !selection.taskId && selection.edge) {
    const up = selectedRun.tasks.find((x) => x.id === selection.edge!.upstream);
    const down = selectedRun.tasks.find((x) => x.id === selection.edge!.downstream);
    if (up && down) {
      return (
        <EdgeDetail
          key={`${selectedRun.id}:${up.id}->${down.id}`}
          run={selectedRun}
          upstream={up}
          downstream={down}
        />
      );
    }
  }

  if (selectedRun && selection && !selection.taskId) {
    return <RunOverview key={selectedRun.id} run={selectedRun} />;
  }

  if (!sessionId || !runs || runs.length === 0) {
    return (
      <EmptyState
        title={t("orch.panel.empty")}
        desc={t("orch.node.overviewEmpty")}
        action={
          sessionId && isElectron ? (
            <button
              type="button"
              onClick={() => void orchCreateManualRun(sessionId)}
              className="mt-3 inline-flex items-center gap-1 rounded-md border border-edge bg-surface px-2.5 py-1 text-[0.75em] font-medium text-content hover:border-accent hover:text-accent"
            >
              <IconPlus size={12} />
              {t("orch.panel.createManual")}
            </button>
          ) : null
        }
      />
    );
  }

  return (
    <div className="h-full overflow-y-auto px-3 py-3" style={{ fontSize: "var(--right-panel-font-size)" }}>
      {isElectron && (
        <div className="mb-3 flex items-center justify-between">
          <span className="text-[0.7143em] font-medium text-content-muted">{t("orch.panel.title")}</span>
          <button
            type="button"
            onClick={() => void orchCreateManualRun(sessionId)}
            className="inline-flex items-center gap-1 rounded-md border border-edge bg-surface px-2 py-0.5 text-[0.686em] text-content-muted hover:border-accent hover:text-accent"
          >
            <IconPlus size={11} />
            {t("orch.panel.createManual")}
          </button>
        </div>
      )}
      <div className="space-y-4">
        {runs.map((run) => (
          <RunCard key={run.id} run={run} />
        ))}
      </div>
    </div>
  );
}

/* ═══════════════════ 连线详情(点画布连线进入,可删除) ═══════════════════ */

function EdgeDetail({ run, upstream, downstream }: { run: OrchestrationRun; upstream: TaskNode; downstream: TaskNode }) {
  const { t } = useI18n();
  const selectOrchNode = useSessionStore((s) => s.selectOrchNode);
  const [error, setError] = useState("");
  const [deleting, setDeleting] = useState(false);
  // 依赖写在下游任务的 deps 里:删除 = 改下游任务 → 下游必须可编辑;
  // 上游只被引用,已完成的上游不影响删除。
  const editable = taskEditable(downstream);
  const backToOverview = () => selectOrchNode(run.id, null);

  const remove = async () => {
    setDeleting(true);
    setError("");
    try {
      const plan = planEdgeDelete(run.tasks, upstream.id, downstream.id);
      for (const m of plan.mutations) {
        await api.orch.updateTask({ runId: run.id, taskId: m.taskId, deps: m.deps });
      }
      // 连线已消失 → 回落运行总览。
      backToOverview();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  const statusChipCls = (s: TaskNode["status"]) =>
    s === "completed" ? "text-accent" : s === "running" || s === "dispatched" ? "text-sky" : "text-content-subtle";

  return (
    <div className="h-full overflow-y-auto px-3 py-3" style={{ fontSize: "var(--right-panel-font-size)" }}>
      {/* 头部:返回总览 + 标题 */}
      <div className="mb-3 flex items-center gap-1.5">
        <button
          onClick={backToOverview}
          className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-content"
          title={t("orch.node.overviewTitle")}
        >
          <IconArrowLeft size={14} />
        </button>
        <span className="min-w-0 flex-1 truncate font-medium">{t("orch.edge.panelTitle")}</span>
      </div>

      {/* 两端卡片:A → B */}
      <div className="mb-3 space-y-1.5">
        <button
          className="w-full rounded-md border border-edge bg-surface-muted/50 px-2.5 py-2 text-left transition-colors hover:border-accent/50"
          onClick={() => selectOrchNode(run.id, upstream.id)}
        >
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-[0.686em] font-bold text-content-muted">{upstream.id}</span>
            <span className={cn("ml-auto text-[0.686em]", statusChipCls(upstream.status))}>
              {t(`orch.status.${upstream.status}`)}
            </span>
          </div>
          <div className="mt-0.5 truncate text-[0.7857em] font-medium" title={upstream.spec}>
            {taskTitle(upstream)}
          </div>
        </button>
        <div className="flex items-center gap-1.5 pl-3 text-[0.686em] text-content-subtle">
          <span className="inline-block h-3 w-px bg-current" aria-hidden />
          {t("orch.edge.upstreamLabel")}
        </div>
        <button
          className="w-full rounded-md border border-edge bg-surface-muted/50 px-2.5 py-2 text-left transition-colors hover:border-accent/50"
          onClick={() => selectOrchNode(run.id, downstream.id)}
        >
          <div className="flex items-center gap-1.5">
            <span className="font-mono text-[0.686em] font-bold text-content-muted">{downstream.id}</span>
            <span className={cn("ml-auto text-[0.686em]", statusChipCls(downstream.status))}>
              {t(`orch.status.${downstream.status}`)}
            </span>
          </div>
          <div className="mt-0.5 truncate text-[0.7857em] font-medium" title={downstream.spec}>
            {taskTitle(downstream)}
          </div>
        </button>
        <div className="pl-3 text-[0.686em] text-content-subtle">{t("orch.edge.downstreamLabel")}</div>
      </div>

      {/* 语义说明 */}
      <div className="mb-3 rounded-md border border-edge bg-surface-muted/50 px-2.5 py-2 text-[0.7143em] leading-relaxed text-content-muted">
        {t("orch.edge.effect", { up: upstream.id, down: downstream.id })}
      </div>

      {/* 删除 */}
      <button
        className={cn(
          "w-full rounded-md border px-2.5 py-1.5 text-[0.7857em] font-medium transition-colors",
          editable
            ? "border-danger/50 text-danger hover:bg-danger/10 disabled:opacity-50"
            : "cursor-not-allowed border-edge text-content-subtle",
        )}
        disabled={!editable || deleting}
        onClick={() => void remove()}
        title={editable ? undefined : t("orch.edge.dropLocked")}
      >
        {deleting ? "…" : t("orch.edge.deleteBtn")}
      </button>
      {!editable && (
        <div className="mt-1.5 text-[0.686em] text-content-subtle">{t("orch.edge.dropLocked")}</div>
      )}
      {error && <div className="mt-1.5 text-[0.686em] text-danger">{error}</div>}
    </div>
  );
}

/* ═══════════════════ 运行总览(点画布空白 / 整理卡「查看运行详情」) ═══════════════════ */

function RunOverview({ run }: { run: OrchestrationRun }) {
  const { t } = useI18n();
  const closeOrchSelection = useSessionStore((s) => s.closeOrchSelection);
  const orchMergeTask = useSessionStore((s) => s.orchMergeTask);
  const [mergingId, setMergingId] = useState<string | null>(null);
  const done = run.tasks.filter((x) => x.status === "completed").length;
  const unmerged = run.tasks.filter((x) => x.status === "completed" && x.worktreePath);
  const handleMerge = async (taskId: string) => {
    setMergingId(taskId);
    try {
      const err = await orchMergeTask(run.id, taskId);
      if (err) {
        useToastStore.getState().push({ kind: "error", title: t("orch.panel.mergeFailed"), body: err });
      } else {
        useToastStore.getState().push({ kind: "info", title: t("orch.panel.mergeSuccess", { id: taskId }) });
      }
    } finally {
      setMergingId(null);
    }
  };
  // 耗时 = 最早派发 → 最晚收尾(跨任务并行的墙钟口径;未派发过 = —)。
  let startedAt = Infinity;
  let endedAt = 0;
  for (const task of run.tasks) {
    for (const d of task.dispatches) {
      startedAt = Math.min(startedAt, d.injectedAt);
      endedAt = Math.max(endedAt, d.endedAt ?? d.injectedAt);
    }
  }
  const duration = Number.isFinite(startedAt)
    ? endedAt - startedAt < 60_000
      ? `${Math.max(1, Math.round((endedAt - startedAt) / 1000))}s`
      : `${Math.floor((endedAt - startedAt) / 60_000)}m${Math.round(((endedAt - startedAt) % 60_000) / 1000)}s`
    : null;

  return (
    <div className="h-full overflow-y-auto px-3 py-3" style={{ fontSize: "var(--right-panel-font-size)" }}>
      {/* 头部:返回列表 + 总览标题 */}
      <div className="mb-3 flex items-center gap-1.5">
        <button
          onClick={closeOrchSelection}
          className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-content"
          title={t("orch.node.backToList")}
        >
          <IconArrowLeft size={14} />
        </button>
        <span className="min-w-0 flex-1 truncate font-medium">
          {t("orch.node.overviewTitle")}
        </span>
      </div>

      {/* 目标 */}
      <div className="mb-3 rounded-md border border-edge bg-surface-muted/50 px-2.5 py-2 text-[0.7143em] leading-relaxed text-content-muted">
        {run.goal || run.title}
      </div>

      {/* 统计格:进度 / 状态 / 花费 / 耗时 */}
      <div className="mb-3 grid grid-cols-2 gap-1.5">
        <Stat k={t("orch.node.statProgress")} v={`${done}/${run.tasks.length}`} />
        <Stat k={t("orch.node.statStatus")} v={t(`orch.runstatus.${run.status}`)} />
        <Stat k={t("orch.node.statElapsed")} v={duration ?? "—"} />
      </div>

      {/* 任务清单(点击行 → 节点详情) */}
      <div className="mb-1 text-[0.686em] font-medium uppercase tracking-wide text-content-subtle">
        {t("orch.node.taskList")}
      </div>
      <div className="space-y-1">
        {run.tasks.map((task) => (
          <TaskRow
            key={task.id}
            runId={run.id}
            task={task}
            hasOpenGate={run.gates.some((g) => g.status === "open" && g.taskId === task.id)}
          />
        ))}
      </div>

      {/* 待合并的独立 worktree 快捷区 */}
      {unmerged.length > 0 && isElectron && (
        <div className="mt-3">
          <div className="mb-1 text-[0.686em] font-medium uppercase tracking-wide text-content-subtle">
            {t("orch.synth.worktrees")}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {unmerged.map((task) => (
              <MiniBtn
                key={task.id}
                disabled={mergingId !== null}
                onClick={() => void handleMerge(task.id)}
              >
                <IconGitFork size={11} />
                {mergingId === task.id ? t("orch.panel.merging") : `${t("orch.panel.merge")} · ${task.id}`}
              </MiniBtn>
            ))}
          </div>
        </div>
      )}

      {/* 派发规则 */}
      <div className="mb-1 mt-3 text-[0.686em] font-medium uppercase tracking-wide text-content-subtle">
        {t("orch.panel.rules")}
      </div>
      <div className="text-[0.686em] leading-relaxed text-content-subtle">
        {t("orch.node.rules")}
      </div>
    </div>
  );
}

function RunCard({ run }: { run: OrchestrationRun }) {
  const { t } = useI18n();
  const runControl = useSessionStore((s) => s.orchRunControl);
  const selectOrchNode = useSessionStore((s) => s.selectOrchNode);
  const openGates = run.gates.filter((g) => g.status === "open");

  return (
    <div className="rounded-lg border border-edge bg-surface">
      {/* 头部:标题(点击 → 运行总览)+ 状态 + 成本 + run 级控制 */}
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          onClick={() => selectOrchNode(run.id, null)}
          title={t("orch.node.overviewTitle")}
          className={cn(
            "min-w-0 flex-1 truncate text-left font-medium hover:underline",
            RUN_BADGE[run.status],
          )}
        >
          {run.title}
        </button>
        <span className="shrink-0 text-[0.7143em] text-content-subtle">{t(`orch.runstatus.${run.status}`)}</span>
      </div>
      <div className="flex items-center gap-2 px-3 pb-2 text-[0.7143em] text-content-subtle">
        <span className="ml-auto flex gap-1">
          {run.status === "running" && (
            <IconBtn title={t("orch.panel.pause")} onClick={() => void runControl(run.id, "pause")}>
              <IconPlayerPause size={13} />
            </IconBtn>
          )}
          {run.status === "paused" && (
            <IconBtn title={t("orch.panel.resume")} onClick={() => void runControl(run.id, "resume")}>
              <IconPlayerPlay size={13} />
            </IconBtn>
          )}
          {(run.status === "running" || run.status === "paused") && (
            <IconBtn title={t("orch.panel.cancelRun")} onClick={() => void runControl(run.id, "cancel")}>
              <IconX size={13} />
            </IconBtn>
          )}
          <IconBtn title={t("orch.panel.deleteRun")} onClick={() => void runControl(run.id, "delete")}>
            <IconTrash size={13} />
          </IconBtn>
        </span>
      </div>

      {/* 决策门 */}
      {openGates.length > 0 && (
        <div className="border-t border-edge px-3 py-2">
          <div className="mb-1 text-[0.7143em] font-medium uppercase tracking-wide text-content-subtle">
            {t("orch.panel.gates")}
          </div>
          <div className="space-y-2">
            {openGates.map((gate) => (
              <GateRow key={gate.id} runId={run.id} gate={gate} tasks={run.tasks} />
            ))}
          </div>
        </div>
      )}

      {/* 任务清单(点击行 → 节点详情) */}
      <div className="border-t border-edge px-3 py-2">
        <div className="space-y-1">
          {run.tasks.map((task) => (
            <TaskRow
              key={task.id}
              runId={run.id}
              task={task}
              hasOpenGate={openGates.some((g) => g.taskId === task.id)}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

function GateRow({ runId, gate, tasks }: { runId: string; gate: Gate; tasks: TaskNode[] }) {
  const { t } = useI18n();
  const resolveGate = useSessionStore((s) => s.orchResolveGate);
  // 择优 gate 的选项是任务 id —— 展示成任务摘录更可读。
  const label = (opt: string) => {
    const task = tasks.find((x) => x.id === opt);
    return task ? `${opt} · ${task.spec.slice(0, 40)}…` : opt;
  };
  return (
    <div className="rounded-md border border-warning/40 bg-warning/10 px-2 py-1.5">
      <div className="flex items-center gap-1.5 text-[0.7143em] font-medium text-warning">
        {t(`orch.gate.${gate.kind}`)}
      </div>
      <div className="mt-0.5 whitespace-pre-wrap text-[0.7143em] text-content-muted">{gate.question}</div>
      <div className="mt-1.5 flex flex-wrap gap-1">
        {gate.options.map((opt) => (
          <button
            key={opt}
            onClick={() => void resolveGate(runId, gate.id, opt)}
            className="rounded-full border border-edge px-2 py-0.5 text-[0.686em] hover:border-accent hover:text-accent"
          >
            {label(opt)}
          </button>
        ))}
      </div>
    </div>
  );
}

function TaskRow({
  runId,
  task,
  hasOpenGate,
}: {
  runId: string;
  task: TaskNode;
  hasOpenGate: boolean;
}) {
  const { t } = useI18n();
  const selectOrchNode = useSessionStore((s) => s.selectOrchNode);
  const customModels = useSessionStore((s) => s.customModels);
  const providers = useSessionStore((s) => s.providers);

  return (
    <button
      onClick={() => selectOrchNode(runId, task.id)}
      className="flex w-full items-start gap-1.5 rounded-md px-1.5 py-1 text-left hover:bg-surface-hover"
    >
      <span className={cn("mt-[0.45em] h-1.5 w-1.5 shrink-0 rounded-full", STATUS_DOT[task.status])} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="text-[0.7143em] font-medium">{task.id}</span>
          {task.reviewOf && (
            <span className="rounded bg-info/15 px-1 text-[0.686em] text-info">review→{task.reviewOf}</span>
          )}
          {task.variantGroup && (
            <span className="rounded bg-violet-500/15 px-1 text-[0.686em] text-violet-500">{task.variantGroup}</span>
          )}
          {task.reviewRound > 0 && (
            <span className="text-[0.686em] text-warning">{t("orch.panel.reviewRound", { n: task.reviewRound })}</span>
          )}
          {task.failureCount > 0 && (
            <span className="text-[0.686em] text-danger">{t("orch.panel.failures", { n: task.failureCount })}</span>
          )}
          {hasOpenGate && <span className="text-[0.686em] text-warning">⏸ gate</span>}
        </span>
        <span className="mt-0.5 block truncate text-[0.7143em] text-content-muted">{taskTitle(task)}</span>
      </span>
      <span className="max-w-[110px] shrink-0 truncate text-[0.686em] text-content-subtle">
        {execLabelOf(task, customModels, providers, t("chat.model.cliDefault"))}
      </span>
      <span className={cn("shrink-0 text-[0.686em]", STATUS_TEXT[task.status])}>
        {t(`orch.status.${task.status}`)}
      </span>
    </button>
  );
}

/* ═══════════════════ 节点详情(极简对话框形态:上模型输出 + 下主输入框) ═══════════════════ */

function NodeDetail({ run, task }: { run: OrchestrationRun; task: TaskNode }) {
  const { t } = useI18n();
  const selectOrchNode = useSessionStore((s) => s.selectOrchNode);
  const taskControl = useSessionStore((s) => s.orchTaskControl);
  const providers = useSessionStore((s) => s.providers);
  const customModels = useSessionStore((s) => s.customModels);
  const piModelMaps = useSessionStore((s) => s.piModelMaps);
  const opencodeModelVariants = useSessionStore((s) => s.opencodeModelVariants);
  const antigravityModelVariants = useSessionStore((s) => s.antigravityModelVariants);
  const sessionProviderId = useSessionStore((s) => s.providerId);
  const sessionModel = useSessionStore((s) => s.model);
  const sessionCustomModelId = useSessionStore((s) => s.customModelId);
  const sessionEffort = useSessionStore((s) => s.effort);
  const sessionPermissionMode = useSessionStore((s) => s.permissionMode);
  const openOrchWorker = useSessionStore((s) => s.openOrchWorker);

  // 失败/取消/阻塞/暂停/待运行都可改配置;dispatched/running/completed 不可改。
  const editable =
    task.status === "pending" ||
    task.status === "blocked" ||
    task.status === "canceled" ||
    task.status === "paused" ||
    task.status === "failed";
  const lastDispatch = task.dispatches[task.dispatches.length - 1];
  const workerSessionId = task.runner === "agent" ? lastDispatch?.workerSessionId : undefined;
  const workerMessages = useSessionStore((s) =>
    workerSessionId ? s.messagesBySession[workerSessionId] : undefined,
  );

  const [spec, setSpec] = useState(task.spec);
  const [providerId, setProviderId] = useState(task.providerId ?? "");
  const [customModelId, setCustomModelId] = useState<string | null>(task.customModelId ?? null);
  const [model, setModel] = useState(task.model ?? "");
  const [effort, setEffort] = useState(task.effort ?? "");
  const [permissionMode, setPermissionMode] = useState(task.permissionMode ?? "");
  const [deps, setDeps] = useState<string[]>(task.deps);
  const [saving, setSaving] = useState(false);
  const [savedTick, setSavedTick] = useState(false);
  const [error, setError] = useState("");
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // 运行中秒级心跳(刷新头部耗时)。
  const [, setTick] = useState(0);
  useEffect(() => {
    if (task.status !== "running" && task.status !== "dispatched") return;
    const iv = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(iv);
  }, [task.status]);

  // worker 会话历史水合(一次性;实时事件由 ingestEvent 持续入桶)。
  useEffect(() => {
    if (!workerSessionId) return;
    void useSessionStore.getState().prefetchSessionMessages(workerSessionId);
  }, [workerSessionId]);

  // 同步外部画布拖线/就地修订引起的 task 变更。
  const taskDepsKey = task.deps.join(",");
  useEffect(() => {
    setDeps(task.deps);
  }, [taskDepsKey]);
  useEffect(() => {
    setSpec(task.spec);
    setProviderId(task.providerId ?? "");
    setCustomModelId(task.customModelId ?? null);
    setModel(task.model ?? "");
    setEffort(task.effort ?? "");
    setPermissionMode(task.permissionMode ?? "");
  }, [task.spec, task.providerId, task.customModelId, task.model, task.effort, task.permissionMode]);

  // 底部输入框自适应高度(为上方输出区留足视野,长简报可内部滚动)。
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(220, Math.max(76, el.scrollHeight))}px`;
  }, [spec]);

  useEffect(
    () => () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    },
    [],
  );

  // 有效展示值:任务未显式覆盖时沿用当前会话槽位,与主输入框保持一致。
  const inheritsSession = !providerId;
  const effectiveProviderId = providerId || sessionProviderId || providers[0]?.id || "claude-sdk";
  const provider = providers.find((p) => p.id === effectiveProviderId);
  const permissionModes = provider?.capabilities.permissionModes ?? [];
  const hasPerm = permissionModes.length > 0;

  const effectiveCustomModelId =
    effectiveProviderId === "claude-sdk"
      ? (inheritsSession ? (customModelId ?? sessionCustomModelId) : customModelId)
      : null;
  const effectiveModel =
    model || (inheritsSession && effectiveProviderId === sessionProviderId ? sessionModel : "default");

  const thinkingLevels = resolveEffortLevels({
    providerLevels: provider?.capabilities.thinkingLevels,
    customModels,
    customModelId: effectiveCustomModelId,
    model: effectiveModel,
    providerId: effectiveProviderId,
    piModelMaps,
    opencodeModelVariants,
    antigravityModelVariants,
  });

  const effectiveEffort =
    effort ||
    (inheritsSession && effectiveProviderId === sessionProviderId
      ? coerceEffortValue(sessionEffort, thinkingLevels)
      : defaultEffortForLevels(thinkingLevels));
  const effectivePermissionMode =
    permissionMode ||
    (inheritsSession &&
    effectiveProviderId === sessionProviderId &&
    permissionModes.some((m) => m.value === sessionPermissionMode)
      ? sessionPermissionMode
      : (permissionModes[0]?.value ?? "default"));

  const specDirty = spec.trim() !== task.spec.trim();

  const flashSaved = () => {
    setSavedTick(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSavedTick(false), 1600);
  };

  const persistPatch = async (patch: {
    spec?: string;
    deps?: string[];
    providerId?: string | null;
    customModelId?: string | null;
    model?: string | null;
    effort?: string | null;
    permissionMode?: string | null;
  }): Promise<boolean> => {
    setSaving(true);
    setError("");
    try {
      await api.orch.updateTask({
        runId: run.id,
        taskId: task.id,
        ...patch,
      });
      flashSaved();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const saveSpec = async () => {
    const trimmed = spec.trim();
    if (!editable || !trimmed || trimmed === task.spec.trim()) return;
    await persistPatch({ spec: trimmed });
  };

  const handleSwitchProvider = (nextPid: string) => {
    if (!editable || nextPid === effectiveProviderId) return;
    const nextProvider = providers.find((p) => p.id === nextPid);
    const nextEfforts = nextProvider?.capabilities.thinkingLevels ?? [];
    const nextPerms = nextProvider?.capabilities.permissionModes ?? [];
    const nextEffort = defaultEffortForLevels(nextEfforts);
    const nextPerm = nextPerms.some((m) => m.value === effectivePermissionMode)
      ? effectivePermissionMode
      : (nextPerms[0]?.value ?? null);

    setProviderId(nextPid);
    setCustomModelId(null);
    setModel("default");
    setEffort(nextEffort);
    setPermissionMode(nextPerm ?? "");

    void persistPatch({
      providerId: nextPid,
      customModelId: null,
      model: "default",
      effort: nextEffort || null,
      permissionMode: nextPerm,
    });
  };

  const handlePickModel = (nextCustomModelId: string | null, nextModelId: string) => {
    if (!editable) return;
    const nextLevels = resolveEffortLevels({
      providerLevels: provider?.capabilities.thinkingLevels,
      customModels,
      customModelId: nextCustomModelId,
      model: nextModelId,
      providerId: effectiveProviderId,
      piModelMaps,
      opencodeModelVariants,
      antigravityModelVariants,
    });
    const isSwitching = effectiveModel !== nextModelId || effectiveCustomModelId !== nextCustomModelId;
    const nextEffort = isSwitching
      ? defaultEffortForLevels(nextLevels)
      : coerceEffortValue(effectiveEffort, nextLevels);

    setProviderId(effectiveProviderId);
    setCustomModelId(nextCustomModelId);
    setModel(nextModelId);
    setEffort(nextEffort);

    void persistPatch({
      providerId: effectiveProviderId,
      customModelId: nextCustomModelId,
      model: nextModelId,
      effort: nextEffort || null,
    });
  };

  const handleChangeEffort = (nextEffort: string) => {
    if (!editable) return;
    setProviderId(effectiveProviderId);
    setEffort(nextEffort);
    void persistPatch({
      providerId: effectiveProviderId,
      effort: nextEffort || null,
    });
  };

  const handleChangePermission = (nextPerm: string) => {
    if (!editable) return;
    setProviderId(effectiveProviderId);
    setPermissionMode(nextPerm);
    void persistPatch({
      providerId: effectiveProviderId,
      permissionMode: nextPerm || null,
    });
  };

  const handleToggleDep = async (depId: string) => {
    if (!editable) return;
    const on = deps.includes(depId);
    const nextDeps = on ? deps.filter((v) => v !== depId) : [...deps, depId];
    setDeps(nextDeps);
    const ok = await persistPatch({ deps: nextDeps });
    if (!ok) setDeps(task.deps);
  };

  const remove = async () => {
    setConfirmDeleteOpen(false);
    try {
      await api.orch.removeTask({ runId: run.id, taskId: task.id });
      useSessionStore.getState().selectOrchNode(run.id, null);
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const merge = async () => {
    const err = await useSessionStore.getState().orchMergeTask(run.id, task.id);
    if (err) {
      useToastStore.getState().push({ kind: "error", title: t("orch.panel.mergeFailed"), body: err });
    } else {
      useToastStore.getState().push({ kind: "info", title: t("orch.panel.mergeSuccess", { id: task.id }) });
    }
  };

  const elapsed = (() => {
    if (!lastDispatch) return null;
    const end = task.status === "running" || task.status === "dispatched" ? Date.now() : lastDispatch.endedAt;
    if (!end) return null;
    const ms = end - lastDispatch.injectedAt;
    return ms < 60_000
      ? `${Math.max(1, Math.round(ms / 1000))}s`
      : `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
  })();

  const files = [...(task.result?.filesModified ?? []), ...task.artifacts];
  const otherTasks = run.tasks.filter((x) => x.id !== task.id);
  const canRetry = task.status === "failed" || task.status === "blocked" || task.status === "canceled";
  const canRerun = task.status === "completed";

  return (
    <div
      className="flex h-full min-h-0 flex-col overflow-hidden"
      style={{ fontSize: "var(--right-panel-font-size)" }}
      data-chat-root=""
    >
      {/* ── 极简顶栏:返回 + 任务标题 + 状态/耗时 + 必要快捷操作 ── */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-edge px-2.5 py-2">
        <button
          type="button"
          onClick={() => selectOrchNode(run.id, null)}
          className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-content"
          title={t("orch.node.backToOverview")}
        >
          <IconArrowLeft size={14} />
        </button>
        <span className="min-w-0 flex-1 truncate font-medium" title={task.spec}>
          {`${task.id} · ${taskTitle(task)}`}
        </span>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full border border-edge bg-surface-muted px-2 py-0.5 text-[0.686em]",
            STATUS_TEXT[task.status],
          )}
        >
          <span className={cn("h-1.5 w-1.5 rounded-full", STATUS_DOT[task.status])} />
          <span>{t(`orch.status.${task.status}`)}</span>
          {elapsed && <span className="font-mono opacity-80">· {elapsed}</span>}
        </span>

        {/* 紧凑快捷图标(按任务状态显隐,不占底部空间) */}
        <div className="flex shrink-0 items-center gap-0.5">
          {workerSessionId && (
            <IconBtn
              title={t("orch.node.openWorker")}
              onClick={() => void openOrchWorker(workerSessionId)}
            >
              <IconExternalLink size={13} />
            </IconBtn>
          )}
          {task.worktreePath && task.status === "completed" && (
            <IconBtn title={t("orch.node.mergeBack")} onClick={() => void merge()}>
              <IconGitFork size={13} />
            </IconBtn>
          )}
          {canRetry && (
            <IconBtn
              title={t("orch.panel.retry")}
              onClick={() =>
                void taskControl(run.id, task.id, "retry").then(
                  (e) => e && useToastStore.getState().push({ kind: "warning", title: e }),
                )
              }
            >
              <IconRefresh size={13} />
            </IconBtn>
          )}
          {canRerun && (
            <IconBtn
              title={t("orch.node.rerun")}
              onClick={() =>
                void taskControl(run.id, task.id, "rerun").then(
                  (e) => e && useToastStore.getState().push({ kind: "warning", title: e }),
                )
              }
            >
              <IconRefresh size={13} />
            </IconBtn>
          )}
          {task.status !== "completed" && task.status !== "canceled" && (
            <IconBtn
              title={t("orch.panel.markDone")}
              onClick={() => void taskControl(run.id, task.id, "markCompleted")}
            >
              <IconCheck size={13} />
            </IconBtn>
          )}
          {task.status === "pending" && (
            <button
              type="button"
              title={t("orch.node.delete")}
              onClick={() => setConfirmDeleteOpen(true)}
              className="rounded p-1 text-content-subtle hover:bg-danger/10 hover:text-danger"
            >
              <IconTrash size={13} />
            </button>
          )}
        </div>
      </div>

      {/* ── 模型输出内容区域(与普通模型对话框一致的消息流区域) ── */}
      <WorkerTranscript
        messages={workerMessages ?? []}
        running={task.status === "running" || task.status === "dispatched"}
        hasDispatched={Boolean(lastDispatch)}
        canceled={task.status === "canceled"}
        fallbackSummary={task.result?.summary}
        files={files}
      />

      {/* ── 底部固定输入区:轻量依赖行 + 与主页面一致的 Composer 输入框 ── */}
      <div className="shrink-0 border-t border-edge/70 px-2.5 pb-2.5 pt-2">
        {(otherTasks.length > 0 || saving || savedTick || (specDirty && editable) || error) && (
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-1.5 px-0.5">
            {otherTasks.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-[0.686em] text-content-subtle">{t("orch.node.depsShort")}</span>
                {otherTasks.map((x) => {
                  const on = deps.includes(x.id);
                  return (
                    <button
                      key={x.id}
                      type="button"
                      disabled={!editable || saving}
                      title={x.spec}
                      onClick={() => void handleToggleDep(x.id)}
                      className={cn(
                        "rounded-full border px-1.5 py-0 font-mono text-[0.65em] leading-[1.6] transition-colors disabled:opacity-50",
                        on
                          ? "border-accent bg-accent/12 text-accent"
                          : "border-edge text-content-subtle hover:border-accent/60 hover:text-content",
                      )}
                    >
                      {x.id}
                    </button>
                  );
                })}
              </div>
            ) : (
              <span />
            )}

            <div className="ml-auto flex shrink-0 items-center gap-1.5 text-[0.686em]">
              {error ? (
                <span className="max-w-[200px] truncate text-danger" title={error}>
                  {error}
                </span>
              ) : saving ? (
                <span className="text-content-subtle">…</span>
              ) : savedTick ? (
                <span className="inline-flex items-center gap-0.5 text-accent">
                  <IconCheck size={11} />
                  {t("orch.node.saved")}
                </span>
              ) : specDirty && editable ? (
                <span className="text-warning">{t("orch.node.unsaved")}</span>
              ) : null}
            </div>
          </div>
        )}

        <div
          className={cn(
            "composer-card relative flex min-w-0 flex-col overflow-hidden rounded-2xl border border-edge-input bg-surface transition-all duration-200",
            editable && "focus-within:border-accent focus-within:shadow-[0_0_0_3px_rgb(var(--accent)/0.12)]",
            !editable && "opacity-75",
          )}
          title={!editable ? t("orch.node.lockedHint") : undefined}
        >
          <textarea
            ref={textareaRef}
            value={spec}
            disabled={!editable}
            onChange={(e) => setSpec(e.target.value)}
            onBlur={() => {
              if (editable && specDirty && spec.trim()) void saveSpec();
            }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && editable && spec.trim()) {
                e.preventDefault();
                void saveSpec();
              }
            }}
            placeholder={t("orch.node.specPlaceholder")}
            rows={3}
            className="min-h-[76px] max-h-[220px] w-full resize-none overflow-y-auto bg-transparent px-3 pt-2.5 pb-1.5 text-[13px] leading-relaxed text-content outline-none placeholder:text-content-subtle disabled:cursor-not-allowed"
          />

          <div className="composer-action-row flex flex-wrap items-center justify-between gap-1.5 px-2 pb-2 pt-1">
            <div className="composer-chips flex min-w-0 max-w-full shrink-0 items-center gap-1">
              <div className="composer-minipill max-w-full" data-compact="0">
                <ModelDropdown
                  layout="pill"
                  controller={{
                    providerId: effectiveProviderId,
                    model: effectiveModel,
                    customModelId: effectiveCustomModelId,
                    effort: effectiveEffort,
                    disabled: !editable,
                    onPick: handlePickModel,
                    onEffortChange: handleChangeEffort,
                  }}
                />
                {hasPerm && (
                  <>
                    <span className="composer-minipill-mid" aria-hidden="true" />
                    <PermissionChip
                      layout="pill"
                      controller={{
                        providerId: effectiveProviderId,
                        value: effectivePermissionMode,
                        onChange: handleChangePermission,
                        disabled: !editable,
                      }}
                    />
                  </>
                )}
              </div>
            </div>

            <div className="ml-auto flex shrink-0 items-center gap-1">
              <ProviderDropdown
                controller={{
                  providerId: effectiveProviderId,
                  onChange: handleSwitchProvider,
                  disabled: !editable,
                }}
              />
              {editable && (
                <button
                  type="button"
                  onClick={() => void saveSpec()}
                  disabled={!specDirty || !spec.trim() || saving}
                  title={t("orch.node.saveHint")}
                  aria-label={t("orch.node.save")}
                  data-ready={specDirty && spec.trim() && !saving ? "1" : "0"}
                  className="composer-send inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-accent text-surface shadow-sm transition-all duration-150 ease-out hover:brightness-110 active:scale-95 disabled:cursor-not-allowed disabled:bg-surface-hover disabled:text-content-subtle disabled:shadow-none"
                >
                  <IconCheck size={14} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmDeleteOpen}
        title={t("orch.node.delete")}
        description={t("orch.node.deleteConfirm")}
        confirmText={t("orch.node.delete")}
        danger
        onOpenChange={setConfirmDeleteOpen}
        onConfirm={() => void remove()}
      />
    </div>
  );
}

/** worker 输出内容流(撑满中间主体,和普通聊天对话框一致;运行中自动跟随滚动)。 */
function WorkerTranscript({
  messages,
  running,
  hasDispatched,
  canceled,
  fallbackSummary,
  files,
}: {
  messages: ChatMessage[];
  running: boolean;
  hasDispatched: boolean;
  canceled: boolean;
  fallbackSummary?: string;
  files: string[];
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const blocks = useMemo(
    () => messages.filter((m) => m.role === "assistant").flatMap((m) => m.blocks),
    [messages],
  );
  // 运行中跟随尾部:新块到达即滚到底。
  useEffect(() => {
    if (running) scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
  }, [blocks, running]);

  if (!hasDispatched) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center text-content-subtle">
        <div className="text-[0.8em]">{t("orch.node.outputEmpty")}</div>
      </div>
    );
  }

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
      {blocks.length === 0 ? (
        canceled ? (
          <div className="py-4 text-center text-[0.75em] text-content-subtle">{t("orch.node.outputCanceled")}</div>
        ) : fallbackSummary ? (
          <div className="whitespace-pre-wrap text-[0.86em] leading-relaxed text-content">{fallbackSummary}</div>
        ) : (
          <div className="flex items-center gap-2 py-4 text-[0.75em] text-content-subtle">
            {running && <span className="chat-caret" aria-hidden />}
            {running ? t("orch.console.waiting") : t("orch.node.outputEmpty")}
          </div>
        )
      ) : (
        <>
          <MessageBlocks blocks={blocks} />
          {running && (
            <div className="mt-1.5 flex items-center gap-1.5">
              <span className="chat-caret" aria-hidden />
            </div>
          )}
        </>
      )}

      {files.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1 border-t border-edge/60 pt-2">
          {files.map((f) => (
            <span
              key={f}
              title={f}
              className="max-w-full truncate rounded border border-edge bg-surface-muted px-1.5 py-0.5 font-mono text-[0.686em] text-content-muted"
            >
              {f}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function Stat({ k, v }: { k: string; v: string }) {
  return (
    <div className="rounded-md border border-edge bg-surface-muted px-2 py-1.5">
      <div className="text-[0.686em] text-content-subtle">{k}</div>
      <div className="mt-0.5 font-medium" style={{ fontSize: "1em" }}>
        {v}
      </div>
    </div>
  );
}

function IconBtn({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      title={title}
      onClick={onClick}
      className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-content"
    >
      {children}
    </button>
  );
}

function MiniBtn({
  onClick,
  disabled,
  className,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex items-center gap-1 rounded border border-edge px-1.5 py-0.5 text-[0.686em] text-content-muted hover:border-accent hover:text-accent disabled:opacity-50",
        className,
      )}
    >
      {children}
    </button>
  );
}

function EmptyState({ title, desc, action }: { title: string; desc: string; action?: React.ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1 px-6 text-center" style={{ fontSize: "var(--right-panel-font-size)" }}>
      <div className="text-xs font-medium text-content-muted">{title}</div>
      <div className="text-[0.7143em] text-content-subtle">{desc}</div>
      {action}
    </div>
  );
}
