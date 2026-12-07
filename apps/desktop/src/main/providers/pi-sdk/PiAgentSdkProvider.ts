/**
 * Pi Agent SDK provider — wraps createAgentSession() from
 * @earendil-works/pi-coding-agent and implements the AgentProvider interface
 * from @contracts/provider.
 *
 * ## How Pi differs from Claude
 *   - Event model: subscribe(listener) callback stream, not an async iterator.
 *   - Turn drive: session.prompt(text) resolves when the run completes; the
 *     model streams via events.
 *   - Thinking levels: off/minimal/low/medium/high/xhigh (+ our "default"
 *     sentinel) — wider than Claude's 6.
 *   - Approval: Pi has no `canUseTool` callback. Instead we inject an inline
 *     Extension (`mcodeExtension.ts`) whose `tool_call` handler is the Pi
 *     equivalent — it can block a tool with `{ block: true, reason }` (the
 *     agent loop converts a block into an `isError` tool result the model
 *     reacts to). The same handler enforces the strict in-project path/command
 *     guard and routes to the host's IPC approval bridge.
 *   - AskUserQuestion: no native tool. The extension registers one via
 *     `pi.registerTool`; its `execute` bridges to `ctx.requestUserInput`.
 *   - System prompt: the extension's `before_agent_start` handler appends the
 *     AskUserQuestion usage hint (loader `appendSystemPrompt` carries the
 *     static Windows path hint separately).
 *   - Model selection: provider/id strings via ModelRuntime; we build our
 *     own ModelRuntime each turn and inject configured API keys via
 *     `modelRuntime.setRuntimeApiKey(provider, key)` (top of the auth
 *     priority chain — overrides ~/.pi/agent/auth.json and env vars).
 *   - Session resume: SessionManager JSONL files. We stash the pi session
 *     file path in the GUI session's `claudeSessionId` field (already the
 *     generic "provider session id" slot).
 *
 * Lazy-loads the SDK module so the (large) package and its transitive deps
 * stay out of the main-process startup path — same pattern as
 * ClaudeAgentSdkProvider and TerminalManager.
 */
import type { AgentProvider, StartTurnRequest, ProviderContext, TurnHandle, ProviderCapabilities } from "@contracts/provider";
import type { PiProviderPublic } from "@contracts/piModel";
import { PiMessageAdapter } from "./PiMessageAdapter.js";
import { PiModelsStore } from "@main/lib/piModelsStore.js";
import { loadPiSdk } from "./piSdkLoader.js";
import { buildPiTokenSnapshot } from "./piTokenUsage.js";
import { buildPiSkillLoader, rewriteSkillPrefix, createMntNormalizingReadTool } from "./piSkillBridge.js";
import { buildPiMcpExtension, collectPiMcpConfig } from "./piMcpBridge.js";
import { buildOrchPlanNudge, ORCH_PLAN_TOOL_NAME } from "@main/orchestrator/planTool.js";
import { createMcodeExtension, buildHeadlessExtensionUi } from "./mcodeExtension.js";
import { createPiBashTracker } from "./piBashTracker.js";
import { getFileSnapshot } from "@main/lib/fileSnapshotRegistry.js";
import { resolveGitBash } from "@main/lib/binaryResolve.js";
import { getEnabledPluginSkillRoots } from "@main/plugins/pluginManager.js";
import { getMcpManagement } from "@main/lib/mcpConfig.js";
import { DESKTOP_MCP_SERVER } from "@main/desktop/desktopMcpNames.js";
import { prepareDesktopMcpForSession } from "@main/desktop/desktopService.js";
import { getCustomPromptSetting } from "@main/lib/customPrompt.js";
import { resolveSessionProjectRoot } from "@main/lib/sessionProject.js";
import {
  alignPiPrompts,
  positionalPiPrompt,
  piBranchPoint,
  type PiEntryLike,
} from "@main/lib/piSessionRevise.js";
import type { ProviderReviseInput } from "@contracts/provider";

/** Pi's permission modes, shown in the composer dropdown. Pi has no native
 *  permission system — the inline extension's `tool_call` handler interprets
 *  these at runtime (see `shouldAutoApproveForPi` in mcodeExtension.ts). The
 *  semantics match Claude's (the same 4 user-facing modes, same icons/colors),
 *  so users get a consistent experience across providers. `dontAsk`/`auto` are
 *  intentionally not surfaced (same as Claude) but still work if set. */
