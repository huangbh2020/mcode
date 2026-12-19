/**
 * Provider-neutral conversation history carryover & session-reference engine.
 *
 * Powers two features from a single SQLite source of truth (`MessageRecord[]`):
 *   1. Cross-provider / fresh-backend carryover (`<restored_conversation_context>`):
 *      when a session has persisted messages in SQLite but no live backend
 *      `providerSessionId` (cross-provider fork, non-Claude fork, or lost
 *      backend session recovery).
 *   2. Explicit session references (`<referenced_sessions>`):
 *      when the user attaches 1..5 historical sessions in the composer so any
 *      provider can read prior discussions across threads/providers.
 *
 * Pure Node (no Electron dependency) so headless smoke tests can import and
 * test every boundary directly.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MessageRecord } from "@contracts/session";

export type CarryoverReason =
  | "account-switched"
  | "session-missing"
  | "cross-provider-fork"
  | "fork-or-fresh";

export const DEFAULT_CARRYOVER_MAX_CHARS = 48_000;
export const DEFAULT_REF_SESSION_MAX_CHARS = 24_000;
export const DEFAULT_REF_TOTAL_MAX_CHARS = 64_000;

const MAX_TOOL_INPUT_CHARS = 240;
const MAX_TOOL_RESULT_CHARS = 320;
const MAX_PLAN_CHARS = 2_000;
const MAX_ATTACHMENT_CHARS = 600;
const INITIAL_USER_ANCHOR_CHARS = 800;

const OVERFLOW_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OVERFLOW_MAX_FILES = 200;

/** Track last lazy cleanup per overflow directory so we don't stat on every turn. */
const lastCleanupByDir = new Map<string, number>();
const CLEANUP_INTERVAL_MS = 30 * 60 * 1000;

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

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, " ");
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

function roleLabel(role: MessageRecord["role"]): string {
  if (role === "user") return "User";
  if (role === "assistant") return "Assistant";
  return "System";
}

function sanitizeFileSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48) || "session";
}

/**
 * Slice a session's messages up to `untilMessageId`, expanding forward to
 * include all trailing assistant messages belonging to that turn (mirrors
 * `sessionFork.ts` cutoff semantics).
 */
export function sliceMessagesUntil(
  messages: MessageRecord[],
  untilMessageId?: string,
): MessageRecord[] {
  if (!untilMessageId) return messages;
  const rawId = untilMessageId.replace(/^(plan_tail_|files_tail_|media_tail_)/, "");
  const idx = messages.findIndex((m) => m.id === untilMessageId || m.id === rawId);
  if (idx < 0) return messages;
  let endIdx = idx;
  while (endIdx + 1 < messages.length && messages[endIdx + 1]?.role === "assistant") {
    endIdx++;
  }
  return messages.slice(0, endIdx + 1);
}

/**
 * Render one persisted `MessageRecord` into compact plain text for carryover
 * or session reference (skips thinking / raw base64 payloads, and never
 * recursively expands nested session-reference attachments).
 */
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
        const attKind = typeof b.attachmentKind === "string" ? b.attachmentKind : undefined;
        if (attKind === "session") {
          const title = typeof b.preview === "string" && b.preview.trim() ? b.preview.trim() : "session";
          parts.push(`[Referenced Session: ${title}]`);
          break;
        }
        const label =
          typeof b.filePath === "string" && b.filePath
            ? b.filePath
            : typeof b.preview === "string"
              ? b.preview
              : "attachment";
        const body =
          typeof b.content === "string" ? truncateText(b.content.trim(), MAX_ATTACHMENT_CHARS) : "";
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

/** Extract the latest non-empty `[Plan]` block from a list of messages, if any. */
function findLatestPlanText(messages: MessageRecord[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const blocks = extractBlocks(messages[i]?.content);
    if (!blocks) continue;
    for (let j = blocks.length - 1; j >= 0; j--) {
      const b = asBlockRecord(blocks[j]);
      if (b?.kind === "plan" && typeof b.plan === "string" && b.plan.trim()) {
        return truncateText(b.plan.trim(), MAX_PLAN_CHARS);
      }
    }
  }
  return null;
}

/**
 * Remove expired or excess overflow transcript files in `overflowDir`.
 * Safe best-effort cleanup: errors are swallowed so turns never fail on I/O.
 */
