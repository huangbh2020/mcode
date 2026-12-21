/**
 * Antigravity ACP background-command tracker — session-scoped, turn-independent.
 *
 * Bridges `agy acp`'s `run_command` (foreground + backgrounded via
 * `WaitMsBeforeAsync` / `IsDaemon`) and `manage_task` tools, plus on-disk
 * `.system_generated/tasks/task-N.log` and `.system_generated/logs/transcript.jsonl`
 * completion notifications, into Mcode's provider-neutral `bash-tasks.update`
 * roster so `BackgroundTasksBar` and `ActivityConsole` show live status,
 * duration, real-time log tail, and honest failure/exit codes.
 *
 * Pure Node (no Electron imports) so headless smoke tests can exercise it directly.
 */
import { open } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BashTaskSnapshot, RuntimeEvent, TurnDoneReason } from "@contracts/runtime";
import { readTaskOutputTail, stripAnsiEscapes } from "@main/lib/taskOutputFile.js";

const DEFAULT_POLL_MS = 2_500;
const OUTPUT_TAIL_BYTES = 16 * 1024;

const BG_TASK_ID_RE = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/i;
const BG_LOG_PATH_RE = /(?:Task logs are available at|Log):\s*([^\s\r\n]+)/i;
const EXIT_CODE_RE = /Command exited with code\s+(-?\d+)/i;
const MANAGE_STATUS_TASK_RE = /^Task:\s*([^\s\r\n]+)/im;
const MANAGE_STATUS_STATE_RE = /^Status:\s*([A-Z_]+)/im;
const SYSTEM_TASK_FINISHED_RE = /Task id\s+"([^"]+)"\s+finished with result:/i;
const SYSTEM_SENDER_RE = /\bsender=([^\s\]]+)/i;

export interface AntigravityBackgroundTrackerDeps {
  sessionId: string;
  acpSessionId: string;
  appDataRoot?: string;
  emit: (e: RuntimeEvent) => void;
  pollMs?: number;
  now?: () => number;
}

interface TrackedAgyCommand {
  taskId: string;
  toolUseId?: string;
  description: string;
  status: BashTaskSnapshot["status"];
  isBackgrounded: boolean;
  startedAt: number;
  endedAt?: number;
  exitCode?: number;
  error?: string;
  output?: string;
  outputTruncated?: boolean;
  logFile?: string;
  finalOutputFetched?: boolean;
}

export function isManageTaskTool(nameOrTitle: string | undefined): boolean {
  if (!nameOrTitle) return false;
  return /\bmanage[_\s]?task\b/i.test(nameOrTitle);
}

/** Convert a `file:///C:/...` URI or raw path from `agy` tool output into a
 *  local filesystem path. Returns undefined for empty/unparseable values. */
export function resolveAgyLogFilePath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/[.,;)]+$/, "");
  if (!trimmed) return undefined;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return trimmed.replace(/^file:\/\/\/?/i, "");
    }
  }
  return trimmed;
}

/** Parse `run_command` tool output for background-task handoff metadata. */
export function parseAgyBackgroundNotice(text: string): {
  taskId?: string;
  logFile?: string;
  initialLog?: string;
} | null {
  const idMatch = BG_TASK_ID_RE.exec(text);
  if (!idMatch?.[1]) return null;
  const taskId = idMatch[1].trim();
  const logMatch = BG_LOG_PATH_RE.exec(text);
  const logFile = resolveAgyLogFilePath(logMatch?.[1]);
  const logOutIdx = text.indexOf("Log output:");
  const initialLog =
    logOutIdx >= 0 ? text.slice(logOutIdx + "Log output:".length).trim() : undefined;
  return { taskId, logFile, initialLog: initialLog || undefined };
}

