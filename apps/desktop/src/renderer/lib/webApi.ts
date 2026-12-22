/**
 * webApi — the HTTP/SSE transport shim that replaces `window.api` when the
 * shared renderer bundle runs in a plain browser (the phone).
 *
 * The desktop renderer gets `window.api` injected by the preload bridge; in a
 * phone browser there is no preload, so `main.tsx` detects the absence and
 * installs the object created here instead. Everything else — sessionStore,
 * components, all the PC-side optimizations — is the same code.
 *
 * Transport:
 *  - RPC: `POST /api/rpc { method, input }` with `Authorization: Bearer
 *    <deviceToken>`. Only the whitelisted method set (see main/mobile/mobileRpc)
 *    is served; anything else 404s.
 *  - Events: one SSE stream (`/api/events?token=…`) carrying the same
 *    `RuntimeEvent` union the desktop receives over `claude:event`. The bus
 *    deliberately keeps no buffer: a missed delta is recovered on the next
 *    message hydration (the store re-fetches the session snapshot), same as
 *    the desktop reconnect path.
 *
 * Auth: the device token is issued once at pairing (QR + 6-digit code, see
 * {@link pairWithCode}) and lives in localStorage. A 401 anywhere clears it so
 * the pairing gate re-appears instead of looping on dead credentials.
 *
 * Desktop-only surface (terminal / browser / lsp / shell / dialogs / app
 * updates / secrets management) is intentionally ABSENT: the proxy fallback
 * turns any such call into a clear "not available in web mode" error, and the
 * mobile shell hides the UI that would call it.
 */
import type { Api } from "../../preload/index.js";
import { IPC } from "@contracts/ipc";
import type { Locale, PickedImage } from "@contracts/ipc";
import type { RuntimeEvent } from "@contracts/runtime";
import type { ThemeState } from "./theme.js";
import type {
  MobileAuthCheckResult,
  MobileRpcResponse,
  MobileUploadResult,
  PairingVerifyInput,
  PairingVerifyResult,
} from "@contracts/mobile";
import { translate } from "@renderer/lib/i18n/core.js";

const TOKEN_KEY = "mcode-web-token";
const ENDPOINT_KEY = "mcode-web-endpoint";
const THEME_KEY = "mcode-web-theme";

/** Current UI language for error messages. This module must NOT import
 *  sessionStore: lib/api.ts constructs `createWebApi()` during module
 *  evaluation, and the store imports api.ts — a store import here would form
 *  a module-evaluation cycle that crashes phone boot in TDZ. The store keeps
 *  `<html lang>` in sync with the locale at hydrate and on every switch
 *  (defaulting to zh when unset), which is exactly what we need at error
 *  time — long after boot. */
function uiLocale(): Locale {
  return document.documentElement.lang === "en" ? "en" : "zh";
}

/** Cap for user-picked images (mirrors the desktop picker's main-side cap and
 *  the SendTurnImageSchema 6M-char ceiling). */
const PICK_IMAGE_MAX_CHARS = 6_000_000;
/** Raw file cap before canvas downscaling in the web image picker (50 MB). */
const PICK_IMAGE_MAX_RAW_BYTES = 50 * 1024 * 1024;
const ALLOWED_WEB_IMAGE_MIME = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);
const WEB_UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;

/* ────────────────────────── auth / pairing ────────────────────────── */

function readAuth(): { token: string | null; endpoint: string | null } {
  try {
    return {
      token: localStorage.getItem(TOKEN_KEY),
      endpoint: localStorage.getItem(ENDPOINT_KEY),
    };
  } catch {
    return { token: null, endpoint: null };
  }
}

function writeAuth(token: string, endpoint: string): void {
  try {
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(ENDPOINT_KEY, endpoint);
  } catch {
    // private mode etc. — the pairing gate will just re-appear on reload
  }
}

/** True when this browser holds a device token (pairing completed). */
export function isPaired(): boolean {
  return !!readAuth().token;
}

/** Subscribers notified whenever the device token is dropped — a 401 in `rpc`
 *  (the PC removed the device, or restarted with a fresh DB) or an explicit
 *  logout in settings. The phone shell subscribes so it falls back to the
 *  pairing screen instead of looping on dead credentials. */
const authLostSubs = new Set<() => void>();

/** Subscribe to device-auth loss. Returns an unsubscribe. */
export function onAuthLost(cb: () => void): () => void {
  authLostSubs.add(cb);
  return () => {
    authLostSubs.delete(cb);
  };
}

/** Drop the local device token — back to the pairing gate. Closes any active
 *  SSE stream first so re-pairing opens a fresh authenticated stream instead
 *  of keeping the stale EventSource singleton alive. Notifies `onAuthLost`
 *  subscribers so the shell can re-show the pairing screen. */
export function clearAuth(): void {
  closeSse("idle");
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(ENDPOINT_KEY);
  } catch {
    // ignore
  }
  for (const fn of authLostSubs) {
    try {
      fn();
    } catch {
      // a subscriber throwing must not block the others
    }
  }
}

/** The LAN endpoint the server reported at pairing time (diagnostics only —
 *  all API calls are same-origin relative paths). */
export function getPairEndpoint(): string | null {
  return readAuth().endpoint;
}

