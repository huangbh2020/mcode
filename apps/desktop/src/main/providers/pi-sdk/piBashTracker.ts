/**
 * Live bash-task tracking for the Pi provider — mirrors Pi bash executions
 * into the shared `bash-tasks.update` channel (「运行命令」panel) with live
 * output and per-command stop.
 *
 * Supports two modes:
 *   1. Event-driven RPC mode (`onToolStart` / `onToolUpdate` / `onToolEnd`):
 *      Pi CLI `--mode rpc` streams `tool_execution_start`,
 *      `tool_execution_update`, and `tool_execution_end` events; `stopTask`
 *      invokes the RPC `{ type: "abort_bash" }` callback.
 *   2. Direct `BashOperations` wrapper (`wrapOperations`): retained for
 *      head-less unit/smoke verification (`pi-bash-tracker-smoke`).
 */
import type { BashTaskSnapshot, BashTasksEvent, RuntimeEvent } from "@contracts/runtime";
import { TASK_OUTPUT_CAP_BYTES, stripAnsiEscapes } from "@main/lib/taskOutputFile.js";

export interface BashOperations {
  exec: (
    command: string,
    cwd: string,
    options: {
      onData: (data: Buffer) => void;
      signal?: AbortSignal;
      timeout?: number;
      env?: NodeJS.ProcessEnv;
    },
  ) => Promise<{ exitCode: number | null }>;
}

const FLUSH_QUIET_MS = 400;
const LIVE_TAIL_CAP = TASK_OUTPUT_CAP_BYTES;

interface ExecState {
  snapshot: BashTaskSnapshot;
  controller: AbortController;
  chunks: Buffer[];
  bufferedBytes: number;
  totalBytes: number;
  dirty: boolean;
  rpcToolCallId?: string;
}

export interface PiBashTracker {
  wrapOperations(base: BashOperations): BashOperations;
  onRpcBashStart(toolCallId: string, command: string): void;
  onRpcBashUpdate(toolCallId: string, text: string): void;
  onRpcBashEnd(toolCallId: string, isError: boolean, resultText?: string): void;
  stopTask(taskId: string): boolean;
  dispose(): void;
}

function extractResultText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const content = (raw as { content?: unknown }).content;
    if (Array.isArray(content)) {
      return content
        .map((c) =>
          c && typeof c === "object" && (c as { type?: string }).type === "text"
            ? ((c as { text?: string }).text ?? "")
            : "",
        )
        .filter(Boolean)
        .join("\n");
    }
  }
  return "";
}

export function extractBashResultText(raw: unknown): string {
  return extractResultText(raw);
}

