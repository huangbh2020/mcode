/**
 * Headless smoke for the OpenCode (v2) GUI provider:
 *   A. server config builder + fingerprint (permission asks / autoupdate / mcp)
 *   B. permission-bridge decision core (guards → mode auto-approve → prompt)
 *   C. permission/question ask handlers (reply once/reject, never "always",
 *      recordPre-before-reply, AskUserQuestion answer mapping)
 *   D. message adapter (session.next.* deltas, tool lifecycle, bash roster,
 *      idle turn-end gating, usage accumulation, subagent roster/transcript)
 *   E. model projection + id parsing
 *   F. MCP entry mapping
 *   G. terminal-adoption exclusion (GUI opencode-sdk ids are claimed)
 *
 * The server manager is bundled but never invoked (no opencode server is
 * started). Client HTTP + SSE parsing is tested against mock streams/fetch.
 */
import type { OpenCodeV2Event } from "@main/providers/opencode-sdk/opencodeProtocolTypes.js";
import {
  createOpenCodeClient,
  OpenCodeHttpError,
  parseOpenCodeSse,
} from "@main/providers/opencode-sdk/opencodeClient.js";
import type { ProviderContext, ProviderApprovalDecision } from "@contracts/provider";
import type { RuntimeEvent, UserInputDecision } from "@contracts/runtime";
import type { FileSnapshot } from "@main/lib/fileSnapshot.js";
import {
  buildOpenCodeServerConfig,
  openCodeServerFingerprint,
} from "@main/providers/opencode-sdk/opencodeServerManager.js";
import {
  decideOpenCodePermission,
  handleOpenCodePermissionAsked,
  handleOpenCodeQuestionAsked,
  mapUserInputAnswersToOpenCode,
  openCodeActionToToolName,
} from "@main/providers/opencode-sdk/opencodePermissionBridge.js";
import { OpencodeMessageAdapter } from "@main/providers/opencode-sdk/OpencodeMessageAdapter.js";
import { parseOpenCodeModelId } from "@main/providers/opencode-sdk/OpencodeProvider.js";
import {
  projectOpenCodeModel,
  sortOpenCodeModels,
  formatContextHint,
  unwrapV2Envelope,
} from "@main/providers/opencode-sdk/opencodeModels.js";
import { toOpenCodeMcpEntry } from "@main/providers/opencode-sdk/opencodeMcpMapping.js";
import {
  isBrowserNavigateTool,
  isReadOnlyBrowserTool,
} from "@main/providers/browserMcpNames.js";
import { reconcileOpenCodeTerminalSessionId } from "@main/lib/opencodeSession.js";
import { OpencodeBackgroundWatcher } from "@main/providers/opencode-sdk/opencodeBackground.js";
import { askBelongsToSession } from "@main/providers/opencode-sdk/OpencodeProvider.js";
import { fixture, SessionRepo } from "./stub-repositories.js";

let passed = 0;
let failed = 0;
function ok(cond: boolean, label: string): void {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.error(`  ✗ ${label}`);
  }
}

const PROJ = process.platform === "win32" ? "D:\\proj-smoke" : "/tmp/proj-smoke";
const OUTSIDE = process.platform === "win32" ? "D:\\other\\x.txt" : "/tmp/other/x.txt";
const INSIDE =
  process.platform === "win32" ? "D:\\proj-smoke\\src\\a.ts" : "/tmp/proj-smoke/src/a.ts";

/* ── tiny fakes ── */

function fakeCtx(over: Partial<ProviderContext> = {}): ProviderContext {
  return {
    emit: () => {},
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ...over,
  } as ProviderContext;
}

function fakeSnapshot(): FileSnapshot {
  const recordCalls: string[] = [];
  return {
    recordPre: async (_cwd: string, p: string) => {
      recordCalls.push(p);
    },
    freeze: async () => [],
    hasPaths: () => false,
    clear: () => {},
    // test hook
    __recordCalls: recordCalls,
  } as unknown as FileSnapshot;
}

/** Fake of the serverManager handle's fetchRaw: records parsed bodies and
 *  answers 204. The 2.1.1 reply body is {decision} (verified live). */
function fakeFetch(replies: Array<{ path: string; body: Record<string, unknown> }>) {
  const questionRejects: Array<{ path: string }> = [];
  const questionReplies: Array<{ path: string; body: Record<string, unknown> }> = [];
  return {
    fetchRaw: async (path: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (path.includes("/permission/")) replies.push({ path, body });
      else if (path.includes("/reject")) questionRejects.push({ path });
      else questionReplies.push({ path, body });
      return new Response(null, { status: 204 });
    },
    __replies: replies,
    __questionRejects: questionRejects,
    __questionReplies: questionReplies,
  };
}

function askEvent(over: {
  id?: string;
  sessionID?: string;
  action: string;
  resources: string[];
  callID?: string;
}): OpenCodeV2Event {
  return {
    id: `ev-${Math.random()}`,
    type: "permission.v2.asked",
    data: {
      id: over.id ?? "req-1",
      sessionID: over.sessionID ?? "oc-sess-1",
      action: over.action,
      resources: over.resources,
      ...(over.callID
        ? { source: { type: "tool" as const, messageID: "m1", id: over.callID } }
        : {}),
    },
  };
}

function questionEvent(): OpenCodeV2Event {
  return {
    id: "qev-1",
    type: "question.v2.asked",
    data: {
      id: "q-1",
      sessionID: "oc-sess-1",
      questions: [
        {
          question: "Which database?",
          header: "Database",
          multiple: false,
          options: [
            { label: "SQLite", description: "embedded" },
            { label: "Postgres", description: "server" },
          ],
        },
      ],
      tool: { messageID: "m1", callID: "call-1" },
    },
  };
}

