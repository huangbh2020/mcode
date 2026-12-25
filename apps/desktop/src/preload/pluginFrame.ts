/**
 * Isolated guest `<webview>` preload for Plugin Platform v2 (§6.1).
 *
 * Attached exclusively by main's `will-attach-webview` guard with
 * `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`.
 * Exposes a deeply frozen `window.mcode` object (`pluginApi: 1`) so plugin
 * pages never touch Electron APIs and cannot forge their `pluginKey`.
 */
import { contextBridge, ipcRenderer } from "electron";

const KNOWN_METHODS = new Set([
  "app.readContext",
  "project.list",
  "session.list",
  "terminal.sendText",
  "storage.get",
  "storage.set",
  "storage.delete",
  "settings.get",
  "settings.set",
  "shell.openExternal",
  "editor.getDocument",
  "editor.applyEdit",
  "editor.flushAck",
  "plugin.request",
  "plugin.post",
  "ai.complete",
  "notifications.listWebhooks",
  "notifications.sendWebhook",
]);

interface HostErrorPayload {
  code: string;
  message: string;
  retryAfterMs?: number;
  details?: unknown;
}

class McodeHostError extends Error {
  code: string;
  retryAfterMs?: number;
  details?: unknown;

  constructor(err: HostErrorPayload) {
    super(err.message);
    this.name = "McodeHostError";
    this.code = err.code;
    this.retryAfterMs = err.retryAfterMs;
    this.details = err.details;
  }
}

type EventHandler = (payload: unknown) => void;
const listeners = new Map<string, Set<EventHandler>>();

// Track recent user gesture inside the frame (click/keydown within 1s)
let lastGestureAt = 0;
const markGesture = () => {
  lastGestureAt = Date.now();
};
window.addEventListener("pointerdown", markGesture, { capture: true, passive: true });
window.addEventListener("keydown", markGesture, { capture: true, passive: true });

function hasRecentUserGesture(): boolean {
  const nav = navigator as Navigator & { userActivation?: { isActive?: boolean } };
  if (nav.userActivation?.isActive) return true;
  return Date.now() - lastGestureAt < 1500;
}

ipcRenderer.on("pluginHost:event", (_e, msg: { event?: string; payload?: unknown }) => {
  if (!msg || typeof msg.event !== "string") return;
  const set = listeners.get(msg.event);
  if (!set) return;
  for (const fn of Array.from(set)) {
    try {
      fn(msg.payload);
    } catch {
      // Isolate plugin handler failures
    }
  }
});

