/**
 * 会话内编排拆解（普通回合 + 结构化输出工具 `orch_submit_plan`）。
 *
 * composer 的「自动编排」开关打开时，该回合照常走本会话的模型回合：
 *  1. 系统提示追加 `buildOrchPlanNudge` 产出的「编排规划者」指令；
 *  2. Claude / Antigravity 经 loopback HTTP MCP 挂上 `orch_submit_plan`，
 *     Pi 经内联扩展 `pi.registerTool` 挂上 `orch_submit_plan`；
 *  3. 模型调用工具提交任务图 → `executeOrchSubmitPlan` 钳制校验：
 *     - 若当前会话已有未启动的 `planning` run，则就地修订同一画布；
 *     - 否则新建 `planning` run 并推 `plan.proposed` 挂载画布。
 *
 * 性能红线：模型白名单构建绝不隐式拉起 OpenCode server / agy acp 进程，
 * 全部走本地配置与内存缓存并行读取。
 */
import { z } from "zod";
import type { Session } from "@contracts/session";
import type { TaskSpecInput } from "@contracts/orchestration";
import { TaskSpecInputSchema } from "@contracts/orchestration";
import { IPC } from "@contracts/ipc";
import { orchestrator } from "@main/orchestrator/OrchestratorService.js";
import { SessionRepo } from "@main/store/repositories.js";
import { providerRegistry } from "@main/providers/registry.js";
import { CustomModelStore } from "@main/lib/secretStore.js";
import { detectClaudeCliModelConfig } from "@main/lib/claudeCliModels.js";
import { PiModelsStore } from "@main/lib/piModelsStore.js";
import { CodexModelsStore } from "@main/lib/codexModelsStore.js";
import { getCachedOpenCodeModels } from "@main/providers/opencode-sdk/opencodeModels.js";
import { getCachedAntigravityModels } from "@main/providers/antigravity-acp/antigravityModels.js";
import type { HostMcpServerSpec } from "@main/providers/claude-sdk/hostMcpHttp.js";
import { sendToRenderer } from "@main/window.js";
import { log } from "@main/lib/logger.js";

/** MCP server 名与工具全名（canUseTool 侧的 `mcp__<server>__<tool>`）。 */
export const ORCH_PLAN_MCP_SERVER = "mcode-orchestrator";
export const ORCH_PLAN_TOOL_NAME = "orch_submit_plan";
export const ORCH_PLAN_TOOL_FULL = `mcp__${ORCH_PLAN_MCP_SERVER}__${ORCH_PLAN_TOOL_NAME}`;

/** canUseTool 判定：是否编排规划工具（纯数据提交，全模式免审批）。 */
export function isOrchPlanTool(toolName: string): boolean {
  return toolName === ORCH_PLAN_TOOL_FULL || toolName === ORCH_PLAN_TOOL_NAME;
}

/** 工具入参的节点形状。 */
export const OrchPlanTaskSchema = z.object({
  spec: z.string().min(1).describe("任务简报:目标、约束、产物路径、验收标准"),
  deps: z.array(z.string()).optional().describe("依赖的任务编号列表(t1、t2…按提交顺序)"),
  providerId: z.string().nullable().optional().describe("厂商 id(claude-sdk/pi-sdk/codex-sdk/opencode-sdk/antigravity-acp)"),
  model: z.string().nullable().optional().describe("模型 id"),
  customModelId: z.string().nullable().optional().describe("该模型所属的模型配置 id(仅 claude)"),
  effort: z.string().nullable().optional().describe("思考级别档位"),
  permissionMode: z.string().nullable().optional().describe("节点权限模式"),
  tags: z.array(z.string()).optional().describe("能力标签(coding/writing/review…)"),
  reviewOf: z.string().nullable().optional().describe("审查哪个任务的产出"),
  variantGroup: z.string().nullable().optional().describe("多方案竞争组"),
});

/** 已配置的 claude 网关模型目录（配置 id/名 → 模型 id 列表）。 */
function customModelCatalog(): Array<{ id: string; name: string; models: string[] }> {
  const list = CustomModelStore.listPublic()
    .map((c) => ({
      id: c.id,
      name: c.name,
      models: (c.models ?? []).map((m) => m.id.trim()).filter((id) => id),
    }))
    .filter((c) => c.models.length > 0);
  const cliCfg = detectClaudeCliModelConfig();
  if (cliCfg && cliCfg.models.length > 0) {
    list.push({
      id: cliCfg.id,
      name: "Claude CLI",
      models: cliCfg.models.map((m) => m.id.trim()).filter((id) => id),
    });
  }
  return list;
}