const PI_PERMISSION_MODES = [
  { value: "default", label: "Default", icon: "shield", hint: "标准行为,工具按规则触发审批" },
  { value: "acceptEdits", label: "Edit Auto", icon: "shieldCheck", color: "text-warning", hint: "工作目录内的文件编辑自动放行" },
  { value: "plan", label: "Plan", icon: "shieldHalf", color: "text-info", hint: "只读探索,所有写操作都需审批" },
  // Project isolation — same semantics as the Claude provider's entry: file
  // edits auto-approved INSIDE the project, reads + writes + bash write-targets
  // denied outside it (enforced by the extension's tool_call guards).
  { value: "isolated", label: "Isolated", icon: "lock", color: "text-success", hint: "项目隔离:读写与文件操作仅限当前项目目录" },
  { value: "bypassPermissions", label: "Bypass", icon: "shieldLock", color: "text-danger", hint: "跳过所有权限检查(慎用)" },
];

export class PiAgentSdkProvider implements AgentProvider {
  readonly id = "pi-sdk";
  readonly displayName = "Pi";
  readonly capabilities: ProviderCapabilities = {
    // The inline extension's `tool_call` handler is the Pi equivalent of
    // canUseTool: it can block tools and routes to the host's IPC approval
    // bridge. See mcodeExtension.ts.
    supportsApproval: true,
    supportsResume: true, // SessionManager.continueRecent / open
    supportsStreaming: true, // subscribe() event stream
    // MCP servers from Mcode's config (~/.mcode/.claude.json + enabled
    // project .mcp.json) ride the SDK's built-in MCP extension via
    // piMcpBridge — tools register as mcp__<server>__<tool> and run through
    // the same tool_call guard/approval pipeline as built-ins.
    supportsMcp: true,
    // The inline extension registers a native AskUserQuestion tool via
    // pi.registerTool; its execute bridges to ctx.requestUserInput. See
    // mcodeExtension.ts.
    supportsAskUserQuestion: true,
    // Declarative descriptors — the renderer's dynamic dropdowns read these.
    // Mirrors the Pi SDK's THINKING_LEVEL_OPTIONS exactly (off..max, seven
    // levels) — no "Auto/default" slot: when no level is passed the SDK falls
    // back to DEFAULT_THINKING_LEVEL ("medium"), so the concrete "medium"
    // entry IS the neutral choice, and composer coercion snaps legacy
    // "default" slots onto it (see coerceEffortValue in the renderer).
    thinkingLevels: [
      { value: "off", label: "Off", hint: "关闭思考" },
      { value: "minimal", label: "Minimal", hint: "极少思考" },
      { value: "low", label: "Low", hint: "快速" },
      { value: "medium", label: "Med", hint: "平衡" },
      { value: "high", label: "High", hint: "更多思考" },
      { value: "xhigh", label: "XHigh", hint: "深度思考" },
      { value: "max", label: "Max", hint: "最充分,最慢" },
    ],
    // Pi has no native permission modes — these are interpreted at runtime by
    // the extension's tool_call handler (shouldAutoApproveForPi).
    permissionModes: PI_PERMISSION_MODES,
    builtinModels: [], // MVP: models come from ~/.pi/agent/models.json discovery
    supportsCustomEndpoint: false, // Pi manages its own models.json
    // Conversation-level revision via the SDK's native append-only branch
    // primitive (branchWithSummary) — see reviseConversation below.
    supportsConversationRevision: true,
    supportsOrchestrationPlanning: true,
  };

