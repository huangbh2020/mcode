/**
 * Pi CLI provider — spawns the user's installed `pi` CLI in `--mode rpc`
 * (NDJSON over stdin/stdout) and implements `AgentProvider` from
 * `@contracts/provider`.
 *
 * No `@earendil-works/pi-coding-agent` SDK package is imported or bundled:
 *   - Discovery & version gate: `lib/piExecutable.ts` (`MIN_PI_CLI_VERSION`)
 *   - Protocol transport: `piRpcTransport.ts` (persistent per-session process)
 *   - Host capabilities: `piHostBridge.ts` + external `-e` extension
 *     (`piMcodeExtension.ts`) handling `tool_call` guards/approvals,
 *     `AskUserQuestion`, `EnterPlanMode`/`ExitPlanMode`, `task` subagents,
 *     custom provider API keys (`pi.registerProvider`), and Mcode MCP servers
 *     (`pi.registerMcpServer` over `hostMcpHttp`).
 */
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AgentProvider,
  ProviderCapabilities,
  ProviderContext,
  ProviderReviseInput,
  StartTurnRequest,
  TurnHandle,
} from "@contracts/provider";
import type { PiProviderPublic } from "@contracts/piModel";
import type { ContextSnapshot } from "@contracts/runtime";
import {
  assertPiCliUsable,
  PiCliUnavailableError,
  probePiCliVersion,
  resolvePiExecutable,
  type PiExecutable,
} from "@main/lib/piExecutable.js";
import { PiModelsStore } from "@main/lib/piModelsStore.js";
import { revisePiSessionFile } from "@main/lib/piSessionRevise.js";
import { getFileSnapshot } from "@main/lib/fileSnapshotRegistry.js";
import { resolveGitBash } from "@main/lib/binaryResolve.js";
import { killProcessTree } from "@main/lib/procTree.js";
import { getMcpManagement } from "@main/lib/mcpConfig.js";
import { getCustomPromptSetting } from "@main/lib/customPrompt.js";
import { resolveSessionProjectRoot } from "@main/lib/sessionProject.js";
import { bashPathHintFor, detectBashEnv } from "@main/lib/bashEnv.js";
import { ASK_NATIVE_TOOL_PROMPT } from "@main/lib/askQuestion.js";
import {
  joinPromptSections,
  PI_IDENTITY_PROMPT,
  SCHEDULED_TASK_PROPOSAL_NUDGE,
} from "@main/lib/systemPrompt.js";
import { BROWSER_MCP_SERVER, buildBrowserMcpTools } from "@main/providers/browserMcpTools.js";
import {
  getActivePluginToolNames,
  PLUGIN_TOOLS_MCP_SERVER,
  prebootPluginToolWorkers,
  preparePluginToolsMcpForSession,
} from "@main/pluginApp/aiBridge.js";
import { DESKTOP_MCP_SERVER } from "@main/desktop/desktopMcpNames.js";
import { prepareDesktopMcpForSession } from "@main/desktop/desktopService.js";
import { AUTOMATION_MCP_SERVER } from "@main/automation/automationMcpNames.js";
import { getAutomationMcpUrl } from "@main/automation/automationMcpHost.js";
import { NOTIFY_MCP_SERVER } from "@main/notifications/notifyMcpNames.js";
import { getNotifyMcpUrl } from "@main/notifications/notifyMcpHost.js";
import { startHostMcpServer, type HostMcpServer } from "@main/providers/claude-sdk/hostMcpHttp.js";
import { PiMessageAdapter } from "./PiMessageAdapter.js";
import { createPiBashTracker, type PiBashTracker } from "./piBashTracker.js";
import { collectPiMcpConfig } from "./piMcpBridge.js";
import { buildPiCliSkillsPlan, rewriteSkillPrefix } from "./piSkillBridge.js";
import { buildPiTokenSnapshot } from "./piTokenUsage.js";
import { ensurePiMcodeExtensionFile } from "./piMcodeExtension.js";
import { startPiHostBridge, type PiBridgeProviderEntry, type PiHostBridge } from "./piHostBridge.js";
import { PiRpcTransport } from "./piRpcTransport.js";
import { SubagentCoordinator, type SpawnChild } from "./piSubagentRunner.js";
import { computePiTransportFingerprint } from "./piTransportFingerprint.js";
import type {
  PiImageContent,
  PiRpcSessionState,
  PiSessionStats,
  PiThinkingLevel,
} from "./piRpcTypes.js";

