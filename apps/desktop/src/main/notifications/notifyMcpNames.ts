/**
 * Shared naming constants & approval helpers for Mcode's built-in outbound
 * notification MCP server (`mcode-notify`), shared across all 5 providers.
 */
import { resolveEnabledWebhookChannels } from "./webhooks/registry.js";

export const NOTIFY_MCP_SERVER = "mcode-notify";
export const NOTIFY_MCP_SERVER_UNDERSCORE = "mcode_notify";
export const NOTIFY_MCP_PREFIX = `mcp__${NOTIFY_MCP_SERVER}__`;

export const NOTIFY_TOOL_WEBHOOK_LIST = "notify_webhook_list";
export const NOTIFY_TOOL_WEBHOOK_SEND = "notify_webhook_send";

const NOTIFY_TOOL_NAMES = new Set<string>([
  NOTIFY_TOOL_WEBHOOK_LIST,
  NOTIFY_TOOL_WEBHOOK_SEND,
]);

/** Extract bare `mcode-notify` tool name from any provider-side spelling. */
export function bareNotifyToolName(toolName: string): string | null {
  for (const name of NOTIFY_TOOL_NAMES) {
    if (toolName === name) return name;
    const idx = toolName.lastIndexOf(name);
    if (idx > 0 && idx + name.length === toolName.length) {
      const prev = toolName[idx - 1];
      if (!/[A-Za-z0-9]/.test(prev)) return name;
    }
  }
  return null;
}

/** True when a provider-level tool name belongs to `mcode-notify`. */
export function isNotifyMcpTool(toolName: string): boolean {
  if (
    toolName.startsWith(NOTIFY_MCP_PREFIX) ||
    toolName.startsWith(`mcp__${NOTIFY_MCP_SERVER_UNDERSCORE}__`) ||
    toolName.startsWith(`mcp_${NOTIFY_MCP_SERVER}_`) ||
    toolName.startsWith(`mcp_${NOTIFY_MCP_SERVER_UNDERSCORE}_`) ||
    toolName.startsWith(`${NOTIFY_MCP_SERVER}:`) ||
    toolName.startsWith(`${NOTIFY_MCP_SERVER}_`) ||
    toolName.startsWith(`${NOTIFY_MCP_SERVER}/`) ||
    toolName.startsWith(`${NOTIFY_MCP_SERVER_UNDERSCORE}:`) ||
    toolName.startsWith(`${NOTIFY_MCP_SERVER_UNDERSCORE}_`) ||
    toolName.startsWith(`${NOTIFY_MCP_SERVER_UNDERSCORE}/`)
  ) {
    return bareNotifyToolName(toolName) !== null;
  }
  return false;
}

/** Read-only notify tools never need interactive approval. */
export function isReadOnlyNotifyMcpTool(toolName: string): boolean {
  return isNotifyMcpTool(toolName) && bareNotifyToolName(toolName) === NOTIFY_TOOL_WEBHOOK_LIST;
}

/** True when a tool call targets `notify_webhook_send`. */
export function isNotifyWebhookSendTool(toolName: string): boolean {
  return isNotifyMcpTool(toolName) && bareNotifyToolName(toolName) === NOTIFY_TOOL_WEBHOOK_SEND;
}

/**
 * Determine whether a `notify_webhook_send` invocation may bypass interactive
 * approval based on the targeted channels' `allowAiAutoSend` opt-in flags.
 * Returns true ONLY if at least one enabled channel matches AND every matched
 * channel explicitly has `allowAiAutoSend === true`.
 */
export function canAutoApproveNotifyWebhookSend(toolInput: unknown): boolean {
  const obj =
    toolInput && typeof toolInput === "object" ? (toolInput as Record<string, unknown>) : {};
  const ids: string[] = [];
  if (typeof obj.channelId === "string" && obj.channelId.trim()) {
    ids.push(obj.channelId.trim());
  }
  if (Array.isArray(obj.channelIds)) {
    for (const v of obj.channelIds) {
      if (typeof v === "string" && v.trim()) ids.push(v.trim());
    }
  }
  const targets = resolveEnabledWebhookChannels(ids.length > 0 ? ids : undefined);
  if (targets.length === 0) return false;
  return targets.every((ch) => Boolean(ch.allowAiAutoSend));
}

/** Convenience gate for provider permission bridges: returns true when the
 *  `mcode-notify` tool call should auto-approve without prompting. */
export function shouldAutoApproveNotifyMcpTool(toolName: string, toolInput?: unknown): boolean {
  if (isReadOnlyNotifyMcpTool(toolName)) return true;
  if (isNotifyWebhookSendTool(toolName)) {
    return canAutoApproveNotifyWebhookSend(toolInput);
  }
  return false;
}
