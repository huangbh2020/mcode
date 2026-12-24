/**
 * Shared naming constants for Mcode's built-in scheduled-task MCP server
 * (`mcode-automation`). Re-exports the pure contract constants so both main
 * permission bridges and renderer message renderers stay in sync.
 */
import {
  AUTOMATION_MCP_SERVER,
  AUTOMATION_MCP_SERVER_UNDERSCORE,
  AUTOMATION_MCP_PREFIX,
  AUTOMATION_TOOL_LIST,
  AUTOMATION_TOOL_LIST_PLUGINS,
  AUTOMATION_TOOL_PROPOSE,
  isAutomationProposeTool,
} from "@contracts/automation";

export {
  AUTOMATION_MCP_SERVER,
  AUTOMATION_MCP_SERVER_UNDERSCORE,
  AUTOMATION_MCP_PREFIX,
  AUTOMATION_TOOL_LIST,
  AUTOMATION_TOOL_LIST_PLUGINS,
  AUTOMATION_TOOL_PROPOSE,
  isAutomationProposeTool,
};

const AUTOMATION_TOOL_NAMES = new Set<string>([
  AUTOMATION_TOOL_LIST,
  AUTOMATION_TOOL_LIST_PLUGINS,
  AUTOMATION_TOOL_PROPOSE,
]);

/** Extract bare automation tool name from any provider-side spelling. */
export function bareAutomationToolName(toolName: string): string | null {
  for (const name of AUTOMATION_TOOL_NAMES) {
    if (toolName === name) return name;
    const idx = toolName.lastIndexOf(name);
    if (idx > 0 && idx + name.length === toolName.length) {
      const prev = toolName[idx - 1];
      if (!/[A-Za-z0-9]/.test(prev)) return name;
    }
  }
  return null;
}

/** True when a provider-level tool name belongs to `mcode-automation`. */
export function isAutomationMcpTool(toolName: string): boolean {
  if (
    toolName.startsWith(AUTOMATION_MCP_PREFIX) ||
    toolName.startsWith(`mcp__${AUTOMATION_MCP_SERVER_UNDERSCORE}__`) ||
    toolName.startsWith(`mcp_${AUTOMATION_MCP_SERVER}_`) ||
    toolName.startsWith(`mcp_${AUTOMATION_MCP_SERVER_UNDERSCORE}_`) ||
    toolName.startsWith(`${AUTOMATION_MCP_SERVER}:`) ||
    toolName.startsWith(`${AUTOMATION_MCP_SERVER}_`) ||
    toolName.startsWith(`${AUTOMATION_MCP_SERVER}/`) ||
    toolName.startsWith(`${AUTOMATION_MCP_SERVER_UNDERSCORE}:`) ||
    toolName.startsWith(`${AUTOMATION_MCP_SERVER_UNDERSCORE}_`) ||
    toolName.startsWith(`${AUTOMATION_MCP_SERVER_UNDERSCORE}/`)
  ) {
    return bareAutomationToolName(toolName) !== null;
  }
  return false;
}
