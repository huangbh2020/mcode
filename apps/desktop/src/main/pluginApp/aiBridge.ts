/**
 * Plugin Platform v2 (pluginApi 1.1) — AI bridge for `chat:mention` and `chat:tools`.
 *
 * Keeps all host-side coordination in one pure, testable module:
 *  - Builds disambiguated `PluginMentionDescriptor[]` from enabled/approved plugins
 *  - Formats `<plugin_context>` prompt blocks with 32 KiB/item & 96 KiB/turn caps
 *  - Adapts registered worker tools into the unified `PluginToolsMcpHost`
 *    (`mcode-plugins`) shared across all 5 agent providers, plus the legacy
 *    `HostMcpServerSpec` builder retained for existing tests.
 */
import { createHash } from "node:crypto";
import {
  PLUGIN_APP_LIMITS,
  type PluginMentionDescriptor,
  type PluginMentionRef,
} from "@contracts/pluginApp";
import type { HostMcpServerSpec, HostMcpTool } from "@main/providers/claude-sdk/hostMcpHttp.js";
import {
  PLUGIN_TOOLS_MCP_SERVER,
  barePluginToolName,
  isPluginToolsMcpTool,
} from "./pluginToolsMcpNames.js";
import {
  PluginToolsMcpHost,
  type PluginToolsSessionBinding,
} from "./pluginToolsMcpHost.js";
import { getEnabledPluginApps } from "./store.js";
import {
  callPluginTool,
  ensurePluginWorkerStarted,
  listRegisteredPluginTools,
  pluginHasAlwaysTools,
  resolvePluginMention,
} from "./workerManager.js";

export { PLUGIN_TOOLS_MCP_SERVER, barePluginToolName, isPluginToolsMcpTool };
export type { PluginToolsSessionBinding };

/** Budget for pre-booting workers at turn start; a slow worker must not hold
 *  the turn hostage — its tools simply show up on a later turn. */
const PREBOOT_BUDGET_MS = 4_000;
/** `chat:tools` plugins already booted once this process to learn whether they
 *  register `always` tools (unknown plugins are probed once, then remembered). */
const probedPluginKeys = new Set<string>();

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r?\n/g, " ");
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

/** Collect all declared `@<prefix>` mentions from enabled & approved plugins.
 *  When two plugins share the same raw `prefix`, both are disambiguated to
 *  `<pluginId>.<prefix>` (HOST_SPEC §2.2). */
export function listPluginMentionDescriptors(): PluginMentionDescriptor[] {
  const enabled = getEnabledPluginApps();
  const raw: Array<{
    pluginKey: string;
    pluginId: string;
    displayName: PluginMentionDescriptor["displayName"];
    mentionId: string;
    prefix: string;
    title: PluginMentionDescriptor["title"];
    description?: PluginMentionDescriptor["description"];
    icon?: string;
    resolvedIcon?: PluginMentionDescriptor["resolvedIcon"];
  }> = [];

  for (const entry of enabled) {
    if (!entry.info.approved || !entry.info.capabilities.includes("chat:mention")) continue;
    for (const m of entry.manifest?.contributes?.mentions ?? []) {
      raw.push({
        pluginKey: entry.info.key,
        pluginId: entry.info.id,
        displayName: entry.info.displayName,
        mentionId: m.id,
        prefix: m.prefix,
        title: m.title,
        description: m.description,
        icon: m.icon,
        resolvedIcon: entry.info.resolvedIcon,
      });
    }
  }

  const prefixCounts = new Map<string, number>();
  for (const r of raw) {
    prefixCounts.set(r.prefix, (prefixCounts.get(r.prefix) ?? 0) + 1);
  }

  return raw.map((r) => {
    const needsDisambiguation = (prefixCounts.get(r.prefix) ?? 0) > 1;
    const effectivePrefix = needsDisambiguation ? `${r.pluginId}.${r.prefix}` : r.prefix;
    return {
      ...r,
      effectivePrefix,
      needsDisambiguation,
    };
  });
}

/** Build the `<plugin_context>` block injected into a turn prompt.
 *  Uses pre-resolved `contextText` when the renderer already resolved it (so
 *  failure prompts work before sending), otherwise resolves via the worker.
 *  Enforces 32 KiB per item and 96 KiB across all plugin mentions in a turn. */
