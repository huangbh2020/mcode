/**
 * Antigravity ACP provider — drives the user's local `agy` CLI (`agy acp`)
 * over JSON-RPC 2.0 stdio and implements the AgentProvider contract.
 *
 * Architecture:
 *   - Discovers `agy` via `antigravityExecutable.ts` (`which` → `%LOCALAPPDATA%\agy\bin`)
 *     and enforces `MIN_ANTIGRAVITY_CLI_VERSION` (`1.5.5`).
 *   - Keeps a bounded pool of live `AcpTransport` instances (one per GUI
 *     session, idle-reaped after 10 min and LRU-capped at 3) when `cwd` and
 *     `bypassPermissions` match, falling back to `session/resume` / `session/new`
 *     if the child restarts or settings change.
 *   - Translates ACP notifications & incoming requests (`session/request_permission`,
 *     `elicitation/create`) into Mcode's `RuntimeEvent`s via `AntigravityMessageAdapter`.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  AgentProvider,
  ProviderCapabilities,
  ProviderContext,
  StartTurnRequest,
  TurnHandle,
} from "@contracts/provider";
import type { TurnDoneReason } from "@contracts/runtime";
import {
  AntigravityCliUnavailableError,
  assertAntigravityCliUsable,
  probeAntigravityCliVersion,
  resolveAntigravityExecutable,
} from "@main/lib/antigravityExecutable.js";
import { getCustomPromptSetting } from "@main/lib/customPrompt.js";
import { getFileSnapshot } from "@main/lib/fileSnapshotRegistry.js";
import { getMcpManagement } from "@main/lib/mcpConfig.js";
import { killProcessTree } from "@main/lib/procTree.js";
import { joinPromptSections } from "@main/lib/systemPrompt.js";
import {
  BROWSER_MCP_SERVER,
  buildBrowserMcpTools,
} from "@main/providers/browserMcpTools.js";
import { DESKTOP_MCP_SERVER } from "@main/desktop/desktopMcpNames.js";
import {
  prepareDesktopMcpForSession,
  registerDesktopSession,
  unregisterDesktopSession,
} from "@main/desktop/desktopService.js";
import { AUTOMATION_MCP_SERVER } from "@main/automation/automationMcpNames.js";
import { getAutomationMcpUrl } from "@main/automation/automationMcpHost.js";
import { NOTIFY_MCP_SERVER } from "@main/notifications/notifyMcpNames.js";
import { getNotifyMcpUrl } from "@main/notifications/notifyMcpHost.js";
import {
  PLUGIN_TOOLS_MCP_SERVER,
  getActivePluginToolNames,
  prebootPluginToolWorkers,
  preparePluginToolsMcpForSession,
  unregisterPluginToolsSession,
} from "@main/pluginApp/aiBridge.js";
import {
  startHostMcpServer,
  type HostMcpServer,
  type HostMcpServerSpec,
} from "@main/providers/claude-sdk/hostMcpHttp.js";
import {
  ACP_PROTOCOL_VERSION,
  AcpAbortedError,
  AcpAuthRequiredError,
  AcpInitializeResponseSchema,
  AcpPromptResponseSchema,
  AcpRpcError,
  AcpSessionResponseSchema,
  extractAcpErrorText,
  type AcpInitializeResponse,
  type AcpPromptContentBlock,
} from "./acpProtocol.js";
import { AcpHostPool } from "./acpHostPool.js";
import { AcpTransport } from "./acpTransport.js";
import { AntigravityMessageAdapter } from "./AntigravityMessageAdapter.js";
import { AntigravityBackgroundTaskTracker } from "./antigravityBackgroundTasks.js";
import type { AntigravitySubagentCarryover } from "./antigravitySubagentTracker.js";
import { resolveExecutionMcpFlags } from "@main/bots/botTokenOpts.js";
import {
  getCachedAntigravityCatalog,
  hydrateAntigravityModelCatalog,
  resolveAntigravityWireModel,
} from "./antigravityModels.js";
import {
  ensureAntigravityAccountCredential,
  getAntigravityProfileRevision,
  listAntigravityAppDataRoots,
  resolveAntigravityLaunchContext,
  runWithAntigravityAccountContext,
  type AntigravityLaunchContext,
} from "./antigravityAccounts.js";
import {
  buildAntigravityCarryoverPrompt,
  detectAntigravitySessionMissReason,
  formatAntigravityCarryoverNotice,
  type AntigravitySessionMissReason,
} from "./antigravityHistoryCarryover.js";

export const ANTIGRAVITY_PROVIDER_ID = "antigravity-acp";

const ANTIGRAVITY_PERMISSION_MODES = [
  { value: "default", label: "Default", icon: "shield", hint: "标准行为，工具按规则触发审批" },
  { value: "acceptEdits", label: "Edit Auto", icon: "shieldCheck", color: "text-warning", hint: "项目内的文件编辑自动放行" },
  { value: "isolated", label: "Isolated", icon: "lock", color: "text-success", hint: "项目隔离：读写与文件操作仅限当前项目目录" },
  { value: "bypassPermissions", label: "Bypass", icon: "shieldLock", color: "text-danger", hint: "跳过所有工具审批（慎用）" },
];

const ANTIGRAVITY_EFFORT_LEVELS = [
  { value: "default", label: "Default", hint: "由模型使用默认推理档位" },
  { value: "minimal", label: "Minimal", hint: "极速响应" },
  { value: "low", label: "Low", hint: "更快响应、较轻推理" },
  { value: "medium", label: "Medium", hint: "推理深度与时延平衡" },
  { value: "high", label: "High", hint: "更深推理" },
  { value: "xhigh", label: "XHigh", hint: "超高推理深度" },
  { value: "max", label: "Max", hint: "最大推理深度" },
];

interface LiveAcpHost {
  transport: AcpTransport;
  fingerprint: string;
  initialized: AcpInitializeResponse;
  acpSessionId: string;
  appDataRoot: string;
  openedAt: number;
  currentModel?: string;
  lastWindowSize?: number;
  activeAdapter: AntigravityMessageAdapter | null;
  backgroundTasks: AntigravityBackgroundTaskTracker;
  turnNumberBox: { n?: number };
  hostMcpServers: HostMcpServer[];
  log: ProviderContext["log"];
  pendingCarryover: {
    reason: AntigravitySessionMissReason | "fork-or-fresh";
    notice: string | null;
  } | null;
}

interface AcpHttpMcpServerEntry {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

function closeHostMcpServers(servers: HostMcpServer[]): void {
  for (const s of servers) {
    void s.close().catch(() => {});
  }
}

function buildErrorTurn(
  ctx: ProviderContext,
  sessionId: string,
  code: string,
  message: string,
): TurnHandle {
  ctx.log.error(`antigravity-acp: ${message}`);
  ctx.emit({ type: "error", sessionId, message, code });
  ctx.emit({ type: "turn.done", sessionId, reason: "error" });
  return { done: Promise.resolve(), interrupt: () => {}, isRunning: () => false };
}

function supportsSystemPromptAppend(init: AcpInitializeResponse): boolean {
  const meta = init.agentCapabilities?._meta;
  if (!meta || typeof meta !== "object") return false;
  const agy = (meta as Record<string, unknown>)["antigravity"];
  if (!agy || typeof agy !== "object") return false;
  const sp = (agy as Record<string, unknown>)["systemPrompt"];
  return Boolean(sp && typeof sp === "object" && (sp as Record<string, unknown>)["append"] === true);
}

function isSessionLostError(err: unknown, acpSessionId: string): boolean {
  if (!(err instanceof AcpRpcError)) return false;
  const detail = extractAcpErrorText(err.data) ?? err.message;
  return (
    detail === `Session not found: ${acpSessionId}` ||
    detail.includes("Session not found") ||
    detail.includes("Failed to read session") ||
    detail.includes("Failed to rebuild agent:")
  );
}

function formatAcpTurnError(err: unknown): string {
  if (err instanceof AcpAuthRequiredError) {
    return "Antigravity 尚未登录或凭据已失效。请在设置「模型配置 → Gemini」使用「使用 Google 账号登录」，或在终端运行 `agy login` 完成 Google 登录后重试。";
  }
  if (err instanceof AcpRpcError) {
    const detail = extractAcpErrorText(err.data);
    if (detail) {
      const prefix = /^Cloud Code Assist API error \(\d{3}\):\s*/.exec(detail);
      if (prefix) {
        try {
          const parsed = JSON.parse(detail.slice(prefix[0].length)) as { error?: { message?: string } };
          if (parsed.error?.message) return parsed.error.message;
        } catch {
          /* fall through */
        }
      }
      return detail;
    }
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

