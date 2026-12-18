/**
 * Plugin Platform v2 — Isolated frame protocol (`mcode-plugin-frame://`),
 * per-partition network lockdown (`webRequest`), and `<webview>` security guard
 * (§5.1–§5.6).
 *
 * Pure helpers (`handlePluginFrameRequest`, `shouldCancelPluginWebRequest`) are
 * exported separately from Electron bindings so headless smoke tests can assert
 * containment, CSP headers, 403/404/413 responses, and TS transpilation without
 * booting Electron.
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  PLUGIN_APP_FRAME_SCHEME,
  PLUGIN_APP_LIMITS,
  PLUGIN_APP_PARTITION_PREFIX,
  type PluginAppLogEntry,
  type PluginAppPushEvent,
} from "@contracts/pluginApp";
import { getResolvedPluginApp } from "./store.js";
import {
  fileCacheKey,
  resolvePluginAssetPath,
  transpileSource,
} from "./transpiler.js";

export const PLUGIN_FRAME_CSP = [
  "default-src 'self' mcode-plugin-frame:",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' mcode-plugin-frame: data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data: blob:",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join("; ");

const MIME_BY_EXT: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".cjs": "application/javascript; charset=utf-8",
  ".ts": "application/javascript; charset=utf-8",
  ".tsx": "application/javascript; charset=utf-8",
  ".jsx": "application/javascript; charset=utf-8",
  ".mts": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

const TRANSPILE_EXTS = new Set([".ts", ".tsx", ".jsx", ".mts"]);

export interface FrameResponseData {
  status: number;
  headers: Record<string, string>;
  body: Buffer | string;
}

/** Reject raw dot-segment traversal before WHATWG URL normalization can collapse it. */
function hasRawTraversal(rawUrl: string): boolean {
  const afterScheme = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
  const slash = afterScheme.indexOf("/");
  if (slash === -1) return false;
  const rawPath = afterScheme.slice(slash + 1).split(/[?#]/)[0] ?? "";
  let decoded = rawPath;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return true;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return true;
  const segs = decoded.split("/");
  return segs.some((s) => s === "..");
}

/** Pure protocol handler — testable without Electron. */
export async function handlePluginFrameRequest(rawUrl: string): Promise<FrameResponseData> {
  const baseHeaders = {
    "Content-Security-Policy": PLUGIN_FRAME_CSP,
    "X-Content-Type-Options": "nosniff",
  };

  if (hasRawTraversal(rawUrl)) {
    return {
      status: 403,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
      body: "Forbidden: path traversal rejected",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      status: 400,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
      body: "Malformed plugin frame URL",
    };
  }

  if (parsed.protocol !== `${PLUGIN_APP_FRAME_SCHEME}:`) {
    return {
      status: 400,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
      body: "Invalid scheme",
    };
  }

  const pluginKey = decodeURIComponent(parsed.hostname);
  const resolved = getResolvedPluginApp(pluginKey);
  if (!resolved || !resolved.manifest) {
    return {
      status: 404,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
      body: `Plugin not found: ${pluginKey}`,
    };
  }
  if (!resolved.info.enabled || !resolved.info.approved) {
    return {
      status: 403,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
      body: `Plugin is disabled or unapproved: ${pluginKey}`,
    };
  }

  const relPath = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")) || "index.html";
  const filePath = resolvePluginAssetPath(resolved.info.installPath, relPath);
  if (!filePath) {
    // Distinguish symlink/escape from plain missing file when possible
    const candidate = path.resolve(resolved.info.installPath, relPath);
    const rootNorm = path.resolve(resolved.info.installPath);
    const escaped = !candidate.startsWith(rootNorm + path.sep) && candidate !== rootNorm;
    return {
      status: escaped ? 403 : 404,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
      body: escaped ? "Forbidden: path escapes plugin root" : `Not found: ${relPath}`,
    };
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_BY_EXT[ext] ?? "application/octet-stream";
  const cacheControl = resolved.info.isDev ? "no-cache, no-store" : "public, max-age=60";

  if (TRANSPILE_EXTS.has(ext)) {
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch {
      return {
        status: 404,
        headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
        body: `Not found: ${relPath}`,
      };
    }
    if (size > PLUGIN_APP_LIMITS.maxTranspileBytes) {
      return {
        status: 413,
        headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
        body: `Payload Too Large: ${relPath} exceeds 1MB transpile limit`,
      };
    }

    const source = readFileSync(filePath, "utf8");
    const tr = await transpileSource(source, filePath, {
      production: !resolved.info.isDev,
      cacheKey: resolved.info.isDev ? undefined : fileCacheKey(filePath),
    });
    if (!tr.ok) {
      return {
        status: tr.status,
        headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
        body: tr.error,
      };
    }

    let output = tr.code;
    if (tr.sourceMap) {
      const b64 = Buffer.from(tr.sourceMap, "utf8").toString("base64");
      output += `\n//# sourceMappingURL=data:application/json;base64,${b64}\n`;
    }
    return {
      status: 200,
      headers: {
        ...baseHeaders,
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": cacheControl,
      },
      body: output,
    };
  }

  let data: Buffer;
  try {
    data = readFileSync(filePath);
  } catch {
    return {
      status: 404,
      headers: { ...baseHeaders, "Content-Type": "text/plain; charset=utf-8" },
      body: `Not found: ${relPath}`,
    };
  }

  return {
    status: 200,
    headers: {
      ...baseHeaders,
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
    },
    body: data,
  };
}

/**
 * Pure network-lockdown predicate (§5.4): only same-scheme plugin frame URLs
 * plus `data:` / `blob:` are permitted. Everything else (http/https/ws/wss/file)
 * is cancelled at the session webRequest layer.
 */
export function shouldCancelPluginWebRequest(url: string): boolean {
  const lower = url.trim().toLowerCase();
  if (lower.startsWith(`${PLUGIN_APP_FRAME_SCHEME}://`)) return false;
  if (lower.startsWith("data:") || lower.startsWith("blob:")) return false;
  return true;
}

/* ── Electron runtime wiring (lazy-imported so smoke tests stay Electron-free) ── */

const lockedPartitions = new Set<string>();
const blockedCounters = new Map<string, number>();
let blockedFlushTimer: ReturnType<typeof setInterval> | null = null;

/** Throttle guest console logs per pluginKey (20 entries / 10s, §5.6). */
const logWindow = new Map<string, { windowStart: number; count: number }>();

type PushSink = (event: PluginAppPushEvent) => void;
type FrameDisposeHook = (webContentsId: number) => void;

let framePushSink: PushSink | null = null;
let frameDisposeHook: FrameDisposeHook | null = null;

export function setFrameProtocolHooks(hooks: {
  onPushEvent?: PushSink;
  onFrameDestroyed?: FrameDisposeHook;
}): void {
  if (hooks.onPushEvent) framePushSink = hooks.onPushEvent;
  if (hooks.onFrameDestroyed) frameDisposeHook = hooks.onFrameDestroyed;
}

function recordBlockedRequest(pluginKey: string, url: string, logWarn: (msg: string) => void): void {
  let origin = url;
  try {
    origin = new URL(url).origin;
  } catch {
    origin = url.slice(0, 64);
  }
  const bucket = `${pluginKey}|${origin}`;
  blockedCounters.set(bucket, (blockedCounters.get(bucket) ?? 0) + 1);

  if (!blockedFlushTimer) {
    blockedFlushTimer = setInterval(() => {
      if (blockedCounters.size === 0) return;
      for (const [k, count] of blockedCounters.entries()) {
        const [pk, org] = k.split("|");
        logWarn(`[pluginApp:${pk}] blocked ${count} external network request(s) to ${org}`);
      }
      blockedCounters.clear();
    }, 5_000);
    blockedFlushTimer.unref?.();
  }
}

/** Register privileged scheme BEFORE `app.whenReady()` (§5.1). */
export function registerPluginFrameScheme(
  protocolMod: typeof import("electron").protocol,
): void {
  protocolMod.registerSchemesAsPrivileged([
    {
      scheme: PLUGIN_APP_FRAME_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ]);
}

/** Install protocol handler on a given Electron Protocol instance. */
function installProtocolOn(
  protocolMod: { handle: typeof import("electron").protocol.handle },
  logWarn?: (msg: string) => void,
): void {
  protocolMod.handle(PLUGIN_APP_FRAME_SCHEME, async (request): Promise<Response> => {
    const res = await handlePluginFrameRequest(request.url);
    if (res.status >= 400 && logWarn) {
      logWarn(`[pluginApp:frame] ${res.status} ${request.url} — ${String(res.body).slice(0, 200)}`);
    }
    const body = typeof res.body === "string" ? res.body : new Uint8Array(res.body);
    return new Response(body, {
      status: res.status,
      headers: res.headers,
    });
  });
}

/** Install protocol handler on defaultSession after `app.whenReady()` (§5.3). */
export function initPluginFrameProtocol(
  protocolMod: typeof import("electron").protocol,
): void {
  installProtocolOn(protocolMod);
}

/** Install protocol handler + session-level webRequest lockdown for a plugin partition (§5.3 + §5.4). */
export function installPluginSessionNetworkLock(
  sessionMod: typeof import("electron").session,
  pluginKey: string,
  logWarn: (msg: string) => void,
): void {
  const partition = `${PLUGIN_APP_PARTITION_PREFIX}${pluginKey}`;
  if (lockedPartitions.has(partition)) return;
  lockedPartitions.add(partition);

  const part = sessionMod.fromPartition(partition);
  // CRITICAL: Electron custom protocols are per-session! Each plugin partition
  // MUST register its own `mcode-plugin-frame://` protocol handler or the
  // guest <webview> cannot load any resources and stays blank.
  installProtocolOn(part.protocol, logWarn);

  part.webRequest.onBeforeRequest(
    { urls: ["*://*/*", "ws://*/*", "wss://*/*"] },
    (details, callback) => {
      if (shouldCancelPluginWebRequest(details.url)) {
        recordBlockedRequest(pluginKey, details.url, logWarn);
        callback({ cancel: true });
        return;
      }
      callback({ cancel: false });
    },
  );
  // Deny all browser permissions (camera/mic/geolocation/notifications) inside plugin webviews
  part.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  part.setPermissionCheckHandler(() => false);
}

/**
 * Attach `will-attach-webview` + `did-attach-webview` security guard to the
 * main BrowserWindow (§5.2 + §5.6).
 */
export function attachPluginWebviewGuard(
  mainWin: import("electron").BrowserWindow,
  sessionMod: typeof import("electron").session,
  preloadPath: string,
  logWarn: (msg: string) => void,
): void {
  const pendingKeyBySrc = new Map<string, string>();

  mainWin.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    const src = params.src ?? "";
    const partition = params.partition ?? "";

    let parsed: URL;
    try {
      parsed = new URL(src);
    } catch {
      event.preventDefault();
      logWarn(`[pluginApp] rejected webview with invalid src: ${src}`);
      return;
    }

    if (parsed.protocol !== `${PLUGIN_APP_FRAME_SCHEME}:`) {
      event.preventDefault();
      logWarn(`[pluginApp] rejected non-plugin webview src: ${src}`);
      return;
    }

    const pluginKey = decodeURIComponent(parsed.hostname);
    const expectedPartition = `${PLUGIN_APP_PARTITION_PREFIX}${pluginKey}`;
    if (partition !== expectedPartition) {
      event.preventDefault();
      logWarn(`[pluginApp] rejected webview partition mismatch for ${pluginKey}: ${partition}`);
      return;
    }

    const resolved = getResolvedPluginApp(pluginKey);
    if (!resolved || !resolved.info.enabled || !resolved.info.approved) {
      event.preventDefault();
      logWarn(`[pluginApp] rejected webview for disabled/unapproved plugin: ${pluginKey}`);
      return;
    }

    // Force strict guest webPreferences regardless of renderer attributes.
    // Note: `sandbox` is false because electron-vite emits preloads as ESM
    // (`.mjs`), and Electron's sandboxed preload loader only supports CJS
    // require() (mirrors BrowserManager.ts and window.ts). With
    // `contextIsolation: true` and `nodeIntegration: false`, guest page code
    // still has zero Node access and only sees the frozen `window.mcode` bridge.
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = false;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.preload = preloadPath;

    installPluginSessionNetworkLock(sessionMod, pluginKey, logWarn);
    pendingKeyBySrc.set(src, pluginKey);
  });

  mainWin.webContents.on("did-attach-webview", (_event, guestWc) => {
    const guestId = guestWc.id;

    guestWc.on("console-message", (ev) => {
      const url = guestWc.getURL();
      let pluginKey = pendingKeyBySrc.get(url) ?? "";
      if (!pluginKey) {
        try {
          const u = new URL(url);
          if (u.protocol === `${PLUGIN_APP_FRAME_SCHEME}:`) {
            pluginKey = decodeURIComponent(u.hostname);
          }
        } catch {
          return;
        }
      }
      if (!pluginKey) return;

      const level: PluginAppLogEntry["level"] =
        ev.level === "error" ? "error" : ev.level === "warning" ? "warn" : "info";

      // Rate-limit: max 20 log lines per 10 seconds per plugin (§5.6)
      const now = Date.now();
      const bucket = logWindow.get(pluginKey);
      if (!bucket || now - bucket.windowStart > 10_000) {
        logWindow.set(pluginKey, { windowStart: now, count: 1 });
      } else {
        bucket.count += 1;
        if (bucket.count > 20) return;
      }

      framePushSink?.({
        kind: "log",
        entry: {
          pluginKey,
          level,
          message: ev.message,
          source: ev.sourceId || undefined,
          line: ev.lineNumber || undefined,
          timestamp: now,
        },
      });
    });

    // Surface preload/load errors into main.log for easy diagnosis
    guestWc.on("preload-error", (_e, preloadFile, err) => {
      logWarn(`[pluginApp] preload-error in ${preloadFile}: ${err?.message ?? String(err)}`);
    });
    guestWc.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      logWarn(`[pluginApp] did-fail-load (${code}) ${url}: ${desc}`);
    });

    // Block guest navigation away from its own origin
    guestWc.on("will-navigate", (navEvent, targetUrl) => {
      try {
        const cur = new URL(guestWc.getURL());
        const next = new URL(targetUrl);
        if (next.origin !== cur.origin) {
          navEvent.preventDefault();
        }
      } catch {
        navEvent.preventDefault();
      }
    });

    // Block popups inside guest frames (external links must use hostApi shell.openExternal)
    guestWc.setWindowOpenHandler(() => ({ action: "deny" }));

    guestWc.on("destroyed", () => {
      frameDisposeHook?.(guestId);
    });
  });
}
