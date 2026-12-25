/**
 * DingTalk custom group robot webhook sender.
 *
 * Implements DingTalk's official custom robot API:
 *  - Optional HMAC-SHA256 signing (`timestamp` + `sign` query params when
 *    `config.secret` is configured — recommended on desktop where outbound IP
 *    changes).
 *  - Optional custom keyword guarantee (`config.keyword` auto-prefixed into the
 *    title if absent so DingTalk never rejects the message for missing keyword).
 *  - Markdown message formatting with UTF-8 byte-budget truncation (DingTalk
 *    enforces a 20,000-byte payload ceiling).
 *  - `@mobiles` / `@all` mentions.
 */
import { createHmac } from "node:crypto";
import type { DingTalkWebhookChannel, WebhookSendResult } from "@contracts/webhook";
import {
  ensureKeyword,
  formatWebhookMessage,
  redactWebhookUrl,
  truncateUtf8Bytes,
} from "./formatters.js";
import type { WebhookPayload, WebhookSender } from "./types.js";

export { redactWebhookUrl, truncateUtf8Bytes };

const REQUEST_TIMEOUT_MS = 15_000;
/** Conservative UTF-8 byte cap for markdown body (DingTalk hard cap is 20 KB
 *  including JSON envelope + metadata). */
const MAX_MARKDOWN_BYTES = 14_000;

/** Compute DingTalk's signed URL by appending `timestamp` and URL-encoded
 *  HMAC-SHA256 `sign` query parameters when `secret` is non-empty. */
export function buildSignedDingTalkUrl(rawUrl: string, secret: string, nowMs = Date.now()): string {
  const url = new URL(rawUrl.trim());
  const trimmedSecret = secret.trim();
  if (!trimmedSecret) return url.toString();

  const timestamp = String(nowMs);
  const stringToSign = `${timestamp}\n${trimmedSecret}`;
  const sign = createHmac("sha256", trimmedSecret).update(stringToSign).digest("base64");
  url.searchParams.set("timestamp", timestamp);
  url.searchParams.set("sign", sign);
  return url.toString();
}

/** Build the DingTalk markdown title & body for a normalized payload. */
export function formatDingTalkMessage(
  channel: DingTalkWebhookChannel,
  payload: WebhookPayload,
): { title: string; text: string; at: { atMobiles?: string[]; isAtAll: boolean } } {
  const atMobiles = channel.config.atMobiles.map((m) => m.trim()).filter(Boolean);
  const formatted = formatWebhookMessage(payload);
  const isAtAll = Boolean(formatted.forceAtAll || channel.config.isAtAll);
  const mentionLine =
    atMobiles.length > 0 ? `\n\n${atMobiles.map((m) => `@${m}`).join(" ")}` : "";

  const withKeyword = ensureKeyword(formatted.title, formatted.markdown, channel.config.keyword);
  const truncatedText =
    truncateUtf8Bytes(
      withKeyword.text,
      Math.max(1024, MAX_MARKDOWN_BYTES - Buffer.byteLength(mentionLine, "utf8")),
      "\n\n---\n> *(内容过长已截断，完整结果请在 Mcode 中查看)*",
    ) + mentionLine;

  return {
    title: withKeyword.title,
    text: truncatedText,
    at: {
      ...(atMobiles.length > 0 ? { atMobiles } : {}),
      isAtAll,
    },
  };
}

export const dingtalkSender: WebhookSender<DingTalkWebhookChannel> = {
  kind: "dingtalk",
  async send(channel, payload): Promise<WebhookSendResult> {
    const startedAt = Date.now();
    let targetUrl: string;
    try {
      targetUrl = buildSignedDingTalkUrl(channel.config.url, channel.config.secret, startedAt);
    } catch (err) {
      return {
        ok: false,
        error: `Invalid DingTalk webhook URL: ${(err as Error).message}`,
        latencyMs: Date.now() - startedAt,
      };
    }

    const msg = formatDingTalkMessage(channel, payload);
    const requestBody = {
      msgtype: "markdown",
      markdown: {
        title: msg.title,
        text: msg.text,
      },
      at: msg.at,
    };

    try {
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const latencyMs = Date.now() - startedAt;
      const rawText = await res.text();

      if (!res.ok) {
        return {
          ok: false,
          error: `HTTP ${res.status}: ${rawText.slice(0, 200) || res.statusText}`,
          latencyMs,
        };
      }

      // DingTalk responds with HTTP 200 and `{ errcode: 0, errmsg: "ok" }` on success,
      // or non-zero `errcode` (e.g. 310000 for invalid sign/keyword/IP).
      try {
        const data = JSON.parse(rawText) as { errcode?: number; errmsg?: string };
        if (typeof data.errcode === "number" && data.errcode !== 0) {
          return {
            ok: false,
            error: `DingTalk error ${data.errcode}: ${data.errmsg || "unknown error"}`,
            latencyMs,
          };
        }
      } catch {
        // Non-JSON 200 response from a custom proxy — treat HTTP 200 as success.
      }

      return { ok: true, latencyMs };
    } catch (err) {
      return {
        ok: false,
        error: (err as Error).message || "Network request failed",
        latencyMs: Date.now() - startedAt,
      };
    }
  },
};