export function buildAntigravityBotMcpHint(appDataRoot: string | null | undefined): string {
  const root = appDataRoot?.trim();
  const schemaDir = root ? join(root, "mcp", "mcode-bot") : "antigravity-cli\\mcp\\mcode-bot";
  return (
    `Note: If mcode-bot tools are lazy-loaded via call_mcp_tool, invoke them with ` +
    `call_mcp_tool({ ServerName: "mcode-bot", ToolName: "<tool>", Arguments: { ... } }) ` +
    `(not legacy mcp_mcode-bot_* names). Their JSON schemas live in \`${schemaDir}\`.`
  );
}

export class AntigravityAcpProvider implements AgentProvider {
  readonly id = ANTIGRAVITY_PROVIDER_ID;
  readonly displayName = "Antigravity";
  readonly capabilities: ProviderCapabilities = {
    supportsApproval: true,
    supportsResume: true,
    supportsStreaming: true,
    supportsMcp: true,
    supportsAskUserQuestion: true,
    thinkingLevels: ANTIGRAVITY_EFFORT_LEVELS,
    permissionModes: ANTIGRAVITY_PERMISSION_MODES,
    builtinModels: [],
    supportsCustomEndpoint: false,
    supportsConversationRevision: false,
  };

  private readonly hostPool = new AcpHostPool<LiveAcpHost>({
    onDispose: (sessionId, host, reason) => {
      if (reason === "idle" || reason === "lru") {
        host.log.info(
          `antigravity-acp: closing ${reason === "idle" ? "idle" : "LRU-evicted"} agy host for session ${sessionId} (remaining=${this.hostPool.size})`,
        );
      }
      host.activeAdapter = null;
      host.backgroundTasks.dispose();
      host.transport.close();
      closeHostMcpServers(host.hostMcpServers);
    },
  });
  private readonly subagentCarryovers = new Map<string, AntigravitySubagentCarryover>();

