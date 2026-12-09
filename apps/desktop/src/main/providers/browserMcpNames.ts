/**
 * Pure (Electron-free) naming helpers for Mcode's host MCP servers so message
 * adapters and smoke tests can check auto-approval without pulling in
 * BrowserManager or Electron modules.
 */
export const BROWSER_MCP_SERVER = "browser";
export const BROWSER_MCP_PREFIX = `mcp__${BROWSER_MCP_SERVER}__`;
const AGY_BROWSER_MCP_PREFIX = `mcp_${BROWSER_MCP_SERVER}_`;
const LEGACY_BROWSER_MCP_PREFIX = "mcp__mcode-browser__";
const LEGACY_AGY_BROWSER_MCP_PREFIX = "mcp_mcode-browser_";

const BROWSER_NATIVE_READONLY_NAMES = new Set([
  "browser_list",
  "browser_snapshot",
  "browser_screenshot",
  "browser_find",
  "browser_scroll",
  "browser_wait",
  "browser_switch_tab",
  "browser_save_pdf",
  "browser_downloads",
]);

export const BROWSER_READONLY_SUFFIXES = new Set([
  "list",
  "snapshot",
  "screenshot",
  "find",
  "scroll",
  "wait",
  "switch_tab",
  "save_pdf",
  "downloads",
  ...BROWSER_NATIVE_READONLY_NAMES,
]);

export function isReadOnlyBrowserTool(toolName: string): boolean {
  for (const prefix of [
    BROWSER_MCP_PREFIX,
    AGY_BROWSER_MCP_PREFIX,
    LEGACY_BROWSER_MCP_PREFIX,
    LEGACY_AGY_BROWSER_MCP_PREFIX,
  ]) {
    if (toolName.startsWith(prefix)) {
      return BROWSER_READONLY_SUFFIXES.has(toolName.slice(prefix.length));
    }
  }
  const sepIdx = Math.max(toolName.lastIndexOf("__"), toolName.lastIndexOf(":"), toolName.lastIndexOf("/"));
  const bare = sepIdx >= 0 ? toolName.slice(sepIdx + (toolName.slice(sepIdx, sepIdx + 2) === "__" ? 2 : 1)) : toolName;
  return BROWSER_NATIVE_READONLY_NAMES.has(bare);
}

export function isBrowserNavigateTool(toolName: string): boolean {
  return (
    toolName === `${BROWSER_MCP_PREFIX}navigate` ||
    toolName === `${BROWSER_MCP_PREFIX}browser_navigate` ||
    toolName === `${AGY_BROWSER_MCP_PREFIX}navigate` ||
    toolName === `${LEGACY_BROWSER_MCP_PREFIX}browser_navigate` ||
    toolName === `${LEGACY_AGY_BROWSER_MCP_PREFIX}browser_navigate`
  );
}

export const ORCH_PLAN_MCP_SERVER_NAME = "mcode-orchestrator";
export const ORCH_PLAN_TOOL_BARE_NAME = "orch_submit_plan";
export const ORCH_PLAN_TOOL_FULL_NAME = `mcp__${ORCH_PLAN_MCP_SERVER_NAME}__${ORCH_PLAN_TOOL_BARE_NAME}`;

export function isOrchPlanToolName(toolName: string): boolean {
  return (
    toolName === ORCH_PLAN_TOOL_FULL_NAME ||
    toolName === ORCH_PLAN_TOOL_BARE_NAME ||
    toolName.endsWith(`__${ORCH_PLAN_TOOL_BARE_NAME}`) ||
    toolName.endsWith(`:${ORCH_PLAN_TOOL_BARE_NAME}`) ||
    toolName.endsWith(`/${ORCH_PLAN_TOOL_BARE_NAME}`)
  );
}
