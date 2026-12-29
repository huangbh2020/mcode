/**
 * Built-in loopback Streamable-HTTP MCP server (`mcode-bot`) for Bot
 * coordinator sessions (`session.kind === "bot"`).
 *
 * Pure Node.js HTTP implementation (mirrors `PluginToolsMcpHost`):
 *  - Bound strictly to `127.0.0.1` with an ephemeral port and a 48-hex-char
 *    random path token + loopback Host header check (DNS rebinding guard).
 *  - Per-session routing: `POST /<token>/s/<sessionId>` resolves the owning
 *    `{ botId, sessionId }` binding so tools can never cross Bot boundaries.
 *  - Dependency-injectable via `createBotMcpServer(deps)` so headless smoke
 *    tests can exercise the real HTTP JSON-RPC 2.0 protocol end-to-end.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { z } from "zod";
import {
  BotItemAskSchema,
  BotItemLinkSchema,
  BotItemStatusSchema,
  BotRoutineSchedulePresetSchema,
} from "@contracts/bot";
import {
  BOT_MCP_SERVER,
  BOT_TOOL_DELEGATE_LIST,
  BOT_TOOL_DELEGATE_SEND,
  BOT_TOOL_DELEGATE_START,
  BOT_TOOL_DELEGATE_STOP,
  BOT_TOOL_ITEM_GET,
  BOT_TOOL_ITEM_LIST,
  BOT_TOOL_ITEM_NEEDS_YOU,
  BOT_TOOL_ITEM_UPSERT,
  BOT_TOOL_MEMORY_FORGET,
  BOT_TOOL_PEER_LIST,
  BOT_TOOL_PROJECT_LIST,
  BOT_TOOL_PROVIDER_LIST,
  BOT_TOOL_ROUTINE_DELETE,
  BOT_TOOL_ROUTINE_LIST,
  BOT_TOOL_ROUTINE_UPSERT,
  BOT_TOOL_WORKER_LIST,
  BOT_TOOL_WORKER_SEND,
  BOT_TOOL_WORKER_START,
  BOT_TOOL_WORKER_STOP,
} from "./botMcpNames.js";
import type { BotWorkerProviderInfo } from "./botWorkerProviders.js";

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const SERVER_VERSION = "1.0.0";
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const SERVER_INSTRUCTIONS =
  "Mcode built-in Bot Coordinator tools. IRON RULE: You are strictly a task Coordinator/Dispatcher and NEVER execute hands-on work yourself. " +
  "Delegate ALL execution work (files, shell/scripts/builds/tests, browser automation, desktop control, web search, plugins, drafting/editing) " +
  "to isolated Workers via bot_worker_start / bot_worker_send — Workers have the full execution toolset. " +
  "When the owner @-mentions a peer Bot or a task fits another Bot's specialty/projects, use bot_peer_list and bot_delegate_start / bot_delegate_send to hand off work to that peer Bot. " +
  "Use bot_project_list to list authorized project IDs, bot_provider_list to inspect usable AI engines & models for Workers (optionally pass providerId/model/effort to bot_worker_start), " +
  "bot_item_* to track deliverables and owner decisions, " +
  "and bot_memory_forget to permanently remove a fact from MEMORY.md.";

export interface BotMcpSessionBinding {
  botId: string;
  sessionId: string;
}

export interface BotMcpRuntimeDeps {
  listAuthorizedProjects: (botId: string) => Array<{
    id: string;
    name: string;
    path: string;
    isDefault: boolean;
  }>;
  listAvailableProviders?: (
    botId: string,
  ) =>
    | Promise<{ defaultProviderId: string; providers: BotWorkerProviderInfo[] }>
    | { defaultProviderId: string; providers: BotWorkerProviderInfo[] };
  startWorker: (input: {
    botId: string;
    parentSessionId: string;
    projectId?: string;
    title: string;
    spec: string;
    mode?: "worktree" | "local";
    itemNumber?: number;
    providerId?: string;
    model?: string;
    effort?: string;
    pluginKeys?: string[];
  }) => Promise<unknown>;
  sendWorker: (input: {
    botId: string;
    parentSessionId: string;
    workerSessionId: string;
    message: string;
    pluginKeys?: string[];
  }) => Promise<unknown>;
  listWorkers: (botId: string) => unknown[];
  stopWorker: (botId: string, workerSessionId: string) => void;
  listPeerBots?: (botId: string) => Array<{
    id: string;
    slug: string;
    name: string;
    description: string;
    paused: boolean;
    defaultProjectName: string | null;
    authorizedProjectNames: string[];
  }>;
  startDelegation?: (input: {
    botId: string;
    parentSessionId: string;
    targetBotId: string;
    title: string;
    spec: string;
    itemNumber?: number;
  }) => Promise<unknown>;
  sendDelegation?: (input: {
    botId: string;
    parentSessionId: string;
    delegationSessionId: string;
    message: string;
  }) => Promise<unknown>;
  listDelegations?: (botId: string) => unknown[];
  stopDelegation?: (botId: string, delegationSessionId: string) => void;
  listItems: (botId: string) => unknown[];
  getItemByNumber: (botId: string, num: number) => unknown | null;
  upsertItem: (
    botId: string,
    sourceSessionId: string,
    input: {
      number?: number;
      title?: string;
      description?: string | null;
      doneMeans?: string | null;
      status?: z.infer<typeof BotItemStatusSchema>;
      waitNote?: string | null;
      closeNote?: string | null;
      comment?: string;
      link?: z.infer<typeof BotItemLinkSchema>;
      expectedVersion?: number;
    },
  ) => unknown;
  markNeedsYou: (
    botId: string,
    sourceSessionId: string,
    input: {
      number?: number;
      title?: string;
      doneMeans?: string | null;
      comment?: string;
      asks: z.infer<typeof BotItemAskSchema>[];
    },
  ) => unknown;
  forgetMemoryFact: (botId: string, fact: string) => Promise<{ removedLines: number; blocklistSize: number }>;
  listRoutines?: (botId: string) => unknown[];
  upsertRoutine?: (input: {
    botId: string;
    id?: string;
    title: string;
    prompt: string;
    schedule: z.infer<typeof BotRoutineSchedulePresetSchema>;
    enabled: boolean;
  }) => unknown;
  deleteRoutine?: (botId: string, routineId: string) => unknown;
}

interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export const BOT_MCP_TOOL_DESCRIPTORS: ReadonlyArray<McpToolDescriptor> = [
  {
    name: BOT_TOOL_PROJECT_LIST,
    description:
      "List Mcode projects authorized for this Bot (id, name, and whether it is the default bound project). Call before dispatching a worker with bot_worker_start when projectId is unknown.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_PROVIDER_LIST,
    description:
      "List local AI engines/providers available on this machine for dispatching Workers (id, displayName, usable status, builtinModels, thinkingLevels). Call before passing a non-default providerId/model/effort to bot_worker_start.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_WORKER_START,
    description:
      "MANDATORY for any project-level task: dispatch an isolated Worker session in an authorized Mcode project to inspect files/directories, research, plan content/features, draft or edit docs/code, or run scripts/builds/tests. Set `mode: \"local\"` for lightweight read-only investigation, web search, browser tasks, or non-mutating commands (skips creating a Git worktree/branch for much faster startup); leave `mode` omitted or set `\"worktree\"` whenever the task may edit files or run builds/tests in a Git repo (automatically isolates edits on an `mcode/*` branch). For follow-up lightweight checks on the same topic, prefer `bot_worker_send` to reuse the existing Worker. Optionally choose a specific AI engine (`providerId`), `model`, or `effort` (omit to inherit this Bot's own engine). After calling this tool, reply to the user in 1-2 short lines and end your turn — Mcode automatically wakes you with the Worker's report when it completes.",
    inputSchema: {
      type: "object",
      required: ["title", "spec"],
      properties: {
        projectId: {
          type: "string",
          description: "Target project id (or exact project name) from bot_project_list; omit to use this Bot's default bound project.",
        },
        title: { type: "string", description: "Short descriptive task title for the worker session." },
        spec: {
          type: "string",
          description: "Clear, self-contained specification, context, and expected deliverable for the worker.",
        },
        mode: {
          type: "string",
          enum: ["worktree", "local"],
          description:
            "Execution isolation mode. Omit or pass 'worktree' for any task that edits files, writes code, or may dirty the repo (default, creates an isolated mcode/* Git worktree branch). Pass 'local' for lightweight read-only lookups, code Q&A, web research, browser tasks, or non-mutating commands (runs directly in the project directory without creating a worktree).",
        },
        itemNumber: {
          type: "integer",
          minimum: 1,
          description: "Optional Bot Item #number to link this worker to.",
        },
        providerId: {
          type: "string",
          description:
            "Optional AI engine for this worker (e.g. 'claude-sdk', 'codex-sdk', 'pi-sdk', 'opencode-sdk', 'antigravity-acp', or short alias like 'codex' / 'claude'). Omit to inherit this Bot's default engine.",
        },
        model: {
          type: "string",
          description:
            "Optional model id for the chosen provider (omit to use the provider's default model; pass only when the user names a model or a specific model is needed).",
        },
        effort: {
          type: "string",
          description:
            "Optional thinking/effort level supported by the chosen provider (e.g. 'low', 'medium', 'high'). Omit to use default.",
        },
        pluginKeys: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional plugin keys to forward to this Worker (restricted to plugins the owner @-mentioned in this conversation and that are currently enabled). Omit to automatically forward the plugin(s) @-mentioned in the owner's current turn; pass [] to forward no new plugins.",
        },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_WORKER_SEND,
    description: "Send a follow-up instruction to an existing worker session previously started by this Bot.",
    inputSchema: {
      type: "object",
      required: ["workerSessionId", "message"],
      properties: {
        workerSessionId: { type: "string", description: "Worker session id from bot_worker_start or bot_worker_list." },
        message: { type: "string", description: "Follow-up prompt or feedback for the worker." },
        pluginKeys: {
          type: "array",
          items: { type: "string" },
          description:
            "Optional plugin keys to add/forward on this follow-up (unioned with plugins already active on this Worker; restricted to plugins the owner @-mentioned in this conversation). Omit to automatically forward the plugin(s) @-mentioned in the owner's current turn; pass [] to forward no new plugins.",
        },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_WORKER_LIST,
    description: "List worker sessions dispatched by this Bot, including status, worktree path, and touched files.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_WORKER_STOP,
    description: "Interrupt a currently running worker session owned by this Bot.",
    inputSchema: {
      type: "object",
      required: ["workerSessionId"],
      properties: {
        workerSessionId: { type: "string", description: "Worker session id to stop." },
      },
    },
  },
  {
    name: BOT_TOOL_PEER_LIST,
    description:
      "List other peer Bots configured in Mcode (id, slug, name, description, paused status, authorized project names). Call before delegating a task with bot_delegate_start when targetBotId is unknown.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_DELEGATE_START,
    description:
      "Delegate a task to another peer Bot in Mcode (running in that Bot's own isolated delegated session with its own SOUL, MEMORY, and authorized projects). Use whenever the owner @-mentions another Bot or requests handoff to a peer Bot. After calling this tool, reply to the owner in 1-2 short lines and end your turn — Mcode automatically wakes you with the peer Bot's final report once it (and any Workers it dispatches) finishes.",
    inputSchema: {
      type: "object",
      required: ["targetBotId", "title", "spec"],
      properties: {
        targetBotId: {
          type: "string",
          description: "Target peer Bot id, slug, or exact name from bot_peer_list or the user's @-mention.",
        },
        title: { type: "string", description: "Short descriptive task title for the peer Bot." },
        spec: {
          type: "string",
          description:
            "Clear, self-contained specification, relevant context distilled from this conversation, and expected deliverables for the peer Bot.",
        },
        itemNumber: {
          type: "integer",
          minimum: 1,
          description: "Optional Bot Item #number in this Bot to link the delegation to.",
        },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_DELEGATE_SEND,
    description:
      "Send a follow-up instruction, confirmation, or feedback to an existing peer-Bot delegation session previously started by this Bot.",
    inputSchema: {
      type: "object",
      required: ["delegationSessionId", "message"],
      properties: {
        delegationSessionId: {
          type: "string",
          description: "Delegation session id from bot_delegate_start or bot_delegate_list.",
        },
        message: { type: "string", description: "Follow-up prompt or feedback for the peer Bot." },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_DELEGATE_LIST,
    description:
      "List peer-Bot delegation sessions started by this Bot, including target Bot, title, and running status.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_DELEGATE_STOP,
    description:
      "Interrupt a currently running peer-Bot delegation started by this Bot (and cascade-stop its active child Workers).",
    inputSchema: {
      type: "object",
      required: ["delegationSessionId"],
      properties: {
        delegationSessionId: { type: "string", description: "Delegation session id to stop." },
      },
    },
  },
  {
    name: BOT_TOOL_ITEM_LIST,
    description: "List all structured work items (deliverables & decisions) tracked by this Bot.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_ITEM_GET,
    description: "Read full details, links, and comment timeline of one Bot Item by its #number.",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: { type: "integer", minimum: 1, description: "Item number (e.g. 1)." },
      },
    },
  },
  {
    name: BOT_TOOL_ITEM_UPSERT,
    description:
      "Create a new Bot Item (omit `number`) or update an existing item (`number` set). Track deliverables, status transitions (planned/in_progress/waiting/done/cancelled), comments, and external links.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "integer", minimum: 1, description: "Existing item #number to update; omit to create." },
        title: { type: "string", description: "Concise item title (required when creating)." },
        description: { type: "string", description: "Detailed context or scope." },
        doneMeans: { type: "string", description: "Concrete definition of done." },
        status: {
          type: "string",
          enum: ["planned", "in_progress", "waiting", "needs-you", "stale", "done", "cancelled"],
        },
        waitNote: { type: "string", description: "What external event/review this item is waiting on." },
        closeNote: { type: "string", description: "Resolution summary when closing." },
        comment: { type: "string", description: "Progress update comment to append to the timeline." },
        link: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["worker", "delegation", "pr", "url", "file", "automation"] },
            ref: { type: "string" },
            label: { type: "string" },
          },
          required: ["kind", "ref"],
        },
        expectedVersion: { type: "integer", minimum: 1, description: "Optional optimistic lock version." },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_ITEM_NEEDS_YOU,
    description:
      "Put a Bot Item into `needs-you` status with one or more structured decision questions for the owner. Surfaces an interactive card & sidebar badge; when the owner answers, Mcode wakes this session automatically.",
    inputSchema: {
      type: "object",
      required: ["asks"],
      properties: {
        number: { type: "integer", minimum: 1, description: "Existing item #number (omit to create a new item)." },
        title: { type: "string", description: "Item title when creating a new item." },
        doneMeans: { type: "string" },
        comment: { type: "string", description: "Brief context shown above the questions." },
        asks: {
          type: "array",
          minItems: 1,
          maxItems: 6,
          items: {
            type: "object",
            required: ["question"],
            properties: {
              question: { type: "string" },
              options: { type: "array", items: { type: "string" } },
              recommended: { type: "integer", minimum: 1, description: "1-based index of recommended option." },
              multi: { type: "boolean", description: "Allow selecting multiple options." },
            },
          },
        },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_MEMORY_FORGET,
    description:
      "Permanently forget a fact from MEMORY.md and register it in the re-add guard blocklist so it does not come back in future turns.",
    inputSchema: {
      type: "object",
      required: ["fact"],
      properties: {
        fact: { type: "string", minLength: 3, description: "Exact phrase or line to forget from MEMORY.md." },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_ROUTINE_LIST,
    description:
      "List this Bot's scheduled routines and proactive loops (look-around, tidy, custom schedules).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: BOT_TOOL_ROUTINE_UPSERT,
    description:
      "Create or update a scheduled routine for this Bot so it runs automatically at the specified schedule.",
    inputSchema: {
      type: "object",
      required: ["title", "prompt", "schedule"],
      properties: {
        id: { type: "string", description: "Existing routine id to update (omit to create a new routine)." },
        title: { type: "string", description: "Short descriptive routine name." },
        prompt: { type: "string", description: "Prompt executed when the routine fires." },
        enabled: { type: "boolean", description: "Whether the routine is active (defaults to true)." },
        schedule: {
          type: "object",
          description:
            'Schedule rule: {type:"daily",time:"09:00"} | {type:"weekly",weekdays:[1,2,3,4,5],time:"09:00"} | {type:"interval",everyMinutes:60} | {type:"monthly",day:1,time:"09:00"} | {type:"cron",expr:"0 9 * * *"} | {type:"once",at:1735689600000}',
        },
      },
    },
  },
  {
    name: BOT_TOOL_ROUTINE_DELETE,
    description: "Delete a scheduled routine owned by this Bot.",
    inputSchema: {
      type: "object",
      required: ["routineId"],
      properties: {
        routineId: { type: "string", description: "Routine id to delete." },
      },
    },
  },
];

const WorkerStartSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(120),
  spec: z.string().trim().min(1).max(100_000),
  mode: z.enum(["worktree", "local"]).optional(),
  itemNumber: z.number().int().min(1).optional(),
  providerId: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  effort: z.string().trim().min(1).max(64).optional(),
  pluginKeys: z.array(z.string().trim().min(1)).max(20).optional(),
});

const WorkerSendSchema = z.object({
  workerSessionId: z.string().trim().min(1),
  message: z.string().trim().min(1).max(100_000),
  pluginKeys: z.array(z.string().trim().min(1)).max(20).optional(),
});

const WorkerStopSchema = z.object({
  workerSessionId: z.string().trim().min(1),
});

const DelegateStartSchema = z.object({
  targetBotId: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(120),
  spec: z.string().trim().min(1).max(100_000),
  itemNumber: z.number().int().min(1).optional(),
});

const DelegateSendSchema = z.object({
  delegationSessionId: z.string().trim().min(1),
  message: z.string().trim().min(1).max(100_000),
});

const DelegateStopSchema = z.object({
  delegationSessionId: z.string().trim().min(1),
});

const ItemGetSchema = z.object({
  number: z.number().int().min(1),
});

const ItemUpsertSchema = z.object({
  number: z.number().int().min(1).optional(),
  title: z.string().trim().max(200).optional(),
  description: z.string().max(20_000).nullable().optional(),
  doneMeans: z.string().max(2_000).nullable().optional(),
  status: BotItemStatusSchema.optional(),
  waitNote: z.string().max(2_000).nullable().optional(),
  closeNote: z.string().max(4_000).nullable().optional(),
  comment: z.string().max(20_000).optional(),
  link: BotItemLinkSchema.optional(),
  expectedVersion: z.number().int().min(1).optional(),
});

const ItemNeedsYouSchema = z.object({
  number: z.number().int().min(1).optional(),
  title: z.string().trim().max(200).optional(),
  doneMeans: z.string().max(2_000).nullable().optional(),
  comment: z.string().max(10_000).optional(),
  asks: z.array(BotItemAskSchema).min(1).max(6),
});

const MemoryForgetSchema = z.object({
  fact: z.string().trim().min(3).max(500),
});

const RoutineUpsertMcpSchema = z.object({
  id: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(10_000),
  schedule: BotRoutineSchedulePresetSchema,
  enabled: z.boolean().default(true),
});

const RoutineDeleteMcpSchema = z.object({
  routineId: z.string().trim().min(1),
});

function isLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const h = hostHeader.toLowerCase();
  return (
    h === `127.0.0.1:${port}` ||
    h === `localhost:${port}` ||
    h === `[::1]:${port}` ||
    h === "127.0.0.1" ||
    h === "localhost"
  );
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body exceeds limit"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err instanceof Error ? err : new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function okText(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errText(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export interface BotMcpServerHandle {
  urlForSession: (sessionId: string) => string;
  registerSession: (binding: BotMcpSessionBinding) => string;
  unregisterSession: (sessionId: string) => void;
  close: () => Promise<void>;
}

export async function createBotMcpServer(deps: BotMcpRuntimeDeps): Promise<BotMcpServerHandle> {
  const token = randomBytes(24).toString("hex");
  const bindings = new Map<string, BotMcpSessionBinding>();
  let port = 0;

  async function dispatchTool(
    binding: BotMcpSessionBinding,
    name: string,
    rawArgs: unknown,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: boolean }> {
    const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    try {
      switch (name) {
        case BOT_TOOL_PROJECT_LIST:
          return okText({
            projects: deps.listAuthorizedProjects(binding.botId).map((p) => ({
              id: p.id,
              name: p.name,
              isDefault: p.isDefault,
            })),
            note: "Delegate work in any project via bot_worker_start(projectId, title, spec). Do not inspect project folders directly in the coordinator context.",
          });

        case BOT_TOOL_PROVIDER_LIST: {
          const info = deps.listAvailableProviders
            ? await deps.listAvailableProviders(binding.botId)
            : { defaultProviderId: "", providers: [] };
          return okText({
            defaultProviderId: info.defaultProviderId,
            providers: info.providers.map((p) => ({
              id: p.id,
              displayName: p.displayName,
              usable: p.usable,
              ...(p.reason ? { reason: p.reason } : {}),
              isBotDefault: p.id === info.defaultProviderId,
              builtinModels: p.builtinModels,
              thinkingLevels: p.thinkingLevels,
            })),
            note: "Omit providerId in bot_worker_start to inherit this Bot's default engine. Pass providerId (and optional model/effort) only when the user names one or a specific engine fits the task better.",
          });
        }

        case BOT_TOOL_WORKER_START: {
          const parsed = WorkerStartSchema.parse(args);
          const result = await deps.startWorker({
            botId: binding.botId,
            parentSessionId: binding.sessionId,
            ...parsed,
          });
          return okText({
            ...(result && typeof result === "object" ? (result as Record<string, unknown>) : { result }),
            nextStep:
              "Worker is now running in an isolated session. Tell the user in 1-2 short lines what you dispatched and end your turn immediately — Mcode will automatically wake you with the report when the worker finishes.",
          });
        }

        case BOT_TOOL_WORKER_SEND: {
          const parsed = WorkerSendSchema.parse(args);
          const result = await deps.sendWorker({
            botId: binding.botId,
            parentSessionId: binding.sessionId,
            ...parsed,
          });
          return okText({
            ...(result && typeof result === "object" ? (result as Record<string, unknown>) : { result }),
            nextStep:
              "Follow-up sent to the worker. Tell the user briefly and end your turn — Mcode will wake you when the worker replies.",
          });
        }

        case BOT_TOOL_WORKER_LIST:
          return okText({ workers: deps.listWorkers(binding.botId) });

        case BOT_TOOL_WORKER_STOP: {
          const parsed = WorkerStopSchema.parse(args);
          deps.stopWorker(binding.botId, parsed.workerSessionId);
          return okText({ ok: true, workerSessionId: parsed.workerSessionId });
        }

        case BOT_TOOL_PEER_LIST: {
          const peers = deps.listPeerBots ? deps.listPeerBots(binding.botId) : [];
          return okText({
            peers,
            note: "Delegate specialized tasks to a peer Bot via bot_delegate_start(targetBotId, title, spec). Each peer Bot runs in its own isolated session with its own SOUL, MEMORY, and authorized projects.",
          });
        }

        case BOT_TOOL_DELEGATE_START: {
          if (!deps.startDelegation) {
            return errText("Peer Bot delegation is not enabled in this runtime.");
          }
          const parsed = DelegateStartSchema.parse(args);
          const result = await deps.startDelegation({
            botId: binding.botId,
            parentSessionId: binding.sessionId,
            ...parsed,
          });
          return okText({
            ...(result && typeof result === "object" ? (result as Record<string, unknown>) : { result }),
            nextStep:
              "Task delegated to peer Bot in an isolated session. Tell the owner in 1-2 short lines what you delegated and end your turn immediately — Mcode will automatically wake you with the peer Bot's final report once it (and any Workers it spawns) finishes.",
          });
        }

        case BOT_TOOL_DELEGATE_SEND: {
          if (!deps.sendDelegation) {
            return errText("Peer Bot delegation is not enabled in this runtime.");
          }
          const parsed = DelegateSendSchema.parse(args);
          const result = await deps.sendDelegation({
            botId: binding.botId,
            parentSessionId: binding.sessionId,
            ...parsed,
          });
          return okText({
            ...(result && typeof result === "object" ? (result as Record<string, unknown>) : { result }),
            nextStep:
              "Follow-up sent to the peer Bot. Tell the owner briefly and end your turn — Mcode will wake you when the peer Bot replies.",
          });
        }

        case BOT_TOOL_DELEGATE_LIST:
          return okText({ delegations: deps.listDelegations ? deps.listDelegations(binding.botId) : [] });

        case BOT_TOOL_DELEGATE_STOP: {
          if (!deps.stopDelegation) {
            return errText("Peer Bot delegation is not enabled in this runtime.");
          }
          const parsed = DelegateStopSchema.parse(args);
          deps.stopDelegation(binding.botId, parsed.delegationSessionId);
          return okText({ ok: true, delegationSessionId: parsed.delegationSessionId });
        }

        case BOT_TOOL_ITEM_LIST:
          return okText({ items: deps.listItems(binding.botId) });

        case BOT_TOOL_ITEM_GET: {
          const parsed = ItemGetSchema.parse(args);
          const item = deps.getItemByNumber(binding.botId, parsed.number);
          if (!item) return errText(`Item #${parsed.number} not found.`);
          return okText({ item });
        }

        case BOT_TOOL_ITEM_UPSERT: {
          const parsed = ItemUpsertSchema.parse(args);
          const item = deps.upsertItem(binding.botId, binding.sessionId, parsed);
          return okText({ item });
        }

        case BOT_TOOL_ITEM_NEEDS_YOU: {
          const parsed = ItemNeedsYouSchema.parse(args);
          const item = deps.markNeedsYou(binding.botId, binding.sessionId, parsed);
          return okText({ item });
        }

        case BOT_TOOL_MEMORY_FORGET: {
          const parsed = MemoryForgetSchema.parse(args);
          const res = await deps.forgetMemoryFact(binding.botId, parsed.fact);
          return okText({ ok: true, ...res });
        }

        case BOT_TOOL_ROUTINE_LIST: {
          if (!deps.listRoutines) return errText("Routine tools are unavailable in this runtime.");
          return okText({ routines: deps.listRoutines(binding.botId) });
        }

        case BOT_TOOL_ROUTINE_UPSERT: {
          if (!deps.upsertRoutine) return errText("Routine tools are unavailable in this runtime.");
          const parsed = RoutineUpsertMcpSchema.parse(args);
          const routine = deps.upsertRoutine({ botId: binding.botId, ...parsed });
          return okText({ routine });
        }

        case BOT_TOOL_ROUTINE_DELETE: {
          if (!deps.deleteRoutine) return errText("Routine tools are unavailable in this runtime.");
          const parsed = RoutineDeleteMcpSchema.parse(args);
          const res = deps.deleteRoutine(binding.botId, parsed.routineId);
          return okText({ ok: true, res });
        }

        default:
          return errText(`Unknown mcode-bot tool: ${name}`);
      }
    } catch (err) {
      return errText((err as Error).message || String(err));
    }
  }

  const server: Server = createServer(async (req, res) => {
    if (!isLoopbackHost(req.headers.host, port)) {
      res.writeHead(403).end();
      return;
    }

    const urlPath = (req.url ?? "").split("?")[0] ?? "";
    const match = /^\/([a-f0-9]+)\/s\/([^/]+)$/.exec(urlPath);
    if (!match || match[1] !== token) {
      res.writeHead(404).end();
      return;
    }
    const sessionId = decodeURIComponent(match[2]!);

    if (req.method === "GET") {
      res.writeHead(405, { Allow: "POST, DELETE" }).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: (err as Error).message },
      });
      return;
    }

    const messages = Array.isArray(body) ? body : [body];
    const responses: unknown[] = [];

    for (const raw of messages) {
      if (!raw || typeof raw !== "object") continue;
      const msg = raw as { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
      const isNotification = msg.id === undefined;

      if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
        continue;
      }

      if (msg.method === "initialize") {
        if (!isNotification) {
          responses.push({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion:
                typeof msg.params?.protocolVersion === "string"
                  ? msg.params.protocolVersion
                  : DEFAULT_PROTOCOL_VERSION,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: BOT_MCP_SERVER, version: SERVER_VERSION },
              instructions: SERVER_INSTRUCTIONS,
            },
          });
        }
        continue;
      }

      if (msg.method === "ping") {
        if (!isNotification) responses.push({ jsonrpc: "2.0", id: msg.id, result: {} });
        continue;
      }

      if (msg.method === "tools/list") {
        if (!isNotification) {
          responses.push({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: BOT_MCP_TOOL_DESCRIPTORS },
          });
        }
        continue;
      }

      if (msg.method === "tools/call") {
        const binding = bindings.get(sessionId);
        if (!binding) {
          if (!isNotification) {
            responses.push({
              jsonrpc: "2.0",
              id: msg.id,
              result: errText(`Session ${sessionId} is no longer bound to a Bot.`),
            });
          }
          continue;
        }
        const toolName = typeof msg.params?.name === "string" ? msg.params.name : "";
        const toolArgs = msg.params?.arguments;
        const result = await dispatchTool(binding, toolName, toolArgs);
        if (!isNotification) {
          responses.push({ jsonrpc: "2.0", id: msg.id, result });
        }
        continue;
      }

      if (!isNotification) {
        responses.push({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method ?? "(missing)"}` },
        });
      }
    }

    if (responses.length === 0) {
      res.writeHead(202).end();
      return;
    }
    sendJson(res, 200, Array.isArray(body) ? responses : responses[0]);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind mcode-bot MCP server port"));
        return;
      }
      port = addr.port;
      resolve();
    });
  });

  const urlForSession = (sessionId: string): string =>
    `http://127.0.0.1:${port}/${token}/s/${encodeURIComponent(sessionId)}`;

  return {
    urlForSession,
    registerSession: (binding) => {
      bindings.set(binding.sessionId, binding);
      return urlForSession(binding.sessionId);
    },
    unregisterSession: (sessionId) => {
      bindings.delete(sessionId);
    },
    close: () =>
      new Promise<void>((resolve) => {
        bindings.clear();
        server.close(() => resolve());
      }),
  };
}

/* ── Shared singleton wired to Mcode's live main-process services ── */

