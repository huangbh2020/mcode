/**
 * Zero-dependency DingTalk Stream Mode WebSocket client.
 *
 * Implements DingTalk Open Platform's official Stream protocol using global
 * `fetch` + the repository's existing `ws` package:
 *  1. `POST https://api.dingtalk.com/v1.0/gateway/connections/open` to obtain
 *     `{ endpoint, ticket }`.
 *  2. Connect WebSocket to `${endpoint}?ticket=${encodeURIComponent(ticket)}`.
 *  3. Respond to `SYSTEM/ping` echoing `{ opaque }` to keep the tunnel alive.
 *  4. ACK `CALLBACK` frames for `/v1.0/im/bot/messages/get` immediately and
 *     forward normalized inbound messages to the handler.
 *  5. Auto-reconnect with exponential backoff (2s -> 60s) on disconnects.
 *
 * Personal developers can use this FREE without paid enterprise verification:
 * create a free DingTalk team/org, add an internal app with Robot enabled, and
 * choose Stream Mode (no public IP, domain, TLS, or reverse proxy required).
 */
import WebSocket from "ws";
import { truncateUtf8Bytes } from "@main/notifications/webhooks/formatters.js";

const DINGTALK_OPEN_ENDPOINT = "https://api.dingtalk.com/v1.0/gateway/connections/open";
const BOT_MESSAGE_TOPIC = "/v1.0/im/bot/messages/get";
const REGISTER_TIMEOUT_MS = 15_000;
const REPLY_TIMEOUT_MS = 15_000;
const MAX_MARKDOWN_BYTES = 14_000;
const BACKOFF_INITIAL_MS = 2_000;
const BACKOFF_MAX_MS = 60_000;

export type StreamConnectionState = "disconnected" | "connecting" | "connected" | "error";

export interface DingTalkInboundMessage {
  msgId: string;
  conversationId: string;
  /** "1" = direct message, "2" = group chat. */
  conversationType: "1" | "2";
  conversationTitle?: string;
  senderId: string;
  senderStaffId?: string;
  senderNick: string;
  text: string;
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  rawCreateAt?: number;
}

export interface DingTalkStreamClientOptions {
  clientId: string;
  clientSecret: string;
  onStatus: (status: StreamConnectionState, error?: string) => void;
  onMessage: (msg: DingTalkInboundMessage) => void | Promise<void>;
  /** Override endpoint for headless smoke tests with a local mock server. */
  openEndpointUrl?: string;
  /** Optional logger sink (keeps this transport free of Electron imports). */
  logger?: { info: (msg: string) => void; warn: (msg: string) => void };
}

interface StreamEnvelope {
  type?: string;
  headers?: {
    topic?: string;
    messageId?: string;
    contentType?: string;
  };
  data?: string;
}

interface OpenConnectionResponse {
  endpoint?: string;
  ticket?: string;
  code?: string;
  message?: string;
}

interface DingTalkBotCallbackPayload {
  msgId?: string;
  conversationId?: string;
  conversationType?: string | number;
  conversationTitle?: string;
  senderId?: string;
  senderStaffId?: string;
  senderNick?: string;
  msgtype?: string;
  text?: { content?: string };
  content?: {
    richText?: Array<{ text?: string }>;
  };
  sessionWebhook?: string;
  sessionWebhookExpiredTime?: number;
  createAt?: string | number;
}

/** Extract clean plain text from a DingTalk robot callback payload. */
export function extractDingTalkMessageText(payload: DingTalkBotCallbackPayload): string {
  if (payload.msgtype === "text" && typeof payload.text?.content === "string") {
    return payload.text.content.trim();
  }
  if (payload.msgtype === "richText" && Array.isArray(payload.content?.richText)) {
    return payload.content.richText
      .map((item) => (typeof item.text === "string" ? item.text : ""))
      .join("")
      .trim();
  }
  if (typeof payload.text?.content === "string") {
    return payload.text.content.trim();
  }
  return "";
}

