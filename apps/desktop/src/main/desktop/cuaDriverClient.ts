/**
 * Persistent stdio JSON-RPC 2.0 client for `cua-driver mcp`.
 *
 * Pure Node (no Electron / `@main/*` imports) so automated smoke tests can run
 * it directly against a fake driver executable.
 *
 * Design:
 * - Lazy single child process reused across sessions; restarts cleanly on crash
 *   or executable path change (e.g. after in-place driver update / rollback).
 * - NDJSON framing per MCP stdio transport specification.
 * - Per-request timeout & AbortSignal support (emergency stop cancels in-flight
 *   calls immediately and restarts the driver child if it was mid-action).
 * - `probeCuaDriverExecutable` serves as the pre-activation Smoke Gate during
 *   install/update: checks `--version` AND performs a live MCP `initialize` +
 *   `tools/list` handshake before promoting a downloaded version.
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface McpCallToolResult {
  content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
    | Record<string, unknown>
  >;
  isError?: boolean;
}

export interface CuaDriverLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onAbort?: () => void;
  signal?: AbortSignal;
}

const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const INIT_TIMEOUT_MS = 15_000;
const PROTOCOL_VERSION = "2025-06-18";

const NOOP_LOG: CuaDriverLogger = {
  info() {},
  warn() {},
  error() {},
};

/** Parse semver-like `X.Y.Z` out of `--version` output (e.g. `cua-driver 0.73.1`). */
export function parseDriverVersionOutput(output: string): string | null {
  const m = output.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return m ? m[1] : null;
}

/** Run `<exe> --version` with a short timeout; returns parsed version or null. */
export async function probeDriverVersion(
  exePath: string,
  timeoutMs = 5_000,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v: string | null) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    let child: ChildProcess;
    try {
      child = spawn(exePath, ["--version"], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch {
      finish(null);
      return;
    }
    let out = "";
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf-8");
    });
    child.once("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        finish(null);
        return;
      }
      finish(parseDriverVersionOutput(out));
    });
  });
}

const LIST_ONLY_IDLE_SHUTDOWN_MS = 30_000;
const TOOL_IDLE_SHUTDOWN_MS = 3 * 60_000;

export class CuaDriverClient {
  private exePath: string | null = null;
  private extraArgs: string[] = [];
  private child: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stdoutBuf = "";
  private cachedTools: McpToolDescriptor[] | null = null;
  private cachedInstructions: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private usedToolSinceStart = false;
  private log: CuaDriverLogger;

  constructor(opts?: {
    exePath?: string;
    args?: string[];
    log?: CuaDriverLogger;
  }) {
    this.exePath = opts?.exePath ?? null;
    this.extraArgs = opts?.args ?? ["mcp"];
    this.log = opts?.log ?? NOOP_LOG;
  }

  /** Update the target executable path; restarts the running child if changed. */
  async setExecutable(exePath: string | null, args: string[] = ["mcp"]): Promise<void> {
    if (this.exePath === exePath && this.extraArgs.join("\0") === args.join("\0")) {
      return;
    }
    await this.stop();
    this.exePath = exePath;
    this.extraArgs = args;
  }

