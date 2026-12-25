/**
 * Built-in loopback Streamable-HTTP MCP server (`mcode-notify`) shared by
 * all 5 agent providers (Claude CLI / Pi / Antigravity ACP / OpenCode / Codex).
 *
 * Exposes two tools without injecting ambient system prompts:
 *   - `notify_webhook_list` (readonly) — inspect enabled outbound webhook
 *     channels (`id`, `name`, `kind`, `allowAiAutoSend`; NEVER URLs/secrets).
 *   - `notify_webhook_send` (write)    — send a formatted Markdown notification
 *     to one or more configured webhook channels. Requires user approval unless
 *     every targeted channel has `allowAiAutoSend: true` (or the session runs
 *     in unattended / bypass mode).
 */
import { z } from "zod";
import {
  startHostMcpServer,
  type HostMcpServer,
  type HostMcpTool,
} from "@main/providers/claude-sdk/hostMcpHttp.js";
import { listWebhookChannels } from "./webhooks/store.js";
import { dispatchAgentWebhook } from "./webhooks/registry.js";
import {
  NOTIFY_MCP_SERVER,
  NOTIFY_TOOL_WEBHOOK_LIST,
  NOTIFY_TOOL_WEBHOOK_SEND,
} from "./notifyMcpNames.js";

const SERVER_VERSION = "1.0.0";
const SERVER_INSTRUCTIONS =
  "Mcode built-in outbound webhook notification tools (DingTalk / Feishu / WeCom / Generic HTTP). " +
  "Call notify_webhook_list first to discover enabled channel IDs and names before calling notify_webhook_send. " +
  "Use notify_webhook_send when the user asks to push a summary, alert, report, or conditional notification to a configured webhook channel.";

const SendInputSchema = z.object({
  channelId: z.string().trim().min(1).max(120).optional(),
  channelIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  title: z.string().trim().min(1).max(200),
  markdown: z.string().trim().min(1).max(20_000),
  atAll: z.boolean().optional(),
});

function buildNotifyTools(): HostMcpTool[] {
  return [
    {
      name: NOTIFY_TOOL_WEBHOOK_LIST,
      description:
        "List enabled outbound webhook notification channels configured in Mcode (DingTalk, Feishu, WeCom, Generic HTTP). Returns id, name, kind, and allowAiAutoSend without exposing URLs or secrets.",
      inputSchema: {},
      handler: async () => {
        const channels = listWebhookChannels()
          .filter((c) => c.enabled)
          .map((c) => ({
            id: c.id,
            name: c.name,
            kind: c.kind,
            allowAiAutoSend: Boolean(c.allowAiAutoSend),
          }));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ channels }, null, 2),
            },
          ],
        };
      },
    },
    {
      name: NOTIFY_TOOL_WEBHOOK_SEND,
      description:
        "Send a Markdown notification message to one or more configured outbound webhook channels (DingTalk / Feishu / WeCom / Generic HTTP). Call notify_webhook_list first to get channel IDs; omit channelId/channelIds to broadcast to all enabled channels.",
      inputSchema: {
        channelId: z
          .string()
          .optional()
          .describe("Target channel id from notify_webhook_list (optional; omit to target all enabled channels)."),
        channelIds: z
          .array(z.string())
          .optional()
          .describe("Optional list of target channel ids from notify_webhook_list."),
        title: z.string().describe("Concise notification title (<= 200 chars)."),
        markdown: z.string().describe("Markdown message body (<= 20000 chars)."),
        atAll: z.boolean().optional().describe("Optional @all mention for supported IM channels (default false)."),
      },
      handler: async (args) => {
        const parsed = SendInputSchema.safeParse(args);
        if (!parsed.success) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Invalid notify_webhook_send arguments: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
              },
            ],
          };
        }

        const ids: string[] = [];
        if (parsed.data.channelId) ids.push(parsed.data.channelId);
        if (parsed.data.channelIds) ids.push(...parsed.data.channelIds);
        const dedupedIds = ids.length > 0 ? Array.from(new Set(ids)) : undefined;

        const res = await dispatchAgentWebhook({
          channelIds: dedupedIds,
          title: parsed.data.title,
          markdown: parsed.data.markdown,
          atAll: parsed.data.atAll,
        });

        if (res.results.length === 0) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  error:
                    "No enabled matching webhook channels found. Ask the user to configure and enable a channel in Settings → Notifications.",
                }),
              },
            ],
          };
        }

        return {
          isError: res.sent === 0,
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  ok: res.sent > 0,
                  sent: res.sent,
                  failed: res.failed,
                  results: res.results,
                },
                null,
                2,
              ),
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
    name: NOTIFY_MCP_SERVER,
    version: SERVER_VERSION,
    instructions: SERVER_INSTRUCTIONS,
    tools: buildNotifyTools(),
    alwaysLoad: true,
  }).then((srv) => {
    sharedServer = srv;
    return srv;
  });
  return startPromise;
}

/** Loopback HTTP MCP URL for `mcode-notify` (shared across all 5 providers). */
export async function getNotifyMcpUrl(): Promise<string> {
  const srv = await ensureServer();
  return srv.config.url;
}

export function shutdownNotifyMcp(): void {
  try {
    sharedServer?.close();
  } catch {
    /* ignore */
  }
  sharedServer = null;
  startPromise = null;
}
