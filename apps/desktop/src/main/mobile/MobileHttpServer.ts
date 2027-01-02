/**
 * MobileHttpServer — the LAN-facing HTTP server that serves the mobile web app
 * and bridges it to the same main-process logic the desktop renderer uses.
 *
 * Endpoints (all under one origin, so the mobile bundle calls same-origin
 * `/api/*` with no CORS):
 *
 *   GET  /                      → mobile bundle (SPA, static)
 *   GET  /api/health            → { ok } (no auth; for connectivity checks)
 *   POST /api/pair/verify       → complete pairing (no auth; nonce + code)
 *   GET  /api/auth/check        → is my remembered device token still valid?
 *   POST /api/rpc               → whitelisted RPC (Authorization: Bearer)
 *   GET  /api/events            → SSE event stream (Authorization: Bearer)
 *   GET  /api/media             → guarded media stream, Range-capable
 *                                 (?path=<abs file>&token=… — query auth
 *                                 because <video> cannot set headers)
 *
 * ## Lifecycle
 * Started from index.ts on `app.whenReady` (after DB init), stopped on
 * `before-quit`. Bound to `0.0.0.0` so other devices on the LAN can reach it.
 * This is a deliberate widening of the threat boundary: only the pairing flow
 * guards access — every request past `/api/pair/*` requires a valid device
 * token.
 *
 * The server builds on the same node:http pattern as the OpenAI bridge server
 * (`providers/bridge/bridgeServer.ts`) but is long-lived and multi-route.
 */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { app } from "electron";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, stat, unlink } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { awaitDb, getDb } from "@main/store/db.js";
import { SettingRepo } from "@main/store/repositories.js";
import {
  MOBILE_DEFAULT_PORT,
  MOBILE_PORT_SETTING_KEY,
  MOBILE_ENABLED_SETTING_KEY,
  MOBILE_UPLOAD_MAX_BYTES,
  SSE_HEARTBEAT_INTERVAL_MS,
  PairingVerifyInputSchema,
  type MobileAuthCheckResult,
  type MobileRpcRequest,
  type MobileRpcResponse,
  type MobileUploadResult,
  type PairingVerifyInput,
  type PairedDevice,
} from "@contracts/mobile";
import { pairingManager, detectLanIp } from "./PairingManager.js";
import { mobileEventBus } from "./MobileEventBus.js";
import { encodeJsonBody } from "./httpJson.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { dispatchMobileRpc, RpcError, type DeviceContext } from "./mobileRpc.js";
import { registerMobileAutomationRpc } from "./mobileAutomationRpc.js";
import { registerMobileBotRpc } from "./mobileBotRpc.js";
import { registerMobileGitRpc } from "./mobileGitRpc.js";
import { serveMobileAsset } from "./serveMobileStatic.js";
import { log } from "@main/lib/logger.js";
import { isViewablePath } from "@main/lib/externalArtifacts.js";
import { MEDIA_CONTENT_TYPES } from "@main/lib/appResourceProtocol.js";

/** Read the configured port from settings (post-DB). Falls back to default. */
async function resolvePort(): Promise<number> {
  await awaitDb();
  try {
    const raw = SettingRepo.get(MOBILE_PORT_SETTING_KEY);
    if (raw) {
      const n = parseInt(raw, 10);
      if (Number.isFinite(n) && n > 0 && n < 65536) return n;
    }
  } catch {
    // DB not ready yet — fall through to default.
  }
  return MOBILE_DEFAULT_PORT;
}

async function readEnabled(): Promise<boolean> {
  await awaitDb();
  try {
    const raw = SettingRepo.get(MOBILE_ENABLED_SETTING_KEY);
    if (raw === "0") return false;
  } catch {
    // ignore
  }
  return true;
}

export interface MobileServerHandle {
  /** Whether the server is currently listening. */
  readonly running: boolean;
  /** The bound port (0 if not running). */
  readonly port: number;
  /** The LAN endpoint base URL, e.g. `http://192.168.1.5:7331`. */
  readonly endpoint: string;
  /** Stop listening. Idempotent. */
  stop(): void;
}

