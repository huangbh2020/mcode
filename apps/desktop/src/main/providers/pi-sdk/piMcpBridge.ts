/**
 * Pi MCP bridge — collects Mcode's MCP server configuration for the Pi CLI.
 *
 * Collects:
 *   - user scope:  `mcpServers` from ~/.mcode/.claude.json
 *   - project scope: <projectRoot>/.mcp.json (allowlisted via `projectEnabled`)
 *   - host HTTP servers: browser / orchestrator / desktop
 *
 * Every entry is marked `exposure: "direct"` so the model sees tools directly,
 * matching Claude's behavior, and registered via `pi.registerMcpServer()` inside
 * the Mcode Pi extension. Pure Node (zero `@earendil-works/pi-coding-agent`
 * imports).
 */
import type { McpServerConfig } from "@contracts/ipc";
import {
  getMcpManagement,
  mcpServersOf,
  parseMcpConfig,
  readProjectMcpServers,
  readUserClaudeJson,
} from "@main/lib/mcpConfig.js";
import { samePath } from "@main/lib/pathGuard.js";

export interface PiMcpServerConfig {
  type?: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  exposure: "direct";
}

export interface PiMcpServerEntry {
  name: string;
  config: PiMcpServerConfig;
  source: "mcode";
  scope: "global" | "project";
}

export interface PiMcpConfig {
  entries: PiMcpServerEntry[];
  errors: string[];
}

function projectEnabledFor(
  enabled: Array<{ projectPath: string; name: string }> | undefined,
  cwd: string,
  name: string,
): boolean {
  if (!enabled) return false;
  return enabled.some((e) => e.name === name && samePath(e.projectPath, cwd));
}

function toPiEntry(
  name: string,
  config: McpServerConfig,
  scope: "global" | "project",
): { entry: PiMcpServerEntry | null; error?: string } {
  if (config.type === "sse") {
    return { entry: null, error: `${name}: SSE 传输不被 Pi 支持,请改用 http 或 stdio` };
  }
  const piConfig: PiMcpServerConfig = { ...config, exposure: "direct" };
  return {
    entry: { name, config: piConfig, source: "mcode", scope },
  };
}

export async function collectPiMcpConfig(
  cwd: string,
  extraHttpServers?: Array<{ name: string; url: string }>,
): Promise<PiMcpConfig> {
  const errors: string[] = [];
  const entries = new Map<string, PiMcpServerEntry>();

  if (extraHttpServers) {
    for (const extra of extraHttpServers) {
      const { entry, error } = toPiEntry(
        extra.name,
        { type: "http", url: extra.url },
        "global",
      );
      if (error) errors.push(error);
      else if (entry) entries.set(extra.name, entry);
    }
  }

  try {
    const userCfg = await readUserClaudeJson();
    for (const [name, raw] of Object.entries(mcpServersOf(userCfg))) {
      const config = parseMcpConfig(raw);
      if (!config) {
        errors.push(`${name}: 配置无法解析(不符合 MCP schema),已跳过`);
        continue;
      }
      const { entry, error } = toPiEntry(name, config, "global");
      if (error) errors.push(error);
      else if (entry) entries.set(name, entry);
    }
  } catch (err) {
    errors.push(`读取用户级 MCP 配置失败:${(err as Error).message}`);
  }

  try {
    const projectServers = await readProjectMcpServers(cwd);
    const management = await getMcpManagement();
    for (const [name, raw] of Object.entries(projectServers)) {
      if (!projectEnabledFor(management.projectEnabled, cwd, name)) continue;
      const config = parseMcpConfig(raw);
      if (!config) {
        errors.push(`${name}(项目):配置无法解析,已跳过`);
        continue;
      }
      const { entry, error } = toPiEntry(name, config, "project");
      if (error) errors.push(error);
      else if (entry) entries.set(name, entry);
    }
  } catch (err) {
    errors.push(`读取项目 MCP 配置失败:${(err as Error).message}`);
  }

  return { entries: [...entries.values()], errors };
}