/** Build a same-origin, token-authenticated media stream URL for the phone's
 *  inline `<video>` elements (`/api/media?path=…&token=…`).
 *
 *  Relative on purpose: the page is served by the mobile server itself, so a
 *  relative URL follows whatever origin the phone is actually on (LAN IP or
 *  the relay domain) — a stored absolute endpoint would go stale when the
 *  IP changes. The token rides the query string because media elements
 *  cannot set an Authorization header; that's the same channel the SSE
 *  `EventSource` already uses. Returns null when unpaired — callers fall
 *  back to the unplayable-media tile. */
export function authenticatedMediaUrl(filePath: string): string | null {
  const { token } = readAuth();
  if (!token) return null;
  return `/api/media?path=${encodeURIComponent(filePath)}&token=${encodeURIComponent(token)}`;
}

/* ────────────── share links (`#token=…`) ────────────── */

/** Read the device token from the URL hash (`#token=…`) — the share-link
 *  form produced by {@link buildShareUrl}. Deliberately the fragment, not a
 *  query param: the fragment never leaves the browser, so the token cannot
 *  land in server logs / proxies along the way. */
function readShareToken(): string | null {
  try {
    const raw = window.location.hash.replace(/^#/, "");
    if (!raw) return null;
    const value = new URLSearchParams(raw).get("token");
    return value || null;
  } catch {
    return null;
  }
}

/** Drop the `#token=…` fragment (path + query stay). */
export function stripShareTokenFromUrl(): void {
  try {
    if (window.location.hash) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  } catch {
    // non-critical — ignore
  }
}

/** True when the URL carries a share-link token — the shell's boot gate uses
 *  this to hold the splash screen while the token is being adopted. */
export function hasShareTokenInUrl(): boolean {
  return !!readShareToken();
}

/** Try to enter the app via a share link's token instead of pairing: probe
 *  the PC first (`/api/auth/check`), and only a token the server still
 *  accepts gets stored — a revoked shared link must fall through to the
 *  pairing screen, not loop on dead credentials. Resolves true when the
 *  token was adopted (caller enters the app directly). On an unreachable PC
 *  the fragment is kept, so a reload retries the adoption for free. */
export async function adoptTokenFromUrl(timeoutMs = 8000): Promise<boolean> {
  const token = readShareToken();
  if (!token) return false;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch("/api/auth/check", {
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    if (res.status === 401) {
      // Dead token (device revoked / DB wiped) — strip so reloads don't
      // retry a link that can never work again.
      stripShareTokenFromUrl();
      return false;
    }
    if (!res.ok) return false; // transport failure — keep the fragment
    const body = (await res.json().catch(() => null)) as MobileAuthCheckResult | null;
    if (!body?.ok) return false;
    writeAuth(token, body.endpoint);
    stripShareTokenFromUrl();
    return true;
  } catch {
    return false; // network / timeout — keep the fragment for a retry
  } finally {
    clearTimeout(timer);
  }
}

/** Build the share link for the current pairing: app origin plus the device
 *  token in the fragment. Opening it on another device adopts the token (see
 *  {@link adoptTokenFromUrl}) and enters the app without the pairing code —
 *  the link is a credential, treat it like a password. Null when this
 *  browser has no stored token (i.e. not paired). */
export function buildShareUrl(): string | null {
  const { token } = readAuth();
  if (!token) return null;
  return `${window.location.origin}/#token=${encodeURIComponent(token)}`;
}

/** Probe the stored device token against the PC.
 *
 *  This is the gate that decides whether the code form may be skipped:
 *  - `"ok"` — the PC accepted the token. Enter the app.
 *  - `"invalid"` — the PC actively rejected it (revoked device, wiped DB), the
 *    only case where re-pairing is genuinely required. Callers should clear the
 *    token and fall back to the pairing screen.
 *  - `"unreachable"` — network blip, timeout, or a 5xx. NOT an auth failure:
 *    callers must keep the token and carry on. A phone away from the desk is
 *    exactly when the user cannot read a new verification code off the PC, so a
 *    flaky link must never cost them their pairing. */
export async function checkStoredAuth(timeoutMs = 5000): Promise<"ok" | "invalid" | "unreachable"> {
  const { token } = readAuth();
  if (!token) return "invalid";
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch("/api/auth/check", {
      headers: { Authorization: `Bearer ${token}` },
      signal: ac.signal,
    });
    if (res.status === 401) return "invalid";
    if (!res.ok) return "unreachable";
    const body = (await res.json().catch(() => null)) as MobileAuthCheckResult | null;
    return body?.ok ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

/** Complete pairing: exchange the nonce + 6-digit code for a device token.
 *  The nonce came from the QR URL (`?nonce=…`); the code is typed on the
 *  phone and displayed on the PC. */
export async function pairWithCode(input: PairingVerifyInput): Promise<PairingVerifyResult> {
  const res = await fetch("/api/pair/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(
      body.error ?? translate(uiLocale(), "lib.web.pairFailed", { status: res.status }),
    );
  }
  const result = (await res.json()) as PairingVerifyResult;
  writeAuth(result.deviceToken, result.endpoint);
  // The fresh token supersedes any share-link token still sitting in the
  // address bar (link failed to adopt → user paired by code instead).
  stripShareTokenFromUrl();
  return result;
}

/** Lightweight connectivity probe — no auth required. */
export async function webHealth(): Promise<boolean> {
  try {
    const res = await fetch("/api/health");
    if (!res.ok) return false;
    const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return !!body?.ok;
  } catch {
    return false;
  }
}

/* ────────────────────────── RPC core ────────────────────────── */

/** Per-method client-side deadlines (ms). Without one, a request stalled by a
 * restarting PC or a LAN hiccup leaves the Promise pending forever — and any
 * loading spinner bound to it spinning with no error to surface. */
const RPC_TIMEOUT_MS: Record<string, number> = {
  // Drives a 60s-abort SDK query server-side (commit-message generation) —
  // budget the client slightly above that so the server's own error (which
  // carries the real cause) wins the race over the generic timeout.
  "git:generateCommitMessage": 75_000,
  // Chat-history pages are the biggest payloads on this wire — over a slow
  // relay tunnel a page can legitimately take tens of seconds to drain. The
  // 30s default aborted these MID-DOWNLOAD, which stranded the thread on its
  // live SSE tail (a running session) or the empty welcome (an idle one)
  // until a reopen. Pages are small now (see the store's MOBILE_*_PAGE_SIZE),
  // so this budget only has to cover throughput, not size.
  "session:messages": 90_000,
};
const RPC_DEFAULT_TIMEOUT_MS = 30_000;

async function rpc<T = unknown>(method: string, input?: unknown): Promise<T> {
  const { token } = readAuth();
  if (!token)
    throw new Error(translate(uiLocale(), "lib.web.notPaired"));
  const timeoutMs = RPC_TIMEOUT_MS[method] ?? RPC_DEFAULT_TIMEOUT_MS;
  let timedOut = false;
  const ac = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, timeoutMs);
  try {
    const res = await fetch("/api/rpc", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ method, input }),
      signal: ac.signal,
    });
    if (res.status === 401) {
      // Token revoked on the PC side — clear local auth so the pairing screen
      // reappears instead of silently looping on bad credentials.
      clearAuth();
      throw new Error(translate(uiLocale(), "lib.web.deviceRevoked"));
    }
    const envelope = (await res.json().catch(() => null)) as MobileRpcResponse | null;
    if (!envelope || !envelope.ok) {
      throw new Error(
        envelope && !envelope.ok
          ? envelope.error
          : translate(uiLocale(), "lib.web.rpcFailed", { status: res.status }),
      );
    }
    return envelope.result as T;
  } catch (err) {
    // Distinguish our deadline from any other abort/network failure so the
    // user gets an actionable message instead of an opaque "AbortError".
    if (timedOut) {
      throw new Error(
        translate(uiLocale(), "lib.web.timeout", {
          sec: Math.round(timeoutMs / 1000),
        }),
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Desktop-only stub: throws a clear error. Used for whitelisted-group
 *  members that exist on the desktop Api shape but have no web meaning. */
function webUnsupported(name: string): never {
  throw new Error(translate(uiLocale(), "lib.web.unavailable", { name }));
}

/** Callable proxy standing in for an absent desktop-only namespace
 *  (`api.lsp`, `api.terminal`, …). It is itself callable, and every property
 *  access yields another such proxy, so the shared code's
 *  `api.<ns>.<method>()` shape surfaces one diagnosable error
 *  ("api.<ns>.<method> 在移动端不可用") instead of an opaque
 *  `TypeError: ... is not a function` (a bare function has no `.<method>`). */
function unsupportedNamespace(path: string): unknown {
  const callable = (): never => webUnsupported(path);
  return new Proxy(callable, {
    get: (_t, prop) =>
      typeof prop === "string" ? unsupportedNamespace(`${path}.${prop}`) : undefined,
  });
}

/* ────────────────────────── SSE event bus & connection state ────────────────────────── */

export type MobileConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "offline";

export interface MobileConnectionSnapshot {
  state: MobileConnectionState;
  lastHeartbeatAt: number | null;
  reconnectAttempt: number;
}

type RuntimeSubscriber = (e: RuntimeEvent) => void;
type ConnectionSubscriber = (snap: MobileConnectionSnapshot) => void;

const runtimeSubscribers = new Set<RuntimeSubscriber>();
const connectionSubscribers = new Set<ConnectionSubscriber>();

/** Server emits `event: ping` every 15s; 38s silence (~2.5 missed beats)
 *  means the TCP link is likely half-open and needs an explicit teardown +
 *  reconnect (browsers often take minutes to notice a dead mobile NAT socket). */
const SSE_WATCHDOG_MS = 38_000;
const SSE_RECONNECT_BASE_MS = 1_500;
const SSE_RECONNECT_MAX_MS = 10_000;

let sse: EventSource | null = null;
let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let connectionSnap: MobileConnectionSnapshot = {
  state: "idle",
  lastHeartbeatAt: null,
  reconnectAttempt: 0,
};

function publishConnectionState(patch: Partial<MobileConnectionSnapshot>): void {
  const next: MobileConnectionSnapshot = { ...connectionSnap, ...patch };
  if (
    next.state === connectionSnap.state &&
    next.lastHeartbeatAt === connectionSnap.lastHeartbeatAt &&
    next.reconnectAttempt === connectionSnap.reconnectAttempt
  ) {
    return;
  }
  connectionSnap = next;
  for (const fn of connectionSubscribers) {
    try {
      fn(next);
    } catch {
      // ignore subscriber errors
    }
  }
}

export function getMobileConnectionSnapshot(): MobileConnectionSnapshot {
  return connectionSnap;
}

export function onMobileConnectionState(cb: ConnectionSubscriber): () => void {
  connectionSubscribers.add(cb);
  cb(connectionSnap);
  return () => {
    connectionSubscribers.delete(cb);
  };
}

function clearSseTimers(): void {
  if (watchdogTimer) {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function closeSse(nextState: MobileConnectionState): void {
  clearSseTimers();
  if (sse) {
    try {
      sse.close();
    } catch {
      // ignore
    }
    sse = null;
  }
  publishConnectionState({ state: nextState, reconnectAttempt: nextState === "idle" ? 0 : connectionSnap.reconnectAttempt });
}

function armWatchdog(): void {
  if (watchdogTimer) clearTimeout(watchdogTimer);
  watchdogTimer = setTimeout(() => {
    // Heartbeat missed — force teardown & reconnect so half-open mobile NAT
    // connections recover immediately instead of hanging forever.
    scheduleSseReconnect(true);
  }, SSE_WATCHDOG_MS);
}

function scheduleSseReconnect(immediate = false): void {
  if (runtimeSubscribers.size === 0 || !readAuth().token) {
    closeSse("idle");
    return;
  }
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    closeSse("offline");
    return;
  }
  const attempt = immediate ? 0 : connectionSnap.reconnectAttempt + 1;
  closeSse("reconnecting");
  publishConnectionState({ state: "reconnecting", reconnectAttempt: attempt });
  const delay = immediate
    ? 0
    : Math.min(SSE_RECONNECT_BASE_MS * Math.pow(2, Math.max(0, attempt - 1)), SSE_RECONNECT_MAX_MS);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureSse();
  }, delay);
}

/** Force an immediate SSE reconnect (used by the offline/reconnecting banner
 *  button and by foreground/online wakeups). */
export function reconnectMobileSse(): void {
  if (runtimeSubscribers.size === 0 || !readAuth().token) return;
  scheduleSseReconnect(true);
}

/** Called when the phone tab returns to foreground or regains network:
 *  rebuilds the stream if closed, offline, or stale past one heartbeat window. */
export function notifyMobileForegroundWake(): void {
  if (runtimeSubscribers.size === 0 || !readAuth().token) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    closeSse("offline");
    return;
  }
  const now = Date.now();
  const stale =
    !sse ||
    sse.readyState !== EventSource.OPEN ||
    connectionSnap.state !== "connected" ||
    (connectionSnap.lastHeartbeatAt !== null && now - connectionSnap.lastHeartbeatAt > 20_000);
  if (stale) {
    scheduleSseReconnect(true);
  }
}

export function notifyMobileOffline(): void {
  if (runtimeSubscribers.size === 0) return;
  closeSse("offline");
}

function ensureSse(): void {
  if (sse) return;
  const { token } = readAuth();
  if (!token) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    publishConnectionState({ state: "offline" });
    return;
  }
  publishConnectionState({
    state: connectionSnap.reconnectAttempt > 0 ? "reconnecting" : "connecting",
  });
  const es = new EventSource(`/api/events?token=${encodeURIComponent(token)}`);
  sse = es;
  armWatchdog();

  es.onopen = () => {
    if (sse !== es) return;
    armWatchdog();
    publishConnectionState({
      state: "connected",
      lastHeartbeatAt: Date.now(),
      reconnectAttempt: 0,
    });
  };

  es.addEventListener("ping", () => {
    if (sse !== es) return;
    armWatchdog();
    publishConnectionState({
      state: "connected",
      lastHeartbeatAt: Date.now(),
      reconnectAttempt: 0,
    });
  });

  es.onmessage = (ev) => {
    if (sse !== es) return;
    armWatchdog();
    publishConnectionState({
      state: "connected",
      lastHeartbeatAt: Date.now(),
      reconnectAttempt: 0,
    });
    try {
      const parsed = JSON.parse(ev.data as string) as { sessionId: string; event: RuntimeEvent };
      for (const fn of runtimeSubscribers) fn(parsed.event);
    } catch {
      // malformed frame — ignore
    }
  };

  es.onerror = () => {
    if (sse !== es) return;
    // Close explicitly and manage backoff ourselves so we have deterministic
    // connection state transitions + watchdog recovery.
    scheduleSseReconnect(false);
  };
}