let currentHandle: MobileServerHandle | null = null;

/** Read the request body as JSON, with a size guard. Mirrors bridgeServer. */
function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const LIMIT = 32 * 1024 * 1024;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > LIMIT) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("error", reject);
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** Extract + validate the device token. Prefers the `Authorization: Bearer`
 *  header; falls back to a `?token=` query param so `EventSource` (which
 *  cannot set request headers) can authenticate the SSE stream. Returns the
 *  device on success, null on any failure (caller sends 401). */
async function authorize(req: IncomingMessage): Promise<PairedDevice | null> {
  let token: string | null = null;
  const header = req.headers["authorization"];
  if (header && typeof header === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (match) token = match[1];
  }
  if (!token) {
    // Query-param fallback for EventSource (no header support).
    const u = req.url ?? "";
    const q = u.split("?", 2)[1];
    if (q) {
      const params = new URLSearchParams(q);
      token = params.get("token");
    }
  }
  if (!token) return null;
  return pairingManager.validateToken(token);
}

/** Send a JSON response, gzipping when the client advertises support and the
 * body is big enough to be worth it (see httpJson.ts — the mobile bundle's
 * biggest payloads are chat-history pages, which compress 5–10x). Fire-and-
 * forget: no caller depends on the write completing. */
function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  void encodeJsonBody(req.headers["accept-encoding"], json).then(
    ({ body: payload, contentEncoding }) => {
      if (res.writableEnded || res.destroyed) return;
      const headers: Record<string, string> = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
      };
      if (contentEncoding) {
        headers["Content-Encoding"] = contentEncoding;
        // Same body, different encodings per client — caches must key on it.
        headers["Vary"] = "Accept-Encoding";
      }
      res.writeHead(status, headers);
      res.end(payload);
    },
  );
}

/** Stream one local media file to the phone (`GET /api/media?path=…`).
 *
 *  Same security fence as every file-reading surface: the absolute path must
 *  resolve inside a known workspace root (projects ∪ session worktrees) or
 *  the paste-temp dir, else 403. Range requests are answered manually with
 *  206 partial content — that's what makes `<video>` scrubbing seekable on
 *  a several-hundred-MB render; a malformed/out-of-range Range gets 416.
 *  Byte piping is a plain Node stream → ServerResponse (the phone's HTTP
 *  transport counterpart of the desktop's `app-resource://` handler). */
async function handleMediaRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const refuse = (status: number, message: string): void => {
    log.warn(`mobile /api/media refused (${status}) — ${message}`);
    if (!res.headersSent) {
      res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
    }
    res.end(message);
  };

  const filePath = new URL(req.url ?? "/", "http://local").searchParams.get("path") ?? "";
  if (!filePath) {
    refuse(400, "missing path");
    return;
  }
  if (!isViewablePath(filePath)) {
    refuse(403, `path outside any workspace root: ${filePath}`);
    return;
  }

  let size: number;
  try {
    size = (await stat(filePath)).size;
  } catch (err) {
    refuse(404, `stat failed for ${filePath}: ${(err as Error).message}`);
    return;
  }

  const headers: Record<string, string> = {
    "Content-Type": MEDIA_CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };

  const rangeHeader = req.headers.range;
  const range = rangeHeader ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim()) : null;
  if (range) {
    const start = range[1] ? Number(range[1]) : 0;
    const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (Number.isNaN(start) || start > end || start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": String(end - start + 1),
    });
    const stream = createReadStream(filePath, { start, end });
    stream.on("error", (err) => {
      log.warn(`mobile /api/media: range stream failed for ${filePath}: ${(err as Error).message}`);
      res.destroy();
    });
    stream.pipe(res);
    return;
  }

  res.writeHead(200, { ...headers, "Content-Length": String(size) });
  const stream = createReadStream(filePath);
  stream.on("error", (err) => {
    log.warn(`mobile /api/media: stream failed for ${filePath}: ${(err as Error).message}`);
    res.destroy();
  });
  stream.pipe(res);
}

