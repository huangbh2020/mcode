/**
 * Direct stdio NDJSON transport for `pi --mode rpc`.
 *
 * One `PiRpcTransport` owns one `pi` child process. Commands (`prompt`,
 * `abort`, `abort_bash`, `get_state`, `get_session_stats`, `set_model`, …)
 * are written to stdin with unique correlation ids; responses resolve pending
 * promises, extension UI requests are answered (auto-dismissed for headless
 * safety unless handled), and `AgentSessionEvent` frames are pushed to the
 * active turn's event listener.
 *
 * Pure node (no electron, no `@main/*`) so smoke scripts can bundle it directly.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { trackAgentHostChild } from "../../lib/agentHostRegistry.js";
import type {
  PiAgentSessionEvent,
  PiExtensionUiRequest,
  PiRpcCommand,
  PiRpcResponse,
} from "./piRpcTypes.js";

export interface PiRpcLog {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface PiRpcTransportOptions {
  command: string;
  preArgs?: string[];
  args: string[];
  cwd: string;
  shell?: boolean;
  env: NodeJS.ProcessEnv;
  abortController?: AbortController;
  eofGraceMs?: number;
  hardKill?: (child: ChildProcess) => void;
  stderr?: (data: string) => void;
  onEvent?: (event: PiAgentSessionEvent) => void;
  onExtensionUiRequest?: (
    req: PiExtensionUiRequest,
  ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  onUnexpectedExit?: (err: Error) => void;
  log?: PiRpcLog;
}

const STDERR_TAIL_CHARS = 2048;
const EXIT_WAIT_MS = 5_000;
const TERM_TO_KILL_MS = 5_000;

interface PendingCommand {
  command: string;
  resolve: (data: unknown) => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout;
}

export class PiRpcClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PiRpcClosedError";
  }
}

export class PiRpcTransport {
  private readonly child: ChildProcess;
  private readonly ac?: AbortController;
  private readonly log?: PiRpcLog;
  private readonly pending = new Map<string, PendingCommand>();
  private eventHandler?: (event: PiAgentSessionEvent) => void;
  private unexpectedExitHandler?: (err: Error) => void;
  private stderrTail = "";
  private spawnError: Error | null = null;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private stdoutClosed = false;
  private finalized = false;
  private closeRequested = false;
  private exitError: Error | null = null;
  private readonly killTimers: NodeJS.Timeout[] = [];
  private readonly settledPromise: Promise<void>;
  private markSettled!: () => void;
  private readonly onAbort = () => this.close();

  constructor(private readonly opts: PiRpcTransportOptions) {
    this.ac = opts.abortController;
    this.log = opts.log;
    this.eventHandler = opts.onEvent;
    this.unexpectedExitHandler = opts.onUnexpectedExit;
    this.settledPromise = new Promise((resolve) => {
      this.markSettled = resolve;
    });

    const fullArgs = [...(opts.preArgs ?? []), ...opts.args];
    this.child = spawn(opts.command, fullArgs, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: opts.shell,
    });
    trackAgentHostChild(this.child);

    this.child.stdin?.on("error", (err: NodeJS.ErrnoException) => {
      this.log?.warn(`pi cli: stdin write failed (child likely exited): ${err.code ?? err.message}`);
    });

    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
      opts.stderr?.(chunk);
    });

    const rl = createInterface({ input: this.child.stdout!, crlfDelay: Infinity });
    rl.on("line", (line) => this.onLine(line));
    rl.on("close", () => {
      this.stdoutClosed = true;
      void this.settle();
    });

    this.child.on("error", (err: NodeJS.ErrnoException) => {
      this.spawnError = new PiRpcClosedError(`Failed to spawn Pi CLI process: ${err.message}`);
      this.log?.error(`pi cli: process error: ${err.message}`);
      void this.settle();
    });

    this.child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      this.clearKillTimers();
      void this.settle();
    });

    if (this.ac) {
      this.ac.signal.addEventListener("abort", this.onAbort, { once: true });
      if (this.ac.signal.aborted) this.close();
    }
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get closed(): Promise<void> {
    return this.settledPromise;
  }

  get lastStderr(): string {
    return this.stderrTail.trim();
  }

  isWritable(): boolean {
    const stdin = this.child.stdin;
    return !!stdin && !stdin.writableEnded && !stdin.destroyed && !this.finalized;
  }

  setEventHandler(handler: ((event: PiAgentSessionEvent) => void) | undefined): void {
    this.eventHandler = handler;
  }

  setUnexpectedExitHandler(handler: ((err: Error) => void) | undefined): void {
    this.unexpectedExitHandler = handler;
  }

  writeLine(frame: unknown): boolean {
    const stdin = this.child.stdin;
    if (!stdin || stdin.writableEnded || stdin.destroyed) return false;
    try {
      stdin.write(`${JSON.stringify(frame)}\n`);
      return true;
    } catch (err) {
      this.log?.warn(`pi cli: failed to write to stdin: ${(err as Error).message}`);
      return false;
    }
  }

  request<T = unknown>(command: PiRpcCommand, timeoutMs = 30_000): Promise<T> {
    if (this.exitError) return Promise.reject(this.exitError);
    if (this.finalized) return Promise.reject(new PiRpcClosedError("Pi CLI process closed"));
    const id = command.id ?? randomUUID();
    const payload = { ...command, id };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pi RPC command "${command.type}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        command: command.type,
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      });
      if (!this.writeLine(payload)) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new PiRpcClosedError("Pi CLI stdin is closed"));
      }
    });
  }

  endInput(): void {
    const stdin = this.child.stdin;
    if (stdin && !stdin.writableEnded) stdin.end();
  }

  close(): void {
    if (this.closeRequested) return;
    this.closeRequested = true;
    this.endInput();
    if (this.exitInfo || this.spawnError) return;
    const graceMs = this.opts.eofGraceMs ?? 2_000;
    const graceTimer = setTimeout(() => {
      if (this.exitInfo || this.spawnError) return;
      this.forceTerminate();
    }, graceMs);
    this.killTimers.push(graceTimer);
  }

  private forceTerminate(): void {
    if (this.exitInfo || this.spawnError) return;
    if (this.opts.hardKill) {
      try {
        this.opts.hardKill(this.child);
      } catch {
        /* ignore */
      }
      return;
    }
    try {
      if (process.platform === "win32") {
        this.child.kill("SIGKILL");
      } else {
        this.child.kill("SIGTERM");
        const killTimer = setTimeout(() => {
          if (!this.exitInfo) {
            try {
              this.child.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }
        }, TERM_TO_KILL_MS);
        this.killTimers.push(killTimer);
      }
    } catch {
      /* ignore */
    }
  }

  private clearKillTimers(): void {
    for (const t of this.killTimers.splice(0)) clearTimeout(t);
  }

  private onLine(raw: string): void {
    const line = raw.trim();
    if (!line) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      this.log?.warn(`pi cli: non-JSON stdout line ignored: ${line.slice(0, 160)}`);
      return;
    }

    if (parsed.type === "response") {
      const resp = parsed as unknown as PiRpcResponse;
      if (resp.id && this.pending.has(resp.id)) {
        const entry = this.pending.get(resp.id)!;
        this.pending.delete(resp.id);
        clearTimeout(entry.timer);
        if (resp.success) {
          entry.resolve(resp.data);
        } else {
          entry.reject(new Error(resp.error || `Pi RPC command "${resp.command}" failed`));
        }
      }
      return;
    }

    if (parsed.type === "extension_ui_request") {
      void this.handleExtensionUiRequest(parsed as unknown as PiExtensionUiRequest);
      return;
    }

    this.eventHandler?.(parsed as unknown as PiAgentSessionEvent);
  }

  private async handleExtensionUiRequest(req: PiExtensionUiRequest): Promise<void> {
    if (req.method === "notify") {
      this.log?.info(`pi ext-ui [${req.notifyType ?? "info"}]: ${req.message ?? ""}`);
      return;
    }
    if (req.method === "setStatus" || req.method === "setWidget" || req.method === "setTitle" || req.method === "set_editor_text") {
      return;
    }
    // Blocking UI prompts (select/confirm/input/editor): allow host handler or
    // auto-cancel so an external extension can never wedge the headless RPC loop.
    let reply: Record<string, unknown> | undefined;
    if (this.opts.onExtensionUiRequest) {
      try {
        reply = await this.opts.onExtensionUiRequest(req);
      } catch (err) {
        this.log?.warn(`pi ext-ui handler failed (${req.method}): ${(err as Error).message}`);
      }
    }
    this.writeLine(
      reply
        ? { type: "extension_ui_response", id: req.id, ...reply }
        : { type: "extension_ui_response", id: req.id, cancelled: true },
    );
  }

  private async settle(): Promise<void> {
    if (this.finalized) return;
    if (!this.stdoutClosed && !this.spawnError) return;
    if (!this.exitInfo && !this.spawnError) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, EXIT_WAIT_MS);
        this.child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    if (this.finalized) return;
    this.finalized = true;
    this.clearKillTimers();
    if (this.ac) this.ac.signal.removeEventListener("abort", this.onAbort);

    let err: Error | null = null;
    if (this.spawnError) {
      err = this.spawnError;
    } else if (this.exitInfo && (this.exitInfo.code !== 0 && this.exitInfo.code !== null || this.exitInfo.signal)) {
      const detail = this.stderrTail.trim();
      const statusText = this.exitInfo.signal
        ? `signal ${this.exitInfo.signal}`
        : `exit code ${this.exitInfo.code}`;
      err = new PiRpcClosedError(
        detail ? `Pi CLI exited (${statusText}): ${detail}` : `Pi CLI exited (${statusText})`,
      );
    } else if (!this.closeRequested) {
      err = new PiRpcClosedError("Pi CLI exited unexpectedly");
    }

    if (err) this.exitError = err;
    const rejectErr = err ?? new PiRpcClosedError("Pi CLI process closed");
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(rejectErr);
      this.pending.delete(id);
    }

    if (err && !this.closeRequested) {
      this.unexpectedExitHandler?.(err);
    }
    this.markSettled();
  }
}
