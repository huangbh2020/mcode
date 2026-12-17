/**
 * Read-only session context preview helper shared between Electron IPC
 * (`ipc/projects.ts`) and mobile RPC (`mobile/mobileRpc.ts`).
 */
import type { SessionContextPreviewInput, SessionContextPreviewResult } from "@contracts/ipc";
import { SessionRepo, MessageRepo } from "@main/store/repositories.js";
import {
  DEFAULT_REF_SESSION_MAX_CHARS,
  formatSessionHistorySlice,
  sliceMessagesUntil,
} from "@main/lib/historyCarryover.js";

export function buildSessionContextPreview(
  input: SessionContextPreviewInput,
): SessionContextPreviewResult | null {
  const session = SessionRepo.get(input.sessionId);
  if (!session || session.kind === "terminal") return null;
  const allMessages = MessageRepo.listBySession(session.id).messages;
  const sliced = sliceMessagesUntil(allMessages, input.untilMessageId);
  const formatted = formatSessionHistorySlice(sliced, {
    maxChars: DEFAULT_REF_SESSION_MAX_CHARS,
  });
  if (!formatted) {
    return {
      sessionId: session.id,
      title: session.title,
      providerId: session.providerId,
      messageCount: 0,
      charCount: 0,
      previewText: "",
      truncated: false,
    };
  }
  return {
    sessionId: session.id,
    title: session.title,
    providerId: session.providerId,
    messageCount: formatted.messageCount,
    charCount: formatted.charCount,
    previewText: formatted.body,
    truncated: formatted.omittedCount > 0,
  };
}
