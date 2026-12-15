/**
 * Pure OpenCode MCP config mapping (Electron-free). Kept separate from
 * opencodeMcp.ts so headless smokes can exercise the mapping without pulling
 * in the provider-scoped browser MCP host (→ BrowserManager → native addons).
 */
import type { McpServerConfig } from "@contracts/ipc";

/** opencode's config block for one MCP server. */
export interface OpenCodeMcpEntry {
  type: "local" | "remote";
  command?: string[];
  environment?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** Map one Mcode config object to opencode's shape; entry=null + error when
 *  unusable. Pure — smoke-tested. */
export function toOpenCodeMcpEntry(
  config: McpServerConfig,
): { entry: OpenCodeMcpEntry | null; error?: string } {
  if (config.type === "http" || config.type === "sse") {
    return {
      entry: {
        type: "remote",
        url: config.url,
        ...(config.headers && Object.keys(config.headers).length > 0
          ? { headers: config.headers }
          : {}),
      },
    };
  }
  // stdio (or absent type — the SDK's default).
  const command = (config as { command?: string }).command;
  if (!command) {
    return { entry: null, error: "missing command" };
  }
  const args = (config as { args?: string[] }).args ?? [];
  const env = (config as { env?: Record<string, string> }).env;
  return {
    entry: {
      type: "local",
      command: [command, ...args],
      ...(env && Object.keys(env).length > 0 ? { environment: env } : {}),
    },
  };
}