export function cleanupOverflowContextFiles(
  overflowDir: string,
  opts?: { maxAgeMs?: number; maxFiles?: number; force?: boolean },
): void {
  if (!overflowDir || !existsSync(overflowDir)) return;
  const now = Date.now();
  const last = lastCleanupByDir.get(overflowDir) ?? 0;
  if (!opts?.force && now - last < CLEANUP_INTERVAL_MS) return;
  lastCleanupByDir.set(overflowDir, now);

  const maxAgeMs = opts?.maxAgeMs ?? OVERFLOW_MAX_AGE_MS;
  const maxFiles = opts?.maxFiles ?? OVERFLOW_MAX_FILES;
  try {
    const entries: Array<{ fullPath: string; mtimeMs: number }> = [];
    for (const name of readdirSync(overflowDir)) {
      if (!name.endsWith(".md")) continue;
      const fullPath = join(overflowDir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        if (now - st.mtimeMs > maxAgeMs) {
          unlinkSync(fullPath);
        } else {
          entries.push({ fullPath, mtimeMs: st.mtimeMs });
        }
      } catch {
        /* ignore single-file race */
      }
    }
    if (entries.length > maxFiles) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = entries.length - maxFiles;
      for (let i = 0; i < excess; i++) {
        try {
          unlinkSync(entries[i]!.fullPath);
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* ignore */
  }
}

function writeOverflowTranscriptFile(
  overflowDir: string,
  sessionId: string | undefined,
  title: string | undefined,
  providerId: string | undefined,
  formattedEntries: string[],
): string | null {
  try {
    mkdirSync(overflowDir, { recursive: true, mode: 0o700 });
    cleanupOverflowContextFiles(overflowDir);
    const headerLines = [
      `# Conversation Context: ${title || sessionId || "Session"}`,
      ...(providerId ? [`- Source provider: ${providerId}`] : []),
      ...(sessionId ? [`- Session ID: ${sessionId}`] : []),
      `- Messages: ${formattedEntries.length}`,
      "",
      "---",
      "",
    ];
    const fullText = headerLines.join("\n") + formattedEntries.join("\n\n") + "\n";
    const hash = createHash("sha256").update(fullText).digest("hex").slice(0, 12);
    const fileName = `${sanitizeFileSegment(sessionId ?? "session")}-${hash}.md`;
    const filePath = join(overflowDir, fileName);
    if (!existsSync(filePath)) {
      writeFileSync(filePath, fullText, { encoding: "utf8", mode: 0o600 });
    }
    return filePath;
  } catch {
    return null;
  }
}

export interface FormattedHistorySlice {
  body: string;
  messageCount: number;
  charCount: number;
  omittedCount: number;
  overflowPath: string | null;
}

/**
 * Format a session's messages into a bounded plain-text transcript.
 * Keeps newest turns within `maxChars`; when earlier turns are omitted, keeps:
 *   1. An anchor of the initial user request.
 *   2. The latest `[Plan]` block from the omitted prefix (if not already in the kept tail).
 *   3. Optionally writes the full transcript to `overflowDir` so the agent can
 *      read earlier details on demand without bloating the initial prompt.
 */
export function formatSessionHistorySlice(
  messages: MessageRecord[],
  options?: {
    maxChars?: number;
    overflowDir?: string;
    sessionId?: string;
    title?: string;
    providerId?: string;
  },
): FormattedHistorySlice | null {
  const maxChars = Math.max(200, options?.maxChars ?? DEFAULT_CARRYOVER_MAX_CHARS);
  const formatted: Array<{ role: MessageRecord["role"]; entry: string; msg: MessageRecord }> = [];
  for (const m of messages) {
    const body = formatMessageRecordForCarryover(m);
    if (!body) continue;
    formatted.push({ role: m.role, entry: `[${roleLabel(m.role)}]: ${body}`, msg: m });
  }
  if (formatted.length === 0) return null;

  // Walk newest → oldest so recent turns and conclusions stay intact within budget.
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

  const omittedCount = firstSelectedIdx;
  let overflowPath: string | null = null;
  const lines: string[] = [];

  if (omittedCount > 0) {
    const omittedSlice = formatted.slice(0, omittedCount);
    const firstUser = omittedSlice.find((f) => f.role === "user");
    if (firstUser) {
      lines.push(
        `[Initial User Request]: ${truncateText(
          firstUser.entry.replace(/^\[User\]:\s*/, ""),
          INITIAL_USER_ANCHOR_CHARS,
        )}`,
      );
    }

    const tailHasPlan = selected.some((s) => s.includes("[Plan]\n"));
    if (!tailHasPlan) {
      const earlierPlan = findLatestPlanText(omittedSlice.map((item) => item.msg));
      if (earlierPlan) {
        lines.push(`[Latest Earlier Plan]\n${earlierPlan}`);
      }
    }

    if (options?.overflowDir) {
      overflowPath = writeOverflowTranscriptFile(
        options.overflowDir,
        options.sessionId,
        options.title,
        options.providerId,
        formatted.map((f) => f.entry),
      );
    }

    lines.push(
      overflowPath
        ? `[... earlier turns omitted (${omittedCount}) due to length limit. Full transcript saved at: ${overflowPath} — read this file only if you need earlier details omitted above. ...]`
        : `[... earlier turns omitted (${omittedCount}) due to length limit ...]`,
    );
  }

  lines.push(...selected);
  const body = lines.join("\n\n");
  return {
    body,
    messageCount: formatted.length,
    charCount: body.length,
    omittedCount,
    overflowPath,
  };
}

function carryoverReasonNote(reason: CarryoverReason, sourceProviderId?: string): string {
  switch (reason) {
    case "account-switched":
      return "The user switched Antigravity accounts, so the previous backend session could not be resumed under this account.";
    case "session-missing":
      return "The previous backend session could not be found/resumed, so a fresh backend session was started.";
    case "cross-provider-fork":
      return sourceProviderId
        ? `This session was forked from a prior conversation originally run with provider "${sourceProviderId}". Continue seamlessly from the history below.`
        : "This session was forked from a prior conversation originally run with another provider. Continue seamlessly from the history below.";
    case "fork-or-fresh":
    default:
      return "This session starts from prior persisted conversation history. Continue the conversation seamlessly using the history below.";
  }
}

export interface CarryoverSectionResult {
  section: string;
  overflowPath: string | null;
  truncated: boolean;
  messageCount: number;
}

/** Build the `<restored_conversation_context>` section for a session starting a fresh backend thread. */
export function buildCarryoverSection(
  messages: MessageRecord[],
  options?: {
    reason?: CarryoverReason;
    sourceProviderId?: string;
    maxChars?: number;
    overflowDir?: string;
    sessionId?: string;
    title?: string;
  },
): CarryoverSectionResult | null {
  const slice = formatSessionHistorySlice(messages, {
    maxChars: options?.maxChars ?? DEFAULT_CARRYOVER_MAX_CHARS,
    overflowDir: options?.overflowDir,
    sessionId: options?.sessionId,
    title: options?.title,
    providerId: options?.sourceProviderId,
  });
  if (!slice) return null;

  const reason = options?.reason ?? "fork-or-fresh";
  const note = carryoverReasonNote(reason, options?.sourceProviderId);
  const section = `<restored_conversation_context>\n${note}\n\n${slice.body}\n</restored_conversation_context>`;
  return {
    section,
    overflowPath: slice.overflowPath,
    truncated: slice.omittedCount > 0,
    messageCount: slice.messageCount,
  };
}

export interface ReferencedSessionPayload {
  sessionId: string;
  title: string;
  providerId: string;
  messages: MessageRecord[];
}

export interface ReferencedSessionsSectionResult {
  section: string;
  overflowPaths: string[];
  count: number;
}

/** Build `<referenced_sessions>` block for 1..N explicitly referenced historical sessions. */
export function buildReferencedSessionsSection(
  refs: ReferencedSessionPayload[],
  options?: {
    totalMaxChars?: number;
    perSessionMaxChars?: number;
    overflowDir?: string;
  },
): ReferencedSessionsSectionResult | null {
  if (refs.length === 0) return null;
  const totalMax = options?.totalMaxChars ?? DEFAULT_REF_TOTAL_MAX_CHARS;
  const perMax = options?.perSessionMaxChars ?? DEFAULT_REF_SESSION_MAX_CHARS;
  const budgetPerSession = Math.max(
    1_000,
    Math.min(perMax, Math.floor(totalMax / refs.length)),
  );

  const blocks: string[] = [];
  const overflowPaths: string[] = [];
  for (const ref of refs) {
    const slice = formatSessionHistorySlice(ref.messages, {
      maxChars: budgetPerSession,
      overflowDir: options?.overflowDir,
      sessionId: ref.sessionId,
      title: ref.title,
      providerId: ref.providerId,
    });
    if (!slice) continue;
    if (slice.overflowPath) overflowPaths.push(slice.overflowPath);
    const attrs = [
      `id="${escapeXmlAttr(ref.sessionId)}"`,
      `title="${escapeXmlAttr(ref.title || "Chat")}"`,
      `provider="${escapeXmlAttr(ref.providerId)}"`,
      `messages="${slice.messageCount}"`,
    ].join(" ");
    blocks.push(`<referenced_session ${attrs}>\n${slice.body}\n</referenced_session>`);
  }
  if (blocks.length === 0) return null;

  const section =
    `<referenced_sessions>\nThe user explicitly attached the following prior conversation(s) as background context for this message.\n\n` +
    `${blocks.join("\n\n")}\n</referenced_sessions>`;
  return {
    section,
    overflowPaths,
    count: blocks.length,
  };
}

/**
 * Combine optional carryover and referenced-session sections with the user's
 * current prompt. Returns `currentPrompt` verbatim when neither section is set.
 */
export function composeTurnPromptWithContext(
  currentPrompt: string,
  sections: {
    carryover?: string | null;
    referencedSessions?: string | null;
    pluginContexts?: string | null;
  },
): string {
  const prefixes: string[] = [];
  if (sections.carryover) prefixes.push(sections.carryover);
  if (sections.referencedSessions) prefixes.push(sections.referencedSessions);
  if (sections.pluginContexts) prefixes.push(sections.pluginContexts);
  if (prefixes.length === 0) return currentPrompt;

  const header = prefixes.join("\n\n");
  if (!currentPrompt.trim()) return header;
  return `${header}\n\n<current_user_message>\n${currentPrompt}\n</current_user_message>`;
}
