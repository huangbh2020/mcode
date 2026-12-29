import { createHash } from "node:crypto";
import type { McpServerConfig } from "@contracts/ipc";

export interface PiTransportFingerprintInput {
  cli: string;
  cwd: string;
  strict: boolean;
  isolated: boolean;
  modelSpec: string;
  noSkills: boolean;
  skillPaths: string[];
  browserEnabled: boolean;
  desktopEnabled: boolean;
  pluginsMcpEnabled: boolean;
  activePluginToolNames: readonly string[];
  automationMcpEnabled: boolean;
  notifyMcpEnabled: boolean;
  botMcpUrl: string | null;
  botSystemAppend: string | null;
  providers: Array<[string, Record<string, unknown>]>;
  mcpDisabled?: Record<string, McpServerConfig>;
  mcpProjectEnabled?: Array<{ projectPath: string; name: string }>;
}

/** Sort and deduplicate active plugin tool names so fingerprint drift only
 *  occurs when the effective tool set changes (mirrors Claude / AGY). */
export function normalizeActivePluginToolNames(names: readonly string[]): string[] {
  return Array.from(new Set(names)).sort();
}

export function computePiTransportFingerprint(input: PiTransportFingerprintInput): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        cli: input.cli,
        cwd: input.cwd,
        strict: input.strict,
        isolated: input.isolated,
        modelSpec: input.modelSpec,
        noSkills: input.noSkills,
        skillPaths: input.skillPaths,
        browserEnabled: input.browserEnabled,
        desktopEnabled: input.desktopEnabled,
        pluginsMcpEnabled: input.pluginsMcpEnabled,
        activePluginToolNames: normalizeActivePluginToolNames(input.activePluginToolNames),
        automationMcpEnabled: input.automationMcpEnabled,
        notifyMcpEnabled: input.notifyMcpEnabled,
        botMcpUrl: input.botMcpUrl,
        botSystemAppend: input.botSystemAppend,
        providers: input.providers,
        mcpDisabled: input.mcpDisabled,
        mcpProjectEnabled: input.mcpProjectEnabled,
      }),
    )
    .digest("hex");
}