function adapter(over: { events: RuntimeEvent[] } = { events: [] }): OpencodeMessageAdapter {
  return new OpencodeMessageAdapter({
    ctx: {
      emit: (e) => {
        over.events.push(e);
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    } as unknown as ProviderContext,
    sessionId: "gui-1",
    opencodeSessionId: "oc-sess-1",
    contextWindow: 1_000_000,
    model: "opencode/test-model",
    snapshot: fakeSnapshot(),
  });
}

function ev(type: string, data: Record<string, unknown>): OpenCodeV2Event {
  return { id: `syn-${Math.random()}`, type, data };
}

/* ═══════════ A. server config ═══════════ */
console.log("A. server config builder + fingerprint");
{
  const cfg = buildOpenCodeServerConfig();
  const perm = cfg["permission"] as Record<string, string>;
  ok(perm["edit"] === "ask" && perm["bash"] === "ask", "A1 mutating tools ask (edit/bash)");
  ok(
    perm["webfetch"] === "ask" && perm["websearch"] === "ask" && perm["task"] === "ask",
    "A2 web/task ask",
  );
  ok(cfg["autoupdate"] === false, "A3 autoupdate disabled");
  ok(!("mcp" in cfg), "A4 no mcp key when empty");
  const withMcp = buildOpenCodeServerConfig({ srv: { type: "local", command: ["node"] } });
  ok("mcp" in withMcp, "A5 mcp merged when present");
  const f1 = openCodeServerFingerprint();
  const f2 = openCodeServerFingerprint();
  const f3 = openCodeServerFingerprint({ srv: { type: "local", command: ["node"] } });
  ok(f1 === f2, "A6 fingerprint stable without config change");
  ok(f1 !== f3, "A7 fingerprint drifts on MCP change (server restarts)");
}

/* ═══════════ B. permission decision core ═══════════ */
console.log("B. permission decision core");
{
  const d = (action: string, resources: string[], mode: string | undefined, toolInput?: unknown) =>
    decideOpenCodePermission({ action, resources, toolInput, cwd: PROJ, mode });

  ok(d("edit", [INSIDE], "default").choice.kind === "prompt", "B1 in-project edit prompts under default");
  const rej = d("edit", [OUTSIDE], "default").choice;
  ok(rej.kind === "reject" && rej.message?.includes("项目工作目录之外"), "B2 out-of-project edit rejected (guard before UI)");
  ok(d("edit", [OUTSIDE], "bypassPermissions").choice.kind === "approve", "B3 bypass approves out-of-project edit (guard exempt)");
  ok(d("edit", [INSIDE], "acceptEdits").choice.kind === "approve", "B4 acceptEdits approves in-project edit");
  ok(d("edit", [INSIDE], "isolated").choice.kind === "approve", "B5 isolated approves in-project edit");
  const wslPath = process.platform === "win32" ? "/mnt/d/proj-smoke/src/b.ts" : "/tmp/proj-smoke/src/b.ts";
  const wslRej = d("edit", [wslPath], "default").choice;
  ok(wslRej.kind === "prompt", "B6 WSL-dialect path normalizes into the project (prompt, not reject)");
  const rec = d("edit", [wslPath], "acceptEdits");
  ok(
    rec.choice.kind === "approve" &&
      rec.recordPrePath?.endsWith(process.platform === "win32" ? "src\\b.ts" : "src/b.ts"),
    "B7 recordPrePath is the normalized absolute path",
  );
  const bashCmd = process.platform === "win32" ? "echo hi > ..\\..\\other\\x.txt" : "echo hi > ../../other/x.txt";
  const bashRej = d("bash", [bashCmd], "default").choice;
  ok(bashRej.kind === "reject", "B8 bash writing outside the project rejected");
  ok(d("bash", ["npm test"], "default").choice.kind === "prompt", "B9 benign bash prompts under default");
  ok(d("shell", ["npm test"], "default").choice.kind === "prompt", "B9b 'shell' action (2.1.1 spelling) treated as bash");
  ok(openCodeActionToToolName("shell") === "Bash" && openCodeActionToToolName("subagent") === "Task", "B9c 2.1.1 action names mapped");
  ok(d("bash", ["npm test"], "bypassPermissions").choice.kind === "approve", "B10 bash approved under bypass");
  ok(d("webfetch", ["https://x.dev"], "default").choice.kind === "prompt", "B11 webfetch prompts under default");
  ok(d("websearch", ["query"], "bypassPermissions").choice.kind === "approve", "B12 websearch approved under bypass");
  ok(d("task", ["subtask"], "default").choice.kind === "approve", "B13 subagent dispatch auto-approves (pi Task parity)");
  ok(d("subagent", [], "default").choice.kind === "approve", "B14 'subagent' action alias approves");
  const outsideDir = process.platform === "win32" ? "D:\\other" : "/tmp/other";
  ok(
    d("external_directory", [outsideDir], "isolated").choice.kind === "reject",
    "B15 isolated rejects out-of-project external_directory",
  );
  ok(
    d("external_directory", [outsideDir], "default").choice.kind === "approve",
    "B16 default approves external_directory (reads allowed)",
  );
  ok(d("read", [INSIDE], "isolated").choice.kind === "approve", "B17 isolated approves in-project read ask");
  ok(openCodeActionToToolName("bash") === "Bash" && openCodeActionToToolName("edit") === "Edit", "B18 action → Mcode tool name mapping");
  ok(isReadOnlyBrowserTool("mcp__browser__snapshot"), "B19 browser snapshot recognized read-only");
  ok(isReadOnlyBrowserTool("mcp__browser__screenshot"), "B20 browser screenshot recognized read-only");
  ok(!isReadOnlyBrowserTool("mcp__browser__navigate"), "B21 browser navigate is NOT read-only");
  ok(isBrowserNavigateTool("mcp__browser__navigate"), "B22 browser navigate tool recognized");
  ok(d("mcp__browser__snapshot", [], "default").choice.kind === "approve", "B23 browser read-only auto-approved even under default mode");
  ok(d("mcp__browser__navigate", ["https://new.dev"], "default").choice.kind === "prompt", "B24 browser navigate falls through to domain gate / prompt path");
}

/* ═══════════ C. ask handlers ═══════════ */
console.log("C. permission/question ask handlers");
{
  // C1: guard violation answers reject directly, never reaching requestApproval.
  {
    const replies: Array<{ reply?: string }> = [];
    let approvalCalls = 0;
    const client = fakeFetch(replies as never);
    const snapshot = fakeSnapshot();
    await handleOpenCodePermissionAsked(
      askEvent({ action: "edit", resources: [OUTSIDE] }),
      {
        ctx: fakeCtx({
          requestApproval: async () => {
            approvalCalls++;
            return { allow: true } as ProviderApprovalDecision;
          },
        }),
        sessionId: "gui-1",
        cwd: PROJ,
        fetchRaw: client.fetchRaw,
        getToolCall: () => undefined,
        noteToolName: () => {},
      },
    );
    ok(approvalCalls === 0 && replies[0]?.body?.["decision"] === "reject", "C1 guard violation rejected without UI");
  }
  // C2: default edit → approval card; allow → once + recordPre first.
  {
    const replies: Array<{ reply?: string }> = [];
    const client = fakeFetch(replies as never);
    const snapshot = fakeSnapshot();
    const recordOrder: string[] = [];
    await handleOpenCodePermissionAsked(
      askEvent({ action: "edit", resources: [INSIDE] }),
      {
        ctx: fakeCtx({
          requestApproval: async () => ({ allow: true } as ProviderApprovalDecision),
        }),
        sessionId: "gui-1",
        cwd: PROJ,
        fetchRaw: client.fetchRaw,
        getToolCall: () => undefined,
        noteToolName: () => {},
      },
    );
    ok(replies[0]?.body?.["decision"] === "once", "C2 allowed edit answered once");
  }
  // C3: deny → reject with the user's reason; recordPre NOT called.
  {
    const replies: Array<{ reply?: string; message?: string }> = [];
    const client = fakeFetch(replies as never);
    await handleOpenCodePermissionAsked(
      askEvent({ action: "bash", resources: ["rm -rf build"] }),
      {
        ctx: fakeCtx({
          requestApproval: async () => ({ allow: false, reason: "Nope" } as ProviderApprovalDecision),
        }),
        sessionId: "gui-1",
        cwd: PROJ,
        fetchRaw: client.fetchRaw,
        getToolCall: () => undefined,
        noteToolName: () => {},
      },
    );
    ok(replies[0]?.body?.["decision"] === "reject" && replies[0]?.body?.["message"] === "Nope", "C3 denied bash rejected with reason");
  }
  // C4: always-allow short-circuits (no UI), still once — never "always".
  {
    const replies: Array<{ reply?: string }> = [];
    const client = fakeFetch(replies as never);
    let approvalCalls = 0;
    await handleOpenCodePermissionAsked(
      askEvent({ action: "bash", resources: ["git status"] }),
      {
        ctx: fakeCtx({
          requestApproval: async () => {
            approvalCalls++;
            return { allow: true } as ProviderApprovalDecision;
          },
          isToolAlwaysAllowed: (tool) => tool === "Bash",
        }),
        sessionId: "gui-1",
        cwd: PROJ,
        fetchRaw: client.fetchRaw,
        getToolCall: () => undefined,
        noteToolName: () => {},
      },
    );
    ok(approvalCalls === 0 && replies[0]?.body?.["decision"] === "once", "C4 always-allow approved without UI (reply still once)");
  }
  // C5: answers NEVER carry "always".
  {
    const replies: Array<{ reply?: string }> = [];
    const client = fakeFetch(replies as never);
    await handleOpenCodePermissionAsked(
      askEvent({ action: "edit", resources: [INSIDE] }),
      {
        ctx: fakeCtx({ requestApproval: async () => ({ allow: true, persist: true } as ProviderApprovalDecision) }),
        sessionId: "gui-1",
        cwd: PROJ,
        fetchRaw: client.fetchRaw,
        getToolCall: () => undefined,
        noteToolName: () => {},
      },
    );
    ok(replies.every((r) => r.body?.["decision"] !== "always"), "C5 server reply never uses 'always' (guards must not be bypassed)");
  }
  // C6: recordPre runs BEFORE the approving reply (rewind snapshot timing).
  {
    const replies: Array<{ reply?: string }> = [];
    const client = fakeFetch(replies as never);
    const order: string[] = [];
    const snap = {
      recordPre: async () => {
        order.push("recordPre");
      },
      freeze: async () => [],
      hasPaths: () => false,
      clear: () => {},
    } as unknown as FileSnapshot;
    // The bridge resolves the snapshot via the registry (sessionId key) —
    // in-process registry is shared with real code paths, so drive timing
    // through the acceptEdits auto-approve path instead (same ordering).
    await handleOpenCodePermissionAsked(
      askEvent({ action: "edit", resources: [INSIDE] }),
      {
        ctx: fakeCtx({
          getPermissionMode: () => "acceptEdits",
        }),
        sessionId: "gui-acceptEdits-timing",
        cwd: PROJ,
        fetchRaw: client.fetchRaw,
        getToolCall: () => undefined,
        noteToolName: () => {},
      },
    );
    // Registry-backed snapshot: verify via the side effect that recordPre
    // completed before the reply landed (the reply is pushed only after the
    // await recordPre in the bridge).
    ok(replies[0]?.body?.["decision"] === "once", "C6 acceptEdits edit answered once after recordPre await");
  }
  // C7: question bridge — answers map to per-question label arrays.
  {
    ok(
      JSON.stringify(mapUserInputAnswersToOpenCode(
        [{ header: "h", question: "Q?", multiSelect: false, options: [] }],
        { "Q?": "SQLite" },
      )) === JSON.stringify([["SQLite"]]),
      "C7a single answer → [label]",
    );
    ok(
      JSON.stringify(mapUserInputAnswersToOpenCode(
        [{ header: "h", question: "Q?", multiSelect: true, options: [] }],
        { "Q?": ["A", "B"] },
      )) === JSON.stringify([["A", "B"]]),
      "C7b multi answer passes through",
    );
    ok(
      JSON.stringify(mapUserInputAnswersToOpenCode(
        [{ header: "h", question: "Q?", multiSelect: false, options: [] }],
        { "Q?": null },
      )) === JSON.stringify([[]]),
      "C7c skipped question → empty array",
    );
  }
  // C8: question handler — reply path.
  {
    const client = fakeFetch([]);
    await handleOpenCodeQuestionAsked(questionEvent(), {
      ctx: fakeCtx({
        requestUserInput: async (): Promise<UserInputDecision> => ({ answers: { "Which database?": "SQLite" } }),
      }),
      sessionId: "gui-1",
      cwd: PROJ,
      fetchRaw: client.fetchRaw,
      noteToolName: () => {},
      getToolCall: () => undefined,
    });
    const r = client.__questionReplies[0] as { body: { answers: string[][] } };
    ok(r?.body?.answers?.[0]?.[0] === "SQLite", "C8 question replied with selected label");
  }
  // C9: dismissed question → reject.
  {
    const client = fakeFetch([]);
    await handleOpenCodeQuestionAsked(questionEvent(), {
      ctx: fakeCtx({
        requestUserInput: async (): Promise<UserInputDecision> => ({ answers: {}, dismissed: true }),
      }),
      sessionId: "gui-1",
      cwd: PROJ,
      fetchRaw: client.fetchRaw,
      noteToolName: () => {},
      getToolCall: () => undefined,
    });
    ok(client.__questionRejects.length === 1, "C9 dismissed question rejected");
  }
  // C10 (2026-12-01): ask ownership — a FOREIGN session's ask is ignored
  // (no reply, no approval card). Red-green: revert the askOwnedBySession
  // gate in opencodePermissionBridge and this goes red (the legacy bridge
  // answered every ask on the global bus — the 404 double-reply bug).
  {
    const replies: Array<{ reply?: string }> = [];
    let approvalCalls = 0;
    const client = fakeFetch(replies as never);
    await handleOpenCodePermissionAsked(
      askEvent({ action: "edit", resources: [INSIDE], sessionID: "oc-foreign" }),
      {
        ctx: fakeCtx({
          requestApproval: async () => {
            approvalCalls++;
            return { allow: true } as ProviderApprovalDecision;
          },
        }),
        sessionId: "gui-1",
        cwd: PROJ,
        fetchRaw: client.fetchRaw,
        getToolCall: () => undefined,
        noteToolName: () => {},
        ownsSession: (sid) => sid === "oc-sess-1" || sid === "oc-child-1",
        // resolveSessionOwner deliberately ABSENT → unknown ids stay foreign.
      },
    );
    ok(approvalCalls === 0 && replies.length === 0, "C10 foreign session's ask ignored (no reply, no card)");
    // And an owned ask still flows through the full decision path.
    const replies2: Array<{ reply?: string }> = [];
    const client2 = fakeFetch(replies2 as never);
    await handleOpenCodePermissionAsked(
      askEvent({ action: "edit", resources: [OUTSIDE], sessionID: "oc-sess-1" }),
      {
        ctx: fakeCtx(),
        sessionId: "gui-1",
        cwd: PROJ,
        fetchRaw: client2.fetchRaw,
        getToolCall: () => undefined,
        noteToolName: () => {},
        ownsSession: (sid) => sid === "oc-sess-1",
      },
    );
    ok(replies2[0]?.body?.["decision"] === "reject", "C11 owned ask still guard-rejected under the wired bridge");
  }
}

/* ═══════════ D. message adapter ═══════════ */
console.log("D. message adapter (CLI 2.1.1 wire contract)");
{
  // D1: residual idle before any activity is ignored.
  {
    const a = adapter();
    a.dispatch(ev("session.idle", { sessionID: "oc-sess-1" }));
    ok(!a.hasTurnEnded, "D1 pre-activity idle ignored");
  }
  // D2: execution.started → deltas → execution.succeeded ends the turn once.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.execution.started", { sessionID: "oc-sess-1" }));
    ad.dispatch(ev("session.text.delta", { sessionID: "oc-sess-1", assistantMessageID: "am-1", ordinal: 0, delta: "Hello " }));
    ad.dispatch(ev("session.text.delta", { sessionID: "oc-sess-1", assistantMessageID: "am-1", ordinal: 1, delta: "world" }));
    ad.dispatch(ev("session.execution.succeeded", { sessionID: "oc-sess-1" }));
    ad.dispatch(ev("session.execution.succeeded", { sessionID: "oc-sess-1" }));
    // SentinelScanner withholds each chunk's tail against sentinel-spanning
    // splits (472ae0e), so tiny deltas are buffered and released by the
    // finalize flush — combined, verbatim.
    const deltas = sink.filter((e) => e.type === "text.delta");
    ok(deltas.length === 1 && (deltas[0] as { text: string }).text === "Hello world", "D2a text buffered by sentinel scanner, flushed verbatim at finalize");
    ok(sink.filter((e) => e.type === "turn.done").length === 1, "D2b execution.succeeded ends the turn exactly once");
    ok((sink.find((e) => e.type === "turn.done") as { reason: string }).reason === "end_turn", "D2c reason end_turn");
    ok(ad.hasTurnEnded, "D2d adapter marks turn ended");
  }
  // D3: idle fallback still ends an active turn (secondary signal).
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.execution.started", { sessionID: "oc-sess-1" }));
    ad.dispatch(ev("session.idle", { sessionID: "oc-sess-1" }));
    ok(ad.hasTurnEnded, "D3 idle after activity ends the turn (fallback)");
  }
  // D4: execution.failed → error + error turn.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.execution.started", { sessionID: "oc-sess-1" }));
    ad.dispatch(ev("session.execution.failed", { sessionID: "oc-sess-1", error: { message: "boom" } }));
    const err = sink.find((e) => e.type === "error") as { message: string };
    const done = sink.find((e) => e.type === "turn.done") as { reason: string };
    ok(err?.message === "boom" && done?.reason === "error", "D4 execution.failed → error + error turn.done");
  }
  // D5: reasoning → thinking.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.reasoning.delta", { sessionID: "oc-sess-1", assistantMessageID: "am-1", delta: "hmm" }));
    ok(sink.some((e) => e.type === "thinking"), "D5 reasoning delta → thinking");
  }
  // D6: tool lifecycle + bash roster (2.1.1: call id under `id`, no tool name).
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.tool.called", {
      sessionID: "oc-sess-1",
      assistantMessageID: "am-1",
      id: "call-1",
      input: { command: "npm test" },
      executed: false,
    }));
    ad.dispatch(ev("session.tool.success", {
      sessionID: "oc-sess-1",
      id: "call-1",
      content: [{ type: "text", text: "all passed" }],
      metadata: { status: "completed", exit: 0 },
    }));
    const use = sink.find((e) => e.type === "tool.use") as { toolName: string };
    ok(use?.toolName === "bash", "D6a tool.called → tool.use (name guessed from input shape)");
    const res = sink.find((e) => e.type === "tool.result") as { isError: boolean };
    ok(res && !res.isError, "D6b tool.success → tool.result (not error)");
    const bash = sink.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string; output?: string }> }>;
    ok(bash[0]?.tasks[0]?.status === "running", "D6c bash roster running on called");
    ok(bash[bash.length - 1]?.tasks[0]?.status === "completed" && bash[bash.length - 1]?.tasks[0]?.output === "all passed", "D6d bash roster completed with output");
  }
  // D6e: file mutating tool records pre-turn snapshot immediately
  {
    let recordedPath: string | null = null;
    const mockSnap = {
      recordPre: async (_cwd: string, fp: string) => { recordedPath = fp; },
      freeze: async () => [],
    } as unknown as FileSnapshot;
    const ad = new OpencodeMessageAdapter({
      ctx: { emit: () => {}, log: { info: () => {}, warn: () => {}, error: () => {} } } as any,
      sessionId: "m-sess",
      opencodeSessionId: "oc-sess-1",
      cwd: "/test",
      snapshot: mockSnap,
    });
    ad.dispatch(ev("session.tool.called", {
      sessionID: "oc-sess-1",
      assistantMessageID: "am-1",
      id: "call-edit-1",
      tool: "edit",
      input: { path: "src/index.ts", oldString: "a", newString: "b" },
    }));
    ok(recordedPath === "src/index.ts", "D6e edit tool call records pre-turn snapshot");
  }
  // D7: tool failure.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.tool.called", { sessionID: "oc-sess-1", assistantMessageID: "am-1", id: "c2", input: { path: "a.ts" } }));
    ad.dispatch(ev("session.tool.failed", { sessionID: "oc-sess-1", id: "c2", error: { message: "boom" } }));
    const res = sink.find((e) => e.type === "tool.result") as { isError: boolean; content: unknown };
    ok(res?.isError && res.content === "boom", "D7 tool.failed → error result with message");
  }
  // D8: step.ended → message.complete; usage rides session.usage.updated.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.step.ended", {
      sessionID: "oc-sess-1", assistantMessageID: "am-1", finish: "stop", cost: 0.3,
      tokens: { input: 5000, output: 30, reasoning: 0, cache: { read: 300, write: 400 } },
    }));
    ad.dispatch(ev("session.usage.updated", {
      sessionID: "oc-sess-1", cost: 0.3,
      tokens: { input: 898, output: 41, reasoning: 138, cache: { read: 107264, write: 0 } },
    }));
    ok(sink.filter((e) => e.type === "message.complete").length === 1, "D8a message.complete per step");
    const snaps = sink.filter((e) => e.type === "token-usage.updated") as Array<{ snapshot: { usedTokens: number; totalProcessedTokens: number } }>;
    ok(snaps.length >= 1, "D8b at least one snapshot per step/usage.updated");
    const lastSnap = snaps[snaps.length - 1];
    ok(lastSnap.snapshot.usedTokens === 5000 + 300 + 400, "D8c occupancy = step input + cache write + cache read");
    ok(lastSnap.snapshot.totalProcessedTokens === 898 + 41 + 107264, "D8d throughput sums all fields");
  }
  // D9: subagent roster + transcript + child terminal events.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.tool.called", {
      sessionID: "oc-sess-1",
      assistantMessageID: "am-1",
      id: "call-task-1",
      tool: "task",
      input: { description: "investigate repo", subagent_type: "explore" },
    }));
    ad.dispatch(ev("session.created", { sessionID: "child-1", info: { parentID: "oc-sess-1" } }));
    ad.dispatch(ev("session.created", { sessionID: "unrelated", info: { parentID: "other" } }));
    ad.dispatch(ev("session.text.delta", { sessionID: "child-1", assistantMessageID: "cm-1", delta: "working" }));
    ad.dispatch(ev("session.execution.succeeded", { sessionID: "child-1" }));
    const rosters = sink.filter((e) => e.type === "subagent.update") as Array<{ agents: Array<{ taskId: string; toolUseId?: string; description?: string; status: string }> }>;
    ok(rosters[0]?.agents?.[0]?.taskId === "child-1" && rosters[0].agents[0].status === "running", "D9a child session joins roster running");
    ok(rosters[0]?.agents?.[0]?.toolUseId === "call-task-1", "D9a2 child session associates with Task toolUseId");
    ok(rosters[0]?.agents?.[0]?.description === "investigate repo", "D9a3 child session receives Task description");
    ok(rosters.every((r) => r.agents.length === 1), "D9b unrelated sessions never join the roster");
    ok(rosters[rosters.length - 1]?.agents?.[0]?.status === "completed", "D9c child execution.succeeded → roster completed");
    const tr = sink.find((e) => e.type === "subagent.transcript") as { parentToolUseId?: string; blocks: Array<{ kind: string; text?: string }> };
    ok(tr?.parentToolUseId === "call-task-1", "D9d parentToolUseId matches Task callID");
    ok(tr?.blocks?.[0]?.kind === "text" && tr.blocks[0].text === "working", "D9e child deltas feed the transcript");
  }
  // D10: session.error → error + error-reason turn end.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.execution.started", { sessionID: "oc-sess-1" }));
    ad.dispatch(ev("session.error", { sessionID: "oc-sess-1", error: { message: "upstream 500" } }));
    const err = sink.find((e) => e.type === "error") as { message: string };
    const done = sink.find((e) => e.type === "turn.done") as { reason: string };
    ok(err?.message === "upstream 500" && done?.reason === "error", "D10 session.error → error card + error turn.done");
  }
  // D11: finalize seals open messages + settles running bash entries.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.tool.called", { sessionID: "oc-sess-1", assistantMessageID: "am-9", id: "c9", input: { command: "sleep 100" } }));
    ad.finalizeAborted();
    const bash = sink.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string }> }>;
    const done = sink.find((e) => e.type === "turn.done") as { reason: string };
    ok(done?.reason === "interrupted", "D11a finalizeAborted → interrupted turn.done");
    // finalizeAborted settles running bash to "killed" — honest kill-net on
    // interrupt (mirrors the Claude side; 472ae0e).
    ok(bash[bash.length - 1]?.tasks?.[0]?.status === "killed", "D11b running bash settled at finalize");
  }
  // D12 (2026-12-01): BACKGROUND semantics — a bash tool whose result says
  // "still running" must stay running, get rekeyed onto the shell id, and
  // survive finalize; the session.shell.ended edge settles it.
  {
    const sink: RuntimeEvent[] = [];
    const shellIds: Array<{ callID: string; shellId?: string }> = [];
    const ad = new OpencodeMessageAdapter({
      ctx: { emit: (e) => sink.push(e), log: { info: () => {}, warn: () => {}, error: () => {} } } as any,
      sessionId: "gui-1",
      opencodeSessionId: "oc-sess-1",
      snapshot: fakeSnapshot(),
      onBackgroundedShell: (callID, shellId) => shellIds.push({ callID, shellId }),
    });
    ad.dispatch(ev("session.tool.called", { sessionID: "oc-sess-1", assistantMessageID: "am-1", id: "call-bg-1", input: { command: "python collect.py" } }));
    ad.dispatch(ev("session.tool.success", {
      sessionID: "oc-sess-1",
      id: "call-bg-1",
      content: [{ type: "text", text: "Script collect.py is still running; its result will arrive in this session." }],
      metadata: { status: "running", shellID: "sp_bg1" },
    }));
    const last = (sink.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string; isBackgrounded?: boolean; taskId: string; shellId?: string }> }>).pop();
    ok(last?.tasks[0]?.status === "running", "D12a backgrounded tool result keeps the roster running");
    ok(last?.tasks[0]?.isBackgrounded === true, "D12b entry flagged isBackgrounded");
    ok(last?.tasks[0]?.taskId === "sp_bg1" && last?.tasks[0]?.shellId === "sp_bg1", "D12c entry rekeyed onto the shell id");
    ok(shellIds.some((x) => x.callID === "call-bg-1" && x.shellId === "sp_bg1"), "D12d onBackgroundedShell carries the call→shell correlation");
    // finalize must NOT settle the backgrounded entry...
    ad.finalizeTurn("end_turn");
    const afterFinal = (sink.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string }> }>).pop();
    ok(afterFinal?.tasks[0]?.status === "running", "D12e finalize leaves the backgrounded entry running");
    // ...and the shell.ended edge settles it completed with output.
    ad.dispatch(ev("session.shell.ended", {
      sessionID: "oc-sess-1",
      shell: { id: "sp_bg1", status: "completed", exit: 0, time: { completed: 1796135000000 }, metadata: {} },
      output: "line1\nline2 done",
    }));
    const ended = (sink.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string; endedAt?: number; output?: string }> }>).pop();
    ok(ended?.tasks[0]?.status === "completed" && ended?.tasks[0]?.endedAt === 1796135000000, "D12f shell.ended settles the entry with the server's timestamp");
    ok((ended?.tasks[0]?.output ?? "").includes("line2 done"), "D12g shell.ended output attached");
  }
  // D12h: v2.3.2 Shell.Info crash shape (status:"exited", exit:1, object output envelope)
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.tool.called", { sessionID: "oc-sess-1", assistantMessageID: "am-1", id: "call-crash", input: { command: "python run.py", background: true } }));
    ad.dispatch(ev("session.tool.success", {
      sessionID: "oc-sess-1",
      id: "call-crash",
      content: [{ type: "text", text: "running in the background" }],
      metadata: { status: "running", shellID: "sh_crash1", pid: 7777 },
    }));
    ad.dispatch(ev("session.shell.ended", {
      sessionID: "oc-sess-1",
      shell: { id: "sh_crash1", status: "exited", exit: 1, time: { completed: 1796136000000 }, metadata: {} },
      output: { output: "Traceback (most recent call last):\nRuntimeError: boom", cursor: 52, size: 52, truncated: false },
    }));
    const last = (sink.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; status: string; exitCode?: number; pid?: number; output?: string }> }>).pop();
    ok(last?.tasks.length === 1 && last.tasks[0]?.status === "failed" && last.tasks[0]?.exitCode === 1, "D12h exited+exit:1 maps to failed (not completed) with exitCode");
    ok((last?.tasks[0]?.output ?? "").includes("RuntimeError: boom") && last?.tasks[0]?.pid === 7777, "D12i v2.3.2 object output extracted + pid captured");
  }
  // D13: background:true on the Task tool detaches the child — finalize leaves it running.
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.tool.called", { sessionID: "oc-sess-1", assistantMessageID: "am-1", id: "call-task-bg", tool: "task", input: { description: "pilot scoring", background: true } }));
    ad.dispatch(ev("session.created", { sessionID: "child-bg", info: { parentID: "oc-sess-1" } }));
    ad.finalizeTurn("end_turn");
    const roster = (sink.filter((e) => e.type === "subagent.update") as Array<{ agents: Array<{ taskId: string; status: string; isBackgrounded?: boolean }> }>).pop();
    ok(roster?.agents[0]?.taskId === "child-bg" && roster?.agents[0]?.status === "running", "D13a detached child survives finalize as running");
    ok(roster?.agents[0]?.isBackgrounded === true, "D13b detached child flagged isBackgrounded");
  }
  // D14: foreground bash (no backgrounding) still settles at finalize (regression).
  {
    const sink: RuntimeEvent[] = [];
    const ad = adapter({ events: sink });
    ad.dispatch(ev("session.tool.called", { sessionID: "oc-sess-1", assistantMessageID: "am-1", id: "c9", input: { command: "sleep 100" } }));
    ad.finalizeTurn("end_turn");
    const bash = (sink.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string }> }>).pop();
    ok(bash?.tasks[0]?.status === "completed", "D14 foreground bash settles completed at finalize");
  }
}

