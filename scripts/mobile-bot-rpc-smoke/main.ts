/**
 * Headless smoke test for Mobile Bot Phase 1:
 *  1. Complete IPC ↔ mobileBotRpc ↔ webApi.bot parity across all `bot:*` channels.
 *  2. Zod validation + dispatch in `MOBILE_BOT_RPC_HANDLERS`.
 *  3. `MobileEventBus` bot push fan-out & error isolation.
 *  4. `webApi.ts` `on.botEvent` SSE named `event: bot` subscription + lifecycle.
 */
import assert from "node:assert/strict";
import { IPC, type AutomationEventMessage, type BotEventMessage } from "@contracts/ipc";
import { MobileEventBus } from "@main/mobile/MobileEventBus.js";
import {
  MOBILE_BOT_RPC_HANDLERS,
  registerMobileBotRpc,
} from "@main/mobile/mobileBotRpc.js";
import {
  MOBILE_AUTOMATION_RPC_HANDLERS,
  registerMobileAutomationRpc,
} from "@main/mobile/mobileAutomationRpc.js";
import { calls, getRegisteredHandlers } from "./stubs.js";
import { createWebApi } from "@renderer/lib/webApi.js";

let passed = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve(fn()).then(() => {
    passed += 1;
    console.log(`  ✓ ${name}`);
  });
}