  disposeSession(sessionId: string, keepCarryover = false): void {
    if (!keepCarryover) {
      this.subagentCarryovers.delete(sessionId);
    }
    this.hostPool.dispose(sessionId, "manual");
  }

  disposeAll(): void {
    this.subagentCarryovers.clear();
    this.hostPool.disposeAll();
  }

  async startTurn(req: StartTurnRequest, ctx: ProviderContext): Promise<TurnHandle> {
    let exePath: string;
    try {
      const checked = await assertAntigravityCliUsable();
      exePath = checked.path;
    } catch (err) {
      const code =
        err instanceof AntigravityCliUnavailableError && err.reason === "too-old"
          ? "AGY_CLI_TOO_OLD"
          : "AGY_CLI_MISSING";
      return buildErrorTurn(ctx, req.sessionId, code, (err as Error).message);
    }

    const bypass = req.permissionMode === "bypassPermissions";
    const [customPromptRaw, mcpState, launchCtx] = await Promise.all([
      getCustomPromptSetting(),
      getMcpManagement(),
      resolveAntigravityLaunchContext(req.antigravityAccountId, req.projectId),
    ]);
    const isBotCoordinator = Boolean(req.botMcpUrl) || Boolean(req.isBotInit);
    const customPrompt = customPromptRaw?.trim() || "";
    // Bot Coordinators strictly dispatch to Workers via `mcode-bot` and NEVER
    // receive execution MCP servers. Bot Workers mount execution MCPs on-demand
    // via `req.workerCapabilities` (+ forwarded `@`-mentioned plugins).
    const execMcp = resolveExecutionMcpFlags(req, mcpState);
    const browserMcpEnabled = execMcp.browser;
    const desktopMcpEnabled = execMcp.desktop;
    const pluginsMcpEnabled = execMcp.plugins;
    const automationMcpEnabled = execMcp.automation;
    const notifyMcpEnabled = execMcp.notify;
    const botMcpHint =
      isBotCoordinator && Boolean(req.botMcpUrl)
        ? buildAntigravityBotMcpHint(launchCtx.appDataRoot)
        : "";
    const combinedPrompt = [req.botSystemAppend?.trim(), botMcpHint, customPrompt]
      .filter((s): s is string => Boolean(s))
      .join("\n\n");
    // Use stable fingerprint key (excluding volatile MEMORY.md) when provided so
    // editing MEMORY.md keeps the warm ACP host & prompt cache intact.
    const promptFingerprintPart = req.botStableFingerprint
      ? `${req.botStableFingerprint}\0${botMcpHint}\0${customPrompt}`
      : combinedPrompt;
    const ac = new AbortController();
    const activePluginToolKeys = req.activePluginToolKeys ?? [];
    if (pluginsMcpEnabled) {
      await prebootPluginToolWorkers(activePluginToolKeys, { signal: ac.signal });
    }
    const activePluginToolNames = pluginsMcpEnabled
      ? getActivePluginToolNames(activePluginToolKeys)
      : [];
    const profileRev = getAntigravityProfileRevision(launchCtx.accountId);
    const fingerprint = `${req.cwd}\0${bypass ? "1" : "0"}\0${browserMcpEnabled ? "1" : "0"}\0${desktopMcpEnabled ? "1" : "0"}\0${pluginsMcpEnabled ? "1" : "0"}\0${automationMcpEnabled ? "1" : "0"}\0${notifyMcpEnabled ? "1" : "0"}\0${req.botMcpUrl ?? ""}\0${activePluginToolNames.join(",")}\0${launchCtx.accountId}:${profileRev}\0${promptFingerprintPart}`;

    let finished = false;
    let host = this.hostPool.get(req.sessionId);

    if (host && (host.transport.isClosed || host.fingerprint !== fingerprint)) {
      this.disposeSession(req.sessionId, true);
      host = undefined;
    }

    // Mark reused host active synchronously before any await so idle/LRU
    // reaping cannot tear it down mid-setup.
    if (host) {
      host = this.hostPool.acquire(req.sessionId);
    }

    const done = (async () => {
      let adapter: AntigravityMessageAdapter | null = null;
      let reason: TurnDoneReason = "end_turn";

      try {
        const setupT0 = performance.now();
        const reusedExistingHost = Boolean(host);
        const liveHost =
          host ??
          (await runWithAntigravityAccountContext(launchCtx.accountId, (lockedCtx) =>
            this.openHost(
              exePath,
              req,
              ctx,
              bypass,
              combinedPrompt,
              {
                browser: browserMcpEnabled,
                desktop: desktopMcpEnabled,
                plugins: pluginsMcpEnabled,
                automation: automationMcpEnabled,
                notify: notifyMcpEnabled,
              },
              lockedCtx,
              fingerprint,
              ac.signal,
            ),
          ));
        const hostReadyAt = performance.now();
        if (reusedExistingHost) {
          await ensureAntigravityAccountCredential(launchCtx.accountId);
        }
        const credReadyAt = performance.now();
        host = liveHost;
        liveHost.turnNumberBox.n = req.turnNumber;
        if (desktopMcpEnabled) {
          registerDesktopSession({
            sessionId: req.sessionId,
            providerId: this.id,
            cwd: req.cwd,
            getPermissionMode: () => ctx.getPermissionMode?.() ?? req.permissionMode,
            getTurnNumber: () => liveHost.turnNumberBox.n,
            requestApproval: ctx.requestApproval,
          });
        }

        // Sync model + effort if the user selected one in the composer.
        const catalog = await getCachedAntigravityCatalog(false, launchCtx.accountId);
        const wireModel = resolveAntigravityWireModel(req.model, req.effort, catalog);
        let modelSetFailed = false;
        if (wireModel && wireModel !== liveHost.currentModel) {
          try {
            await liveHost.transport.request(
              "session/set_model",
              { sessionId: liveHost.acpSessionId, modelId: wireModel },
              { timeoutMs: 15_000, signal: ac.signal },
            );
            liveHost.currentModel = wireModel;
            liveHost.lastWindowSize = undefined;
          } catch (err) {
            modelSetFailed = true;
            ctx.log.warn(`antigravity-acp: session/set_model(${wireModel}) failed: ${(err as Error).message}`);
          }
        }
        const setupDt = performance.now() - setupT0;
        if (setupDt >= 500) {
          ctx.log.info(
            `perf: antigravity-acp setup ${req.sessionId} ${setupDt.toFixed(1)}ms reused=${reusedExistingHost ? 1 : 0} host=${(hostReadyAt - setupT0).toFixed(1)}ms cred=${(credReadyAt - hostReadyAt).toFixed(1)}ms`,
          );
        }

        const liveCtx: ProviderContext = {
          ...ctx,
          // Always consult latest permission mode mid-turn
          getPermissionMode: () => ctx.getPermissionMode?.() ?? req.permissionMode,
        };

        liveHost.backgroundTasks.rebindEmit(liveCtx.emit);
        adapter = new AntigravityMessageAdapter({
          sessionId: req.sessionId,
          acpSessionId: liveHost.acpSessionId,
          cwd: req.cwd,
          appDataRoot: liveHost.appDataRoot,
          sessionOpenedAt: liveHost.openedAt,
          subagentCarryover: this.subagentCarryovers.get(req.sessionId),
          backgroundTasks: liveHost.backgroundTasks,
          model: !modelSetFailed && req.model && req.model !== "default" ? req.model : liveHost.currentModel,
          contextWindow: liveHost.lastWindowSize,
          permissionMode: req.permissionMode,
          isBotCoordinator: Boolean(req.botMcpUrl) || Boolean(req.isBotInit),
          ctx: liveCtx,
          snapshot: getFileSnapshot(req.sessionId),
          abortSignal: ac.signal,
        });
        liveHost.activeAdapter = adapter;

        let effectivePrompt = req.prompt;
        const carryover = liveHost.pendingCarryover;
        if (carryover) {
          liveHost.pendingCarryover = null;
          const persisted = ctx.getPersistedMessages?.() ?? [];
          const wrapped = buildAntigravityCarryoverPrompt(persisted, req.prompt, {
            reason: carryover.reason,
          });
          if (wrapped) {
            effectivePrompt = wrapped;
            ctx.log.info(
              `antigravity-acp: carrying over ${persisted.length} persisted message(s) into new session ${liveHost.acpSessionId} (reason=${carryover.reason})`,
            );
            if (carryover.notice) {
              const noticeMsgId = `agy-carryover-${randomUUID()}`;
              ctx.emit({
                type: "text.delta",
                sessionId: req.sessionId,
                messageId: noticeMsgId,
                text: `> ${carryover.notice}\n\n`,
              });
              ctx.emit({
                type: "message.complete",
                sessionId: req.sessionId,
                messageId: noticeMsgId,
              });
            }
          }
        }

        const promptBlocks: AcpPromptContentBlock[] = [];
        if (effectivePrompt.length > 0 || !req.images?.length) {
          promptBlocks.push({ type: "text", text: effectivePrompt });
        }
        for (const img of req.images ?? []) {
          promptBlocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
        }

        const rawRes = await liveHost.transport.request(
          "session/prompt",
          { sessionId: liveHost.acpSessionId, prompt: promptBlocks },
          { timeoutMs: null, signal: ac.signal },
        );

        const parsedRes = AcpPromptResponseSchema.safeParse(rawRes);
        const stopReason = parsedRes.success ? parsedRes.data.stopReason : undefined;
        if (parsedRes.success && parsedRes.data.usage) {
          adapter.handlePromptUsage(parsedRes.data.usage);
        }

        const guardDeniedCount = adapter.coordGuardDenialCount;
        if (stopReason !== "end_turn" || guardDeniedCount > 0) {
          const line = `antigravity-acp: prompt finished session=${req.sessionId} stopReason=${stopReason ?? "unknown"} coordGuardDenied=${guardDeniedCount}`;
          if (guardDeniedCount > 0) ctx.log.warn(line);
          else ctx.log.info(line);
        }

        if (ac.signal.aborted || stopReason === "cancelled") {
          reason = "interrupted";
        } else if (stopReason === "max_tokens") {
          reason = "max_tokens";
        } else if (adapter.lastFailureMessage) {
          reason = "error";
        } else {
          reason = "end_turn";
        }

        if (adapter.hasSessionLostNotice) {
          this.disposeSession(req.sessionId, true);
        }
      } catch (err) {
        if (ac.signal.aborted || err instanceof AcpAbortedError) {
          reason = "interrupted";
          if (host && !host.transport.isClosed) {
            void host.transport
              .notify("session/cancel", { sessionId: host.acpSessionId })
              .catch(() => {});
          }
        } else {
          reason = "error";
          const msg = formatAcpTurnError(err);
          ctx.log.error(`antigravity-acp turn failed: ${msg}`);
          ctx.emit({ type: "error", sessionId: req.sessionId, message: msg });
          // If the host connection broke or the session was lost, drop cached host so next turn recovers cleanly.
          if (!host || host.transport.isClosed || isSessionLostError(err, host.acpSessionId)) {
            this.disposeSession(req.sessionId, true);
          }
        }
      } finally {
        if (host && adapter?.lastWindowSize) {
          host.lastWindowSize = adapter.lastWindowSize;
        }
        if (host && host.activeAdapter === adapter) {
          host.activeAdapter = null;
        }
        if (host) {
          this.hostPool.release(req.sessionId, host);
        }
        if (adapter) {
          await adapter.finalize(reason);
          this.subagentCarryovers.delete(req.sessionId);
          this.subagentCarryovers.set(req.sessionId, adapter.exportSubagentCarryover());
          // Bound carryover memory across long-lived app sessions / Bot workers.
          while (this.subagentCarryovers.size > 30) {
            const oldestKey = this.subagentCarryovers.keys().next().value;
            if (oldestKey === undefined) break;
            this.subagentCarryovers.delete(oldestKey);
          }
        } else {
          ctx.emit({ type: "turn.done", sessionId: req.sessionId, reason });
        }
        finished = true;
      }
    })();

    return {
      done,
      interrupt: () => {
        if (finished || ac.signal.aborted) return;
        ac.abort();
        const live = this.hostPool.get(req.sessionId);
        if (live && !live.transport.isClosed) {
          void live.transport.notify("session/cancel", { sessionId: live.acpSessionId }).catch(() => {});
        }
      },
      isRunning: () => !finished && !ac.signal.aborted,
    };
  }

