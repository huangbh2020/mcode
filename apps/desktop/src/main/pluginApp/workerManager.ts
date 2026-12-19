/**
 * Plugin Platform v2 — Phase 3 `trusted-worker` lifecycle manager (§9 Phase 3).
 *
 * Hosts each enabled `trusted-worker` plugin's `main` entry in an isolated
 * Electron `utilityProcess` (falling back to Node `child_process.fork` in
 * headless smoke environments) with:
 *  - strict env sanitization (strip tokens/secrets/shell-rc/DISPLAY, preserve
 *    PATH/HOME/USER/SSH_AUTH_SOCK, force GIT_TERMINAL_PROMPT=0)
 *  - slot pool cap (≤8 concurrent workers, LRU idle eviction)
 *  - idle auto-shutdown (10 min without RPC)
 *  - crash-loop circuit breaker (≥3 crashes within 60s → stay stopped)
 *  - bidirectional panel↔worker RPC (`callPluginWorker`, `postPluginWorker`)
 */
import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  PLUGIN_APP_LIMITS,
  PLUGIN_TOOL_NAME_RE,
  type PluginAppPanelPlacement,
  type PluginAppPushEvent,
  type PluginAppWorkerStatus,
  type PluginHostCallResult,
  type PluginMentionCandidate,
  type PluginMentionResolveResult,
  type PluginToolDefinition,
  type PluginToolResult,
} from "@contracts/pluginApp";
import { resolveContainedFile } from "./manifest.js";
import { getResolvedPluginApp, setWorkerStatusLookup } from "./store.js";

const MAX_WORKER_SLOTS = 8;
const IDLE_SHUTDOWN_MS = 10 * 60 * 1000;
const CRASH_WINDOW_MS = 60_000;
const MAX_CRASHES_IN_WINDOW = 3;
const INIT_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 30_000;
const GRACEFUL_STOP_TIMEOUT_MS = 1_500;
const FORCE_KILL_TIMEOUT_MS = 3_000;
const MENTION_SEARCH_TIMEOUT_MS = 2_000;
const MENTION_RESOLVE_TIMEOUT_MS = 3_000;
const TOOL_CALL_TIMEOUT_MS = 30_000;

const ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "Path",
  "HOME",
  "USER",
  "USERNAME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "SSH_AUTH_SOCK",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "WINDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "APPDATA",
  "LOCALAPPDATA",
]);

const STRIP_ENV_RE = /(token|secret|password|passwd|apikey|api_key|credential|auth_token|bash_env|zdotdir|node_options|^display$|^env$)/i;

/** Sanitize process.env for a trusted-worker child (§9 Phase 3). */
export function buildSanitizedWorkerEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (typeof v !== "string") continue;
    if (STRIP_ENV_RE.test(k)) continue;
    if (ALLOWED_ENV_KEYS.has(k)) {
      out[k] = v;
    }
  }
  out.GIT_TERMINAL_PROMPT = "0";
  return out;
}

interface WorkerProcessLike {
  postMessage(msg: unknown): void;
  kill(): void;
  onMessage(fn: (msg: unknown) => void): void;
  onExit(fn: (code: number) => void): void;
}

type WorkerSpawner = (
  runnerPath: string,
  opts: { cwd: string; env: Record<string, string>; serviceName: string },
) => WorkerProcessLike;

export interface RegisteredPluginToolEntry {
  pluginKey: string;
  pluginId: string;
  /** External tool name exposed to models (`plugin_<pluginId>_<name>`). */
  qualifiedName: string;
  def: PluginToolDefinition;
}

interface ManagedWorker {
  pluginKey: string;
  pluginId: string;
  proc: WorkerProcessLike;
  status: PluginAppWorkerStatus;
  lastActivityAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  readyPromise: Promise<void>;
  registeredMentions: Set<string>;
  registeredTools: Map<string, PluginToolDefinition>;
  pendingRpc: Map<
    string,
    {
      resolve: (res: PluginHostCallResult) => void;
      timer: ReturnType<typeof setTimeout>;
      cleanupAbort?: () => void;
    }
  >;
  disposing: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
  stopPromise: Promise<void> | null;
}