  /**
   * Conversation-level revision, pi implementation: the SDK's own append-only
   * branch primitive. `branchWithSummary(branchPoint, "")` appends a
   * branch_summary entry parented at the branch point (persisting the leaf
   * move across processes — open() resolves the leaf as the file's LAST
   * entry) while the EMPTY summary contributes zero context messages, so the
   * next turn resumes with exactly the pre-target history. The branch point
   * is the target's predecessor ON THE CURRENT LEAF PATH (raw parentId can
   * point into an abandoned branch). Nothing is rewritten — the file only
   * grows (verified live against a real 11-turn session; see
   * lib/piSessionRevise.ts).
   */
  async reviseConversation(input: ProviderReviseInput): Promise<{ cleared?: boolean }> {
    const file = input.providerSessionId;
    if (!file) {
      input.log.info("pi revise: no session file bound, skipping branch surgery");
      return {};
    }
    const sdk = await loadPiSdk();
    let sm: ReturnType<(typeof sdk.SessionManager)["open"]>;
    try {
      sm = sdk.SessionManager.open(file);
    } catch (err) {
      // The bound session file is gone (moved/deleted): the next turn would
      // start fresh anyway — let the host's DB surgery proceed.
      input.log.warn(
        `pi revise: cannot open session file ${file} (${(err as Error).message}); provider context already lost`,
      );
      return {};
    }

    const entries = sm.getEntries() as unknown as PiEntryLike[];
    const guiIndex = input.guiUserRows.findIndex((r) => r.id === input.target.id);
    const targetEntryId =
      (guiIndex >= 0 ? alignPiPrompts(input.guiUserRows, entries).get(guiIndex) : undefined) ??
      positionalPiPrompt(input.guiUserRows.length, Math.max(guiIndex, 0), entries);
    if (!targetEntryId) {
      // Refuse rather than branch at a guessed point.
      throw new Error("cannot locate the message's entry in the pi session file");
    }

    // Resolve the branch point on the ACTIVE leaf path.
    const leafPath = sm.buildContextEntries() as unknown as PiEntryLike[];
    const branchPoint = piBranchPoint(leafPath, targetEntryId);
    sm.branchWithSummary(branchPoint, "");
    input.log.info(
      `pi revise: branched before entry ${targetEntryId} (branch point ${branchPoint ?? "<root>"})`,
    );
    // Even a first-message retract keeps the file + binding valid (the
    // branch point is the path root and appends continue from there), so no
    // `cleared` signal is ever needed on pi.
    return {};
  }

