import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageRecord } from "@contracts/session";
import type { ProviderCapabilities } from "@contracts/provider";
import {
  buildCarryoverSection,
  buildReferencedSessionsSection,
  cleanupOverflowContextFiles,
  composeTurnPromptWithContext,
  formatMessageRecordForCarryover,
  formatSessionHistorySlice,
  sliceMessagesUntil,
} from "@main/lib/historyCarryover.js";
import { sanitizeForkedSessionSettings } from "@main/lib/sessionForkSanitize.js";
import { addReadGuardAllowedRoot, guardReadPath } from "@main/lib/readGuard.js";
import {
  appendUniqueSessionTags,
  composePromptWithTags,
  makeContentTag,
  makeFileTag,
  makeSessionTag,
} from "@renderer/lib/contentTag.js";

function makeMsg(
  id: string,
  role: "user" | "assistant" | "system",
  content: unknown,
  createdAt = 1000,
): MessageRecord {
  return { id, sessionId: "sess_src", role, content, createdAt };
}

function run(): void {
  let passed = 0;
  const check = (cond: unknown, msg: string) => {
    assert.ok(cond, msg);
    passed++;
  };

  // ── 1. Formatting & non-recursive session attachments ──
  const nestedSessionMsg = makeMsg("m1", "user", [
    {
      kind: "attachment",
      attachmentKind: "session",
      preview: "Earlier Auth Discussion",
      content: "Earlier Auth Discussion",
      referencedSessionId: "sess_old",
    },
    { kind: "text", text: "Let's migrate to OAuth2." },
  ]);
  const formattedNested = formatMessageRecordForCarryover(nestedSessionMsg);
  check(
    formattedNested.includes("[Referenced Session: Earlier Auth Discussion]"),
    "nested session attachment should render as compact single-line tag",
  );
  check(
    formattedNested.includes("Let's migrate to OAuth2."),
    "user text next to session attachment should be preserved",
  );

  // ── 2. sliceMessagesUntil expands through trailing assistant messages ──
  const convo: MessageRecord[] = [
    makeMsg("u1", "user", [{ kind: "text", text: "Turn 1" }], 100),
    makeMsg("a1", "assistant", [{ kind: "text", text: "Reply 1A" }], 110),
    makeMsg("a2", "assistant", [{ kind: "text", text: "Reply 1B" }], 120),
    makeMsg("u2", "user", [{ kind: "text", text: "Turn 2" }], 200),
    makeMsg("a3", "assistant", [{ kind: "text", text: "Reply 2" }], 210),
  ];
  const slicedAtU1 = sliceMessagesUntil(convo, "u1");
  check(slicedAtU1.length === 3, "cutoff at u1 must include a1 and a2");
  check(slicedAtU1[2]?.id === "a2", "cutoff ends at last assistant message of turn 1");
  const slicedPlanTail = sliceMessagesUntil(convo, "plan_tail_a1");
  check(slicedPlanTail.length === 3, "plan_tail_ prefix must normalize to a1 and expand to a2");

  // ── 3. Budget truncation, earlier-plan preservation & overflow file ──
  const tempRoot = mkdtempSync(join(tmpdir(), "mcode-cross-smoke-"));
  const overflowDir = join(tempRoot, "session-contexts");
  try {
    const longMessages: MessageRecord[] = [
      makeMsg("u-init", "user", [{ kind: "text", text: "GOAL_001: Refactor payment gateway" }], 100),
      makeMsg("a-plan", "assistant", [{ kind: "plan", plan: "PLAN_ALPHA: Step 1 -> Step 2 -> Step 3" }], 150),
      ...Array.from({ length: 14 }, (_, idx) =>
        makeMsg(
          `m-${idx}`,
          idx % 2 === 0 ? "user" : "assistant",
          [{ kind: "text", text: `MSG_${idx}_` + "y".repeat(360) }],
          200 + idx * 10,
        ),
      ),
    ];

    const slice = formatSessionHistorySlice(longMessages, {
      maxChars: 1400,
      overflowDir,
      sessionId: "sess_long",
      title: "Payment Refactor",
      providerId: "claude-sdk",
    });
    check(slice !== null, "long history slice must not be null");
    check(slice!.omittedCount > 0, "earlier turns must be omitted when exceeding budget");
    check(slice!.body.includes("GOAL_001"), "initial user request anchor must be retained");
    check(slice!.body.includes("PLAN_ALPHA"), "earlier plan block omitted from tail must be preserved");
    check(slice!.body.includes("MSG_13_"), "newest message must be kept");
    check(slice!.overflowPath !== null, "overflow transcript file must be written");
    check(existsSync(slice!.overflowPath!), "overflow transcript file must exist on disk");
    const overflowContent = readFileSync(slice!.overflowPath!, "utf8");
    check(
      overflowContent.includes("GOAL_001") && overflowContent.includes("MSG_0_") && overflowContent.includes("MSG_13_"),
      "overflow markdown must contain the full conversation",
    );
    check(
      slice!.body.includes(slice!.overflowPath!),
      "omission notice must guide model to the overflow file path",
    );

    // ── 4. readGuard whitelist for overflowDir in isolated mode ──
    const projectDir = join(tempRoot, "my-project");
    const outsideFile = join(tempRoot, "secret.txt");
    check(
      guardReadPath(projectDir, outsideFile) !== null,
      "unrelated outside file must still be blocked by readGuard",
    );
    addReadGuardAllowedRoot(overflowDir);
    check(
      guardReadPath(projectDir, slice!.overflowPath!) === null,
      "overflow transcript inside whitelisted session-contexts dir must be readable in isolated mode",
    );

    // ── 5. Overflow TTL cleanup ──
    const staleFile = join(overflowDir, "stale-old.md");
    writeFileSync(staleFile, "stale", "utf8");
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(staleFile, oldTime, oldTime);
    cleanupOverflowContextFiles(overflowDir, { force: true });
    check(!existsSync(staleFile), "expired overflow file (>7d) must be cleaned up");
    check(existsSync(slice!.overflowPath!), "fresh overflow file must survive cleanup");

    // ── 6. Multi-session references + carryover combined prompt composition ──
    const carryover = buildCarryoverSection(convo.slice(0, 3), {
      reason: "cross-provider-fork",
      sourceProviderId: "claude-sdk",
    });
    check(carryover !== null, "carryover section should build");
    check(
      carryover!.section.includes("<restored_conversation_context>") &&
        carryover!.section.includes('provider "claude-sdk"'),
      "cross-provider carryover note must identify source provider",
    );

    const refSec = buildReferencedSessionsSection(
      [
        {
          sessionId: "sess_a",
          title: "Backend API",
          providerId: "claude-sdk",
          messages: [makeMsg("ra1", "user", [{ kind: "text", text: "API schema v2" }])],
        },
        {
          sessionId: "sess_b",
          title: "Frontend Plan",
          providerId: "antigravity-acp",
          messages: [makeMsg("rb1", "assistant", [{ kind: "text", text: "Use React 19 form actions" }])],
        },
      ],
      { totalMaxChars: 8000, perSessionMaxChars: 4000, overflowDir },
    );
    check(refSec !== null && refSec.count === 2, "must assemble 2 referenced sessions");
    check(
      refSec!.section.includes('<referenced_session id="sess_a"') &&
        refSec!.section.includes('<referenced_session id="sess_b"'),
      "both referenced sessions must have structured XML wrappers",
    );

    const combined = composeTurnPromptWithContext("Combine these two designs", {
      carryover: carryover!.section,
      referencedSessions: refSec!.section,
    });
    const idxCarry = combined.indexOf("<restored_conversation_context>");
    const idxRef = combined.indexOf("<referenced_sessions>");
    const idxUser = combined.indexOf("<current_user_message>");
    check(
      idxCarry >= 0 && idxRef > idxCarry && idxUser > idxRef,
      "combined prompt order must be carryover -> referenced_sessions -> current_user_message",
    );
    check(
      composeTurnPromptWithContext("plain prompt", {}) === "plain prompt",
      "ordinary turns without context sections must return prompt verbatim",
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }

  // ── 7. Cross-provider fork slot sanitization ──
  const claudeCaps: ProviderCapabilities = {
    supportsApproval: true,
    supportsResume: true,
    supportsStreaming: true,
    supportsMcp: true,
    supportsAskUserQuestion: true,
    supportsCustomEndpoint: true,
    thinkingLevels: [
      { value: "default", label: "Auto" },
      { value: "high", label: "High" },
    ],
    permissionModes: [
      { value: "default", label: "Default" },
      { value: "plan", label: "Plan" },
    ],
  };
  const agyCaps: ProviderCapabilities = {
    supportsApproval: true,
    supportsResume: true,
    supportsStreaming: true,
    supportsMcp: true,
    supportsAskUserQuestion: true,
    supportsCustomEndpoint: false,
    thinkingLevels: [
      { value: "default", label: "Default" },
      { value: "high", label: "High" },
      { value: "max", label: "Max" },
    ],
    permissionModes: [
      { value: "default", label: "Default" },
      { value: "acceptEdits", label: "Edit Auto" },
    ],
  };
  const piCaps: ProviderCapabilities = {
    supportsApproval: true,
    supportsResume: true,
    supportsStreaming: true,
    supportsMcp: true,
    supportsAskUserQuestion: true,
    supportsCustomEndpoint: false,
    thinkingLevels: [
      { value: "off", label: "Off" },
      { value: "medium", label: "Med" },
      { value: "high", label: "High" },
    ],
    permissionModes: [
      { value: "default", label: "Default" },
      { value: "plan", label: "Plan" },
    ],
  };
  const codexCaps: ProviderCapabilities = {
    supportsApproval: true,
    supportsResume: true,
    supportsStreaming: true,
    supportsMcp: true,
    supportsAskUserQuestion: true,
    supportsCustomEndpoint: false,
    thinkingLevels: [
      { value: "default", label: "Default" },
      { value: "high", label: "High" },
    ],
    permissionModes: [
      { value: "read-only", label: "Read Only" },
      { value: "default", label: "Default" },
      { value: "full-access", label: "Full Access" },
    ],
  };

  const claudeSource = {
    providerId: "claude-sdk",
    model: "deepseek-v4-pro",
    effort: "default" as const,
    permissionMode: "plan" as const,
    customModelId: "cm_123",
    antigravityAccountId: null,
    envMode: "worktree" as const,
    wtStyle: "branch" as const,
    worktreePath: "D:/repo/.worktrees/feat-1",
  };

  // Claude -> Antigravity: customModelId cleared, plan mode coerced to default, model reset unless provided, worktree inherited
  const toAgy = sanitizeForkedSessionSettings({
    source: claudeSource,
    targetProvider: { id: "antigravity-acp", capabilities: agyCaps },
    input: { inheritWorktree: true, antigravityAccountId: "acct_2" },
  });
  check(toAgy.isCrossProvider === true, "Claude->Agy must mark cross-provider");
  check(toAgy.customModelId === null, "Claude customModelId must be stripped for Antigravity");
  check(toAgy.model === "default", "Claude model id must not leak into Antigravity");
  check(toAgy.permissionMode === "default", "Claude plan mode must coerce to default on Antigravity");
  check(toAgy.antigravityAccountId === "acct_2", "Antigravity account id should be accepted");
  check(
    toAgy.envMode === "worktree" && toAgy.worktreePath === claudeSource.worktreePath,
    "inheritWorktree=true must preserve source worktree path",
  );

  // Claude -> Pi: effort "default" is NOT in Pi's levels -> must fall back to "medium"
  const toPi = sanitizeForkedSessionSettings({
    source: claudeSource,
    targetProvider: { id: "pi-sdk", capabilities: piCaps },
    input: { model: "openai/gpt-5" },
  });
  check(toPi.effort === "medium", "Pi effort must fall back to medium when default is unsupported");
  check(toPi.model === "openai/gpt-5", "Explicit target model override must be preserved");
  check(toPi.customModelId === null && toPi.antigravityAccountId === null, "Foreign bindings cleared for Pi");
  check(toPi.envMode === "local" && toPi.worktreePath === null, "Without inherit/useWorktree, falls back to local");

  // Claude -> Codex: useWorktree creates fresh unmaterialized worktree
  const toCodex = sanitizeForkedSessionSettings({
    source: claudeSource,
    targetProvider: { id: "codex-sdk", capabilities: codexCaps },
    input: { useWorktree: true },
  });
  check(toCodex.permissionMode === "default", "Plan mode must coerce to default on Codex");
  check(
    toCodex.envMode === "worktree" && toCodex.worktreePath === null,
    "useWorktree=true must schedule a fresh worktree checkout",
  );

  // Same-provider Claude -> Claude preserves customModelId & model
  const sameClaude = sanitizeForkedSessionSettings({
    source: claudeSource,
    targetProvider: { id: "claude-sdk", capabilities: claudeCaps },
    input: {},
  });
  check(
    !sameClaude.isCrossProvider &&
      sameClaude.customModelId === "cm_123" &&
      sameClaude.model === "deepseek-v4-pro",
    "Same-provider Claude fork must preserve model and customModelId",
  );

  // ── 8. Renderer ContentTag helpers for session references ──
  const tag1 = makeSessionTag({
    sessionId: "sess_1",
    title: "Architecture Discussion",
    providerId: "claude-sdk",
    projectId: "proj_1",
  });
  const tagsWithSession = appendUniqueSessionTags(
    [makeFileTag("src/app.ts"), makeContentTag("long snippet")],
    [
      { sessionId: "sess_1", title: "Architecture Discussion", providerId: "claude-sdk", projectId: "proj_1" },
      { sessionId: "sess_1", title: "Duplicate", providerId: "claude-sdk", projectId: "proj_1" },
      { sessionId: "sess_cur", title: "Self", providerId: "antigravity-acp", projectId: "proj_1" },
    ],
    "sess_cur",
  );
  check(tag1.kind === "session" && tag1.sessionMeta?.sessionId === "sess_1", "makeSessionTag creates session tag");
  check(
    tagsWithSession.filter((t) => t.kind === "session").length === 1,
    "appendUniqueSessionTags must deduplicate and skip self-reference",
  );
  // Session-only tag with empty text yields empty prompt (requires user question)
  check(
    composePromptWithTags("", [tag1]) === "",
    "session-only tag with empty text must yield empty prompt so user is prompted to type an instruction",
  );
  check(
    composePromptWithTags("Follow up on this", [tag1]) === "Follow up on this",
    "session tag must NOT inline raw session content into composer prompt string",
  );

  console.log(`cross-provider-context-smoke: ALL ${passed} ASSERTIONS PASSED`);
}

run();