const PI_PERMISSION_MODES = [
  { value: "default", label: "Default", icon: "shield", hint: "标准行为,工具按规则触发审批" },
  { value: "acceptEdits", label: "Edit Auto", icon: "shieldCheck", color: "text-warning", hint: "工作目录内的文件编辑自动放行" },
  { value: "plan", label: "Plan", icon: "shieldHalf", color: "text-info", hint: "只读探索,所有写操作都需审批" },
  { value: "isolated", label: "Isolated", icon: "lock", color: "text-success", hint: "项目隔离:读写与文件操作仅限当前项目目录" },
  { value: "bypassPermissions", label: "Bypass", icon: "shieldLock", color: "text-danger", hint: "跳过所有权限检查(慎用)" },
];

const VALID_THINKING_LEVELS = new Set<PiThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const PLAN_MODE_PROMPT = [
  `## 计划模式工具`,
  `当任务复杂或涉及重要修改时,先制定计划再执行:`,
  `1. 调用 EnterPlanMode 进入计划模式`,
  `2. 使用 read/grep/find/ls 等只读工具充分调研;如需验证可写文件/执行命令,但每个修改操作都需用户审批`,
  `3. 调用 ExitPlanMode({plan: "你的详细计划"}) 提交计划给用户审批`,
  `4. 用户批准后退出计划模式开始执行;拒绝则留在计划模式修改计划`,
  `计划文本应为结构化的 Markdown,包含目标、步骤、影响范围。`,
  `仅当任务复杂、多步或涉及重要修改时才进入计划模式;简单、单步或目标明确的任务直接执行,不要走计划流程。`,
].join("\n");

function normalizeThinkingLevel(effort: string | undefined): PiThinkingLevel | undefined {
  if (!effort || effort === "default") return undefined;
  return VALID_THINKING_LEVELS.has(effort as PiThinkingLevel)
    ? (effort as PiThinkingLevel)
    : undefined;
}

function buildPiChildEnv(
  executable: PiExecutable,
  bridgeUrl: string,
  gitBash: string | null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...executable.env,
    MCODE_PI_BRIDGE_URL: bridgeUrl,
  };
  if (process.platform === "win32" && gitBash) {
    const gitBinDir = dirname(gitBash);
    const curPath = env.PATH ?? env.Path ?? "";
    if (!curPath.toLowerCase().startsWith(gitBinDir.toLowerCase())) {
      env.PATH = curPath ? `${gitBinDir};${curPath}` : gitBinDir;
    }
  }
  return env;
}

function resolveModelSpec(
  requested: string | undefined,
  publicProviders: Record<string, PiProviderPublic>,
  log: ProviderContext["log"],
): string | undefined {
  if (requested && requested !== "default") {
    const slashIdx = requested.indexOf("/");
    if (slashIdx > 0 && slashIdx < requested.length - 1) {
      const providerName = requested.slice(0, slashIdx);
      const modelId = requested.slice(slashIdx + 1);
      const pub = publicProviders[providerName];
      if (!pub) {
        log.warn(
          `pi: model "${requested}" names provider "${providerName}" not configured in models.json, falling back to the first configured model`,
        );
      } else if ((pub.models ?? []).some((m) => m.id === modelId)) {
        return `${providerName}/${modelId}`;
      } else {
        log.warn(`pi: model "${requested}" not found in models.json, falling back`);
      }
    }
  }
  for (const [name, pub] of Object.entries(publicProviders)) {
    const first = (pub.models ?? []).find((m) => m.id?.trim());
    if (first) {
      log.info(`pi: using configured model "${name}/${first.id}"`);
      return `${name}/${first.id}`;
    }
  }
  return undefined;
}

function buildProviderEntries(
  publicProviders: Record<string, PiProviderPublic>,
  log: ProviderContext["log"],
): PiBridgeProviderEntry[] {
  const out: PiBridgeProviderEntry[] = [];
  for (const [name, pub] of Object.entries(publicProviders)) {
    if (!pub.hasApiKey) continue;
    try {
      const key = PiModelsStore.resolveApiKey(name);
      if (key) {
        out.push({ name, config: { apiKey: key } });
      }
    } catch (err) {
      log.warn(`pi: failed to load API key for ${name}: ${(err as Error).message}`);
    }
  }
  return out;
}

function buildPiSystemPromptAppend(opts: {
  customPrompt: string | null;
}): string {
  const bashHint =
    process.platform === "win32" ? bashPathHintFor(detectBashEnv("pi")) : "";
  return joinPromptSections(
    PI_IDENTITY_PROMPT,
    SCHEDULED_TASK_PROPOSAL_NUDGE,
    ASK_NATIVE_TOOL_PROMPT,
    PLAN_MODE_PROMPT,
    bashHint,
    ...(opts.customPrompt ? [opts.customPrompt] : []),
  );
}

