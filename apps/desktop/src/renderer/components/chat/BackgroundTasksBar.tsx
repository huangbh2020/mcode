/**
 * BackgroundTasksBar — the in-stream "background work is running" strip.
 *
 * Replaces the old list footer's bare 12px spinner (which only knew about
 * subagents) with an honest account of EVERYTHING still running after the
 * turn's logical end: model-started commands (Claude's backgrounded bash /
 * OpenCode's server-side shell jobs), background subagents — each with a
 * live duration ticker, the latest output line (shell jobs), and a stop
 * button. When everything settles the bar folds into a one-line summary
 * (expandable to the outputs) instead of vanishing, so the stream keeps the
 * record of what this turn left running.
 *
 * Provider-neutral: it reads ONLY the session rosters
 * (`bashTasksBySession` / `subagentsBySession`), which the Claude adapter,
 * the Pi tracker and the OpenCode turn adapter + background watcher all
 * feed through the same `bash-tasks.update` / `subagent.update` events.
 *
 * Row rendering is shared with the activity console (`BashTaskRow`), so the
 * two surfaces can never disagree about status wording or colours.
 */
import { useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useNow } from "@renderer/hooks/useNow.js";
import {
  IconChevronDown,
  IconExternalLink,
  IconLoader2,
  IconPlayerStop,
  IconServer,
  IconX,
  PiRobot,
} from "@renderer/lib/icons.js";
import type { BashTaskSnapshot, ServiceSnapshot, SubagentSnapshot } from "@contracts/runtime";
import { formatDuration, SUBAGENT_STATUS_META, type ActivityNodeKey } from "./activityShared.js";
import { BashTaskRow } from "./ActivityConsole.js";

export interface BackgroundTasksBarProps {
  bashTasks: BashTaskSnapshot[];
  subagents: SubagentSnapshot[];
  services?: ServiceSnapshot[];
  /** The turn is logically over (turn.done landed) — the bar shows when
   *  background work outlives it. While the turn runs, the stream's own
   *  spinner is the active indicator and the bar stays out of the way. */
  turnEnded: boolean;
  onStopBashTask?: (task: BashTaskSnapshot) => void;
  onStopSubagent?: (agent: SubagentSnapshot) => void;
  onStopService?: (service: ServiceSnapshot) => void;
  onOpenService?: (service: ServiceSnapshot) => void;
  /** Open the activity console on the matching node (row click). */
  onOpenNode?: (node: ActivityNodeKey) => void;
}

/** Last line of a task's captured output (single-line progress hint). */
function lastOutputLine(output: string | undefined): string {
  if (!output) return "";
  const lines = output.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.length > 0 ? (lines[lines.length - 1] ?? "") : "";
}