/** 系统当前可用的厂商/模型白名单（零外部进程拉起，全部本地配置 + 内存缓存并行读取）。 */
async function buildAvailableModelSurface(): Promise<
  Map<string, { builtin: Set<string>; custom: Set<string>; builtinLabels: Map<string, string> }>
> {
  const surface = new Map<string, { builtin: Set<string>; custom: Set<string>; builtinLabels: Map<string, string> }>();

  const [piRes, codexRes] = await Promise.allSettled([
    PiModelsStore.listPublic(),
    CodexModelsStore.listPublic(),
  ]);

  if (piRes.status === "fulfilled") {
    const builtin = new Set<string>();
    const labels = new Map<string, string>();
    for (const [providerId, cfg] of Object.entries(piRes.value)) {
      for (const m of cfg.models ?? []) {
        const compositeId = `${providerId}/${m.id}`;
        builtin.add(compositeId);
        labels.set(compositeId, m.name ?? compositeId);
      }
    }
    surface.set("pi-sdk", { builtin, custom: new Set(), builtinLabels: labels });
  } else {
    log.warn(`surface: pi list failed: ${(piRes.reason as Error)?.message ?? String(piRes.reason)}`);
  }

  if (codexRes.status === "fulfilled") {
    const builtin = new Set<string>();
    const labels = new Map<string, string>();
    for (const cfg of codexRes.value) {
      for (const m of cfg.models ?? []) {
        builtin.add(m.id);
        labels.set(m.id, m.label ?? m.id);
      }
    }
    surface.set("codex-sdk", { builtin, custom: new Set(), builtinLabels: labels });
  } else {
    log.warn(`surface: codex list failed: ${(codexRes.reason as Error)?.message ?? String(codexRes.reason)}`);
  }

  // OpenCode / Antigravity 仅读非侵入式内存缓存，绝不在规划前隐式拉起 server 或 CLI 探测。
  const ocModels = getCachedOpenCodeModels();
  if (ocModels.length > 0) {
    surface.set("opencode-sdk", {
      builtin: new Set(ocModels.map((m) => m.id)),
      custom: new Set(),
      builtinLabels: new Map(ocModels.map((m) => [m.id, m.label] as const)),
    });
  }
  const agyModels = getCachedAntigravityModels();
  if (agyModels.length > 0) {
    surface.set("antigravity-acp", {
      builtin: new Set(agyModels.map((m) => m.id)),
      custom: new Set(),
      builtinLabels: new Map(agyModels.map((m) => [m.id, m.label] as const)),
    });
  }

  for (const p of providerRegistry.list()) {
    const bucket = surface.get(p.id) ?? {
      builtin: new Set<string>(),
      custom: new Set<string>(),
      builtinLabels: new Map<string, string>(),
    };
    for (const m of p.capabilities.builtinModels ?? []) {
      bucket.builtin.add(m.id);
      bucket.builtinLabels.set(m.id, m.label ?? m.id);
    }
    surface.set(p.id, bucket);
  }

  try {
    const customs = CustomModelStore.listPublic();
    const cliCfg = detectClaudeCliModelConfig();
    const bucket = surface.get("claude-sdk");
    if (bucket) {
      for (const cfg of customs) {
        for (const m of cfg.models ?? []) {
          if (m.id.trim()) bucket.custom.add(m.id);
        }
      }
      if (cliCfg) {
        for (const m of cliCfg.models ?? []) {
          if (m.id.trim()) bucket.custom.add(m.id);
        }
      }
    }
  } catch (err) {
    log.warn(`surface: custom list failed: ${(err as Error).message}`);
  }
  return surface;
}