/** Sanitize a client-supplied upload filename while preserving its extension. */
function sanitizeUploadFilename(rawName: string): string {
  const cleaned = basename(rawName).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "upload.bin";
  if (cleaned.length <= 180) return cleaned;
  const ext = extname(cleaned);
  const stemLen = Math.max(1, 180 - ext.length);
  return cleaned.slice(0, stemLen) + ext;
}

/** Stream one uploaded attachment/video/file from the phone into the app's
 *  paste-temp directory (`<temp>/mcode-pastes/`), returning its absolute path.
 *  Streaming directly to disk keeps memory flat even for large mobile videos. */
async function handleUploadRequest(
  req: IncomingMessage,
  res: ServerResponse,
  device: PairedDevice,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://local");
  const rawName = url.searchParams.get("name") || "upload.bin";
  const cleanName = sanitizeUploadFilename(rawName);

  const contentLengthRaw = req.headers["content-length"];
  if (contentLengthRaw) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared) && declared > MOBILE_UPLOAD_MAX_BYTES) {
      req.resume();
      sendJson(req, res, 413, {
        ok: false,
        error: `file exceeds ${Math.round(MOBILE_UPLOAD_MAX_BYTES / (1024 * 1024))}MB limit`,
      } satisfies MobileUploadResult);
      return;
    }
  }

  const dir = join(app.getPath("temp"), "mcode-pastes");
  await mkdir(dir, { recursive: true });
  const target = join(
    dir,
    `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${cleanName}`,
  );

  await new Promise<void>((resolve) => {
    const out = createWriteStream(target, { flags: "wx" });
    let bytesWritten = 0;
    let settled = false;

    const cleanupFile = () => {
      void unlink(target).catch(() => {});
    };

    const fail = (status: number, message: string, shouldDestroyReq = false) => {
      if (settled) return;
      settled = true;
      // On Windows the fd must close before unlink() succeeds.
      out.once("close", cleanupFile);
      out.destroy();
      if (shouldDestroyReq) req.destroy();
      if (!res.headersSent) {
        sendJson(req, res, status, { ok: false, error: message } satisfies MobileUploadResult);
      }
      resolve();
    };

    req.on("aborted", () => fail(499, "upload aborted"));
    req.on("close", () => {
      if (!settled && !req.complete) fail(499, "upload aborted");
    });
    req.on("error", (err) => fail(400, err.message));
    out.on("error", (err) => fail(500, err.message, true));

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      bytesWritten += chunk.length;
      if (bytesWritten > MOBILE_UPLOAD_MAX_BYTES) {
        fail(
          413,
          `file exceeds ${Math.round(MOBILE_UPLOAD_MAX_BYTES / (1024 * 1024))}MB limit`,
          true,
        );
        return;
      }
      if (!out.write(chunk)) {
        req.pause();
      }
    });

    out.on("drain", () => {
      if (!settled) req.resume();
    });

    req.on("end", () => {
      if (settled) return;
      out.end(() => {
        if (settled) return;
        settled = true;
        if (bytesWritten === 0) {
          cleanupFile();
          sendJson(req, res, 400, { ok: false, error: "empty file" } satisfies MobileUploadResult);
          resolve();
          return;
        }
        log.info(`mobile: upload saved (${cleanName}, ${bytesWritten} bytes) by ${device.name}`);
        sendJson(req, res, 200, {
          ok: true,
          path: target,
          name: cleanName,
          size: bytesWritten,
        } satisfies MobileUploadResult);
        resolve();
      });
    });
  });
}

/** Send a `MobileRpcResponse` envelope, mapping thrown errors to statuses. */
function sendRpcResult(
  req: IncomingMessage,
  res: ServerResponse,
  promise: Promise<unknown>,
): void {
  promise
    .then((result) => sendJson(req, res, 200, { ok: true, result } satisfies MobileRpcResponse))
    .catch((err: unknown) => {
      if (err instanceof RpcError) {
        sendJson(req, res, err.status, { ok: false, error: err.message, status: err.status } satisfies MobileRpcResponse);
      } else if (err instanceof Error) {
        // zod errors bubble up here too — treat as bad request for safety.
        sendJson(req, res, 400, { ok: false, error: err.message, status: 400 } satisfies MobileRpcResponse);
      } else {
        sendJson(req, res, 500, { ok: false, error: "internal error", status: 500 } satisfies MobileRpcResponse);
      }
    });
}

