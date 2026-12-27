/**
 * Per-thread Bot coordinator context tracking for Codex (`codex app-server`).
 *
 * Verified live against codex-cli 0.179.0 with a local mock Responses server:
 *  - `thread/start({ developerInstructions })` writes the instructions ONCE into
 *    the thread rollout as a `role: "developer"` message (index 1, right after
 *    Codex's base developer message), and every subsequent `thread/resume` keeps
 *    it automatically without duplication or polluting user messages.
 *  - `thread/resume({ developerInstructions })` silently ignores the field on
 *    already-created threads (neither updates V1→V2 nor late-adds to a thread
 *    started without it).
 *
 * So for `session.kind === "bot"` turns:
 *  1. New threads pass `botSystemAppend` via `thread/start.developerInstructions`
 *     (leaving Turn 1's user message clean).
 *  2. Resumed threads with an unchanged `botSystemAppend` hash send the pure
 *     user prompt — eliminating per-turn `<mcode-bot-context>` accumulation.
 *  3. Resumed legacy threads (no recorded entry) or threads whose
 *     `SOUL.md` / `MEMORY.md` / `AGENTS.md` / `firstRunCompleted` changed send
 *     `<mcode-bot-context>` on that single turn only (unless `RuntimeManager`
 *     already prepended `<mcode-bot-context-refresh reason="post-compaction">`).
 *
 * State lives in `<CODEX_HOME>/mcode-bot-context-state.json` (atomic writes,
 * capped at 500 entries) so it survives Mcode restarts.
 */
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export type CodexBotContextMode = "developer" | "user";

export interface CodexBotContextEntry {
  mode: CodexBotContextMode;
  hash: string;
  updatedAt: number;
}

export interface CodexBotContextPlan {
  developerInstructions?: string;
  effectivePrompt: string;
  nextState?: { mode: CodexBotContextMode; hash: string };
}

const STATE_FILE_NAME = "mcode-bot-context-state.json";
const MAX_STATE_ENTRIES = 500;
const POST_COMPACTION_REFRESH_MARKER = '<mcode-bot-context-refresh reason="post-compaction">';

let writeChain: Promise<void> = Promise.resolve();

export function hashBotSystemAppend(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function hasPostCompactionBotRefresh(prompt: string): boolean {
  return prompt.includes(POST_COMPACTION_REFRESH_MARKER);
}

/** Decide how to deliver `botSystemAppend` for the current Codex turn. Pure. */
export function planCodexBotContext(input: {
  botSystemAppend?: string;
  prompt: string;
  isNewThread: boolean;
  previous?: CodexBotContextEntry | null;
}): CodexBotContextPlan {
  const { botSystemAppend, prompt, isNewThread, previous } = input;
  if (!botSystemAppend) {
    return { effectivePrompt: prompt };
  }

  const hash = hashBotSystemAppend(botSystemAppend);
  const alreadyRefreshed = hasPostCompactionBotRefresh(prompt);

  if (isNewThread) {
    if (alreadyRefreshed) {
      return {
        effectivePrompt: prompt,
        nextState: { mode: "user", hash },
      };
    }
    return {
      developerInstructions: botSystemAppend,
      effectivePrompt: prompt,
      nextState: { mode: "developer", hash },
    };
  }

  if (alreadyRefreshed) {
    return {
      effectivePrompt: prompt,
      nextState: { mode: previous?.mode ?? "user", hash },
    };
  }

  if (previous && previous.hash === hash) {
    return { effectivePrompt: prompt };
  }

  return {
    effectivePrompt: `<mcode-bot-context>\n${botSystemAppend}\n</mcode-bot-context>\n\n${prompt}`,
    nextState: { mode: previous?.mode ?? "user", hash },
  };
}

function stateFilePath(codexHomeDir: string): string {
  return path.join(codexHomeDir, STATE_FILE_NAME);
}

function isValidEntry(v: unknown): v is CodexBotContextEntry {
  if (!v || typeof v !== "object") return false;
  const e = v as Partial<CodexBotContextEntry>;
  return (
    (e.mode === "developer" || e.mode === "user") &&
    typeof e.hash === "string" &&
    e.hash.length > 0 &&
    typeof e.updatedAt === "number" &&
    Number.isFinite(e.updatedAt)
  );
}

async function readStateMap(codexHomeDir: string): Promise<Record<string, CodexBotContextEntry>> {
  try {
    const raw = await fs.readFile(stateFilePath(codexHomeDir), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, CodexBotContextEntry> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (isValidEntry(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeStateMapAtomic(
  codexHomeDir: string,
  map: Record<string, CodexBotContextEntry>,
): Promise<void> {
  await fs.mkdir(codexHomeDir, { recursive: true });
  const entries = Object.entries(map);
  if (entries.length > MAX_STATE_ENTRIES) {
    entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
    map = Object.fromEntries(entries.slice(entries.length - MAX_STATE_ENTRIES));
  }
  const target = stateFilePath(codexHomeDir);
  const tmp = `${target}.${process.pid}.${Date.now()}.${randomBytes(3).toString("hex")}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(map, null, 2)}\n`, "utf8");
  await fs.rename(tmp, target);
}

function enqueueStateWrite(task: () => Promise<void>): Promise<void> {
  const next = writeChain.then(task, task);
  writeChain = next.catch(() => undefined);
  return next;
}

export async function loadCodexBotContextEntry(
  codexHomeDir: string,
  threadId: string,
): Promise<CodexBotContextEntry | null> {
  if (!threadId) return null;
  const map = await readStateMap(codexHomeDir);
  return map[threadId] ?? null;
}

export async function saveCodexBotContextEntry(
  codexHomeDir: string,
  threadId: string,
  entry: { mode: CodexBotContextMode; hash: string },
): Promise<void> {
  if (!threadId) return;
  await enqueueStateWrite(async () => {
    const map = await readStateMap(codexHomeDir);
    map[threadId] = { mode: entry.mode, hash: entry.hash, updatedAt: Date.now() };
    await writeStateMapAtomic(codexHomeDir, map);
  });
}

export async function deleteCodexBotContextEntry(
  codexHomeDir: string,
  threadId: string,
): Promise<void> {
  if (!threadId) return;
  await enqueueStateWrite(async () => {
    const map = await readStateMap(codexHomeDir);
    if (!(threadId in map)) return;
    delete map[threadId];
    await writeStateMapAtomic(codexHomeDir, map);
  });
}
