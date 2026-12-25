/**
 * Built-in loopback Streamable-HTTP MCP server (`mcode-automation`) shared by
 * all 5 agent providers (Claude CLI / Pi / Antigravity ACP / OpenCode / Codex).
 *
 * Exposes three safe tools without injecting ambient system prompts:
 *   - `automation_list`         (readonly) — inspect existing scheduled tasks
 *   - `automation_list_plugins` (readonly) — discover enabled plugins & @prefixes
 *   - `automation_propose`      (proposal) — validate & render an interactive
 *     approval card in chat; NEVER mutates SQLite directly until the user
 *     clicks Confirm.
 */
import { z } from "zod";
import {
  AutomationPluginRefSchema,
  AutomationScheduleSchema,
  computeNextRun,
} from "@contracts/automation";
import { AutomationWebhookConfigSchema } from "@contracts/webhook";
import { AutomationRepo, ProjectRepo } from "@main/store/repositories.js";
import { listWebhookChannels } from "@main/notifications/webhooks/store.js";
import { getEnabledPluginApps } from "@main/pluginApp/store.js";
import { listPluginMentionDescriptors } from "@main/pluginApp/aiBridge.js";
import { listRegisteredPluginTools } from "@main/pluginApp/workerManager.js";
import { startHostMcpServer, type HostMcpServer, type HostMcpTool } from "@main/providers/claude-sdk/hostMcpHttp.js";
import {
  AUTOMATION_MCP_SERVER,
  AUTOMATION_TOOL_LIST,
  AUTOMATION_TOOL_LIST_PLUGINS,
  AUTOMATION_TOOL_PROPOSE,
} from "./automationMcpNames.js";

const SERVER_VERSION = "1.0.0";
const SERVER_INSTRUCTIONS =
  "Mcode built-in scheduled-task tools. When the user asks in natural language to create, inspect, or update a scheduled/recurring task, " +
  "use automation_list_plugins if the task references plugins, use automation_list if updating an existing task, and call automation_propose " +
  "to present an interactive approval card for the user to review and confirm (do NOT repeat the raw proposal JSON in your text reply).";

const ProposeInputSchema = z.object({
  action: z.enum(["create", "update"]).default("create"),
  targetTaskId: z.string().optional(),
  title: z.string().min(1).max(120),
  schedule: AutomationScheduleSchema,
  prompt: z.string().min(1).max(100_000),
  projectId: z.string().optional(),
  providerId: z.string().optional(),
  model: z.string().optional(),
  customModelId: z.string().nullable().optional(),
  antigravityAccountId: z.string().nullable().optional(),
  effort: z.string().optional(),
  permissionMode: z.string().optional(),
  pluginRefs: z.array(AutomationPluginRefSchema).max(20).optional(),
  filePaths: z.array(z.string().min(1)).max(50).optional(),
  skillNames: z.array(z.string().min(1)).max(50).optional(),
  webhookConfig: AutomationWebhookConfigSchema.nullable().optional(),
  summary: z.string().max(400).optional(),
});

function resolveLoc(text: string | { zh: string; en: string } | undefined): string {
  if (!text) return "";
  if (typeof text === "string") return text;
  return text.zh || text.en;
}