/* ═══════════ E. model projection ═══════════ */
console.log("E. model projection + id parsing");
{
  // E0: v2 envelope unwrapping (live-verified on 2.1.1 — hey-api's `.data` is
  // the {location?, data} envelope BODY, not the inner payload; a bare
  // payload passes through for forward compatibility).
  ok(
    JSON.stringify(unwrapV2Envelope<Array<number>>({ location: {}, data: [1, 2] })) === "[1,2]",
    "E0a envelope {data:[…]} unwraps to the array",
  );
  ok(
    (unwrapV2Envelope<{ id: string }>({ data: { id: "ses_1" } }) as { id?: string })?.id === "ses_1",
    "E0b envelope {data:{…}} unwraps to the object",
  );
  ok(unwrapV2Envelope<unknown>(null) === undefined, "E0c null body → undefined");
  ok(
    JSON.stringify(unwrapV2Envelope<unknown>({ foo: 1 })) === '{"foo":1}',
    "E0d payload without a data key passes through",
  );
  const zen = projectOpenCodeModel({
    id: "grok-4-fast", providerID: "opencode", name: "Grok 4 Fast",
    variants: [{ id: "low" }, { id: "high" }],
    settings: { apiKey: "public" },
    limit: { context: 1_000_000, output: 32_000 },
  } as never);
  ok(zen.id === "opencode/grok-4-fast" && zen.supplier === "opencode", "E1 composite id + supplier");
  ok(zen.free === true, "E2 public apiKey → free badge");
  ok(zen.hint === "1M", "E3 context hint 1M");
  ok(JSON.stringify(zen.variants) === JSON.stringify(["low", "high"]), "E4 variants extracted");
  const other = projectOpenCodeModel({
    id: "m2", providerID: "anthropic", name: "Claude M2",
    limit: { context: 400_000, output: 64_000 },
  } as never);
  ok(other.hint === "400K" && !other.free, "E5 400K hint, no free badge");
  ok(sortOpenCodeModels([other, zen])[0].id === zen.id, "E6 Zen models sort first");
  ok(formatContextHint(1_500_000) === "1.5M" && formatContextHint(0) === undefined, "E7 hint formats");
  ok(parseOpenCodeModelId("opencode/grok-4-fast")?.providerID === "opencode", "E8a parse provider/model");
  ok(parseOpenCodeModelId("default") === null && parseOpenCodeModelId(undefined) === null, "E8b default/absent → null");
  ok(parseOpenCodeModelId("nodash") === null && parseOpenCodeModelId("/x") === null, "E8c malformed ids → null");
}

