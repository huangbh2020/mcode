/**
 * Headless smoke test for Antigravity Bot coordinator guard wiring:
 *  - Passes only `<appDataRoot>/mcp/mcode-bot` as `readOnlyAllowedDirs` (never other dirs)
 *  - Omits `readOnlyAllowedDirs` when `appDataRoot` is absent or relative
 *  - Tracks blocked tool metadata (`toolName`, `target`, `detail`, `count`)
 *  - Emits `BOT_COORD_GUARD_BLOCKED` error (and `turn.done` reason="error") when
 *    a turn ends without assistant prose after guard denial
 *  - Suppresses the fallback error when assistant prose was emitted, when the
 *    turn was interrupted, or when a fatal turn-failure notice was already sent
 *  - Verifies whitespace-only assistant chunks do not suppress the fallback error
 *  - Verifies `buildAntigravityBotMcpHint` includes `call_mcp_tool` & resolved path
 */
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent } from "../../packages/contracts/src/runtime.js";
import type { ProviderContext } from "../../packages/contracts/src/provider.js";
import { FileSnapshot } from "../../apps/desktop/src/main/lib/fileSnapshot.js";
import { checkBotCoordinatorBoundary } from "../../apps/desktop/src/main/bots/botCoordinatorGuard.js";
import {
  AntigravityMessageAdapter,
  BOT_COORD_GUARD_BLOCKED_CODE,
} from "../../apps/desktop/src/main/providers/antigravity-acp/AntigravityMessageAdapter.js";
import { buildAntigravityBotMcpHint } from "../../apps/desktop/src/main/providers/antigravity-acp/AntigravityAcpProvider.js";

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

