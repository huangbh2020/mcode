/**
 * Canonical server & tool identifiers for the built-in `mcode-bot` MCP server.
 *
 * Kept dependency-free so every provider's permission gate can classify
 * auto-approved Bot coordinator tools without importing HTTP/DB modules.
 */
export const BOT_MCP_SERVER = "mcode-bot";
export const BOT_MCP_SERVER_UNDERSCORE = "mcode_bot";

export const BOT_TOOL_PROJECT_LIST = "bot_project_list";
export const BOT_TOOL_PROVIDER_LIST = "bot_provider_list";
export const BOT_TOOL_WORKER_START = "bot_worker_start";
export const BOT_TOOL_WORKER_SEND = "bot_worker_send";
export const BOT_TOOL_WORKER_LIST = "bot_worker_list";
export const BOT_TOOL_WORKER_STOP = "bot_worker_stop";
export const BOT_TOOL_PEER_LIST = "bot_peer_list";
export const BOT_TOOL_DELEGATE_START = "bot_delegate_start";
export const BOT_TOOL_DELEGATE_SEND = "bot_delegate_send";
export const BOT_TOOL_DELEGATE_LIST = "bot_delegate_list";
export const BOT_TOOL_DELEGATE_STOP = "bot_delegate_stop";
export const BOT_TOOL_ITEM_LIST = "bot_item_list";
export const BOT_TOOL_ITEM_GET = "bot_item_get";
export const BOT_TOOL_ITEM_UPSERT = "bot_item_upsert";
export const BOT_TOOL_ITEM_NEEDS_YOU = "bot_item_needs_you";
export const BOT_TOOL_MEMORY_FORGET = "bot_memory_forget";
export const BOT_TOOL_ROUTINE_LIST = "bot_routine_list";
export const BOT_TOOL_ROUTINE_UPSERT = "bot_routine_upsert";
export const BOT_TOOL_ROUTINE_DELETE = "bot_routine_delete";

/** Tools that only read state or maintain the Bot's own Items/Memory — safe to
 *  auto-approve in every permission mode. Worker dispatch/send/stop and peer
 *  Bot delegation start/send/stop tools are deliberately NOT here so `default`
 *  permission mode asks the owner before spinning up execution sessions. */
export const BOT_AUTO_APPROVED_TOOLS = new Set<string>([
  BOT_TOOL_PROJECT_LIST,
  BOT_TOOL_PROVIDER_LIST,
  BOT_TOOL_WORKER_LIST,
  BOT_TOOL_PEER_LIST,
  BOT_TOOL_DELEGATE_LIST,
  BOT_TOOL_ITEM_LIST,
  BOT_TOOL_ITEM_GET,
  BOT_TOOL_ITEM_UPSERT,
  BOT_TOOL_ITEM_NEEDS_YOU,
  BOT_TOOL_MEMORY_FORGET,
  BOT_TOOL_ROUTINE_LIST,
]);

function extractBotToolBaseName(toolName: string): string | null {
  const prefixes = [
    `mcp__${BOT_MCP_SERVER}__`,
    `mcp__${BOT_MCP_SERVER_UNDERSCORE}__`,
    `mcp_${BOT_MCP_SERVER}_`,
    `mcp_${BOT_MCP_SERVER_UNDERSCORE}_`,
    `${BOT_MCP_SERVER}:`,
    `${BOT_MCP_SERVER}_`,
    `${BOT_MCP_SERVER}/`,
    `${BOT_MCP_SERVER_UNDERSCORE}:`,
    `${BOT_MCP_SERVER_UNDERSCORE}_`,
    `${BOT_MCP_SERVER_UNDERSCORE}/`,
  ];
  for (const p of prefixes) {
    if (toolName.startsWith(p)) return toolName.slice(p.length);
  }
  return null;
}

export function isBotMcpTool(toolName: string): boolean {
  return extractBotToolBaseName(toolName) !== null;
}

export function isBotAutoApprovedMcpTool(toolName: string): boolean {
  const base = extractBotToolBaseName(toolName);
  return base !== null && BOT_AUTO_APPROVED_TOOLS.has(base);
}