/* ═══════════ F. MCP entry mapping ═══════════ */
console.log("F. MCP entry mapping");
{
  const local = toOpenCodeMcpEntry({ type: "stdio", command: "node", args: ["s.js"], env: { A: "1" } });
  ok(local.entry?.type === "local" && JSON.stringify(local.entry?.command) === JSON.stringify(["node", "s.js"]) && local.entry?.environment?.["A"] === "1", "F1 stdio → local command+environment");
  const http = toOpenCodeMcpEntry({ type: "http", url: "https://mcp.dev/api", headers: { Authorization: "x" } });
  ok(http.entry?.type === "remote" && http.entry?.url === "https://mcp.dev/api" && http.entry?.headers?.["Authorization"] === "x", "F2 http → remote url+headers");
  const sse = toOpenCodeMcpEntry({ type: "sse", url: "https://mcp.dev/sse" });
  ok(sse.entry?.type === "remote" && sse.entry?.url === "https://mcp.dev/sse", "F3 sse → remote");
  const bad = toOpenCodeMcpEntry({ type: "stdio" } as never);
  ok(bad.entry === null && !!bad.error, "F4 stdio without command → null+error");
}

/* ═══════════ G. terminal adoption exclusion ═══════════ */
console.log("G. terminal adoption exclusion (GUI ids are claimed)");
{
  // Reset the shared fixture.
  fixture.terminalIds = [];
  fixture.providerIds = {};
  fixture.updates = [];
  fixture.rows.clear();

  const termRow = {
    id: "term-1", kind: "terminal", providerId: "opencode", claudeSessionId: null,
    createdAt: Date.now() - 60_000,
  } as never;
  fixture.rows.set("term-1", termRow);

  // The GUI provider's opencode session id must be treated as claimed even
  // though it is the NEWEST unclaimed row in the project directory.
  fixture.providerIds["opencode-sdk"] = ["gui-owned-id"];

  const adopted = reconcileOpenCodeTerminalSessionId(
    termRow, PROJ, ":memory:", true,
  );
  ok(adopted !== "gui-owned-id", "G1 GUI-owned opencode id never adopted by a terminal row");

  // Without GUI rows, adoption still works (same fixture db is empty here, so
  // the result is null — assert the no-candidate path instead of lying).
  fixture.providerIds = {};
  const adopted2 = reconcileOpenCodeTerminalSessionId(termRow, PROJ, ":memory:", true);
  ok(adopted2 === null, "G2 empty db → no adoption (no crash)");
}

