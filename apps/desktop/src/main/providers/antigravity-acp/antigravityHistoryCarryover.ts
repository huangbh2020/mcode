/**
 * Context-carryover helpers for Antigravity ACP (`agy acp`).
 *
 * Each Antigravity account isolates its `conversations/<id>.db` and `brain/`
 * under its own `--gemini-dir` (see `antigravityAccounts.ts`). When the user
 * switches accounts (e.g. after hitting quota) or `agy` loses a local session,
 * `session/resume` and `session/load` fail with `Session not found` and fall
 * back to `session/new`. Without carryover, the UI still shows the prior chat
 * while the model sees a blank thread.
 *
 * Pure Node (no Electron dependency) so it stays directly testable in headless
 * smoke runs.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MessageRecord } from "@contracts/session";

export type AntigravitySessionMissReason = "account-switched" | "session-missing";

const DEFAULT_MAX_CARRYOVER_CHARS = 32_000;
const MAX_TOOL_INPUT_CHARS = 180;
const MAX_TOOL_RESULT_CHARS = 240;
const MAX_PLAN_CHARS = 600;
const MAX_ATTACHMENT_CHARS = 500;
const INITIAL_USER_ANCHOR_CHARS = 600;

function normalizePathKey(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…(truncated)`;
}

function compactValue(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) return "";
  let raw: string;
  if (typeof value === "string") {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }
  return truncateText(raw.replace(/\s+/g, " ").trim(), maxChars);
}

function extractBlocks(content: unknown): unknown[] | null {
  if (Array.isArray(content)) return content;
  if (content && typeof content === "object") {
    const rec = content as { blocks?: unknown };
    if (Array.isArray(rec.blocks)) return rec.blocks;
  }
  return null;
}

function asBlockRecord(b: unknown): Record<string, unknown> | null {
  return b && typeof b === "object" ? (b as Record<string, unknown>) : null;
}

/** Check whether `resumeId` exists under another Antigravity account's
 *  `appDataRoot` when it could not be loaded under `activeAppDataRoot`. */
export function detectAntigravitySessionMissReason(
  resumeId: string,
  activeAppDataRoot: string,
  allAppDataRoots: string[],
): AntigravitySessionMissReason {
  if (!resumeId) return "session-missing";
  const activeKey = normalizePathKey(activeAppDataRoot);
  for (const root of allAppDataRoots) {
    if (!root || normalizePathKey(root) === activeKey) continue;
    if (
      existsSync(join(root, "conversations", `${resumeId}.db`)) ||
      existsSync(join(root, "brain", resumeId))
    ) {
      return "account-switched";
    }
  }
  return "session-missing";
}

/** User-facing notice explaining why a fresh backend session was opened. */
export function formatAntigravityCarryoverNotice(reason: AntigravitySessionMissReason): string {
  if (reason === "account-switched") {
    return "检测到当前 Antigravity 账号目录下不存在原会话（该会话位于另一个账号目录中），已自动携带本地历史上下文新建会话继续。";
  }
  return "原 Antigravity 底层会话未找到或已失效，已自动携带本地历史上下文新建会话继续。";
}

/** Render one persisted `MessageRecord` into compact plain text for prompt
 *  carryover (skips thinking / raw base64 payloads). */