/** Parse an `agy` `SYSTEM_MESSAGE` completion entry from `transcript.jsonl`. */
export function parseAgyTaskCompletionMessage(content: string): {
  taskId: string;
  status: "completed" | "failed" | "killed";
  exitCode?: number;
  error?: string;
  logFile?: string;
} | null {
  const finishedMatch = SYSTEM_TASK_FINISHED_RE.exec(content);
  if (!finishedMatch?.[1]) return null;
  const taskId = finishedMatch[1].trim();
  const body = content.slice(finishedMatch.index + finishedMatch[0].length);
  const exitMatch = EXIT_CODE_RE.exec(body);
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  const logMatch = BG_LOG_PATH_RE.exec(body);
  const logFile = resolveAgyLogFilePath(logMatch?.[1]);

  let status: "completed" | "failed" | "killed" = "completed";
  let error: string | undefined;
  if (exitCode !== undefined && Number.isFinite(exitCode)) {
    if (exitCode !== 0) {
      status = "failed";
      error = `Exited with code ${exitCode}`;
    }
  } else if (/\b(?:killed|terminated|cancelled|canceled|aborted)\b/i.test(body)) {
    status = "killed";
  } else if (/\b(?:timed?\s*out|failed|error)\b/i.test(body)) {
    status = "failed";
    if (/\btimed?\s*out\b/i.test(body)) error = "Command timed out";
  }
  return {
    taskId,
    status,
    ...(exitCode !== undefined && Number.isFinite(exitCode) ? { exitCode } : {}),
    ...(error ? { error } : {}),
    ...(logFile ? { logFile } : {}),
  };
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val != null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function firstStr(rec: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!rec) return undefined;
  for (const k of keys) {
    const v = rec[k];
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function stringifyOutput(output: unknown): string {
  if (typeof output === "string") return output;
  if (output == null) return "";
  try {
    return JSON.stringify(output);
  } catch {
    return String(output);
  }
}

export class AntigravityBackgroundTaskTracker {
  private emitFn: (e: RuntimeEvent) => void;
  private readonly now: () => number;
  private readonly pollMs: number;
  private readonly tasks = new Map<string, TrackedAgyCommand>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollInFlight: Promise<void> | null = null;
  private transcriptByteOffset = 0;
  private transcriptPartialLine = "";
  private disposed = false;
  private emittedAny = false;

  constructor(private readonly deps: AntigravityBackgroundTrackerDeps) {
    this.emitFn = deps.emit;
    this.now = deps.now ?? (() => Date.now());
    this.pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  }

  rebindEmit(emit: (e: RuntimeEvent) => void): void {
    this.emitFn = emit;
  }

  hasRunningBackground(): boolean {
    for (const t of this.tasks.values()) {
      if (t.status === "running" && t.isBackgrounded) return true;
    }
    return false;
  }

  private findByToolCallId(toolCallId: string): [string, TrackedAgyCommand] | null {
    const direct = this.tasks.get(toolCallId);
    if (direct) return [toolCallId, direct];
    for (const [k, t] of this.tasks) {
      if (t.toolUseId === toolCallId) return [k, t];
    }
    return null;
  }

  private findByTaskId(taskId: string): [string, TrackedAgyCommand] | null {
    const direct = this.tasks.get(taskId);
    if (direct) return [taskId, direct];
    for (const [k, t] of this.tasks) {
      if (t.taskId === taskId || t.taskId.endsWith(`/${taskId}`)) return [k, t];
    }
    return null;
  }

  onBashToolStart(toolCallId: string, command: string, isDaemon = false): void {
    if (this.disposed) return;
    const existing = this.findByToolCallId(toolCallId);
    if (existing) {
      this.onBashToolUpdate(toolCallId, command, isDaemon);
      return;
    }
    this.tasks.set(toolCallId, {
      taskId: toolCallId,
      toolUseId: toolCallId,
      description: command,
      status: "running",
      isBackgrounded: isDaemon,
      startedAt: this.now(),
    });
    this.flush();
  }

  onBashToolUpdate(toolCallId: string, command?: string, isDaemon?: boolean): void {
    if (this.disposed) return;
    const hit = this.findByToolCallId(toolCallId);
    if (!hit) return;
    const [, cur] = hit;
    let changed = false;
    if (command && command !== cur.description) {
      cur.description = command;
      changed = true;
    }
    if (isDaemon && !cur.isBackgrounded) {
      cur.isBackgrounded = true;
      changed = true;
    }
    if (changed) this.flush();
  }

  onBashToolEnd(
    toolCallId: string,
    failed: boolean,
    rawOutput: unknown,
    explicitExitCode?: number,
  ): void {
    if (this.disposed) return;
    const hit = this.findByToolCallId(toolCallId);
    if (!hit) return;
    const [key, cur] = hit;
    const outRec = asRecord(rawOutput);
    const structuredExit =
      typeof explicitExitCode === "number" && Number.isInteger(explicitExitCode)
        ? explicitExitCode
        : outRec && typeof outRec.exitCode === "number" && Number.isInteger(outRec.exitCode)
          ? outRec.exitCode
          : outRec && typeof outRec.exit_code === "number" && Number.isInteger(outRec.exit_code)
            ? outRec.exit_code
            : undefined;
    const text =
      typeof rawOutput === "string"
        ? rawOutput
        : outRec
          ? (firstStr(outRec, ["combinedOutput", "output", "stdout", "stderr", "text"]) ?? stringifyOutput(rawOutput))
          : stringifyOutput(rawOutput);

    if (!failed) {
      const bg = parseAgyBackgroundNotice(text);
      if (bg?.taskId) {
        if (key !== bg.taskId) {
          this.tasks.delete(key);
        }
        cur.taskId = bg.taskId;
        cur.isBackgrounded = true;
        cur.status = "running";
        cur.endedAt = undefined;
        cur.finalOutputFetched = false;
        if (bg.logFile) cur.logFile = bg.logFile;
        if (bg.initialLog) {
          const cleaned = stripAnsiEscapes(bg.initialLog).replace(/\r\n/g, "\n").trimEnd();
          if (cleaned) {
            cur.output = cleaned.slice(-OUTPUT_TAIL_BYTES);
            cur.outputTruncated = cleaned.length > OUTPUT_TAIL_BYTES || undefined;
          }
        }
        this.tasks.set(bg.taskId, cur);
        this.flush();
        this.ensurePolling();
        void this.pollOnce();
        return;
      }
    }

    // Foreground command (or immediate launch failure): settle now.
    const exitMatch = EXIT_CODE_RE.exec(text);
    const exitCode = structuredExit ?? (exitMatch ? Number(exitMatch[1]) : undefined);
    const isErr = failed || (exitCode !== undefined && Number.isFinite(exitCode) && exitCode !== 0);
    cur.status = isErr ? "failed" : "completed";
    cur.endedAt = this.now();
    if (exitCode !== undefined && Number.isFinite(exitCode)) {
      cur.exitCode = exitCode;
      if (exitCode !== 0) cur.error = `Exited with code ${exitCode}`;
    } else if (failed) {
      cur.error = "Command failed";
    }
    const cleaned = stripAnsiEscapes(text).replace(/\r\n/g, "\n").trimEnd();
    if (cleaned) {
      cur.output = cleaned.slice(-OUTPUT_TAIL_BYTES);
      cur.outputTruncated = cleaned.length > OUTPUT_TAIL_BYTES || undefined;
    }
    cur.finalOutputFetched = true;
    this.flush();
  }

  onManageTask(rawInput: unknown, status?: string, rawOutput?: unknown): void {
    if (this.disposed) return;
    const rec = asRecord(rawInput);
    const action = firstStr(rec, ["Action", "action"])?.toLowerCase();
    const inputTaskId = firstStr(rec, ["TaskId", "taskId", "task_id"]);
    const text = stringifyOutput(rawOutput);

    if (action === "kill" && inputTaskId && status !== "failed") {
      const hit = this.findByTaskId(inputTaskId);
      if (hit && hit[1].status === "running") {
        hit[1].status = "killed";
        hit[1].endedAt = this.now();
        this.flush();
        void this.refreshLogTail(hit[1]).then((updated) => {
          hit[1].finalOutputFetched = true;
          if (updated) this.flush();
        });
        if (!this.hasRunningBackground()) this.stopPolling();
      }
      return;
    }

    if (action === "status" && status === "completed" && text) {
      const taskId = inputTaskId ?? MANAGE_STATUS_TASK_RE.exec(text)?.[1]?.trim();
      if (!taskId) return;
      const hit = this.findByTaskId(taskId);
      if (!hit) return;
      const [, cur] = hit;
      const logMatch = BG_LOG_PATH_RE.exec(text);
      const logFile = resolveAgyLogFilePath(logMatch?.[1]);
      if (logFile && !cur.logFile) cur.logFile = logFile;
      const stateStr = MANAGE_STATUS_STATE_RE.exec(text)?.[1]?.toUpperCase();
      if (!stateStr || stateStr === "RUNNING") return;
      if (cur.status === "running") {
        if (stateStr === "FAILED" || stateStr === "ERROR") {
          cur.status = "failed";
        } else if (stateStr === "KILLED" || stateStr === "CANCELLED" || stateStr === "CANCELED" || stateStr === "STOPPED") {
          cur.status = "killed";
        } else if (stateStr === "DONE" || stateStr === "COMPLETED") {
          cur.status = "completed";
        }
        cur.endedAt = this.now();
        this.flush();
        void this.refreshLogTail(cur).then((updated) => {
          cur.finalOutputFetched = true;
          if (updated) this.flush();
        });
        if (!this.hasRunningBackground()) this.stopPolling();
      }
    }
  }

  /** Called at the end of each logical turn. Settles any still-running
   *  foreground commands, while keeping backgrounded commands alive and
   *  continuously polled under the persistent `LiveAcpHost`. */
  onTurnFinalize(reason: TurnDoneReason): void {
    if (this.disposed) return;
    let changed = false;
    for (const t of this.tasks.values()) {
      if (t.status === "running" && !t.isBackgrounded) {
        t.status = reason === "interrupted" ? "killed" : reason === "error" ? "failed" : "completed";
        t.endedAt = this.now();
        t.finalOutputFetched = true;
        changed = true;
      }
    }
    if (changed) this.flush();
    if (this.hasRunningBackground()) {
      this.ensurePolling();
      void this.pollOnce();
    } else {
      this.stopPolling();
    }
  }

  /** Called when the `LiveAcpHost` transport closes or the session is disposed:
   *  background commands owned by `agy` die with the transport, so mark any
   *  still-running entries `killed` honestly and release timers. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopPolling();
    let changed = false;
    for (const t of this.tasks.values()) {
      if (t.status === "running") {
        t.status = "killed";
        t.endedAt = this.now();
        changed = true;
      }
    }
    if (changed) this.flush();
  }

  /* ── disk polling (task log tail + transcript completion notices) ── */

  private ensurePolling(): void {
    if (this.pollTimer || this.disposed) return;
    this.pollTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollMs);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async pollOnce(): Promise<void> {
    if (this.disposed) return;
    if (this.pollInFlight) return this.pollInFlight;
    this.pollInFlight = this.doPoll().finally(() => {
      this.pollInFlight = null;
    });
    return this.pollInFlight;
  }

  private async doPoll(): Promise<void> {
    let changed = false;
    if (this.deps.appDataRoot && this.hasRunningBackground()) {
      const transcriptChanged = await this.tailTranscriptNotices();
      if (transcriptChanged) changed = true;
    }
    for (const t of this.tasks.values()) {
      if (!t.isBackgrounded) continue;
      const needsFinal = t.status !== "running" && !t.finalOutputFetched;
      if (t.status !== "running" && !needsFinal) continue;
      const logUpdated = await this.refreshLogTail(t);
      if (logUpdated) changed = true;
      if (t.status !== "running") t.finalOutputFetched = true;
    }
    if (changed) this.flush();
    if (!this.hasRunningBackground()) {
      this.stopPolling();
    }
  }

  private async refreshLogTail(t: TrackedAgyCommand): Promise<boolean> {
    const filePath = t.logFile ?? this.inferTaskLogPath(t.taskId);
    if (!filePath) return false;
    const { output, truncated } = await readTaskOutputTail(filePath);
    if (!output) return false;
    const capped = output.slice(-OUTPUT_TAIL_BYTES);
    const trunc = truncated || output.length > OUTPUT_TAIL_BYTES || undefined;
    if (capped !== t.output || trunc !== t.outputTruncated) {
      t.output = capped;
      t.outputTruncated = trunc;
      return true;
    }
    return false;
  }

  private inferTaskLogPath(taskId: string): string | undefined {
    if (!this.deps.appDataRoot) return undefined;
    const slash = taskId.lastIndexOf("/");
    const baseName = slash >= 0 ? taskId.slice(slash + 1) : taskId;
    if (!/^task-\d+$/i.test(baseName)) return undefined;
    return join(
      this.deps.appDataRoot,
      "brain",
      this.deps.acpSessionId,
      ".system_generated",
      "tasks",
      `${baseName}.log`,
    );
  }

  /** Incrementally scan `<appDataRoot>/brain/<acpSessionId>/.system_generated/logs/transcript.jsonl`
   *  for `SYSTEM_MESSAGE` completion notices of running background tasks. */
  private async tailTranscriptNotices(): Promise<boolean> {
    if (!this.deps.appDataRoot) return false;
    const transcriptPath = join(
      this.deps.appDataRoot,
      "brain",
      this.deps.acpSessionId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    let fh: Awaited<ReturnType<typeof open>>;
    try {
      fh = await open(transcriptPath, "r");
    } catch {
      return false;
    }
    try {
      const size = (await fh.stat()).size;
      if (size <= this.transcriptByteOffset) return false;
      const toRead = size - this.transcriptByteOffset;
      const buf = Buffer.alloc(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, this.transcriptByteOffset);
      this.transcriptByteOffset += bytesRead;
      const text = this.transcriptPartialLine + buf.subarray(0, bytesRead).toString("utf8");
      const lines = text.split("\n");
      this.transcriptPartialLine = lines.pop() ?? "";

      let changed = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.includes("SYSTEM_MESSAGE")) continue;
        let parsed: { type?: string; content?: string; created_at?: string };
        try {
          parsed = JSON.parse(trimmed) as { type?: string; content?: string; created_at?: string };
        } catch {
          continue;
        }
        if (parsed.type !== "SYSTEM_MESSAGE" || typeof parsed.content !== "string") continue;
        const notice = parseAgyTaskCompletionMessage(parsed.content);
        if (!notice) {
          // Also check sender=<taskId> killed/error notices without standard phrasing
          const sender = SYSTEM_SENDER_RE.exec(parsed.content)?.[1];
          if (sender && /\bfinished\b|\bexited\b/i.test(parsed.content)) {
            const hit = this.findByTaskId(sender);
            if (hit && hit[1].status === "running") {
              hit[1].status = "completed";
              hit[1].endedAt = this.now();
              changed = true;
            }
          }
          continue;
        }
        const hit = this.findByTaskId(notice.taskId);
        if (!hit || hit[1].status !== "running") continue;
        const [, cur] = hit;
        cur.status = notice.status;
        const parsedTime = parsed.created_at ? Date.parse(parsed.created_at) : NaN;
        cur.endedAt = Number.isFinite(parsedTime) ? parsedTime : this.now();
        if (notice.exitCode !== undefined) cur.exitCode = notice.exitCode;
        if (notice.error) cur.error = notice.error;
        if (notice.logFile && !cur.logFile) cur.logFile = notice.logFile;
        changed = true;
      }
      return changed;
    } catch {
      return false;
    } finally {
      await fh.close().catch(() => {});
    }
  }

  flush(): void {
    if (this.tasks.size === 0 && !this.emittedAny) return;
    if (this.tasks.size > 0) this.emittedAny = true;
    const list: BashTaskSnapshot[] = [];
    for (const t of this.tasks.values()) {
      list.push({
        taskId: t.taskId,
        toolUseId: t.toolUseId,
        description: t.description,
        status: t.status,
        ...(t.isBackgrounded ? { isBackgrounded: true } : {}),
        startedAt: t.startedAt,
        endedAt: t.endedAt,
        ...(t.exitCode !== undefined ? { exitCode: t.exitCode } : {}),
        ...(t.error ? { error: t.error } : {}),
        ...(t.output ? { output: t.output, outputTruncated: t.outputTruncated } : {}),
      });
    }
    this.emitFn({
      type: "bash-tasks.update",
      sessionId: this.deps.sessionId,
      tasks: list,
    });
  }
}