async function main() {
  console.log("Running mobile-bot-rpc-smoke...");

  // 1. Collect every `bot:*` RPC channel from contracts/ipc.ts (excluding push `bot:event`).
  const expectedBotRpcChannels = Object.entries(IPC)
    .filter(([k, v]) => k.startsWith("BOT_") && v !== IPC.BOT_EVENT)
    .map(([, v]) => v)
    .sort();

  await check("IPC defines 50 bot:* RPC channels", () => {
    assert.equal(expectedBotRpcChannels.length, 50);
  });

  await check("MOBILE_BOT_RPC_HANDLERS matches all IPC bot:* RPC channels 1:1", () => {
    const actual = Object.keys(MOBILE_BOT_RPC_HANDLERS).sort();
    assert.deepEqual(actual, expectedBotRpcChannels);
  });

  await check("registerMobileBotRpc registers all handlers idempotently", () => {
    registerMobileBotRpc();
    registerMobileBotRpc();
    const reg = Object.keys(getRegisteredHandlers()).sort();
    assert.deepEqual(reg, expectedBotRpcChannels);
  });

  // 1b. Collect every `automation:*` RPC channel (excluding push `automation:event`).
  const expectedAutomationRpcChannels = Object.entries(IPC)
    .filter(([k, v]) => k.startsWith("AUTOMATION_") && v !== IPC.AUTOMATION_EVENT)
    .map(([, v]) => v)
    .sort();

  await check("MOBILE_AUTOMATION_RPC_HANDLERS matches all IPC automation:* RPC channels 1:1", () => {
    assert.equal(expectedAutomationRpcChannels.length, 7);
    const actual = Object.keys(MOBILE_AUTOMATION_RPC_HANDLERS).sort();
    assert.deepEqual(actual, expectedAutomationRpcChannels);
  });

  await check("registerMobileAutomationRpc registers all handlers idempotently", async () => {
    registerMobileAutomationRpc();
    registerMobileAutomationRpc();
    const reg = getRegisteredHandlers();
    for (const ch of expectedAutomationRpcChannels) {
      assert.equal(typeof reg[ch], "function", `missing handler for ${ch}`);
    }
    calls.length = 0;
    await MOBILE_AUTOMATION_RPC_HANDLERS[IPC.AUTOMATION_LIST]!(undefined, {
      device: { deviceId: "dev_1", name: "Phone", pairedAt: 1, lastSeenAt: 1 },
    });
    await MOBILE_AUTOMATION_RPC_HANDLERS[IPC.AUTOMATION_RUN_NOW]!(
      { id: "auto_1" },
      { device: { deviceId: "dev_1", name: "Phone", pairedAt: 1, lastSeenAt: 1 } },
    );
    const fnNames = calls.map((c) => c.fn);
    assert.ok(fnNames.includes("automation.list"));
    assert.ok(fnNames.includes("automation.runNow"));
  });

  const dummyCtx = {
    device: { deviceId: "dev_1", name: "Phone", pairedAt: 1, lastSeenAt: 1 },
  };

  await check("mobileBotRpc validates inputs with zod and rejects bad payloads", async () => {
    let threw = false;
    try {
      await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_GET]!({ id: "" }, dummyCtx);
    } catch {
      threw = true;
    }
    assert.equal(threw, true, "empty bot id must fail zod validation");

    let threwAnswer = false;
    try {
      await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_ITEM_ANSWER]!({ botId: "bot_1" }, dummyCtx);
    } catch {
      threwAnswer = true;
    }
    assert.equal(threwAnswer, true, "missing itemId/answers must fail zod validation");
  });

  await check("mobileBotRpc dispatches core bot operations cleanly", async () => {
    calls.length = 0;
    const listRes = (await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_LIST]!(undefined, dummyCtx)) as {
      bots: Array<{ id: string }>;
    };
    assert.equal(listRes.bots.length, 1);
    assert.equal(listRes.bots[0]?.id, "bot_1");

    const sumRes = (await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_ITEMS_SUMMARIES]!(
      undefined,
      dummyCtx,
    )) as { counts: Record<string, number> };
    assert.equal(sumRes.counts.bot_1, 1);

    await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_START_CHAT]!({ id: "bot_1", title: "Mobile topic" }, dummyCtx);
    await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_LIST_SESSIONS]!(
      { id: "bot_1", includeWorkers: true, includeArchived: true },
      dummyCtx,
    );
    await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_ITEM_ANSWER]!(
      { botId: "bot_1", itemId: "item_1", answers: { "Staging or Prod?": "Staging" } },
      dummyCtx,
    );
    await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_WORKER_STOP]!(
      { botId: "bot_1", workerSessionId: "w_1" },
      dummyCtx,
    );
    await MOBILE_BOT_RPC_HANDLERS[IPC.BOT_DELEGATION_STOP]!(
      { botId: "bot_1", delegationSessionId: "d_1" },
      dummyCtx,
    );

    const fnNames = calls.map((c) => c.fn);
    assert.ok(fnNames.includes("botManager.startChat"));
    assert.ok(fnNames.includes("botManager.listSessions"));
    assert.ok(fnNames.includes("botItemService.recordOwnerAnswer"));
    assert.ok(fnNames.includes("wakeBotSession"));
    assert.ok(fnNames.includes("stopBotWorker"));
    assert.ok(fnNames.includes("stopBotDelegation"));
  });

  await check("MobileEventBus fans out bot:event with error isolation and cleanup", () => {
    const bus = new MobileEventBus();
    const received: BotEventMessage[] = [];
    const off1 = bus.subscribeBot(() => {
      throw new Error("boom");
    });
    const off2 = bus.subscribeBot((m) => received.push(m));
    assert.equal(bus.botSize, 2);

    const msg: BotEventMessage = {
      channel: "bot:event",
      botId: "bot_1",
      kind: "needs-you",
      needsYou: {
        id: "item_1",
        botId: "bot_1",
        number: 1,
        title: "Need decision",
        sourceSessionId: "sess_home_1",
        firstQuestion: "Ship now?",
        askCount: 1,
        updatedAt: 5000,
      },
    };
    bus.broadcastBot(msg);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], msg);

    off1();
    off2();
    assert.equal(bus.botSize, 0);
  });

  await check("MobileEventBus fans out automation:event with error isolation and cleanup", () => {
    const bus = new MobileEventBus();
    const received: AutomationEventMessage[] = [];
    const off1 = bus.subscribeAutomation(() => {
      throw new Error("boom");
    });
    const off2 = bus.subscribeAutomation((m) => received.push(m));
    assert.equal(bus.automationSize, 2);

    const msg: AutomationEventMessage = {
      channel: "automation:event",
      automationId: "auto_42",
    };
    bus.broadcastAutomation(msg);
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], msg);

    off1();
    off2();
    assert.equal(bus.automationSize, 0);
  });

  // 2. Verify webApi.ts bot namespace + SSE `event: bot` listener in simulated browser globals.
  const sentRpcMethods: string[] = [];
  const fakeEventSources: FakeEventSource[] = [];

  class FakeEventSource {
    static OPEN = 1;
    readyState = 1;
    url: string;
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    listeners = new Map<string, Set<(ev: { data: string }) => void>>();

    constructor(url: string) {
      this.url = url;
      fakeEventSources.push(this);
    }
    addEventListener(type: string, fn: (ev: { data: string }) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    emitNamed(type: string, data: string) {
      for (const fn of this.listeners.get(type) ?? []) {
        fn({ data });
      }
    }
    close() {
      this.closed = true;
    }
  }

  // Minimal DOM/browser shims for webApi.ts
  const g = globalThis as Record<string, unknown>;
  g.document = { documentElement: { lang: "zh" } };
  g.window = {
    location: { pathname: "/", origin: "http://127.0.0.1:7331", hash: "", search: "" },
    history: { replaceState: () => undefined },
  };
  g.EventSource = FakeEventSource;
  g.fetch = async (_url: string, init?: { body?: string }) => {
    const parsed = JSON.parse(init?.body ?? "{}") as { method: string; input: unknown };
    sentRpcMethods.push(parsed.method);
    return {
      status: 200,
      ok: true,
      json: async () => ({ ok: true, result: { ok: true } }),
    };
  };

  const webApi = createWebApi({
    baseUrl: "http://127.0.0.1:7331",
    token: "test-token",
    hostId: "host_1",
    hostName: "Test PC",
  });

  await check("webApi.bot exposes every bot:* RPC method and posts exact IPC channel names", async () => {
    const botApi = webApi.bot as Record<string, (arg?: unknown) => Promise<unknown>>;
    const keys = Object.keys(botApi);
    assert.equal(keys.length, expectedBotRpcChannels.length);

    sentRpcMethods.length = 0;
    for (const k of keys) {
      await botApi[k]!({});
    }
    assert.deepEqual([...sentRpcMethods].sort(), expectedBotRpcChannels);
  });

  await check("webApi.on.botEvent subscribes to SSE `event: bot` and cleans up on unsubscribe", () => {
    const events: BotEventMessage[] = [];
    const off = webApi.on.botEvent((msg) => events.push(msg));
    assert.equal(fakeEventSources.length, 1);
    const es = fakeEventSources[0]!;
    assert.ok(es.url.includes("/api/events?token=test-token"));

    const payload: BotEventMessage = {
      channel: "bot:event",
      botId: "bot_1",
      kind: "needs-you",
      needsYou: {
        id: "item_9",
        botId: "bot_1",
        number: 9,
        title: "Approve release",
        sourceSessionId: "sess_home_1",
        firstQuestion: "Proceed?",
        askCount: 1,
        updatedAt: 9999,
      },
    };
    es.emitNamed("bot", JSON.stringify(payload));
    es.emitNamed("bot", "not-valid-json");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], payload);

    off();
    assert.equal(es.closed, true, "SSE closes cleanly once last subscriber unsubscribes");
  });

  await check("webApi.automation exposes all automation:* RPC channels and SSE listener", async () => {
    const autoApi = webApi.automation as Record<string, (arg?: unknown) => Promise<unknown>>;
    const keys = Object.keys(autoApi);
    assert.equal(keys.length, expectedAutomationRpcChannels.length);

    sentRpcMethods.length = 0;
    for (const k of keys) {
      await autoApi[k]!({});
    }
    assert.deepEqual([...sentRpcMethods].sort(), expectedAutomationRpcChannels);

    const autoEvents: AutomationEventMessage[] = [];
    const beforeCount = fakeEventSources.length;
    const off = webApi.on.automationEvent((msg) => autoEvents.push(msg));
    assert.equal(fakeEventSources.length, beforeCount + 1);
    const es = fakeEventSources[fakeEventSources.length - 1]!;
    const payload: AutomationEventMessage = {
      channel: "automation:event",
      automationId: "auto_99",
    };
    es.emitNamed("automation", JSON.stringify(payload));
    es.emitNamed("automation", "bad-json");
    assert.equal(autoEvents.length, 1);
    assert.deepEqual(autoEvents[0], payload);
    off();
    assert.equal(es.closed, true);
  });

  await check("webApi.git exposes worktree and merge RPC methods for mobile Bot Workers", async () => {
    sentRpcMethods.length = 0;
    await webApi.git.worktreeList({ repoPath: "/repo" });
    await webApi.git.worktreeStatus({ repoPath: "/repo", worktreePath: "/wt" });
    await webApi.git.worktreeMergeBack({ repoPath: "/repo", worktreePath: "/wt" });
    await webApi.git.worktreeRemove({ repoPath: "/repo", worktreePath: "/wt" });
    await webApi.git.mergePreview({ repoPath: "/repo", source: "HEAD" });
    await webApi.git.merge({ repoPath: "/repo", source: "HEAD" });
    await webApi.git.mergeAbort({ repoPath: "/repo" });
    assert.deepEqual(sentRpcMethods, [
      "git:worktreeList",
      "git:worktreeStatus",
      "git:worktreeMergeBack",
      "git:worktreeRemove",
      "git:mergePreview",
      "git:merge",
      "git:mergeAbort",
    ]);
  });

  console.log(`\nPASS: mobile-bot-rpc-smoke (${passed} checks)`);
}

main().catch((err) => {
  console.error("FAIL:", err);
  process.exit(1);
});
