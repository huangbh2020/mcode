/**
 * Headless smoke test for floating session-assets automation scoping.
 * Verifies Bot sessions, regular project sessions, placeholder/empty contexts,
 * soft-delete exclusion, and synchronized badge / in-flight counts.
 */
import assert from "node:assert/strict";
import type { Automation } from "../../packages/contracts/src/automation.js";
import { BOT_HOME_PROJECT_ID } from "../../packages/contracts/src/bot.js";
import {
  EMPTY_AUTOMATIONS,
  filterAutomationsForScope,
  isAutomationInScope,
} from "../../apps/desktop/src/renderer/components/automation/automationScope.js";

function makeAutomation(overrides: Partial<Automation> & { id: string; projectId: string }): Automation {
  const now = 1_700_000_000_000;
  return {
    title: overrides.id,
    taskSessionId: `sess_${overrides.id}`,
    parentSessionId: null,
    prompt: `prompt for ${overrides.id}`,
    skillNames: [],
    filePaths: [],
    pluginRefs: [],
    providerId: "claude-sdk",
    model: "default",
    customModelId: null,
    effort: "default",
    permissionMode: "acceptEdits",
    schedule: { type: "daily", time: "09:00" },
    enabled: true,
    keepRuns: 10,
    lastRunAt: null,
    nextRunAt: now + 60_000,
    lastStatus: null,
    runLog: [],
    lastSessionId: null,
    deletedAt: null,
    botId: null,
    triggerKind: "schedule",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function isInFlight(task: Automation): boolean {
  if (task.deletedAt != null) return false;
  return task.lastStatus === "running" || task.lastStatus === "waiting-approval";
}

function computeAssetsBadgeCount(
  planCount: number,
  bookmarkCount: number,
  sideChatCount: number,
  scopedAutomations: ReadonlyArray<Automation>,
): { total: number; schedTabCount: number | null; inFlightCount: number } {
  return {
    total: planCount + bookmarkCount + sideChatCount + scopedAutomations.length,
    schedTabCount: scopedAutomations.length > 0 ? scopedAutomations.length : null,
    inFlightCount: scopedAutomations.filter(isInFlight).length,
  };
}

const fixtures: Automation[] = [
  makeAutomation({
    id: "bot_a_schedule",
    projectId: BOT_HOME_PROJECT_ID,
    botId: "bot_a",
    parentSessionId: "bot_a_home",
  }),
  makeAutomation({
    id: "bot_a_tidy",
    projectId: BOT_HOME_PROJECT_ID,
    botId: "bot_a",
    triggerKind: "tidy",
    lastStatus: "running",
    parentSessionId: "bot_a_home",
  }),
  makeAutomation({
    id: "bot_a_on_proj_x",
    projectId: "proj_x",
    botId: "bot_a",
    parentSessionId: "bot_a_home",
  }),
  makeAutomation({
    id: "bot_a_deleted",
    projectId: BOT_HOME_PROJECT_ID,
    botId: "bot_a",
    deletedAt: 1_700_000_001_000,
    lastStatus: "running",
  }),
  makeAutomation({
    id: "bot_b_look_around",
    projectId: BOT_HOME_PROJECT_ID,
    botId: "bot_b",
    triggerKind: "look-around",
    lastStatus: "running",
    parentSessionId: "bot_b_home",
  }),
  makeAutomation({
    id: "proj_x_task",
    projectId: "proj_x",
    botId: null,
    parentSessionId: "sess_x1",
  }),
  makeAutomation({
    id: "proj_x_undefined_bot",
    projectId: "proj_x",
    botId: undefined,
    parentSessionId: "sess_x2",
  }),
  makeAutomation({
    id: "proj_x_deleted",
    projectId: "proj_x",
    botId: null,
    deletedAt: 1_700_000_002_000,
    lastStatus: "waiting-approval",
  }),
  makeAutomation({
    id: "proj_y_running",
    projectId: "proj_y",
    botId: null,
    lastStatus: "running",
    parentSessionId: "sess_y1",
  }),
  makeAutomation({
    id: "placeholder_orphan",
    projectId: BOT_HOME_PROJECT_ID,
    botId: null,
  }),
];

// 1. Bot A home/chat session sees ONLY active Bot A tasks (never Bot B, regular projects, or deleted)
const botAHome = filterAutomationsForScope(fixtures, {
  botId: "bot_a",
  projectId: BOT_HOME_PROJECT_ID,
});
assert.deepEqual(
  botAHome.map((a) => a.id),
  ["bot_a_schedule", "bot_a_tidy", "bot_a_on_proj_x"],
);
assert.deepEqual(computeAssetsBadgeCount(1, 2, 0, botAHome), {
  total: 6,
  schedTabCount: 3,
  inFlightCount: 1,
});

// 2. Bot A worker session inside a real project still scopes by Bot A (never leaks proj_x non-bot tasks)
const botAWorker = filterAutomationsForScope(fixtures, {
  botId: "bot_a",
  projectId: "proj_x",
});
assert.deepEqual(
  botAWorker.map((a) => a.id),
  ["bot_a_schedule", "bot_a_tidy", "bot_a_on_proj_x"],
);

// 3. Bot B session sees ONLY active Bot B tasks
const botB = filterAutomationsForScope(fixtures, {
  botId: "bot_b",
  projectId: BOT_HOME_PROJECT_ID,
});
assert.deepEqual(
  botB.map((a) => a.id),
  ["bot_b_look_around"],
);
assert.deepEqual(computeAssetsBadgeCount(0, 0, 1, botB), {
  total: 2,
  schedTabCount: 1,
  inFlightCount: 1,
});

// 4. Regular Project X sees ONLY active non-bot Project X tasks (excludes Bot A/B and deleted)
const projX = filterAutomationsForScope(fixtures, {
  botId: null,
  projectId: "proj_x",
});
assert.deepEqual(
  projX.map((a) => a.id),
  ["proj_x_task", "proj_x_undefined_bot"],
);
assert.deepEqual(computeAssetsBadgeCount(2, 1, 1, projX), {
  total: 6,
  schedTabCount: 2,
  inFlightCount: 0,
});

// 5. Regular Project Z with no tasks returns EMPTY_AUTOMATIONS and badge count excludes sched
const projZ = filterAutomationsForScope(fixtures, {
  botId: null,
  projectId: "proj_z",
});
assert.deepEqual(projZ, []);
assert.deepEqual(computeAssetsBadgeCount(1, 0, 0, projZ), {
  total: 1,
  schedTabCount: null,
  inFlightCount: 0,
});

// 6. Placeholder project without botId never leaks orphan or global list
const placeholderOnly = filterAutomationsForScope(fixtures, {
  botId: null,
  projectId: BOT_HOME_PROJECT_ID,
});
assert.equal(placeholderOnly, EMPTY_AUTOMATIONS);
assert.equal(placeholderOnly.length, 0);

// 7. Empty / missing context never leaks global list
for (const scope of [{}, { botId: null, projectId: null }, { botId: "", projectId: "" }]) {
  const res = filterAutomationsForScope(fixtures, scope);
  assert.equal(res, EMPTY_AUTOMATIONS);
  assert.equal(res.length, 0);
  assert.deepEqual(computeAssetsBadgeCount(0, 0, 0, res), {
    total: 0,
    schedTabCount: null,
    inFlightCount: 0,
  });
}

// 8. Direct predicate edge checks
assert.equal(isAutomationInScope(fixtures[0]!, { botId: "bot_a", projectId: null }), true);
assert.equal(isAutomationInScope(fixtures[0]!, { botId: "bot_b", projectId: "proj_x" }), false);
assert.equal(isAutomationInScope(fixtures[9]!, { botId: "", projectId: BOT_HOME_PROJECT_ID }), false);

console.log("automation-scope-smoke: OK (all assertions passed)");