/** Active SSE streams indexed by deviceId so `pairingManager.revokeDevice()`
 *  can terminate an open stream immediately instead of letting a revoked
 *  phone keep reading events until TCP teardown. */
const activeSseByDevice = new Map<string, Set<ServerResponse>>();
const SSE_BACKPRESSURE_HIGH_WATER = 2 * 1024 * 1024;

function trackSseStream(deviceId: string, res: ServerResponse): () => void {
  let set = activeSseByDevice.get(deviceId);
  if (!set) {
    set = new Set();
    activeSseByDevice.set(deviceId, set);
  }
  set.add(res);
  return () => {
    const cur = activeSseByDevice.get(deviceId);
    if (!cur) return;
    cur.delete(res);
    if (cur.size === 0) activeSseByDevice.delete(deviceId);
  };
}

function kickDeviceSseStreams(deviceId: string): void {
  const streams = activeSseByDevice.get(deviceId);
  if (!streams) return;
  for (const res of [...streams]) {
    try {
      res.end();
    } catch {
      // already closed
    }
  }
  activeSseByDevice.delete(deviceId);
}

/** Resolve the current LAN endpoint dynamically so switching Wi-Fi networks
 *  doesn't leave `/api/health`, `/api/auth/check`, or pairing stuck on an old IP. */
function resolveCurrentEndpoint(port: number): string {
  const lanIp = detectLanIp();
  return lanIp ? `http://${lanIp}:${port}` : `http://localhost:${port}`;
}

/** SSE event-stream handler. Subscribes to the bus, writes each RuntimeEvent
 *  framed as `data: <json>\n\n`, replays pending interactive prompts right
 *  after `session.runningSnapshot`, and emits named `ping` heartbeat events
 *  so clients can run a real watchdog timer. */
function handleEvents(req: IncomingMessage, res: ServerResponse, device: PairedDevice): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // disable proxy buffering (nginx et al.)
  });
  const writeFrame = (frame: string): boolean => {
    if (res.writableEnded || res.destroyed) return false;
    try {
      return res.write(frame);
    } catch {
      return false;
    }
  };
  // Initial flush so the client sees headers immediately.
  writeFrame(": connected\n\n");

  const untrack = trackSseStream(device.deviceId, res);

  // 1. Running-state snapshot as the first data frame of every (re)connect.
  writeFrame(
    `data: ${JSON.stringify({
      sessionId: "",
      event: {
        type: "session.runningSnapshot",
        sessionId: "",
        running: runtimeManager.runningSessionIds(),
      },
    })}\n\n`,
  );

  // 2. Replay coalesced content events for every currently-running turn BEFORE
  //    subscribing to live bus events so a phone connecting mid-turn sees the
  //    user prompt and everything streamed so far with no gap and no duplicates.
  for (const replay of runtimeManager.listActiveTurnReplays()) {
    writeFrame(
      `data: ${JSON.stringify({
        sessionId: replay.sessionId,
        event: {
          type: "session.turnReplay",
          sessionId: replay.sessionId,
          turnStartedAt: replay.turnStartedAt,
          events: replay.events,
        },
      })}\n\n`,
    );
  }

  // 3. Replay all currently-pending approval / question / plan-approval
  //    prompts so a phone waking from sleep or reconnecting over a flaky link
  //    never deadlocks on a missed prompt.
  for (const pendingEvent of runtimeManager.listPendingEvents()) {
    writeFrame(`data: ${JSON.stringify({ sessionId: pendingEvent.sessionId, event: pendingEvent })}\n\n`);
  }

  // 4. Signal lightweight Bot & Automation refreshes on (re)connect so
  //    phones/remote windows recover any lifecycle events missed while offline.
  writeFrame(
    `event: bot\ndata: ${JSON.stringify({
      channel: "bot:event",
      botId: null,
      kind: "updated",
    })}\n\n`,
  );
  writeFrame(
    `event: automation\ndata: ${JSON.stringify({
      channel: "automation:event",
      automationId: null,
    })}\n\n`,
  );

  const unsubscribe = mobileEventBus.subscribe((e) => {
    if (res.writableEnded || res.destroyed) return;
    // Backpressure guard: drop high-frequency streaming deltas when the
    // socket buffer is severely backed up (e.g. half-open mobile link) so the
    // main process never buffers unbounded memory. Control/state/approval
    // frames are always delivered.
    if (
      res.writableLength > SSE_BACKPRESSURE_HIGH_WATER &&
      (e.type === "text.delta" || e.type === "thinking" || e.type === "stream.activity")
    ) {
      return;
    }
    writeFrame(`data: ${JSON.stringify({ sessionId: e.sessionId, event: e })}\n\n`);
  });

  const unsubscribeBot = mobileEventBus.subscribeBot((msg) => {
    if (res.writableEnded || res.destroyed) return;
    writeFrame(`event: bot\ndata: ${JSON.stringify(msg)}\n\n`);
  });

  const unsubscribeAutomation = mobileEventBus.subscribeAutomation((msg) => {
    if (res.writableEnded || res.destroyed) return;
    writeFrame(`event: automation\ndata: ${JSON.stringify(msg)}\n\n`);
  });

  // Named SSE `ping` event (unlike `: ping` comments, EventSource dispatches
  // named events to client listeners so the phone can run a watchdog timer).
  const heartbeat = setInterval(() => {
    writeFrame(`event: ping\ndata: {"ts":${Date.now()}}\n\n`);
  }, SSE_HEARTBEAT_INTERVAL_MS);

  const cleanup = () => {
    untrack();
    unsubscribe();
    unsubscribeBot();
    unsubscribeAutomation();
    clearInterval(heartbeat);
    try {
      res.end();
    } catch {
      // already ended
    }
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
}