/** Parse a raw CALLBACK `data` JSON string into a normalized inbound message. */
export function parseDingTalkInboundPayload(rawData: string): DingTalkInboundMessage | null {
  let payload: DingTalkBotCallbackPayload;
  try {
    payload = JSON.parse(rawData) as DingTalkBotCallbackPayload;
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object") return null;
  const text = extractDingTalkMessageText(payload);
  const msgId = String(payload.msgId ?? "").trim();
  const conversationId = String(payload.conversationId ?? "").trim();
  const senderStaffId = payload.senderStaffId ? String(payload.senderStaffId).trim() : undefined;
  const senderId = String(payload.senderId ?? senderStaffId ?? "").trim();
  if (!msgId || !conversationId || !senderId || !text) return null;

  const conversationType = String(payload.conversationType ?? "1") === "2" ? "2" : "1";
  const createAtNum = Number(payload.createAt);
  return {
    msgId,
    conversationId,
    conversationType,
    ...(payload.conversationTitle ? { conversationTitle: String(payload.conversationTitle).trim() } : {}),
    senderId,
    ...(senderStaffId ? { senderStaffId } : {}),
    senderNick: String(payload.senderNick ?? senderStaffId ?? senderId).trim(),
    text,
    ...(payload.sessionWebhook ? { sessionWebhook: String(payload.sessionWebhook).trim() } : {}),
    ...(typeof payload.sessionWebhookExpiredTime === "number"
      ? { sessionWebhookExpiredTime: payload.sessionWebhookExpiredTime }
      : {}),
    ...(Number.isFinite(createAtNum) && createAtNum > 0 ? { rawCreateAt: createAtNum } : {}),
  };
}

/** Request a WebSocket ticket from DingTalk's Stream gateway. */
export async function openDingTalkStreamTicket(
  clientId: string,
  clientSecret: string,
  endpointUrl = DINGTALK_OPEN_ENDPOINT,
): Promise<{ endpoint: string; ticket: string }> {
  const res = await fetch(endpointUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      clientId: clientId.trim(),
      clientSecret: clientSecret.trim(),
      subscriptions: [{ type: "CALLBACK", topic: BOT_MESSAGE_TOPIC }],
      ua: "mcode-bot-stream/1.0",
    }),
    signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
  });

  const text = await res.text();
  let json: OpenConnectionResponse = {};
  try {
    json = JSON.parse(text) as OpenConnectionResponse;
  } catch {
    // keep empty
  }

  if (!res.ok) {
    const detail = json.message || json.code || text.slice(0, 200) || res.statusText;
    throw new Error(`HTTP ${res.status}: ${detail}`);
  }
  if (!json.endpoint || !json.ticket) {
    throw new Error(json.message || "DingTalk gateway did not return endpoint/ticket");
  }
  return { endpoint: json.endpoint, ticket: json.ticket };
}

/** Validate DingTalk Stream credentials without keeping a socket open. */
export async function verifyDingTalkCredentials(
  clientId: string,
  clientSecret: string,
  endpointUrl = DINGTALK_OPEN_ENDPOINT,
): Promise<{ ok: boolean; error?: string; latencyMs: number }> {
  const startedAt = Date.now();
  try {
    await openDingTalkStreamTicket(clientId, clientSecret, endpointUrl);
    return { ok: true, latencyMs: Date.now() - startedAt };
  } catch (err) {
    return {
      ok: false,
      error: (err as Error).message || "Failed to verify DingTalk credentials",
      latencyMs: Date.now() - startedAt,
    };
  }
}

