/**
 * WeCom (企业微信) group robot webhook sender.
 *
 * Uses WeCom's `markdown` msgtype (hard ceiling: 4,096 UTF-8 bytes).
 * When `atMobiles` or `isAtAll` is configured, sends a lightweight follow-up
 * `text` mention ping (WeCom markdown msgtype does not natively trigger mobile
 * push @mentions).
 */
import type { WeComWebhookChannel, WebhookSendResult } from "@contracts/webhook";
import { formatWebhookMessage, truncateUtf8Bytes } from "./formatters.js";
import type { WebhookPayload, WebhookSender } from "./types.js";

const REQUEST_TIMEOUT_MS = 15_000;
/** Conservative UTF-8 cap below WeCom's 4096-byte markdown limit. */
const MAX_MARKDOWN_BYTES = 3_800;

export const wecomSender: WebhookSender<WeComWebhookChannel> = {
  kind: "wecom",
  async send(channel, payload): Promise<WebhookSendResult> {
    const startedAt = Date.now();
    const targetUrl = channel.config.url.trim();
    const formatted = formatWebhookMessage(payload);
    const content = truncateUtf8Bytes(
      formatted.markdown,
      MAX_MARKDOWN_BYTES,
      "\n\n> *(内容过长已截断，请在 Mcode 中查看完整结果)*",
    );

    try {
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          msgtype: "markdown",
          markdown: { content },
        }),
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
        const data = JSON.parse(rawText) as { errcode?: number; errmsg?: string };
        if (typeof data.errcode === "number" && data.errcode !== 0) {
          return {
            ok: false,
            error: `WeCom error ${data.errcode}: ${data.errmsg || "unknown error"}`,
            latencyMs,
          };
        }
      } catch {
        // Non-JSON proxy response — treat HTTP 200 as success.
      }

      // Optional @mention ping via WeCom `text` message (best-effort).
      const atMobiles = channel.config.atMobiles.map((m) => m.trim()).filter(Boolean);
      const isAtAll = Boolean(formatted.forceAtAll || channel.config.isAtAll);
      if (isAtAll || atMobiles.length > 0) {
        const mentionList = isAtAll ? [...atMobiles, "@all"] : atMobiles;
        try {
          await fetch(targetUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              msgtype: "text",
              text: {
                content: formatted.title,
                mentioned_mobile_list: mentionList,
              },
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
        } catch {
          // Best-effort mention follow-up; primary markdown already delivered.
        }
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