function subscribeRuntime(fn: RuntimeSubscriber): () => void {
  runtimeSubscribers.add(fn);
  ensureSse();
  return () => {
    runtimeSubscribers.delete(fn);
    if (runtimeSubscribers.size === 0) {
      closeSse("idle");
    }
  };
}

/* ────────────────────────── local (no-server) impls ────────────────────────── */

function themeGet(): Promise<ThemeState> {
  const stored = localStorage.getItem(THEME_KEY);
  const theme: ThemeState["theme"] =
    stored === "dark" || stored === "light" || stored === "system" ? stored : "system";
  const effective: ThemeState["effective"] =
    theme === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : theme;
  return Promise.resolve({ theme, effective });
}

function themeSet(input: { theme: string }): Promise<ThemeState> {
  try {
    if (input.theme === "dark" || input.theme === "light" || input.theme === "system") {
      localStorage.setItem(THEME_KEY, input.theme);
    }
  } catch {
    // ignore
  }
  // Mirror the desktop handler: return the freshly-resolved state so callers
  // can apply it immediately without a second get.
  return themeGet();
}

/** Open a browser `<input type="file">` picker, appending it temporarily to
 *  `document.body` so iOS Safari never drops the `change` event while the
 *  native photo/file sheet is open. */
export function pickBrowserFiles(opts: {
  accept?: string;
  multiple?: boolean;
}): Promise<File[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    if (opts.accept) input.accept = opts.accept;
    input.multiple = opts.multiple ?? true;
    input.style.position = "fixed";
    input.style.left = "-9999px";
    input.style.top = "-9999px";
    input.style.opacity = "0";
    input.style.pointerEvents = "none";

    let done = false;
    const cleanup = () => {
      if (input.parentNode) input.parentNode.removeChild(input);
    };
    const finish = (files: File[]) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(files);
    };

    input.onchange = () => finish(Array.from(input.files ?? []));
    input.oncancel = () => finish([]);
    input.onerror = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new Error(translate(uiLocale(), "lib.web.pickerFailed")));
    };
    document.body.appendChild(input);
    input.click();
  });
}

