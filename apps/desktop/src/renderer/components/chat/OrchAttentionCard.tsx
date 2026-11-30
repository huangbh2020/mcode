/**
 * 编排待处理卡（主面板 composer 上方提示槽）。
 *
 * 把「等你处理」的编排事项聚到主面板，并反查每个 worker 对应的任务标识与标题：
 *  ① 本会话 run 的 open 决策门（escalation / review_pick）→ orchResolveGate；
 *  ② 本会话 run 派生的 worker 会话的 AskUserQuestion → submitQuestion；
 *  ③ 同源 worker 会话的工具审批 → 展示任务名 + 工具名 + 一行关键摘要（命令/路径）
 *     + 可展开完整参数 JSON + 明确「允许 / 拒绝」按钮。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { toolDisplayName } from "@renderer/lib/toolNames.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { isElectron } from "@renderer/lib/platform.js";
import type { Gate, TaskNode } from "@contracts/orchestration";
import { QuestionPrompt } from "@renderer/components/chat/QuestionPrompt.js";
import { summarizeTool } from "@renderer/components/chat/ApprovalPrompt.js";
import { IconAlertTriangle, IconCheck, IconChevronDown, IconChevronUp, IconX } from "@renderer/lib/icons.js";

interface WorkerTaskMeta {
  taskId: string;
  taskTitle: string;
  runTitle: string;
}

function taskTitleOf(task: TaskNode): string {
  const line = task.spec.split("\n")[0]?.trim() ?? "";
  return (line.length > 36 ? `${line.slice(0, 36)}…` : line) || task.id;
}

function safeFormatInput(v: unknown): string {
  try {
    return typeof v === "string" ? v : JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

export function OrchAttentionCard({ sessionId }: { sessionId: string }) {
  const { t } = useI18n();
  const runs = useSessionStore((s) => (sessionId ? s.orchRunsBySession[sessionId] : undefined));
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const orchResolveGate = useSessionStore((s) => s.orchResolveGate);
  const submitQuestion = useSessionStore((s) => s.submitQuestion);
  const dismissQuestion = useSessionStore((s) => s.dismissQuestionFor);
  const decideApproval = useSessionStore((s) => s.decideApproval);

  const openGates = useMemo(() => {
    const out: { runId: string; runTitle: string; gate: Gate; tasks: TaskNode[] }[] = [];
    for (const run of runs ?? []) {
      for (const gate of run.gates) {
        if (gate.status === "open") out.push({ runId: run.id, runTitle: run.title, gate, tasks: run.tasks });
      }
    }
    return out;
  }, [runs]);

  /** workerSessionId → 对应的任务元数据（用于在审批/提问卡上展示任务名而非裸 sessionId）。 */
  const workerMetaById = useMemo(() => {
    const map = new Map<string, WorkerTaskMeta>();
    for (const run of runs ?? []) {
      for (const task of run.tasks) {
        for (const d of task.dispatches) {
          if (d.workerSessionId) {
            map.set(d.workerSessionId, {
              taskId: task.id,
              taskTitle: taskTitleOf(task),
              runTitle: run.title,
            });
          }
        }
      }
    }
    return map;
  }, [runs]);

  const workerQuestions = useMemo(
    () =>
      Object.entries(pendingQuestionBySession)
        .filter(([sid]) => workerMetaById.has(sid))
        .map(([sid, q]) => ({ sessionId: sid, meta: workerMetaById.get(sid)!, ...q })),
    [pendingQuestionBySession, workerMetaById],
  );
  const workerApprovals = useMemo(
    () =>
      pendingApprovals
        .filter((p) => workerMetaById.has(p.sessionId))
        .map((p) => ({ ...p, meta: workerMetaById.get(p.sessionId)! })),
    [pendingApprovals, workerMetaById],
  );

  const total = openGates.length + workerQuestions.length + workerApprovals.length;

  const [open, setOpen] = useState(false);
  const [expandedApproval, setExpandedApproval] = useState<Record<string, boolean>>({});
  const prevTotal = useRef(0);
  useEffect(() => {
    if (total > prevTotal.current) setOpen(true);
    prevTotal.current = total;
  }, [total]);

  if (!isElectron || total === 0) return null;

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="mb-1.5 flex w-full items-center gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-left text-[12.5px] text-warning transition-colors hover:bg-warning/15"
      >
        <IconAlertTriangle size={14} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t("orch.attend.banner", { n: total })}</span>
        <IconChevronUp size={14} className="shrink-0" />
      </button>
    );
  }

  return (
    <div className="mb-1.5 space-y-2 rounded-xl border border-warning/40 bg-warning/5 p-2.5">
      <div className="flex items-center gap-1.5 text-[12px] font-medium text-warning">
        <IconAlertTriangle size={13} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{t("orch.attend.banner", { n: total })}</span>
        <button
          onClick={() => setOpen(false)}
          className="rounded p-0.5 text-content-subtle hover:bg-surface-hover hover:text-content"
          title={t("orch.attend.collapse")}
        >
          <IconChevronDown size={14} />
        </button>
      </div>

      {/* ① 决策门 */}
      {openGates.map(({ runId, runTitle, gate, tasks }) => (
        <div key={gate.id} className="rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2">
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-warning">
            <span>{t(`orch.gate.${gate.kind}`)}</span>
            <span className="truncate text-content-subtle">· {runTitle}</span>
          </div>
          <div className="mt-1 whitespace-pre-wrap text-[11.5px] text-content-muted">{gate.question}</div>
          <div className="mt-1.5 flex flex-wrap gap-1">
            {gate.options.map((opt) => {
              const task = tasks.find((x) => x.id === opt);
              return (
                <button
                  key={opt}
                  onClick={() => void orchResolveGate(runId, gate.id, opt)}
                  className="rounded-full border border-edge bg-surface px-2 py-0.5 text-[10.5px] hover:border-accent hover:text-accent"
                >
                  {task ? `${opt} · ${task.spec.slice(0, 36)}…` : opt}
                </button>
              );
            })}
          </div>
        </div>
      ))}

      {/* ② worker 提问 */}
      {workerQuestions.map((q) => (
        <div key={q.sessionId} className="rounded-lg border border-edge bg-surface px-2.5 py-2">
          <div className="mb-1 flex items-center gap-1.5 text-[10.5px] text-content-subtle">
            <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono font-medium text-content">
              {q.meta.taskId}
            </span>
            <span className="truncate">{q.meta.taskTitle}</span>
            <span className="ml-auto shrink-0">{t("orch.inbox.questions")}</span>
          </div>
          <QuestionPrompt
            questions={q.questions}
            onSubmit={(answers) => void submitQuestion(answers, q.sessionId)}
            onDismiss={() => dismissQuestion(q.sessionId)}
          />
        </div>
      ))}

      {/* ③ worker 工具审批（带任务名 + 工具摘要 + 可展开完整参数） */}
      {workerApprovals.map((p) => {
        const summary = summarizeTool(p.toolName, p.input);
        const showDetail = !!expandedApproval[p.requestId];
        return (
          <div key={p.requestId} className="rounded-lg border border-edge bg-surface px-2.5 py-2">
            <div className="flex items-center gap-1.5 text-[11px]">
              <span className="rounded bg-warning/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-warning">
                {p.meta.taskId}
              </span>
              <span className="min-w-0 flex-1 truncate font-medium text-content" title={p.meta.taskTitle}>
                {p.meta.taskTitle}
              </span>
              <span className="shrink-0 rounded border border-edge bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-content-muted">
                {toolDisplayName(t, p.toolName)}
              </span>
            </div>
            {(p.description || summary) && (
              <div className="mt-1 break-all rounded bg-surface-muted/60 px-2 py-1 font-mono text-[10.5px] leading-snug text-content-muted">
                {p.description || summary}
              </div>
            )}
            {p.input != null && (
              <div className="mt-1">
                <button
                  type="button"
                  onClick={() =>
                    setExpandedApproval((prev) => ({ ...prev, [p.requestId]: !prev[p.requestId] }))
                  }
                  className="text-[10px] text-content-subtle hover:text-content"
                >
                  {showDetail ? t("orch.attend.hideDetail") : t("orch.attend.showDetail")}
                </button>
                {showDetail && (
                  <pre className="mt-1 max-h-40 overflow-auto rounded border border-edge bg-surface-muted/50 p-1.5 font-mono text-[10px] leading-relaxed text-content-muted">
                    {safeFormatInput(p.input)}
                  </pre>
                )}
              </div>
            )}
            <div className="mt-2 flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => void decideApproval(p.requestId, false)}
                className="inline-flex items-center gap-1 rounded-md border border-edge px-2.5 py-1 text-[11px] text-content-muted hover:border-danger hover:text-danger"
              >
                <IconX size={11} />
                {t("chat.approval.deny")}
              </button>
              <button
                type="button"
                onClick={() => void decideApproval(p.requestId, true)}
                className="inline-flex items-center gap-1 rounded-md bg-warning px-2.5 py-1 text-[11px] font-medium text-surface hover:brightness-110"
              >
                <IconCheck size={11} />
                {t("chat.approval.allow")}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