/** 把白名单渲染成提示词一段（给规划者读）。 */
function describeSurface(
  surface: Awaited<ReturnType<typeof buildAvailableModelSurface>>,
  coordinator: Session,
): string {
  const lines: string[] = ["可用模型(providerId → models):"];
  for (const [pid, s] of surface) {
    const caps = providerRegistry.get(pid)?.capabilities;
    const parts: string[] = [];
    if (pid === "claude-sdk") {
      const catalog = customModelCatalog();
      for (const c of catalog) parts.push(`已配置模型 配置「${c.name}」(${c.id}): ${c.models.join(", ")}`);
      if (!coordinator.customModelId) {
        const builtinList = [...s.builtin].map((id) => {
          const label = s.builtinLabels?.get(id);
          return label && label !== id ? `${label}(${id})` : id;
        });
        if (builtinList.length > 0) parts.push(`builtin: ${builtinList.join(", ")}`);
      }
      if (parts.length === 0) {
        lines.push(`  ${pid}: (当前没有已配置的模型,节点将跟随会话默认)`);
        continue;
      }
    } else {
      const builtinList = [...s.builtin].map((id) => {
        const label = s.builtinLabels?.get(id);
        return label && label !== id ? `${label}(${id})` : id;
      });
      const customList = [...s.custom];
      if (builtinList.length === 0 && customList.length === 0) {
        lines.push(`  ${pid}: (当前没有可用模型,跳过此厂商)`);
        continue;
      }
      if (builtinList.length > 0) parts.push(`builtin: ${builtinList.join(", ")}`);
      if (customList.length > 0) parts.push(`custom: ${customList.join(", ")}`);
    }
    const levels = caps?.thinkingLevels?.map((l) => l.value) ?? [];
    if (levels.length > 0) parts.push(`effort 可选: ${levels.join("/")}`);
    const modes = (caps?.permissionModes ?? [])
      .filter((m) => !PLANNER_FORBIDDEN_PERMISSION_MODES.has(m.value))
      .map((m) => m.value);
    if (modes.length > 0) parts.push(`permissionMode 可选: ${modes.join("/")}`);
    lines.push(`  ${pid}: ${parts.join("; ")}`);
  }
  return lines.join("\n");
}

const PLANNER_FORBIDDEN_PERMISSION_MODES = new Set(["dontAsk"]);

const NO_PROMPT_MODE_BY_PROVIDER: Record<string, string> = {
  "claude-sdk": "bypassPermissions",
  "pi-sdk": "bypassPermissions",
  "codex-sdk": "full-access",
  "opencode-sdk": "bypassPermissions",
  "antigravity-acp": "bypassPermissions",
};

function plannerAllowedModels(
  providerId: string,
  coordinator: Session,
  surface: Awaited<ReturnType<typeof buildAvailableModelSurface>>,
): Set<string> {
  if (providerId === "claude-sdk" && coordinator.customModelId) {
    const cfg = customModelCatalog().find((c) => c.id === coordinator.customModelId);
    if (cfg) {
      return new Set(cfg.models.filter((id) => id.trim()));
    }
  }
  const bucket = surface.get(providerId);
  return new Set([...(bucket?.builtin ?? []), ...(bucket?.custom ?? [])]);
}

function clampNodeExecConfig(
  t: {
    providerId?: string | null;
    model?: string | null;
    customModelId?: string | null;
    effort?: string | null;
    permissionMode?: string | null;
  },
  surface: Awaited<ReturnType<typeof buildAvailableModelSurface>>,
  coordinator: Session,
): {
  providerId: string | null;
  model: string | null;
  customModelId: string | null;
  effort: string | null;
  permissionMode: string | null;
} {
  let pid = t.providerId?.trim() || null;
  if (pid && !surface.has(pid)) pid = null;

  let customModelId = t.customModelId?.trim() || null;
  let model = t.model?.trim() || null;

  if (pid && pid !== "claude-sdk") {
    customModelId = null;
    if (model && !plannerAllowedModels(pid, coordinator, surface).has(model)) model = null;
  } else if (pid === "claude-sdk") {
    const catalog = customModelCatalog();
    if (customModelId) {
      const cfg = catalog.find((c) => c.id === customModelId);
      if (!cfg) {
        customModelId = null;
      } else if (model && !cfg.models.includes(model)) {
        model = null;
      }
    }
    if (!customModelId && model) {
      const picked = model;
      const hits = catalog.filter((c) => c.models.includes(picked));
      if (hits.length > 0) {
        customModelId = (hits.find((c) => c.id === coordinator.customModelId) ?? hits[0]).id;
      } else if (!plannerAllowedModels(pid, coordinator, surface).has(picked)) {
        model = null;
      }
    }
  } else {
    customModelId = null;
    model = null;
  }

  const effProviderId = pid ?? coordinator.providerId ?? null;
  const effCaps = effProviderId ? providerRegistry.get(effProviderId)?.capabilities : undefined;
  const levels = effCaps?.thinkingLevels ?? [];
  const modes = effCaps?.permissionModes ?? [];

  let effort = t.effort?.trim() || null;
  if (effort && levels.length > 0 && !levels.some((l) => l.value === effort)) effort = null;
  if (!effort && (levels.length === 0 || levels.some((l) => l.value === "high"))) effort = "high";

  let permissionMode = t.permissionMode?.trim() || null;
  if (
    permissionMode &&
    (PLANNER_FORBIDDEN_PERMISSION_MODES.has(permissionMode) ||
      (modes.length > 0 && !modes.some((m) => m.value === permissionMode)))
  ) {
    permissionMode = null;
  }
  if (!permissionMode) {
    const noPrompt = effProviderId ? NO_PROMPT_MODE_BY_PROVIDER[effProviderId] : undefined;
    if (noPrompt && (modes.length === 0 || modes.some((m) => m.value === noPrompt))) {
      permissionMode = noPrompt;
    }
  }

  if (effProviderId) {
    const allowed = plannerAllowedModels(effProviderId, coordinator, surface);
    if (!model) {
      const candidates = [
        ...(coordinator.providerId === effProviderId && coordinator.model ? [coordinator.model] : []),
      ];
      model =
        candidates.find((m) => m !== "default" && allowed.has(m)) ??
        [...allowed].find((m) => m !== "default") ??
        null;
    }
    if (effProviderId === "claude-sdk" && !customModelId) {
      const pickedModel = model;
      const owner = pickedModel ? customModelCatalog().find((c) => c.models.includes(pickedModel)) : undefined;
      customModelId = owner?.id ?? coordinator.customModelId ?? null;
    }
  }

  return { providerId: effProviderId, model, customModelId, effort, permissionMode };
}