/** POST /api/pair/verify — complete pairing. No auth required (nonce + code). */
async function handlePairVerify(req: IncomingMessage, res: ServerResponse, endpoint: string): Promise<void> {
  let body: PairingVerifyInput;
  try {
    body = PairingVerifyInputSchema.parse(await readJsonBody(req)) as PairingVerifyInput;
  } catch (err) {
    sendJson(req, res, 400, { error: `无效的配对请求: ${(err as Error).message}` });
    return;
  }
  const outcome = await pairingManager.verify(body, endpoint);
  if (!outcome.ok) {
    sendJson(req, res, 401, { error: outcome.reason });
    return;
  }
  sendJson(req, res, 200, outcome.result);
}

/** POST /api/rpc — dispatch a whitelisted RPC. Auth required. */
async function handleRpc(req: IncomingMessage, res: ServerResponse, device: PairedDevice): Promise<void> {
  let body: MobileRpcRequest;
  try {
    body = (await readJsonBody(req)) as MobileRpcRequest;
  } catch (err) {
    sendJson(req, res, 400, { ok: false, error: `invalid body: ${(err as Error).message}`, status: 400 });
    return;
  }
  if (!body || typeof body.method !== "string") {
    sendJson(req, res, 400, { ok: false, error: "missing method", status: 400 });
    return;
  }
  const ctx: DeviceContext = { device };
  // Entry/exit tracing. git:* calls are user-triggered slow ops (LLM rounds,
  // network) — always logged so a hung request is visible in main.log. Other
  // methods log only when slow or failing. Without this a request stuck
  // server-side leaves no trace at all: the handlers log only on completion,
  // and handler failures are swallowed into 4xx responses by sendRpcResult
  // (the outer route catch never fires for them).
  const started = Date.now();
  const slowOp = body.method.startsWith("git:");
  if (slowOp) log.info(`mobile: rpc ${body.method} start (${device.name})`);
  const traced = dispatchMobileRpc(body, ctx).then(
    (result) => {
      const ms = Date.now() - started;
      if (slowOp) log.info(`mobile: rpc ${body.method} ok in ${ms}ms`);
      else if (ms > 3000) log.warn(`mobile: rpc ${body.method} slow (${ms}ms)`);
      return result;
    },
    (err: unknown) => {
      const ms = Date.now() - started;
      log.warn(`mobile: rpc ${body.method} failed in ${ms}ms: ${(err as Error)?.message ?? err}`);
      throw err;
    },
  );
  sendRpcResult(req, res, traced);
}