let sharedHandle: BotMcpServerHandle | null = null;
let startPromise: Promise<BotMcpServerHandle> | null = null;

async function ensureSharedBotMcpServer(): Promise<BotMcpServerHandle> {
  if (sharedHandle) return sharedHandle;
  if (startPromise) return startPromise;
  startPromise = (async () => {
    const [
      { botManager },
      { botItemService },
      { forgetMemoryFact },
      dispatcher,
      delegationDispatcher,
      { probeWorkerProviders },
      routineService,
    ] = await Promise.all([
      import("./BotManager.js"),
      import("./botItemService.js"),
      import("./botMemoryService.js"),
      import("./botWorkerDispatcher.js"),
      import("./botDelegationDispatcher.js"),
      import("./botWorkerProviders.js"),
      import("./botRoutineService.js"),
    ]);

    const handle = await createBotMcpServer({
      listAuthorizedProjects: (botId) => {
        const bot = botManager.get(botId);
        if (!bot) return [];
        const { defaultProject, authorizedProjects } = botManager.resolveAuthorizedProjects(bot);
        return authorizedProjects.map((p) => ({
          id: p.id,
          name: p.name,
          path: p.path,
          isDefault: defaultProject?.id === p.id,
        }));
      },
      listAvailableProviders: async (botId) => {
        const bot = botManager.get(botId);
        const providers = await probeWorkerProviders();
        return {
          defaultProviderId: bot?.providerId ?? "",
          providers,
        };
      },
      startWorker: (input) => dispatcher.dispatchBotWorker(input),
      sendWorker: (input) => dispatcher.sendMessageToBotWorker(input),
      listWorkers: (botId) => dispatcher.listBotWorkers(botId),
      stopWorker: (botId, workerSessionId) => dispatcher.stopBotWorker(botId, workerSessionId),
      listPeerBots: (botId) => botManager.listPeerBots(botId),
      startDelegation: (input) => delegationDispatcher.dispatchBotDelegation(input),
      sendDelegation: (input) => delegationDispatcher.sendMessageToBotDelegation(input),
      listDelegations: (botId) => delegationDispatcher.listBotDelegations(botId),
      stopDelegation: (botId, delegationSessionId) =>
        delegationDispatcher.stopBotDelegation(botId, delegationSessionId),
      listItems: (botId) => botItemService.list(botId),
      getItemByNumber: (botId, num) => botItemService.getByNumber(botId, num),
      upsertItem: (botId, sourceSessionId, input) =>
        botItemService.upsert(botId, sourceSessionId, input),
      markNeedsYou: (botId, sourceSessionId, input) =>
        botItemService.markNeedsYou(botId, sourceSessionId, input),
      forgetMemoryFact: async (botId, fact) => {
        const bot = botManager.get(botId);
        if (!bot) throw new Error(`Bot not found: ${botId}`);
        return forgetMemoryFact(botManager.getBotHomeDir(bot), fact);
      },
      listRoutines: (botId) => routineService.listBotRoutines(botId),
      upsertRoutine: (input) => routineService.upsertBotRoutine(input),
      deleteRoutine: (botId, routineId) => routineService.deleteBotRoutine(botId, routineId),
    });
    sharedHandle = handle;
    return handle;
  })().finally(() => {
    startPromise = null;
  });
  return startPromise;
}

export async function getBotMcpUrlForSession(botId: string, sessionId: string): Promise<string> {
  const handle = await ensureSharedBotMcpServer();
  return handle.registerSession({ botId, sessionId });
}

export function unregisterBotMcpSession(sessionId: string): void {
  sharedHandle?.unregisterSession(sessionId);
}

export function shutdownBotMcp(): void {
  const h = sharedHandle;
  sharedHandle = null;
  if (h) {
    void h.close().catch(() => {});
  }
}