    async startTurn(req: StartTurnRequest, ctx: ProviderContext): Promise<TurnHandle> {
    const sdk = await loadPiSdk();
    const ac = new AbortController();

    // Resolve the resume target: the persisted pi session file (if any).
    // We reuse the generic provider-session-id slot (`claudeSessionId`) which
    // RuntimeManager passes as `resumeProviderSessionId`. For pi this value is
    // the session file path.
    let sessionManager;
    if (req.resumeProviderSessionId) {
      try {
        sessionManager = sdk.SessionManager.open(req.resumeProviderSessionId);
      } catch (err) {
        ctx.log.warn(`pi: failed to open session file ${req.resumeProviderSessionId}, starting fresh: ${(err as Error).message}`);
        sessionManager = sdk.SessionManager.create(req.cwd);
      }
    } else {
      sessionManager = sdk.SessionManager.create(req.cwd);
    }

    // Tools allowlist. We do NOT restrict tools by permission mode here.
    // Pi has no native permission-mode state machine (unlike Claude, whose SDK
    // exits plan mode and restores the tool set after ExitPlanMode approval).
    // The `tools` allowlist is fixed at session creation — if we gated write/
    // edit/bash out under plan mode, they'd STAY gated out after the user
    // approves the plan (the model would see "no edit/write tools available"
    // even though planMode.active is now false).
    //
    // Instead, ALL tools are always available. The extension's `tool_call`
    // handler enforces the plan-mode read-only gate dynamically via the
    // in-process `planMode.active` flag: while in plan mode, write/edit/bash
    // are blocked with a clear reason; after ExitPlanMode approval, the flag
    // flips and they pass through immediately. This is the only correct way
    // to handle the "plan mode → approve → execute" lifecycle on Pi.
    const tools = undefined; // all built-in + extension tools
    // guard): deny writes outside the project working directory, except in
    // bypassPermissions/dontAsk where the user opted out of all checks. WSL
    // paths are normalized in every mode. Enforced by the extension's
    // tool_call handler (see mcodeExtension.ts).
    const strict = !(req.permissionMode === "bypassPermissions" || req.permissionMode === "dontAsk");
    // Project isolation ("isolated" mode): reads confined to cwd as well —
    // enforced by the extension's tool_call read guard. Snapshotted per-turn
    // like `strict` for the same reason (UI mode flips land through an async
    // IPC round-trip that can't be trusted to arrive before the next
    // tool_call handler runs; one-turn lag matches the write guard).
    const isolated = req.permissionMode === "isolated";

    // Build a ModelRuntime that injects all configured API keys. Pi's
    // setRuntimeApiKey stores the key at the top of the auth priority chain
    // (above ~/.pi/agent/auth.json and env vars), so the user's GUI-configured
    // key is authoritative. Keys are decrypted from the safeStorage-backed
    // map on every turn (one-shot, never persisted in this process).
    const modelRuntime = await sdk.ModelRuntime.create();
    // Providers the user configured in ~/.pi/agent/models.json (settings
    // panel or hand-edited). This is the ONLY model surface Mcode exposes for
    // pi: the runtime also carries the SDK's builtin provider catalog
    // (anthropic/openai/…), whose auth can silently resolve from environment
    // variables — running on it would make an unconfigured model appear to
    // work (e.g. ANTHROPIC_API_KEY left by a Claude Code install).
    let publicProviders: Record<string, PiProviderPublic> = {};
    try {
      publicProviders = await PiModelsStore.listPublic();
      for (const [name, pub] of Object.entries(publicProviders)) {
        if (!pub.hasApiKey) continue;
        const key = PiModelsStore.resolveApiKey(name);
        if (key) {
          await modelRuntime.setRuntimeApiKey(name, key);
        }
      }
    } catch (err) {
      // Don't abort the turn on key-loading errors — the user may have an
      // env-var fallback. Log and proceed.
      ctx.log.warn(`pi: failed to load API keys (continuing without): ${(err as Error).message}`);
    }

    // Guard: a pi turn must run on a user-configured model. With no
    // providers in models.json there is nothing legitimate to run on — fail
    // the turn with a visible error instead of letting the SDK pick its
    // builtin default. The composer blocks earlier (resolveSendModel), but
    // other entry points (mobile RPC) can still reach here.
    if (Object.keys(publicProviders).length === 0) {
      ctx.log.error("pi: no providers configured in models.json, refusing to start turn");
      ctx.emit({
        type: "error",
        sessionId: req.sessionId,
        message: "Pi 未配置任何模型:请先在「设置 → 模型配置」中添加模型后再发送。",
        code: "PI_NO_MODEL",
      });
      ctx.emit({ type: "turn.done", sessionId: req.sessionId, reason: "error" });
      return {
        done: Promise.resolve(),
        interrupt: () => {},
        isRunning: () => false,
      };
    }

    // Resolve the model the user picked in the composer. Pi model ids are
    // "providerId/modelId" (see projectModel in ipc/piModels.ts); pi SDK's
    // createAgentSession takes a Model object, not a string, so we look it up
    // via the same runtime that already has the user's keys injected. Only
    // providers present in models.json are accepted — an id naming a builtin
    // provider (a stale pick from before the picker was filtered) falls back
    // to the first configured model below, never the builtin catalog.
    let resolvedModel: ReturnType<typeof modelRuntime.getModel> | undefined;
    if (req.model && req.model !== "default") {
      const slashIdx = req.model.indexOf("/");
      if (slashIdx > 0 && slashIdx < req.model.length - 1) {
        const providerName = req.model.slice(0, slashIdx);
        const modelId = req.model.slice(slashIdx + 1);
        if (!publicProviders[providerName]) {
          ctx.log.warn(
            `pi: model "${req.model}" names provider "${providerName}" not configured in models.json, falling back to the first configured model`,
          );
        } else {
          try {
            resolvedModel = modelRuntime.getModel(providerName, modelId);
            if (!resolvedModel) {
              ctx.log.warn(`pi: model "${req.model}" not found in runtime, falling back`);
            }
          } catch (err) {
            ctx.log.warn(`pi: failed to resolve model "${req.model}": ${(err as Error).message}`);
          }
        }
      }
    }
    // Fallback (unset/"default"/stale id/unknown model): the first configured
    // provider's first model — mirrors the composer's resolveSendModel
    // ("auto" = first configured model) and guarantees the turn never rides
    // the SDK's builtin default.
    if (!resolvedModel) {
      for (const [name, pub] of Object.entries(publicProviders)) {
        const first = (pub.models ?? []).find((m) => m.id?.trim());
        if (!first) continue;
        try {
          const candidate = modelRuntime.getModel(name, first.id);
          if (candidate) {
            ctx.log.info(`pi: falling back to first configured model "${name}/${first.id}"`);
            resolvedModel = candidate;
            break;
          }
        } catch {
          // Provider failed to compose in the runtime — try the next one.
        }
      }
    }

    // Build the inline Mcode extension — bridges host approval,
    // AskUserQuestion, system-prompt injection, and the strict in-project
    // path/command guard into the Pi agent via the SDK's extension API. See
    // mcodeExtension.ts for why an extension (vs the old customTools wrapping)
    // is the right vehicle: the `tool_call` event covers ALL tools, and
    // `block:true`+`reason` is the Pi equivalent of Claude's canUseTool deny.
    // Browser tools honor the MCP panel's built-in server switch (same gate
    // as the Claude provider's options.mcpServers injection) — read per-turn,
    // so flipping it lands on the next message.
    const desktopMcp = await prepareDesktopMcpForSession({
      sessionId: req.sessionId,
      providerId: this.id,
      cwd: req.cwd,
      getPermissionMode: () => ctx.getPermissionMode?.() ?? req.permissionMode,
      getTurnNumber: () => req.turnNumber,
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
    });
    const [mcpManagement, customPrompt, piMcpConfig, orchPlanNudge] = await Promise.all([
      getMcpManagement(),
      getCustomPromptSetting(),
      // Mcode's MCP servers (user + enabled project ones) for the SDK's MCP
      // extension — collected off the critical path's serial reads, same
      // batch as the Claude provider's per-turn reads. Zero servers is the
      // common case: the extension still loads, it just connects nothing.
      collectPiMcpConfig(
        req.cwd,
        desktopMcp ? [{ name: DESKTOP_MCP_SERVER, url: desktopMcp.url }] : undefined,
      ),
      req.orchestration
        ? buildOrchPlanNudge(req.sessionId, ORCH_PLAN_TOOL_NAME).catch((err) => {
            ctx.log.warn(`pi: orchestration planner nudge unavailable: ${(err as Error).message}`);
            return "";
          })
        : Promise.resolve(""),
    ]);
    // Managed runtimes older than 1.0.2 (0.8x installs predating the SDK
    // bump) don't export createMcpExtension — the loader still serves them
    // when they import cleanly. Degrade to an MCP-less turn instead of
    // dying with "createExtension is not a function"; the user upgrades the
    // runtime in Settings → Agent to get MCP back.
    const mcpSupported = typeof sdk.createMcpExtension === "function";
    const mcpFactory = mcpSupported
      ? buildPiMcpExtension(sdk.createMcpExtension, piMcpConfig)
      : null;
    if (!mcpSupported) {
      ctx.log.warn(
        "pi: runtime has no MCP extension API (pre-1.0.2 install?) — MCP servers disabled for this turn; upgrade the Pi runtime in Settings → Agent",
      );
    }
    const skillAllowNames = req.skills && req.skills.length > 0 ? req.skills : undefined;
    const mcodeExtension = createMcodeExtension({
      ctx,
      cwd: req.cwd,
      strict,
      isolated,
      sessionId: req.sessionId,
      projectPath: resolveSessionProjectRoot(req.sessionId, req.cwd),
      turnNumber: req.turnNumber,
      browserToolsEnabled: !mcpManagement.browserDisabled,
      customPrompt,
      orchestrationPlanning: Boolean(req.orchestration),
      orchPlanNudge: orchPlanNudge || null,
      // In-process subagents: child sessions reuse this turn's model runtime
      // and model, get their own loader (mcp + their own guard extension)
      // built here, and die with the turn's abort signal.
      allowSubagents: true,
      modelRuntime,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      thinkingLevel: req.effort && req.effort !== "default" ? (req.effort as "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") : undefined,
      abortSignal: ac.signal,
      skillLoaderFactory: async (childExtension) =>
        buildPiSkillLoader({
          sdk,
          cwd: req.cwd,
          allowNames: skillAllowNames,
          extraSkillPaths: await getEnabledPluginSkillRoots(),
          extensionFactories: [...(mcpFactory ? [mcpFactory] : []), childExtension],
        }),
    });
    if (piMcpConfig.errors.length > 0) {
      for (const e of piMcpConfig.errors) ctx.log.warn(`pi mcp: ${e}`);
    }

    // Bridge Mcode's skill roots + `/name` trigger into Pi's skill model, and
    // inject the inline extension via the loader's `extensionFactories`. Pi's
    // DefaultResourceLoader otherwise scans only ~/.pi/agent/skills + <cwd>/.pi
    // /skills (CONFIG_DIR_NAME=".pi"), which never overlap with Mcode's
    // ~/.mcode/skills + <cwd>/.claude/skills — so skills silently no-op. The
    // loader also narrows the discovered set to `req.skills` (Claude's allowlist
    // analogue, since Pi has no `Options.skills` equivalent). See
    // piSkillBridge.ts for the full rationale.
    const skillLoader = await buildPiSkillLoader({
      sdk,
      cwd: req.cwd,
      allowNames: skillAllowNames,
      // Skills of ENABLED plugins (settings → Plugins) ride the same
      // additionalSkillPaths channel; Pi has no plugin concept of its own.
      extraSkillPaths: await getEnabledPluginSkillRoots(),
      // MCP extension first (connects servers + registers mcp__* tools),
      // mcode second (approval guard covers BOTH — tool_call fires for all
      // tools regardless of which extension registered them).
      extensionFactories: [...(mcpFactory ? [mcpFactory] : []), mcodeExtension],
    });

    // customTools override built-ins by name in AgentSession's definition
    // registry. Only the win32 read override remains — skills legitimately
    // reference files outside the project (under ~/.mcode/skills), and the
    // model rewrites the injected Windows paths to /mnt/c/... which the SDK's
    // read tool can't resolve. The override is read-only so it carries no
    // in-project containment check — only the WSL translation.
    // The write/edit/bash guards moved to the extension's tool_call handler.
    //
    // Win32 bash override: the SDK's own shell resolution (settings shellPath
    // → %ProgramFiles%\Git → `where bash.exe`) can silently land on WSL's
    // C:\Windows\System32\bash.exe, which cannot resolve ANY Windows path —
    // the cause of the Pi provider's ~16% bash failure rate (DB-logged
    // `ls: cannot access 'D:/workspace/lfl/'` on paths that exist). Steering
    // the Bash tool to a real Git Bash fixes every dialect at once: MSYS
    // converts `/d/...` and `D:/...` natively, and the extension's command
    // normalizer rewrites the remaining `/mnt/d/...` to `D:/...`. Only applied
    // when resolveGitBash() finds one — otherwise the SDK default stands.
    const gitBash = process.platform === "win32" ? resolveGitBash() : null;
    // Shell resolution parity with the session's own default toolset —
    // agent-session.js builds the built-in bash with the pi settings'
    // shellPath + shellCommandPrefix, so the override below reads the same
    // two values. win32 keeps the git-bash steering on top (comment above);
    // on other platforms the override reproduces the default exactly, adding
    // only the tracker wrapper.
    let settingsShellPath: string | undefined;
    let settingsCommandPrefix: string | undefined;
    try {
      const settings = sdk.SettingsManager.create(req.cwd);
      settingsShellPath = settings.getShellPath();
      settingsCommandPrefix = settings.getShellCommandPrefix();
    } catch {
      // Unreadable pi settings → fall back to the SDK's own resolution.
    }
    const bashShellPath = process.platform === "win32" ? (gitBash ?? settingsShellPath) : settingsShellPath;

    // Bash-task tracker: wraps the local bash operations so every command the
    // model runs mirrors into the「运行命令」panel (same bash-tasks.update
    // channel the Claude adapter uses) with LIVE output and a per-command
    // stop. See piBashTracker.ts for the design.
    const bashTracker = createPiBashTracker(req.sessionId, (e) => ctx.emit(e));
    const bashOperations = bashTracker.wrapOperations(
      sdk.createLocalBashOperations(bashShellPath ? { shellPath: bashShellPath } : {}),
    );
    // Widened to `any` like `createMntNormalizingReadTool` — the SDK's concrete
    // renderCall is contravariant in its args, so it doesn't structurally
    // satisfy the fully-generic ToolDefinition. The bash def keeps its own
    // schema (validated args unchanged); only the array slot is widened.
    const customTools: import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>[] = [
      ...(process.platform === "win32" ? [createMntNormalizingReadTool(sdk, req.cwd)] : []),
      sdk.createBashToolDefinition(req.cwd, {
        ...(bashShellPath ? { shellPath: bashShellPath } : {}),
        ...(settingsCommandPrefix ? { commandPrefix: settingsCommandPrefix } : {}),
        operations: bashOperations,
      }) as import("@earendil-works/pi-coding-agent").ToolDefinition<any, any, any>,
    ];

    const { session } = await sdk.createAgentSession({
      cwd: req.cwd,
      thinkingLevel: req.effort && req.effort !== "default" ? (req.effort as "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") : undefined,
      tools,
      customTools,
      sessionManager,
      modelRuntime,
      // Custom loader: SDK skips its own default construction AND does not call
      // reload() on ours (we already reloaded in buildPiSkillLoader). The
      // loader also carries the Windows path system-prompt hint (win32 only).
      resourceLoader: skillLoader,
      ...(resolvedModel ? { model: resolvedModel } : {}),
    });

    // Dispatch session_start — pi only fires it from session.bindExtensions(),
    // which is the CLI mode hosts' (print/interactive/rpc) job; an SDK
    // embedder must do it itself. Without this the built-in MCP extension
    // never loads its config or connects servers (extension FACTORIES run at
    // getExtensions(), but everything session-scoped waits for
    // session_start). The mcode extension itself only uses tool_call /
    // before_agent_start / registerTool, which is why it worked without this.
    await session.bindExtensions({
      mode: "print",
      uiContext: buildHeadlessExtensionUi((message) => ctx.log.info(`pi ext-ui: ${message}`)),
      onError: (err) => ctx.log.warn(`pi extension error (${err.extensionPath}): ${String(err.error)}`),
    });

    // User-attached images vs. the model's declared input capabilities.
    // models.json custom models default to text-only input (`input ?? ["text"]`
    // in the SDK's provider-composer), and pi-ai's transformMessages then swaps
    // every user image for the "(image omitted: model does not support images)"
    // placeholder BEFORE the request leaves the process — the model answers
    // "没有附带图片" and the user can't tell why. The user attaching an image IS
    // the capability declaration for this turn: patch the per-turn model object
    // (freshly composed each turn by ModelRuntime.create, never frozen) so the
    // images reach the wire. An endpoint without vision then returns a real API
    // error the user can act on, instead of a silently degraded text-only turn.
    if (req.images && req.images.length > 0 && session.model && !(session.model.input ?? []).includes("image")) {
      session.model.input = [...(session.model.input ?? []), "image"];
      ctx.log.info(
        `pi: model "${session.model.id}" declared text-only input; patched to include "image" for this turn (user attached ${req.images.length} image(s))`,
      );
    }

    // Rewrite a leading `/name` (composer pill serialization) to Pi's
    // `/skill:name` trigger for names the loader actually resolved, so Pi's
    // `_expandSkillCommand` (which only recognizes the `/skill:` prefix)
    // expands the skill body instead of shipping the literal `/name` to the
    // LLM. Names are the allowlist-filtered set, matching what Pi's internal
    // `find(s => s.name === skillName)` will search.
    const knownSkillNames = new Set(skillLoader.getSkills().skills.map((s) => s.name));
    const promptText = rewriteSkillPrefix(req.prompt, knownSkillNames);

    // Register the pi session id with the host so it can be persisted and
    // resumed next turn.
    ctx.onProviderSessionId?.(session.sessionFile ?? session.sessionId);

    // Snapshot provider for the turn-end token-usage emit. Reads the SDK's
    // already-normalized context-usage + cumulative session stats and maps them
    // onto our provider-neutral ContextSnapshot. The adapter calls this at
    // agent_end (BEFORE turn.done) so the runtime appends a usage-history
    // record. `session.model` carries the resolved model id (provider/model);
    // getSessionStats / getContextUsage never throw on a healthy session, but
    // the adapter still guards against a thrown read.
    const modelId = session.model?.id ?? req.model;
    const provideTokenSnapshot = () => {
      let ctxUsage, stats;
      try {
        ctxUsage = session.getContextUsage();
        stats = session.getSessionStats();
      } catch {
        // Session torn down / mid-dispose — nothing to report this turn.
        return undefined;
      }
      return buildPiTokenSnapshot(ctxUsage, stats, modelId);
    };

    // Per-session file snapshot for the "本轮修改" card + 撤销本轮 (rewind) —
    // shared with the Claude provider via the snapshot registry. The
    // extension's tool_call handler records pre-turn content (recordPre);
    // flushFinal() below freezes it into a `turn.files` event at turn end.
    // RuntimeManager clears it at the start of every sendTurn (provider-
    // agnostic), so consecutive turns never leak into each other's snapshot.
    const snapshot = getFileSnapshot(req.sessionId);

    const adapter = new PiMessageAdapter(ctx, req.sessionId, provideTokenSnapshot, snapshot);
    const unsubscribe = session.subscribe((event) => {
      adapter.dispatch(event);
    });

    let finished = false;
    const done = (async () => {
      try {
        // session.prompt resolves when the agent finishes processing the
        // prompt (including retries). Streaming events arrive via subscribe.
        // `promptText` carries the `/skill:name`-rewritten leading token so Pi
        // expands an embedded skill pill (see rewriteSkillPrefix above).
        const images = req.images;
        if (images && images.length > 0) {
          // User-attached images ride the message's content array as base64
          // ImageContent parts (Pi maps `data` straight onto Anthropic's
          // base64 source). sendUserMessage triggers the same single turn as
          // prompt(). Image-only turns omit the text part entirely.
          const parts = [
            ...(promptText.trim() ? [{ type: "text" as const, text: promptText }] : []),
            ...images.map((img) => ({
              type: "image" as const,
              data: img.data,
              mimeType: img.mimeType,
            })),
          ];
          await session.sendUserMessage(parts);
        } else {
          await session.prompt(promptText);
        }
        // End-of-turn finalization: freeze the file snapshot and emit
        // `turn.files` (the "本轮修改" card). agent_end has already emitted
        // turn.done inside the subscribe stream; turn.files arriving after it
        // is expected — the renderer's turn.files handler is written for that
        // ordering (same shape as Claude's flushFinal).
        await adapter.flushFinal();
      } catch (err) {
        // A user-initiated abort makes prompt() reject.
        if (ac.signal.aborted) {
          // Still run the end-of-turn finalization so partially-written files
          // surface on the "本轮修改" card and can be rewound — mirrors
          // ClaudeAgentSdkProvider's abort path, which also calls flushFinal.
          await adapter.flushFinal();
          ctx.emit({
            type: "turn.done",
            sessionId: req.sessionId,
            reason: "interrupted",
          });
        } else {
          ctx.log.error(`pi SDK error: ${(err as Error).message}`);
          ctx.emit({
            type: "error",
            sessionId: req.sessionId,
            message: (err as Error).message,
            code: "PI_SDK_ERROR",
          });
          // Still run the end-of-turn finalization so partially-written files
          // surface on the "本轮修改" card and can be rewound — an external
          // failure (SDK crash / transport break) doesn't undo the writes
          // that already landed, so the user must still see them. Mirrors
          // the abort path above and ClaudeAgentSdkProvider's error path.
          await adapter.flushFinal();
          ctx.emit({
            type: "turn.done",
            sessionId: req.sessionId,
            reason: "error",
          });
        }
      } finally {
        unsubscribe();
        session.dispose();
        desktopMcp?.dispose();
        // Settle any bash task the session teardown orphaned (turn ended with
        // an exec still in flight) and flush the roster once more.
        bashTracker.dispose();
        finished = true;
      }
    })();

    return {
      done,
      interrupt: async () => {
        ac.abort();
        try {
          await session.abort();
        } catch {
          /* ignore */
        }
      },
      isRunning: () => !finished && !ac.signal.aborted,
      // Per-command stop (「运行命令」panel): abort one tracked bash exec
      // without interrupting the turn — the agent loop continues with the
      // aborted command's error result, mirroring Claude's stop_task.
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
      const sdk = await loadPiSdk();
      // A minimal in-memory session creation probes whether the SDK can boot
      // with the current cwd and discover models. We don't send a prompt —
      // just verify the factory works.
      const { session } = await sdk.createAgentSession({
        sessionManager: sdk.SessionManager.inMemory(),
      });
      session.dispose();
      return { ok: true, version: (sdk as { VERSION?: string }).VERSION };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }
}