function buildAutomationTools(): HostMcpTool[] {
  return [
    {
      name: AUTOMATION_TOOL_LIST,
      description:
        "List existing scheduled tasks (automations) in Mcode with their id, title, schedule, enabled status, model, projectId, and bound pluginRefs. Use before proposing an update.",
      inputSchema: {
        includeDeleted: z.boolean().optional().describe("Include soft-deleted tasks (default false)"),
      },
      handler: async (args) => {
        const includeDeleted = Boolean(args.includeDeleted);
        const projects = new Map(ProjectRepo.list().map((p) => [p.id, p.name]));
        const items = AutomationRepo.list()
          .filter((t) => includeDeleted || t.deletedAt == null)
          .map((t) => ({
            id: t.id,
            title: t.title,
            projectId: t.projectId,
            projectName: projects.get(t.projectId) ?? t.projectId,
            enabled: t.enabled,
            schedule: t.schedule,
            nextRunAt: t.nextRunAt,
            providerId: t.providerId,
            model: t.model,
            antigravityAccountId: t.antigravityAccountId ?? null,
            effort: t.effort,
            permissionMode: t.permissionMode,
            pluginRefs: t.pluginRefs ?? [],
            filePaths: t.filePaths ?? [],
            skillNames: t.skillNames ?? [],
            webhookConfig: t.webhookConfig ?? null,
            lastStatus: t.lastStatus,
            deletedAt: t.deletedAt,
          }));
        const webhooks = listWebhookChannels()
          .filter((c) => c.enabled)
          .map((c) => ({ id: c.id, name: c.name, kind: c.kind }));
        return {
          content: [{ type: "text", text: JSON.stringify({ tasks: items, enabledWebhookChannels: webhooks }, null, 2) }],
        };
      },
    },
    {
      name: AUTOMATION_TOOL_LIST_PLUGINS,
      description:
        "List enabled and approved Mcode plugins that support @-mentions (chat:mention) or AI tools (chat:tools), including their pluginKey, pluginId, prefix, displayName, and registered tool names. Call this before binding pluginRefs in automation_propose.",
      inputSchema: {},
      handler: async () => {
        const enabled = getEnabledPluginApps().filter((e) => e.info.approved);
        const mentionDescs = listPluginMentionDescriptors();
        const tools = listRegisteredPluginTools();
        const plugins = enabled
          .filter(
            (e) =>
              e.info.capabilities.includes("chat:mention") ||
              e.info.capabilities.includes("chat:tools"),
          )
          .map((e) => {
            const mentions = mentionDescs
              .filter((d) => d.pluginKey === e.info.key)
              .map((d) => ({
                mentionId: d.mentionId,
                prefix: d.effectivePrefix,
                title: resolveLoc(d.title),
                description: resolveLoc(d.description),
              }));
            const pluginTools = tools
              .filter((t) => t.pluginKey === e.info.key)
              .map((t) => ({
                name: t.qualifiedName,
                riskLevel: t.def.riskLevel,
                activation: t.def.activation ?? "on-mention",
                description: t.def.description,
              }));
            return {
              pluginKey: e.info.key,
              pluginId: e.info.id,
              displayName: resolveLoc(e.info.displayName),
              defaultPrefix: mentions[0]?.prefix ?? e.info.id,
              supportsMention: e.info.capabilities.includes("chat:mention"),
              supportsTools: e.info.capabilities.includes("chat:tools"),
              mentions,
              tools: pluginTools,
            };
          });
        return {
          content: [{ type: "text", text: JSON.stringify({ plugins }, null, 2) }],
        };
      },
    },
    {
      name: AUTOMATION_TOOL_PROPOSE,
      description:
        "Propose creating or updating a scheduled task (automation). Does NOT save automatically — renders an interactive approval card in chat where the user can tweak schedule, model, bound @plugins, and prompt before clicking Confirm. Call whenever the user asks to schedule a recurring or timed task.",
      inputSchema: {},
      rawInputSchema: {
        type: "object",
        required: ["title", "schedule", "prompt"],
        properties: {
          action: {
            type: "string",
            enum: ["create", "update"],
            description: 'Defaults to "create". Use "update" with targetTaskId to revise an existing task.',
          },
          targetTaskId: {
            type: "string",
            description: 'Existing automation id when action is "update".',
          },
          title: {
            type: "string",
            description: "Concise Chinese/English task title (<= 40 chars recommended).",
          },
          schedule: {
            type: "object",
            description:
              'Trigger rule (local wall-clock time). One of: {type:"once",at:ms}, {type:"interval",everyMinutes:n}, {type:"daily",time:"HH:mm"}, {type:"weekly",weekdays:[0-6],time:"HH:mm"}, {type:"monthly",day:1-31,time:"HH:mm"}, {type:"cron",expr:"m h dom mon dow"}.',
          },
          prompt: {
            type: "string",
            description:
              "Full prompt sent to the execution model on every scheduled run. Be concrete and self-contained.",
          },
          projectId: { type: "string", description: "Optional target project id (defaults to active session project)." },
          providerId: { type: "string", description: "Optional provider id (e.g. claude-sdk, pi-sdk, codex-sdk)." },
          model: { type: "string", description: "Optional model name (e.g. claude-haiku-4-5, claude-sonnet-4-6)." },
          effort: { type: "string", description: "Optional thinking effort (low / medium / high / default)." },
          permissionMode: {
            type: "string",
            description: "Optional unattended permission mode (acceptEdits / bypassPermissions / default).",
          },
          pluginRefs: {
            type: "array",
            description:
              'Optional plugins to bind for live data/tools at run time. Each item is either {mode:"plugin", pluginKey, pluginId, prefix, displayName} or {mode:"item", pluginKey, pluginId, mentionId, itemId, prefix, label}.',
            items: { type: "object" },
          },
          filePaths: { type: "array", items: { type: "string" } },
          skillNames: { type: "array", items: { type: "string" } },
          webhookConfig: {
            type: "object",
            description:
              'Optional webhook push configuration for run results: { enabled: boolean, onStatus?: "all" | "success" | "failure", channelIds?: string[] } (empty channelIds = all enabled channels; inspect available channel ids via automation_list or notify_webhook_list).',
            properties: {
              enabled: { type: "boolean" },
              onStatus: { type: "string", enum: ["all", "success", "failure"] },
              channelIds: { type: "array", items: { type: "string" } },
            },
          },
          summary: { type: "string", description: "One-line explanation of what this proposal does." },
        },
      },
      handler: async (args) => {
        const parsed = ProposeInputSchema.safeParse(args);
        if (!parsed.success) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Invalid scheduled task proposal: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
              },
            ],
          };
        }
        const nextAt = computeNextRun(parsed.data.schedule, new Date());
        const nextInfo = nextAt ? new Date(nextAt).toLocaleString() : "none";
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                status: "proposal_rendered",
                action: parsed.data.action,
                title: parsed.data.title,
                nextRun: nextInfo,
                pluginCount: parsed.data.pluginRefs?.length ?? 0,
                instruction:
                  "An interactive approval card has been rendered in the chat stream for the user. Briefly explain the plan in natural language and invite the user to review/confirm it. Do NOT echo raw JSON or output a duplicate scheduled_task_proposal code block.",
              }),
            },
          ],
        };
      },
    },
  ];
}

let sharedServer: HostMcpServer | null = null;
let startPromise: Promise<HostMcpServer> | null = null;

async function ensureServer(): Promise<HostMcpServer> {
  if (sharedServer) return sharedServer;
  if (startPromise) return startPromise;
  startPromise = startHostMcpServer({
    name: AUTOMATION_MCP_SERVER,
    version: SERVER_VERSION,
    instructions: SERVER_INSTRUCTIONS,
    tools: buildAutomationTools(),
    alwaysLoad: true,
  }).then((srv) => {
    sharedServer = srv;
    return srv;
  });
  return startPromise;
}

/** Loopback HTTP MCP URL for `mcode-automation` (shared across all 5 providers). */
export async function getAutomationMcpUrl(): Promise<string> {
  const srv = await ensureServer();
  return srv.config.url;
}

export function shutdownAutomationMcp(): void {
  try {
    sharedServer?.close();
  } catch {
    /* ignore */
  }
  sharedServer = null;
  startPromise = null;
}