/** Post a Markdown reply back to a DingTalk `sessionWebhook`. */
export async function replyDingTalkSessionWebhook(
  sessionWebhook: string,
  opts: { title: string; markdown: string; atStaffId?: string },
): Promise<{ ok: boolean; error?: string }> {
  let url: URL;
  try {
    url = new URL(sessionWebhook);
  } catch (err) {
    return { ok: false, error: `Invalid sessionWebhook URL: ${(err as Error).message}` };
  }

  const trimmedBody = truncateUtf8Bytes(
    opts.markdown.trim() || "(empty reply)",
    MAX_MARKDOWN_BYTES,
    "\n\n---\n> *(内容过长已截断，完整结果请在 Mcode 中查看)*",
  );
  const body = {
    msgtype: "markdown",
    markdown: {
      title: opts.title.trim().slice(0, 120) || "Mcode Bot",
      text: trimmedBody,
    },
    ...(opts.atStaffId ? { at: { atUserIds: [opts.atStaffId] } } : {}),
  };

  try {
    const res = await fetch(url.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
    });
    const rawText = await res.text();
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}: ${rawText.slice(0, 200)}` };
    }
    try {
      const parsed = JSON.parse(rawText) as { errcode?: number; errmsg?: string };
      if (typeof parsed.errcode === "number" && parsed.errcode !== 0) {
        return { ok: false, error: `DingTalk error ${parsed.errcode}: ${parsed.errmsg ?? ""}` };
      }
    } catch {
      // non-JSON 200 ok
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message || "Reply request failed" };
  }
}

export class DingTalkStreamClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = BACKOFF_INITIAL_MS;
  private connecting = false;

  constructor(private readonly opts: DingTalkStreamClientOptions) {}

  start(): void {
    this.stopped = false;
    this.backoffMs = BACKOFF_INITIAL_MS;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const sock = this.ws;
    this.ws = null;
    if (sock) {
      sock.removeAllListeners();
      try {
        sock.close(1000, "client stopped");
      } catch {
        // ignore close race
      }
    }
    this.opts.onStatus("disconnected");
  }

  private scheduleReconnect(error?: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(BACKOFF_MAX_MS, this.backoffMs * 2);
    if (error) {
      this.opts.onStatus("error", error);
    } else {
      this.opts.onStatus("disconnected");
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting) return;
    this.connecting = true;
    this.opts.onStatus("connecting");
    try {
      const { endpoint, ticket } = await openDingTalkStreamTicket(
        this.opts.clientId,
        this.opts.clientSecret,
        this.opts.openEndpointUrl,
      );
      if (this.stopped) return;

      const wsUrl = new URL(endpoint);
      wsUrl.searchParams.set("ticket", ticket);
      const sock = new WebSocket(wsUrl.toString());
      this.ws = sock;

      sock.on("open", () => {
        if (this.stopped || this.ws !== sock) return;
        this.backoffMs = BACKOFF_INITIAL_MS;
        this.opts.onStatus("connected");
      });

      sock.on("message", (raw) => {
        if (this.stopped || this.ws !== sock) return;
        this.handleRawFrame(sock, raw.toString("utf8"));
      });

      sock.on("error", (err) => {
        if (this.stopped || this.ws !== sock) return;
        this.opts.logger?.warn(`dingtalk-stream: ws error: ${err.message}`);
      });

      sock.on("close", (code, reason) => {
        if (this.ws === sock) this.ws = null;
        if (this.stopped) return;
        const msg = reason.toString("utf8") || `WebSocket closed (${code})`;
        this.opts.logger?.warn(`dingtalk-stream: disconnected: ${msg}`);
        this.scheduleReconnect(code === 1000 ? undefined : msg);
      });
    } catch (err) {
      const message = (err as Error).message || "Failed to connect DingTalk Stream";
      this.opts.logger?.warn(`dingtalk-stream: open failed: ${message}`);
      this.scheduleReconnect(message);
    } finally {
      this.connecting = false;
    }
  }

  private sendAck(sock: WebSocket, messageId: string, data: string): void {
    if (sock.readyState !== WebSocket.OPEN) return;
    const frame = {
      code: 200,
      headers: {
        contentType: "application/json",
        messageId,
      },
      message: "OK",
      data,
    };
    try {
      sock.send(JSON.stringify(frame));
    } catch (err) {
      this.opts.logger?.warn(`dingtalk-stream: ack failed: ${(err as Error).message}`);
    }
  }

  private handleRawFrame(sock: WebSocket, raw: string): void {
    let env: StreamEnvelope;
    try {
      env = JSON.parse(raw) as StreamEnvelope;
    } catch {
      return;
    }
    const type = String(env.type ?? "").toUpperCase();
    const topic = String(env.headers?.topic ?? "");
    const messageId = String(env.headers?.messageId ?? "");

    if (type === "SYSTEM") {
      if (topic === "ping" && messageId) {
        this.sendAck(sock, messageId, typeof env.data === "string" ? env.data : "{}");
        return;
      }
      if (topic === "disconnect") {
        this.opts.logger?.info("dingtalk-stream: server requested disconnect — reconnecting");
        sock.close(1000, "server disconnect");
      }
      return;
    }

    if (type === "CALLBACK" && topic === BOT_MESSAGE_TOPIC) {
      if (messageId) {
        this.sendAck(sock, messageId, JSON.stringify({ response: "" }));
      }
      if (typeof env.data !== "string") return;
      const msg = parseDingTalkInboundPayload(env.data);
      if (!msg) return;
      void Promise.resolve(this.opts.onMessage(msg)).catch((err) => {
        this.opts.logger?.warn(`dingtalk-stream: inbound handler failed: ${(err as Error).message}`);
      });
    }
  }
}