const PI_TRANSPORT_IDLE_TTL_MS = 5 * 60_000;
const PI_MAX_LIVE_TRANSPORTS = 4;

interface LivePiTransport {
  sessionId: string;
  fingerprint: string;
  transport: PiRpcTransport;
  bridge: PiHostBridge;
  hostServers: HostMcpServer[];
  desktopMcp: { url: string; dispose: () => void } | null;
  pluginToolsMcp: { url: string; dispose: () => void } | null;
  turnNumberBox: { n: number | undefined };
  knownSkillNames: Set<string>;
  sessionFile?: string;
  lastThinkingLevel?: PiThinkingLevel;
  activeTurnAbort?: AbortController;
  activeBashTracker?: PiBashTracker;
  active: boolean;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

function closeHostServers(servers: HostMcpServer[]): void {
  for (const s of servers) {
    void s.close().catch(() => {});
  }
}

function extractTextFromAssistantMessage(msg: { content?: unknown } | undefined): string {
  if (!msg || !Array.isArray(msg.content)) return "";
  return msg.content
    .map((p) =>
      p && typeof p === "object" && (p as { type?: string }).type === "text"
        ? ((p as { text?: string }).text ?? "")
        : "",
    )
    .join("");
}

function extractThinkingFromAssistantMessage(msg: { content?: unknown } | undefined): string {
  if (!msg || !Array.isArray(msg.content)) return "";
  return msg.content
    .map((p) =>
      p && typeof p === "object" && (p as { type?: string }).type === "thinking"
        ? ((p as { thinking?: string }).thinking ?? "")
        : "",
    )
    .join("");
}

export class PiAgentSdkProvider implements AgentProvider {
  readonly id = "pi-sdk";
  readonly displayName = "Pi";
  readonly capabilities: ProviderCapabilities = {
    supportsApproval: true,
    supportsResume: true,
    supportsStreaming: true,
    supportsMcp: true,
    supportsAskUserQuestion: true,
    thinkingLevels: [
      { value: "off", label: "Off", hint: "关闭思考" },
      { value: "minimal", label: "Minimal", hint: "极少思考" },
      { value: "low", label: "Low", hint: "快速" },
      { value: "medium", label: "Med", hint: "平衡" },
      { value: "high", label: "High", hint: "更多思考" },
      { value: "xhigh", label: "XHigh", hint: "深度思考" },
      { value: "max", label: "Max", hint: "最充分,最慢" },
    ],
    permissionModes: PI_PERMISSION_MODES,
    builtinModels: [],
    supportsCustomEndpoint: false,
    supportsConversationRevision: true,
  };

  private readonly liveTransports = new Map<string, LivePiTransport>();

  disposeSession(sessionId: string): void {
    const live = this.liveTransports.get(sessionId);
    if (!live) return;
    this.liveTransports.delete(sessionId);
    this.teardownLiveTransport(live);
  }

  disposeAll(): void {
    for (const id of [...this.liveTransports.keys()]) {
      this.disposeSession(id);
    }
  }

  private clearIdleTimer(live: LivePiTransport): void {
    if (live.idleTimer) {
      clearTimeout(live.idleTimer);
      live.idleTimer = null;
    }
  }

  private scheduleIdleReap(live: LivePiTransport): void {
    this.clearIdleTimer(live);
    if (live.active) return;
    live.idleTimer = setTimeout(() => {
      live.idleTimer = null;
      const cur = this.liveTransports.get(live.sessionId);
      if (cur !== live || cur.active) return;
      this.liveTransports.delete(live.sessionId);
      this.teardownLiveTransport(live);
    }, PI_TRANSPORT_IDLE_TTL_MS);
    live.idleTimer.unref?.();
  }

  private evictExcessIdleTransports(keepSessionId?: string): void {
    if (this.liveTransports.size <= PI_MAX_LIVE_TRANSPORTS) return;
    const idle: LivePiTransport[] = [];
    for (const entry of this.liveTransports.values()) {
      if (!entry.active && entry.sessionId !== keepSessionId) {
        idle.push(entry);
      }
    }
    idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    for (const victim of idle) {
      if (this.liveTransports.size <= PI_MAX_LIVE_TRANSPORTS) break;
      this.liveTransports.delete(victim.sessionId);
      this.teardownLiveTransport(victim);
    }
  }

  private teardownLiveTransport(live: LivePiTransport): void {
    this.clearIdleTimer(live);
    live.activeTurnAbort?.abort();
    live.transport.close();
    void live.bridge.close().catch(() => {});
    closeHostServers(live.hostServers);
    live.desktopMcp?.dispose();
    live.pluginToolsMcp?.dispose();
  }

