/**
 * Shared message formatting, UTF-8 byte truncation, and URL redaction helpers
 * used across all webhook channel senders (DingTalk, Feishu, WeCom, Generic).
 */
import type { WebhookPayload } from "./types.js";

/** Format a local wall-clock timestamp as "YYYY-MM-DD HH:mm:ss". */
export function formatLocalTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** Compact human-readable duration string. */
export function formatDuration(ms: number): string {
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

/** Mask webhook URL for safe logging (strips query string containing access_token/sign/key). */
export function redactWebhookUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

/** Ensure the configured custom keyword appears in title/text if set. */
export function ensureKeyword(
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

export interface FormattedWebhookMessage {
  title: string;
  markdown: string;
  /** Semantic severity for platforms with colored headers (e.g. Feishu card). */
  level: "info" | "success" | "warning" | "error";
  /** Optional override to force @all (e.g. from AI `agent_message`). */
  forceAtAll?: boolean;
}

/** Render any normalized `WebhookPayload` into a unified title + markdown body. */
export function formatWebhookMessage(payload: WebhookPayload): FormattedWebhookMessage {
  switch (payload.event) {
    case "test":
      return {
        level: "success",
        title: `Mcode Webhook 通知测试`,
        markdown: [
          `### ✅ Mcode Webhook 通知测试成功`,
          ``,
          `- **渠道名称**：${payload.channelName}`,
          `- **发送时间**：${formatLocalTime(payload.sentAt)}`,
          ``,
          `该消息由 Mcode 通知中心发出，表示当前 Webhook 渠道配置可用。`,
        ].join("\n"),
      };

    case "automation_run": {
      const ok = payload.status === "success";
      const statusIcon = ok ? "✅" : "❌";
      const statusLabel = ok ? "执行成功" : "执行失败";
      const triggerLabel = payload.manual ? "手动运行" : "定时触发";
      const title = `${statusIcon} ${payload.taskTitle}（${statusLabel}）`;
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
      return {
        level: ok ? "success" : "error",
        title,
        markdown: sections.join("\n\n---\n\n"),
      };
    }

    case "session_blocking": {
      const kindLabel =
        payload.blockingKind === "approval"
          ? "需要审批工具调用"
          : payload.blockingKind === "question"
            ? "Agent 正在等你回答问题"
            : "执行计划等待审批";
      const lines = [
        `### ⏸️ ${kindLabel}`,
        ``,
        `- **会话**：${payload.sessionTitle}`,
        `- **项目**：${payload.projectName}`,
        `- **时间**：${formatLocalTime(payload.sentAt)}`,
        `- **摘要**：${payload.summary}`,
      ];
      if (payload.detail?.trim()) {
        lines.push(``, `> ${payload.detail.trim().replace(/\r?\n/g, "\n> ")}`);
      }
      lines.push(``, `请返回 Mcode（或移动端远控）确认以继续执行。`);
      return {
        level: "warning",
        title: `⏸️ ${kindLabel} - ${payload.sessionTitle}`,
        markdown: lines.join("\n"),
      };
    }

    case "session_turn_done": {
      const lines = [
        `### ✅ 会话回合完成`,
        ``,
        `- **会话**：${payload.sessionTitle}`,
        `- **项目**：${payload.projectName}`,
        `- **完成时间**：${formatLocalTime(payload.sentAt)}`,
        ...(payload.durationMs > 0 ? [`- **耗时**：${formatDuration(payload.durationMs)}`] : []),
      ];
      const sections = [lines.join("\n")];
      if (payload.resultPreview?.trim()) {
        sections.push(`#### 回复摘要\n\n${payload.resultPreview.trim()}`);
      }
      return {
        level: "success",
        title: `✅ 回合完成 - ${payload.sessionTitle}`,
        markdown: sections.join("\n\n---\n\n"),
      };
    }

    case "session_error": {
      const lines = [
        `### ❌ 会话发生错误`,
        ``,
        `- **会话**：${payload.sessionTitle}`,
        `- **项目**：${payload.projectName}`,
        `- **时间**：${formatLocalTime(payload.sentAt)}`,
        ``,
        `> ${payload.errorMessage.trim().replace(/\r?\n/g, "\n> ")}`,
      ];
      return {
        level: "error",
        title: `❌ 会话错误 - ${payload.sessionTitle}`,
        markdown: lines.join("\n"),
      };
    }

    case "session_background_done": {
      const lines = [
        `### 🔔 后台子代理任务完成`,
        ``,
        `- **会话**：${payload.sessionTitle}`,
        `- **项目**：${payload.projectName}`,
        `- **时间**：${formatLocalTime(payload.sentAt)}`,
        `- **详情**：${payload.summary}`,
      ];
      return {
        level: "info",
        title: `🔔 后台任务完成 - ${payload.sessionTitle}`,
        markdown: lines.join("\n"),
      };
    }

    case "manual_share": {
      const meta: string[] = [];
      if (payload.projectName) meta.push(`**项目**：${payload.projectName}`);
      if (payload.sessionTitle) meta.push(`**会话**：${payload.sessionTitle}`);
      meta.push(`**时间**：${formatLocalTime(payload.sentAt)}`);
      const header = `### 📤 ${payload.title}\n\n${meta.join(" · ")}`;
      return {
        level: "info",
        title: payload.title,
        markdown: `${header}\n\n---\n\n${payload.markdown.trim()}`,
      };
    }

    case "agent_message":
      return {
        level: "info",
        title: payload.title,
        markdown: `### 🤖 ${payload.title}\n\n${payload.markdown.trim()}\n\n---\n> *由 Mcode AI 助手发送 · ${formatLocalTime(payload.sentAt)}*`,
        forceAtAll: payload.atAll,
      };

    case "plugin_notify":
      return {
        level: "info",
        title: `[${payload.pluginName}] ${payload.title}`,
        markdown: `### 🧩 ${payload.title}\n\n${payload.markdown.trim()}\n\n---\n> *来源插件：${payload.pluginName} (${payload.pluginKey}) · ${formatLocalTime(payload.sentAt)}*`,
      };
  }
}

/** Compact one-line summary for delivery logs. */
export function summarizeWebhookPayload(payload: WebhookPayload): string {
  switch (payload.event) {
    case "test":
      return `Test "${payload.channelName}"`;
    case "automation_run":
      return `${payload.taskTitle} (${payload.status})`;
    case "session_blocking":
      return `${payload.sessionTitle}: ${payload.summary}`;
    case "session_turn_done":
      return `${payload.sessionTitle} (${formatDuration(payload.durationMs)})`;
    case "session_error":
      return `${payload.sessionTitle}: ${payload.errorMessage.slice(0, 80)}`;
    case "session_background_done":
      return `${payload.sessionTitle}: ${payload.summary}`;
    case "manual_share":
      return payload.title;
    case "agent_message":
      return payload.title;
    case "plugin_notify":
      return `[${payload.pluginName}] ${payload.title}`;
  }
}
