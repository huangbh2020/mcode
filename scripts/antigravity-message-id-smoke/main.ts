/**
 * Headless smoke test for P0 + P1 message ID isolation:
 *  P0 (`AntigravityMessageAdapter`):
 *   - Bare `agy acp` messageId (e.g. `step-5`, `step-9`) is scoped by Mcode
 *     session, ACP session, and adapter turn instance
 *   - Streaming deltas for the same step within a turn still merge onto one id
 *   - Thinking vs assistant blocks for the same step have distinct ids
 *   - Cross-session bare messageIds never collide (even with identical acpSessionId)
 *   - Same-session `session/new` / carryover bare messageIds never collide
 *   - Same-session, same-ACP-session multi-turn bare messageIds never collide
 *   - Empty/whitespace messageIds fall back to unique `agy-think-*` / `agy-msg-*`
 *
 *  P1 (`MessageRepo` in `repositories.ts`, executed against real SQLite):
 *   - `upsertMany` refuses to overwrite or steal a row owned by another session_id
 *   - `upsertMany` still updates same-session rows and inserts new rows
 *   - `truncateFromAndInsert` refuses to overwrite or steal a row owned by another session_id
 *   - `truncateFromAndInsert` still truncates suffix, inserts new rows, and updates same-session rows
 *   - End-to-end: P0-scoped ids from concurrent sessions coexist cleanly in SQLite
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent } from "../../packages/contracts/src/runtime.js";
import type { ProviderContext } from "../../packages/contracts/src/provider.js";
import { FileSnapshot } from "../../apps/desktop/src/main/lib/fileSnapshot.js";
import { AntigravityMessageAdapter } from "../../apps/desktop/src/main/providers/antigravity-acp/AntigravityMessageAdapter.js";
import { closeDb, getDb, initDb } from "../../apps/desktop/src/main/store/db.js";
import {
  MessageRepo,
  ProjectRepo,
  SessionRepo,
} from "../../apps/desktop/src/main/store/repositories.js";

let passed = 0;
async function check(label: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`  [PASS] ${label}`);
}

function makeCtx(events: RuntimeEvent[]): ProviderContext {
  return {
    emit: (e) => events.push(e),
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
    requestApproval: async () => ({ allow: false }),
    requestUserInput: async () => ({ answers: {}, dismissed: true }),
    isToolAlwaysAllowed: () => false,
  };
}

function makeAdapter(sessionId: string, acpSessionId: string, events: RuntimeEvent[]) {
  const ac = new AbortController();
  return new AntigravityMessageAdapter({
    sessionId,
    acpSessionId,
    cwd: process.cwd(),
    ctx: makeCtx(events),
    snapshot: new FileSnapshot(),
    abortSignal: ac.signal,
  });
}

function emitChunk(
  adapter: AntigravityMessageAdapter,
  acpSessionId: string,
  sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
  text: string,
  messageId?: string,
) {
  adapter.handleSessionNotification({
    sessionId: acpSessionId,
    update: {
      sessionUpdate,
      ...(messageId !== undefined ? { messageId } : {}),
      content: { type: "text", text },
    },
  });
}

function emitToolCall(adapter: AntigravityMessageAdapter, acpSessionId: string, toolCallId: string) {
  adapter.handleSessionNotification({
    sessionId: acpSessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId,
      kind: "read",
      name: "read_file",
      title: "Read file",
      status: "completed",
      rawInput: { Path: "README.md" },
    },
  });
}

function textIds(events: RuntimeEvent[]): string[] {
  return events
    .filter((e): e is Extract<RuntimeEvent, { type: "text.delta" }> => e.type === "text.delta")
    .map((e) => e.messageId);
}

function thinkingIds(events: RuntimeEvent[]): string[] {
  return events
    .filter((e): e is Extract<RuntimeEvent, { type: "thinking" }> => e.type === "thinking")
    .map((e) => e.messageId);
}

function rawRow(id: string): { id: string; session_id: string; role: string; content: string; created_at: number } | undefined {
  return getDb()
    .prepare("SELECT id, session_id, role, content, created_at FROM messages WHERE id = ?")
    .get(id) as
    | { id: string; session_id: string; role: string; content: string; created_at: number }
    | undefined;
}

async function main() {
  const userDataDir = await mkdtemp(join(tmpdir(), "mcode-agy-msgid-smoke-"));
  process.env.MCODE_TEST_USER_DATA = userDataDir;

  try {
    await initDb();

    // Seed one project + two sessions so foreign keys are satisfied.
    const now = Date.now();
    ProjectRepo.create({
      id: "proj-1",
      name: "proj-1",
      path: userDataDir,
      archived: false,
      sortOrder: 0,
      pinnedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    const baseSession = {
      projectId: "proj-1",
      providerId: "antigravity-acp",
      claudeSessionId: null,
      kind: "chat" as const,
      parentSessionId: null,
      status: "idle" as const,
      model: "default",
      effort: "default" as const,
      permissionMode: "default" as const,
      customModelId: null,
      archived: false,
      pinnedAt: null,
      contextSnapshot: null,
      todos: null,
      subagents: null,
      planDraft: null,
      usageHistory: null,
      turnFiles: null,
      bookmarks: null,
      subagentTranscripts: null,
      createdAt: now,
      updatedAt: now,
    };
    SessionRepo.create({ ...baseSession, id: "sess-a", title: "Session A" });
    SessionRepo.create({ ...baseSession, id: "sess-b", title: "Session B" });

    // --- P0: AntigravityMessageAdapter messageId scoping ---

    await check("P0: same-turn streaming deltas for bare step-5/step-9 merge stably", () => {
      const events: RuntimeEvent[] = [];
      const adapter = makeAdapter("sess-a", "acp-1", events);

      emitChunk(adapter, "acp-1", "agent_thought_chunk", "plan ", "step-5");
      emitChunk(adapter, "acp-1", "agent_thought_chunk", "more", "step-5");
      emitChunk(adapter, "acp-1", "agent_message_chunk", "hello ", "step-5");
      emitChunk(adapter, "acp-1", "agent_message_chunk", "world", "step-5");
      emitToolCall(adapter, "acp-1", "tc-1");
      emitChunk(adapter, "acp-1", "agent_message_chunk", "next ", "step-9");
      emitChunk(adapter, "acp-1", "agent_message_chunk", "part", "step-9");

      const tIds = textIds(events);
      const thIds = thinkingIds(events);
      assert.equal(thIds.length, 2);
      assert.equal(thIds[0], thIds[1], "thinking chunks for step-5 must merge");
      assert.notEqual(thIds[0], "step-5:thinking", "must not emit bare step-5:thinking");
      assert.ok(thIds[0]!.includes("sess-a"));
      assert.ok(thIds[0]!.includes("acp-1"));
      assert.ok(thIds[0]!.endsWith(":step-5:thinking"));

      assert.equal(tIds.length, 4);
      assert.equal(tIds[0], tIds[1], "assistant chunks for step-5 must merge");
      assert.equal(tIds[2], tIds[3], "assistant chunks for step-9 must merge");
      assert.notEqual(tIds[0], tIds[2], "step-5 and step-9 must stay distinct");
      assert.notEqual(tIds[0], thIds[0], "thinking and assistant for step-5 must stay distinct");
      assert.notEqual(tIds[0], "step-5:assistant", "must not emit bare step-5:assistant");
      assert.ok(tIds[0]!.includes("sess-a"));
      assert.ok(tIds[0]!.includes("acp-1"));
      assert.ok(tIds[0]!.endsWith(":step-5:assistant"));
      assert.ok(tIds[2]!.endsWith(":step-9:assistant"));
    });

    await check("P0: cross-session bare step-5/step-9 never collide (even with same acpSessionId)", () => {
      const evA: RuntimeEvent[] = [];
      const evB: RuntimeEvent[] = [];
      const a = makeAdapter("sess-a", "acp-shared", evA);
      const b = makeAdapter("sess-b", "acp-shared", evB);

      emitChunk(a, "acp-shared", "agent_thought_chunk", "ta", "step-5");
      emitChunk(b, "acp-shared", "agent_thought_chunk", "tb", "step-5");
      emitChunk(a, "acp-shared", "agent_message_chunk", "ma5", "step-5");
      emitChunk(b, "acp-shared", "agent_message_chunk", "mb5", "step-5");
      emitChunk(a, "acp-shared", "agent_message_chunk", "ma9", "step-9");
      emitChunk(b, "acp-shared", "agent_message_chunk", "mb9", "step-9");

      const all = [...textIds(evA), ...thinkingIds(evA), ...textIds(evB), ...thinkingIds(evB)];
      assert.equal(new Set(all).size, all.length, "all cross-session ids must be globally unique");
    });

    await check("P0: same-session session/new carryover bare step-5 never collides with ended turn", () => {
      const ev1: RuntimeEvent[] = [];
      const ev2: RuntimeEvent[] = [];
      const turn1 = makeAdapter("sess-a", "acp-old", ev1);
      const turn2 = makeAdapter("sess-a", "acp-new", ev2);

      emitChunk(turn1, "acp-old", "agent_thought_chunk", "t1", "step-5");
      emitChunk(turn1, "acp-old", "agent_message_chunk", "m1", "step-5");
      emitChunk(turn2, "acp-new", "agent_thought_chunk", "t2", "step-5");
      emitChunk(turn2, "acp-new", "agent_message_chunk", "m2", "step-5");

      // Simulate renderer state where Turn 1's messages were sealed with turnMeta.endedAt
      const endedIds = new Set([...textIds(ev1), ...thinkingIds(ev1)]);
      for (const id of [...textIds(ev2), ...thinkingIds(ev2)]) {
        assert.ok(!endedIds.has(id), `carryover id ${id} must not collide with ended turn`);
      }
    });

    await check("P0: same-session, same-ACP-session multi-turn bare step-5 never collides", () => {
      const ev1: RuntimeEvent[] = [];
      const ev2: RuntimeEvent[] = [];
      const turn1 = makeAdapter("sess-a", "acp-same", ev1);
      const turn2 = makeAdapter("sess-a", "acp-same", ev2);

      emitChunk(turn1, "acp-same", "agent_message_chunk", "m1", "step-5");
      emitChunk(turn2, "acp-same", "agent_message_chunk", "m2", "step-5");
      emitChunk(turn1, "acp-same", "agent_thought_chunk", "t1", "step-5");
      emitChunk(turn2, "acp-same", "agent_thought_chunk", "t2", "step-5");

      assert.notEqual(textIds(ev1)[0], textIds(ev2)[0]);
      assert.notEqual(thinkingIds(ev1)[0], thinkingIds(ev2)[0]);
    });

    await check("P0: empty/whitespace messageId falls back to unique random ids and merges within block", () => {
      const events: RuntimeEvent[] = [];
      const adapter = makeAdapter("sess-a", "acp-1", events);

      emitChunk(adapter, "acp-1", "agent_message_chunk", "a", "");
      emitChunk(adapter, "acp-1", "agent_message_chunk", "b", "   ");
      emitToolCall(adapter, "acp-1", "tc-blank");
      emitChunk(adapter, "acp-1", "agent_message_chunk", "c", undefined);

      const tIds = textIds(events);
      assert.equal(tIds.length, 3);
      assert.ok(tIds[0]!.startsWith("agy-msg-"));
      assert.equal(tIds[0], tIds[1], "consecutive blank-id deltas should stay merged");
      assert.notEqual(tIds[1], tIds[2], "post-tool block must get a fresh fallback id");
    });

    // --- P1: MessageRepo conflict guard against real SQLite ---

    await check("P1: upsertMany refuses to overwrite or steal another session's message row", () => {
      MessageRepo.upsertMany([
        {
          id: "step-5:assistant",
          sessionId: "sess-a",
          role: "assistant",
          content: [{ kind: "text", text: "from-a" }],
          createdAt: 1000,
        },
      ]);

      // Attempt cross-session collision overwrite from sess-b
      MessageRepo.upsertMany([
        {
          id: "step-5:assistant",
          sessionId: "sess-b",
          role: "user",
          content: [{ kind: "text", text: "hijack-from-b" }],
          createdAt: 2000,
        },
        {
          id: "step-9:assistant",
          sessionId: "sess-b",
          role: "assistant",
          content: [{ kind: "text", text: "legit-b" }],
          createdAt: 2001,
        },
      ]);

      const rowA = rawRow("step-5:assistant");
      assert.ok(rowA);
      assert.equal(rowA.session_id, "sess-a", "session_id must never be stolen");
      assert.equal(rowA.role, "assistant");
      assert.deepEqual(JSON.parse(rowA.content), [{ kind: "text", text: "from-a" }]);
      assert.equal(rowA.created_at, 1000);

      const rowB = rawRow("step-9:assistant");
      assert.ok(rowB);
      assert.equal(rowB.session_id, "sess-b");
      assert.deepEqual(JSON.parse(rowB.content), [{ kind: "text", text: "legit-b" }]);

      // Same-session update MUST still succeed
      MessageRepo.upsertMany([
        {
          id: "step-5:assistant",
          sessionId: "sess-a",
          role: "assistant",
          content: [{ kind: "text", text: "updated-a" }],
          createdAt: 1500,
        },
      ]);
      const updatedA = rawRow("step-5:assistant");
      assert.ok(updatedA);
      assert.equal(updatedA.session_id, "sess-a");
      assert.deepEqual(JSON.parse(updatedA.content), [{ kind: "text", text: "updated-a" }]);
      assert.equal(updatedA.created_at, 1500);
    });

    await check("P1: truncateFromAndInsert refuses to overwrite or steal another session's row", () => {
      MessageRepo.upsertMany([
        {
          id: "keep-b",
          sessionId: "sess-b",
          role: "user",
          content: [{ kind: "text", text: "keep-b-orig" }],
          createdAt: 100,
        },
        {
          id: "drop-b",
          sessionId: "sess-b",
          role: "assistant",
          content: [{ kind: "text", text: "drop-b" }],
          createdAt: 300,
        },
      ]);

      // Truncate sess-b from 250 onward and try to upsert sess-a's existing id
      MessageRepo.truncateFromAndInsert(
        "sess-b",
        { createdAt: 250, id: "drop-b" },
        [
          {
            id: "step-5:assistant",
            sessionId: "sess-b",
            role: "user",
            content: [{ kind: "text", text: "truncate-hijack-from-b" }],
            createdAt: 260,
          },
          {
            id: "keep-b",
            sessionId: "sess-b",
            role: "user",
            content: [{ kind: "text", text: "keep-b-updated" }],
            createdAt: 100,
          },
          {
            id: "new-b",
            sessionId: "sess-b",
            role: "assistant",
            content: [{ kind: "text", text: "new-b" }],
            createdAt: 270,
          },
        ],
      );

      const rowA = rawRow("step-5:assistant");
      assert.ok(rowA);
      assert.equal(rowA.session_id, "sess-a", "truncateFromAndInsert must not steal sess-a row");
      assert.deepEqual(JSON.parse(rowA.content), [{ kind: "text", text: "updated-a" }]);

      assert.equal(rawRow("drop-b"), undefined, "sess-b suffix row should be truncated");
      const keepB = rawRow("keep-b");
      assert.ok(keepB);
      assert.equal(keepB.session_id, "sess-b");
      assert.deepEqual(JSON.parse(keepB.content), [{ kind: "text", text: "keep-b-updated" }]);
      const newB = rawRow("new-b");
      assert.ok(newB);
      assert.equal(newB.session_id, "sess-b");
      assert.deepEqual(JSON.parse(newB.content), [{ kind: "text", text: "new-b" }]);
    });

    await check("E2E P0+P1: bare step-5 from sess-a and sess-b coexist in SQLite", () => {
      const evA: RuntimeEvent[] = [];
      const evB: RuntimeEvent[] = [];
      const a = makeAdapter("sess-a", "acp-e2e", evA);
      const b = makeAdapter("sess-b", "acp-e2e", evB);

      emitChunk(a, "acp-e2e", "agent_message_chunk", "hello from A", "step-5");
      emitChunk(b, "acp-e2e", "agent_message_chunk", "hello from B", "step-5");

      const idA = textIds(evA)[0]!;
      const idB = textIds(evB)[0]!;
      assert.notEqual(idA, idB);

      MessageRepo.upsertMany([
        {
          id: idA,
          sessionId: "sess-a",
          role: "assistant",
          content: [{ kind: "text", text: "hello from A" }],
          createdAt: 5000,
        },
        {
          id: idB,
          sessionId: "sess-b",
          role: "assistant",
          content: [{ kind: "text", text: "hello from B" }],
          createdAt: 5001,
        },
      ]);

      const storedA = rawRow(idA);
      const storedB = rawRow(idB);
      assert.equal(storedA?.session_id, "sess-a");
      assert.equal(storedB?.session_id, "sess-b");
      assert.deepEqual(JSON.parse(storedA!.content), [{ kind: "text", text: "hello from A" }]);
      assert.deepEqual(JSON.parse(storedB!.content), [{ kind: "text", text: "hello from B" }]);
    });

    console.log(`\nAll ${passed} Antigravity messageId / MessageRepo conflict checks passed.`);
  } finally {
    closeDb();
    await rm(userDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("Smoke test failed:", err);
  process.exit(1);
});