export function formatMessageRecordForCarryover(msg: MessageRecord): string {
  if (typeof msg.content === "string") {
    return msg.content.trim();
  }
  const blocks = extractBlocks(msg.content);
  if (!blocks) return "";

  const parts: string[] = [];
  for (const rawBlock of blocks) {
    const b = asBlockRecord(rawBlock);
    if (!b || typeof b.kind !== "string") continue;

    switch (b.kind) {
      case "text": {
        if (typeof b.text === "string" && b.text.trim()) {
          parts.push(b.text.trim());
        }
        break;
      }
      case "attachment": {
        const label =
          typeof b.filePath === "string" && b.filePath
            ? b.filePath
            : typeof b.preview === "string"
              ? b.preview
              : "attachment";
        const body = typeof b.content === "string" ? truncateText(b.content.trim(), MAX_ATTACHMENT_CHARS) : "";
        parts.push(body ? `[Attachment: ${label}]\n${body}` : `[Attachment: ${label}]`);
        break;
      }
      case "tool_use": {
        const name = typeof b.toolName === "string" ? b.toolName : "tool";
        const status = typeof b.status === "string" ? b.status : "done";
        const input = compactValue(b.input, MAX_TOOL_INPUT_CHARS);
        const result = compactValue(b.result, MAX_TOOL_RESULT_CHARS);
        const summary = result
          ? `[Tool ${name} (${status}): ${input} => ${result}]`
          : `[Tool ${name} (${status}): ${input}]`;
        parts.push(summary);
        break;
      }
      case "plan": {
        if (typeof b.plan === "string" && b.plan.trim()) {
          parts.push(`[Plan]\n${truncateText(b.plan.trim(), MAX_PLAN_CHARS)}`);
        }
        break;
      }
      case "turn-files": {
        if (Array.isArray(b.files) && b.files.length > 0) {
          const paths = b.files
            .map((f) => (f && typeof f === "object" ? (f as { path?: unknown }).path : undefined))
            .filter((p): p is string => typeof p === "string" && p.length > 0);
          if (paths.length > 0) {
            parts.push(`[Modified files: ${paths.join(", ")}]`);
          }
        }
        break;
      }
      case "error": {
        if (typeof b.message === "string" && b.message.trim()) {
          parts.push(`[Error: ${b.message.trim()}]`);
        }
        break;
      }
      case "image": {
        parts.push("[Image]");
        break;
      }
      case "video": {
        const fp = typeof b.filePath === "string" ? b.filePath : "";
        parts.push(fp ? `[Video: ${fp}]` : "[Video]");
        break;
      }
      default:
        break;
    }
  }
  return parts.join("\n");
}

function roleLabel(role: MessageRecord["role"]): string {
  if (role === "user") return "User";
  if (role === "assistant") return "Assistant";
  return "System";
}

/**
 * Build a bounded `<restored_conversation_context>` prompt from persisted
 * messages when `session/new` runs on a thread that already has history.
 * Returns `null` when there are no non-empty prior messages.
 */
export function buildAntigravityCarryoverPrompt(
  messages: MessageRecord[],
  currentPrompt: string,
  options?: {
    reason?: AntigravitySessionMissReason | "fork-or-fresh";
    maxChars?: number;
  },
): string | null {
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CARRYOVER_CHARS;
  const formatted: Array<{ role: MessageRecord["role"]; entry: string }> = [];
  for (const m of messages) {
    const body = formatMessageRecordForCarryover(m);
    if (!body) continue;
    formatted.push({ role: m.role, entry: `[${roleLabel(m.role)}]: ${body}` });
  }
  if (formatted.length === 0) return null;

  // Walk newest → oldest so recent turns and errors stay intact within budget.
  const selected: string[] = [];
  let usedChars = 0;
  let firstSelectedIdx = formatted.length;
  for (let i = formatted.length - 1; i >= 0; i--) {
    const item = formatted[i]!;
    const cost = item.entry.length + 2;
    if (selected.length > 0 && usedChars + cost > maxChars) break;
    const text = selected.length === 0 && cost > maxChars ? truncateText(item.entry, maxChars) : item.entry;
    selected.push(text);
    usedChars += text.length + 2;
    firstSelectedIdx = i;
  }
  selected.reverse();

  // If earlier turns were omitted, preserve a brief anchor of the initial user request.
  const lines: string[] = [];
  if (firstSelectedIdx > 0) {
    const firstUser = formatted.slice(0, firstSelectedIdx).find((f) => f.role === "user");
    if (firstUser) {
      lines.push(`[Initial User Request]: ${truncateText(firstUser.entry.replace(/^\[User\]:\s*/, ""), INITIAL_USER_ANCHOR_CHARS)}`);
    }
    lines.push("[... earlier turns omitted due to length limit ...]");
  }
  lines.push(...selected);

  const reasonNote =
    options?.reason === "account-switched"
      ? "The user switched Antigravity accounts, so the previous backend session could not be resumed under this account."
      : options?.reason === "session-missing"
        ? "The previous Antigravity backend session could not be found/resumed, so a fresh backend session was started."
        : "This session starts from prior persisted conversation history.";

  const header = `<restored_conversation_context>\n${reasonNote} Continue the conversation seamlessly using the history below.\n\n${lines.join("\n\n")}\n</restored_conversation_context>`;
  if (!currentPrompt.trim()) {
    return header;
  }
  return `${header}\n\n<current_user_message>\n${currentPrompt}\n</current_user_message>`;
}
