/**
 * OpenCode MCP bridge — feeds Mcode's MCP server configuration into the
 * embedded server via OPENCODE_CONFIG_CONTENT's `mcp` block (the same
 * config surface the user's own opencode.json uses; our injected block is
 * part of the server fingerprint, so an MCP settings edit restarts the
 * server on the next turn — see opencodeServerManager).
 *
 * Collection semantics mirror piMcpBridge exactly: user scope from
 * ~/.mcode/.claude.json mcpServers (in-file = enabled) plus the project
 * .mcp.json explicit allowlist, project entries overriding same-name user
 * entries. Mapping:
 *   - stdio → { type: "local", command: [command, ...args], environment }
 *   - http  → { type: "remote", url, headers }
 *   - sse   → { type: "remote", url, headers } (opencode's remote transport
 *              negotiates streamable-http/SSE itself)
 */
import type { McpManagementState, McpServerConfig } from "@contracts/ipc";
import { toOpenCodeMcpEntry, type OpenCodeMcpEntry } from "./opencodeMcpMapping.js";
export { toOpenCodeMcpEntry } from "./opencodeMcpMapping.js";
import {
  getMcpManagement,
  mcpServersOf,
  parseMcpConfig,
  readProjectMcpServers,
  readUserClaudeJson,
} from "@main/lib/mcpConfig.js";
import { samePath } from "@main/lib/pathGuard.js";
import { log } from "@main/lib/logger.js";
import { DESKTOP_MCP_SERVER } from "@main/desktop/desktopMcpNames.js";
import { prepareDesktopMcpForProvider } from "@main/desktop/desktopService.js";
import {
  PLUGIN_TOOLS_MCP_SERVER,
  preparePluginToolsMcpForProvider,
} from "@main/pluginApp/aiBridge.js";
import { AUTOMATION_MCP_SERVER } from "@main/automation/automationMcpNames.js";
import { getAutomationMcpUrl } from "@main/automation/automationMcpHost.js";
import { NOTIFY_MCP_SERVER } from "@main/notifications/notifyMcpNames.js";
import { getNotifyMcpUrl } from "@main/notifications/notifyMcpHost.js";
import { BROWSER_MCP_SERVER } from "@main/providers/browserMcpNames.js";
import { collectOpenCodeBrowserMcp } from "@main/providers/opencode-sdk/opencodeBrowserMcp.js";
import { BOT_MCP_SERVER } from "@main/bots/botMcpNames.js";
import { resolveExecutionMcpFlags } from "@main/bots/botTokenOpts.js";
import type { BotWorkerCapability } from "@contracts/bot";

/**
 * Collect Mcode's MCP servers as an opencode `mcp` config block. Never
 * throws — broken entries degrade to log lines.
 *
 * When `botMcpUrl` is provided (Bot coordinator session), strips ALL execution
 * and third-party MCP servers and exposes ONLY `mcode-bot` so the Coordinator
 * physically cannot invoke hands-on tools.
 */
