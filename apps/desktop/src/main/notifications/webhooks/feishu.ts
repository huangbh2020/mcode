/**
 * Feishu / Lark custom group bot webhook sender.
 *
 * Implements Feishu's official custom bot v2 webhook API:
 *  - Optional HMAC-SHA256 signature (`timestamp` in seconds + `sign` in JSON body).
 *    Note: per Feishu docs, `stringToSign = `${timestamp}\n${secret}`` is used as
 *    the HMAC key with an empty message body (`createHmac("sha256", stringToSign).digest("base64")`).
 *  - Interactive card (`msg_type: "interactive"`) with colored header & markdown body.
 *  - Optional custom keyword guarantee + `@all` (`<at id=all></at>`).
 */
import { createHmac } from "node:crypto";
import type { FeishuWebhookChannel, WebhookSendResult } from "@contracts/webhook";
import { ensureKeyword, formatWebhookMessage, truncateUtf8Bytes } from "./formatters.js";
import type { WebhookPayload, WebhookSender } from "./types.js";

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_MARKDOWN_BYTES = 18_000;

export function buildFeishuSign(secret: string, timestampSec: string): string {
  const stringToSign = `${timestampSec}\n${secret}`;
  return createHmac("sha256", stringToSign).update("").digest("base64");
}

function headerTemplateForLevel(level: "info" | "success" | "warning" | "error"): string {
  switch (level) {
    case "success":
      return "green";
    case "warning":
      return "orange";
    case "error":
      return "red";
    default:
      return "blue";
  }
}

export const feishuSender: WebhookSender<FeishuWebhookChannel> = {
  kind: "feishu",
  async send(channel, payload): Promise<WebhookSendResult> {
    const startedAt = Date.now();
    const targetUrl = channel.config.url.trim();
    const formatted = formatWebhookMessage(payload);
    const withKeyword = ensureKeyword(formatted.title, formatted.markdown, channel.config.keyword);
    const isAtAll = Boolean(formatted.forceAtAll || channel.config.isAtAll);
    const mentionSuffix = isAtAll ? `\n\n<at id=all></at>` : "";

    const content =
      truncateUtf8Bytes(
        withKeyword.text,
        Math.max(1024, MAX_MARKDOWN_BYTES - Buffer.byteLength(mentionSuffix, "utf8")),
        "\n\n---\n*(内容过长已截断，完整结果请在 Mcode 中查看)*",
      ) + mentionSuffix;

    const body: Record<string, unknown> = {
      msg_type: "interactive",
      card: {
        header: {
          title: {
            tag: "plain_text",
            content: withKeyword.title.slice(0, 120),
          },
          template: headerTemplateForLevel(formatted.level),
        },
        elements: [
          {
            tag: "markdown",
            content,
          },
        ],
      },
    };

    const trimmedSecret = channel.config.secret.trim();
    if (trimmedSecret) {
      const ts = String(Math.floor(startedAt / 1000));
      body.timestamp = ts;
      body.sign = buildFeishuSign(trimmedSecret, ts);
    }

    try {
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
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

      try {
        const data = JSON.parse(rawText) as { code?: number; msg?: string; StatusCode?: number; StatusMessage?: string };
        const code = typeof data.code === "number" ? data.code : data.StatusCode;
        if (typeof code === "number" && code !== 0) {
          return {
            ok: false,
            error: `Feishu error ${code}: ${data.msg || data.StatusMessage || "unknown error"}`,
            latencyMs,
          };
        }
      } catch {
        // Non-JSON proxy response — treat HTTP 200 as success.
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