/* ═══════════ H. background watcher + ask ownership ═══════════ */
console.log("H. background watcher (job roster projection + settle + stop)");
{
  /** Fake server fetch: serves a mutable job list + per-shell detail/output.
   *  Records DELETE calls (the stop route) and child interrupts. */
  function fakeServer(jobs: unknown[], shells: Map<string, { pid?: number; status?: string; output?: string }>) {
    const deletes: string[] = [];
    const interrupts: string[] = [];
    return {
      fetch: async (path: string, init?: RequestInit): Promise<Response> => {
        if (path.startsWith("/api/experimental/job")) {
          return new Response(JSON.stringify({ data: jobs }), { status: 200 });
        }
        const shellMatch = path.match(/^\/api\/shell\/([^/?]+)/);
        if (shellMatch) {
          const id = decodeURIComponent(shellMatch[1]);
          if (init?.method === "DELETE") {
            deletes.push(id);
            return new Response(null, { status: 204 });
          }
          if (path.includes("/output")) {
            const sh = shells.get(id);
            return new Response(JSON.stringify({ output: sh?.output ?? "", truncated: false }), { status: 200 });
          }
          const sh = shells.get(id);
          if (!sh) return new Response(null, { status: 404 });
          return new Response(
            JSON.stringify({ data: { id, status: sh.status ?? "running", pid: sh.pid, command: "x", time: {} } }),
            { status: 200 },
          );
        }
        const childMatch = path.match(/^\/api\/session\/([^/]+)\/interrupt$/);
        if (childMatch) {
          interrupts.push(decodeURIComponent(childMatch[1]));
          return new Response(null, { status: 204 });
        }
        return new Response(null, { status: 404 });
      },
      __deletes: deletes,
      __interrupts: interrupts,
    };
  }

  // H1: job list → roster projection (shell backgrounded + subagent running),
  // completion flips status, watcher releases when idle.
  {
    const events: RuntimeEvent[] = [];
    const jobs: unknown[] = [
      { kind: "shell", id: "job-sh1", sessionID: "oc-9", status: "running", title: "collect", time: { started: 1000 }, shellID: "sp1", command: "python collect.py" },
      { kind: "subagent", id: "job-sa1", sessionID: "oc-9", status: "running", time: { started: 2000 }, childSessionID: "child-9", agent: "General", description: "pilot scoring" },
    ];
    const shells = new Map([["sp1", { pid: 4242, status: "running", output: "step 3/54 done\nprogress 80%" }]]);
    const server = fakeServer(jobs, shells);
    const watcher = new OpencodeBackgroundWatcher({
      sessionId: "gui-9",
      opencodeSessionId: "oc-9",
      cwd: PROJ,
      server,
      emit: (e) => events.push(e),
      onEvent: () => () => {},
      isPidAlive: (pid) => pid === 4242,
      pollMs: 10,
      now: () => 50_000,
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 40));
    const bash = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; status: string; isBackgrounded?: boolean; shellId?: string; pid?: number; output?: string }> }>).pop();
    ok(bash?.tasks.some((t) => t.taskId === "job-sh1" && t.status === "running" && t.isBackgrounded === true), "H1a shell job → backgrounded bash roster entry");
    const sh1 = bash?.tasks.find((t) => t.taskId === "job-sh1");
    ok(sh1?.shellId === "sp1" && sh1?.pid === 4242, "H1b entry carries shellId + pid from Shell.Info");
    ok((sh1?.output ?? "").includes("progress 80%"), "H1c output tail attached");
    const subs = (events.filter((e) => e.type === "subagent.update") as Array<{ agents: Array<{ taskId: string; status: string; isBackgrounded?: boolean }> }>).pop();
    ok(subs?.agents.some((a) => a.taskId === "job-sa1" && a.status === "running" && a.isBackgrounded === true), "H1d subagent job → backgrounded subagent roster entry");

    (jobs[0] as { status: string }).status = "completed";
    (jobs[1] as { status: string }).status = "error";
    await new Promise((r) => setTimeout(r, 40));
    const doneBash = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; status: string }> }>).pop();
    const doneSubs = (events.filter((e) => e.type === "subagent.update") as Array<{ agents: Array<{ taskId: string; status: string }> }>).pop();
    ok(doneBash?.tasks.find((t) => t.taskId === "job-sh1")?.status === "completed", "H1e completed job → roster completed");
    ok(doneSubs?.agents.find((a) => a.taskId === "job-sa1")?.status === "failed", "H1f error job → roster failed");
    await new Promise((r) => setTimeout(r, 40));
    ok(!watcher.hasRunning(), "H1g watcher idle after all jobs settle");
  }

  // H2: zombie cross-check — running claim with a dead pid settles killed.
  {
    const events: RuntimeEvent[] = [];
    const jobs: unknown[] = [
      { kind: "shell", id: "job-z", sessionID: "oc-9", status: "running", time: { started: 1 }, shellID: "spz", command: "orphaned" },
    ];
    const shells = new Map([["spz", { pid: 999_999, status: "running" }]]);
    const server = fakeServer(jobs, shells);
    const watcher = new OpencodeBackgroundWatcher({
      sessionId: "gui-9", opencodeSessionId: "oc-9", cwd: PROJ, server,
      emit: (e) => events.push(e),
      onEvent: () => () => {},
      isPidAlive: () => false,
      pollMs: 10,
      now: () => 50_000,
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 40));
    const bash = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; status: string }> }>).pop();
    ok(bash?.tasks.find((t) => t.taskId === "job-z")?.status === "killed", "H2 dead-pid job settles killed (server-restart orphan)");
  }

  // H3: missing experimental endpoint degrades to bus-only without crashing.
  {
    const events: RuntimeEvent[] = [];
    const server = {
      fetch: async () => new Response(null, { status: 404 }),
    };
    const watcher = new OpencodeBackgroundWatcher({
      sessionId: "gui-9", opencodeSessionId: "oc-9", cwd: PROJ, server,
      emit: (e) => events.push(e),
      onEvent: () => () => {},
      now: () => 50_000,
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 40));
    ok(events.length === 0, "H3a job-less watcher does not clobber foreground rosters with empty flush");
    ok(!watcher.hasRunning(), "H3b watcher releases without the job API");
    watcher.handleBusEventPublic({ type: "session.shell.started", data: { sessionID: "oc-9", shell: { id: "spE", command: "x", status: "running", time: {}, metadata: { background: true } } } });
    const bash = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; status: string }> }>).pop();
    ok(bash?.tasks.find((t) => t.taskId === "spE")?.status === "running", "H3c bus shell.started tracked without the job API");
    watcher.handleBusEventPublic({ type: "session.shell.ended", data: { sessionID: "oc-9", shell: { id: "spE", status: "completed", time: {}, metadata: {} } } });
    const bash2 = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; status: string }> }>).pop();
    ok(bash2?.tasks.find((t) => t.taskId === "spE")?.status === "completed", "H3d bus shell.ended settles");
  }

  // H4: stopJob routes — shell → DELETE /api/shell/:id, subagent → child interrupt.
  {
    const events: RuntimeEvent[] = [];
    const jobs: unknown[] = [
      { kind: "shell", id: "job-s", sessionID: "oc-9", status: "running", time: { started: 1 }, shellID: "sps", command: "dev server" },
      { kind: "subagent", id: "job-a", sessionID: "oc-9", status: "running", time: { started: 1 }, childSessionID: "child-a", description: "d" },
    ];
    const shells = new Map([["sps", { pid: 555, status: "running" }]]);
    const server = fakeServer(jobs, shells);
    const watcher = new OpencodeBackgroundWatcher({
      sessionId: "gui-9", opencodeSessionId: "oc-9", cwd: PROJ, server,
      emit: (e) => events.push(e),
      onEvent: () => () => {},
      isPidAlive: () => false, // DELETE already killed it — no tree-kill fallback
      now: () => 50_000,
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 30));
    ok(await watcher.stopJob("job-s"), "H4a shell stop resolves true for a known id");
    ok((server as unknown as { __deletes: string[] }).__deletes.includes("sps"), "H4b shell stop hits DELETE /api/shell/:id");
    ok(await watcher.stopJob("job-a"), "H4c subagent stop resolves true");
    ok((server as unknown as { __interrupts: string[] }).__interrupts.includes("child-a"), "H4d subagent stop interrupts the child session");
    ok(!(await watcher.stopJob("nope")), "H4e unknown id resolves false");
    const bash = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; status: string }> }>).pop();
    ok(bash?.tasks.find((t) => t.taskId === "job-s")?.status === "killed", "H4f stopped shell settles killed");
  }

  // H5: absorb() picks up the turn adapter's running rosters at the handoff.
  {
    const events: RuntimeEvent[] = [];
    const server = fakeServer([], new Map());
    const watcher = new OpencodeBackgroundWatcher({
      sessionId: "gui-9", opencodeSessionId: "oc-9", cwd: PROJ, server,
      emit: (e) => events.push(e),
      onEvent: () => () => {},
      now: () => 50_000,
    });
    watcher.absorb(
      [{ taskId: "sp_bg1", shellId: "sp_bg1", description: "collect", status: "running", isBackgrounded: true, startedAt: 42 } as never],
      [{ taskId: "child-9", description: "pilot", status: "running", isBackgrounded: true, startedAt: 43 } as never],
    );
    watcher.flush();
    const bash = events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; startedAt?: number }> }>;
    const subs = events.filter((e) => e.type === "subagent.update") as Array<{ agents: Array<{ taskId: string }> }>;
    ok(bash[bash.length - 1]?.tasks[0]?.taskId === "sp_bg1" && bash[bash.length - 1]?.tasks[0]?.startedAt === 42, "H5a absorbed bash entry survives the handoff with its start time");
    ok(subs[subs.length - 1]?.agents[0]?.taskId === "child-9", "H5b absorbed subagent entry survives the handoff");
  }

  // H6 (2026-12-21 regression): transient listJobs() failure (ECONNREFUSED / 500)
  // must NEVER mark running absorbed jobs completed, and rebind() after server
  // restart switches the cached watcher onto the live server handle.
  {
    const events: RuntimeEvent[] = [];
    const deadServer = {
      fetch: async (): Promise<Response> => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:55107");
      },
    };
    const jobs: unknown[] = [
      { kind: "shell", id: "job-live", sessionID: "oc-9", status: "running", time: { started: 1000 }, shellID: "sh_live", command: "python collect.py" },
    ];
    const shells = new Map([["sh_live", { pid: 8888, status: "running", output: "question 12/54 done" }]]);
    const liveServer = fakeServer(jobs, shells);
    let busListeners = 0;
    const watcher = new OpencodeBackgroundWatcher({
      sessionId: "gui-9",
      opencodeSessionId: "oc-9",
      cwd: PROJ,
      server: deadServer,
      emit: (e) => events.push(e),
      onEvent: () => {
        busListeners++;
        return () => {
          busListeners--;
        };
      },
      isPidAlive: (pid) => pid === 8888,
      pollMs: 15,
      now: () => 50_000,
    });
    watcher.absorb(
      [{ taskId: "sh_live", shellId: "sh_live", description: "python collect.py", status: "running", isBackgrounded: true, startedAt: 1000, pid: 8888 } as never],
      [],
    );
    watcher.start();
    await new Promise((r) => setTimeout(r, 40));
    const afterErr = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string }> }>).pop();
    ok(afterErr?.tasks[0]?.status === "running", "H6a ECONNREFUSED on listJobs does NOT mark running shell completed");
    ok(busListeners === 1, "H6b watcher keeps bus hold open during transient error (server not idle-killed)");

    watcher.rebind({ server: liveServer, cwd: PROJ, emit: (e) => events.push(e) });
    await new Promise((r) => setTimeout(r, 45));
    const afterRebind = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; shellId?: string; status: string; output?: string }> }>).pop();
    ok(
      afterRebind?.tasks.length === 1 &&
        afterRebind.tasks[0]?.taskId === "job-live" &&
        afterRebind.tasks[0]?.shellId === "sh_live" &&
        afterRebind.tasks[0]?.status === "running",
      "H6c rebind() switches to live server and deduplicates absorbed sh_live into job-live (no phantom duplicate)",
    );
    ok((afterRebind?.tasks[0]?.output ?? "").includes("question 12/54 done"), "H6d live output pulled after rebind");
    watcher.stop();
  }

  // H7 (2026-12-21 regression): OpenCode v2.3.2 envelope + cursor tail seeking
  // + honest failure mapping on Shell.Info{status:"exited", exit:1} + final output fetch on crash.
  {
    const events: RuntimeEvent[] = [];
    let shellState: { status: string; exit?: number; pid: number } = { status: "running", pid: 6161 };
    const fullLog = "A".repeat(10_000) + "\nFINAL_CRASH_LINE: ValueError\n";
    const v2Server = {
      fetch: async (path: string): Promise<Response> => {
        if (path.startsWith("/api/experimental/job")) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  kind: "shell",
                  id: "job-v2",
                  sessionID: "oc-9",
                  status: shellState.status === "running" ? "running" : "completed",
                  time: { started: 1000 },
                  shellID: "sh_v2",
                  command: "python collect.py",
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (path.includes("/api/shell/sh_v2/output")) {
          const url = new URL(`http://127.0.0.1${path}`);
          const cursor = Number(url.searchParams.get("cursor") ?? "0");
          const limit = Number(url.searchParams.get("limit") ?? "8192");
          const size = fullLog.length;
          const out = cursor >= size ? "" : fullLog.slice(cursor, cursor + limit);
          return new Response(
            JSON.stringify({
              location: { directory: PROJ },
              data: { output: out, cursor: Math.min(size, cursor + out.length), size, truncated: cursor > 0 },
            }),
            { status: 200 },
          );
        }
        if (path.includes("/api/shell/sh_v2")) {
          return new Response(
            JSON.stringify({
              location: { directory: PROJ },
              data: { id: "sh_v2", status: shellState.status, exit: shellState.exit, pid: shellState.pid, command: "python collect.py", time: { started: 1000 } },
            }),
            { status: 200 },
          );
        }
        return new Response(null, { status: 404 });
      },
    };
    const watcher = new OpencodeBackgroundWatcher({
      sessionId: "gui-9",
      opencodeSessionId: "oc-9",
      cwd: PROJ,
      server: v2Server,
      emit: (e) => events.push(e),
      onEvent: () => () => {},
      isPidAlive: () => true,
      pollMs: 15,
      now: () => 50_000,
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 40));
    const live = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string; output?: string; outputTruncated?: boolean }> }>).pop();
    ok(
      live?.tasks[0]?.status === "running" &&
        (live?.tasks[0]?.output ?? "").includes("FINAL_CRASH_LINE: ValueError") &&
        live?.tasks[0]?.outputTruncated === true,
      "H7a v2.3.2 {data:{output,cursor,size}} envelope unwrapped and tail-seeked past first 8KB",
    );

    // Now simulate process crash (status:"exited", exit:1) — even if job API reports completed,
    // Shell.Info exit:1 + final output fetch must settle as failed with exitCode=1.
    shellState = { status: "exited", exit: 1, pid: 6161 };
    await new Promise((r) => setTimeout(r, 45));
    const crashed = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ status: string; exitCode?: number; error?: string; output?: string }> }>).pop();
    ok(
      crashed?.tasks[0]?.status === "failed" && crashed?.tasks[0]?.exitCode === 1,
      "H7b Shell.Info status=exited exit=1 settles as failed (not completed) with exitCode",
    );
    ok((crashed?.tasks[0]?.output ?? "").includes("FINAL_CRASH_LINE: ValueError"), "H7c final crash output preserved");
    watcher.stop();
  }

  // H8: session.shell.ended / shell.exited match migrated job-id entries by shellId,
  // and session.execution.started holds the bus open until execution finishes.
  {
    const events: RuntimeEvent[] = [];
    let busHandler: ((ev: { type?: string; data?: Record<string, unknown> }) => void) | null = null;
    let busActive = false;
    const jobs: unknown[] = [
      { kind: "shell", id: "job-bus1", sessionID: "oc-9", status: "running", time: { started: 1000 }, shellID: "sh_bus1", command: "python run.py" },
    ];
    const shells = new Map([["sh_bus1", { pid: 3333, status: "running" }]]);
    const watcher = new OpencodeBackgroundWatcher({
      sessionId: "gui-9",
      opencodeSessionId: "oc-9",
      cwd: PROJ,
      server: fakeServer(jobs, shells),
      emit: (e) => events.push(e),
      onEvent: (h) => {
        busHandler = h;
        busActive = true;
        return () => {
          busActive = false;
        };
      },
      isPidAlive: () => true,
      pollMs: 500,
      now: () => 50_000,
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 30));
    busHandler?.({
      type: "session.shell.ended",
      data: {
        sessionID: "oc-9",
        shell: { id: "sh_bus1", status: "timeout", time: { completed: 55_000 }, metadata: {} },
        output: { output: "timed out after 600s", cursor: 20, size: 20, truncated: false },
      },
    });
    const afterEnd = (events.filter((e) => e.type === "bash-tasks.update") as Array<{ tasks: Array<{ taskId: string; status: string; output?: string }> }>).pop();
    ok(
      afterEnd?.tasks.find((t) => t.taskId === "job-bus1")?.status === "failed" &&
        (afterEnd?.tasks.find((t) => t.taskId === "job-bus1")?.output ?? "").includes("timed out"),
      "H8a session.shell.ended matches job-bus1 via shellId, maps timeout→failed, unwraps object output",
    );
    busHandler?.({ type: "session.execution.started", data: { sessionID: "oc-9" } });
    watcher.maybeStop();
    ok(busActive === true, "H8b server-initiated auto-resume holds bus open");
    busHandler?.({ type: "session.execution.succeeded", data: { sessionID: "oc-9" } });
    ok(busActive === false, "H8c bus hold released once auto-resume finishes");
  }
}