  isRunning(): boolean {
    return this.child !== null && !this.child.killed && this.child.exitCode === null;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleStop(delayMs: number): void {
    this.clearIdleTimer();
    if (!this.isRunning() || this.startPromise || this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.isRunning() || this.startPromise || this.pending.size > 0) return;
      this.log.info(
        `cua-driver idle for ${Math.round(delayMs / 1000)}s — stopping child process (tool schema cached)`,
      );
      void this.stop({ keepToolCache: true }).catch(() => {});
    }, delayMs);
    this.idleTimer.unref?.();
  }

  private async ensureStarted(): Promise<void> {
    this.clearIdleTimer();
    if (this.isRunning() && !this.startPromise) return;
    if (this.startPromise) return this.startPromise;
    if (!this.exePath) {
      throw new Error("cua-driver executable path is not configured");
    }
    const targetExe = this.exePath;
    const targetArgs = [...this.extraArgs];

    this.startPromise = (async () => {
      this.stdoutBuf = "";
      this.usedToolSinceStart = false;

      const child = spawn(targetExe, targetArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.child = child;

      child.stdout?.on("data", (chunk: Buffer) => {
        this.handleStdout(chunk.toString("utf-8"));
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        const line = chunk.toString("utf-8").trim();
        if (line) this.log.info(`[cua-driver stderr] ${line.slice(0, 500)}`);
      });
      child.once("error", (err) => {
        this.log.error("cua-driver spawn error:", err.message);
        this.rejectAllPending(new Error(`cua-driver failed to start: ${err.message}`));
        if (this.child === child) this.child = null;
      });
      child.once("close", (code, signal) => {
        this.log.info(`cua-driver exited (code=${code}, signal=${signal})`);
        this.rejectAllPending(
          new Error(`cua-driver exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`),
        );
        if (this.child === child) {
          this.child = null;
          this.cachedTools = null;
          this.cachedInstructions = null;
        }
      });

      const initRes = (await this.sendRequestRaw(
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "mcode-desktop-proxy", version: "1.0.0" },
        },
        INIT_TIMEOUT_MS,
      )) as { instructions?: unknown } | null;
      this.cachedInstructions =
        typeof initRes?.instructions === "string" && initRes.instructions.trim().length > 0
          ? initRes.instructions.trim()
          : null;
      this.sendNotificationRaw("notifications/initialized", {});
    })();

    try {
      await this.startPromise;
    } catch (err) {
      await this.stop();
      throw err;
    } finally {
      this.startPromise = null;
    }
  }

  private handleStdout(text: string): void {
    this.stdoutBuf += text;
    let nl = this.stdoutBuf.indexOf("\n");
    while (nl !== -1) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (line.startsWith("{")) {
        this.handleJsonLine(line);
      }
      nl = this.stdoutBuf.indexOf("\n");
    }
  }

  private handleJsonLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const id = msg.id;
    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }

    if (msg.error && typeof msg.error === "object") {
      const errObj = msg.error as { message?: unknown; code?: unknown };
      const errMsg =
        typeof errObj.message === "string"
          ? errObj.message
          : `MCP error ${String(errObj.code ?? "unknown")}`;
      entry.reject(new Error(errMsg));
      return;
    }
    entry.resolve(msg.result);
  }

  private sendNotificationRaw(method: string, params?: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) return;
    const frame = JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
    stdin.write(`${frame}\n`);
  }

  private sendRequestRaw(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new Error("Desktop operation aborted"));
    }
    const stdin = this.child?.stdin;
    if (!stdin || stdin.destroyed) {
      return Promise.reject(new Error("cua-driver stdio is not available"));
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        reject(new Error(`cua-driver ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error("Desktop operation aborted"));
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, { method, resolve, reject, timer, signal, onAbort });
      try {
        stdin.write(`${payload}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.reject(err);
    }
  }

  async listTools(opts?: { refresh?: boolean; signal?: AbortSignal }): Promise<McpToolDescriptor[]> {
    // Serve cached tool descriptors without re-spawning cua-driver so sessions
    // that only perform MCP tools/list discovery never wake a resident daemon.
    if (!opts?.refresh && this.cachedTools) {
      return this.cachedTools;
    }
    await this.ensureStarted();
    const raw = (await this.sendRequestRaw("tools/list", {}, INIT_TIMEOUT_MS, opts?.signal)) as {
      tools?: unknown;
    } | null;
    const tools = Array.isArray(raw?.tools)
      ? (raw.tools as McpToolDescriptor[]).filter((t) => t && typeof t.name === "string")
      : [];
    this.cachedTools = tools;
    if (!this.usedToolSinceStart && this.pending.size === 0) {
      this.scheduleIdleStop(LIST_ONLY_IDLE_SHUTDOWN_MS);
    }
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<McpCallToolResult> {
    this.clearIdleTimer();
    await this.ensureStarted();
    this.usedToolSinceStart = true;
    try {
      const raw = (await this.sendRequestRaw(
        "tools/call",
        { name, arguments: args },
        opts?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS,
        opts?.signal,
      )) as Partial<McpCallToolResult> | null;

      if (!raw || !Array.isArray(raw.content)) {
        return {
          content: [{ type: "text", text: JSON.stringify(raw ?? {}) }],
          isError: raw?.isError === true,
        };
      }
      return {
        content: raw.content,
        ...(raw.isError ? { isError: true } : {}),
      };
    } finally {
      if (this.pending.size === 0 && this.isRunning()) {
        this.scheduleIdleStop(TOOL_IDLE_SHUTDOWN_MS);
      }
    }
  }

  /** Return the cached MCP `instructions` reported by upstream `cua-driver` (if already initialized). */
  getCachedInstructions(): string | null {
    return this.cachedInstructions;
  }

  /** Gracefully close the child process (used on shutdown, update, idle reap, or emergency stop). */
  async stop(opts?: { keepToolCache?: boolean }): Promise<void> {
    this.clearIdleTimer();
    this.usedToolSinceStart = false;
    const child = this.child;
    this.child = null;
    if (!opts?.keepToolCache) {
      this.cachedTools = null;
      this.cachedInstructions = null;
    }
    this.rejectAllPending(new Error("cua-driver stopped"));
    if (!child) return;

    try {
      child.stdin?.end();
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve();
      }, 1500);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

/**
 * Smoke Gate for install/update: verify the binary runs `--version` AND
 * successfully completes an MCP `initialize` + `tools/list` handshake.
 */
export async function probeCuaDriverExecutable(
  exePath: string,
  args: string[] = ["mcp"],
): Promise<{ ok: boolean; version?: string; toolCount?: number; error?: string }> {
  const version = await probeDriverVersion(exePath, 8_000);
  const client = new CuaDriverClient({ exePath, args });
  try {
    const tools = await client.listTools({ refresh: true });
    if (tools.length === 0) {
      return { ok: false, version: version ?? undefined, error: "MCP tools/list returned 0 tools" };
    }
    return { ok: true, version: version ?? undefined, toolCount: tools.length };
  } catch (err) {
    return {
      ok: false,
      version: version ?? undefined,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await client.stop();
  }
}