/** 编排规划者的系统提示段（支持按 Provider 传入模型实际看到的工具名）。 */
export async function buildOrchPlanNudge(
  sessionId: string,
  toolDisplayName: string = ORCH_PLAN_TOOL_FULL,
): Promise<string> {
  const coordinator = SessionRepo.get(sessionId);
  if (!coordinator) return "";
  const surface = await buildAvailableModelSurface();
  const surfaceDescription = describeSurface(surface, coordinator);
  const existingPlanning = orchestrator.findLatestPlanningRun(sessionId);
  const reviseHint = existingPlanning
    ? `- 当前会话已有一张待运行的编排画布（目标「${existingPlanning.goal || existingPlanning.title}」，${existingPlanning.tasks.length} 个任务）：本次调用 ${toolDisplayName} 将直接【就地更新】这张画布，请提交修订后的完整任务列表。`
    : `- 结合会话内的全部上下文理解目标：若用户在之前轮次提交过任务图、本轮给出的是调整要求（如"简单一些"），产出修订后的【完整】任务图，而非只改动的增量。`;

  return [
    "【编排规划模式】",
    `本轮你担任 Mcode 的编排规划者:把用户提出的总体目标拆解为编排任务图,并调用 ${toolDisplayName} 工具提交(这是本轮唯一的提交入口,不要把任务图输出成普通文本)。`,
    reviseHint,
    "- 若用户的消息是提问、闲聊或与拆解无关,正常回答,不要调用该工具。",
    "- 工具只调用一次;提交后用一句话总结拆解思路即结束,绝不亲自执行这些任务(它们由用户在画布上检查后另行派发)。",
    "",
    "每个任务节点字段:spec(简报:目标/约束/产物路径/验收标准)、deps(依赖编号 t1…tN,能并行的并行,写码任务尽量独立)、providerId、model、customModelId、effort、permissionMode、tags、reviewOf、variantGroup。任务图深度 ≤ 4。",
    "",
    surfaceDescription,
    "",
    "硬约束:",
    "- providerId/model/effort/permissionMode 四项每个节点都必须给出明确值,绝不允许 null、省略或留空(claude 节点还必须给 customModelId 与 model 三元组配对);值只能逐字取自上面清单,编造的值会被整项作废。",
    "- 【模型选举】为每个节点选举最合适的 model:重推理/架构/写码给高档模型,轻量机械任务给轻量模型;不要把所有节点都丢给同一个模型。",
    "- effort 按任务轻重:重推理/架构/写码给高档(xhigh/max),轻量整理给 low/medium。permissionMode 建议该厂商的免审批档(claude/pi = bypassPermissions,codex = full-access);仅当某节点要收敛权限时才给 default/acceptEdits/read-only。",
  ].join("\n");
}

