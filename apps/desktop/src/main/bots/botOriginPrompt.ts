/**
 * Resolves the originating user message (`originUserMessageId` + compact 1-line
 * `originPromptSnippet`) inside a Bot contact session when dispatching a Worker
 * or peer-Bot Delegation.
 *
 * This lets every progress/completion `TurnReplyQuoteBar` link directly back to
 * the exact user prompt that kicked off the task, even when multiple tasks run
 * concurrently and their reports arrive interleaved.
 */
import { MessageRepo } from "@main/store/repositories.js";

export interface BotOriginPromptRef {
  originUserMessageId: string;
  originPromptSnippet: string;
}

const ORIGIN_SNIPPET_MAX = 160;

/** Extract clean single-line text from persisted `MessageRecord.content`. */
function extractUserMessageText(content: unknown): string {
  const blocks: unknown[] = Array.isArray(content)
    ? content
    : content && typeof content === "object" && Array.isArray((content as { blocks?: unknown[] }).blocks)
      ? (content as { blocks: unknown[] }).blocks
      : [];

  const parts: string[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as { kind?: string; text?: unknown; preview?: unknown };
    if (b.kind === "text" && typeof b.text === "string" && b.text.trim()) {
      parts.push(b.text.trim());
    } else if (b.kind === "attachment" && typeof b.preview === "string" && b.preview.trim()) {
      parts.push(b.preview.trim());
    }
  }
  const compact = parts.join(" ").replace(/\s+/g, " ").trim();
  if (!compact) return "";
  if (compact.length <= ORIGIN_SNIPPET_MAX) return compact;
  return `${compact.slice(0, ORIGIN_SNIPPET_MAX - 1)}…`;
}

/**
 * Look up the originating user prompt for a new or follow-up Bot task in
 * `parentSessionId`:
 *  1. If `childSessionId` is provided (follow-up round), prefer the original
 *     `originUserMessageId` already recorded on an earlier persisted card for
 *     that same worker/delegation so multi-round tasks stay anchored to the
 *     initial user requirement.
 *  2. Otherwise, pick the latest `role === "user"` message in `parentSessionId`.
 */
export function resolveBotTaskOriginPrompt(
  parentSessionId: string,
  childSessionId?: string,
): BotOriginPromptRef | null {
  try {
    const { messages } = MessageRepo.listBySession(parentSessionId, {
      limit: 80,
      stripTurnFileBefore: true,
    });
    if (messages.length === 0) return null;

    if (childSessionId) {
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!;
        if (m.role !== "system") continue;
        const blocks: unknown[] = Array.isArray(m.content)
          ? m.content
          : m.content && typeof m.content === "object" && Array.isArray((m.content as { blocks?: unknown[] }).blocks)
            ? (m.content as { blocks: unknown[] }).blocks
            : [];
        const b = blocks[0] as
          | {
              kind?: string;
              workerSessionId?: string;
              delegationSessionId?: string;
              originUserMessageId?: string;
              originPromptSnippet?: string;
            }
          | undefined;
        if (!b) continue;
        const matchesChild =
          (b.kind === "bot-worker" && b.workerSessionId === childSessionId) ||
          (b.kind === "bot-delegation" && b.delegationSessionId === childSessionId);
        if (matchesChild && b.originUserMessageId) {
          return {
            originUserMessageId: b.originUserMessageId,
            originPromptSnippet: b.originPromptSnippet ?? "",
          };
        }
      }
    }

    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (m.role !== "user") continue;
      return {
        originUserMessageId: m.id,
        originPromptSnippet: extractUserMessageText(m.content),
      };
    }
    return null;
  } catch {
    return null;
  }
}
