/**
 * Smoke test for the Antigravity ACP provider stack (`agy acp`), covering:
 *   1. `parseAntigravityModelListing` & `resolveAntigravityWireModel` folding.
 *   2. End-to-end scripted fake `agy` binary over stdio JSON-RPC (`AcpTransport`):
 *      - `initialize` + `session/new` + `session/set_model` (`gemini-4-hydrogen` + `xhigh` → `gemini-4-hydrogen-xhigh`)
 *      - `agent_thought_chunk`, retry notice → `upstream.issue`, `agent_message_chunk`
 *      - `plan` → `plan.update`, `usage_update` → `token-usage.updated`
 *      - `session/request_permission` with `agy.security.warning`
 *      - `interaction_` question (not bypassed even in `bypassPermissions`)
 *      - `elicitation/create` form mapping
 *      - `CommandLine` / `combinedOutput` / `exitCode` → `Bash` tool card
 *      - `-32000` authentication required → `AcpAuthRequiredError`
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RuntimeEvent } from "@contracts/runtime";
import type { ProviderContext } from "@contracts/provider";
import {
  discardAgyListingSession,
  parseAntigravityModelListing,
  resolveAntigravityWireModel,
} from "@main/providers/antigravity-acp/antigravityModels.js";
import {
  createAntigravityUsageCoordinator,
  parseAntigravityUsageStdout,
} from "@main/providers/antigravity-acp/antigravityUsage.js";
import { BOT_HOME_PROJECT_ID } from "@contracts/bot";
import { ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY } from "@contracts/ipc";
import {
  deleteAntigravityAccount,
  resolveAntigravityAccountId,
  withAntigravityCredentialLock,
} from "@main/providers/antigravity-acp/antigravityAccounts.js";
import { smokeRepoState } from "@main/store/repositories.js";
import { smokeBotRepoState } from "@main/store/botRepositories.js";
import { smokeBroadcasts } from "@main/lib/sessionSync.js";
import {
  credentialsMatchSameAccount,
  extractEmailHintFromCredentialBase64,
  extractRefreshTokenFromCredentialBase64,
  getWinCredTargetName,
  getWinCredUserName,
  inferCredentialTargetFromBase64,
} from "@main/providers/antigravity-acp/antigravityWinCred.js";
import {
  buildAgyHomeSettingsJson,
  buildAgyIsolatedHomeArgs,
  buildSanitizedAntigravityEnv,
  resolveAgyLoginInvocation,
} from "@main/providers/antigravity-acp/antigravityEnv.js";
import {
  formatAgyLoginFailure,
  parseAgyLoginLink,
} from "@main/providers/antigravity-acp/antigravityLoginParse.js";
import {
  buildAntigravityCarryoverPrompt,
  detectAntigravitySessionMissReason,
  formatAntigravityCarryoverNotice,
  formatMessageRecordForCarryover,
} from "@main/providers/antigravity-acp/antigravityHistoryCarryover.js";
import { AcpHostPool, type AcpHostDisposeReason } from "@main/providers/antigravity-acp/acpHostPool.js";
import { AcpTransport } from "@main/providers/antigravity-acp/acpTransport.js";
import {
  AntigravityMessageAdapter,
  normalizeAgyToolCall,
  parseUpdateStepsTodos,
} from "@main/providers/antigravity-acp/AntigravityMessageAdapter.js";
import {
  parseChildToolCallId,
  parseSystemMessageHeader,
  unwrapTranscriptArgValue,
} from "@main/providers/antigravity-acp/antigravitySubagentTracker.js";
import {
  AntigravityBackgroundTaskTracker,
  isManageTaskTool,
  parseAgyBackgroundNotice,
  parseAgyTaskCompletionMessage,
  resolveAgyLogFilePath,
} from "@main/providers/antigravity-acp/antigravityBackgroundTasks.js";
import {
  AcpAuthRequiredError,
  AcpPromptResponseSchema,
  AcpRpcError,
} from "@main/providers/antigravity-acp/acpProtocol.js";
import { FileSnapshot } from "@main/lib/fileSnapshot.js";

async function run(): Promise<void> {
  // 1. Model folding unit checks
  const parsed = parseAntigravityModelListing(
    [
      "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
      "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
      "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
      "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
      "claude-sonnet-4-6\tClaude Sonnet 4.6 (Thinking)",
      "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
    ].join("\n"),
  );
  assert.equal(parsed.options.length, 3, "should fold 4 hydrogen levels into 1 family + keep 2 others");
  assert.deepEqual(parsed.options[0], {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen",
    variants: ["low", "medium", "high", "xhigh"],
  });
  assert.equal(parsed.options[1]?.id, "claude-sonnet-4-6");
  assert.equal(parsed.options[2]?.id, "gpt-oss-120b-medium", "single-level model should NOT fold");
  assert.equal(
    resolveAntigravityWireModel("gemini-4-hydrogen", "xhigh", parsed),
    "gemini-4-hydrogen-xhigh",
  );
  assert.equal(
    resolveAntigravityWireModel("gemini-4-hydrogen", "default", parsed),
    "gemini-4-hydrogen-medium",
  );

  // 2. Full ACP round-trip against scripted fake-agy.mjs
  const fakeAgy = resolve("scripts/antigravity-acp-smoke/fake-agy.mjs");
  const events: RuntimeEvent[] = [];
  let approvalDesc = "";
  let userInputCalls = 0;
  const ctx: ProviderContext = {
    emit: (e) => events.push(e),
    requestApproval: async (req) => {
      approvalDesc = req.description ?? "";
      return { allow: true };
    },
    requestUserInput: async (req) => {
      userInputCalls += 1;
      const answers: Record<string, string> = {};
      for (const q of req.questions) {
        answers[q.question] = q.options[0]?.label ?? "Yes";
      }
      return { answers };
    },
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };

  const ac = new AbortController();
  let adapter: AntigravityMessageAdapter | null = null;
  const transport = new AcpTransport({
    command: process.execPath,
    args: [fakeAgy, "acp"],
    cwd: process.cwd(),
    env: process.env,
    onNotification: (m, p) => {
      if (m === "session/update") adapter?.handleSessionNotification(p);
    },
    onRequest: async (m, p, rctx) => {
      if (!adapter) throw new AcpRpcError(-32000, "no adapter");
      if (m === "session/request_permission") return adapter.handlePermissionRequest(p, rctx.signal);
      if (m === "elicitation/create") return adapter.handleElicitationRequest(p, rctx.signal);
      throw new AcpRpcError(-32601, "unsupported");
    },
  });

  await transport.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const sess = (await transport.request("session/new", { cwd: process.cwd(), mcpServers: [] })) as {
    sessionId: string;
  };
  const wire = resolveAntigravityWireModel("gemini-4-hydrogen", "xhigh", parsed);
  await transport.request("session/set_model", { sessionId: sess.sessionId, modelId: wire });

  adapter = new AntigravityMessageAdapter({
    sessionId: "s1",
    acpSessionId: sess.sessionId,
    cwd: process.cwd(),
    model: "gemini-4-hydrogen",
    permissionMode: "default",
    ctx,
    snapshot: new FileSnapshot(),
    abortSignal: ac.signal,
  });

  const rawPromptRes = await transport.request("session/prompt", {
    sessionId: sess.sessionId,
    prompt: [{ type: "text", text: "hello" }],
  });
  const parsedPromptRes = AcpPromptResponseSchema.safeParse(rawPromptRes);
  assert.ok(parsedPromptRes.success && parsedPromptRes.data.usage, "session/prompt must parse usage payload");
  adapter.handlePromptUsage(parsedPromptRes.data.usage);
  await adapter.finalize("end_turn");
  transport.close();

  assert.ok(events.some((e) => e.type === "thinking" && e.text.includes("Planning step")));
  assert.ok(events.some((e) => e.type === "upstream.issue" && e.kind === "retry"));
  assert.ok(events.some((e) => e.type === "text.delta" && e.text.includes("gemini-4-hydrogen-xhigh")));
  assert.ok(events.some((e) => e.type === "plan.update" && e.phase === "drafting"));
  const usageEvents = events.filter((e) => e.type === "token-usage.updated");
  assert.equal(usageEvents.length, 2, "should emit mid-turn usage_update + turn-end merged prompt usage");
  const finalUsage = usageEvents[usageEvents.length - 1];
  assert.ok(finalUsage && finalUsage.type === "token-usage.updated");
  assert.equal(finalUsage.snapshot.usedTokens, 15000, "window occupancy must stay at usage_update.used");
  assert.equal(finalUsage.snapshot.maxTokens, 100000);
  assert.equal(finalUsage.snapshot.totalProcessedTokens, 24500, "throughput must come from result.usage.totalTokens");
  assert.equal(finalUsage.snapshot.outputTokens, 800);
  assert.equal(finalUsage.snapshot.cacheReadTokens, 19500);
  assert.equal(finalUsage.snapshot.cacheCreationTokens, 0);
  assert.equal(finalUsage.snapshot.pct, 15);
  assert.ok(approvalDesc.includes("Executes shell command"));
  assert.equal(userInputCalls, 2);
  const toolUse = events.find((e) => e.type === "tool.use");
  assert.ok(toolUse && toolUse.type === "tool.use" && toolUse.toolName === "Bash");
  const toolRes = events.find((e) => e.type === "tool.result");
  assert.ok(toolRes && toolRes.type === "tool.result" && String(toolRes.content).includes("form=true"));

  // 3. Verify bypassPermissions STILL surfaces interaction_ question (never auto-approved)
  let bypassUserInputCalls = 0;
  let bypassApprovalCalls = 0;
  const bypassAdapter = new AntigravityMessageAdapter({
    sessionId: "s-bypass",
    acpSessionId: "agy-sess-bypass",
    cwd: process.cwd(),
    permissionMode: "bypassPermissions",
    ctx: {
      emit: () => {},
      requestApproval: async () => {
        bypassApprovalCalls += 1;
        return { allow: true };
      },
      requestUserInput: async (req) => {
        bypassUserInputCalls += 1;
        return { answers: { [req.questions[0]!.question]: req.questions[0]!.options[0]!.label } };
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
    snapshot: new FileSnapshot(),
    abortSignal: new AbortController().signal,
  });
  const bypassPerm = await bypassAdapter.handlePermissionRequest(
    {
      sessionId: "agy-sess-bypass",
      toolCall: { toolCallId: "call_tool", kind: "execute", rawInput: { CommandLine: "echo 1" } },
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    },
    new AbortController().signal,
  );
  assert.deepEqual(bypassPerm, { outcome: { outcome: "selected", optionId: "allow_once" } });
  assert.equal(bypassApprovalCalls, 0, "bypassPermissions must auto-approve normal tools");
  const bypassQuestion = await bypassAdapter.handlePermissionRequest(
    {
      sessionId: "agy-sess-bypass",
      toolCall: { toolCallId: "interaction_bypass_q", title: "Confirm?" },
      options: [{ optionId: "opt_1", name: "Yes" }],
    },
    new AbortController().signal,
  );
  assert.deepEqual(bypassQuestion, { outcome: { outcome: "selected", optionId: "opt_1" } });
  assert.equal(bypassUserInputCalls, 1, "interaction_ question must NOT be bypassed in bypassPermissions");

  // 4. Verify -32000 Authentication required maps to AcpAuthRequiredError
  const authTransport = new AcpTransport({
    command: process.execPath,
    args: [fakeAgy, "acp"],
    cwd: process.cwd(),
    env: { ...process.env, FAKE_AGY_SCENARIO: "auth-required" },
  });
  await authTransport.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  await assert.rejects(
    () => authTransport.request("session/new", { cwd: process.cwd(), mcpServers: [] }),
    (err: unknown) => err instanceof AcpAuthRequiredError && err.code === -32000,
  );
  authTransport.close();

  // 5. Verify discardAgyListingSession cleans up temp conversation/brain/annotations files
  const fakeAgyRoot = mkdtempSync(join(tmpdir(), "agy-discard-smoke-"));
  try {
    const tempSid = "3d50b981-da12-47b3-a691-a1dd07901fa3";
    mkdirSync(join(fakeAgyRoot, "conversations"), { recursive: true });
    mkdirSync(join(fakeAgyRoot, "brain", tempSid), { recursive: true });
    mkdirSync(join(fakeAgyRoot, "annotations"), { recursive: true });
    writeFileSync(join(fakeAgyRoot, "conversations", `${tempSid}.db`), "stub");
    writeFileSync(join(fakeAgyRoot, "conversations", `${tempSid}.db-wal`), "stub");
    writeFileSync(join(fakeAgyRoot, "brain", tempSid, "meta.json"), "{}");
    writeFileSync(join(fakeAgyRoot, "annotations", `${tempSid}.pbtxt`), "");
    await discardAgyListingSession(tempSid, fakeAgyRoot);
    assert.equal(existsSync(join(fakeAgyRoot, "conversations", `${tempSid}.db`)), false);
    assert.equal(existsSync(join(fakeAgyRoot, "conversations", `${tempSid}.db-wal`)), false);
    assert.equal(existsSync(join(fakeAgyRoot, "brain", tempSid)), false);
    assert.equal(existsSync(join(fakeAgyRoot, "annotations", `${tempSid}.pbtxt`)), false);
  } finally {
    rmSync(fakeAgyRoot, { recursive: true, force: true });
  }

  // 6. Verify /usage JSON parsing, 1970 reset filtering, and billed-turn latch detection
  const usageSample = JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        description: "Shared quota info",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "g-w", name: "Weekly", window: "weekly", remaining_fraction: 0.968, reset_time: "2026-12-01T05:36:11Z" },
              { id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.952, reset_time: "2026-11-26T05:05:32Z" },
              { id: "g-dis", name: "Off", window: "5h", remaining_fraction: 1, disabled: true },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-w", name: "Weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            ],
          },
        ],
      },
    },
  });
  const usageParsed = parseAntigravityUsageStdout(usageSample);
  assert.equal(usageParsed.ranModelTurn, false);
  assert.equal(usageParsed.parsed?.groups.length, 2);
  assert.equal(usageParsed.parsed?.groups[0]?.buckets.length, 2, "disabled bucket must be skipped");
  assert.equal(usageParsed.parsed?.groups[0]?.buckets[0]?.remainingPercent, 97);
  assert.equal(usageParsed.parsed?.groups[1]?.buckets[0]?.resetsAt, null, "1970 epoch reset must be null");

  const billedTurn = parseAntigravityUsageStdout(JSON.stringify({ conversation_id: "abc", status: "SUCCESS", num_turns: 1 }));
  assert.equal(billedTurn.ranModelTurn, true, "num_turns > 0 or non-empty conversation_id must trigger safety latch");

  // 6b. Verify usage coordinator coalesces concurrent forced refreshes & rejects out-of-order writes
  {
    let rev = 1;
    let clock = 1_000;
    let fetchCount = 0;
    type Deferred = {
      revision: number;
      resolve: (pct: number, fetchedAt?: number) => void;
    };
    const pending: Deferred[] = [];
    const coord = createAntigravityUsageCoordinator({
      getRevision: () => rev,
      now: () => clock,
      cacheMs: 60_000,
      fetch: () => {
        fetchCount += 1;
        const capturedRev = rev;
        return new Promise((resolve) => {
          pending.push({
            revision: capturedRev,
            resolve: (pct, fetchedAt = clock) =>
              resolve({
                revision: capturedRev,
                result: {
                  ok: true,
                  fetchedAt,
                  groups: [
                    {
                      name: "Gemini Models",
                      buckets: [{ id: "g-5h", name: "5h", window: "5h", remainingPercent: pct, resetsAt: null }],
                    },
                  ],
                },
              }),
          });
        });
      },
    });

    // Two concurrent force=true calls share one underlying fetch.
    const f1 = coord.get(true);
    const f2 = coord.get(true);
    assert.equal(fetchCount, 1, "concurrent forced refreshes must coalesce into a single fetch");
    pending.shift()!.resolve(88, 1_000);
    const [r1, r2] = await Promise.all([f1, f2]);
    assert.equal(r1.groups[0]?.buckets[0]?.remainingPercent, 88);
    assert.equal(r2.groups[0]?.buckets[0]?.remainingPercent, 88);

    // Cached hit within TTL does not refetch.
    clock = 10_000;
    const cachedHit = await coord.get(false);
    assert.equal(fetchCount, 1);
    assert.equal(cachedHit.groups[0]?.buckets[0]?.remainingPercent, 88);

    // Out-of-order: non-forced fetch starts, then a newer forced fetch finishes first.
    clock = 90_000;
    const slow = coord.get(false);
    const fast = coord.get(true);
    assert.equal(fetchCount, 3, "forced refresh supersedes an in-flight non-forced fetch");
    const slowDef = pending.shift()!;
    const fastDef = pending.shift()!;
    fastDef.resolve(72, 90_500);
    await fast;
    slowDef.resolve(85, 90_100);
    await slow;
    const afterRace = await coord.get(false);
    assert.equal(
      afterRace.groups[0]?.buckets[0]?.remainingPercent,
      72,
      "older in-flight response must not overwrite newer cached quota",
    );

    // Account switch invalidates cache and drops pre-switch in-flight response.
    const preSwitch = coord.get(true);
    const preDef = pending.shift()!;
    rev = 2;
    coord.invalidate();
    preDef.resolve(10, 91_000);
    await preSwitch;
    const postSwitch = coord.get(false);
    assert.equal(fetchCount, 5, "post-switch fetch must not reuse pre-switch response");
    pending.shift()!.resolve(99, 92_000);
    const postRes = await postSwitch;
    assert.equal(postRes.groups[0]?.buckets[0]?.remainingPercent, 99);
  }

  // 6c. Verify credential lock serializes concurrent per-account work without interleaving
  {
    const trace: string[] = [];
    await Promise.all([
      withAntigravityCredentialLock(async () => {
        trace.push("accA:enter");
        await new Promise((r) => setTimeout(r, 20));
        trace.push("accA:exit");
      }),
      withAntigravityCredentialLock(async () => {
        trace.push("accB:enter");
        await new Promise((r) => setTimeout(r, 5));
        trace.push("accB:exit");
      }),
    ]);
    assert.deepEqual(
      trace,
      ["accA:enter", "accA:exit", "accB:enter", "accB:exit"],
      "credential mutex must serialize concurrent account operations",
    );
  }

  // 7. Verify host MCP read-only browser tools are auto-approved in default mode,
  // while an unknown tool still prompts (`orch_submit_plan` is Claude-only — the
  // Antigravity provider never mounts it).
  let defaultApprovalCalls = 0;
  const mcpAdapter = new AntigravityMessageAdapter({
    sessionId: "s-mcp",
    acpSessionId: "agy-sess-mcp",
    cwd: process.cwd(),
    permissionMode: "default",
    ctx: {
      emit: () => {},
      requestApproval: async () => {
        defaultApprovalCalls += 1;
        return { allow: true };
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
    snapshot: new FileSnapshot(),
    abortSignal: new AbortController().signal,
  });
  const roBrowserPerm = await mcpAdapter.handlePermissionRequest(
    {
      sessionId: "agy-sess-mcp",
      toolCall: { toolCallId: "tc_1", title: "mcp_browser_snapshot" },
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    },
    new AbortController().signal,
  );
  assert.deepEqual(roBrowserPerm, { outcome: { outcome: "selected", optionId: "allow_once" } });
  const roBrowserClaudePerm = await mcpAdapter.handlePermissionRequest(
    {
      sessionId: "agy-sess-mcp",
      toolCall: { toolCallId: "tc_1b", title: "mcp__browser__snapshot" },
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    },
    new AbortController().signal,
  );
  assert.deepEqual(roBrowserClaudePerm, { outcome: { outcome: "selected", optionId: "allow_once" } });
  const unknownPerm = await mcpAdapter.handlePermissionRequest(
    {
      sessionId: "agy-sess-mcp",
      toolCall: { toolCallId: "tc_2", title: "some_unknown_tool" },
      options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
    },
    new AbortController().signal,
  );
  assert.deepEqual(unknownPerm, { outcome: { outcome: "selected", optionId: "allow_once" } });
  assert.equal(defaultApprovalCalls, 1, "only the two read-only browser tools must auto-approve; unknown tool prompts");

  // 8. Verify --gemini-dir isolation args, settings.json builder, and env sanitization
  assert.deepEqual(buildAgyIsolatedHomeArgs(null), []);
  assert.deepEqual(buildAgyIsolatedHomeArgs("/tmp/agy-home-1"), [
    "--gemini-dir",
    "/tmp/agy-home-1",
    "--app-data-dir",
    "antigravity-cli",
  ]);
  const apiKeySettings = JSON.parse(buildAgyHomeSettingsJson({ method: "gemini-api-key" })) as {
    auth?: { type?: string };
  };
  assert.equal(apiKeySettings.auth?.type, "gemini-api-key");
  const gcpSettings = JSON.parse(
    buildAgyHomeSettingsJson({ method: "agent-platform", gcpProject: "demo-proj", gcpLocation: "us-central1" }),
  ) as { auth?: { type?: string }; gcp?: { project?: string; location?: string } };
  assert.equal(gcpSettings.auth?.type, "agent-platform");
  assert.equal(gcpSettings.gcp?.project, "demo-proj");
  assert.equal(gcpSettings.gcp?.location, "us-central1");

  const sanitized = buildSanitizedAntigravityEnv(
    {
      PATH: "/usr/bin",
      GEMINI_API_KEY: "leaked-host-key",
      GOOGLE_CLOUD_PROJECT: "leaked-proj",
      AGY_ACP_FORCE_FILE: "1",
    },
    "gemini-api-key",
    { GEMINI_API_KEY: "account-key" },
  );
  assert.equal(sanitized["GEMINI_API_KEY"], "account-key");
  assert.equal(sanitized["GOOGLE_CLOUD_PROJECT"], undefined, "conflicting GCP var must be stripped");
  assert.equal(sanitized["AGY_ACP_FORCE_FILE"], undefined, "AGY_ACP_* override must be stripped");
  assert.equal(sanitized["AGY_CLI_DISABLE_AUTO_UPDATE"], "true");

  // 9. Verify elicitation/create folds companion *_other fields and splits answers back
  let observedQuestionsCount = 0;
  const elicitAdapter = new AntigravityMessageAdapter({
    sessionId: "s-elicit",
    acpSessionId: "agy-sess-elicit",
    cwd: process.cwd(),
    permissionMode: "default",
    ctx: {
      emit: () => {},
      requestUserInput: async (req) => {
        observedQuestionsCount = req.questions.length;
        return {
          answers: {
            [req.questions[0]!.question]: "custom free-form text",
            [req.questions[1]!.question]: ["Option A", "extra note"],
            [req.questions[2]!.question]: "opt_2",
          },
        };
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
    snapshot: new FileSnapshot(),
    abortSignal: new AbortController().signal,
  });
  const elicitRes = await elicitAdapter.handleElicitationRequest(
    {
      sessionId: "agy-sess-elicit",
      mode: "form",
      message: "Questions",
      requestedSchema: {
        properties: {
          q0: {
            type: "string",
            title: "Scope",
            description: "Pick scope",
            oneOf: [{ const: "a", title: "Alpha" }, { const: "b", title: "Beta" }],
          },
          q0_other: {
            type: "string",
            title: "Other",
            description: "Optional free-form answer to: Pick scope",
          },
          q1: {
            type: "array",
            title: "Tags",
            description: "Pick tags",
            items: {
              anyOf: [{ const: "opt_a", title: "Option A" }, { const: "opt_b", title: "Option B" }],
            },
          },
          q1_other: {
            type: "string",
            title: "Other",
            description: "Optional free-form answer to: Pick tags",
          },
          q2: {
            type: "string",
            title: "Mode",
            enum: ["opt_1", "opt_2"],
          },
          q2_other: {
            type: "string",
            title: "Other",
            description: "Optional free-form answer to: Mode",
          },
        },
        required: ["q0", "q1", "q2"],
      },
    },
    new AbortController().signal,
  );
  assert.equal(observedQuestionsCount, 3, "companion *_other fields must be folded into parent questions");
  assert.deepEqual(elicitRes, {
    action: "accept",
    content: {
      q0_other: "custom free-form text",
      q1: ["opt_a"],
      q1_other: "extra note",
      q2: "opt_2",
    },
  });

  // 10. Verify update_steps normalizes to TodoWrite and emits deduplicated todo.update events
  const stepEvents: RuntimeEvent[] = [];
  const stepAdapter = new AntigravityMessageAdapter({
    sessionId: "s-steps",
    acpSessionId: "agy-sess-steps",
    cwd: process.cwd(),
    permissionMode: "default",
    ctx: {
      emit: (e) => stepEvents.push(e),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
    snapshot: new FileSnapshot(),
    abortSignal: new AbortController().signal,
  });
  stepAdapter.handleSessionNotification({
    sessionId: "agy-sess-steps",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "tc_steps_1",
      name: "update_steps",
      title: "update_steps",
      status: "in_progress",
      rawInput: {},
    },
  });
  stepAdapter.handleSessionNotification({
    sessionId: "agy-sess-steps",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_steps_1",
      name: "update_steps",
      status: "in_progress",
      rawInput: {
        steps: [
          { title: "Inspect files", status: "in_progress" },
          { title: "Apply patch", status: "pending" },
        ],
      },
    },
  });
  // Duplicate payload must not emit another todo.update
  stepAdapter.handleSessionNotification({
    sessionId: "agy-sess-steps",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc_steps_1",
      name: "update_steps",
      status: "completed",
      rawInput: {
        steps: [
          { title: "Inspect files", status: "in_progress" },
          { title: "Apply patch", status: "pending" },
        ],
      },
    },
  });
  stepAdapter.handleSessionNotification({
    sessionId: "agy-sess-steps",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "tc_steps_2",
      name: "update_steps",
      status: "completed",
      rawInput: {
        steps: [
          { title: "Inspect files", status: "done" },
          { title: "Apply patch", status: "skipped" },
        ],
      },
    },
  });
  const stepToolUses = stepEvents.filter((e) => e.type === "tool.use");
  assert.equal(stepToolUses.length, 2);
  assert.ok(stepToolUses.every((e) => e.type === "tool.use" && e.toolName === "TodoWrite"));
  const todoUpdates = stepEvents.filter((e) => e.type === "todo.update");
  assert.equal(todoUpdates.length, 2, "initial empty call and duplicate payload must not emit todo.update");
  assert.deepEqual(todoUpdates[0]?.type === "todo.update" ? todoUpdates[0].todos : null, [
    { content: "Inspect files", status: "in_progress", priority: "medium" },
    { content: "Apply patch", status: "pending", priority: "medium" },
  ]);
  assert.deepEqual(todoUpdates[1]?.type === "todo.update" ? todoUpdates[1].todos : null, [
    { content: "Inspect files", status: "completed", priority: "medium" },
    { content: "Apply patch", status: "completed", priority: "medium" },
  ]);

  // 11. Verify usage_update used=0 skip, 1M window size retention, round1 pct & warning thresholds
  const usageTestEvents: RuntimeEvent[] = [];
  const usageAdapter = new AntigravityMessageAdapter({
    sessionId: "s-usage",
    acpSessionId: "agy-sess-usage",
    cwd: process.cwd(),
    model: "gemini-4-neon",
    permissionMode: "default",
    ctx: {
      emit: (e) => usageTestEvents.push(e),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
    snapshot: new FileSnapshot(),
    abortSignal: new AbortController().signal,
  });
  // Initial { used: 0, size: 1048576 } must record window size but NOT emit a ghost 0% snapshot.
  usageAdapter.handleSessionNotification({
    sessionId: "agy-sess-usage",
    update: { sessionUpdate: "usage_update", used: 0, size: 1048576 },
  });
  assert.equal(usageTestEvents.length, 0, "used=0 usage_update must not emit ghost 0% snapshot");
  assert.equal(usageAdapter.lastWindowSize, 1048576, "used=0 usage_update must still record window size");

  // Turn-end usage without a second usage_update must inherit recorded 1048576 window and round1 pct.
  usageAdapter.handlePromptUsage({
    inputTokens: 2148,
    outputTokens: 13,
    cachedReadTokens: 9070,
    cachedWriteTokens: 0,
    thoughtTokens: 11,
    totalTokens: 11231,
  });
  assert.equal(usageTestEvents.length, 1);
  const snap1 = usageTestEvents[0]?.type === "token-usage.updated" ? usageTestEvents[0].snapshot : null;
  assert.ok(snap1);
  assert.equal(snap1.maxTokens, 1048576);
  assert.equal(snap1.usedTokens, 11218, "fallback window occupancy = input + cacheRead + cacheWrite");
  assert.equal(snap1.totalProcessedTokens, 11231);
  assert.equal(snap1.outputTokens, 13);
  assert.equal(snap1.cacheReadTokens, 9070);
  assert.equal(snap1.pct, 1.1, "pct must keep 1 decimal place (round1)");
  assert.equal(snap1.warning, "ok");
  assert.deepEqual(snap1.warnings, []);

  // Warning threshold parity: 75% → warning="near-window", warnings=[]; 82% → warnings=["near-window"].
  usageAdapter.handleSessionNotification({
    sessionId: "agy-sess-usage",
    update: { sessionUpdate: "usage_update", used: 750_000, size: 1_000_000 },
  });
  const snap75 = usageTestEvents[1]?.type === "token-usage.updated" ? usageTestEvents[1].snapshot : null;
  assert.ok(snap75);
  assert.equal(snap75.warning, "near-window");
  assert.deepEqual(snap75.warnings, [], "granular near-window warning triggers at >= 80%");

  usageAdapter.handleSessionNotification({
    sessionId: "agy-sess-usage",
    update: { sessionUpdate: "usage_update", used: 820_000, size: 1_000_000 },
  });
  const snap82 = usageTestEvents[2]?.type === "token-usage.updated" ? usageTestEvents[2].snapshot : null;
  assert.ok(snap82);
  assert.equal(snap82.warning, "near-window");
  assert.deepEqual(snap82.warnings, ["near-window"]);

  // Capitalized Antigravity tool keys (`Path`/`Content`/`Target`/`Replacement`) normalize cleanly.
  const normWrite = normalizeAgyToolCall({
    name: "write_file",
    rawInput: { Path: "C:/tmp/scratch/process-scroll-design.html", Content: "<html></html>" },
  });
  assert.equal(normWrite.toolName, "Write");
  assert.equal(normWrite.filePath, "C:/tmp/scratch/process-scroll-design.html");
  assert.equal(normWrite.isMutation, true);

  const normEdit = normalizeAgyToolCall({
    name: "edit_file",
    rawInput: { Path: "C:/tmp/scratch/a.ts", Target: "old", Replacement: "new" },
  });
  assert.equal(normEdit.toolName, "Edit");
  assert.equal(normEdit.filePath, "C:/tmp/scratch/a.ts");
  assert.equal(normEdit.isMutation, true);

  // Todo sync regressions:
  // 1) Empty/incomplete steps return null (never wipe the capsule with []).
  assert.equal(parseUpdateStepsTodos({ steps: [] }), null);
  assert.equal(parseUpdateStepsTodos({ steps: [{ status: "pending" }] }), null);

  // 2) Two-phase tool_call (generic title, no rawInput) -> tool_call_update ({ steps })
  //    must upgrade to TodoWrite and emit todo.update; subsequent empty completion frame
  //    must NOT emit an empty todo.update or clobber the list.
  const todoEvents: RuntimeEvent[] = [];
  const todoAdapter = new AntigravityMessageAdapter({
    sessionId: "s-todo",
    acpSessionId: "agy-sess-todo",
    cwd: process.cwd(),
    model: "gemini-4-neon",
    permissionMode: "default",
    ctx: {
      emit: (e) => todoEvents.push(e),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    },
    snapshot: new FileSnapshot(),
    abortSignal: new AbortController().signal,
  });
  todoAdapter.handleSessionNotification({
    sessionId: "agy-sess-todo",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "tc-steps-1",
      kind: "other",
      title: "Updating checklist",
      status: "in_progress",
    },
  });
  todoAdapter.handleSessionNotification({
    sessionId: "agy-sess-todo",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-steps-1",
      status: "in_progress",
      rawInput: {
        steps: [
          { title: "Step A", status: "in_progress" },
          { title: "Step B", status: "pending" },
        ],
      },
    },
  });
  todoAdapter.handleSessionNotification({
    sessionId: "agy-sess-todo",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-steps-1",
      status: "completed",
      rawInput: { steps: [] },
    },
  });
  todoAdapter.handleSessionNotification({
    sessionId: "agy-sess-todo",
    update: {
      sessionUpdate: "plan",
      entries: [],
    },
  });
  todoAdapter.handleSessionNotification({
    sessionId: "agy-sess-todo",
    update: {
      sessionUpdate: "plan",
      entries: [
        { content: "Step A", status: "completed" },
        { content: "Step B", status: "in_progress" },
      ],
    },
  });
  const emittedTodos = todoEvents.filter(
    (e): e is Extract<RuntimeEvent, { type: "todo.update" }> => e.type === "todo.update",
  );
  assert.equal(emittedTodos.length, 2, "must emit on non-empty update_steps and plan, never on empty frames");
  assert.equal(emittedTodos[0]?.todos.length, 2);
  assert.equal(emittedTodos[0]?.todos[0]?.status, "in_progress");
  assert.equal(emittedTodos[1]?.todos[0]?.status, "completed");
  assert.equal(emittedTodos[1]?.todos[1]?.status, "in_progress");

  // ── Subagent lifecycle: invoke_subagent + child ACP tool calls + disk transcript.jsonl ──
  const normTask = normalizeAgyToolCall({
    name: "invoke_subagent",
    title: "Run invoke_subagent",
    rawInput: {
      TypeName: "research",
      Role: "Package Reader",
      Prompt: "Read package.json and report name",
    },
  });
  assert.equal(normTask.toolName, "Task");
  assert.deepEqual(normTask.input, {
    description: "Package Reader",
    subagent_type: "research",
    prompt: "Read package.json and report name",
  });

  const parentAcpId = "11111111-1111-4111-8111-111111111111";
  const childConvId = "22222222-2222-4222-8222-222222222222";
  const otherParentId = "33333333-3333-4333-8333-333333333333";
  const otherChildId = "44444444-4444-4444-8444-444444444444";

  assert.deepEqual(parseChildToolCallId(`${childConvId}:call_99`, parentAcpId), {
    childConvId,
    childToolCallId: "call_99",
  });
  assert.equal(parseChildToolCallId(`${parentAcpId}:call_1`, parentAcpId), null);
  assert.equal(unwrapTranscriptArgValue('"D:/foo/package.json"'), "D:/foo/package.json");
  assert.deepEqual(
    parseSystemMessageHeader(
      `[Message] timestamp=2026-12-08T12:00:00Z sender=${parentAcpId} priority=MESSAGE_PRIORITY_HIGH content=Read package.json and report name\n</SYSTEM_MESSAGE>`,
    ),
    { sender: parentAcpId, prompt: "Read package.json and report name" },
  );

  const subAppData = mkdtempSync(join(tmpdir(), "agy-subagent-smoke-"));
  try {
    const childLogDir = join(subAppData, "brain", childConvId, ".system_generated", "logs");
    const otherLogDir = join(subAppData, "brain", otherChildId, ".system_generated", "logs");
    mkdirSync(childLogDir, { recursive: true });
    mkdirSync(otherLogDir, { recursive: true });
    // Unrelated session's child conversation — must be ignored
    writeFileSync(
      join(otherLogDir, "transcript.jsonl"),
      JSON.stringify({
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        content: `[Message] sender=${otherParentId} priority=MESSAGE_PRIORITY_HIGH content=Other prompt\n</SYSTEM_MESSAGE>`,
      }) + "\n",
    );

    const subEvents: RuntimeEvent[] = [];
    let subApprovalDesc = "";
    const subAdapter = new AntigravityMessageAdapter({
      sessionId: "s-sub",
      acpSessionId: parentAcpId,
      cwd: process.cwd(),
      appDataRoot: subAppData,
      sessionOpenedAt: Date.now() - 1000,
      permissionMode: "default",
      ctx: {
        emit: (e) => subEvents.push(e),
        requestApproval: async (r) => {
          subApprovalDesc = r.description ?? "";
          return { allow: true };
        },
        log: { info: () => {}, warn: () => {}, error: () => {} },
      },
      snapshot: new FileSnapshot(),
      abortSignal: new AbortController().signal,
    });

    // 1) Parent launches invoke_subagent (async launch completes immediately in ACP)
    subAdapter.handleSessionNotification({
      sessionId: parentAcpId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_spawn_1",
        name: "invoke_subagent",
        kind: "other",
        title: "Run invoke_subagent",
        status: "in_progress",
        rawInput: {
          TypeName: "research",
          Role: "Package Reader",
          Prompt: "Read package.json and report name",
        },
      },
    });
    subAdapter.handleSessionNotification({
      sessionId: parentAcpId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_spawn_1",
        name: "invoke_subagent",
        status: "completed",
      },
    });

    const mainTaskUses = subEvents.filter((e) => e.type === "tool.use");
    assert.equal(mainTaskUses.length, 1);
    assert.equal(mainTaskUses[0]?.type === "tool.use" && mainTaskUses[0].toolName, "Task");
    assert.equal(
      subEvents.filter((e) => e.type === "tool.result").length,
      0,
      "Task tool.result must wait until subagent completes, not settle on async launch",
    );
    const firstRoster = subEvents.filter((e) => e.type === "subagent.update").pop();
    assert.ok(firstRoster && firstRoster.type === "subagent.update");
    assert.equal(firstRoster.agents.length, 1);
    assert.equal(firstRoster.agents[0]?.status, "running");
    assert.equal(firstRoster.agents[0]?.toolUseId, "call_spawn_1");

    // 2) Child transcript.jsonl writes step 0 + read_file + result
    const childLogFile = join(childLogDir, "transcript.jsonl");
    writeFileSync(
      childLogFile,
      [
        JSON.stringify({
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          content: `The following...\n[Message] timestamp=2026-12-08T12:00:00Z sender=${parentAcpId} priority=MESSAGE_PRIORITY_HIGH content=Read package.json and report name\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          input_tokens: 1000,
          cache_read_tokens: 500,
          output_tokens: 100,
          tool_calls: [{ name: "read_file", args: { Path: '"D:/repo/package.json"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: '{"name":"mcode"}',
        }),
      ].join("\n") + "\n",
    );

    // Trigger immediate discovery via child ACP permission step (<childConvId>:<callId>)
    subAdapter.handleSessionNotification({
      sessionId: parentAcpId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: `${childConvId}:call_child_cmd`,
        name: "run_command",
        kind: "execute",
        title: "echo ok",
        status: "pending",
        rawInput: { CommandLine: "echo ok" },
      },
    });
    // Allow queued child discovery promise to flush
    await new Promise((r) => setTimeout(r, 40));

    const childPerm = await subAdapter.handlePermissionRequest(
      {
        sessionId: parentAcpId,
        toolCall: {
          toolCallId: `${childConvId}:call_child_cmd`,
          name: "run_command",
          kind: "execute",
          title: "echo ok",
          rawInput: { CommandLine: "echo ok" },
        },
        options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }],
      },
      new AbortController().signal,
    );
    assert.deepEqual(childPerm, { outcome: { outcome: "selected", optionId: "allow_once" } });
    assert.ok(subApprovalDesc.includes("Package Reader (research)"), "child approval card must tag subagent role");

    subAdapter.handleSessionNotification({
      sessionId: parentAcpId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: `${childConvId}:call_child_cmd`,
        name: "run_command",
        kind: "execute",
        status: "completed",
        rawOutput: { output: "ok", exit_code: 0 },
      },
    });

    // Main chat stream must NOT receive child tool_use cards
    assert.equal(
      subEvents.filter((e) => e.type === "tool.use").length,
      1,
      "child tool calls must not leak into main chat stream",
    );

    // 3) Child also records that run_command + send_message + final PLANNER_RESPONSE in transcript.jsonl
    const prevLog = (await import("node:fs")).readFileSync(childLogFile, "utf8");
    writeFileSync(
      childLogFile,
      prevLog +
        [
          JSON.stringify({
            step_index: 3,
            type: "PLANNER_RESPONSE",
            input_tokens: 400,
            cache_read_tokens: 1200,
            output_tokens: 80,
            tool_calls: [{ name: "run_command", args: { CommandLine: '"echo ok"' } }],
          }),
          JSON.stringify({
            step_index: 4,
            type: "GENERIC",
            status: "DONE",
            content: "ok",
          }),
          JSON.stringify({
            step_index: 5,
            type: "PLANNER_RESPONSE",
            input_tokens: 200,
            cache_read_tokens: 1500,
            output_tokens: 50,
            tool_calls: [
              {
                name: "send_message",
                args: { Recipient: `"${parentAcpId}"`, Message: '"Package name is mcode"' },
              },
            ],
          }),
          JSON.stringify({
            step_index: 6,
            type: "GENERIC",
            status: "DONE",
            content: `Message sent to "${parentAcpId}".`,
          }),
          JSON.stringify({
            step_index: 7,
            type: "PLANNER_RESPONSE",
            input_tokens: 150,
            cache_read_tokens: 1600,
            output_tokens: 30,
            content: "Reported package name `mcode` back to parent.",
          }),
        ].join("\n") +
        "\n",
    );

    await subAdapter.finalize("end_turn");

    const finalRoster = subEvents.filter((e) => e.type === "subagent.update").pop();
    assert.ok(finalRoster && finalRoster.type === "subagent.update");
    assert.equal(finalRoster.agents.length, 1);
    const snap = finalRoster.agents[0]!;
    assert.equal(snap.status, "completed");
    assert.equal(snap.totalTokens, 1600 + 1680 + 1750 + 1780);
    assert.equal(snap.toolUses, 2, "must deduplicate ACP child Bash call with transcript step 3");
    assert.ok(snap.summary?.includes("Package name is mcode"));

    const finalTranscript = subEvents
      .filter((e): e is Extract<RuntimeEvent, { type: "subagent.transcript" }> => e.type === "subagent.transcript")
      .pop();
    assert.ok(finalTranscript);
    assert.equal(finalTranscript.parentToolUseId, "call_spawn_1");
    const toolBlocks = finalTranscript.blocks.filter((b) => b.kind === "tool_use");
    assert.equal(toolBlocks.length, 3, "Read + deduplicated Bash + SendMessage");
    assert.equal(toolBlocks[0]?.toolName, "Read");
    assert.equal(toolBlocks[1]?.toolName, "Bash");
    assert.equal(toolBlocks[2]?.toolName, "SendMessage");
    assert.ok(
      finalTranscript.blocks.some(
        (b) => b.kind === "text" && b.text.includes("Reported package name"),
      ),
    );
    const settledTaskRes = subEvents.find((e) => e.type === "tool.result" && e.toolCallId === "call_spawn_1");
    assert.ok(settledTaskRes && settledTaskRes.type === "tool.result" && settledTaskRes.isError === false);

    // 4) Turn 2 carryover + parent send_message wakeup + manage_subagents kill
    const carryover = subAdapter.exportSubagentCarryover();
    const turn2Events: RuntimeEvent[] = [];
    const turn2Adapter = new AntigravityMessageAdapter({
      sessionId: "s-sub",
      acpSessionId: parentAcpId,
      cwd: process.cwd(),
      appDataRoot: subAppData,
      sessionOpenedAt: Date.now() - 1000,
      subagentCarryover: carryover,
      permissionMode: "default",
      ctx: {
        emit: (e) => turn2Events.push(e),
        log: { info: () => {}, warn: () => {}, error: () => {} },
      },
      snapshot: new FileSnapshot(),
      abortSignal: new AbortController().signal,
    });
    turn2Adapter.handleSessionNotification({
      sessionId: parentAcpId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_wake_1",
        name: "send_message",
        status: "completed",
        rawInput: { Recipient: childConvId, Message: "One more thing" },
      },
    });
    const wokenRoster = turn2Events.filter((e) => e.type === "subagent.update").pop();
    assert.ok(wokenRoster && wokenRoster.type === "subagent.update");
    assert.equal(wokenRoster.agents[0]?.status, "running");

    turn2Adapter.handleSessionNotification({
      sessionId: parentAcpId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_kill_1",
        name: "manage_subagents",
        status: "completed",
        rawInput: { Action: "kill", ConversationIds: [childConvId] },
      },
    });
    const killedRoster = turn2Events.filter((e) => e.type === "subagent.update").pop();
    assert.ok(killedRoster && killedRoster.type === "subagent.update");
    assert.equal(killedRoster.agents[0]?.status, "killed");
    await turn2Adapter.finalize("end_turn");
  } finally {
    rmSync(subAppData, { recursive: true, force: true });
  }

  // 9. Verify history carryover & cross-account session-miss detection
  const carryRoot = mkdtempSync(join(tmpdir(), "agy-carryover-smoke-"));
  try {
    const defaultHome = join(carryRoot, "default-home", "antigravity-cli");
    const altHome = join(carryRoot, "alt-home", "antigravity-cli");
    const missingSessId = "bb74eac9-b6fc-4f9d-9f28-f40eab24a08e";
    mkdirSync(join(defaultHome, "conversations"), { recursive: true });
    mkdirSync(join(altHome, "conversations"), { recursive: true });
    writeFileSync(join(defaultHome, "conversations", `${missingSessId}.db`), "stub");

    assert.equal(
      detectAntigravitySessionMissReason(missingSessId, altHome, [defaultHome, altHome]),
      "account-switched",
      "must detect session stored in another account's home",
    );
    assert.equal(
      detectAntigravitySessionMissReason("00000000-0000-0000-0000-000000000000", altHome, [defaultHome, altHome]),
      "session-missing",
    );
    assert.ok(formatAntigravityCarryoverNotice("account-switched").includes("账号"));
    assert.ok(formatAntigravityCarryoverNotice("session-missing").includes("历史上下文"));

    assert.equal(
      buildAntigravityCarryoverPrompt([], "hello", { reason: "session-missing" }),
      null,
      "empty persisted history must return null so prompt stays untouched",
    );

    const sampleMessages = [
      {
        id: "u1",
        sessionId: "s-carry",
        role: "user" as const,
        content: [{ kind: "text", text: "开始制作上海陆家嘴的视频，图片使用gflow制作" }],
        createdAt: 1000,
      },
      {
        id: "a1",
        sessionId: "s-carry",
        role: "assistant" as const,
        content: {
          blocks: [
            { kind: "thinking", text: "Internal reasoning should be omitted" },
            { kind: "tool_use", toolCallId: "t1", toolName: "Bash", input: { cmd: "gflow" }, status: "done", result: "Total: 16" },
            { kind: "text", text: "已生成 16 张贴图。" },
            { kind: "error", message: "Individual quota reached." },
          ],
          turnMeta: { startedAt: 1000, endedAt: 2000 },
        },
        createdAt: 1500,
      },
    ];
    const formattedA1 = formatMessageRecordForCarryover(sampleMessages[1]!);
    assert.ok(!formattedA1.includes("Internal reasoning"), "thinking must be omitted");
    assert.ok(formattedA1.includes("Tool Bash (done)"), "tool_use summary must be kept");
    assert.ok(formattedA1.includes("已生成 16 张贴图"), "assistant blocks wrapped in { blocks, turnMeta } must unwrap");
    assert.ok(formattedA1.includes("Individual quota reached"), "trailing error must be preserved");

    const wrapped = buildAntigravityCarryoverPrompt(sampleMessages, "继续任务", {
      reason: "account-switched",
    });
    assert.ok(wrapped !== null);
    assert.ok(wrapped.includes("<restored_conversation_context>"));
    assert.ok(wrapped.includes("switched Antigravity accounts"));
    assert.ok(wrapped.includes("开始制作上海陆家嘴的视频"));
    assert.ok(wrapped.includes("<current_user_message>\n继续任务\n</current_user_message>"));

    // Budget truncation keeps initial user request anchor + newest turns
    const manyMessages = [
      {
        id: "u-init",
        sessionId: "s-carry",
        role: "user" as const,
        content: [{ kind: "text", text: "INITIAL_GOAL_ANCHOR: build Lujiazui 3D scene" }],
        createdAt: 100,
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        id: `m-${idx}`,
        sessionId: "s-carry",
        role: (idx % 2 === 0 ? "assistant" : "user") as "assistant" | "user",
        content: [{ kind: "text", text: `TURN_${idx}_` + "x".repeat(400) }],
        createdAt: 200 + idx,
      })),
    ];
    const truncated = buildAntigravityCarryoverPrompt(manyMessages, "继续", {
      reason: "session-missing",
      maxChars: 1200,
    });
    assert.ok(truncated !== null);
    assert.ok(truncated.includes("INITIAL_GOAL_ANCHOR"), "must retain initial user goal when older turns are trimmed");
    assert.ok(truncated.includes("TURN_11_"), "must retain newest turn");
    assert.ok(truncated.includes("earlier turns omitted"));
  } finally {
    rmSync(carryRoot, { recursive: true, force: true });
  }

  // 11. AcpHostPool: LRU eviction (skipping active hosts), idle expiration, and disposeAll
  {
    let clock = 1_000;
    const disposed: Array<{ id: string; tag: string; reason: AcpHostDisposeReason }> = [];
    const pool = new AcpHostPool<{ tag: string }>({
      idleTtlMs: 40,
      maxLiveHosts: 3,
      now: () => clock,
      onDispose: (id, host, reason) => disposed.push({ id, tag: host.tag, reason }),
    });

    const h1 = { tag: "h1" };
    const h2 = { tag: "h2" };
    const h3 = { tag: "h3" };
    const h4 = { tag: "h4" };

    // Open s1 (t=1000) -> release (t=1010)
    pool.insertActive("s1", h1);
    clock = 1_010;
    pool.release("s1", h1);

    // Open s2 (t=1020) -> release (t=1030)
    clock = 1_020;
    pool.insertActive("s2", h2);
    clock = 1_030;
    pool.release("s2", h2);

    // Touch s1 so s2 becomes the LRU idle host
    clock = 1_040;
    assert.equal(pool.acquire("s1"), h1);
    clock = 1_050;
    pool.release("s1", h1);

    // Open s3 (t=1060) — stays active; size is now 3 (at cap), nothing evicted
    clock = 1_060;
    pool.insertActive("s3", h3);
    assert.equal(pool.size, 3);
    assert.equal(disposed.length, 0);

    // Open s4 (t=1070) — exceeds cap of 3; must evict LRU idle s2 (NOT active s3 or newer s1)
    clock = 1_070;
    pool.insertActive("s4", h4);
    assert.equal(pool.size, 3);
    assert.deepEqual(disposed, [{ id: "s2", tag: "h2", reason: "lru" }]);
    assert.equal(pool.get("s1"), h1);
    assert.equal(pool.get("s3"), h3);
    assert.equal(pool.get("s4"), h4);

    // Release s3 (t=1080) — size=3, stays warm
    clock = 1_080;
    pool.release("s3", h3);
    assert.equal(pool.size, 3);

    // Active s4 must NOT be reaped even after idleTtlMs elapses
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(pool.get("s4"), h4, "active host must survive idle timeout");
    assert.equal(pool.get("s1"), undefined, "idle s1 should be reaped after idleTtlMs");
    assert.equal(pool.get("s3"), undefined, "idle s3 should be reaped after idleTtlMs");
    assert.ok(disposed.some((d) => d.id === "s1" && d.reason === "idle"));
    assert.ok(disposed.some((d) => d.id === "s3" && d.reason === "idle"));

    // disposeAll cleans up remaining active host
    pool.disposeAll();
    assert.equal(pool.size, 0);
    assert.ok(disposed.some((d) => d.id === "s4" && d.reason === "dispose-all"));

    // removeIfMatch removes without calling onDispose
    const countBefore = disposed.length;
    const h5 = { tag: "h5" };
    pool.insertActive("s5", h5);
    assert.equal(pool.removeIfMatch("s5", { tag: "other" }), false);
    assert.equal(pool.removeIfMatch("s5", h5), true);
    assert.equal(pool.size, 0);
    assert.equal(disposed.length, countBefore);
  }

  // 12. Background-command tracker (run_command backgrounding, live .log tailing,
  //     transcript.jsonl SYSTEM_MESSAGE completion, manage_task status/kill,
  //     turn-finalize preservation, and dispose honesty)
  const bgRoot = mkdtempSync(join(tmpdir(), "mcode-agy-bgtask-"));
  try {
    // Pure parser unit checks
    assert.equal(isManageTaskTool("manage_task"), true);
    assert.equal(isManageTaskTool("run_command"), false);
    const sampleLogPath = join(bgRoot, "sample-task-1.log");
    const sampleLogUrl = pathToFileURL(sampleLogPath).href;
    assert.equal(resolveAgyLogFilePath(`${sampleLogUrl}.`), sampleLogPath);

    const parsedBg = parseAgyBackgroundNotice(
      `Tool is running as a background task with task id: conv-bg/task-1\n` +
        `Task logs are available at: ${sampleLogUrl}\n` +
        `Log output:\nbooting worker...\n`,
    );
    assert.equal(parsedBg?.taskId, "conv-bg/task-1");
    assert.equal(parsedBg?.logFile, sampleLogPath);
    assert.equal(parsedBg?.initialLog, "booting worker...");

    const parsedOk = parseAgyTaskCompletionMessage(
      'Task id "conv-bg/task-1" finished with result:\nCommand exited with code 0.\nLog: file:///tmp/task-1.log',
    );
    assert.equal(parsedOk?.taskId, "conv-bg/task-1");
    assert.equal(parsedOk?.status, "completed");
    assert.equal(parsedOk?.exitCode, 0);

    const parsedFail = parseAgyTaskCompletionMessage(
      'Task id "conv-bg/task-2" finished with result:\nCommand exited with code 2.\nTraceback...',
    );
    assert.equal(parsedFail?.taskId, "conv-bg/task-2");
    assert.equal(parsedFail?.status, "failed");
    assert.equal(parsedFail?.exitCode, 2);
    assert.equal(parsedFail?.error, "Exited with code 2");

    // End-to-end tracker + AntigravityMessageAdapter integration
    const acpSessionId = "conv-bg-live";
    const tasksDir = join(bgRoot, "brain", acpSessionId, ".system_generated", "tasks");
    const logsDir = join(bgRoot, "brain", acpSessionId, ".system_generated", "logs");
    mkdirSync(tasksDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });
    const logFile1 = join(tasksDir, "task-1.log");
    const logFile2 = join(tasksDir, "task-2.log");
    const transcriptFile = join(logsDir, "transcript.jsonl");
    writeFileSync(logFile1, "step 1: starting collector\n", "utf8");
    writeFileSync(logFile2, "starting worker 2\n", "utf8");
    writeFileSync(transcriptFile, "", "utf8");

    const bgEvents: RuntimeEvent[] = [];
    const lastBashTasks = () => {
      for (let i = bgEvents.length - 1; i >= 0; i--) {
        const ev = bgEvents[i];
        if (ev?.type === "bash-tasks.update") return ev.tasks;
      }
      return [];
    };

    const tracker = new AntigravityBackgroundTaskTracker({
      sessionId: "sess-agy-bg",
      acpSessionId,
      appDataRoot: bgRoot,
      emit: (e) => bgEvents.push(e),
      pollMs: 60_000, // drive polls deterministically in smoke
    });
    const bgCtx = {
      emit: (e: RuntimeEvent) => bgEvents.push(e),
      log: { info: () => {}, warn: () => {}, error: () => {} },
    } as unknown as ProviderContext;
    const bgAdapter = new AntigravityMessageAdapter({
      sessionId: "sess-agy-bg",
      acpSessionId,
      cwd: bgRoot,
      appDataRoot: bgRoot,
      backgroundTasks: tracker,
      ctx: bgCtx,
      snapshot: new FileSnapshot("sess-agy-bg"),
      abortSignal: new AbortController().signal,
    });

    // (a) Foreground command failing with non-zero exit code
    bgAdapter.handleSessionNotification({
      sessionId: acpSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-fg-fail",
        title: "run_command",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: "python bad.py" },
      },
    });
    assert.equal(lastBashTasks().find((t) => t.taskId === "tc-fg-fail")?.status, "running");

    bgAdapter.handleSessionNotification({
      sessionId: acpSessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-fg-fail",
        title: "run_command",
        kind: "execute",
        status: "completed",
        rawOutput: { combinedOutput: "SyntaxError: invalid syntax\n", exitCode: 1 },
      },
    });
    const fgFailSnap = lastBashTasks().find((t) => t.taskId === "tc-fg-fail");
    assert.equal(fgFailSnap?.status, "failed");
    assert.equal(fgFailSnap?.exitCode, 1);
    assert.ok(fgFailSnap?.output?.includes("SyntaxError"));

    // (b) Backgrounded run_command handoff + live log polling + survives finalize()
    const fileUrl1 = pathToFileURL(logFile1).href;
    bgAdapter.handleSessionNotification({
      sessionId: acpSessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-bg-1",
        title: "run_command",
        kind: "execute",
        status: "in_progress",
        rawInput: { CommandLine: "python tools/run_w2_collect.py", WaitMsBeforeAsync: 500 },
      },
    });
    bgAdapter.handleSessionNotification({
      sessionId: acpSessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-bg-1",
        title: "run_command",
        kind: "execute",
        status: "completed",
        rawOutput:
          `Tool is running as a background task with task id: ${acpSessionId}/task-1\n` +
          `Task logs are available at: ${fileUrl1}\n`,
      },
    });
    // End the turn — backgrounded task MUST remain running
    await bgAdapter.finalize("end_turn");
    const afterFinalize = lastBashTasks().find((t) => t.taskId === `${acpSessionId}/task-1`);
    assert.equal(afterFinalize?.status, "running");
    assert.equal(afterFinalize?.isBackgrounded, true);

    // Poll live log file updates
    writeFileSync(logFile1, "step 1: starting collector\nstep 2: 12/54 done\n", "utf8");
    await tracker.pollOnce();
    const afterPoll1 = lastBashTasks().find((t) => t.taskId === `${acpSessionId}/task-1`);
    assert.equal(afterPoll1?.status, "running");
    assert.ok(afterPoll1?.output?.includes("12/54 done"));

    // (c) Second background task (crashes with exit code 2 via transcript.jsonl)
    const fileUrl2 = `file:///${logFile2.replace(/\\/g, "/")}`;
    tracker.onBashToolStart("tc-bg-2", "python worker2.py", false);
    tracker.onBashToolEnd(
      "tc-bg-2",
      false,
      `Tool is running as a background task with task id: ${acpSessionId}/task-2\nTask logs are available at: ${fileUrl2}\n`,
    );
    writeFileSync(logFile2, "starting worker 2\nRuntimeError: boom\n", "utf8");

    // Append SYSTEM_MESSAGE completion entries for task-1 (exit 0) and task-2 (exit 2)
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: `[Message] sender=${acpSessionId}/task-1 content=Task id "${acpSessionId}/task-1" finished with result:\nCommand exited with code 0.\nLog: ${fileUrl1}`,
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          content: `[Message] sender=${acpSessionId}/task-2 content=Task id "${acpSessionId}/task-2" finished with result:\nCommand exited with code 2.\nLog: ${fileUrl2}`,
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await tracker.pollOnce();
    const settled1 = lastBashTasks().find((t) => t.taskId === `${acpSessionId}/task-1`);
    const settled2 = lastBashTasks().find((t) => t.taskId === `${acpSessionId}/task-2`);
    assert.equal(settled1?.status, "completed");
    assert.equal(settled1?.exitCode, 0);
    assert.equal(settled2?.status, "failed");
    assert.equal(settled2?.exitCode, 2);
    assert.ok(settled2?.output?.includes("RuntimeError: boom"));

    // (d) manage_task kill settles running task-3 immediately
    tracker.onBashToolStart("tc-bg-3", "npm run dev", true);
    tracker.onBashToolEnd(
      "tc-bg-3",
      false,
      `Tool is running as a background task with task id: ${acpSessionId}/task-3\n`,
    );
    assert.equal(lastBashTasks().find((t) => t.taskId === `${acpSessionId}/task-3`)?.status, "running");
    tracker.onManageTask({ Action: "kill", TaskId: `${acpSessionId}/task-3` }, "completed", "Killed task");
    assert.equal(lastBashTasks().find((t) => t.taskId === `${acpSessionId}/task-3`)?.status, "killed");

    // (e) dispose() honestly marks still-running task-4 as killed
    tracker.onBashToolStart("tc-bg-4", "python server.py", true);
    tracker.onBashToolEnd(
      "tc-bg-4",
      false,
      `Tool is running as a background task with task id: ${acpSessionId}/task-4\n`,
    );
    tracker.dispose();
    assert.equal(lastBashTasks().find((t) => t.taskId === `${acpSessionId}/task-4`)?.status, "killed");
  } finally {
    rmSync(bgRoot, { recursive: true, force: true });
  }

  // ── `call_mcp_tool` unwrapping & reject_once preference ──
  const normMcp = normalizeAgyToolCall({
    kind: "execute",
    name: "call_mcp_tool",
    title: "Call MCP tool",
    rawInput: {
      ServerName: "mcode-bot",
      ToolName: "bot_worker_start",
      Arguments: { projectId: "proj_1", title: "Inspect", spec: "Read README" },
    },
  });
  assert.equal(normMcp.toolName, "mcp__mcode-bot__bot_worker_start");
  assert.deepEqual(normMcp.input, { projectId: "proj_1", title: "Inspect", spec: "Read README" });
  assert.equal(normMcp.isMutation, false);
  assert.equal(normMcp.isRead, false);

  // Also unwrap when ACP replaces the wrapper name with `<server>/<tool>`
  const normMcpTitled = normalizeAgyToolCall({
    kind: "execute",
    title: "mcode-bot/bot_worker_start",
    rawInput: {
      ServerName: "mcode-bot",
      ToolName: "bot_worker_start",
      Arguments: { projectId: "proj_1" },
    },
  });
  assert.equal(normMcpTitled.toolName, "mcp__mcode-bot__bot_worker_start");
  assert.deepEqual(normMcpTitled.input, { projectId: "proj_1" });

  // Two-phase tool_call (kind=execute, no rawInput) -> tool_call_update with ServerName/ToolName
  const mcpUnwrapEvents: RuntimeEvent[] = [];
  const mcpApprovalCalls: Array<{ toolName: string; input: unknown }> = [];
  const mcpUnwrapAdapter = new AntigravityMessageAdapter({
    sessionId: "s-mcp-unwrap",
    acpSessionId: "agy-sess-mcp",
    cwd: process.cwd(),
    model: "gemini-4-neon",
    permissionMode: "default",
    ctx: {
      emit: (e) => mcpUnwrapEvents.push(e),
      log: { info: () => {}, warn: () => {}, error: () => {} },
      requestApproval: async (req) => {
        mcpApprovalCalls.push({ toolName: req.toolName, input: req.input });
        return { allow: false };
      },
    },
    snapshot: new FileSnapshot(),
    abortSignal: new AbortController().signal,
  });
  mcpUnwrapAdapter.handleSessionNotification({
    sessionId: "agy-sess-mcp",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "tc-mcp-1",
      kind: "execute",
      name: "call_mcp_tool",
      title: "call_mcp_tool",
      status: "in_progress",
    },
  });
  mcpUnwrapAdapter.handleSessionNotification({
    sessionId: "agy-sess-mcp",
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-mcp-1",
      kind: "execute",
      status: "in_progress",
      rawInput: {
        ServerName: "mcode-bot",
        ToolName: "bot_worker_start",
        Arguments: { projectId: "proj_1", title: "Do work" },
      },
    },
  });
  const upgradedMcpCall = mcpUnwrapEvents.findLast(
    (e): e is Extract<RuntimeEvent, { type: "tool.use.update" }> =>
      e.type === "tool.use.update" && e.toolCallId === "tc-mcp-1",
  );
  assert.equal(upgradedMcpCall?.toolName, "mcp__mcode-bot__bot_worker_start");

  // Even when `reject_always` appears before `reject_once`, single denial MUST select `reject_once`.
  const denyDecision = await mcpUnwrapAdapter.handlePermissionRequest(
    {
      sessionId: "agy-sess-mcp",
      toolCall: {
        toolCallId: "tc-mcp-perm-1",
        kind: "execute",
        name: "call_mcp_tool",
        title: "mcode-bot/bot_worker_start",
        rawInput: {
          ServerName: "mcode-bot",
          ToolName: "bot_worker_start",
          Arguments: { projectId: "proj_1", title: "Do work" },
        },
      },
      options: [
        { optionId: "deny-always", name: "Always deny", kind: "reject_always" },
        { optionId: "deny-once", name: "Deny once", kind: "reject_once" },
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      ],
    },
    new AbortController().signal,
  );
  assert.deepEqual(denyDecision, { outcome: { outcome: "selected", optionId: "deny-once" } });
  assert.equal(mcpApprovalCalls.length, 1);
  assert.equal(mcpApprovalCalls[0]?.toolName, "mcp__mcode-bot__bot_worker_start");
  assert.deepEqual(mcpApprovalCalls[0]?.input, { projectId: "proj_1", title: "Do work" });

  // Auto-approved `mcode-bot` tool wrapped in `call_mcp_tool` bypasses approval prompt cleanly.
  const autoDecision = await mcpUnwrapAdapter.handlePermissionRequest(
    {
      sessionId: "agy-sess-mcp",
      toolCall: {
        toolCallId: "tc-mcp-perm-2",
        kind: "execute",
        name: "call_mcp_tool",
        title: "call_mcp_tool",
        rawInput: {
          ServerName: "mcode-bot",
          ToolName: "bot_project_list",
          Arguments: {},
        },
      },
      options: [
        { optionId: "deny-once", name: "Deny once", kind: "reject_once" },
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      ],
    },
    new AbortController().signal,
  );
  assert.deepEqual(autoDecision, { outcome: { outcome: "selected", optionId: "allow-once" } });
  assert.equal(mcpApprovalCalls.length, 1, "auto-approved bot tool must not prompt");

  // ── WinCred identity matching & email extraction (prevents cross-account overwrite) ──
  const toB64 = (obj: unknown) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
  const makeJwt = (payload: Record<string, unknown>) =>
    `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

  const credA1 = toB64({
    access_token: "tok-a-1",
    refresh_token: "rt-a",
    id_token: makeJwt({ email: "alice@example.com" }),
  });
  const credA2 = toB64({
    access_token: "tok-a-2",
    refresh_token: "rt-a",
    id_token: makeJwt({ email: "alice@example.com" }),
  });
  const credB = toB64({
    access_token: "tok-b-1",
    refresh_token: "rt-b",
    id_token: makeJwt({ email: "bob@example.com" }),
  });
  const opaque1 = Buffer.from("opaque-blob-1", "utf8").toString("base64");
  const opaque2 = Buffer.from("opaque-blob-2", "utf8").toString("base64");
  const utf16Email = Buffer.from("user=carol@example.com", "utf16le").toString("base64");

  assert.equal(extractEmailHintFromCredentialBase64(credA1), "alice@example.com");
  assert.equal(extractEmailHintFromCredentialBase64(utf16Email), "carol@example.com");
  assert.equal(credentialsMatchSameAccount(credA1, credA2, "alice@example.com"), true);
  assert.equal(credentialsMatchSameAccount(credA1, credB, "alice@example.com"), false);
  assert.equal(credentialsMatchSameAccount(credA1, credB, "Google OAuth"), false);
  assert.equal(credentialsMatchSameAccount(opaque1, opaque2, "Google OAuth"), false);
  assert.equal(credentialsMatchSameAccount(opaque1, opaque1, "Google OAuth"), true);

  // Dual-slot WinCred helpers (agy <1.6 legacy vs agy ≥1.6 unified) + nested token.refresh_token
  assert.equal(getWinCredTargetName("legacy"), "gemini:antigravity");
  assert.equal(getWinCredTargetName("unified"), "gemini:antigravity-unified");
  assert.equal(getWinCredUserName("legacy"), null);
  assert.equal(getWinCredUserName("unified"), "antigravity-unified");
  const agyLegacyBlob = toB64({
    token: { access_token: "at-1", refresh_token: "rt-nested-a", expiry: "2026-12-30T10:00:00Z" },
    auth_method: "consumer",
    id_token_email: "alice@example.com",
  });
  const agyUnifiedBlob1 = toB64({
    token: { access_token: "at-2", refresh_token: "rt-nested-b", expiry: "2026-12-30T10:00:00Z" },
    auth_method: "consumer",
    unified: true,
    id_token_email: "bob@example.com",
    tier_display_name: "Google AI Pro",
  });
  const agyUnifiedBlob2 = toB64({
    token: { access_token: "at-3", refresh_token: "rt-nested-b", expiry: "2026-12-30T11:00:00Z" },
    auth_method: "consumer",
    unified: true,
    id_token_email: "bob@example.com",
  });
  const agyUnifiedOtherRt = toB64({
    token: { access_token: "at-4", refresh_token: "rt-nested-other", expiry: "2026-12-30T11:00:00Z" },
    auth_method: "consumer",
    unified: true,
    id_token_email: "bob@example.com",
  });
  assert.equal(inferCredentialTargetFromBase64(agyLegacyBlob), "legacy");
  assert.equal(inferCredentialTargetFromBase64(agyUnifiedBlob1), "unified");
  assert.equal(extractRefreshTokenFromCredentialBase64(agyUnifiedBlob1), "rt-nested-b");
  assert.equal(credentialsMatchSameAccount(agyUnifiedBlob1, agyUnifiedBlob2, "bob@example.com"), true);
  assert.equal(credentialsMatchSameAccount(agyUnifiedBlob1, agyUnifiedOtherRt, "bob@example.com"), false);
  assert.equal(credentialsMatchSameAccount(agyLegacyBlob, agyUnifiedBlob1, "alice@example.com"), false);

  // 9. agy ≥1.6 login invocation switch (`agy login --no-browser` replaces the
  //    legacy `agy acp --login`, which refuses when a unified session exists).
  const modern = resolveAgyLoginInvocation("1.6.6");
  assert.equal(modern.modernLogin, true, "1.6.6 must use the modern login command");
  assert.deepEqual(modern.args, ["login", "--no-browser"]);
  const legacy = resolveAgyLoginInvocation("1.5.5");
  assert.equal(legacy.modernLogin, false, "1.5.5 must keep the legacy acp --login flow");
  assert.deepEqual(legacy.args, ["acp", "--login"]);
  const unknownVersion = resolveAgyLoginInvocation(null);
  assert.equal(unknownVersion.modernLogin, false, "unknown version must fall back to legacy");
  const boundary = resolveAgyLoginInvocation("1.6.0");
  assert.equal(boundary.modernLogin, true, "1.6.0 itself is the modern boundary");

  // 10. The OAuth URL printed by `agy login --no-browser` (verbatim shape from
  //     agy 1.6.6, indented on its own line) must pass parseAgyLoginLink.
  const liveUrl =
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com&code_challenge=1KDa5uUic5PtmXCxXc3wY6qA-8Z7lqEForFiURZyzD0&code_challenge_method=S256&prompt=consent&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fflexible-api&state=rDw3hbOUmb6ONh53oX_D2w";
  const parsedLink = parseAgyLoginLink(`Open this URL in a browser to sign in with Google:\n\n  ${liveUrl}\n`);
  assert.equal(parsedLink, liveUrl, "agy login --no-browser URL must be captured");
  assert.equal(
    parseAgyLoginLink(
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A43123%2Fauth%2Fcallback&state=abc123",
    ),
    null,
    "loopback redirect_uri must be rejected (not the antigravity.google callback)",
  );
  assert.equal(
    parseAgyLoginLink("https://evil.com/o/oauth2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s"),
    null,
    "non-Google origin must be rejected",
  );

  // 11. agy 1.6.x unified-session refusal translates to an actionable message.
  const refusal = formatAgyLoginFailure(
    "\nunified Google session is active; run 'agy login' to sign in again\n",
    1,
    { beforeLink: true },
  );
  assert.ok(refusal.includes("统一登录会话"), "unified-session refusal must be translated");
  assert.ok(!refusal.includes("unified Google session is active"), "raw English must not leak");
  assert.equal(
    formatAgyLoginFailure("Error: login cancelled: no authorization code was entered", 1, {
      beforeLink: true,
    }).length > 0,
    true,
  );

  // 12. Unified account resolution order (skipping BOT_HOME_PROJECT_ID) and
  //     cascade cleanup on deleteAntigravityAccount (sessions + bots +
  //     automations + antigravity.projectAccounts).
  smokeRepoState.reset();
  smokeBotRepoState.reset();
  smokeBroadcasts.reset();
  smokeRepoState.settings.set(
    "antigravity.accounts",
    JSON.stringify([
      { id: "acc-a", name: "Account A", method: "gemini-api-key", createdAt: 1 },
      { id: "acc-b", name: "Account B", method: "gemini-api-key", createdAt: 2 },
    ]),
  );
  smokeRepoState.settings.set("antigravity.activeAccountId", "acc-b");
  smokeRepoState.settings.set(
    ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY,
    JSON.stringify({
      [BOT_HOME_PROJECT_ID]: "acc-a",
      "proj-1": "acc-a",
      "proj-orphan": "deleted-ghost",
    }),
  );

  // Explicit live session binding wins.
  assert.equal(resolveAntigravityAccountId("acc-a", "proj-1"), "acc-a");
  assert.equal(resolveAntigravityAccountId("acc-a", BOT_HOME_PROJECT_ID), "acc-a");
  // Real project preference applies when session binding is absent or orphaned.
  assert.equal(resolveAntigravityAccountId(null, "proj-1"), "acc-a");
  assert.equal(resolveAntigravityAccountId("deleted-ghost", "proj-1"), "acc-a");
  // BOT_HOME_PROJECT_ID must be ignored so Bot turns follow activeAccountId.
  assert.equal(resolveAntigravityAccountId(null, BOT_HOME_PROJECT_ID), "acc-b");
  assert.equal(resolveAntigravityAccountId("deleted-ghost", BOT_HOME_PROJECT_ID), "acc-b");
  // Orphan project preference falls through to activeAccountId.
  assert.equal(resolveAntigravityAccountId(null, "proj-orphan"), "acc-b");
  // Orphan activeAccountId falls through to default.
  smokeRepoState.settings.set("antigravity.activeAccountId", "deleted-ghost");
  assert.equal(resolveAntigravityAccountId(null, BOT_HOME_PROJECT_ID), "default");

  // Seed sessions, bots, automations referencing both acc-a (deleted) and acc-b (kept).
  // Explicitly pin WinCred owners to "default" so this headless test NEVER touches
  // the host machine's real Windows Credential Manager.
  smokeRepoState.settings.set("antigravity.winCredOwnerId", "default");
  smokeRepoState.settings.set("antigravity.winCredUnifiedOwnerId", "default");
  smokeRepoState.settings.set("antigravity.activeAccountId", "acc-a");
  smokeRepoState.sessions.set("s1", { id: "s1", antigravityAccountId: "acc-a" });
  smokeRepoState.sessions.set("s2", { id: "s2", antigravityAccountId: "acc-b" });
  smokeBotRepoState.bots.set("b1", { id: "b1", antigravityAccountId: "acc-a" });
  smokeBotRepoState.bots.set("b2", { id: "b2", antigravityAccountId: "acc-b" });
  smokeRepoState.automations.set("a1", { id: "a1", antigravityAccountId: "acc-a" });
  smokeRepoState.automations.set("a2", { id: "a2", antigravityAccountId: "acc-b" });
  smokeRepoState.settings.set(
    ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY,
    JSON.stringify({
      [BOT_HOME_PROJECT_ID]: "acc-a",
      "proj-1": "acc-a",
      "proj-2": "acc-b",
    }),
  );

  const delRes = await deleteAntigravityAccount("acc-a");
  assert.equal(delRes.ok, true, "deleteAntigravityAccount must succeed");
  assert.equal(delRes.activeAccountId, "default", "deleting active account resets to default");
  assert.equal(smokeRepoState.sessions.get("s1")?.antigravityAccountId, null);
  assert.equal(smokeRepoState.sessions.get("s2")?.antigravityAccountId, "acc-b");
  assert.equal(smokeBotRepoState.bots.get("b1")?.antigravityAccountId, null);
  assert.equal(smokeBotRepoState.bots.get("b2")?.antigravityAccountId, "acc-b");
  assert.equal(smokeRepoState.automations.get("a1")?.antigravityAccountId, null);
  assert.equal(smokeRepoState.automations.get("a2")?.antigravityAccountId, "acc-b");
  const nextProjMap = JSON.parse(
    smokeRepoState.settings.get(ANTIGRAVITY_PROJECT_ACCOUNTS_SETTING_KEY) ?? "{}",
  ) as Record<string, string>;
  assert.deepEqual(nextProjMap, { "proj-2": "acc-b" });
  assert.equal(smokeBroadcasts.sessions.length, 1);
  assert.deepEqual(smokeBroadcasts.bots, ["b1"]);
  assert.deepEqual(smokeBroadcasts.automations, ["a1"]);

  // After acc-a is gone, deleting again fails cleanly.
  const delAgain = await deleteAntigravityAccount("acc-a");
  assert.equal(delAgain.ok, false);

  smokeRepoState.reset();
  smokeBotRepoState.reset();
  smokeBroadcasts.reset();

  console.log("antigravity-acp-smoke: ALL ASSERTIONS PASSED");
}

void run().catch((err) => {
  console.error(err);
  process.exit(1);
});