function bytesToBase64(buf: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < buf.length; i += chunk) {
    binary += String.fromCharCode(...buf.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Downscale/re-encode an image File via canvas into JPEG <= PICK_IMAGE_MAX_CHARS. */
async function compressImageFileForWeb(file: File): Promise<string | null> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("decode failed"));
      el.src = objectUrl;
    });
    const maxDim = 2048;
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const out = canvas.toDataURL("image/jpeg", 0.85);
    const match = /^data:image\/jpeg;base64,(.+)$/s.exec(out);
    if (!match || match[1].length > PICK_IMAGE_MAX_CHARS) return null;
    return match[1];
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** Stream a File directly to `POST /api/upload?name=…` on the desktop host,
 *  returning the saved temp path on the PC so the agent and media viewer
 *  can read/stream it without base64 memory inflation on the phone. */
export function uploadMobileFile(
  file: File,
  onProgress?: (pct: number) => void,
): Promise<{ path: string; name: string; size: number }> {
  const { token } = readAuth();
  if (!token) {
    return Promise.reject(new Error(translate(uiLocale(), "lib.web.notPaired")));
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/upload?name=${encodeURIComponent(file.name || "upload.bin")}`);
    xhr.setRequestHeader("Authorization", `Bearer ${token}`);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.timeout = WEB_UPLOAD_TIMEOUT_MS;

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0 && onProgress) {
        onProgress(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
      }
    };

    xhr.onload = () => {
      if (xhr.status === 401) {
        clearAuth();
        reject(new Error(translate(uiLocale(), "lib.web.deviceRevoked")));
        return;
      }
      let parsed: MobileUploadResult | null = null;
      try {
        parsed = JSON.parse(xhr.responseText) as MobileUploadResult;
      } catch {
        parsed = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && parsed?.ok) {
        resolve({ path: parsed.path, name: parsed.name, size: parsed.size });
        return;
      }
      const errMsg =
        parsed && !parsed.ok
          ? parsed.error
          : translate(uiLocale(), "lib.web.uploadFailed", { status: xhr.status });
      reject(new Error(errMsg));
    };

    xhr.onerror = () => {
      reject(new Error(translate(uiLocale(), "lib.web.uploadFailed", { status: xhr.status || 0 })));
    };
    xhr.onabort = () => {
      reject(new Error(translate(uiLocale(), "lib.web.uploadAborted")));
    };
    xhr.ontimeout = () => {
      reject(
        new Error(
          translate(uiLocale(), "lib.web.timeout", {
            sec: Math.round(WEB_UPLOAD_TIMEOUT_MS / 1000),
          }),
        ),
      );
    };

    xhr.send(file);
  });
}

/** Web stand-in for the OS image picker: `<input type=file accept="image/*">`.
 *  Large phone camera photos or non-allowlist formats (HEIC/BMP/etc.) are
 *  downscaled/re-encoded via canvas so they pass SendTurn limits. */
async function pickImagesWeb(): Promise<{ images: PickedImage[]; skipped: string[] }> {
  const files = await pickBrowserFiles({ accept: "image/*", multiple: true });
  const images: PickedImage[] = [];
  const skipped: string[] = [];
  await Promise.all(
    files.map(async (f) => {
      const mime = f.type.toLowerCase();
      const name = f.name || "image.jpg";
      if (f.size > PICK_IMAGE_MAX_RAW_BYTES) {
        skipped.push(name);
        return;
      }
      try {
        if (ALLOWED_WEB_IMAGE_MIME.has(mime)) {
          const data = bytesToBase64(new Uint8Array(await f.arrayBuffer()));
          if (data.length <= PICK_IMAGE_MAX_CHARS) {
            images.push({ name, data, mimeType: mime as PickedImage["mimeType"] });
            return;
          }
        }
        const compressed = await compressImageFileForWeb(f);
        if (compressed) {
          images.push({ name, data: compressed, mimeType: "image/jpeg" });
        } else {
          skipped.push(name);
        }
      } catch {
        skipped.push(name);
      }
    }),
  );
  return { images, skipped };
}

/** Copy an image data URL onto the clipboard via navigator.clipboard (the
 *  desktop goes through main because contextIsolation blocks this). */
async function writeImageWeb(input: { dataUrl: string }): Promise<{ ok: boolean; error?: string }> {
  try {
    const blob = await (await fetch(input.dataUrl)).blob();
    await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/* ────────────────────────── group implementations ────────────────────────── */

const claude: Api["claude"] = {
  startSession: (input) => rpc("claude:startSession", input),
  // Side chats are a desktop right-panel surface; return an empty list so
  // shared store hydration never fires a 404 on mobile.
  listSideChats: () => Promise.resolve({ sessions: [] }),
  sendTurn: (input) => rpc("claude:sendTurn", input),
  interrupt: (input) => rpc("claude:interrupt", input),
  stopTask: (input) => rpc("claude:stopTask", input),
  clearSettledTasks: (input) => rpc("claude:clearSettledTasks", input),
  stopService: (input) => rpc("claude:stopService", input),
  approve: (input) => rpc("claude:approve", input),
  // Global always-allow editor is desktop-only (settings panel); the phone
  // still participates in GLOBAL grants through approve's alwaysScope above.
  listGlobalAllowedTools: () => webUnsupported("claude.listGlobalAllowedTools"),
  saveGlobalAllowedTools: () => webUnsupported("claude.saveGlobalAllowedTools"),
  // Trusted-domain editor is desktop-only (settings panel); the phone still
  // participates in domain grants through approve's grantDomain.
  listTrustedBrowserDomains: () => webUnsupported("claude.listTrustedBrowserDomains"),
  saveTrustedBrowserDomains: () => webUnsupported("claude.saveTrustedBrowserDomains"),
  respondQuestion: (input) => rpc("claude:respondQuestion", input),
  respondPlanApproval: (input) => rpc("claude:respondPlanApproval", input),
  rewindTurn: (input) => rpc("claude:rewindTurn", input),
  reviseConversation: (input) => rpc("claude:reviseConversation", input),
};

const project: Api["project"] = {
  create: () => webUnsupported("project.create"),
  list: () => rpc("project:list"),
  sessions: (input) => rpc("project:sessions", input),
  delete: (input) => rpc("project:delete", input),
  archive: (input) => rpc("project:archive", input),
  setGroup: (input) => rpc("project:setGroup", input),
  reorder: (input) => rpc("project:reorder", input),
  setPinned: (input) => rpc("project:pin", input),
  rename: (input) => rpc("project:rename", input),
};

const session: Api["session"] = {
  search: (input) => rpc("session:search", input),
  searchBookmarks: (input) => rpc("session:searchBookmarks", input),
  messages: (input) => rpc("session:messages", input),
  get: (input) => rpc("session:get", input),
  saveMessages: (input) => rpc("session:saveMessages", input),
  upsertMessages: (input) => rpc("session:upsertMessages", input),
  truncateAndInsertMessages: (input) => rpc("session:truncateAndInsertMessages", input),
  updateSettings: (input) => rpc("session:updateSettings", input),
  delete: (input) => rpc("session:delete", input),
  archive: (input) => rpc("session:archive", input),
  rename: (input) => rpc("session:rename", input),
  pin: (input) => rpc("session:pin", input),
  updateBookmarks: (input) => rpc("session:updateBookmarks", input),
  listPinned: () => rpc("session:listPinned"),
  listAll: (input) => rpc("session:listAll", input),
  fork: (input) => rpc("session:fork", input),
  contextPreview: (input) => rpc("session:contextPreview", input),
};

const provider: Api["provider"] = {
  list: () => rpc("provider:list"),
};

const customModel: Api["customModel"] = {
  list: () => rpc("customModel:list"),
  save: () => webUnsupported("customModel.save"),
  delete: () => webUnsupported("customModel.delete"),
  test: () => webUnsupported("customModel.test"),
  fetchModels: () => webUnsupported("customModel.fetchModels"),
  getToken: () => webUnsupported("customModel.getToken"),
  getSyncState: () => webUnsupported("customModel.getSyncState"),
  setActive: () => webUnsupported("customModel.setActive"),
  setSyncTarget: () => webUnsupported("customModel.setSyncTarget"),
  importSettings: () => webUnsupported("customModel.importSettings"),
  claudeCli: () => rpc("customModel:claudeCli"),
};

const piModels: Api["piModels"] = {
  list: () => webUnsupported("piModels.list"),
  save: () => webUnsupported("piModels.save"),
  delete: () => webUnsupported("piModels.delete"),
  listAvailable: () => rpc("piModels:listAvailable"),
  getApiKey: () => webUnsupported("piModels.getApiKey"),
};

// Terminal Pi session import is a desktop-only affordance (the phone has no
// project context menu to trigger it from; imported sessions reach the phone
// through the normal session sync).
const piSessions: Api["piSessions"] = {
  scan: () => webUnsupported("piSessions.scan"),
};

// Read-only like piModels: the phone only needs the picker's model list;
// provider save/delete/getApiKey stay desktop-only (secrets management).
const codexModels: Api["codexModels"] = {
  list: () => rpc("codexModels:list"),
  save: () => webUnsupported("codexModels.save"),
  delete: () => webUnsupported("codexModels.delete"),
  getApiKey: () => webUnsupported("codexModels.getApiKey"),
};

// OpenCode official-login surface: the phone needs listModels (the send
// guard resolves the selection against it) and authStatus (login banner);
// credential writes (connectKey/logout) stay desktop-only.
const opencode: Api["opencode"] = {
  listModels: (input) => rpc("opencode:listModels", input),
  authStatus: () => rpc("opencode:authStatus"),
  connectKey: () => webUnsupported("opencode.connectKey"),
  logout: () => webUnsupported("opencode.logout"),
};

const antigravity: Api["antigravity"] = {
  listModels: (input) => rpc("antigravity:listModels", input),
  cliStatus: (input) => rpc("antigravity:cliStatus", input),
  usage: (input) => rpc("antigravity:usage", input),
  listAccounts: () => rpc("antigravity:listAccounts"),
  selectAccount: (input) => rpc("antigravity:selectAccount", input),
  saveAccount: () => webUnsupported("antigravity.saveAccount"),
  captureGoogleAccount: () => webUnsupported("antigravity.captureGoogleAccount"),
  probeGoogleLogin: () => webUnsupported("antigravity.probeGoogleLogin"),
  startGoogleLogin: () => webUnsupported("antigravity.startGoogleLogin"),
  submitGoogleLoginCode: () => webUnsupported("antigravity.submitGoogleLoginCode"),
  cancelGoogleLogin: () => webUnsupported("antigravity.cancelGoogleLogin"),
  getGoogleLoginState: () => webUnsupported("antigravity.getGoogleLoginState"),
  renameAccount: () => webUnsupported("antigravity.renameAccount"),
  getApiKey: () => webUnsupported("antigravity.getApiKey"),
  deleteAccount: () => webUnsupported("antigravity.deleteAccount"),
};

const skills: Api["skills"] = {
  list: (input) => rpc("skills:list", input),
  read: (input) => rpc("skills:read", input),
  save: () => webUnsupported("skills.save"),
  delete: () => webUnsupported("skills.delete"),
  scanSources: () => webUnsupported("skills.scanSources"),
  import: () => webUnsupported("skills.import"),
};

const file: Api["file"] = {
  readFile: (input) => rpc("file:readFile", input),
  readBinary: (input) => rpc("file:readBinary", input),
  // The PDF preview pane is desktop-only (no phone-shell editor), and the
  // asset reader resolves the local pdfjs-dist install — meaningless over HTTP.
  readPdfjsAsset: () => webUnsupported("file.readPdfjsAsset"),
  // Attachment-card view gating delegates to main's containment check so
  // project files and uploaded temp attachments can be opened on mobile too.
  isViewable: (input) => rpc("file:isViewable", input),
  resolveExternal: (input) => rpc("file:resolveExternal", input),
  pickImages: () => pickImagesWeb(),
  listDir: (input) => rpc("file:listDir", input),
  search: (input) => rpc("file:search", input),
  grep: () => webUnsupported("file.grep"),
  writeFile: () => webUnsupported("file.writeFile"),
  writeBinary: () => webUnsupported("file.writeBinary"),
  mkdir: () => webUnsupported("file.mkdir"),
  delete: () => webUnsupported("file.delete"),
  rename: () => webUnsupported("file.rename"),
  copy: () => webUnsupported("file.copy"),
  pasteFromClipboard: () => webUnsupported("file.pasteFromClipboard"),
  pasteImagesFromClipboard: () => webUnsupported("file.pasteImagesFromClipboard"),
  // Browsers never expose real paths for dragged files (always ""), so the
  // composer's external-drop handler falls back to its paste pipeline.
  getPathForFile: () => "",
};

const git: Api["git"] = {
  discoverRepos: (input) => rpc("git:discoverRepos", input),
  status: (input) => rpc("git:status", input),
  stage: (input) => rpc("git:stage", input),
  unstage: (input) => rpc("git:unstage", input),
  commit: (input) => rpc("git:commit", input),
  push: (input) => rpc("git:push", input),
  pull: (input) => rpc("git:pull", input),
  diff: (input) => rpc("git:diff", input),
  fileBlob: (input) => rpc("git:fileBlob", input),
  discard: () => webUnsupported("git.discard"),
  generateCommitMessage: (input) => rpc("git:generateCommitMessage", input),
  cancelGenerateCommitMessage: (input) => rpc("git:cancelGenerateCommitMessage", input),
  log: (input) => rpc("git:log", input),
  showCommit: (input) => rpc("git:showCommit", input),
  showFile: () => webUnsupported("git.showFile"),
  listBranches: (input) => rpc("git:listBranches", input),
  checkout: (input) => rpc("git:checkout", input),
  deleteBranch: () => webUnsupported("git.deleteBranch"),
  mergePreview: () => webUnsupported("git.mergePreview"),
  merge: () => webUnsupported("git.merge"),
  mergeAbort: () => webUnsupported("git.mergeAbort"),
  worktreeList: () => webUnsupported("git.worktreeList"),
  worktreeStatus: () => webUnsupported("git.worktreeStatus"),
  worktreeMergeBack: () => webUnsupported("git.worktreeMergeBack"),
  worktreeRemove: () => webUnsupported("git.worktreeRemove"),
};

const setting: Api["setting"] = {
  get: (input) => rpc("setting:get", input),
  set: (input) => rpc("setting:set", input),
  getMany: (input) => rpc("setting:getMany", input),
};

/** Voice input requires the desktop main-process ASR engine; the mobile/web
 *  shell has no microphone capture bridge, so every call is unsupported. */
const voice: Api["voice"] = {
  start: () => webUnsupported("voice.start"),
  feed: () => webUnsupported("voice.feed"),
  stop: () => webUnsupported("voice.stop"),
  cancel: () => webUnsupported("voice.cancel"),
  modelList: () => webUnsupported("voice.modelList"),
  warmup: () => webUnsupported("voice.warmup"),
  downloadModel: () => webUnsupported("voice.downloadModel"),
  cancelModelDownload: () => webUnsupported("voice.cancelModelDownload"),
  selectModel: () => webUnsupported("voice.selectModel"),
  removeModel: () => webUnsupported("voice.removeModel"),
  getModelDir: () => webUnsupported("voice.getModelDir"),
  setModelDir: () => webUnsupported("voice.setModelDir"),
};

const theme: Api["theme"] = {
  get: () => themeGet(),
  set: (input) => themeSet(input),
};

const runtimes: Api["runtimes"] = {
  list: () => webUnsupported("runtimes.list"),
  checkUpdates: () => webUnsupported("runtimes.checkUpdates"),
  install: () => webUnsupported("runtimes.install"),
  installLocal: () => webUnsupported("runtimes.installLocal"),
  remove: () => webUnsupported("runtimes.remove"),
  rollback: () => webUnsupported("runtimes.rollback"),
  claudeCli: (input) => rpc("runtimes:claudeCli", input),
  piCli: (input) => rpc("runtimes:piCli", input),
  codexCli: (input) => rpc("runtimes:codexCli", input),
};

const shell: Api["shell"] = {
  // No OS shell surface in a phone browser — resolve as no-ops so any
  // "open folder"-style call from shared UI degrades silently.
  openPath: () => Promise.resolve(),
  showItemInFolder: () => Promise.resolve(),
  openFile: () => Promise.resolve(),
  showImageInFolder: () => Promise.resolve({ ok: false as const }),
};

const clipboardFile: Api["clipboardFile"] = {
  save: async (input) => {
    try {
      const bin = atob(input.bytes);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], input.name, { type: "application/octet-stream" });
      const res = await uploadMobileFile(file);
      return { ok: true as const, path: res.path };
    } catch (err) {
      return {
        ok: false as const,
        error: (err as Error).message || translate(uiLocale(), "lib.web.pasteUnsupported"),
      };
    }
  },
  writeImage: (input) => writeImageWeb(input),
  writeFile: () => webUnsupported("clipboard.writeFile"),
  hasFiles: () => Promise.resolve({ hasFiles: false }),
};

/** Push-event surface. `claudeEvent` rides the SSE stream; every other
 *  channel is desktop-only and subscribes to nothing (the mobile shell hides
 *  the UI that would consume them — theme is localStorage-managed, window
 *  focus is covered by visibilitychange in the hook itself). */
const on: Api["on"] = {
  claudeEvent: (handler) =>
    subscribeRuntime((e) =>
      handler({ channel: IPC.CLAUDE_EVENT, sessionId: e.sessionId, event: e }),
    ),
  sessionTitleUpdated: () => () => {},
  terminalData: () => () => {},
  terminalExit: () => () => {},
  lspEvent: () => () => {},
  // Runtimes progress is desktop-only (the phone never installs runtimes).
  runtimesEvent: () => () => {},
  browserEvent: () => () => {},
  themeChanged: () => () => {},
  updateAvailable: () => () => {},
  updateDownloadProgress: () => () => {},
  updateDownloaded: () => () => {},
  windowFocusChanged: () => () => {},
  notificationFocusSession: () => () => {},
  // Relay events are desktop-only (the phone doesn't manage SSH).
  relayEvent: () => () => {},
  // Orchestration events are desktop-only (the phone has no DAG panel).
  orchEvent: () => () => {},
  // Automation events are desktop-only (the phone has no automation page).
  automationEvent: () => () => {},
  // Voice ASR is desktop-only; the web shell never emits results.
  voiceResult: () => () => {},
  voiceDownloadProgress: () => () => {},
  // Quit interception is desktop-only (a browser tab just closes itself).
  appQuitRequest: () => () => {},
  // Desktop computer-use is desktop-only.
  desktopEvent: () => () => {},
  // Antigravity in-app OAuth login is desktop-only.
  antigravityLoginEvent: () => () => {},
  // Plugin Apps v2 is desktop-only.
  pluginAppsEvent: () => () => {},
};

/* ────────────────────────── assembly ────────────────────────── */

/** Build the web `window.api` replacement. Desktop-only groups are absent
 *  from the base object; the proxy turns any access to them (or to anything
 *  else missing) into a clear error instead of an opaque undefined-call. */
export function createWebApi(): Api {
  const base = {
    project,
    session,
    provider,
    customModel,
    piModels,
    piSessions,
    codexModels,
    opencode,
    antigravity,
    skills,
    file,
    git,
    claude,
    setting,
    voice,
    theme,
    runtimes,
    shell,
    clipboardFile,
    claudeHealthCheck: (): Promise<{
      installed: boolean;
      source: string | null;
      command: string | null;
    }> => rpc("claude:healthCheck"),
    on,
  };

  return new Proxy(base as unknown as Api, {
    get(target, prop, receiver) {
      const existing = Reflect.get(target, prop, receiver);
      if (existing !== undefined) return existing;
      if (typeof prop !== "string") return existing;
      // Unknown surface (terminal/browser/lsp/dialog/app/... on web). Shared
      // code accesses these as `api.<namespace>.<method>(...)`, so return a
      // deep callable proxy: both `api.lsp()` and `api.lsp.list()` throw a
      // clean `webUnsupported` instead of an opaque "is not a function".
      return unsupportedNamespace(String(prop));
    },
  });
}