const workers = new Map<string, ManagedWorker>();
const crashHistory = new Map<string, number[]>();
const suspendedCounts = new Map<string, number>();
/** Plugins whose worker registered at least one `activation: "always"` tool
 *  during this process lifetime. The AI bridge pre-boots exactly these (plus
 *  mentioned / not-yet-probed plugins) so always-on tools stay advertised even
 *  after the worker was idle-shut-down — see `buildPluginToolsHostServer`. */
const alwaysToolPlugins = new Set<string>();

function isPluginSuspended(pluginKey: string): boolean {
  return (suspendedCounts.get(pluginKey) ?? 0) > 0;
}

let runnerScriptPath = "";
let customSpawner: WorkerSpawner | null = null;
let pushSink: ((evt: PluginAppPushEvent) => void) | null = null;
let panelEventForwarder: ((pluginKey: string, event: string, payload: unknown) => void) | null =
  null;
let panelRevealForwarder:
  | ((pluginKey: string, panelId: string, placement?: PluginAppPanelPlacement) => void)
  | null = null;
let workerHostCallHandler:
  | ((pluginKey: string, method: string, params: unknown) => Promise<PluginHostCallResult>)
  | null = null;

/** Build the model-visible qualified tool name (`plugin_<pluginId>_<name>`). */
export function makePluginToolQualifiedName(pluginId: string, toolName: string): string {
  const safeId = pluginId.replace(/[^a-z0-9_]/gi, "_").toLowerCase();
  return `plugin_${safeId}_${toolName}`;
}

export function configurePluginWorkerManager(opts: {
  runnerPath?: string;
  spawner?: WorkerSpawner;
  onPushEvent?: (evt: PluginAppPushEvent) => void;
  onPanelEvent?: (pluginKey: string, event: string, payload: unknown) => void;
  onPanelReveal?: (pluginKey: string, panelId: string, placement?: PluginAppPanelPlacement) => void;
  onHostCall?: (
    pluginKey: string,
    method: string,
    params: unknown,
  ) => Promise<PluginHostCallResult>;
}): void {
  if (opts.runnerPath) runnerScriptPath = opts.runnerPath;
  if (opts.spawner) customSpawner = opts.spawner;
  if (opts.onPushEvent) pushSink = opts.onPushEvent;
  if (opts.onPanelEvent) panelEventForwarder = opts.onPanelEvent;
  if (opts.onPanelReveal) panelRevealForwarder = opts.onPanelReveal;
  if (opts.onHostCall) workerHostCallHandler = opts.onHostCall;
}