export function createPiBashTracker(
  sessionId: string,
  emit: (e: RuntimeEvent) => void,
  onAbortRpcBash?: () => void,
): PiBashTracker {
  const execs = new Map<string, ExecState>();
  const byToolCallId = new Map<string, ExecState>();
  let seq = 0;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const roster = (): BashTaskSnapshot[] => Array.from(execs.values()).map((s) => s.snapshot);

  const refreshOutput = (st: ExecState): void => {
    st.dirty = false;
    if (st.rpcToolCallId !== undefined) return;
    const buf = Buffer.concat(st.chunks);
    const text = stripAnsiEscapes(buf.toString("utf8")).replace(/\r\n/g, "\n").trimEnd();
    st.snapshot = {
      ...st.snapshot,
      output: text || undefined,
      outputTruncated: st.totalBytes > buf.length ? true : undefined,
    };
  };

  const flushNow = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    for (const st of execs.values()) {
      if (st.dirty && st.snapshot.status === "running") refreshOutput(st);
    }
    emit({ type: "bash-tasks.update", sessionId, tasks: roster() } satisfies BashTasksEvent);
  };

  const scheduleFlush = (): void => {
    if (flushTimer !== null) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushNow();
    }, FLUSH_QUIET_MS);
  };

  const trimChunks = (st: ExecState): void => {
    let kept = st.bufferedBytes;
    while (kept > LIVE_TAIL_CAP && st.chunks.length > 1) {
      kept -= st.chunks[0].length;
      st.chunks.shift();
    }
    st.bufferedBytes = kept;
  };

  const settle = (
    st: ExecState,
    status: BashTaskSnapshot["status"],
    error?: string,
  ): void => {
    if (st.snapshot.status !== "running") return;
    refreshOutput(st);
    st.snapshot = {
      ...st.snapshot,
      status,
      endedAt: Date.now(),
      error,
    };
    execs.set(st.snapshot.taskId, st);
    flushNow();
  };

  return {
    onRpcBashStart(toolCallId: string, command: string): void {
      const taskId = `pi-bash-${++seq}`;
      const controller = new AbortController();
      const st: ExecState = {
        snapshot: {
          taskId,
          description: command,
          status: "running",
          startedAt: Date.now(),
        },
        controller,
        chunks: [],
        bufferedBytes: 0,
        totalBytes: 0,
        dirty: false,
        rpcToolCallId: toolCallId,
      };
      execs.set(taskId, st);
      byToolCallId.set(toolCallId, st);
      flushNow();
    },

    onRpcBashUpdate(toolCallId: string, text: string): void {
      const st = byToolCallId.get(toolCallId);
      if (!st || st.snapshot.status !== "running") return;
      const cleaned = stripAnsiEscapes(text).replace(/\r\n/g, "\n").trimEnd();
      const bytes = Buffer.byteLength(cleaned, "utf8");
      const truncated = bytes > LIVE_TAIL_CAP;
      const tail = truncated
        ? Buffer.from(cleaned, "utf8").subarray(bytes - LIVE_TAIL_CAP).toString("utf8")
        : cleaned;
      st.snapshot = {
        ...st.snapshot,
        output: tail || undefined,
        outputTruncated: truncated ? true : undefined,
      };
      scheduleFlush();
    },

    onRpcBashEnd(toolCallId: string, isError: boolean, resultText?: string): void {
      const st = byToolCallId.get(toolCallId);
      if (!st) return;
      byToolCallId.delete(toolCallId);
      if (resultText !== undefined) {
        const cleaned = stripAnsiEscapes(resultText).replace(/\r\n/g, "\n").trimEnd();
        const bytes = Buffer.byteLength(cleaned, "utf8");
        const truncated = bytes > LIVE_TAIL_CAP;
        const tail = truncated
          ? Buffer.from(cleaned, "utf8").subarray(bytes - LIVE_TAIL_CAP).toString("utf8")
          : cleaned;
        st.snapshot = {
          ...st.snapshot,
          output: tail || st.snapshot.output,
          outputTruncated: truncated ? true : st.snapshot.outputTruncated,
        };
      }
      if (st.controller.signal.aborted) {
        settle(st, "killed");
      } else if (isError) {
        settle(st, "failed", "command failed");
      } else {
        settle(st, "completed");
      }
    },

    wrapOperations(base: BashOperations): BashOperations {
      return {
        exec: (command, cwd, options) => {
          const taskId = `pi-bash-${++seq}`;
          const controller = new AbortController();
          const st: ExecState = {
            snapshot: {
              taskId,
              description: command,
              status: "running",
              startedAt: Date.now(),
            },
            controller,
            chunks: [],
            bufferedBytes: 0,
            totalBytes: 0,
            dirty: false,
          };
          execs.set(taskId, st);
          flushNow();

          const outer = options.signal;
          const onOuterAbort = () => controller.abort();
          if (outer?.aborted) controller.abort();
          outer?.addEventListener("abort", onOuterAbort, { once: true });

          const onData = (data: Buffer): void => {
            options.onData(data);
            st.chunks.push(data);
            st.bufferedBytes += data.length;
            st.totalBytes += data.length;
            st.dirty = true;
            trimChunks(st);
            scheduleFlush();
          };

          return base
            .exec(command, cwd, { ...options, signal: controller.signal, onData })
            .then((res) => {
              if (controller.signal.aborted) settle(st, "killed");
              else if (res.exitCode == null) settle(st, "killed");
              else if (res.exitCode === 0) settle(st, "completed");
              else settle(st, "failed", `exit ${res.exitCode}`);
              return res;
            })
            .catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              if (msg === "aborted" || controller.signal.aborted) settle(st, "killed");
              else settle(st, "failed", msg);
              throw err;
            })
            .finally(() => {
              outer?.removeEventListener("abort", onOuterAbort);
            });
        },
      };
    },

    stopTask(taskId: string): boolean {
      const st = execs.get(taskId);
      if (!st || st.snapshot.status !== "running") return false;
      st.controller.abort();
      if (st.rpcToolCallId !== undefined) {
        onAbortRpcBash?.();
      }
      return true;
    },

    dispose(): void {
      for (const st of execs.values()) {
        if (st.snapshot.status === "running") {
          settle(st, "killed");
        }
      }
      flushNow();
    },
  };
}
