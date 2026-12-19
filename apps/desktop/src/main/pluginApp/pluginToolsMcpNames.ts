/**
 * Shared naming constants for Mcode's unified plugin-tools MCP proxy
 * (`mcode-plugins`, backed by `trusted-worker` plugins declaring `chat:tools`).
 *
 * Pure module (zero Node/Electron imports) so every provider's permission
 * bridge can match provider-specific MCP tool name spellings without pulling
 * in worker lifecycle state.
 */
import { PLUGIN_TOOL_NAME_RE } from "@contracts/pluginApp";

export const PLUGIN_TOOLS_MCP_SERVER = "mcode-plugins";
/** Pi / some sanitizers replace `-` with `_`. */
export const PLUGIN_TOOLS_MCP_SERVER_UNDERSCORE = "mcode_plugins";
export const PLUGIN_TOOLS_MCP_PREFIX = `mcp__${PLUGIN_TOOLS_MCP_SERVER}__`;

/** Extract the worker-registered tool name (`plugin_<pluginId>_<tool>`) from
 *  any provider-side spelling:
 *   - Claude:      `mcp__mcode-plugins__plugin_<id>_<tool>`
 *   - Pi:          `mcp__mcode_plugins__plugin_<id>_<tool>`
 *   - Antigravity: `mcp_mcode-plugins_plugin_<id>_<tool>` or `mcode-plugins:plugin_…`
 *   - OpenCode:    `mcode-plugins_plugin_<id>_<tool>` or `mcode-plugins:plugin_…`
 *   - bare:        `plugin_<id>_<tool>` */
export function barePluginToolName(toolName: string): string | null {
  const idx = toolName.lastIndexOf("plugin_");
  if (idx < 0) return null;
  // "xplugin_…" is a different tool, not a namespaced one.
  if (idx > 0 && /[A-Za-z0-9]/.test(toolName[idx - 1])) return null;
  const bare = toolName.slice(idx);
  return PLUGIN_TOOL_NAME_RE.test(bare) ? bare : null;
}

/** True when a provider-level tool name belongs to the unified `mcode-plugins`
 *  MCP proxy. Provider permission bridges let these pass straight through
 *  because `PluginToolsMcpHost` owns activation checks, `readonly` auto-allow,
 *  and `write` approval prompts in one provider-neutral place. */
export function isPluginToolsMcpTool(toolName: string): boolean {
  if (
    toolName.startsWith(PLUGIN_TOOLS_MCP_PREFIX) ||
    toolName.startsWith(`mcp__${PLUGIN_TOOLS_MCP_SERVER_UNDERSCORE}__`) ||
    toolName.startsWith(`mcp_${PLUGIN_TOOLS_MCP_SERVER}_`) ||
    toolName.startsWith(`mcp_${PLUGIN_TOOLS_MCP_SERVER_UNDERSCORE}_`) ||
    toolName.startsWith(`${PLUGIN_TOOLS_MCP_SERVER}:`) ||
    toolName.startsWith(`${PLUGIN_TOOLS_MCP_SERVER}_`) ||
    toolName.startsWith(`${PLUGIN_TOOLS_MCP_SERVER}/`) ||
    toolName.startsWith(`${PLUGIN_TOOLS_MCP_SERVER_UNDERSCORE}:`) ||
    toolName.startsWith(`${PLUGIN_TOOLS_MCP_SERVER_UNDERSCORE}_`) ||
    toolName.startsWith(`${PLUGIN_TOOLS_MCP_SERVER_UNDERSCORE}/`)
  ) {
    return barePluginToolName(toolName) !== null;
  }
  return false;
}
