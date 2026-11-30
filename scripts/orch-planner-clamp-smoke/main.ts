/**
 * Headless smoke for the in-session auto-decompose pipeline (planTool.ts).
 */
import {
  buildOrchPlanHostServer,
  buildOrchPlanNudge,
  ORCH_PLAN_TOOL_NAME,
  ORCH_PLAN_TOOL_FULL,
} from "@main/orchestrator/planTool.js";
import { IPC } from "@contracts/ipc";
import { pushedEvents } from "./stubs.js";

let failures = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    console.log(`ok - ${name}`);
  } else {
    failures++;
    console.error(`FAIL - ${name}`, detail === undefined ? "" : JSON.stringify(detail));
  }
}

const tasks = [
  { spec: "valid claude custom", providerId: "claude-sdk", model: "deepseek-v4-pro", effort: "high", permissionMode: "acceptEdits", tags: ["coding"] },
  { spec: "claude official alias on gateway", providerId: "claude-sdk", model: "sonnet", effort: "ultra", permissionMode: "bypassPermissions" },
  { spec: "unknown provider", providerId: "gemini-sdk", model: "pro", effort: "high", permissionMode: "default" },
  { spec: "effort without provider", effort: "high", permissionMode: "plan" },
  { spec: "valid codex", providerId: "codex-sdk", model: "gpt-5.2-codex", effort: "ultra", permissionMode: "read-only" },
  { spec: "codex full-access electable", providerId: "codex-sdk", effort: "high", permissionMode: "full-access", model: "nope-model" },
  { spec: "valid pi composite model", providerId: "pi-sdk", model: "pi-remote/pi-large", effort: "off", permissionMode: "default" },
  { spec: "lone provider override", providerId: "claude-sdk" },
  { spec: "explicit pair on the OTHER config", providerId: "claude-sdk", customModelId: "cfg2", model: "other-gateway-model" },
  { spec: "bogus cfg id falls back to model election", providerId: "claude-sdk", customModelId: "bogus", model: "glm-5" },
  { spec: "valid cfg + bogus model keeps cfg", providerId: "claude-sdk", customModelId: "cfg1", model: "not-in-cfg" },
  { spec: "model-only election finds its config", providerId: "claude-sdk", model: "glm-5" },
  { spec: "non-claude node drops customModelId", providerId: "pi-sdk", customModelId: "cfg1", model: "pi-remote/pi-large" },
];

// ── 首次提交：新建 planning run ──
const server = buildOrchPlanHostServer("s1");
const tool = server.tools.find((x) => x.name === ORCH_PLAN_TOOL_NAME);
check("submit tool present on HostMcpServerSpec", !!tool, server.tools.map((x) => x.name));

const receipt = await tool!.handler({ goal: "demo goal", tasks });
const receiptText = String((receipt.content[0] as { text?: string } | undefined)?.text ?? "");
check("receipt reports submitted task count", receiptText.includes("共 13 个任务"), receiptText);

const proposed = pushedEvents
  .map((p) => p.event as { kind?: string; sessionId?: string; revised?: boolean; run?: Record<string, unknown> })
  .filter((e) => e.kind === "plan.proposed");
check("first submit pushes plan.proposed with revised=false", proposed.length === 1 && proposed[0]?.revised === false, proposed);
const run = proposed[0]?.run ?? {};
check("run created in planning status", run.status === "planning", run.status);

const res = { tasks: (run.tasks as Array<Record<string, unknown>>) ?? [] };
const t = (i: number) => res.tasks[i] ?? {};
check("ids renumbered t1..t13", res.tasks.map((x) => x.id).join(",") === "t1,t2,t3,t4,t5,t6,t7,t8,t9,t10,t11,t12,t13");
check("t1 legal claude custom model elected onto cfg1", t(0).providerId === "claude-sdk" && t(0).model === "deepseek-v4-pro" && t(0).customModelId === "cfg1", t(0));
check("t2 alias clamps & refills from coordinator cfg1", t(1).model === "deepseek-v4-pro" && t(1).customModelId === "cfg1" && t(1).effort === "high", t(1));
check("t3 unknown provider falls back to coordinator", t(2).providerId === "claude-sdk" && t(2).model === "deepseek-v4-pro", t(2));
check("t5 valid codex model + ultra + read-only kept", t(4).providerId === "codex-sdk" && t(4).model === "gpt-5.2-codex" && t(4).effort === "ultra" && t(4).customModelId === null, t(4));
check("t6 codex unknown model refills from codex bucket", t(5).providerId === "codex-sdk" && t(5).model === "gpt-5.2-codex" && t(5).permissionMode === "full-access", t(5));
check("t7 pi composite model kept", t(6).providerId === "pi-sdk" && t(6).model === "pi-remote/pi-large" && t(6).effort === "off", t(6));
check("t9 cross-config election kept verbatim", t(8).customModelId === "cfg2" && t(8).model === "other-gateway-model", t(8));
check("t12 model-only election finds owning config", t(11).customModelId === "cfg1" && t(11).model === "glm-5", t(11));
check("t13 pi drops customModelId", t(12).providerId === "pi-sdk" && t(12).customModelId === null, t(12));

// ── 再次提交：就地修订同一 planning run（不新建废弃画布） ──
const nudgeWithExisting = await buildOrchPlanNudge("s1", ORCH_PLAN_TOOL_NAME);
check("nudge uses provider tool display name", nudgeWithExisting.includes(ORCH_PLAN_TOOL_NAME), nudgeWithExisting);
check("nudge mentions in-place revision when planning run exists", nudgeWithExisting.includes("就地更新"), nudgeWithExisting);

const revReceipt = await tool!.handler({
  goal: "revised goal",
  tasks: [{ spec: "only 1 simplified task", providerId: "claude-sdk", model: "glm-5" }],
});
const revText = String((revReceipt.content[0] as { text?: string } | undefined)?.text ?? "");
check("second submit revises existing canvas in place", revText.includes("就地更新"), revText);

const proposedAfter = pushedEvents
  .map((p) => p.event as { kind?: string; revised?: boolean; run?: Record<string, unknown> })
  .filter((e) => e.kind === "plan.proposed");
check("revised event preserves same run id and sets revised=true", proposedAfter.length === 2 && proposedAfter[1]?.revised === true && proposedAfter[1]?.run?.id === "run_smoke_1", proposedAfter[1]);
check("revised run carries updated 1 task", ((proposedAfter[1]?.run?.tasks as unknown[]) ?? []).length === 1);

const defaultNudge = await buildOrchPlanNudge("s1");
check("default nudge names full MCP tool id", defaultNudge.includes(ORCH_PLAN_TOOL_FULL), ORCH_PLAN_TOOL_FULL);
check("all pushes ride orchestrator:event channel", pushedEvents.every((p) => p.channel === IPC.ORCH_EVENT));

if (failures > 0) {
  console.error(`\n${failures} assertion(s) failed`);
  process.exit(1);
}
console.log("\nall assertions passed");