export async function buildPluginContextSection(
  refs: readonly PluginMentionRef[],
): Promise<{ section: string | null; truncated: boolean; count: number }> {
  if (!refs.length) return { section: null, truncated: false, count: 0 };

  const blocks: string[] = [];
  let remainingBytes = PLUGIN_APP_LIMITS.maxMentionTotalBytes;
  let anyTruncated = false;

  const resolvedList = await Promise.all(
    refs.map(async (ref) => {
      if (typeof ref.contextText === "string" && ref.contextText.length > 0) {
        return { ref, text: ref.contextText, suggestedTools: ref.suggestedTools };
      }
      const res = await resolvePluginMention(ref.pluginKey, ref.mentionId, ref.itemId);
      if (!res.ok || !res.result?.contextText) {
        console.warn(
          `[pluginApp:aiBridge] failed to resolve mention ${ref.pluginKey}/${ref.mentionId}/${ref.itemId}: ${res.error ?? "empty contextText"}`,
        );
        return null;
      }
      return {
        ref,
        text: res.result.contextText,
        suggestedTools: res.result.suggestedTools,
      };
    }),
  );

  for (const item of resolvedList) {
    if (!item || remainingBytes <= 0) {
      if (item && remainingBytes <= 0) anyTruncated = true;
      continue;
    }
    const perItem = truncateUtf8(item.text, Math.min(PLUGIN_APP_LIMITS.maxMentionItemBytes, remainingBytes));
    if (perItem.truncated) anyTruncated = true;
    const body = perItem.truncated ? `${perItem.text}\n...(truncated)` : perItem.text;
    remainingBytes -= Buffer.byteLength(perItem.text, "utf8");
    const source = item.ref.pluginKey;
    const attrs = [
      `source="${escapeXmlAttr(source)}"`,
      `prefix="${escapeXmlAttr(item.ref.prefix)}"`,
      `label="${escapeXmlAttr(item.ref.label)}"`,
      ...(item.suggestedTools?.length
        ? [`suggested_tools="${escapeXmlAttr(item.suggestedTools.join(","))}"`]
        : []),
    ].join(" ");
    blocks.push(`<plugin_context ${attrs}>\n${body}\n</plugin_context>`);
  }

  if (blocks.length === 0) return { section: null, truncated: anyTruncated, count: 0 };
  return {
    section: blocks.join("\n\n"),
    truncated: anyTruncated,
    count: blocks.length,
  };
}

/** Check whether a plugin tool (by any of its provider-side names) is
 *  registered as `readonly` — those are auto-approved without prompting. */
export function isReadOnlyPluginTool(toolName: string): boolean {
  const bare = barePluginToolName(toolName);
  if (!bare) return false;
  const match = listRegisteredPluginTools().find((t) => t.qualifiedName === bare);
  return match?.def.riskLevel === "readonly";
}

function listEnabledChatToolPlugins() {
  return getEnabledPluginApps().filter(
    (e) =>
      e.info.approved &&
      e.info.execution === "trusted-worker" &&
      e.info.capabilities.includes("chat:tools"),
  );
}

/** Pre-boot `chat:tools` workers within `PREBOOT_BUDGET_MS` so their tool
 *  registrations are populated before `tools/list` / `tools/call`:
 *   - By default: mentioned plugins, plugins known to expose `always` tools,
 *     and (once per process) any unprobed `chat:tools` plugin.
 *   - With `includeAll: true`: every enabled & approved `chat:tools` plugin
 *     (used by process-shared providers like OpenCode / Codex so `tools/list`
 *     can advertise the full plugin tool catalog once at startup). */
export async function prebootPluginToolWorkers(
  activePluginToolKeys: readonly string[] = [],
  opts: { signal?: AbortSignal; includeAll?: boolean } = {},
): Promise<void> {
  const activeSet = new Set(activePluginToolKeys);
  const chatToolPlugins = listEnabledChatToolPlugins();
  const toBoot = opts.includeAll
    ? chatToolPlugins
    : chatToolPlugins.filter(
        (e) =>
          activeSet.has(e.info.key) ||
          pluginHasAlwaysTools(e.info.key) ||
          !probedPluginKeys.has(e.info.key),
      );
  if (toBoot.length === 0) return;

  await Promise.race([
    Promise.all(
      toBoot.map(async (e) => {
        probedPluginKeys.add(e.info.key);
        await ensurePluginWorkerStarted(e.info.key);
      }),
    ),
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, PREBOOT_BUDGET_MS);
      t.unref?.();
    }),
  ]);
}

/** Sorted qualified tool names currently active for a session (all `always`
 *  tools + all tools from plugins in `activePluginToolKeys`). Used in session
 *  transport fingerprints so a new `@`-mention refreshes `tools/list`. */
export function getActivePluginToolNames(activePluginToolKeys: readonly string[] = []): string[] {
  const activeSet = new Set(activePluginToolKeys);
  return listRegisteredPluginTools()
    .filter((entry) => entry.def.activation === "always" || activeSet.has(entry.pluginKey))
    .map((entry) => entry.qualifiedName)
    .sort();
}

function hashToolNames(names: readonly string[]): string {
  return createHash("sha256").update(names.join(",")).digest("hex").slice(0, 12);
}

/* ── Unified singleton MCP host (`mcode-plugins`) shared by all 5 providers ── */

