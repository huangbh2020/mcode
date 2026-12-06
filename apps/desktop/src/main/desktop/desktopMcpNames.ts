/**
 * Shared naming constants for Mcode's built-in desktop control proxy
 * (`mcode-desktop`, backed by `cua-driver`).
 */
export const DESKTOP_MCP_SERVER = "mcode-desktop";
export const DESKTOP_MCP_PREFIX = `mcp__${DESKTOP_MCP_SERVER}__`;

/** Strip `mcp__mcode-desktop__` prefix when present; return null if unrelated. */
export function desktopToolNameFromMcp(toolName: string): string | null {
  if (toolName.startsWith(DESKTOP_MCP_PREFIX)) {
    return toolName.slice(DESKTOP_MCP_PREFIX.length);
  }
  return null;
}

/** True when a provider-level tool name belongs to `mcode-desktop`. */
export function isDesktopMcpTool(toolName: string): boolean {
  return toolName.startsWith(DESKTOP_MCP_PREFIX);
}
