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
  BotWorkerCapabilitySchema,
  type BotWorkerCapability,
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
  "Mcode Bot Coordinator tools. Delegate ALL hands-on work (files, shell, browser, desktop, web, plugins) to Workers via bot_worker_start / bot_worker_send. Keep specs concise (<=300 chars), reuse warm Workers on the same topic, and pass `capabilities` only when browser/desktop/automation/notify MCP is needed.";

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
    capabilities?: BotWorkerCapability[];
  }) => Promise<unknown>;
  sendWorker: (input: {
    botId: string;
    parentSessionId: string;
    workerSessionId: string;
    message: string;
    providerId?: string;
    model?: string;
    effort?: string;
    pluginKeys?: string[];
    capabilities?: BotWorkerCapability[];
  }) => Promise<unknown>;
  listWorkers: (botId: string) => unknown[] | Promise<unknown[]>;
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
    description: "List authorized Mcode projects (id, name, isDefault).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: BOT_TOOL_PROVIDER_LIST,
    description: "List usable local AI engines, models, and thinking levels for Workers.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: BOT_TOOL_WORKER_START,
    description:
      "Dispatch an isolated Worker for any project/execution task. Pass `mode: \"local\"` for read-only/Q&A/browser/non-mutating checks; omit for file edits (isolated worktree). Prefer `bot_worker_send` to reuse a recent same-topic Worker (`usedTokens < 150K`). Keep `spec` concise and faithful to the owner's ask (<=300 chars; <=100 chars for simple tasks; no unsolicited audits). Pass `capabilities` only if browser/desktop/automation/notify MCP is needed. After calling, reply in 1-2 lines and end your turn.",
    inputSchema: {
      type: "object",
      required: ["title", "spec"],
      properties: {
        projectId: {
          type: "string",
          description: "Target project id or name; omit for default bound project.",
        },
        title: { type: "string", description: "Short task title." },
        spec: {
          type: "string",
          description: "Concise, faithful task spec (<=300 chars normal, <=100 chars simple; no scope creep).",
        },
        mode: {
          type: "string",
          enum: ["worktree", "local"],
          description: "'local' for read-only/browser/non-mutating tasks; omit ('worktree') when editing files.",
        },
        capabilities: {
          type: "array",
          items: { type: "string", enum: ["browser", "desktop", "automation", "notify"] },
          description:
            "Optional extra built-in MCPs to mount. Omit for pure code/file/shell/plugin work; pass ['browser'] etc. only when needed.",
        },
        itemNumber: {
          type: "integer",
          minimum: 1,
          description: "Optional Bot Item #number.",
        },
        providerId: {
          type: "string",
          description: "Optional engine override (omit to inherit Bot default).",
        },
        model: {
          type: "string",
          description: "Optional model id override.",
        },
        effort: {
          type: "string",
          description: "Optional thinking/effort level override.",
        },
        pluginKeys: {
          type: "array",
          items: { type: "string" },
          description: "Optional subset of `@`-mentioned plugin keys to forward (omit = auto-forward; [] = none).",
        },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_WORKER_SEND,
    description:
      "Send a follow-up instruction to an existing Worker (preferred over spawning a new Worker on the same project/topic while usedTokens < 150K). Pass `providerId` (and optional `model`/`effort`) to switch that Worker onto another Agent in place while keeping its conversation and worktree context.",
    inputSchema: {
      type: "object",
      required: ["workerSessionId", "message"],
      properties: {
        workerSessionId: { type: "string", description: "Existing worker session id." },
        message: { type: "string", description: "Concise follow-up instruction or feedback." },
        providerId: {
          type: "string",
          description: "Optional engine override to switch this Worker to another Agent while keeping its history and worktree.",
        },
        model: {
          type: "string",
          description: "Optional model id override.",
        },
        effort: {
          type: "string",
          description: "Optional thinking/effort level override.",
        },
        capabilities: {
          type: "array",
          items: { type: "string", enum: ["browser", "desktop", "automation", "notify"] },
          description: "Optional extra built-in MCPs to add on this follow-up.",
        },
        pluginKeys: {
          type: "array",
          items: { type: "string" },
          description: "Optional plugin keys to forward (omit = auto-forward; [] = none).",
        },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_WORKER_LIST,
    description:
      "List recent Worker sessions (status, mode, worktreePath, worktreeBranch, worktreeState: dirty|unmerged|merged|missing, usedTokens, modifiedFiles).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_WORKER_STOP,
    description: "Interrupt a running Worker session.",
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
    description: "List peer Bots available for delegation.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: BOT_TOOL_DELEGATE_START,
    description:
      "Delegate a task to a peer Bot in its own isolated session. Keep `spec` concise; reply in 1-2 lines and end your turn.",
    inputSchema: {
      type: "object",
      required: ["targetBotId", "title", "spec"],
      properties: {
        targetBotId: { type: "string", description: "Target peer Bot id, slug, or name." },
        title: { type: "string", description: "Short task title." },
        spec: { type: "string", description: "Concise self-contained spec for the peer Bot." },
        itemNumber: { type: "integer", minimum: 1, description: "Optional Bot Item #number." },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_DELEGATE_SEND,
    description: "Send a follow-up instruction to an existing peer-Bot delegation.",
    inputSchema: {
      type: "object",
      required: ["delegationSessionId", "message"],
      properties: {
        delegationSessionId: { type: "string", description: "Delegation session id." },
        message: { type: "string", description: "Follow-up prompt." },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_DELEGATE_LIST,
    description: "List peer-Bot delegation sessions started by this Bot.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: BOT_TOOL_DELEGATE_STOP,
    description: "Interrupt a running peer-Bot delegation.",
    inputSchema: {
      type: "object",
      required: ["delegationSessionId"],
      properties: {
        delegationSessionId: { type: "string", description: "Delegation session id." },
      },
    },
  },
  {
    name: BOT_TOOL_ITEM_LIST,
    description: "List structured work items tracked by this Bot.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: BOT_TOOL_ITEM_GET,
    description: "Get full details of one Bot Item by #number.",
    inputSchema: {
      type: "object",
      required: ["number"],
      properties: {
        number: { type: "integer", minimum: 1, description: "Item #number." },
      },
    },
  },
  {
    name: BOT_TOOL_ITEM_UPSERT,
    description: "Create (omit `number`) or update a Bot Item's status, notes, comments, or links.",
    inputSchema: {
      type: "object",
      properties: {
        number: { type: "integer", minimum: 1 },
        title: { type: "string" },
        description: { type: "string" },
        doneMeans: { type: "string" },
        status: {
          type: "string",
          enum: ["planned", "in_progress", "waiting", "needs-you", "stale", "done", "cancelled"],
        },
        waitNote: { type: "string" },
        closeNote: { type: "string" },
        comment: { type: "string" },
        link: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["worker", "delegation", "pr", "url", "file", "automation"] },
            ref: { type: "string" },
            label: { type: "string" },
          },
          required: ["kind", "ref"],
        },
        expectedVersion: { type: "integer", minimum: 1 },
      },
    },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: BOT_TOOL_ITEM_NEEDS_YOU,
    description: "Mark a Bot Item `needs-you` with structured decision questions for the owner.",
    inputSchema: {
      type: "object",
      required: ["asks"],
      properties: {
        number: { type: "integer", minimum: 1 },
        title: { type: "string" },
        doneMeans: { type: "string" },
        comment: { type: "string" },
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
              recommended: { type: "integer", minimum: 1 },
              multi: { type: "boolean" },
            },
          },
        },
      },
    },
  },
  {
    name: BOT_TOOL_MEMORY_FORGET,
    description: "Permanently forget a fact from MEMORY.md and block re-adding it.",
    inputSchema: {
      type: "object",
      required: ["fact"],
      properties: {
        fact: { type: "string", minLength: 3 },
      },
    },
  },
  {
    name: BOT_TOOL_ROUTINE_LIST,
    description: "List scheduled routines and proactive loops for this Bot.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: BOT_TOOL_ROUTINE_UPSERT,
    description: "Create or update a scheduled routine for this Bot.",
    inputSchema: {
      type: "object",
      required: ["title", "prompt", "schedule"],
      properties: {
        id: { type: "string" },
        title: { type: "string" },
        prompt: { type: "string" },
        enabled: { type: "boolean" },
        schedule: {
          type: "object",
          description:
            'daily/weekly/interval/monthly/cron/once rule (e.g. {type:"daily",time:"09:00"}).',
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
        routineId: { type: "string" },
      },
    },
  },
];

const PEER_DELEGATION_TOOL_NAMES = new Set<string>([
  BOT_TOOL_PEER_LIST,
  BOT_TOOL_DELEGATE_START,
  BOT_TOOL_DELEGATE_SEND,
  BOT_TOOL_DELEGATE_LIST,
  BOT_TOOL_DELEGATE_STOP,
]);

const WorkerStartSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(120),
  spec: z.string().trim().min(1).max(100_000),
  mode: z.enum(["worktree", "local"]).optional(),
  capabilities: z.array(BotWorkerCapabilitySchema).max(8).optional(),
  itemNumber: z.number().int().min(1).optional(),
  providerId: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256).optional(),
  effort: z.string().trim().min(1).max(64).optional(),
  pluginKeys: z.array(z.string().trim().min(1)).max(20).optional(),
});

const WorkerSendSchema = z.object({
  workerSessionId: z.string().trim().min(1),
  message: z.string().trim().min(1).max(100_000),
  providerId: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(160).optional(),
  effort: z.string().trim().min(1).max(32).optional(),
  capabilities: z.array(BotWorkerCapabilitySchema).max(8).optional(),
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
          return okText({ workers: await deps.listWorkers(binding.botId) });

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
          const binding = bindings.get(sessionId);
          // Omit the 5 peer-bot delegation tools when this Bot has no peer Bots
          // configured (saves ~600+ schema tokens on every Coordinator turn).
          const hasPeers =
            !binding || !deps.listPeerBots || deps.listPeerBots(binding.botId).length > 0;
          const tools = hasPeers
            ? BOT_MCP_TOOL_DESCRIPTORS
            : BOT_MCP_TOOL_DESCRIPTORS.filter((t) => !PEER_DELEGATION_TOOL_NAMES.has(t.name));
          responses.push({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools },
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
      listWorkers: (botId) => dispatcher.listBotWorkersWithStatus(botId),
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