export function BackgroundTasksBar({
  bashTasks,
  subagents,
  services = [],
  turnEnded,
  onStopBashTask,
  onStopSubagent,
  onStopService,
  onOpenService,
  onOpenNode,
}: BackgroundTasksBarProps) {
  const { t } = useI18n();
  const now = useNow();
  const [expanded, setExpanded] = useState(false);
  const [openOutputs, setOpenOutputs] = useState<Record<string, boolean>>({});

  const runningBash = bashTasks.filter((x) => x.status === "running");
  const runningSubs = subagents.filter((x) => x.status === "running");
  const runningCount = runningBash.length + runningSubs.length + services.length;
  const settledBash = bashTasks.filter((x) => x.status !== "running");
  const settledSubs = subagents.filter((x) => x.status !== "running");
  const settledBadBash = settledBash.filter((x) => x.status === "failed" || x.status === "killed");
  const settledBadSubs = settledSubs.filter((x) => x.status === "failed" || x.status === "killed");
  const settledBadCount = settledBadBash.length + settledBadSubs.length;

  // Nothing at all (no rosters, or rosters cleared) → render nothing.
  if (bashTasks.length === 0 && subagents.length === 0 && services.length === 0) return null;

  const hasAny = bashTasks.length + subagents.length + services.length;

  const toggleOutput = (taskId: string) => {
    setOpenOutputs((prev) => ({ ...prev, [taskId]: !prev[taskId] }));
  };

  /* ── settled-only: fold into a one-line summary, expandable; highlight failures clearly ── */
  if (runningCount === 0) {
    if (!turnEnded) return null;
    const totalSettled = settledBash.length + settledSubs.length;
    const showSettled = totalSettled > 0;
    const hasFailed = settledBadCount > 0;
    const isExpanded = expanded;
    return (
      <div className="mt-1.5 px-[var(--chat-gutter)]" data-testid="background-tasks-bar">
        <div className="mx-auto max-w-5xl">
          <div
            className={cn(
              "flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px]",
              hasFailed
                ? "border-danger/35 bg-danger/[0.06] text-danger"
                : "border-edge/60 bg-surface-card/60 text-content-subtle",
              showSettled &&
                (hasFailed
                  ? "cursor-pointer select-none transition-colors hover:border-danger/55"
                  : "cursor-pointer select-none transition-colors hover:border-accent/30"),
            )}
            onClick={showSettled ? () => setExpanded((v) => !v) : undefined}
            title={t("chatStream.background.settledTitle")}
          >
            {hasFailed && <IconX size={12} className="shrink-0 text-danger" />}
            <span className={cn(hasFailed ? "font-medium text-danger" : "text-content-subtle")}>
              {hasFailed
                ? t("chatStream.background.settledFailedSummary", { failed: settledBadCount })
                : t("chatStream.background.settledSummary", {
                    done: totalSettled - settledBadCount,
                    failed: settledBadCount,
                  })}
            </span>
            {hasFailed && totalSettled > settledBadCount && (
              <span className="text-[10.5px] text-content-subtle">
                ({t("chatStream.background.settledSummary", {
                  done: totalSettled - settledBadCount,
                  failed: settledBadCount,
                })})
              </span>
            )}
            {showSettled && (
              <IconChevronDown
                size={11}
                className={cn(
                  "ml-auto transition-transform",
                  hasFailed ? "text-danger/80" : "text-content-subtle",
                  isExpanded && "rotate-180",
                )}
              />
            )}
          </div>
          {isExpanded && showSettled && (
            <ul
              className={cn(
                "mt-1 overflow-hidden rounded-xl border",
                hasFailed ? "border-danger/25" : "border-edge/60",
              )}
            >
              {settledBash.map((task) => (
                <BashTaskRow key={task.taskId} task={task} now={now} t={t} />
              ))}
              {settledSubs.map((agent) => {
                const meta = SUBAGENT_STATUS_META[agent.status];
                const dur =
                  agent.startedAt !== undefined && agent.endedAt !== undefined
                    ? formatDuration(agent.endedAt - agent.startedAt)
                    : agent.durationMs !== undefined
                      ? formatDuration(agent.durationMs)
                      : "";
                return (
                  <li
                    key={agent.taskId}
                    className="border-b border-slate-200 py-2 pl-3.5 pr-3 last:border-b-0 dark:border-white/[0.08]"
                  >
                    <div className="flex items-center gap-1.5 text-[10.5px]">
                      <span className={cn("flex items-center gap-1 font-semibold", meta.cls)}>
                        <PiRobot size={11} />
                        {t(meta.labelKey)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-[11px] text-content">
                        {agent.description}
                      </span>
                      {dur && <span className="shrink-0 text-[10px] tabular-nums text-content-subtle">{dur}</span>}
                    </div>
                    {agent.error && (
                      <p className="mt-0.5 truncate text-[10px] text-danger" title={agent.error}>
                        {agent.error}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    );
  }

  /* ── running: the live bar ── */
  return (
    <div className="mt-1.5 px-[var(--chat-gutter)]" data-testid="background-tasks-bar">
      <div className="mx-auto max-w-5xl">
        <div className="overflow-hidden rounded-xl border border-accent/25 bg-accent/[0.06]">
          <div className="flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-semibold text-accent">
            <span className="apple-live-dot bg-accent" />
            <span>{t("chatStream.background.runningCount", { n: runningCount })}</span>
          </div>
          <ul className="border-t border-accent/15">
            {services.map((svc) => {
              const dur = formatDuration(now - (svc.startedAt ?? now));
              return (
                <li
                  key={svc.key}
                  className="group border-b border-accent/10 py-1.5 pl-2.5 pr-2.5 last:border-b-0 last:pb-2"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="apple-live-dot bg-success shrink-0" />
                    <span className="flex shrink-0 items-center gap-1 rounded-md bg-success/15 px-1.5 py-0.5 font-mono text-[9.5px] font-semibold text-success">
                      <IconServer size={9} />
                      :{svc.port}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-[11px] text-content"
                      title={svc.commandLine || svc.name}
                    >
                      {svc.commandLine || svc.name}
                    </span>
                    <span className="shrink-0 rounded bg-surface/60 px-1 py-0.5 font-mono text-[9.5px] tabular-nums text-content-subtle">
                      PID {svc.pid}
                    </span>
                    <span className="shrink-0 text-[10px] tabular-nums text-content-subtle">{dur}</span>
                    {onOpenService && (
                      <button
                        type="button"
                        onClick={() => onOpenService(svc)}
                        title={t("chatStream.service.openTitle", { port: svc.port })}
                        className="flex shrink-0 items-center gap-1 rounded-lg border border-success/30 bg-success/10 px-2 py-0.5 text-[10.5px] font-semibold text-success transition-all hover:bg-success/20 active:scale-95"
                      >
                        <IconExternalLink size={10} />
                        {t("chatStream.service.open")}
                      </button>
                    )}
                    {onStopService && (
                      <button
                        type="button"
                        onClick={() => onStopService(svc)}
                        title={t("chatStream.service.stopTitle", { port: svc.port })}
                        className="flex shrink-0 items-center gap-1 rounded-lg border border-danger/30 bg-danger/10 px-2 py-0.5 text-[10.5px] font-semibold text-danger transition-all hover:bg-danger/20 active:scale-95"
                      >
                        <IconPlayerStop size={10} />
                        {t("chatStream.service.stop")}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
            {runningBash.map((task) => {
              const tail = lastOutputLine(task.output);
              const dur = formatDuration(now - (task.startedAt ?? now));
              const outputOpen = Boolean(openOutputs[task.taskId]);
              return (
                <li
                  key={task.taskId}
                  className="group border-b border-accent/10 py-1.5 pl-2.5 pr-2.5 last:border-b-0 last:pb-2"
                >
                  <div className="flex items-center gap-1.5">
                    <IconLoader2 size={11} className="shrink-0 animate-spin text-accent" />
                    <span className="shrink-0 rounded-md bg-accent/15 px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-accent">
                      {t("chatStream.background.command")}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-[11px] text-content"
                      title={task.description}
                    >
                      {task.description || t("chatStream.bashTask.noCommand")}
                    </span>
                    {task.pid !== undefined && (
                      <span className="shrink-0 rounded bg-surface/60 px-1 py-0.5 font-mono text-[9.5px] tabular-nums text-content-subtle">
                        PID {task.pid}
                      </span>
                    )}
                    <span className="shrink-0 text-[10px] tabular-nums text-content-subtle">{dur}</span>
                    {task.output && (
                      <button
                        type="button"
                        onClick={() => toggleOutput(task.taskId)}
                        title={t("chatStream.bashTask.outputTitle")}
                        className={cn(
                          "flex shrink-0 items-center gap-0.5 rounded-lg border px-1.5 py-0.5 text-[10px] font-semibold transition-all active:scale-95",
                          outputOpen
                            ? "border-accent/40 bg-accent/15 text-accent"
                            : "border-edge/70 bg-surface/60 text-content-muted hover:border-accent/40 hover:text-content",
                        )}
                      >
                        <IconChevronDown size={10} className={cn("transition-transform", outputOpen && "rotate-180")} />
                        {t("chatStream.bashTask.output")}
                      </button>
                    )}
                    {onStopBashTask && (
                      <button
                        type="button"
                        onClick={() => onStopBashTask(task)}
                        title={t("chatStream.bashTask.stopTitle")}
                        className="flex shrink-0 items-center gap-1 rounded-lg border border-danger/30 bg-danger/10 px-2 py-0.5 text-[10.5px] font-semibold text-danger transition-all hover:bg-danger/20 active:scale-95"
                      >
                        <IconPlayerStop size={10} />
                        {t("chatStream.bashTask.stop")}
                      </button>
                    )}
                  </div>
                  {tail && !outputOpen && (
                    <p
                      className="mt-0.5 truncate pl-[18px] font-mono text-[10px] text-content-subtle"
                      title={`${t("chatStream.background.lastOutput")}: ${tail}`}
                    >
                      {tail}
                    </p>
                  )}
                  {task.output && outputOpen && (
                    <div className="mt-1.5 pl-[18px]">
                      {task.outputTruncated && (
                        <p className="mb-1 text-[9.5px] font-medium text-content-subtle">
                          {t("chatStream.bashTask.outputTruncated")}
                        </p>
                      )}
                      <pre className="max-h-56 overflow-auto rounded-lg border border-edge/60 bg-surface/80 p-2 font-mono text-[10px] leading-relaxed break-all whitespace-pre-wrap text-content-muted">
                        {task.output}
                      </pre>
                    </div>
                  )}
                </li>
              );
            })}
            {runningSubs.map((agent) => {
              const dur = formatDuration(now - (agent.startedAt ?? now));
              return (
                <li
                  key={agent.taskId}
                  className="group border-b border-accent/10 py-1.5 pl-2.5 pr-2.5 last:border-b-0 last:pb-2"
                >
                  <div className="flex items-center gap-1.5">
                    <span className="apple-live-dot bg-warning shrink-0" />
                    <span className="flex shrink-0 items-center gap-1 rounded-md bg-warning/15 px-1.5 py-0.5 text-[9.5px] font-semibold uppercase tracking-wide text-warning">
                      <PiRobot size={9} />
                      {t("chatStream.background.subagent")}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-[11px] text-content"
                      title={agent.description}
                    >
                      {agent.description}
                    </span>
                    <span className="shrink-0 text-[10px] tabular-nums text-content-subtle">{dur}</span>
                    {onStopSubagent && (
                      <button
                        type="button"
                        onClick={() => onStopSubagent(agent)}
                        title={t("chatStream.bashTask.stopTitle")}
                        className="flex shrink-0 items-center gap-1 rounded-lg border border-danger/30 bg-danger/10 px-2 py-0.5 text-[10.5px] font-semibold text-danger transition-all hover:bg-danger/20 active:scale-95"
                      >
                        <IconPlayerStop size={10} />
                        {t("chatStream.bashTask.stop")}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {onOpenNode && hasAny > 0 && (
            <button
              type="button"
              onClick={() =>
                onOpenNode(
                  services.length > 0
                    ? "services"
                    : runningBash.length > 0
                      ? "commands"
                      : "subagents",
                )
              }
              className="w-full border-t border-accent/15 px-2.5 py-1 text-[10px] font-medium text-accent/80 transition-colors hover:bg-accent/10 hover:text-accent"
            >
              {t("chatStream.background.openConsole")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