async function hostCall(
  method: string,
  params?: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): Promise<unknown> {
  if (options?.signal?.aborted) {
    throw new McodeHostError({ code: "cancelled", message: "Request aborted" });
  }
  const userGesture =
    method === "shell.openExternal" ||
    method === "ai.complete" ||
    method === "notifications.sendWebhook"
      ? hasRecentUserGesture()
      : false;
  const invokePromise = ipcRenderer.invoke("pluginHost:call", {
    method,
    params: params ?? {},
    userGesture,
  }) as Promise<{ ok: boolean; data?: unknown; error?: HostErrorPayload }>;

  let res: { ok: boolean; data?: unknown; error?: HostErrorPayload };
  if (options?.signal) {
    const signal = options.signal;
    res = await new Promise((resolve, reject) => {
      const onAbort = () =>
        reject(new McodeHostError({ code: "cancelled", message: "Request aborted" }));
      signal.addEventListener("abort", onAbort, { once: true });
      invokePromise.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  } else {
    res = await invokePromise;
  }

  if (!res.ok) {
    throw new McodeHostError(
      res.error ?? { code: "action_failed", message: "Unknown host error" },
    );
  }
  return res.data;
}

function subscribe(event: string, handler: EventHandler): { dispose: () => void } {
  let set = listeners.get(event);
  if (!set) {
    set = new Set();
    listeners.set(event, set);
  }
  set.add(handler);
  return {
    dispose() {
      set?.delete(handler);
    },
  };
}

/**
 * Phase 2.5 Custom Editor client session helper (§7):
 * single-flight debounced edits + optimistic concurrency + optional 3-way merge
 * + automatic `editor.flush` acknowledgement before Ctrl+S saves.
 */
function createEditorSession<T = string>(opts: {
  decode?: (raw: string, contentKind: "text" | "bytes") => T;
  encode?: (value: T, contentKind: "text" | "bytes") => string;
  merge?: (base: T, local: T, external: T) => T;
  debounceMs?: number;
  onExternalChange?: (value: T, version: number) => void;
} = {}) {
  let contentKind: "text" | "bytes" = "text";
  let version = 0;
  let lastAcceptedRaw = "";
  let pendingRaw: string | null = null;
  let inFlight = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const debounceMs = opts.debounceMs ?? 200;

  const decode = (raw: string): T =>
    opts.decode ? opts.decode(raw, contentKind) : (raw as unknown as T);
  const encode = (val: T): string =>
    opts.encode ? opts.encode(val, contentKind) : String(val);

  const flushNow = async (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (inFlight || pendingRaw === null) return;
    inFlight = true;
    try {
      while (pendingRaw !== null) {
        const nextRaw = pendingRaw;
        pendingRaw = null;
        try {
          const res = (await hostCall("editor.applyEdit", {
            baseVersion: version,
            content: nextRaw,
          })) as { version: number };
          version = res.version;
          lastAcceptedRaw = nextRaw;
        } catch (err) {
          const he = err as McodeHostError;
          if (he.code === "conflict" && he.details && typeof he.details === "object") {
            const det = he.details as { latestVersion?: number; latestContent?: string };
            if (typeof det.latestVersion === "number" && typeof det.latestContent === "string") {
              version = det.latestVersion;
              if (opts.merge) {
                const merged = opts.merge(
                  decode(lastAcceptedRaw),
                  decode(nextRaw),
                  decode(det.latestContent),
                );
                const mergedRaw = encode(merged);
                lastAcceptedRaw = det.latestContent;
                pendingRaw = mergedRaw;
                continue;
              } else {
                // Safe default (§7): external wins so agent edits are never clobbered
                lastAcceptedRaw = det.latestContent;
                opts.onExternalChange?.(decode(det.latestContent), version);
              }
            }
          } else {
            throw err;
          }
        }
      }
    } finally {
      inFlight = false;
    }
  };

  const unsubDoc = subscribe("editor.document.changed", (payload) => {
    const p = (payload ?? {}) as { version?: number; content?: string; contentKind?: "text" | "bytes" };
    if (typeof p.version !== "number" || typeof p.content !== "string") return;
    if (p.contentKind) contentKind = p.contentKind;
    if (pendingRaw !== null && opts.merge) {
      const merged = opts.merge(decode(lastAcceptedRaw), decode(pendingRaw), decode(p.content));
      version = p.version;
      lastAcceptedRaw = p.content;
      pendingRaw = encode(merged);
      void flushNow();
    } else {
      version = p.version;
      lastAcceptedRaw = p.content;
      pendingRaw = null;
      opts.onExternalChange?.(decode(p.content), version);
    }
  });

  const unsubFlush = subscribe("editor.flush", () => {
    void flushNow().finally(() => {
      void hostCall("editor.flushAck", {});
    });
  });

  return {
    async open(): Promise<{ value: T; version: number; contentKind: "text" | "bytes"; readOnly: boolean }> {
      const snap = (await hostCall("editor.getDocument", {})) as {
        contentKind: "text" | "bytes";
        version: number;
        content: string;
        readOnly: boolean;
      };
      contentKind = snap.contentKind;
      version = snap.version;
      lastAcceptedRaw = snap.content;
      return {
        value: decode(snap.content),
        version: snap.version,
        contentKind: snap.contentKind,
        readOnly: snap.readOnly,
      };
    },
    edit(value: T): void {
      pendingRaw = encode(value);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void flushNow();
      }, debounceMs);
    },
    flush: flushNow,
    dispose(): void {
      if (timer) clearTimeout(timer);
      unsubDoc.dispose();
      unsubFlush.dispose();
    },
  };
}

const mcodeApi = Object.freeze({
  api: Object.freeze({ major: 1, minor: 1 }),
  host: Object.freeze({
    call: hostCall,
    has(method: string): boolean {
      return KNOWN_METHODS.has(method);
    },
  }),
  on: subscribe,
  plugin: Object.freeze({
    request(method: string, params?: unknown): Promise<unknown> {
      return hostCall("plugin.request", { method, params });
    },
    post(event: string, payload?: unknown): Promise<unknown> {
      return hostCall("plugin.post", { event, payload });
    },
  }),
  storage: Object.freeze({
    async get(key: string): Promise<unknown> {
      const res = (await hostCall("storage.get", { key })) as { value: unknown };
      return res.value;
    },
    async set(key: string, value: unknown): Promise<void> {
      await hostCall("storage.set", { key, value });
    },
    async delete(key: string): Promise<void> {
      await hostCall("storage.delete", { key });
    },
    watch(handler: (change: { key: string; value?: unknown; deleted?: boolean }) => void) {
      return subscribe("storage.changed", handler as EventHandler);
    },
  }),
  settings: Object.freeze({
    async get(key?: string): Promise<unknown> {
      const res = (await hostCall("settings.get", key ? { key } : {})) as {
        value?: unknown;
        values?: Record<string, unknown>;
      };
      return key ? res.value : res.values;
    },
    async set(values: Record<string, string | number | boolean>): Promise<unknown> {
      const res = (await hostCall("settings.set", { values })) as { values: Record<string, unknown> };
      return res.values;
    },
  }),
  editor: Object.freeze({
    session: createEditorSession,
  }),
  log: Object.freeze({
    info(message: string) {
      ipcRenderer.send("pluginHost:log", { level: "info", message: String(message) });
    },
    warn(message: string) {
      ipcRenderer.send("pluginHost:log", { level: "warn", message: String(message) });
    },
    error(message: string) {
      ipcRenderer.send("pluginHost:log", { level: "error", message: String(message) });
    },
  }),
});

contextBridge.exposeInMainWorld("mcode", mcodeApi);