/** 共享执行内核：供 HTTP MCP（Claude / Antigravity）与 Pi 内联工具统一调用。 */
export async function executeOrchSubmitPlan(
  sessionId: string,
  args: Record<string, unknown>,
): Promise<string> {
  const coordinator = SessionRepo.get(sessionId);
  if (!coordinator) return `会话不存在:${sessionId}`;
  const goal = String(args.goal ?? "").trim();
  const rawTasks = (args.tasks as z.infer<typeof OrchPlanTaskSchema>[]) ?? [];
  if (!goal) return "goal 不能为空。";
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) return "tasks 不能为空。";

  await orchestrator.start();
  const surface = await buildAvailableModelSurface();
  const tasks: TaskSpecInput[] = rawTasks.map((t, i) => {
    const exec = clampNodeExecConfig(t, surface, coordinator);
    return TaskSpecInputSchema.parse({
      id: `t${i + 1}`,
      spec: t.spec,
      deps: t.deps ?? [],
      profileId: null,
      providerId: exec.providerId,
      model: exec.model,
      customModelId: exec.customModelId,
      effort: exec.effort,
      permissionMode: exec.permissionMode,
      tags: t.tags ?? [],
      reviewOf: t.reviewOf ?? null,
      variantGroup: t.variantGroup ?? null,
    });
  });

  // 就地修订：当前会话已有尚未启动的 planning 画布 → 直接更新它，避免满屏废弃画布。
  const existing = orchestrator.findLatestPlanningRun(sessionId);
  if (existing) {
    const revised = orchestrator.replacePlanningRun(existing.id, { goal, tasks });
    if ("error" in revised) {
      log.warn(`orch_submit_plan: replacePlanningRun failed: ${revised.error}`);
      return `任务图未通过校验,未更新:${revised.error}`;
    }
    sendToRenderer(IPC.ORCH_EVENT, {
      channel: IPC.ORCH_EVENT,
      event: { kind: "plan.proposed", sessionId, run: revised.run, revised: true },
    });
    log.info(
      `orch_submit_plan: session ${sessionId} revised planning run ${revised.run.id} (${revised.run.tasks.length} tasks)`,
    );
    return `已就地更新当前编排画布（共 ${revised.run.tasks.length} 个任务）。等待用户检查后点击运行；不要自行执行这些任务，用一句话说明调整了什么即可。`;
  }

  const res = orchestrator.createRun({
    parentSessionId: sessionId,
    projectId: coordinator.projectId,
    goal,
    tasks,
    autoStart: false,
  });
  if ("error" in res) {
    log.warn(`orch_submit_plan: createRun failed: ${res.error}`);
    return `任务图未通过校验,未创建:${res.error}`;
  }
  sendToRenderer(IPC.ORCH_EVENT, {
    channel: IPC.ORCH_EVENT,
    event: { kind: "plan.proposed", sessionId, run: res.run, revised: false },
  });
  log.info(
    `orch_submit_plan: session ${sessionId} proposed ${res.run.tasks.length} tasks (run ${res.run.id})`,
  );
  return `任务图已提交(共 ${res.run.tasks.length} 个任务)。画布已生成,等待用户检查;不要自行执行这些任务,用一句话总结拆解思路即可。`;
}

/** 构建编排规划工具的宿主 MCP 服务器规格（供 Claude / Antigravity HTTP MCP 挂载）。 */
export function buildOrchPlanHostServer(sessionId: string): HostMcpServerSpec {
  return {
    version: "1.0.0",
    instructions:
      "Mcode 编排规划工具:把总体目标拆解为任务图并提交。提交后由用户在画布上检查并手动开始运行。",
    alwaysLoad: true,
    tools: [
      {
        name: ORCH_PLAN_TOOL_NAME,
        description:
          "提交编排任务图(任务 DAG)。结合会话上下文产出完整的任务列表:每个任务给简报+依赖+执行配置;id 自动编号(t1..tN,deps 按此引用)。若当前会话已有未启动的画布则就地更新,提交后等待用户在画布上确认,不会立即执行。",
        inputSchema: {
          goal: z.string().min(1).describe("总体目标(结合会话上下文完整转述,含用户历次调整的意图)"),
          tasks: z.array(OrchPlanTaskSchema).min(1).describe("任务列表"),
        },
        handler: async (args: Record<string, unknown>) => text(await executeOrchSubmitPlan(sessionId, args)),
      },
    ],
  };
}

function text(content: string): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: content }] };
}
