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
import {
  buildCarryoverSection,
  composeTurnPromptWithContext,
  formatMessageRecordForCarryover,
} from "@main/lib/historyCarryover.js";

export { formatMessageRecordForCarryover };

export type AntigravitySessionMissReason = "account-switched" | "session-missing";

const DEFAULT_MAX_CARRYOVER_CHARS = 32_000;

function normalizePathKey(p: string): string {
  const resolved = resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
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
    overflowDir?: string;
    sessionId?: string;
  },
): string | null {
  const res = buildCarryoverSection(messages, {
    reason: options?.reason ?? "fork-or-fresh",
    maxChars: options?.maxChars ?? DEFAULT_MAX_CARRYOVER_CHARS,
    overflowDir: options?.overflowDir,
    sessionId: options?.sessionId,
  });
  if (!res) return null;
  return composeTurnPromptWithContext(currentPrompt, { carryover: res.section });
}