  private async openHost(
    exePath: string,
    req: StartTurnRequest,
    ctx: ProviderContext,
    bypass: boolean,
    customPrompt: string,
    builtinMcpFlags: { browser: boolean; desktop: boolean; plugins: boolean; automation: boolean; notify: boolean },
    launchCtx: AntigravityLaunchContext,
    fingerprint: string,
    signal: AbortSignal,
  ): Promise<LiveAcpHost> {
    // Keep ACP permission requests active for Bot coordinator sessions even in
    // bypassPermissions mode so the coordinator path guard can intercept direct
    // project reads/edits (legitimate calls still auto-approve silently).
    const skipPerms = bypass && !req.botMcpUrl && !req.isBotInit;
    const args = ["acp", ...launchCtx.cliHomeArgs, ...(skipPerms ? ["--dangerously-skip-permissions"] : [])];
    const hostRef: { current?: LiveAcpHost } = {};
    const turnNumberBox: { n?: number } = { n: req.turnNumber };

    const hostMcpSpecs: Array<{ name: string; spec: HostMcpServerSpec }> = [];
    if (builtinMcpFlags.browser) {
      hostMcpSpecs.push({
        name: BROWSER_MCP_SERVER,
        spec: buildBrowserMcpTools(req.cwd, req.sessionId, () => turnNumberBox.n),
      });
    }

    const startedMcp: HostMcpServer[] = [];
    const mcpServers: AcpHttpMcpServerEntry[] = [];
    try {
      for (const entry of hostMcpSpecs) {
        const srv = await startHostMcpServer({
          name: entry.name,
          version: entry.spec.version,
          instructions: entry.spec.instructions,
          tools: entry.spec.tools,
          alwaysLoad: entry.spec.alwaysLoad,
          log: ctx.log,
        });
        startedMcp.push(srv);
        mcpServers.push({
          type: "http",
          name: entry.name,
          url: srv.config.url,
          headers: [],
        });
      }
      if (builtinMcpFlags.desktop) {
        const desktopMcp = await prepareDesktopMcpForSession({
          sessionId: req.sessionId,
          providerId: this.id,
          cwd: req.cwd,
          getPermissionMode: () => ctx.getPermissionMode?.() ?? req.permissionMode,
          getTurnNumber: () => turnNumberBox.n,
          requestApproval: ctx.requestApproval,
        });
        if (desktopMcp) {
          mcpServers.push({
            type: "http",
            name: DESKTOP_MCP_SERVER,
            url: desktopMcp.url,
            headers: [],
          });
        }
      }
      if (builtinMcpFlags.plugins) {
        const pluginToolsMcp = await preparePluginToolsMcpForSession(
          {
            sessionId: req.sessionId,
            providerId: this.id,
            getActivePluginToolKeys: () => req.activePluginToolKeys ?? [],
            getPermissionMode: () => ctx.getPermissionMode?.() ?? req.permissionMode,
            isToolAlwaysAllowed: ctx.isToolAlwaysAllowed,
            requestApproval: ctx.requestApproval,
          },
          { signal },
        );
        if (pluginToolsMcp) {
          mcpServers.push({
            type: "http",
            name: PLUGIN_TOOLS_MCP_SERVER,
            url: pluginToolsMcp.url,
            headers: [],
          });
        }
      }
      if (builtinMcpFlags.automation) {
        try {
          const automationMcpUrl = await getAutomationMcpUrl();
          mcpServers.push({
            type: "http",
            name: AUTOMATION_MCP_SERVER,
            url: automationMcpUrl,
            headers: [],
          });
        } catch (err) {
          ctx.log.warn(`antigravity: mcode-automation MCP init failed: ${(err as Error).message}`);
        }
      }
      if (builtinMcpFlags.notify) {
        try {
          const notifyMcpUrl = await getNotifyMcpUrl();
          mcpServers.push({
            type: "http",
            name: NOTIFY_MCP_SERVER,
            url: notifyMcpUrl,
            headers: [],
          });
        } catch (err) {
          ctx.log.warn(`antigravity: mcode-notify MCP init failed: ${(err as Error).message}`);
        }
      }
      if (req.botMcpUrl) {
        mcpServers.push({
          type: "http",
          name: "mcode-bot",
          url: req.botMcpUrl,
          headers: [],
        });
      }
    } catch (err) {
      closeHostMcpServers(startedMcp);
      throw err;
    }

    const transport = new AcpTransport({
      command: exePath,
      args,
      cwd: req.cwd,
      env: launchCtx.env,
      hardKill: (child) => {
        if (child.pid) void killProcessTree(child.pid);
      },
      onNotification: (method, params) => {
        if (method === "session/update") {
          hostRef.current?.activeAdapter?.handleSessionNotification(params);
        }
      },
      onRequest: async (method, params, reqCtx) => {
        const active = hostRef.current?.activeAdapter;
        if (!active) {
          throw new AcpRpcError(-32000, "No active turn to handle ACP request");
        }
        if (method === "session/request_permission") {
          return active.handlePermissionRequest(params, reqCtx.signal);
        }
        if (method === "elicitation/create") {
          return active.handleElicitationRequest(params, reqCtx.signal);
        }
        throw new AcpRpcError(-32601, `Unsupported ACP client method: ${method}`);
      },
      onClose: () => {
        unregisterDesktopSession(req.sessionId);
        unregisterPluginToolsSession(req.sessionId);
        closeHostMcpServers(startedMcp);
        hostRef.current?.backgroundTasks.dispose();
        const current = hostRef.current;
        if (current && current.transport === transport) {
          this.hostPool.removeIfMatch(req.sessionId, current);
        }
      },
      log: ctx.log,
    });

    try {
      const rawInit = await transport.request(
        "initialize",
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
          clientInfo: { name: "mcode", version: "0.1.0" },
        },
        { timeoutMs: 20_000, signal },
      );

      const initialized = AcpInitializeResponseSchema.parse(rawInit);
      if (initialized.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new AcpRpcError(
          -32602,
          `不支持的 ACP 协议版本: ${initialized.protocolVersion}`,
        );
      }

      const meta =
        customPrompt && supportsSystemPromptAppend(initialized)
          ? { antigravity: { systemPrompt: { append: customPrompt } } }
          : undefined;

      let sessionRes: ReturnType<typeof AcpSessionResponseSchema.parse> | null = null;
      const resumeId = req.resumeProviderSessionId;
      let resumedExisting = false;

      if (resumeId) {
        const canResume = initialized.agentCapabilities?.sessionCapabilities?.resume != null;
        const canLoad = initialized.agentCapabilities?.loadSession === true;
        if (canResume) {
          try {
            const raw = await transport.request(
              "session/resume",
              { sessionId: resumeId, cwd: req.cwd, mcpServers, ...(meta ? { _meta: meta } : {}) },
              { timeoutMs: 20_000, signal },
            );
            sessionRes = AcpSessionResponseSchema.parse(raw);
            resumedExisting = true;
          } catch (err) {
            if (!isSessionLostError(err, resumeId) && !canLoad) throw err;
            ctx.log.warn(`antigravity-acp: session/resume(${resumeId}) failed: ${(err as Error).message}`);
          }
        }
        if (!sessionRes && canLoad) {
          try {
            const raw = await transport.request(
              "session/load",
              { sessionId: resumeId, cwd: req.cwd, mcpServers, ...(meta ? { _meta: meta } : {}) },
              { timeoutMs: 25_000, signal },
            );
            sessionRes = AcpSessionResponseSchema.parse(raw);
            resumedExisting = true;
          } catch (err) {
            if (!isSessionLostError(err, resumeId)) throw err;
            ctx.log.warn(`antigravity-acp: session/load(${resumeId}) failed: ${(err as Error).message}`);
          }
        }
      }

      let pendingCarryover: LiveAcpHost["pendingCarryover"] = null;
      if (!sessionRes) {
        const raw = await transport.request(
          "session/new",
          { cwd: req.cwd, mcpServers, ...(meta ? { _meta: meta } : {}) },
          { timeoutMs: 25_000, signal },
        );
        sessionRes = AcpSessionResponseSchema.parse(raw);
        if (resumeId) {
          const missReason = detectAntigravitySessionMissReason(
            resumeId,
            launchCtx.appDataRoot,
            listAntigravityAppDataRoots(),
          );
          pendingCarryover = {
            reason: missReason,
            notice: formatAntigravityCarryoverNotice(missReason),
          };
        } else if (!req.historyCarryoverApplied) {
          pendingCarryover = { reason: "fork-or-fresh", notice: null };
        }
      }

      hydrateAntigravityModelCatalog(
        sessionRes.models?.availableModels,
        launchCtx.accountId,
        getAntigravityProfileRevision(launchCtx.accountId),
      );
      ctx.onProviderSessionId?.(sessionRes.sessionId);

      const liveHost: LiveAcpHost = {
        transport,
        fingerprint,
        initialized,
        acpSessionId: sessionRes.sessionId,
        appDataRoot: launchCtx.appDataRoot,
        openedAt: Date.now(),
        currentModel: sessionRes.models?.currentModelId,
        activeAdapter: null,
        backgroundTasks: new AntigravityBackgroundTaskTracker({
          sessionId: req.sessionId,
          acpSessionId: sessionRes.sessionId,
          appDataRoot: launchCtx.appDataRoot,
          emit: ctx.emit,
        }),
        turnNumberBox,
        hostMcpServers: startedMcp,
        log: ctx.log,
        pendingCarryover: resumedExisting ? null : pendingCarryover,
      };
      hostRef.current = liveHost;
      this.hostPool.insertActive(req.sessionId, liveHost);
      return liveHost;
    } catch (err) {
      transport.close();
      closeHostMcpServers(startedMcp);
      throw err;
    }
  }

  async healthCheck(): Promise<{ ok: boolean; version?: string; error?: string }> {
    const exePath = resolveAntigravityExecutable();
    if (!exePath) {
      return { ok: false, error: "未找到 Antigravity CLI (agy)" };
    }
    const version = await probeAntigravityCliVersion(exePath, 8_000, true);
    if (!version) {
      return { ok: false, error: "无法读取 agy 版本" };
    }
    return { ok: true, version };
  }
}
