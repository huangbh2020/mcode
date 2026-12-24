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
import type { WebhookPayload, WebhookSender } from "./types.js";

const REQUEST_TIMEOUT_MS = 15_000;
/** Conservative UTF-8 byte cap for markdown body (DingTalk hard cap is 20 KB
 *  including JSON envelope + metadata). */
const MAX_MARKDOWN_BYTES = 14_000;

/** Format a local wall-clock timestamp as "YYYY-MM-DD HH:mm:ss". */
function formatLocalTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Compact human-readable duration string. */
function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0 ? `${hr}h ${remMin}m` : `${hr}h`;
}

/** Truncate a UTF-8 string cleanly at a code-point boundary so its byte length
 *  stays within `maxBytes`, appending `suffix` when truncated. */
export function truncateUtf8Bytes(input: string, maxBytes: number, suffix: string): string {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  let bytes = 0;
  let endIndex = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > budget) break;
    bytes += chBytes;
    endIndex += ch.length;
  }
  return input.slice(0, endIndex).trimEnd() + suffix;
}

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

/** Ensure the configured custom keyword appears in title/text if set. */
function ensureKeyword(
  title: string,
  text: string,
  keyword: string,
): { title: string; text: string } {
  const kw = keyword.trim();
  if (!kw) return { title, text };
  if (title.includes(kw) || text.includes(kw)) return { title, text };
  return {
    title: `[${kw}] ${title}`,
    text: `**${kw}**\n\n${text}`,
  };
}

/** Build the DingTalk markdown title & body for a normalized payload. */
export function formatDingTalkMessage(
  channel: DingTalkWebhookChannel,
  payload: WebhookPayload,
): { title: string; text: string; at: { atMobiles?: string[]; isAtAll: boolean } } {
  const atMobiles = channel.config.atMobiles.map((m) => m.trim()).filter(Boolean);
  const isAtAll = Boolean(channel.config.isAtAll);
  const mentionLine =
    atMobiles.length > 0 ? `\n\n${atMobiles.map((m) => `@${m}`).join(" ")}` : "";

  let title: string;
  let body: string;

  if (payload.event === "test") {
    title = `Mcode 钉钉通知测试`;
    body = [
      `### ✅ Mcode Webhook 通知测试成功`,
      ``,
      `- **渠道名称**：${payload.channelName}`,
      `- **发送时间**：${formatLocalTime(payload.sentAt)}`,
      ``,
      `该消息由 Mcode 定时任务通知中心发出，表示当前钉钉机器人配置可用。`,
    ].join("\n");
  } else {
    const ok = payload.status === "success";
    const statusIcon = ok ? "✅" : "❌";
    const statusLabel = ok ? "执行成功" : "执行失败";
    const triggerLabel = payload.manual ? "手动运行" : "定时触发";
    title = `${statusIcon} ${payload.taskTitle}（${statusLabel}）`;

    const metaLines = [
      `### ${statusIcon} 定时任务：${payload.taskTitle}`,
      ``,
      `- **状态**：${statusLabel}（${triggerLabel}）`,
      `- **项目**：${payload.projectName}`,
      `- **完成时间**：${formatLocalTime(payload.finishedAt)}`,
      `- **耗时**：${formatDuration(payload.durationMs)}`,
    ];

    const sections: string[] = [metaLines.join("\n")];

    if (payload.errorMessage?.trim()) {
      sections.push(`#### 错误信息\n\n> ${payload.errorMessage.trim().replace(/\r?\n/g, "\n> ")}`);
    }

    const trimmedResult = payload.resultText.trim();
    if (trimmedResult) {
      sections.push(`#### AI 执行结果\n\n${trimmedResult}`);
    } else if (ok) {
      sections.push(`#### AI 执行结果\n\n（本次运行未产生文本输出）`);
    }

    body = sections.join("\n\n---\n\n");
  }

  const withKeyword = ensureKeyword(title, body, channel.config.keyword);
  const truncatedText =
    truncateUtf8Bytes(
      withKeyword.text,
      Math.max(1024, MAX_MARKDOWN_BYTES - Buffer.byteLength(mentionLine, "utf8")),
      "\n\n---\n> *(内容过长已截断，完整结果请在 Mcode 任务会话中查看)*",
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

/** Mask webhook URL for safe logging (strips query string containing access_token/sign). */
export function redactWebhookUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "<invalid-url>";
  }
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