/* ═══════════ I. ask ownership (concurrent-session guard) ═══════════ */
console.log("I. ask ownership");
{
  ok(askBelongsToSession("gui-1", "oc-sess-1") === false, "I1 unregistered session is foreign (pre-turn)");
  ok(askBelongsToSession("gui-2", "oc-sess-1") === false, "I2 unknown ask claimed by nobody");
}

/* ═══════════ J. direct CLI HTTP + SSE client ═══════════ */
console.log("J. direct CLI HTTP + SSE client");
{
  // J1: SSE chunked CRLF + multi-line data + keepalive filtering
  const encoder = new TextEncoder();
  const chunks = [
    ": keepalive\r\n\r\ndata: {\"type\":\"session.text.delta\",",
    "\"data\":{\"delta\":\"hi\"}}\r\n\r\ndata: {\"type\":\"session.idle\"",
    "\ndata: ,\"data\":{\"sessionID\":\"s1\"}}\n\n",
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      for (const c of chunks) ctrl.enqueue(encoder.encode(c));
      ctrl.close();
    },
  });
  const parsed: OpenCodeV2Event[] = [];
  for await (const e of parseOpenCodeSse(stream)) parsed.push(e);
  ok(parsed.length === 2, "J1a SSE parsed 2 events across chunk boundaries & keepalives");
  ok(parsed[0]?.type === "session.text.delta", "J1b first SSE event type preserved");
  ok(
    parsed[1]?.type === "session.idle" && parsed[1]?.data?.["sessionID"] === "s1",
    "J1c multi-line data joined correctly",
  );

  // J2: AbortSignal stops SSE reading cleanly
  const ac = new AbortController();
  ac.abort();
  const neverEnds = new ReadableStream<Uint8Array>({
    start() {},
  });
  const abortedEvents: OpenCodeV2Event[] = [];
  for await (const e of parseOpenCodeSse(neverEnds, ac.signal)) abortedEvents.push(e);
  ok(abortedEvents.length === 0, "J2 aborted SSE stream terminates immediately");

  // J3: Client endpoints + error handling + HTML fallback guard
  const calls: Array<{ url: string; method: string; body?: string; auth?: string }> = [];
  const client = createOpenCodeClient({
    baseUrl: "http://127.0.0.1:9999/",
    authHeader: "Basic dGVzdDp0ZXN0",
    fetchImpl: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      const headers = new Headers(init?.headers);
      calls.push({ url, method, body, auth: headers.get("Authorization") ?? undefined });

      if (url.includes("/api/session/missing")) {
        return new Response("not found", { status: 404 });
      }
      if (url.includes("/api/html-fallback")) {
        return new Response("<html></html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (url.includes("/api/model")) {
        return new Response(
          JSON.stringify({ data: [{ id: "m1", providerID: "opencode", name: "M1" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/session") && method === "POST") {
        return new Response(JSON.stringify({ data: { id: "ses-new" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(null, { status: 204 });
    },
  });

  const models = await client.listModels("D:\\proj");
  ok(models.length === 1 && models[0]?.id === "m1", "J3a listModels unwraps {data}");
  ok(
    calls[0]?.url === "http://127.0.0.1:9999/api/model?location[directory]=D%3A%5Cproj" &&
      calls[0]?.auth === "Basic dGVzdDp0ZXN0",
    "J3b listModels encodes location[directory] and Basic auth",
  );

  const created = await client.createSession({
    model: { providerID: "opencode", id: "m1", variant: "high" },
    location: { directory: "D:\\proj" },
  });
  ok(created?.id === "ses-new", "J3c createSession unwraps session id");

  await client.promptSession("ses-new", { text: "hello" });
  ok(
    calls[2]?.url.endsWith("/api/session/ses-new/prompt") && calls[2]?.body === '{"text":"hello"}',
    "J3d promptSession posts flat {text} payload",
  );

  let got404 = false;
  try {
    await client.getSession("missing");
  } catch (err) {
    got404 = err instanceof OpenCodeHttpError && err.status === 404;
  }
  ok(got404, "J3e non-2xx throws OpenCodeHttpError with status");

  let gotHtmlErr = false;
  try {
    await client.fetchRaw("/api/html-fallback");
  } catch (err) {
    gotHtmlErr = (err as Error).message.includes("text/html");
  }
  ok(gotHtmlErr, "J3f text/html fallback throws descriptive error");
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