export async function collectOpenCodeMcpConfig(
  cwd: string,
  botMcpUrl?: string,
  isBotInit?: boolean,
  workerOpts?: { isBotWorker?: boolean; workerCapabilities?: readonly BotWorkerCapability[] },
): Promise<Record<string, OpenCodeMcpEntry>> {
  if (botMcpUrl) {
    return {
      [BOT_MCP_SERVER]: { type: "remote", url: botMcpUrl },
    };
  }
  if (isBotInit) {
    return {};
  }
  const out = new Map<string, OpenCodeMcpEntry>();
  let management: McpManagementState = {};
  try {
    management = await getMcpManagement();
  } catch (err) {
    log.warn(`opencode mcp: 读取 MCP 管理状态失败:${(err as Error).message}`);
  }

  try {
    const userCfg = await readUserClaudeJson();
    for (const [name, raw] of Object.entries(mcpServersOf(userCfg))) {
      const config = parseMcpConfig(raw);
      if (!config) {
        log.warn(`opencode mcp: ${name}: 配置无法解析,已跳过`);
        continue;
      }
      const { entry, error } = toOpenCodeMcpEntry(config);
      if (!entry) log.warn(`opencode mcp: ${name}: ${error ?? "配置不可用"}`);
      else out.set(name, entry);
    }
  } catch (err) {
    log.warn(`opencode mcp: 读取用户级配置失败:${(err as Error).message}`);
  }

  try {
    const projectServers = await readProjectMcpServers(cwd);
    for (const [name, raw] of Object.entries(projectServers)) {
      const enabled = (management.projectEnabled ?? []).some(
        (e) => e.name === name && samePath(e.projectPath, cwd),
      );
      if (!enabled) continue;
      const config = parseMcpConfig(raw);
      if (!config) {
        log.warn(`opencode mcp: ${name}(项目):配置无法解析,已跳过`);
        continue;
      }
      const { entry, error } = toOpenCodeMcpEntry(config);
      if (!entry) log.warn(`opencode mcp: ${name}(项目): ${error ?? "配置不可用"}`);
      else out.set(name, entry);
    }
  } catch (err) {
    log.warn(`opencode mcp: 读取项目级配置失败:${(err as Error).message}`);
  }

  const execMcp = resolveExecutionMcpFlags(
    {
      botMcpUrl,
      isBotInit,
      isBotWorker: workerOpts?.isBotWorker,
      workerCapabilities: workerOpts?.workerCapabilities,
    },
    management,
  );

  if (execMcp.desktop) {
    try {
      const desktopMcp = await prepareDesktopMcpForProvider("opencode-sdk");
      if (desktopMcp) {
        out.set(DESKTOP_MCP_SERVER, { type: "remote", url: desktopMcp.url });
      }
    } catch (err) {
      log.warn(`opencode mcp: mcode-desktop 初始化失败:${(err as Error).message}`);
    }
  }

  // Unified plugin-tools MCP proxy (mcp__mcode-plugins__plugin_<id>_<tool>).
  // The URL carries a hash of registered tool names so enabling/disabling a
  // `chat:tools` plugin updates the server fingerprint and refreshes tools/list.
  if (execMcp.plugins) {
    try {
      const pluginToolsMcp = await preparePluginToolsMcpForProvider("opencode-sdk");
      if (pluginToolsMcp) {
        out.set(PLUGIN_TOOLS_MCP_SERVER, { type: "remote", url: pluginToolsMcp.url });
      }
    } catch (err) {
      log.warn(`opencode mcp: mcode-plugins 初始化失败:${(err as Error).message}`);
    }
  }

  if (execMcp.automation) {
    try {
      const automationMcpUrl = await getAutomationMcpUrl();
      out.set(AUTOMATION_MCP_SERVER, { type: "remote", url: automationMcpUrl });
    } catch (err) {
      log.warn(`opencode mcp: mcode-automation 初始化失败:${(err as Error).message}`);
    }
  }

  if (execMcp.notify) {
    try {
      const notifyMcpUrl = await getNotifyMcpUrl();
      out.set(NOTIFY_MCP_SERVER, { type: "remote", url: notifyMcpUrl });
    } catch (err) {
      log.warn(`opencode mcp: mcode-notify 初始化失败:${(err as Error).message}`);
    }
  }

  // Mcode's built-in browser tools (mcp__browser__*) — the same tools Claude /
  // Pi / Codex expose. Provider-scoped loopback MCP; disabled by the MCP
  // settings' browser switch. Its handlers are re-bound to the running turn
  // in OpencodeProvider.startTurn.
  if (execMcp.browser) {
    try {
      const browserMcp = await collectOpenCodeBrowserMcp(cwd);
      if (browserMcp) {
        out.set(BROWSER_MCP_SERVER, browserMcp);
      }
    } catch (err) {
      log.warn(`opencode mcp: 内置浏览器 MCP 初始化失败:${(err as Error).message}`);
    }
  }

  return Object.fromEntries(out);
}
