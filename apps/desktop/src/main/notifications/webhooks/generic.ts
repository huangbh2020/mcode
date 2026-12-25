/**
 * Generic HTTP JSON webhook sender.
 *
 * Delivers a structured JSON envelope suitable for n8n, Dify, Zapier,
 * GitHub Actions, Slack/Discord adapters, or self-hosted backends:
 *   { source: "mcode", event, title, markdown, level, sentAt, payload }
 *
 * Supports custom HTTP method (`POST` | `PUT`), custom headers, and optional
 * HMAC-SHA256 signing via `X-Mcode-Signature: sha256=<hex>` + `X-Mcode-Timestamp`.
 */
import { createHmac } from "node:crypto";
import type { GenericWebhookChannel, WebhookSendResult } from "@contracts/webhook";
import { formatWebhookMessage } from "./formatters.js";
import type { WebhookPayload, WebhookSender } from "./types.js";

const REQUEST_TIMEOUT_MS = 15_000;

export const genericSender: WebhookSender<GenericWebhookChannel> = {
  kind: "generic",
  async send(channel, payload): Promise<WebhookSendResult> {
    const startedAt = Date.now();
    const targetUrl = channel.config.url.trim();
    const formatted = formatWebhookMessage(payload);

    const envelope = {
      source: "mcode",
      event: payload.event,
      title: formatted.title,
      markdown: formatted.markdown,
      level: formatted.level,
      sentAt: startedAt,
      payload,
    };
    const bodyStr = JSON.stringify(envelope);

    const headers: Record<string, string> = {
      "Content-Type": "application/json; charset=utf-8",
      "X-Mcode-Event": payload.event,
      "X-Mcode-Timestamp": String(startedAt),
    };
    for (const [k, v] of Object.entries(channel.config.headers ?? {})) {
      const key = k.trim();
      if (!key) continue;
      // Guard against CRLF header injection
      if (/[\r\n]/.test(key) || /[\r\n]/.test(v)) continue;
      headers[key] = v;
    }

    const trimmedSecret = channel.config.secret.trim();
    if (trimmedSecret) {
      const sig = createHmac("sha256", trimmedSecret)
        .update(`${startedAt}.${bodyStr}`)
        .digest("hex");
      headers["X-Mcode-Signature"] = `sha256=${sig}`;
    }

    try {
      const res = await fetch(targetUrl, {
        method: channel.config.method || "POST",
        headers,
        body: bodyStr,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - startedAt;
      if (!res.ok) {
        const rawText = await res.text().catch(() => "");
        return {
          ok: false,
          error: `HTTP ${res.status}: ${rawText.slice(0, 200) || res.statusText}`,
          latencyMs,
        };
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
