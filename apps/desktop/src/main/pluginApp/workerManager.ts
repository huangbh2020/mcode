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
import type {
  PluginAppPushEvent,
  PluginAppWorkerStatus,
  PluginHostCallResult,
} from "@contracts/pluginApp";
import { resolveContainedFile } from "./manifest.js";
import { getResolvedPluginApp, setWorkerStatusLookup } from "./store.js";

const MAX_WORKER_SLOTS = 8;
const IDLE_SHUTDOWN_MS = 10 * 60 * 1000;
const CRASH_WINDOW_MS = 60_000;
const MAX_CRASHES_IN_WINDOW = 3;
const INIT_TIMEOUT_MS = 15_000;
const RPC_TIMEOUT_MS = 30_000;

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

interface ManagedWorker {
  pluginKey: string;
  proc: WorkerProcessLike;
  status: PluginAppWorkerStatus;
  lastActivityAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  readyPromise: Promise<void>;
  pendingRpc: Map<
    string,
    { resolve: (res: PluginHostCallResult) => void; timer: ReturnType<typeof setTimeout> }
  >;
  disposing: boolean;
}

const workers = new Map<string, ManagedWorker>();
const crashHistory = new Map<string, number[]>();

let runnerScriptPath = "";
let customSpawner: WorkerSpawner | null = null;
let pushSink: ((evt: PluginAppPushEvent) => void) | null = null;
let panelEventForwarder: ((pluginKey: string, event: string, payload: unknown) => void) | null =
  null;
let workerHostCallHandler:
  | ((pluginKey: string, method: string, params: unknown) => Promise<PluginHostCallResult>)
  | null = null;

export function configurePluginWorkerManager(opts: {
  runnerPath?: string;
  spawner?: WorkerSpawner;
  onPushEvent?: (evt: PluginAppPushEvent) => void;
  onPanelEvent?: (pluginKey: string, event: string, payload: unknown) => void;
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
  const existing = workers.get(pluginKey);
  if (existing && !existing.disposing) {
    try {
      await existing.readyPromise;
      resetIdleTimer(existing);
      return { ok: true, worker: existing };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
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

  const mw: ManagedWorker = {
    pluginKey,
    proc,
    status: "starting",
    lastActivityAt: Date.now(),
    idleTimer: null,
    readyPromise,
    pendingRpc: new Map(),
    disposing: false,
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
      mw.pendingRpc.delete(msg.id);
      resetIdleTimer(mw);
      if (msg.ok) {
        pending.resolve({ ok: true, data: msg.data });
      } else {
        const err = (msg.error ?? {}) as { code?: string; message?: string };
        pending.resolve({
          ok: false,
          error: {
            code: err.code === "invalid_params" ? "invalid_params" : "action_failed",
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
    workers.delete(pluginKey);

    for (const pending of mw.pendingRpc.values()) {
      clearTimeout(pending.timer);
      pending.resolve({
        ok: false,
        error: { code: "action_failed", message: `Worker exited (code ${code})` },
      });
    }
    mw.pendingRpc.clear();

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

export async function stopPluginWorker(pluginKey: string): Promise<void> {
  const mw = workers.get(pluginKey);
  if (!mw || mw.disposing) return;
  mw.disposing = true;
  if (mw.idleTimer) {
    clearTimeout(mw.idleTimer);
    mw.idleTimer = null;
  }
  try {
    mw.proc.postMessage({ type: "dispose" });
  } catch {
    // ignore
  }
  setTimeout(() => {
    if (workers.get(pluginKey) === mw) {
      mw.proc.kill();
    }
  }, 1500).unref?.();
}

export async function stopAllPluginWorkers(): Promise<void> {
  await Promise.all(Array.from(workers.keys()).map((k) => stopPluginWorker(k)));
}