  async reviseConversation(input: ProviderReviseInput): Promise<{ cleared?: boolean }> {
    this.disposeSession(input.sessionId);
    const file = input.providerSessionId;
    if (!file) {
      input.log.info("pi revise: no session file bound, skipping branch surgery");
      return {};
    }
    const res = revisePiSessionFile(file, input.guiUserRows, input.target.id);
    if (res.missing) {
      input.log.warn(`pi revise: session file missing (${file}); provider context already lost`);
      return {};
    }
    input.log.info(
      `pi revise: branched before entry ${res.targetEntryId} (branch point ${res.branchPoint ?? "<root>"})`,
    );
    return {};
  }

  async startTurn(req: StartTurnRequest, ctx: ProviderContext): Promise<TurnHandle> {
    let executable: PiExecutable;
    try {
      const checked = await assertPiCliUsable();
      executable = checked.executable;
    } catch (err) {
      const code =
        err instanceof PiCliUnavailableError
          ? err.reason === "too-old"
            ? "PI_CLI_TOO_OLD"
            : "PI_CLI_NOT_INSTALLED"
          : "PI_CLI_UNAVAILABLE";
      const message = err instanceof Error ? err.message : String(err);
      ctx.log.error(`pi: ${message}`);
      ctx.emit({ type: "error", sessionId: req.sessionId, message, code });
      ctx.emit({ type: "turn.done", sessionId: req.sessionId, reason: "error" });
      return { done: Promise.resolve(), interrupt: () => {}, isRunning: () => false };
    }

    let publicProviders: Record<string, PiProviderPublic> = {};
    try {
      publicProviders = await PiModelsStore.listPublic();
    } catch (err) {
      ctx.log.warn(`pi: failed to read models.json: ${(err as Error).message}`);
    }

    if (Object.keys(publicProviders).length === 0) {
      ctx.log.error("pi: no providers configured in models.json, refusing to start turn");
      ctx.emit({
        type: "error",
        sessionId: req.sessionId,
        message: "Pi 未配置任何模型:请先在「设置 → 模型配置」中添加模型后再发送。",
        code: "PI_NO_MODEL",
      });
      ctx.emit({ type: "turn.done", sessionId: req.sessionId, reason: "error" });
      return { done: Promise.resolve(), interrupt: () => {}, isRunning: () => false };
    }

    const modelSpec = resolveModelSpec(req.model, publicProviders, ctx.log);
    if (!modelSpec) {
      ctx.emit({
        type: "error",
        sessionId: req.sessionId,
        message: "Pi 模型配置中未找到有效模型:请检查「设置 → 模型配置」。",
        code: "PI_NO_MODEL",
      });
      ctx.emit({ type: "turn.done", sessionId: req.sessionId, reason: "error" });
      return { done: Promise.resolve(), interrupt: () => {}, isRunning: () => false };
    }

    const strict = !(req.permissionMode === "bypassPermissions" || req.permissionMode === "dontAsk");
    const isolated = req.permissionMode === "isolated";
    const thinkingLevel = normalizeThinkingLevel(req.effort);
    const skillAllowNames = req.skills && req.skills.length > 0 ? req.skills : undefined;
    const projectPath = resolveSessionProjectRoot(req.sessionId, req.cwd);

    const [mcpManagement, customPrompt] = await Promise.all([
      getMcpManagement(),
      getCustomPromptSetting(),
    ]);

    const isBotCoordinator = Boolean(req.botMcpUrl) || Boolean(req.isBotInit);
    // Bot Coordinators strictly dispatch to Workers via `mcode-bot` and never
    // mount execution MCP servers (browser, desktop, plugins, automation, notify).
    const browserEnabled = !isBotCoordinator && !mcpManagement.browserDisabled;
    const desktopEnabled = !isBotCoordinator && Boolean(mcpManagement.desktopEnabled);
    const pluginsMcpEnabled = !isBotCoordinator && !mcpManagement.pluginsDisabled;
    const automationMcpEnabled = !isBotCoordinator && !mcpManagement.automationDisabled;
    const notifyMcpEnabled = !isBotCoordinator && !mcpManagement.notifyDisabled;
    const providerEntries = buildProviderEntries(publicProviders, ctx.log);
    const skillPlan = buildPiCliSkillsPlan(req.cwd, skillAllowNames, []);
    const mergedCustomPrompt = [req.botSystemAppend?.trim(), customPrompt?.trim()]
      .filter((s): s is string => Boolean(s))
      .join("\n\n") || null;
    const systemPromptAppend = buildPiSystemPromptAppend({
      customPrompt: mergedCustomPrompt,
    });

    const ac = new AbortController();
    const activePluginToolKeys = req.activePluginToolKeys ?? [];
    if (pluginsMcpEnabled) {
      await prebootPluginToolWorkers(activePluginToolKeys, { signal: ac.signal });
    }
    const activePluginToolNames = pluginsMcpEnabled
      ? getActivePluginToolNames(activePluginToolKeys)
      : [];

    const fingerprint = computePiTransportFingerprint({
      cli: executable.path,
      cwd: req.cwd,
      strict,
      isolated,
      modelSpec,
      noSkills: skillPlan.noSkills,
      skillPaths: skillPlan.skillPaths,
      browserEnabled,
      desktopEnabled,
      pluginsMcpEnabled,
      activePluginToolNames,
      automationMcpEnabled,
      notifyMcpEnabled,
      botMcpUrl: req.botMcpUrl ?? null,
      botSystemAppend: req.botSystemAppend ?? null,
      providers: providerEntries.map((p) => [p.name, p.config]),
      mcpDisabled: mcpManagement.userDisabled,
      mcpProjectEnabled: mcpManagement.projectEnabled,
    });

    let live = this.liveTransports.get(req.sessionId);
    if (live && (live.fingerprint !== fingerprint || !live.transport.isWritable())) {
      this.liveTransports.delete(req.sessionId);
      this.teardownLiveTransport(live);
      live = undefined;
    }

    const snapshots = getFileSnapshot(req.sessionId);
    const gitBash = process.platform === "win32" ? resolveGitBash() : null;

    if (!live) {
      const turnNumberBox = { n: req.turnNumber };
      const hostServers: HostMcpServer[] = [];
      const extraHttpServers: Array<{ name: string; url: string }> = [];

      if (browserEnabled) {
        const srv = await startHostMcpServer({
          name: BROWSER_MCP_SERVER,
          ...buildBrowserMcpTools(projectPath, req.sessionId, () => turnNumberBox.n),
          log: ctx.log,
        });
        hostServers.push(srv);
        extraHttpServers.push({ name: BROWSER_MCP_SERVER, url: srv.config.url });
      }

      const desktopMcp = desktopEnabled
        ? await prepareDesktopMcpForSession({
            sessionId: req.sessionId,
            providerId: this.id,
            cwd: req.cwd,
            getPermissionMode: () => ctx.getPermissionMode?.() ?? req.permissionMode,
            getTurnNumber: () => turnNumberBox.n,
            requestApproval: ctx.requestApproval,
            onImage: ({ toolCallId, data, mimeType }) => {
              ctx.emit({
                type: "browser.image",
                sessionId: req.sessionId,
                toolCallId,
                data,
                mimeType,
              });
            },
          })
        : null;
      if (desktopMcp) {
        extraHttpServers.push({ name: DESKTOP_MCP_SERVER, url: desktopMcp.url });
      }

      let pluginToolsMcp: { url: string; dispose: () => void } | null = null;
      if (pluginsMcpEnabled) {
        pluginToolsMcp = await preparePluginToolsMcpForSession(
          {
            sessionId: req.sessionId,
            providerId: this.id,
            getActivePluginToolKeys: () => req.activePluginToolKeys ?? [],
            getPermissionMode: () => ctx.getPermissionMode?.() ?? req.permissionMode,
            isToolAlwaysAllowed: ctx.isToolAlwaysAllowed,
            requestApproval: ctx.requestApproval,
          },
          { signal: ac.signal },
        );
        if (pluginToolsMcp) {
          extraHttpServers.push({ name: PLUGIN_TOOLS_MCP_SERVER, url: pluginToolsMcp.url });
        }
      }
      if (automationMcpEnabled) {
        try {
          const automationMcpUrl = await getAutomationMcpUrl();
          extraHttpServers.push({ name: AUTOMATION_MCP_SERVER, url: automationMcpUrl });
        } catch (err) {
          ctx.log.warn(`pi: mcode-automation MCP init failed: ${(err as Error).message}`);
        }
      }
      if (notifyMcpEnabled) {
        try {
          const notifyMcpUrl = await getNotifyMcpUrl();
          extraHttpServers.push({ name: NOTIFY_MCP_SERVER, url: notifyMcpUrl });
        } catch (err) {
          ctx.log.warn(`pi: mcode-notify MCP init failed: ${(err as Error).message}`);
        }
      }

      if (req.botMcpUrl) {
        extraHttpServers.push({ name: "mcode-bot", url: req.botMcpUrl });
      }

      let bridgeMcpServers: Array<{ name: string; config: Record<string, unknown> }>;
      if (isBotCoordinator) {
        // Pure Coordinator: expose ONLY `mcode-bot` MCP (no user/project MCP servers).
        bridgeMcpServers = extraHttpServers.map((s) => ({
          name: s.name,
          config: { type: "http", url: s.url },
        }));
      } else {
        const piMcpConfig = await collectPiMcpConfig(req.cwd, extraHttpServers);
        if (piMcpConfig.errors.length > 0) {
          for (const e of piMcpConfig.errors) ctx.log.warn(`pi mcp: ${e}`);
        }
        bridgeMcpServers = piMcpConfig.entries.map((e) => ({
          name: e.name,
          config: e.config as unknown as Record<string, unknown>,
        }));
      }
      const bridge = await startPiHostBridge(
        {
          providers: providerEntries,
          mcpServers: bridgeMcpServers,
          gitBashPath: gitBash,
          isChild: false,
        },
        {
          ctx,
          sessionId: req.sessionId,
          cwd: req.cwd,
          strict,
          isolated,
          snapshots,
          systemPromptAppend,
          allowImages: Boolean(req.images && req.images.length > 0),
          abortSignal: ac.signal,
        },
      );

      const extPath = ensurePiMcodeExtensionFile();
      const args: string[] = ["--mode", "rpc", "--model", modelSpec];
      if (thinkingLevel) args.push("--thinking", thinkingLevel);
      if (req.resumeProviderSessionId && existsSync(req.resumeProviderSessionId)) {
        args.push("--session", req.resumeProviderSessionId);
      }
      if (skillPlan.noSkills) args.push("--no-skills");
      for (const sp of skillPlan.skillPaths) args.push("--skill", sp);
      args.push("-e", extPath);

      const transport = new PiRpcTransport({
        command: executable.command,
        preArgs: executable.preArgs,
        args,
        cwd: req.cwd,
        shell: executable.shell,
        env: buildPiChildEnv(executable, bridge.url, gitBash),
        hardKill: (child) => {
          if (child.pid) killProcessTree(child.pid);
        },
        stderr: (chunk) => {
          const line = chunk.trim();
          if (line) ctx.log.warn(`pi cli stderr: ${line}`);
        },
        log: ctx.log,
      });

      live = {
        sessionId: req.sessionId,
        fingerprint,
        transport,
        bridge,
        hostServers,
        desktopMcp,
        pluginToolsMcp,
        turnNumberBox,
        knownSkillNames: skillPlan.knownNames,
        lastThinkingLevel: thinkingLevel,
        active: true,
        lastUsedAt: Date.now(),
        idleTimer: null,
      };
      this.liveTransports.set(req.sessionId, live);
      this.evictExcessIdleTransports(req.sessionId);

      void transport.closed.then(() => {
        this.clearIdleTimer(live!);
        if (this.liveTransports.get(req.sessionId) === live) {
          this.liveTransports.delete(req.sessionId);
        }
        void bridge.close().catch(() => {});
        closeHostServers(hostServers);
        desktopMcp?.dispose();
        pluginToolsMcp?.dispose();
      });

      // Probe initial state to verify startup and persist the sessionFile path.
      try {
        const state = await transport.request<PiRpcSessionState>({ type: "get_state" }, 20_000);
        live.sessionFile = state.sessionFile;
        const persistedId = state.sessionFile ?? state.sessionId;
        if (persistedId) ctx.onProviderSessionId?.(persistedId);
      } catch (err) {
        this.disposeSession(req.sessionId);
        const msg = err instanceof Error ? err.message : String(err);
        ctx.log.error(`pi CLI startup failed: ${msg}`);
        ctx.emit({ type: "error", sessionId: req.sessionId, message: msg, code: "PI_CLI_ERROR" });
        ctx.emit({ type: "turn.done", sessionId: req.sessionId, reason: "error" });
        return { done: Promise.resolve(), interrupt: () => {}, isRunning: () => false };
      }
    }

    const activeLive = live;
    this.clearIdleTimer(activeLive);
    activeLive.active = true;
    activeLive.lastUsedAt = Date.now();
    activeLive.turnNumberBox.n = req.turnNumber;
    activeLive.activeTurnAbort = ac;

    // Subagent runner using child `pi --mode rpc` processes.
    const onTask = async (
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<{ text: string; isError?: boolean }> => {
      const p = params as {
        description?: string;
        prompt?: string;
        tasks?: Array<{ description: string; prompt: string }>;
      };
      const specs =
        p.tasks && p.tasks.length > 0
          ? p.tasks
          : p.prompt
            ? [{ description: p.description ?? p.prompt.slice(0, 80), prompt: p.prompt }]
            : [];
      if (specs.length === 0) {
        return { isError: true, text: "task 工具需要 prompt(单任务)或 tasks(并行)参数" };
      }

      const spawnChild: SpawnChild = async (spec, callbacks, childSignal) => {
        const childBridge = await startPiHostBridge(
          {
            providers: providerEntries,
            mcpServers: [],
            gitBashPath: gitBash,
            isChild: true,
          },
          {
            ctx,
            sessionId: req.sessionId,
            cwd: req.cwd,
            strict,
            isolated,
            snapshots,
            systemPromptAppend: buildPiSystemPromptAppend({
              customPrompt,
            }),
            allowImages: false,
            abortSignal: childSignal,
          },
        );

        const extPath = ensurePiMcodeExtensionFile();
        const childArgs = ["--mode", "rpc", "--no-session", "--model", modelSpec];
        if (thinkingLevel) childArgs.push("--thinking", thinkingLevel);
        if (skillPlan.noSkills) childArgs.push("--no-skills");
        for (const sp of skillPlan.skillPaths) childArgs.push("--skill", sp);
        childArgs.push("-e", extPath);

        let finalText = "";
        let lastAssistant: { stopReason?: string; errorMessage?: string } | undefined;
        let resolveChildSettled!: (aborted: boolean) => void;
        const childSettled = new Promise<boolean>((r) => {
          resolveChildSettled = r;
        });

        const childTransport = new PiRpcTransport({
          command: executable.command,
          preArgs: executable.preArgs,
          args: childArgs,
          cwd: req.cwd,
          shell: executable.shell,
          env: buildPiChildEnv(executable, childBridge.url, gitBash),
          hardKill: (child) => {
            if (child.pid) killProcessTree(child.pid);
          },
          onEvent: (event) => {
            if (event.type === "message_end") {
              const m = event.message as
                | { role?: string; content?: unknown; stopReason?: string; errorMessage?: string }
                | undefined;
              if (!m || m.role !== "assistant") return;
              lastAssistant = m;
              const text = extractTextFromAssistantMessage(m);
              if (text) {
                finalText = text;
                callbacks.onText(text);
              }
              const thinking = extractThinkingFromAssistantMessage(m);
              if (thinking) callbacks.onThinking(thinking);
            } else if (event.type === "tool_execution_start") {
              const e = event as { toolCallId: string; toolName: string; args: unknown };
              callbacks.onToolStart(e.toolCallId, e.toolName, e.args);
            } else if (event.type === "tool_execution_end") {
              const e = event as { toolCallId: string; result: unknown; isError: boolean };
              callbacks.onToolEnd(e.toolCallId, e.result, e.isError);
            } else if (event.type === "agent_settled") {
              resolveChildSettled(Boolean((event as { aborted?: boolean }).aborted));
            }
          },
          onUnexpectedExit: () => resolveChildSettled(true),
        });

        const onChildAbort = () => {
          void childTransport.request({ type: "abort" }).catch(() => {});
          childTransport.close();
        };
        if (childSignal.aborted) {
          onChildAbort();
        } else {
          childSignal.addEventListener("abort", onChildAbort, { once: true });
        }

        try {
          await childTransport.request({ type: "prompt", message: spec.prompt });
          await childSettled;
          let totalTokens = 0;
          try {
            const stats = await childTransport.request<PiSessionStats>({ type: "get_session_stats" });
            totalTokens = stats?.tokens?.total ?? 0;
          } catch {
            /* ignore */
          }
          if (childSignal.aborted) {
            return { status: "killed", finalText, totalTokens, error: "subagent aborted" };
          }
          const failed = lastAssistant?.stopReason === "error";
          return {
            status: failed ? "failed" : "completed",
            finalText,
            totalTokens,
            ...(failed ? { error: lastAssistant?.errorMessage ?? "模型调用失败" } : {}),
          };
        } catch (err) {
          if (childSignal.aborted) {
            return { status: "killed", finalText: "", totalTokens: 0, error: "subagent aborted" };
          }
          return { status: "failed", finalText: "", totalTokens: 0, error: (err as Error).message };
        } finally {
          childSignal.removeEventListener("abort", onChildAbort);
          childTransport.close();
          await childTransport.closed;
          await childBridge.close().catch(() => {});
        }
      };

      const coordinator = new SubagentCoordinator({
        ctx,
        sessionId: req.sessionId,
        spawnChild,
        abortSignal: signal,
      });
      return await coordinator.run(toolCallId, specs);
    };

    activeLive.bridge.setTurnState({
      ctx,
      sessionId: req.sessionId,
      cwd: req.cwd,
      strict,
      isolated,
      snapshots,
      systemPromptAppend,
      allowImages: Boolean(req.images && req.images.length > 0),
      abortSignal: ac.signal,
      onTask,
    });

    const bashTracker = createPiBashTracker(req.sessionId, (e) => ctx.emit(e), () => {
      void activeLive.transport.request({ type: "abort_bash" }).catch(() => {});
    });
    activeLive.activeBashTracker = bashTracker;

    const provideTokenSnapshot = async (): Promise<ContextSnapshot | undefined> => {
      try {
        const stats = await activeLive.transport.request<PiSessionStats>({
          type: "get_session_stats",
        });
        return buildPiTokenSnapshot(stats?.contextUsage, stats, modelSpec);
      } catch {
        return undefined;
      }
    };

    const adapter = new PiMessageAdapter(
      ctx,
      req.sessionId,
      provideTokenSnapshot,
      snapshots,
      bashTracker,
    );

    let turnSettled = false;
    let rejectUnexpectedExit!: (err: Error) => void;
    const unexpectedExitPromise = new Promise<never>((_res, rej) => {
      rejectUnexpectedExit = rej;
    });

    activeLive.transport.setEventHandler((event) => {
      adapter.dispatch(event);
    });
    activeLive.transport.setUnexpectedExitHandler((err) => {
      if (!turnSettled) rejectUnexpectedExit(err);
    });

    const promptText = rewriteSkillPrefix(req.prompt, activeLive.knownSkillNames);
    const images: PiImageContent[] | undefined =
      req.images && req.images.length > 0
        ? req.images.map((img) => ({
            type: "image",
            data: img.data,
            mimeType: img.mimeType,
          }))
        : undefined;

    let finished = false;
    const done = (async () => {
      try {
        if (thinkingLevel && thinkingLevel !== activeLive.lastThinkingLevel) {
          await activeLive.transport.request({
            type: "set_thinking_level",
            level: thinkingLevel,
          });
          activeLive.lastThinkingLevel = thinkingLevel;
        }

        await activeLive.transport.request({
          type: "prompt",
          message: promptText,
          ...(images ? { images } : {}),
        });

        await Promise.race([adapter.waitForSettled(), unexpectedExitPromise]);
        turnSettled = true;
      } catch (err) {
        turnSettled = true;
        if (ac.signal.aborted) {
          await adapter.flushFinal();
          ctx.emit({
            type: "turn.done",
            sessionId: req.sessionId,
            reason: "interrupted",
          });
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          ctx.log.error(`pi CLI error: ${msg}`);
          ctx.emit({
            type: "error",
            sessionId: req.sessionId,
            message: msg,
            code: "PI_CLI_ERROR",
          });
          await adapter.flushFinal();
          ctx.emit({
            type: "turn.done",
            sessionId: req.sessionId,
            reason: "error",
          });
        }
      } finally {
        activeLive.transport.setEventHandler(undefined);
        activeLive.transport.setUnexpectedExitHandler(undefined);
        if (activeLive.activeBashTracker === bashTracker) {
          activeLive.activeBashTracker = undefined;
        }
        if (activeLive.activeTurnAbort === ac) {
          activeLive.activeTurnAbort = undefined;
        }
        bashTracker.dispose();
        activeLive.active = false;
        activeLive.lastUsedAt = Date.now();
        if (this.liveTransports.get(req.sessionId) === activeLive) {
          this.evictExcessIdleTransports();
          if (this.liveTransports.get(req.sessionId) === activeLive) {
            this.scheduleIdleReap(activeLive);
          }
        }
        finished = true;
      }
    })();

    return {
      done,
      interrupt: async () => {
        ac.abort();
        try {
          await activeLive.transport.request({ type: "abort" }, 5_000);
        } catch {
          this.disposeSession(req.sessionId);
        }
      },
      isRunning: () => !finished && !ac.signal.aborted,
      stopTask: async (taskId: string) => {
        if (!bashTracker.stopTask(taskId)) {
          throw new Error(`pi: unknown or settled bash task ${taskId}`);
        }
        return true;
      },
    };
  }

  async healthCheck(): Promise<{ ok: boolean; version?: string; error?: string }> {
    try {
      const { executable, version } = await assertPiCliUsable(undefined, true);
      const probed = version ?? (await probePiCliVersion(executable).catch(() => null));
      return { ok: true, ...(probed ? { version: probed } : {}) };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}