const pluginToolsMcpHost = new PluginToolsMcpHost({
  listTools: () => listRegisteredPluginTools(),
  callTool: (entry, args, opts) =>
    callPluginTool(entry.pluginKey, entry.def.name, args, opts),
  ensureWorkersReady: (activeKeys, opts) =>
    prebootPluginToolWorkers(activeKeys, { includeAll: opts?.includeAll }),
});

export function getPluginToolsMcpHost(): PluginToolsMcpHost {
  return pluginToolsMcpHost;
}

export function registerPluginToolsSession(binding: PluginToolsSessionBinding): void {
  pluginToolsMcpHost.registerSession(binding);
}

export function unregisterPluginToolsSession(sessionId: string): void {
  pluginToolsMcpHost.unregisterSession(sessionId);
}

/**
 * Prepare a per-session loopback HTTP MCP URL for session-scoped providers
 * (Claude CLI / Pi / Antigravity ACP). Returns `null` when no enabled plugin
 * exposes active tools for this session.
 */
export async function preparePluginToolsMcpForSession(
  binding: PluginToolsSessionBinding,
  opts: { signal?: AbortSignal } = {},
): Promise<{ url: string; toolNames: string[]; dispose: () => void } | null> {
  if (listEnabledChatToolPlugins().length === 0) return null;
  const activeKeys = binding.getActivePluginToolKeys();
  await prebootPluginToolWorkers(activeKeys, { signal: opts.signal });
  if (opts.signal?.aborted) return null;

  const toolNames = getActivePluginToolNames(activeKeys);
  if (toolNames.length === 0) return null;

  pluginToolsMcpHost.registerSession(binding);
  const url = await pluginToolsMcpHost.getSessionUrl(binding.sessionId);
  return {
    url,
    toolNames,
    dispose: () => {
      pluginToolsMcpHost.unregisterSession(binding.sessionId);
    },
  };
}

/**
 * Prepare a provider-scoped loopback HTTP MCP URL for process-shared providers
 * (OpenCode / Codex). Returns `null` when no enabled & approved `chat:tools`
 * plugin registers any tool.
 *
 * Appends `?v=<hash>` of the current registered tool names so callers that
 * fingerprint their MCP config (e.g. OpenCode) automatically restart and
 * re-fetch `tools/list` when a plugin is added, enabled, or disabled.
 */
export async function preparePluginToolsMcpForProvider(
  providerId: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ url: string; toolNames: string[] } | null> {
  if (listEnabledChatToolPlugins().length === 0) return null;
  await prebootPluginToolWorkers([], { signal: opts.signal, includeAll: true });
  if (opts.signal?.aborted) return null;

  const toolNames = listRegisteredPluginTools()
    .map((t) => t.qualifiedName)
    .sort();
  if (toolNames.length === 0) return null;

  const baseUrl = await pluginToolsMcpHost.getProviderUrl(providerId);
  return {
    url: `${baseUrl}?v=${hashToolNames(toolNames)}`,
    toolNames,
  };
}

export async function shutdownPluginToolsMcp(): Promise<void> {
  await pluginToolsMcpHost.close();
}

/** Build the legacy in-process `HostMcpServerSpec` for plugin-registered chat
 *  tools. Retained for backwards compatibility with headless smoke tests; all
 *  5 production providers connect to the unified `PluginToolsMcpHost` instead. */
export async function buildPluginToolsHostServer(
  sessionId: string,
  activePluginToolKeys: readonly string[] = [],
  opts: { signal?: AbortSignal } = {},
): Promise<HostMcpServerSpec | null> {
  const activeSet = new Set(activePluginToolKeys);
  await prebootPluginToolWorkers(activePluginToolKeys, { signal: opts.signal });
  if (opts.signal?.aborted) return null;

  const all = listRegisteredPluginTools();
  const active = all.filter(
    (entry) => entry.def.activation === "always" || activeSet.has(entry.pluginKey),
  );
  if (active.length === 0) return null;

  const tools: HostMcpTool[] = active.map((entry) => ({
    name: entry.qualifiedName,
    description: `[${entry.pluginId} · ${entry.def.riskLevel}] ${entry.def.description}`,
    inputSchema: {},
    rawInputSchema:
      entry.def.inputSchema && typeof entry.def.inputSchema === "object"
        ? entry.def.inputSchema
        : { type: "object", properties: {} },
    handler: async (args) => {
      const res = await callPluginTool(entry.pluginKey, entry.def.name, args, {
        sessionId,
        signal: opts.signal,
      });
      return {
        content: [{ type: "text", text: res.content }],
        ...(res.isError ? { isError: true } : {}),
      };
    },
  }));

  return {
    tools,
    version: "1.1.0",
    alwaysLoad: true,
    instructions:
      "Tools provided by user-installed Mcode plugins, namespaced plugin_<pluginId>_<tool>. " +
      "Readonly tools only read state and are auto-approved; write tools mutate plugin data and go through the host's approval prompt. " +
      "Results are plain text (JSON or Markdown) — summarize them for the user instead of echoing raw output.",
  };
}