function makeReadPermissionParams(acpSessionId: string, filePath: string, toolCallId = "tc-1") {
  return {
    sessionId: acpSessionId,
    toolCall: {
      toolCallId,
      kind: "read",
      name: "read_file",
      title: `Reading ${filePath}`,
      rawInput: { Path: filePath },
      locations: [{ path: filePath }],
    },
    options: [
      { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
      { optionId: "reject_once", kind: "reject_once", name: "Reject once" },
    ],
  };
}

async function main() {
  const workDir = await mkdtemp(join(tmpdir(), "mcode-agy-guard-smoke-"));
  const botHomeDir = join(workDir, "bots", "coord-bot");
  const appDataRoot = join(workDir, "antigravity-homes", "acct-1", "antigravity-cli");
  const mcodeBotSchemas = join(appDataRoot, "mcp", "mcode-bot");
  const mcodeBrowserSchemas = join(appDataRoot, "mcp", "mcode-browser");
  const schemaFile = join(mcodeBotSchemas, "bot_worker_start.json");
  const browserFile = join(mcodeBrowserSchemas, "click.json");
  const projectDir = join(workDir, "sample-project");

  try {
    await mkdir(botHomeDir, { recursive: true });
    await mkdir(mcodeBotSchemas, { recursive: true });
    await mkdir(mcodeBrowserSchemas, { recursive: true });
    await mkdir(projectDir, { recursive: true });
    await writeFile(schemaFile, "{}", "utf8");
    await writeFile(browserFile, "{}", "utf8");

    await check("buildAntigravityBotMcpHint mentions call_mcp_tool, ServerName, and exact schema dir", () => {
      const hint = buildAntigravityBotMcpHint(appDataRoot);
      assert.ok(hint.includes("call_mcp_tool"));
      assert.ok(hint.includes('ServerName: "mcode-bot"'));
      assert.ok(!hint.includes("mcp_mcode-bot_bot_worker_start"));
      assert.ok(hint.includes(mcodeBotSchemas));

      const fallback = buildAntigravityBotMcpHint(undefined);
      assert.ok(fallback.includes("antigravity-cli\\mcp\\mcode-bot"));
    });

    await check("adapter passes only <appDataRoot>/mcp/mcode-bot and allows mcode-bot schema read", async () => {
      const events: RuntimeEvent[] = [];
      const seenAllowedDirs: Array<ReadonlyArray<string> | undefined> = [];
      const ac = new AbortController();
      const adapter = new AntigravityMessageAdapter({
        sessionId: "sess-1",
        acpSessionId: "acp-1",
        cwd: botHomeDir,
        appDataRoot,
        permissionMode: "bypassPermissions",
        isBotCoordinator: true,
        coordGuardFn: (_sid, target) => {
          seenAllowedDirs.push(target.readOnlyAllowedDirs);
          return checkBotCoordinatorBoundary({
            botHomeDir,
            projects: [{ id: "p1", name: "proj", path: projectDir }],
            ...target,
          });
        },
        ctx: makeCtx(events),
        snapshot: new FileSnapshot(),
        abortSignal: ac.signal,
      });

      const res = await adapter.handlePermissionRequest(
        makeReadPermissionParams("acp-1", schemaFile),
        ac.signal,
      );
      assert.deepEqual(res, { outcome: { outcome: "selected", optionId: "allow_once" } });
      assert.deepEqual(seenAllowedDirs, [[mcodeBotSchemas]]);
      assert.equal(adapter.coordGuardDenialCount, 0);

      await adapter.finalize("end_turn");
      assert.ok(!events.some((e) => e.type === "error"));
      const done = events.find((e) => e.type === "turn.done");
      assert.equal(done?.type === "turn.done" ? done.reason : undefined, "end_turn");
    });

    await check("adapter omits readOnlyAllowedDirs when appDataRoot is missing or relative", async () => {
      for (const badRoot of [undefined, "", "antigravity-cli"]) {
        const events: RuntimeEvent[] = [];
        const seenAllowedDirs: Array<ReadonlyArray<string> | undefined> = [];
        const ac = new AbortController();
        const adapter = new AntigravityMessageAdapter({
          sessionId: "sess-bad",
          acpSessionId: "acp-bad",
          cwd: botHomeDir,
          appDataRoot: badRoot,
          isBotCoordinator: true,
          coordGuardFn: (_sid, target) => {
            seenAllowedDirs.push(target.readOnlyAllowedDirs);
            return checkBotCoordinatorBoundary({
              botHomeDir,
              projects: [],
              ...target,
            });
          },
          ctx: makeCtx(events),
          snapshot: new FileSnapshot(),
          abortSignal: ac.signal,
        });
        const res = await adapter.handlePermissionRequest(
          makeReadPermissionParams("acp-bad", schemaFile),
          ac.signal,
        );
        assert.deepEqual(res, { outcome: { outcome: "selected", optionId: "reject_once" } });
        assert.deepEqual(seenAllowedDirs, [undefined]);
      }
    });

    await check("guard denial without assistant text emits BOT_COORD_GUARD_BLOCKED and turn.done(error)", async () => {
      const events: RuntimeEvent[] = [];
      const ac = new AbortController();
      const adapter = new AntigravityMessageAdapter({
        sessionId: "sess-empty",
        acpSessionId: "acp-empty",
        cwd: botHomeDir,
        appDataRoot,
        isBotCoordinator: true,
        coordGuardFn: (_sid, target) =>
          checkBotCoordinatorBoundary({
            botHomeDir,
            projects: [{ id: "p1", name: "proj", path: projectDir }],
            ...target,
          }),
        ctx: makeCtx(events),
        snapshot: new FileSnapshot(),
        abortSignal: ac.signal,
      });

      const r1 = await adapter.handlePermissionRequest(
        makeReadPermissionParams("acp-empty", browserFile, "tc-1"),
        ac.signal,
      );
      const r2 = await adapter.handlePermissionRequest(
        makeReadPermissionParams("acp-empty", join(projectDir, "README.md"), "tc-2"),
        ac.signal,
      );
      assert.deepEqual(r1, { outcome: { outcome: "selected", optionId: "reject_once" } });
      assert.deepEqual(r2, { outcome: { outcome: "selected", optionId: "reject_once" } });
      assert.equal(adapter.coordGuardDenialCount, 2);
      assert.equal(adapter.lastCoordGuardDenial?.toolName, "Read");
      assert.equal(adapter.lastCoordGuardDenial?.target, join(projectDir, "README.md"));

      // Whitespace-only assistant chunk must NOT suppress the fallback error
      adapter.handleSessionNotification({
        sessionId: "acp-empty",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "   \n  " },
        },
      });

      await adapter.finalize("end_turn");
      const errEvent = events.find((e) => e.type === "error");
      assert.ok(errEvent && errEvent.type === "error");
      assert.equal(errEvent.code, BOT_COORD_GUARD_BLOCKED_CODE);
      assert.ok(errEvent.message.includes("Read"));
      assert.ok(errEvent.message.includes("README.md"));
      assert.ok(errEvent.message.includes("[x2]"));
      assert.ok(errEvent.message.includes("bot_worker_start"));

      const done = events.find((e) => e.type === "turn.done");
      assert.equal(done?.type === "turn.done" ? done.reason : undefined, "error");
    });

    await check("guard denial WITH assistant text does not emit fallback error", async () => {
      const events: RuntimeEvent[] = [];
      const ac = new AbortController();
      const adapter = new AntigravityMessageAdapter({
        sessionId: "sess-with-text",
        acpSessionId: "acp-with-text",
        cwd: botHomeDir,
        appDataRoot,
        isBotCoordinator: true,
        coordGuardFn: (_sid, target) =>
          checkBotCoordinatorBoundary({
            botHomeDir,
            projects: [],
            ...target,
          }),
        ctx: makeCtx(events),
        snapshot: new FileSnapshot(),
        abortSignal: ac.signal,
      });

      await adapter.handlePermissionRequest(
        makeReadPermissionParams("acp-with-text", browserFile),
        ac.signal,
      );
      assert.equal(adapter.coordGuardDenialCount, 1);

      adapter.handleSessionNotification({
        sessionId: "acp-with-text",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "I cannot access browser schemas directly; delegating to a Worker." },
        },
      });

      await adapter.finalize("end_turn");
      assert.ok(!events.some((e) => e.type === "error"));
      const done = events.find((e) => e.type === "turn.done");
      assert.equal(done?.type === "turn.done" ? done.reason : undefined, "end_turn");
    });

    await check("guard denial followed by user interrupt does not emit fallback error", async () => {
      const events: RuntimeEvent[] = [];
      const ac = new AbortController();
      const adapter = new AntigravityMessageAdapter({
        sessionId: "sess-int",
        acpSessionId: "acp-int",
        cwd: botHomeDir,
        appDataRoot,
        isBotCoordinator: true,
        coordGuardFn: (_sid, target) =>
          checkBotCoordinatorBoundary({
            botHomeDir,
            projects: [],
            ...target,
          }),
        ctx: makeCtx(events),
        snapshot: new FileSnapshot(),
        abortSignal: ac.signal,
      });

      await adapter.handlePermissionRequest(
        makeReadPermissionParams("acp-int", browserFile),
        ac.signal,
      );
      ac.abort();
      await adapter.finalize("interrupted");
      assert.ok(!events.some((e) => e.type === "error"));
      const done = events.find((e) => e.type === "turn.done");
      assert.equal(done?.type === "turn.done" ? done.reason : undefined, "interrupted");
    });

    console.log(`\nAll ${passed} Antigravity Bot guard smoke checks passed.`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("Smoke test failed:", err);
  process.exit(1);
});
