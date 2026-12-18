/**
 * Plugin Platform v2 — Phase 3 `trusted-worker` entry runner (§9 Phase 3).
 *
 * Spawned inside an Electron `utilityProcess` (or Node child_process IPC in
 * headless smoke tests). Loads the plugin's declared `main` entry and invokes
 * `activate(bridge)`, wiring panel↔worker RPC (`panels.handle` / `panels.emit`),
 * worker→host API calls (`host.call`), structured logging, and disposal.
 */
import { pathToFileURL } from "node:url";

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: "message", listener: (e: { data: unknown }) => void): void;
}

type MsgFromHost =
  | { type: "init"; pluginKey: string; pluginRoot: string; mainFile: string }
  | { type: "rpcRequest"; id: string; method: string; params: unknown }
  | { type: "panelPost"; event: string; payload: unknown }
  | { type: "hostResponse"; id: string; ok: boolean; data?: unknown; error?: unknown }
  | { type: "dispose" };

function getParentPort(): ParentPortLike {
  const proc = process as unknown as {
    parentPort?: ParentPortLike;
    send?: (msg: unknown) => void;
    on: (ev: string, fn: (msg: unknown) => void) => void;
  };
  if (proc.parentPort) return proc.parentPort;
  // Fallback for Node child_process.fork (used in headless smoke tests)
  return {
    postMessage(message: unknown) {
      proc.send?.(message);
    },
    on(_event, listener) {
      proc.on("message", (data) => listener({ data }));
    },
  };
}

const port = getParentPort();
const rpcHandlers = new Map<string, (params: unknown) => unknown | Promise<unknown>>();
const postListeners = new Map<string, Set<(payload: unknown) => void>>();
const pendingHostCalls = new Map<
  string,
  { resolve: (v: unknown) => void; reject: (e: Error) => void }
>();
const disposers: Array<() => void | Promise<void>> = [];
let nextHostCallId = 1;
let pluginKey = "";

const bridge = {
  panels: {
    handle(method: string, handler: (params: unknown) => unknown | Promise<unknown>) {
      rpcHandlers.set(method, handler);
      return {
        dispose() {
          if (rpcHandlers.get(method) === handler) rpcHandlers.delete(method);
        },
      };
    },
    on(event: string, listener: (payload: unknown) => void) {
      let set = postListeners.get(event);
      if (!set) {
        set = new Set();
        postListeners.set(event, set);
      }
      set.add(listener);
      return {
        dispose() {
          set?.delete(listener);
        },
      };
    },
    emit(event: string, payload?: unknown) {
      port.postMessage({ type: "panelEvent", event, payload });
    },
  },
  host: {
    call(method: string, params?: unknown): Promise<unknown> {
      const id = `hc-${nextHostCallId++}`;
      return new Promise((resolve, reject) => {
        pendingHostCalls.set(id, { resolve, reject });
        port.postMessage({ type: "hostCall", id, method, params: params ?? {} });
      });
    },
  },
  log: {
    info(message: string) {
      port.postMessage({ type: "log", level: "info", message: String(message) });
    },
    warn(message: string) {
      port.postMessage({ type: "log", level: "warn", message: String(message) });
    },
    error(message: string) {
      port.postMessage({ type: "log", level: "error", message: String(message) });
    },
  },
  onDispose(fn: () => void | Promise<void>) {
    disposers.push(fn);
  },
};

async function handleInit(msg: Extract<MsgFromHost, { type: "init" }>): Promise<void> {
  pluginKey = msg.pluginKey;
  try {
    const modUrl = pathToFileURL(msg.mainFile).href;
    const mod = (await import(modUrl)) as {
      activate?: (b: typeof bridge) => void | Promise<void>;
      default?:
        | ((b: typeof bridge) => void | Promise<void>)
        | { activate?: (b: typeof bridge) => void | Promise<void> };
    };
    const activateFn =
      typeof mod.activate === "function"
        ? mod.activate
        : typeof mod.default === "function"
          ? mod.default
          : typeof mod.default?.activate === "function"
            ? mod.default.activate
            : null;
    if (!activateFn) {
      port.postMessage({
        type: "initError",
        error: `Worker entry "${msg.mainFile}" must export activate(bridge) or default function`,
      });
      return;
    }
    await activateFn(bridge);
    port.postMessage({ type: "ready", pluginKey });
  } catch (err) {
    port.postMessage({
      type: "initError",
      error: err instanceof Error ? err.stack ?? err.message : String(err),
    });
  }
}

async function handleRpcRequest(msg: Extract<MsgFromHost, { type: "rpcRequest" }>): Promise<void> {
  const fn = rpcHandlers.get(msg.method);
  if (!fn) {
    port.postMessage({
      type: "rpcResponse",
      id: msg.id,
      ok: false,
      error: { code: "invalid_params", message: `Unknown worker method "${msg.method}"` },
    });
    return;
  }
  try {
    const data = await fn(msg.params);
    port.postMessage({ type: "rpcResponse", id: msg.id, ok: true, data });
  } catch (err) {
    port.postMessage({
      type: "rpcResponse",
      id: msg.id,
      ok: false,
      error: {
        code: "action_failed",
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

port.on("message", (ev) => {
  const msg = ev.data as MsgFromHost | null;
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "init":
      void handleInit(msg);
      break;
    case "rpcRequest":
      void handleRpcRequest(msg);
      break;
    case "panelPost": {
      const set = postListeners.get(msg.event);
      if (set) {
        for (const fn of set) {
          try {
            fn(msg.payload);
          } catch (err) {
            bridge.log.error(err instanceof Error ? err.message : String(err));
          }
        }
      }
      break;
    }
    case "hostResponse": {
      const pending = pendingHostCalls.get(msg.id);
      if (!pending) return;
      pendingHostCalls.delete(msg.id);
      if (msg.ok) pending.resolve(msg.data);
      else {
        const errMsg =
          typeof msg.error === "object" && msg.error !== null && "message" in msg.error
            ? String((msg.error as { message: unknown }).message)
            : String(msg.error ?? "Host call failed");
        pending.reject(new Error(errMsg));
      }
      break;
    }
    case "dispose": {
      void (async () => {
        for (const fn of disposers.splice(0)) {
          try {
            await fn();
          } catch {
            // ignore
          }
        }
        process.exit(0);
      })();
      break;
    }
  }
});