/** Start the mobile server. Resolves with a handle (running:false if disabled
 *  or DB unavailable). Safe to call once at app start. */
export async function startMobileServer(): Promise<MobileServerHandle> {
  if (currentHandle) return currentHandle;

  // Wait for DB so settings (enabled flag, port) are readable.
  try {
    await awaitDb();
  } catch (err) {
    log.error(`mobile: DB not ready, server not started: ${(err as Error).message}`);
    return makeIdleHandle();
  }

  const enabled = await readEnabled();
  if (!enabled) {
    log.info("mobile: disabled by setting (mobile.enabled=0); server not started");
    return makeIdleHandle();
  }

  // Register the git and bot subsets into the mobile RPC whitelist (idempotent).
  // Done once per server start.
  try {
    registerMobileGitRpc();
  } catch (err) {
    log.warn(`mobile: git RPC registration failed: ${(err as Error).message}`);
  }
  try {
    registerMobileBotRpc();
  } catch (err) {
    log.warn(`mobile: bot RPC registration failed: ${(err as Error).message}`);
  }
  try {
    registerMobileAutomationRpc();
  } catch (err) {
    log.warn(`mobile: automation RPC registration failed: ${(err as Error).message}`);
  }

  const port = await resolvePort();
  const initialLanIp = detectLanIp();
  const offRevoked = pairingManager.onDeviceRevoked(kickDeviceSseStreams);

  const server: Server = createServer((req, res) => {
    // All API responses get a permissive CSP-free header set as needed. The
    // mobile bundle is served with its own meta CSP (Phase 4).
    const rawUrl = req.url ?? "/";
    const path = rawUrl.split("?", 2)[0];

    // CORS: same-origin in production; allow all origins so a dev Vite server
    // (different port) can call this API directly during mobile development.
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // ── Unauthenticated routes ──────────────────────────────────────────
    if (path === "/api/health") {
      const identity = pairingManager.getHostIdentity();
      sendJson(req, res, 200, {
        ok: true,
        endpoint: resolveCurrentEndpoint(port),
        dbReady: !!getDb(),
        hostId: identity.hostId,
        hostName: identity.hostName,
      });
      return;
    }
    if (path === "/api/pair/verify" && req.method === "POST") {
      handlePairVerify(req, res, resolveCurrentEndpoint(port)).catch((err) => {
        log.error(`mobile: pair/verify failed: ${(err as Error).message}`);
        sendJson(req, res, 500, { error: "internal error" });
      });
      return;
    }

    // ── Authenticated routes ────────────────────────────────────────────
    if (path.startsWith("/api/")) {
      // Authorize first.
      const authPromise = authorize(req);
      // Token validity probe. This is the mobile's "am I still paired?" question
      // — it gates the verification-code form, so it must answer with 401 ONLY
      // for a token the server actively rejects (revoked device / wiped DB).
      // Anything else (including a thrown error) is a transport failure and the
      // caller keeps its token: a phone that already paired must not be pushed
      // back into pairing while the user is away from the PC.
      if (path === "/api/auth/check" && req.method === "GET") {
        authPromise
          .then((device) => {
            if (!device) {
              sendJson(req, res, 401, { ok: false, error: "unauthorized" });
              return;
            }
            const identity = pairingManager.getHostIdentity();
            const body: MobileAuthCheckResult = {
              ok: true,
              deviceId: device.deviceId,
              name: device.name,
              endpoint: resolveCurrentEndpoint(port),
              hostId: identity.hostId,
              hostName: identity.hostName,
            };
            sendJson(req, res, 200, body);
          })
          .catch((err) => {
            log.error(`mobile: auth/check failed: ${(err as Error).message}`);
            sendJson(req, res, 500, { ok: false, error: "internal error" });
          });
        return;
      }
      // SSE handler keeps the connection open, so handle it inline.
      if (path === "/api/events" && req.method === "GET") {
        authPromise.then((device) => {
          if (!device) {
            sendJson(req, res, 401, { error: "unauthorized" });
            return;
          }
          handleEvents(req, res, device);
        });
        return;
      }
      if (path === "/api/rpc" && req.method === "POST") {
        authPromise
          .then((device) => {
            if (!device) {
              sendJson(req, res, 401, { ok: false, error: "unauthorized", status: 401 });
              return;
            }
            return handleRpc(req, res, device);
          })
          .catch((err) => {
            log.error(`mobile: rpc failed: ${(err as Error).message}`);
            sendJson(req, res, 500, { ok: false, error: "internal error", status: 500 });
          });
        return;
      }
      // Media streaming for the phone's inline video players (chat media
      // cards). `<video>` cannot set an Authorization header, so auth rides
      // the ?token= query param — the same channel EventSource already uses.
      if (path === "/api/media" && req.method === "GET") {
        authPromise
          .then((device) => {
            if (!device) {
              sendJson(req, res, 401, { ok: false, error: "unauthorized" });
              return;
            }
            return handleMediaRequest(req, res);
          })
          .catch((err) => {
            log.error(`mobile: media failed: ${(err as Error).message}`);
            if (!res.headersSent) sendJson(req, res, 500, { ok: false, error: "internal error" });
            else res.destroy();
          });
        return;
      }
      // Binary file/video upload from the phone (`POST /api/upload?name=…`).
      if (path === "/api/upload" && req.method === "POST") {
        authPromise
          .then((device) => {
            if (!device) {
              req.resume();
              sendJson(req, res, 401, { ok: false, error: "unauthorized" } satisfies MobileUploadResult);
              return;
            }
            return handleUploadRequest(req, res, device);
          })
          .catch((err) => {
            log.error(`mobile: upload failed: ${(err as Error).message}`);
            if (!res.headersSent) {
              sendJson(req, res, 500, { ok: false, error: "internal error" } satisfies MobileUploadResult);
            } else {
              res.destroy();
            }
          });
        return;
      }
      // Unknown /api route.
      sendJson(req, res, 404, { error: "not found" });
      return;
    }

    // ── Static mobile bundle (SPA) ──────────────────────────────────────
    serveMobileAsset(req, res);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.on("error", reject);
      server.listen(port, "0.0.0.0", () => resolve());
    });
  } catch (err) {
    log.error(`mobile: failed to listen on 0.0.0.0:${port}: ${(err as Error).message}`);
    return makeIdleHandle();
  }

  const initialEndpoint = resolveCurrentEndpoint(port);
  log.info(
    `mobile: server listening on 0.0.0.0:${port} (${initialEndpoint})${initialLanIp ? "" : " [no LAN IP detected]"}`,
  );

  currentHandle = {
    running: true,
    port,
    get endpoint() {
      return resolveCurrentEndpoint(port);
    },
    stop: () => {
      offRevoked();
      for (const deviceId of [...activeSseByDevice.keys()]) {
        kickDeviceSseStreams(deviceId);
      }
      server.close(() => log.info(`mobile: server stopped (${port})`));
      currentHandle = null;
    },
  };
  return currentHandle;
}

/** Stop the running mobile server, if any. */
export function stopMobileServer(): void {
  currentHandle?.stop();
  currentHandle = null;
}

/** A non-running handle returned when the server is disabled or errored. */
function makeIdleHandle(): MobileServerHandle {
  return {
    running: false,
    port: 0,
    endpoint: "",
    stop: () => {
      /* nothing */
    },
  };
}

/** The currently-running server handle (or a non-running idle handle). */
export function getMobileServer(): MobileServerHandle {
  return currentHandle ?? makeIdleHandle();
}

/** True if the mobile feature is available (enabled + server reachable). Used
 *  by the PC UI to decide whether to show the "connect phone" button. */
export function isMobileServerRunning(): boolean {
  return !!currentHandle?.running;
}

/** Re-export so index.ts / RuntimeManager don't need a second import. */
export { mobileEventBus } from "./MobileEventBus.js";

/** Convenience for the PC UI: lazily read app path without importing electron
 *  in the index module twice. Currently unused but reserved for the dialog. */
export function _appRef(): Electron.App {
  return app;
}