function defaultNodeForkSpawner(
  runnerPath: string,
  opts: { cwd: string; env: Record<string, string>; serviceName: string },
): WorkerProcessLike {
  const child: ChildProcess = fork(runnerPath, [], {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  // Swallow transient EPIPE/IPC errors during graceful shutdown
  child.on("error", () => {});
  return {
    postMessage(msg) {
      if (child.connected) {
        try {
          child.send(msg as Parameters<ChildProcess["send"]>[0], () => {});
        } catch {
          // ignore closed channel during teardown
        }
      }
    },
    kill() {
      try {
        child.kill();
      } catch {
        // ignore
      }
    },
    onMessage(fn) {
      child.on("message", fn);
    },
    onExit(fn) {
      child.on("exit", (code) => fn(code ?? 1));
    },
  };
}

/** Electron utilityProcess spawner factory (called from main/index.ts). */
export function createElectronUtilityProcessSpawner(
  utilityProcessMod: typeof import("electron").utilityProcess,
): WorkerSpawner {
  return (runnerPath, opts) => {
    const child = utilityProcessMod.fork(runnerPath, [], {
      cwd: opts.cwd,
      env: opts.env,
      serviceName: opts.serviceName,
      stdio: "pipe",
    });
    return {
      postMessage(msg) {
        child.postMessage(msg);
      },
      kill() {
        try {
          child.kill();
        } catch {
          // ignore
        }
      },
      onMessage(fn) {
        child.on("message", fn);
      },
      onExit(fn) {
        child.on("exit", (code) => fn(code));
      },
    };
  };
}

export function getPluginWorkerStatus(pluginKey: string): PluginAppWorkerStatus {
  const live = workers.get(pluginKey);
  if (live) return live.status;
  const recent = recentCrashes(pluginKey);
  if (recent.length >= MAX_CRASHES_IN_WINDOW) return "crashed";
  return "stopped";
}

setWorkerStatusLookup((key) => getPluginWorkerStatus(key));

function recentCrashes(pluginKey: string): number[] {
  const now = Date.now();
  const list = (crashHistory.get(pluginKey) ?? []).filter((ts) => now - ts < CRASH_WINDOW_MS);
  crashHistory.set(pluginKey, list);
  return list;
}

function resetIdleTimer(mw: ManagedWorker): void {
  mw.lastActivityAt = Date.now();
  if (mw.idleTimer) clearTimeout(mw.idleTimer);
  mw.idleTimer = setTimeout(() => {
    void stopPluginWorker(mw.pluginKey);
  }, IDLE_SHUTDOWN_MS);
  mw.idleTimer.unref?.();
}

function evictOldestIfFull(): void {
  if (workers.size < MAX_WORKER_SLOTS) return;
  let oldestKey: string | null = null;
  let oldestTime = Infinity;
  for (const [k, mw] of workers.entries()) {
    if (mw.pendingRpc.size === 0 && mw.lastActivityAt < oldestTime) {
      oldestTime = mw.lastActivityAt;
      oldestKey = k;
    }
  }
  if (oldestKey) {
    void stopPluginWorker(oldestKey);
  }
}

export async function ensurePluginWorkerStarted(
  pluginKey: string,
  opts: { resetCrashGuard?: boolean } = {},
): Promise<{ ok: true; worker: ManagedWorker } | { ok: false; error: string }> {
  if (isPluginSuspended(pluginKey)) {
    return { ok: false, error: `Plugin "${pluginKey}" is currently being removed` };
  }

  const existing = workers.get(pluginKey);
  if (existing) {
    if (existing.disposing) {
      await (existing.stopPromise ?? existing.exitPromise);
      if (isPluginSuspended(pluginKey)) {
        return { ok: false, error: `Plugin "${pluginKey}" is currently being removed` };
      }
      const next = workers.get(pluginKey);
      if (next && next !== existing) {
        return ensurePluginWorkerStarted(pluginKey, opts);
      }
    } else {
      try {
        await existing.readyPromise;
        resetIdleTimer(existing);
        return { ok: true, worker: existing };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  const resolved = getResolvedPluginApp(pluginKey);
  if (!resolved || !resolved.manifest || !resolved.info.enabled || !resolved.info.approved) {
    return { ok: false, error: `Plugin "${pluginKey}" is not enabled or approved` };
  }
  if (resolved.manifest.execution !== "trusted-worker" || !resolved.manifest.main) {
    return { ok: false, error: `Plugin "${pluginKey}" is not a trusted-worker plugin` };
  }

  if (opts.resetCrashGuard) {
    crashHistory.delete(pluginKey);
  } else if (recentCrashes(pluginKey).length >= MAX_CRASHES_IN_WINDOW) {
    return {
      ok: false,
      error: `Worker for "${pluginKey}" crashed repeatedly; restart manually from settings`,
    };
  }

  const mainFile = resolveContainedFile(resolved.info.installPath, resolved.manifest.main);
  if (!mainFile) {
    return { ok: false, error: `Worker main entry not found or escapes root: ${resolved.manifest.main}` };
  }
  if (!runnerScriptPath) {
    return { ok: false, error: "Plugin worker runner script path is not configured" };
  }

  evictOldestIfFull();

  const spawner = customSpawner ?? defaultNodeForkSpawner;
  const proc = spawner(runnerScriptPath, {
    cwd: resolved.info.installPath,
    env: buildSanitizedWorkerEnv(),
    serviceName: `mcode-plugin-${pluginKey}`,
  });

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((res) => {
    resolveExit = res;
  });

  const mw: ManagedWorker = {
    pluginKey,
    pluginId: resolved.info.id,
    proc,
    status: "starting",
    lastActivityAt: Date.now(),
    idleTimer: null,
    readyPromise,
    registeredMentions: new Set(),
    registeredTools: new Map(),
    pendingRpc: new Map(),
    disposing: false,
    exitPromise,
    resolveExit,
    stopPromise: null,
  };
  workers.set(pluginKey, mw);
  pushSink?.({ kind: "workerStatus", pluginKey, status: "starting" });

  const initTimer = setTimeout(() => {
    if (mw.status === "starting") {
      rejectReady(new Error(`Worker "${pluginKey}" init timed out`));
      void stopPluginWorker(pluginKey);
    }
  }, INIT_TIMEOUT_MS);

  proc.onMessage((raw) => {
    if (!raw || typeof raw !== "object") return;
    const msg = raw as Record<string, unknown>;
    const type = msg.type;

    if (type === "ready") {
      clearTimeout(initTimer);
      mw.status = "running";
      resetIdleTimer(mw);
      pushSink?.({ kind: "workerStatus", pluginKey, status: "running" });
      resolveReady();
      return;
    }

    if (type === "initError") {
      clearTimeout(initTimer);
      const errMsg = typeof msg.error === "string" ? msg.error : "Worker init failed";
      mw.status = "crashed";
      pushSink?.({ kind: "workerStatus", pluginKey, status: "crashed", error: errMsg });
      rejectReady(new Error(errMsg));
      void stopPluginWorker(pluginKey);
      return;
    }

    if (type === "rpcResponse" && typeof msg.id === "string") {
      const pending = mw.pendingRpc.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      mw.pendingRpc.delete(msg.id);
      resetIdleTimer(mw);
      if (msg.ok) {
        pending.resolve({ ok: true, data: msg.data });
      } else {
        const err = (msg.error ?? {}) as { code?: string; message?: string };
        pending.resolve({
          ok: false,
          error: {
            code:
              err.code === "invalid_params"
                ? "invalid_params"
                : err.code === "cancelled"
                  ? "cancelled"
                  : "action_failed",
            message: err.message ?? "Worker RPC failed",
          },
        });
      }
      return;
    }

    if (type === "panelEvent" && typeof msg.event === "string") {
      resetIdleTimer(mw);
      panelEventForwarder?.(pluginKey, msg.event, msg.payload);
      return;
    }

    if (type === "panelReveal" && typeof msg.panelId === "string") {
      resetIdleTimer(mw);
      const cur = getResolvedPluginApp(pluginKey);
      if (cur?.info.enabled && cur.info.approved && cur.info.capabilities.includes("ui:panel")) {
        const placement: PluginAppPanelPlacement | undefined =
          msg.placement === "sidebar" || msg.placement === "mainTab" ? msg.placement : undefined;
        panelRevealForwarder?.(pluginKey, msg.panelId, placement);
        pushSink?.({ kind: "revealPanel", pluginKey, panelId: msg.panelId, placement });
      }
      return;
    }

    if (type === "mentionRegistered" && typeof msg.mentionId === "string") {
      const cur = getResolvedPluginApp(pluginKey);
      if (cur?.info.capabilities.includes("chat:mention")) {
        mw.registeredMentions.add(msg.mentionId);
      }
      return;
    }

    if (type === "mentionUnregistered" && typeof msg.mentionId === "string") {
      mw.registeredMentions.delete(msg.mentionId);
      return;
    }

    if (type === "toolRegistered" && msg.tool && typeof msg.tool === "object") {
      const cur = getResolvedPluginApp(pluginKey);
      if (!cur?.info.capabilities.includes("chat:tools")) return;
      const raw = msg.tool as Record<string, unknown>;
      const name = typeof raw.name === "string" ? raw.name : "";
      if (!PLUGIN_TOOL_NAME_RE.test(name)) return;
      const def: PluginToolDefinition = {
        name,
        description: typeof raw.description === "string" ? raw.description : "",
        inputSchema:
          raw.inputSchema && typeof raw.inputSchema === "object"
            ? (raw.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} },
        riskLevel: raw.riskLevel === "readonly" ? "readonly" : "write",
        activation: raw.activation === "always" ? "always" : "on-mention",
      };
      mw.registeredTools.set(name, def);
      if (def.activation === "always") alwaysToolPlugins.add(pluginKey);
      return;
    }

    if (type === "toolUnregistered" && typeof msg.name === "string") {
      mw.registeredTools.delete(msg.name);
      if (![...mw.registeredTools.values()].some((d) => d.activation === "always")) {
        alwaysToolPlugins.delete(pluginKey);
      }
      return;
    }

    if (type === "log" && typeof msg.message === "string") {
      const level =
        msg.level === "error" ? "error" : msg.level === "warn" ? "warn" : "info";
      pushSink?.({
        kind: "log",
        entry: {
          pluginKey,
          level,
          message: `[worker] ${msg.message}`,
          timestamp: Date.now(),
        },
      });
      return;
    }

    if (type === "hostCall" && typeof msg.id === "string" && typeof msg.method === "string") {
      resetIdleTimer(mw);
      const callId = msg.id;
      const method = msg.method;
      const params = msg.params;
      if (!workerHostCallHandler) {
        proc.postMessage({
          type: "hostResponse",
          id: callId,
          ok: false,
          error: { code: "action_failed", message: "Host call handler unavailable" },
        });
        return;
      }
      void workerHostCallHandler(pluginKey, method, params).then((res) => {
        proc.postMessage({
          type: "hostResponse",
          id: callId,
          ok: res.ok,
          data: res.data,
          error: res.error,
        });
      });
    }
  });

  proc.onExit((code) => {
    clearTimeout(initTimer);
    if (mw.idleTimer) clearTimeout(mw.idleTimer);
    const wasStarting = mw.status === "starting";
    if (workers.get(pluginKey) === mw) {
      workers.delete(pluginKey);
    }

    for (const pending of mw.pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      pending.resolve({
        ok: false,
        error: { code: "action_failed", message: `Worker exited (code ${code})` },
      });
    }
    mw.pendingRpc.clear();
    mw.registeredMentions.clear();
    mw.registeredTools.clear();

    if (!mw.disposing) {
      const list = recentCrashes(pluginKey);
      list.push(Date.now());
      crashHistory.set(pluginKey, list);
      mw.status = "crashed";
      pushSink?.({
        kind: "workerStatus",
        pluginKey,
        status: "crashed",
        error: `Worker exited unexpectedly (code ${code})`,
      });
      if (wasStarting) {
        rejectReady(new Error(`Worker exited during startup (code ${code})`));
      }
    } else {
      mw.status = "stopped";
      pushSink?.({ kind: "workerStatus", pluginKey, status: "stopped" });
      if (wasStarting) {
        rejectReady(new Error("Worker stopped before ready"));
      }
    }
    mw.resolveExit();
  });

  proc.postMessage({
    type: "init",
    pluginKey,
    pluginRoot: resolved.info.installPath,
    mainFile,
  });

  try {
    await readyPromise;
    return { ok: true, worker: mw };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function callPluginWorker(
  pluginKey: string,
  method: string,
  params: unknown,
): Promise<PluginHostCallResult> {
  const started = await ensurePluginWorkerStarted(pluginKey);
  if (!started.ok) {
    return { ok: false, error: { code: "action_failed", message: started.error } };
  }
  const mw = started.worker;
  resetIdleTimer(mw);

  const id = randomUUID();
  return await new Promise<PluginHostCallResult>((resolve) => {
    const timer = setTimeout(() => {
      mw.pendingRpc.delete(id);
      resolve({
        ok: false,
        error: { code: "cancelled", message: `Worker RPC "${method}" timed out` },
      });
    }, RPC_TIMEOUT_MS);
    mw.pendingRpc.set(id, { resolve, timer });
    mw.proc.postMessage({ type: "rpcRequest", id, method, params });
  });
}

export async function postPluginWorker(
  pluginKey: string,
  event: string,
  payload: unknown,
): Promise<PluginHostCallResult> {
  const started = await ensurePluginWorkerStarted(pluginKey);
  if (!started.ok) {
    return { ok: false, error: { code: "action_failed", message: started.error } };
  }
  resetIdleTimer(started.worker);
  started.worker.proc.postMessage({ type: "panelPost", event, payload });
  return { ok: true, data: { delivered: true } };
}

function waitForWorkerExit(mw: ManagedWorker, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (exited: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(exited);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    void mw.exitPromise.then(() => finish(true));
  });
}

export async function stopPluginWorker(pluginKey: string): Promise<void> {
  const mw = workers.get(pluginKey);
  if (!mw) return;
  if (mw.stopPromise) return mw.stopPromise;

  mw.disposing = true;
  mw.registeredMentions.clear();
  mw.registeredTools.clear();
  if (mw.idleTimer) {
    clearTimeout(mw.idleTimer);
    mw.idleTimer = null;
  }

  const stopPromise = (async () => {
    try {
      mw.proc.postMessage({ type: "dispose" });
    } catch {
      // ignore
    }

    const exitedGracefully = await waitForWorkerExit(mw, GRACEFUL_STOP_TIMEOUT_MS);
    if (!exitedGracefully && workers.get(pluginKey) === mw) {
      try {
        mw.proc.kill();
      } catch {
        // ignore
      }
      await waitForWorkerExit(mw, FORCE_KILL_TIMEOUT_MS);
      if (workers.get(pluginKey) === mw) {
        workers.delete(pluginKey);
      }
    }
  })();

  mw.stopPromise = stopPromise;
  return stopPromise;
}

/**
 * Stop a plugin worker, block respawns while `fn` runs (e.g. removing the
 * plugin directory), and release the guard afterwards.
 */
export async function withPluginWorkerStopped<T>(
  pluginKey: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  suspendedCounts.set(pluginKey, (suspendedCounts.get(pluginKey) ?? 0) + 1);
  try {
    await stopPluginWorker(pluginKey);
    return await fn();
  } finally {
    const next = (suspendedCounts.get(pluginKey) ?? 1) - 1;
    if (next <= 0) suspendedCounts.delete(pluginKey);
    else suspendedCounts.set(pluginKey, next);
  }
}

export async function stopAllPluginWorkers(): Promise<void> {
  await Promise.all(Array.from(workers.keys()).map((k) => stopPluginWorker(k)));
}

/* ── Mentions & Tools (pluginApi 1.1) ── */

function sendWorkerRequest(
  mw: ManagedWorker,
  frame: Record<string, unknown>,
  label: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<PluginHostCallResult> {
  if (signal?.aborted) {
    return Promise.resolve({
      ok: false,
      error: { code: "cancelled", message: `Request "${label}" aborted` },
    });
  }
  resetIdleTimer(mw);
  const id = randomUUID();
  return new Promise<PluginHostCallResult>((resolve) => {
    let settled = false;
    const finish = (res: PluginHostCallResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupAbort?.();
      mw.pendingRpc.delete(id);
      resolve(res);
    };
    const timer = setTimeout(() => {
      try {
        mw.proc.postMessage({ type: "abort", id });
      } catch {
        // ignore
      }
      finish({
        ok: false,
        error: { code: "cancelled", message: `Worker "${label}" timed out` },
      });
    }, timeoutMs);

    let cleanupAbort: (() => void) | undefined;
    if (signal) {
      const onAbort = () => {
        try {
          mw.proc.postMessage({ type: "abort", id });
        } catch {
          // ignore
        }
        finish({
          ok: false,
          error: { code: "cancelled", message: `Worker "${label}" aborted` },
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      cleanupAbort = () => signal.removeEventListener("abort", onAbort);
    }

    mw.pendingRpc.set(id, { resolve: finish, timer, cleanupAbort });
    mw.proc.postMessage({ ...frame, id });
  });
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  // Slice safely without breaking UTF-8 multibyte chars at the end
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

export function listRegisteredPluginTools(pluginKey?: string): RegisteredPluginToolEntry[] {
  const out: RegisteredPluginToolEntry[] = [];
  for (const mw of workers.values()) {
    if (pluginKey && mw.pluginKey !== pluginKey) continue;
    if (mw.status !== "running" || mw.disposing) continue;
    const resolved = getResolvedPluginApp(mw.pluginKey);
    if (!resolved?.info.enabled || !resolved.info.approved) continue;
    if (!resolved.info.capabilities.includes("chat:tools")) continue;
    for (const def of mw.registeredTools.values()) {
      out.push({
        pluginKey: mw.pluginKey,
        pluginId: mw.pluginId,
        qualifiedName: makePluginToolQualifiedName(mw.pluginId, def.name),
        def,
      });
    }
  }
  return out;
}

/** True once this plugin's worker registered an `activation: "always"` tool
 *  in this process (survives worker restarts; reset on app restart). */
export function pluginHasAlwaysTools(pluginKey: string): boolean {
  return alwaysToolPlugins.has(pluginKey);
}

export async function searchPluginMention(
  pluginKey: string,
  mentionId: string,
  query: string,
  opts: { limit?: number; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; candidates: PluginMentionCandidate[]; error?: string }> {
  const resolved = getResolvedPluginApp(pluginKey);
  if (!resolved?.info.enabled || !resolved.info.approved) {
    return { ok: false, candidates: [], error: `Plugin "${pluginKey}" is not enabled or approved` };
  }
  if (!resolved.info.capabilities.includes("chat:mention")) {
    return { ok: false, candidates: [], error: `Plugin "${pluginKey}" lacks capability "chat:mention"` };
  }
  const started = await ensurePluginWorkerStarted(pluginKey);
  if (!started.ok) return { ok: false, candidates: [], error: started.error };

  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const res = await sendWorkerRequest(
    started.worker,
    { type: "mentionSearch", mentionId, query, limit },
    `mention.search:${mentionId}`,
    MENTION_SEARCH_TIMEOUT_MS,
    opts.signal,
  );
  if (!res.ok) {
    return { ok: false, candidates: [], error: res.error?.message ?? "Mention search failed" };
  }
  const data = (res.data ?? {}) as { candidates?: unknown };
  const rawList = Array.isArray(data.candidates) ? data.candidates : [];
  const candidates: PluginMentionCandidate[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    if (typeof o.id !== "string" || typeof o.label !== "string") continue;
    const badgeRaw = o.badge && typeof o.badge === "object" ? (o.badge as Record<string, unknown>) : null;
    const tone =
      badgeRaw?.tone === "info" ||
      badgeRaw?.tone === "success" ||
      badgeRaw?.tone === "warning" ||
      badgeRaw?.tone === "danger" ||
      badgeRaw?.tone === "neutral"
        ? badgeRaw.tone
        : undefined;
    candidates.push({
      id: o.id,
      label: o.label,
      ...(typeof o.detail === "string" ? { detail: o.detail } : {}),
      ...(typeof o.group === "string" ? { group: o.group } : {}),
      ...(typeof o.icon === "string" ? { icon: o.icon } : {}),
      ...(badgeRaw && typeof badgeRaw.text === "string"
        ? { badge: { text: badgeRaw.text, ...(tone ? { tone } : {}) } }
        : {}),
    });
    if (candidates.length >= limit) break;
  }
  return { ok: true, candidates };
}

export async function resolvePluginMention(
  pluginKey: string,
  mentionId: string,
  itemId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ ok: boolean; result?: PluginMentionResolveResult; error?: string }> {
  const resolved = getResolvedPluginApp(pluginKey);
  if (!resolved?.info.enabled || !resolved.info.approved) {
    return { ok: false, error: `Plugin "${pluginKey}" is not enabled or approved` };
  }
  if (!resolved.info.capabilities.includes("chat:mention")) {
    return { ok: false, error: `Plugin "${pluginKey}" lacks capability "chat:mention"` };
  }
  const started = await ensurePluginWorkerStarted(pluginKey);
  if (!started.ok) return { ok: false, error: started.error };

  const res = await sendWorkerRequest(
    started.worker,
    { type: "mentionResolve", mentionId, itemId },
    `mention.resolve:${mentionId}`,
    MENTION_RESOLVE_TIMEOUT_MS,
    opts.signal,
  );
  if (!res.ok) {
    return { ok: false, error: res.error?.message ?? "Mention resolve failed" };
  }
  const data = (res.data ?? {}) as Record<string, unknown>;
  const rawText = typeof data.contextText === "string" ? data.contextText : "";
  const capped = truncateUtf8(rawText, PLUGIN_APP_LIMITS.maxMentionItemBytes);
  return {
    ok: true,
    result: {
      contextText: capped.truncated ? `${capped.text}\n...(truncated at 32 KiB)` : capped.text,
      ...(typeof data.summary === "string" ? { summary: data.summary } : {}),
      ...(Array.isArray(data.suggestedTools)
        ? { suggestedTools: data.suggestedTools.filter((t): t is string => typeof t === "string") }
        : {}),
      ...(capped.truncated ? { truncated: true } : {}),
    },
  };
}

export async function callPluginTool(
  pluginKey: string,
  toolName: string,
  args: Record<string, unknown>,
  opts: { sessionId: string; signal?: AbortSignal },
): Promise<PluginToolResult> {
  const resolved = getResolvedPluginApp(pluginKey);
  if (!resolved?.info.enabled || !resolved.info.approved) {
    return { content: `Plugin "${pluginKey}" is not enabled or approved`, isError: true };
  }
  if (!resolved.info.capabilities.includes("chat:tools")) {
    return { content: `Plugin "${pluginKey}" lacks capability "chat:tools"`, isError: true };
  }
  const started = await ensurePluginWorkerStarted(pluginKey);
  if (!started.ok) {
    return { content: `Failed to start plugin worker "${pluginKey}": ${started.error}`, isError: true };
  }

  const res = await sendWorkerRequest(
    started.worker,
    { type: "toolCall", name: toolName, args, sessionId: opts.sessionId },
    `tool:${toolName}`,
    TOOL_CALL_TIMEOUT_MS,
    opts.signal,
  );
  if (!res.ok) {
    return {
      content: res.error?.message ?? `Plugin tool "${toolName}" failed`,
      isError: true,
    };
  }
  const data = (res.data ?? {}) as Record<string, unknown>;
  const rawContent = typeof data.content === "string" ? data.content : JSON.stringify(data.content ?? "");
  const capped = truncateUtf8(rawContent, PLUGIN_APP_LIMITS.maxToolResultBytes);
  return {
    content: capped.truncated ? `${capped.text}\n...(truncated at 64 KiB)` : capped.text,
    ...(data.isError ? { isError: true } : {}),
  };
}
