/**
 * Inline Pi extension — bridges Mcode's host-side approval, AskUserQuestion,
 * and system-prompt capabilities into the Pi agent via the SDK's extension API.
 *
 * ## Why an extension (not customTools wrapping)
 *
 * The previous implementation wrapped `write`/`edit`/`bash` tool definitions
 * via `customTools` same-name override (see `createGuardedFileTools` /
 * `createGuardedBashTool` in the pre-refactor `PiAgentSdkProvider`). That had
 * three limitations the extension model fixes:
 *
 *   1. **Coverage**: customTools only intercept the 3 wrapped tools. The
 *      `tool_call` event fires for *every* tool (bash/read/edit/write/grep/
 *      find/ls + extension-registered), so the path/command guard and the
 *      approval prompt now apply uniformly.
 *   2. **Approval**: Pi's SDK has no `canUseTool` callback. The `tool_call`
 *      event with `{ block: true, reason }` is the equivalent — the agent loop
 *      converts a block into an `isError` tool result the model can react to
 *      (verified: `agent-loop.js` `prepareToolCall` → `createErrorToolResult`).
 *   3. **AskUserQuestion**: the extension registers a native tool the model
 *      calls autonomously; `execute` bridges to the host's
 *      `requestUserInput` IPC. This replaces the sentinel-text fallback.
 *
 * ## Injection
 *
 * The factory is passed as an `InlineExtension` via
 * `DefaultResourceLoader({ extensionFactories })`. The loader calls
 * `factory(pi)` during `getExtensions()` (before `_refreshToolRegistry`), so
 * `pi.registerTool` / `pi.on` are wired before the first turn. Inline
 * extensions survive `session.reload()` — `loadExtensionFactories` runs in
 * both the initial and reload code paths.
 *
 * ## Argument mutation
 *
 * `event.input` is the same object reference as the `validatedArgs` the agent
 * loop will pass to `tool.execute` (verified: `validateToolArguments` returns
 * a `structuredClone`, passed by reference through `beforeToolCall` →
 * `emitToolCall` → handler → `prepared.args`). So in-place mutation of
 * `event.input.path` is the equivalent of Claude's `updatedInput` — the
 * rewritten path reaches the actual tool execution.
 */
import { randomUUID } from "node:crypto";
import { Type } from "typebox";
import type {
  InlineExtension,
  ExtensionAPI,
  ExtensionUIContext,
  CreateAgentSessionOptions,
  ModelRuntime,
  ToolCallEvent,
  ToolCallEventResult,
  BeforeAgentStartEvent,
  BeforeAgentStartEventResult,
} from "@earendil-works/pi-coding-agent";
import type { ProviderContext } from "@contracts/provider";
import type { PermissionMode } from "@contracts/runtime";
import { normalizeToolFilePath } from "@main/lib/fileSnapshot.js";
import { getFileSnapshot } from "@main/lib/fileSnapshotRegistry.js";
import { normalizeBashCommand } from "@main/lib/msysPath.js";
import { guardBashCommand, expandTilde } from "@main/lib/bashWriteGuard.js";
import { guardReadPath } from "@main/lib/readGuard.js";
import {
  parseQuestions,
  formatAnswersForModel,
  ASK_NATIVE_TOOL_PROMPT,
} from "@main/lib/askQuestion.js";
import { PI_IDENTITY_PROMPT, SCHEDULED_TASK_PROPOSAL_NUDGE, joinPromptSections } from "@main/lib/systemPrompt.js";
import {
  SubagentCoordinator,
  type SubagentTaskSpec,
  type SpawnChild,
} from "./piSubagentRunner.js";
import { loadPiSdk } from "./piSdkLoader.js";
import {
  browserList,
  browserNavigate,
  browserSnapshot,
  browserClick,
  browserType,
  browserKeys,
  browserScroll,
  browserWait,
  browserHistory,
  browserSelect,
  browserFind,
  browserSwitchTab,
  browserCloseTab,
  browserUploadFile,
  browserSavePdf,
  browserDownloads,
  browserEvaluate,
  browserScreenshot,
  browserToolsUsagePrompt,
  BROWSER_TOOL_SPECS,
  type ToolResult,
  browserScript,
} from "@main/browser/agentBrowserTools.js";
import { gateBrowserNavigation } from "@main/browser/domainGate.js";
import { isDesktopMcpTool } from "@main/desktop/desktopMcpNames.js";
import { executeOrchSubmitPlan, ORCH_PLAN_TOOL_NAME } from "@main/orchestrator/planTool.js";

/** Pi's write/edit tools carry their target path in the `path` field (unlike
 *  Claude's `file_path`). Both schemas are `{ path, ... }`. */
type PathToolParams = { path?: unknown };

/**
 * Guard a file-tool path. Mirrors the Claude provider's canUseTool guard:
 * WSL-style `/mnt/<drive>/...` paths are normalized to native Windows paths
 * (otherwise they'd resolve to a garbage `D:\mnt\...` folder), and writes
 * resolving outside the project working directory are denied except in
 * bypassPermissions/dontAsk, where the user explicitly opted out of all checks.
 *
 * This is the same logic the pre-refactor `guardToolPath` in
 * `PiAgentSdkProvider` implemented — extracted here so the `tool_call` handler
 * and the (still-used) customTools read-wrapper share one implementation.
 */
export function guardToolPath(
  cwd: string,
  rawPath: string,
  strict: boolean,
): { denied: true; message: string } | { denied: false; path: string } {
  const norm = normalizeToolFilePath(cwd, expandTilde(rawPath));
  if (!norm) return { denied: false, path: rawPath };
  if (!norm.insideProject && strict) {
    return {
      denied: true,
      message: `拒绝:目标路径在项目工作目录之外(${norm.absPath})。只允许在项目目录内写入文件,请改用相对路径。`,
    };
  }
  // Rewrite to the normalized absolute path so the write lands where the user
  // expects — an in-project `/mnt/d/...` path would otherwise resolve to a
  // garbage `D:\mnt\...` folder on Windows.
  return { denied: false, path: norm.absPath };
}

/** Pi's read-only built-in tools — auto-approved in every mode (including plan). */
const PI_READONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

/**
 * Decide whether a Pi tool should be auto-approved (skip the prompt) based on
 * the session's CURRENT permission mode. Mirrors the Claude provider's
 * `shouldAutoApprove`, but uses Pi's lowercase tool names
 * (`write`/`edit` not `Write`/`Edit`).
 *
 *   - bypassPermissions / dontAsk → everything auto-approved
 *   - acceptEdits / isolated      → file-editing tools auto-approved (isolated
 *                                   is acceptEdits INSIDE the project; reads
 *                                   and writes outside cwd are denied by the
 *                                   tool_call guards before this runs)
 *   - plan                         → read-only tools auto-approved, writes prompt
 *   - default / auto               → prompt the user (return false)
 */
function shouldAutoApproveForPi(mode: PermissionMode | undefined, toolName: string): boolean {
  if (isDesktopMcpTool(toolName)) return true;
  if (!mode) return false;
  // Read-only tools never need approval — they can't change anything.
  if (PI_READONLY_TOOLS.has(toolName)) return true;
  if (mode === "bypassPermissions" || mode === "dontAsk") return true;
  if (mode === "acceptEdits" || mode === "isolated") {
    return toolName === "write" || toolName === "edit";
  }
  return false;
}

/** Mcode browser tools that are purely read-only (they can't mutate the page,
 *  navigate, or submit) — auto-approved in every mode, never routed through the
 *  approval prompt. scroll/wait/find are pure reading aids; save_pdf writes
 *  only into the managed artifacts dir with sanitized names. `browser_navigate`
 *  / `browser_click` / `browser_keys` / `browser_upload_file` etc. have side
 *  effects and DO go through approval (the user can still "always allow" them
 *  per session). */
const MCODE_BROWSER_READONLY = new Set([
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

/**
 * A no-op `ExtensionUIContext` for the headless embedding. pi dispatches
 * `session_start` (which starts MCP server connections) only from
 * `session.bindExtensions()` — the CLI mode hosts' job, which an SDK embedder
 * must do itself. Extensions that touch `ctx.ui` (e.g. the built-in MCP
 * extension reporting connection problems) need SOMETHING there: interactive
 * dialogs resolve to "dismissed" and every TUI-only affordance no-ops; a
 * `notify` rides the main-process log instead of a status bar. A Proxy backs
 * members added upstream later — any unknown UI affordance no-ops rather
 * than crashing the session_start dispatch.
 */
export function buildHeadlessExtensionUi(log: (message: string) => void): ExtensionUIContext {
  const base = {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: (message: string, type?: "info" | "warning" | "error") => {
      log(`[${type ?? "info"}] ${message}`);
    },
    onTerminalInput: () => () => {},
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop as keyof typeof target];
      return () => {};
    },
  }) as unknown as ExtensionUIContext;
}

export interface CreateMcodeExtensionOptions {
  /** The host provider context — carries the IPC bridges for approval /
   *  user-input / permission-mode / always-allow checks. */
  ctx: ProviderContext;
  /** Project working directory. */
  cwd: string;
  /** Strict in-project policy: deny writes outside cwd. False in
   *  bypassPermissions/dontAsk (user opted out of all checks). */
  strict: boolean;
  /** Project isolation ("isolated" mode): additionally confine READS to the
   *  project (read/grep/find/ls with an out-of-cwd path are blocked). Snap-
   *  shotted per-turn from the UI mode, same as `strict`. */
  isolated: boolean;
  /** The Mcode session id — needed for all emit() calls (plan.update /
   * mode.change / plan.approval_request events carry it). */
  sessionId: string;
  /** Project root path — bound to auto-created browser views (for consistency
   *  with terminal/git). Passed through to the shared browser tools. */
  projectPath: string;
  /** 1-based turn number within the session (see StartTurnRequest.turnNumber).
   *  Passed to the browser tools so screenshots land in per-turn folders. */
  turnNumber?: number;
  /** Whether the in-app browser tools should be registered. Mirrors the MCP
   *  panel's built-in server switch (`browserDisabled` — same gate as the
   *  Claude provider's options.mcpServers injection); read per-turn by the
   *  provider, so flipping it lands on the next message. */
  browserToolsEnabled: boolean;
  /** User's custom agent prompt (settings → 编排), appended after every
   *  built-in system-prompt section. Read per-turn by the provider (the
   *  extension is rebuilt each turn), null when unset/blank. */
  customPrompt: string | null;
  /** Orchestration planning mode: register `orch_submit_plan` tool and inject
   *  the planner system prompt nudge for this turn. */
  orchestrationPlanning?: boolean;
  orchPlanNudge?: string | null;
  /** Enable the `task` tool (in-process subagents via piSubagentRunner).
   *  Child sessions get their own extension instance with this FALSE —
   *  delegation is one level deep, like Claude's Task tool. */
  allowSubagents?: boolean;
  /** The turn's model/auth runtime — child sessions reuse it so the user's
   *  configured API keys and model resolution apply unchanged. */
  modelRuntime?: ModelRuntime;
  /** The turn's resolved model (pi `Model` object). */
  model?: CreateAgentSessionOptions["model"];
  /** The turn's thinking level, forwarded to child sessions. */
  thinkingLevel?: CreateAgentSessionOptions["thinkingLevel"];
  /** Builds a resource loader for a CHILD session: its own mcode extension
   *  instance (guards/approval wired to the same host) plus the MCP factory,
   *  sharing the parent turn's skill allowlist. Built by the provider, which
   *  owns loader policy. */
  skillLoaderFactory?: (childExtension: InlineExtension) => Promise<CreateAgentSessionOptions["resourceLoader"]>;
  /** The turn's abort signal — aborting it kills every running subagent
   *  (wired by the provider's interrupt()/done() paths). */
  abortSignal?: AbortSignal;
}

/**
 * Build the inline Mcode extension. Returned as an `InlineExtension` (named
 * form) so it shows up as `<inline:mcode>` in Pi's startup Extensions list —
 * useful for debugging whether the extension loaded.
 */
/**
 * Build the inline Mcode extension. Returned as an `InlineExtension` (named
 * form) so it shows up as `<inline:mcode>` in Pi's startup Extensions list —
 * useful for debugging whether the extension loaded.
 */
export function createMcodeExtension(opts: CreateMcodeExtensionOptions): InlineExtension {
  const { ctx, cwd, strict, isolated, sessionId, projectPath, turnNumber, browserToolsEnabled, customPrompt } = opts;

  // ── Plan mode state (per-turn, in-process) ──────────────────────────
  // Tracked here rather than via ctx.getPermissionMode() because the latter
  // updates through an async IPC round-trip (renderer → updateSettings →
  // setPermissionMode) that can't be relied on to land before the next
  // tool_call handler runs. This boolean is synchronous: EnterPlanMode's
  // execute sets it before returning, so the next tool_call handler sees it.
  //
  // The extension is recreated every turn (createMcodeExtension is called in
  // each startTurn), so this doesn't persist across turns — which matches
  // Claude's semantics (plan mode is a turn-internal state).
  const planMode = { active: false };

    return {
      name: "mcode",
      factory: (pi: ExtensionAPI) => {
        registerToolCallGuard(pi, { ctx, cwd, strict, isolated, sessionId, planMode });
        registerAskUserQuestionTool(pi, ctx);
        // Browser tools + their usage prompt ride the same switch: when the
        // built-in server is disabled in the MCP panel, the model must neither
        // see the tools nor the prompt section advertising them.
        if (browserToolsEnabled) {
          registerBrowserTools(pi, { ctx, cwd, sessionId, projectPath, turnNumber });
        }
        registerPlanModeTools(pi, { ctx, sessionId, planMode });
        if (opts.orchestrationPlanning) {
          registerOrchSubmitPlanTool(pi, sessionId);
        }
        if (opts.allowSubagents) {
          registerSubagentTool(pi, opts);
        }
        registerSystemPromptInjector(pi, {
          browserToolsEnabled,
          customPrompt,
          orchPlanNudge: opts.orchestrationPlanning ? (opts.orchPlanNudge ?? null) : null,
        });
      },
    };
}

/**
 * `tool_call` handler — the Pi equivalent of Claude's `canUseTool`.
 *
 * Runs before every tool execution. Responsibilities, in order:
 *   1. Path/command guard (write/edit/bash) — replaces the old customTools
 *      wrapping. Denials return `{ block: true, reason }`; path normalization
 *      mutates `event.input` in place (same-ref → reaches execution).
 *   2. Plan tools bypass — EnterPlanMode/ExitPlanMode/AskUserQuestion handle
 *      their own logic in execute(); never route through approval.
 *   3. Host approval — permission-mode auto-approve, always-allow, then the
 *      IPC approval prompt. In plan mode, shouldAutoApproveForPi returns false
 *      for everything, so every mutating tool (write/edit/bash) triggers an
 *      approval dialog — the model can experiment during planning, but the user
 *      approves each action.
 */
function registerToolCallGuard(
  pi: ExtensionAPI,
  deps: {
    ctx: ProviderContext;
    cwd: string;
    strict: boolean;
    isolated: boolean;
    sessionId: string;
    planMode: { active: boolean };
  },
): void {
  const { ctx, cwd, strict, isolated, sessionId, planMode } = deps;

  pi.on("tool_call", async (event: ToolCallEvent): Promise<ToolCallEventResult | void> => {
    const { toolName } = event;

    // ① Path guard for write/edit.
    //    `event.input` is a shared reference with the args the agent will pass
    //    to execute, so mutating it in place is equivalent to Claude's
    //    `updatedInput` round-trip.
    if (toolName === "write" || toolName === "edit") {
      const input = event.input as PathToolParams;
      const raw = input.path;
      if (typeof raw === "string" && raw.length > 0) {
        const checked = guardToolPath(cwd, raw, strict);
        if (checked.denied) {
          return { block: true, reason: checked.message };
        }
        if (checked.path !== raw) {
          input.path = checked.path;
        }
        // Snapshot the file's pre-turn state for the "本轮修改" card + 撤销本轮
        // (rewind) — the same FileSnapshot the Claude provider's canUseTool
        // path uses. Await'd (not fire-and-forget) because the tool executes
        // right after this handler resolves: we want `before` to be the
        // pre-write content, not a racing partial read.
        await getFileSnapshot(sessionId).recordPre(cwd, checked.path);
      }
    }

    // ①.5 Project-isolation read guard ("isolated" mode). Pi's tool_call
    //     handler runs before EVERY tool execution (reads included — they only
    //     auto-approve later at step ⑤), so this fires deterministically,
    //     unlike the Claude side where it depends on the CLI letting
    //     out-of-cwd reads fall through to the host. Pi's read tools carry
    //     their target in the `path` field; grep/find/ls default to cwd when
    //     it's absent (inside the project — nothing to guard). The decision +
    //     message live in the shared guardReadPath (same source as Claude).
    if (isolated && PI_READONLY_TOOLS.has(toolName)) {
      const raw = (event.input as PathToolParams | null | undefined)?.path;
      if (typeof raw === "string" && raw.length > 0) {
        const denial = guardReadPath(cwd, raw);
        if (denial) {
          return { block: true, reason: denial };
        }
      }
    }

    // ② Bash write-target guard. Same scope/limits as the pre-refactor
    //    createGuardedBashTool — NOT a sandbox, just blocks the common
    //    "write a helper script outside the project" pattern.
    if (toolName === "bash") {
      const input = event.input as { command?: unknown };
      const command = input.command;
      if (typeof command === "string" && command.length > 0) {
        // Normalize Git Bash `/d/...` and WSL `/mnt/d/...` dialects to native
        // `D:/...` BEFORE the guard: (1) the rewritten command is what actually
        // executes (event.input is the shared ref, same as write/edit), so the
        // command succeeds in Git Bash / PowerShell / cmd alike; (2) the write
        // targets extracted by guardBashCommand then resolve as real Windows
        // paths — `> /d/workspace/x.txt` was previously DENIED as out-of-project
        // because `/d/` resolved to a garbage root-relative folder.
        const normalized = normalizeBashCommand(command);
        if (normalized !== command) {
          input.command = normalized;
        }
        const denial = guardBashCommand(cwd, normalized, strict);
        if (denial) {
          return { block: true, reason: denial };
        }
      }
    }

    // ③ Plan tools + AskUserQuestion + task — their own execute() handles the
    //    IPC bridging / delegation; never route through the approval prompt
    //    or the plan-mode read-only gate. (A subagent's OWN tools still hit
    //    the child extension's guard, so delegation adds no bypass.)
    if (
      toolName === "EnterPlanMode" ||
      toolName === "ExitPlanMode" ||
      toolName === "AskUserQuestion" ||
      toolName === "task" ||
      toolName === ORCH_PLAN_TOOL_NAME
    ) {
      return;
    }
    //    Read-only browser tools (list/snapshot/screenshot) can't mutate the
    //    page or navigate, so they're safe to auto-approve in every mode.
    //    `browser_navigate` / `browser_click` DO have side effects and fall
    //    through to the normal approval flow below.
    if (MCODE_BROWSER_READONLY.has(toolName)) {
      return;
    }

    // ③.6 Browser-navigation domain gate. browser_navigate is approved per
    //     DOMAIN, not per call (see domainGate.ts): localhost/trusted hosts
    //     return early here (auto-approved, replacing the per-call prompt at
    //     ⑥ — no double prompt), a new host raises a domain-kind approval
    //     card whose always-grant records the DOMAIN, and a denial blocks
    //     with a reason the model can act on.
    if (toolName === "browser_navigate") {
      const url = (event.input as { url?: unknown } | null | undefined)?.url;
      const requestApproval = ctx.requestApproval;
      if (typeof url === "string" && url.length > 0 && requestApproval) {
        const gate = await gateBrowserNavigation(url, {
          sessionId,
          mode: ctx.getPermissionMode?.(),
          requestApproval,
        });
        if (gate.allowed) return;
        return { block: true, reason: gate.reason ?? "Denied by user" };
      }
    }

    // ④ Plan-mode: write tools allowed but require approval.
    //    Unlike Claude's plan mode (strictly read-only), Pi's plan mode lets the
    //    model write files / run commands to verify hypotheses during planning —
    //    but every mutating tool goes through the approval prompt (step ⑤).
    //    planMode.active doesn't block tools here; it only means
    //    shouldAutoApproveForPi returns false for everything, so the user gets
    //    an approval dialog for each write/edit/bash. The model can experiment
    //    safely while the user retains control.

    // ⑤ Permission-mode auto-approve (reads the LIVE mode so a mid-turn flip
    //    applies to the next tool immediately). In plan mode, nothing is
    //    auto-approved — every tool hits the approval prompt below.
    const mode = ctx.getPermissionMode?.();
    if (shouldAutoApproveForPi(mode, toolName)) {
      return;
    }
    if (ctx.isToolAlwaysAllowed?.(toolName)) {
      return;
    }

    // ⑥ Host-moderated approval via IPC. When no bridge is wired, fall open
    //    (fail-open matches the Claude provider's behavior when requestApproval
    //    is undefined).
    const requestApproval = ctx.requestApproval;
    if (!requestApproval) {
      return;
    }
    const r = await requestApproval({
      requestId: randomUUID(),
      toolName,
      input: event.input,
    });
    return r.allow ? undefined : { block: true, reason: r.reason ?? "Denied by user" };
  });
}

/**
 * Register a native `AskUserQuestion` tool. The model calls it autonomously;
 * `execute` bridges to the host's `requestUserInput` IPC (the same one the
 * Claude provider's canUseTool uses), and returns the user's answers as a
 * text tool result the model reads as its reply.
 *
 * This replaces the sentinel-text fallback (model emits
 * `<<<ASK_USER_QUESTION>>>` JSON that the adapter scans for). The native tool
 * is more reliable — no format drift, the model gets a structured result
 * back, and the question panel opens deterministically.
 */
function registerAskUserQuestionTool(pi: ExtensionAPI, ctx: ProviderContext): void {
  pi.registerTool({
    name: "AskUserQuestion",
    label: "Ask User Question",
    description:
      "Ask the user a question when you need information or a decision. " +
      "Provide a clear question and 2-4 options the user can choose from. " +
      "After calling this tool, STOP and wait for the user's answer.",
    promptSnippet: "AskUserQuestion: ask the user a question with selectable options",
    parameters: Type.Object({
      questions: Type.Array(
        Type.Object({
          header: Type.String({ description: "A short label for the question" }),
          question: Type.String({ description: "The full question text" }),
          multiSelect: Type.Boolean({
            description: "Whether the user can select multiple options",
          }),
          options: Type.Array(
            Type.Object({
              label: Type.String({ description: "The option label" }),
              description: Type.Optional(
                Type.String({ description: "Why this option, or its consequence" }),
              ),
            }),
          ),
        }),
      ),
    }),
    async execute(toolCallId, params) {
      const requestUserInput = ctx.requestUserInput;
      if (!requestUserInput) {
        throw new Error("User input not available");
      }
      const questions = parseQuestions(params);
      if (questions.length === 0) {
        throw new Error("Malformed AskUserQuestion input: no valid questions");
      }
      const requestId = randomUUID();
      const decision = await requestUserInput({
        requestId,
        toolUseId: toolCallId,
        questions,
      });
      // User closed the question card without answering: throw so the SDK's
      // agent-loop turns it into an error tool result the model can see —
      // the SAME turn continues instead of blocking forever.
      if (decision.dismissed) {
        throw new Error("用户关闭了提问,未提供答案,请继续当前任务");
      }
      return {
        content: [
          { type: "text", text: formatAnswersForModel(decision.answers, questions) },
        ],
        details: {},
      };
    },
  });
}

/**
 * Register the `browser_*` tools that drive the app's embedded browser (the
 * same `BrowserManager` `WebContentsView` the browser panel uses). The actual
 * operations live in `agentBrowserTools.ts` (shared with the Claude provider);
 * here we only define the typebox parameter schemas + bridge screenshots to
 * `ctx.emit` so the renderer can render them inline.
 *
 * Read-only tools (list/snapshot/screenshot) are auto-approved by the
 * `tool_call` guard (see `MCODE_BROWSER_READONLY`); `navigate`/`click` have
 * side effects and go through the normal approval prompt.
 */
function registerBrowserTools(
  pi: ExtensionAPI,
  deps: { ctx: ProviderContext; cwd: string; sessionId: string; projectPath: string; turnNumber?: number },
): void {
  const { ctx, cwd, sessionId, projectPath, turnNumber } = deps;

  // Convert a shared ToolResult into Pi's execute() return shape. They're
  // structurally identical (content[] + details), so this is effectively an
  // identity — but spelling it out keeps the return type tied to ToolResult's
  // TextBlock|ImageBlock union, which satisfies Pi's (TextContent|ImageContent)[].
  const toPiResult = (r: ToolResult) => ({
    content: r.content,
    details: (r.details ?? {}) as Record<string, unknown>,
  });

  pi.registerTool({
    name: "browser_list",
    label: "Browser List",
    description: BROWSER_TOOL_SPECS.browser_list.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_list.promptSnippet,
    parameters: Type.Object({}),
    async execute() {
      return toPiResult(browserList(projectPath));
    },
  });

  pi.registerTool({
    name: "browser_navigate",
    label: "Browser Navigate",
    description: BROWSER_TOOL_SPECS.browser_navigate.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_navigate.promptSnippet,
    parameters: Type.Object({
      url: Type.String({ description: "目标 URL,http(s):// 网页或 file:/// 本地文件" }),
      backend: Type.Optional(Type.String({ description: '"chrome"=在用户真实 Chrome 中打开(需连接 mcode-connector 扩展;仅允许已信任域名/localhost)' })),
      browserId: Type.Optional(
        Type.String({ description: "目标浏览器视图 id;省略则自动复用当前目标视图或新建" }),
      ),
      device: Type.Optional(
        Type.Union(
          [
            Type.Literal("desktop"),
            Type.Literal("iphone"),
            Type.Literal("android"),
          ],
          { description: "打开方式:desktop(PC 全宽,默认)/iphone(移动端)/android(移动端),仅新建视图时生效" },
        ),
      ),
      newTab: Type.Optional(Type.Boolean({ description: "true=强制新开一个标签页再导航" })),
    }),
    async execute(_toolCallId, params) {
      const { url, browserId, device, newTab } = params as {
        url: string;
        browserId?: string;
        device?: "desktop" | "iphone" | "android";
        newTab?: boolean;
      };
      return toPiResult(await browserNavigate({ url, browserId, device, newTab, backend: (params as { backend?: string }).backend === "chrome" ? "chrome" : undefined }, projectPath, { sessionId }));
    },
  });

  pi.registerTool({
    name: "browser_snapshot",
    label: "Browser Snapshot",
    description: BROWSER_TOOL_SPECS.browser_snapshot.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_snapshot.promptSnippet,
    parameters: Type.Object({
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
      backend: Type.Optional(Type.String({ description: '"chrome"=读取用户真实 Chrome 的当前标签页' })),
    }),
    async execute(_toolCallId, params) {
      const { browserId } = params as { browserId?: string };
      return toPiResult(await browserSnapshot({ browserId, backend: (params as { backend?: string }).backend === "chrome" ? "chrome" : undefined }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_click",
    label: "Browser Click",
    description: BROWSER_TOOL_SPECS.browser_click.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_click.promptSnippet,
    parameters: Type.Object({
      index: Type.Optional(Type.Number({ description: "要点击元素的索引(来自最近一次 browser_snapshot 的 [n]),优先使用" })),
      selector: Type.Optional(Type.String({ description: "要点击元素的 CSS selector(index 的替代写法)" })),
      coordinateX: Type.Optional(Type.Number({ description: "视口坐标点击的 X(canvas 等无 selector 元素用)" })),
      coordinateY: Type.Optional(Type.Number({ description: "视口坐标点击的 Y" })),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { index, selector, coordinateX, coordinateY, browserId } = params as {
        index?: number;
        selector?: string;
        coordinateX?: number;
        coordinateY?: number;
        browserId?: string;
      };
      return toPiResult(await browserClick({ index, selector, coordinateX, coordinateY, browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_type",
    label: "Browser Type",
    description: BROWSER_TOOL_SPECS.browser_type.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_type.promptSnippet,
    parameters: Type.Object({
      index: Type.Optional(Type.Number({ description: "目标输入元素的索引(来自最近一次 browser_snapshot),优先使用" })),
      selector: Type.Optional(Type.String({ description: "目标输入元素的 CSS selector(index 的替代写法)" })),
      text: Type.String({ description: "要输入的文本内容;空串=清空字段" }),
      clear: Type.Optional(Type.Boolean({ description: "true(默认)=清空后输入;false=追加" })),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { index, selector, text, clear, browserId } = params as {
        index?: number;
        selector?: string;
        text: string;
        clear?: boolean;
        browserId?: string;
      };
      return toPiResult(await browserType({ index, selector, text, clear, browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_keys",
    label: "Browser Keys",
    description: BROWSER_TOOL_SPECS.browser_keys.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_keys.promptSnippet,
    parameters: Type.Object({
      keys: Type.String({ description: '按键或组合键,如 "Enter" / "Escape" / "Control+a" / "Shift+Enter"' }),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { keys, browserId } = params as { keys: string; browserId?: string };
      return toPiResult(await browserKeys({ keys, browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_scroll",
    label: "Browser Scroll",
    description: BROWSER_TOOL_SPECS.browser_scroll.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_scroll.promptSnippet,
    parameters: Type.Object({
      direction: Type.Union([Type.Literal("up"), Type.Literal("down")], { description: "滚动方向" }),
      pages: Type.Optional(Type.Number({ description: "滚动量(单位=视口高,默认 1;10≈滚到底)" })),
      selector: Type.Optional(Type.String({ description: "改为滚动该元素内部的滚动区" })),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { direction, pages, selector, browserId } = params as {
        direction: "up" | "down";
        pages?: number;
        selector?: string;
        browserId?: string;
      };
      return toPiResult(await browserScroll({ direction, pages, selector, browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_wait",
    label: "Browser Wait",
    description: BROWSER_TOOL_SPECS.browser_wait.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_wait.promptSnippet,
    parameters: Type.Object({
      selector: Type.Optional(Type.String({ description: "等待该 CSS selector 元素出现" })),
      text: Type.Optional(Type.String({ description: "等待该文本出现在页面中" })),
      seconds: Type.Optional(Type.Number({ description: "固定等待秒数" })),
      timeoutSeconds: Type.Optional(Type.Number({ description: "等待超时(默认 10,上限 30)" })),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { selector, text, seconds, timeoutSeconds, browserId } = params as {
        selector?: string;
        text?: string;
        seconds?: number;
        timeoutSeconds?: number;
        browserId?: string;
      };
      return toPiResult(await browserWait({ selector, text, seconds, timeoutSeconds, browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_history",
    label: "Browser History",
    description: BROWSER_TOOL_SPECS.browser_history.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_history.promptSnippet,
    parameters: Type.Object({
      action: Type.Union(
        [Type.Literal("back"), Type.Literal("forward"), Type.Literal("reload")],
        { description: "后退/前进/刷新" },
      ),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { action, browserId } = params as { action: "back" | "forward" | "reload"; browserId?: string };
      return toPiResult(await browserHistory({ action, browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_select",
    label: "Browser Select",
    description: BROWSER_TOOL_SPECS.browser_select.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_select.promptSnippet,
    parameters: Type.Object({
      index: Type.Optional(Type.Number({ description: "下拉框元素的索引(来自最近一次 browser_snapshot),优先使用" })),
      selector: Type.Optional(Type.String({ description: "下拉框元素的 CSS selector(index 的替代写法)" })),
      value: Type.String({ description: "选项的 value 或精确可见文本" }),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { index, selector, value, browserId } = params as {
        index?: number;
        selector?: string;
        value: string;
        browserId?: string;
      };
      return toPiResult(await browserSelect({ index, selector, value, browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_find",
    label: "Browser Find",
    description: BROWSER_TOOL_SPECS.browser_find.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_find.promptSnippet,
    parameters: Type.Object({
      selector: Type.Optional(Type.String({ description: "按 CSS 查询元素(与 text 二选一)" })),
      text: Type.Optional(Type.String({ description: "在页面文本中搜索(与 selector 二选一)" })),
      regex: Type.Optional(Type.Boolean({ description: "text 按正则解释(默认字面)" })),
      caseSensitive: Type.Optional(Type.Boolean({ description: "区分大小写(默认不区分)" })),
      contextChars: Type.Optional(Type.Number({ description: "文本匹配的上下文字符数(默认 150)" })),
      maxResults: Type.Optional(Type.Number({ description: "最多返回条数(默认 25)" })),
      attributes: Type.Optional(Type.Array(Type.String(), { description: 'selector 模式下要提取的属性,如 ["href","src"]' })),
      cssScope: Type.Optional(Type.String({ description: "把查找范围限定在该 CSS selector 内" })),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { selector, text, regex, caseSensitive, contextChars, maxResults, attributes, cssScope, browserId } =
        params as {
          selector?: string;
          text?: string;
          regex?: boolean;
          caseSensitive?: boolean;
          contextChars?: number;
          maxResults?: number;
          attributes?: string[];
          cssScope?: string;
          browserId?: string;
        };
      return toPiResult(
        await browserFind({ selector, text, regex, caseSensitive, contextChars, maxResults, attributes, cssScope, browserId }, projectPath),
      );
    },
  });

  pi.registerTool({
    name: "browser_switch_tab",
    label: "Browser Switch Tab",
    description: BROWSER_TOOL_SPECS.browser_switch_tab.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_switch_tab.promptSnippet,
    parameters: Type.Object({
      browserId: Type.String({ description: "要切换到的浏览器视图 id(browser_list 查询)" }),
    }),
    async execute(_toolCallId, params) {
      const { browserId } = params as { browserId: string };
      return toPiResult(await browserSwitchTab({ browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_close_tab",
    label: "Browser Close Tab",
    description: BROWSER_TOOL_SPECS.browser_close_tab.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_close_tab.promptSnippet,
    parameters: Type.Object({
      browserId: Type.String({ description: "要关闭的浏览器视图 id" }),
    }),
    async execute(_toolCallId, params) {
      const { browserId } = params as { browserId: string };
      return toPiResult(await browserCloseTab({ browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_upload_file",
    label: "Browser Upload File",
    description: BROWSER_TOOL_SPECS.browser_upload_file.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_upload_file.promptSnippet,
    parameters: Type.Object({
      index: Type.Optional(Type.Number({ description: "文件输入框元素的索引(来自最近一次 browser_snapshot),优先使用" })),
      selector: Type.Optional(Type.String({ description: '文件输入框元素的 CSS selector(index 的替代写法)' })),
      paths: Type.Array(Type.String(), { description: "要上传的本地文件路径数组(绝对路径,或相对项目根的路径)" }),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { index, selector, paths, browserId } = params as {
        index?: number;
        selector?: string;
        paths: string[];
        browserId?: string;
      };
      return toPiResult(await browserUploadFile({ index, selector, paths, browserId }, cwd, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_save_pdf",
    label: "Browser Save PDF",
    description: BROWSER_TOOL_SPECS.browser_save_pdf.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_save_pdf.promptSnippet,
    parameters: Type.Object({
      fileName: Type.Optional(Type.String({ description: "保存的文件名(不含路径;省略则按时间戳命名)" })),
      paperFormat: Type.Optional(
        Type.Union(
          [
            Type.Literal("letter"),
            Type.Literal("legal"),
            Type.Literal("tabloid"),
            Type.Literal("a3"),
            Type.Literal("a4"),
            Type.Literal("a5"),
          ],
          { description: "纸张格式,默认 a4" },
        ),
      ),
      landscape: Type.Optional(Type.Boolean({ description: "横向(默认纵向)" })),
      printBackground: Type.Optional(Type.Boolean({ description: "是否打印背景色/图(默认 true)" })),
      scale: Type.Optional(Type.Number({ description: "缩放 0.1-2(默认 1)" })),
      headerFooter: Type.Optional(Type.Boolean({ description: "显示页眉页脚(默认 false)" })),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { fileName, paperFormat, landscape, printBackground, scale, headerFooter, browserId } = params as {
        fileName?: string;
        paperFormat?: string;
        landscape?: boolean;
        printBackground?: boolean;
        scale?: number;
        headerFooter?: boolean;
        browserId?: string;
      };
      return toPiResult(
        await browserSavePdf(
          { fileName, paperFormat, landscape, printBackground, scale, headerFooter, browserId },
          { toolCallId: _toolCallId, sessionId, turnNumber },
          projectPath,
        ),
      );
    },
  });

  pi.registerTool({
    name: "browser_downloads",
    label: "Browser Downloads",
    description: BROWSER_TOOL_SPECS.browser_downloads.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_downloads.promptSnippet,
    parameters: Type.Object({}),
    async execute() {
      return toPiResult(browserDownloads());
    },
  });

  pi.registerTool({
    name: "browser_script",
    label: "Browser Script",
    description: BROWSER_TOOL_SPECS.browser_script.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_script.promptSnippet,
    parameters: Type.Object({
      steps: Type.Array(
        Type.Object(
          { op: Type.String({ description: "操作类型:navigate/click/type/keys/scroll/select/wait/find/evaluate/snapshot" }) },
          { additionalProperties: true, description: "顺序执行的操作数组,其余字段与同名工具的参数一致" },
        ),
        { minItems: 1, maxItems: 40, description: "顺序执行的操作数组(一步失败即中止)" },
      ),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
      finalScreenshot: Type.Optional(Type.Boolean({ description: "true=末尾追加整页截图" })),
    }),
    async execute(toolCallId, params) {
      const { steps, browserId, finalScreenshot } = params as {
        steps: unknown[];
        browserId?: string;
        finalScreenshot?: boolean;
      };
      return toPiResult(
        await browserScript(
          { steps: steps ?? [], browserId, finalScreenshot: finalScreenshot === true },
          projectPath,
          {
            toolCallId,
            sessionId,
            turnNumber,
            onImage: (info) => {
              ctx.emit({
                type: "browser.image",
                sessionId,
                toolCallId: info.toolCallId,
                data: info.data,
                mimeType: info.mimeType,
              });
            },
          },
        ),
      );
    },
  });

  pi.registerTool({
    name: "browser_evaluate",
    label: "Browser Evaluate",
    description: BROWSER_TOOL_SPECS.browser_evaluate.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_evaluate.promptSnippet,
    parameters: Type.Object({
      script: Type.String({ description: "要在页面中执行的 JavaScript 代码(可访问 document/window 等页面对象)" }),
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
    }),
    async execute(_toolCallId, params) {
      const { script, browserId } = params as { script: string; browserId?: string };
      return toPiResult(await browserEvaluate({ script, browserId }, projectPath));
    },
  });

  pi.registerTool({
    name: "browser_screenshot",
    label: "Browser Screenshot",
    description: BROWSER_TOOL_SPECS.browser_screenshot.description,
    promptSnippet: BROWSER_TOOL_SPECS.browser_screenshot.promptSnippet,
    parameters: Type.Object({
      browserId: Type.Optional(Type.String({ description: "目标浏览器视图 id;省略则用当前目标视图" })),
      fullPage: Type.Optional(Type.Boolean({ description: "true=截整页(含滚动外内容)" })),
      backend: Type.Optional(Type.String({ description: '"chrome"=截用户真实 Chrome 的当前标签页' })),
    }),
    async execute(toolCallId, params) {
      const { browserId, fullPage } = params as { browserId?: string; fullPage?: boolean };
      const r = await browserScreenshot({ browserId, fullPage, backend: (params as { backend?: string }).backend === "chrome" ? "chrome" : undefined }, {
        toolCallId,
        sessionId,
        turnNumber,
        onImage: (info) => {
          // Emit a structured event so the renderer attaches an inline image
          // block (Pi path). Claude's image surfacing happens via the
          // tool_result content instead.
          ctx.emit({
            type: "browser.image",
            sessionId,
            toolCallId: info.toolCallId,
            data: info.data,
            mimeType: info.mimeType,
          });
        },
      }, projectPath);
      return toPiResult(r);
    },
  });
}

/**
 * Register `EnterPlanMode` and `ExitPlanMode` tools, bridging to the host's
 * plan-mode UI (the same `plan.update` / `mode.change` / `plan.approval_request`
 * RuntimeEvents that Claude's SdkMessageAdapter emits). The frontend plan
 * card system (`PlanStreamBlock` / `PlanViewer` / `PlanApprovalPrompt`) is
 * provider-neutral — it reacts to those events regardless of source, so Pi
 * reuses the entire Claude plan UI with zero renderer changes.
 *
 * ## State tracking
 *
 * `planMode.active` is an in-process boolean (closure-captured), NOT
 * `ctx.getPermissionMode()`. The latter updates via an async IPC round-trip
 * (renderer → updateSettings → setPermissionMode) that races with the next
 * tool_call. The boolean is synchronous: EnterPlanMode sets it before
 * returning, so the tool_call handler's read-only gate (above) is immediately
 * enforced.
 *
 * ## ExitPlanMode blocking
 *
 * ExitPlanMode's `execute` awaits `ctx.requestPlanApproval()` — a Deferred
 * that resolves when the user approves/rejects via the IPC bridge. This blocks
 * the agent loop (verified: `agent-loop.js` awaits `tool.execute`), so the
 * model pauses until the user decides. This is the Pi equivalent of Claude's
 * `canUseTool`/`onUserDialog` blocking on ExitPlanMode.
 */
function registerPlanModeTools(
  pi: ExtensionAPI,
  deps: { ctx: ProviderContext; sessionId: string; planMode: { active: boolean } },
): void {
  const { ctx, sessionId, planMode } = deps;

  pi.registerTool({
    name: "EnterPlanMode",
    label: "Enter Plan Mode",
    description:
      "进入计划模式。在计划模式中你可以进行只读探索(读文件、搜索)来调研问题,也可以写文件/执行命令做验证——" +
      "但每个修改操作都需要用户审批。充分调研后,调用 ExitPlanMode 提交你的执行计划给用户审批。" +
      "适用于复杂任务或涉及重要修改的场景。",
    promptSnippet: "EnterPlanMode: 进入计划模式,调研+验证(写操作需审批),完成后用 ExitPlanMode 提交",
    parameters: Type.Object({}),
    async execute() {
      planMode.active = true;
      // Notify the frontend: sync the composer chip to "plan" + show drafting
      // state in the activity capsule. The plan text is empty (drafting) so no
      // plan card appears yet — only the chip + capsule update.
      ctx.emit({ type: "mode.change", sessionId, mode: "plan", source: "model" });
      ctx.emit({ type: "plan.update", sessionId, plan: "", phase: "drafting" });
      return {
        content: [
          {
            type: "text",
            text: "已进入计划模式。你可以使用 read/grep/find/ls 等只读工具调研,也可以写文件或执行命令做验证(每个修改操作需用户审批)。调研完成后,调用 ExitPlanMode 提交你的计划。",
          },
        ],
        details: {},
      };
    },
  });

  pi.registerTool({
    name: "ExitPlanMode",
    label: "Exit Plan Mode",
    description:
      "提交你的执行计划给用户审批。用户可以批准(退出计划模式开始执行)、拒绝(留在计划模式修改计划)或编辑计划内容。" +
      "调用此工具后会暂停等待用户决策。计划应为结构化的 Markdown 文本,包含目标、步骤和影响范围。",
    promptSnippet: "ExitPlanMode({plan}): 提交计划给用户审批,批准后退出计划模式",
    parameters: Type.Object({
      plan: Type.String({ description: "完整的执行计划(Markdown 格式),包含目标、步骤、影响范围" }),
    }),
    async execute(toolCallId, params) {
      const plan = (params as { plan?: string }).plan ?? "";
      // Phase "ready" → the plan card appears in the message stream with the
      // full plan text (PlanStreamBlock renders it as an inline card).
      ctx.emit({ type: "plan.update", sessionId, plan, phase: "ready" });

      try {
        // Bridge to the host's approval UI. This awaits a Deferred that
        // resolves when the user clicks approve/reject in the
        // PlanApprovalPrompt. The agent loop is blocked here (same-turn).
        const requestPlanApproval = ctx.requestPlanApproval;
        if (!requestPlanApproval) {
          // No bridge wired — fail open (exit plan mode without approval).
          planMode.active = false;
          ctx.emit({ type: "mode.change", sessionId, mode: "default", source: "model" });
          return {
            content: [{ type: "text", text: "计划审批不可用,已自动退出计划模式。" }],
            details: {},
          };
        }
        const decision = await requestPlanApproval({
          requestId: randomUUID(),
          plan,
          toolUseId: toolCallId,
        });

        if (decision.approved) {
          const finalPlan = decision.editedPlan ?? plan;
          planMode.active = false;
          // Exit plan mode → the composer chip returns to default, and the
          // tool_call handler's read-only gate is lifted (next write/edit/bash
          // passes through). The plan card stays as a frozen historical card
          // (frontend turn.done freezes ready+nonempty plan blocks).
          ctx.emit({ type: "mode.change", sessionId, mode: "default", source: "model" });
          // The user's adjustment feedback (typed into the approval sheet)
          // rides along in the tool result so the model incorporates it while
          // executing. Without feedback the text stays the stock approval.
          const feedback = decision.feedback?.trim();
          const feedbackText = feedback ? `\n\n用户调整意见:${feedback}` : "";
          return {
            content: [{ type: "text", text: `计划已批准,开始执行:\n\n${finalPlan}${feedbackText}` }],
            details: {},
          };
        }

        // Rejected — stay in plan mode so the model can revise and resubmit.
        // Flip the plan back to "drafting" so the card reflects the ongoing
        // revision cycle (the frontend keeps the card but updates the badge).
        const reason = decision.reason ?? "用户未提供理由";
        ctx.emit({ type: "plan.update", sessionId, plan, phase: "drafting" });
        return {
          content: [
            {
              type: "text",
              text: `计划被用户拒绝。原因:${reason}。你仍处于计划模式,请修改计划后重新调用 ExitPlanMode 提交。`,
            },
          ],
          details: {},
        };
      } catch (err) {
        // Interrupted (user abort / session dispose) — clean up plan mode
        // state so a stale read-only gate doesn't linger. Re-throw so the
        // agent loop records the tool as failed.
        planMode.active = false;
        ctx.emit({ type: "plan.update", sessionId, plan: "", phase: "cleared" });
        ctx.emit({ type: "mode.change", sessionId, mode: "default", source: "model" });
        throw err;
      }
    },
  });
}

/**
 * System-prompt text teaching the model how to use the plan-mode tools.
 * Appended (alongside the AskUserQuestion hint) via `before_agent_start`.
 */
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

/**
 * `before_agent_start` handler — injects the Mcode identity prompt, the
 * AskUserQuestion usage hint and the plan-mode tool usage guide into the
 * system prompt. The event fires each turn before the agent loop starts;
 * returning `systemPrompt` overrides `agent.state.systemPrompt` for the turn.
 *
 * The identity fragment is Pi's own variant (`PI_IDENTITY_PROMPT` — the
 * engine/driver differs from Claude's), co-located with the Claude variant in
 * `@main/lib/systemPrompt`. The AskUserQuestion text is
 * `ASK_NATIVE_TOOL_PROMPT` (use-the-native-tool guidance); Claude's sentinel
 * fallback `ASK_SYSTEM_PROMPT` is NOT injected here — Pi has the native tool,
 * and a "MUST emit this exact text format" instruction would make the model
 * bypass it. Sections are joined via `joinPromptSections` (blank-line
 * separation) shared with the Claude provider to avoid drift.
 */
function registerSystemPromptInjector(
  pi: ExtensionAPI,
  deps: { browserToolsEnabled: boolean; customPrompt: string | null; orchPlanNudge?: string | null },
): void {
  pi.on(
    "before_agent_start",
    async (event: BeforeAgentStartEvent): Promise<BeforeAgentStartEventResult | void> => {
      const base = event.systemPrompt ?? "";
      const injected = joinPromptSections(
        PI_IDENTITY_PROMPT,
        SCHEDULED_TASK_PROPOSAL_NUDGE,
        ASK_NATIVE_TOOL_PROMPT,
        PLAN_MODE_PROMPT,
        ...(deps.browserToolsEnabled ? [browserToolsUsagePrompt()] : []),
        ...(deps.orchPlanNudge ? [deps.orchPlanNudge] : []),
        ...(deps.customPrompt ? [deps.customPrompt] : []),
      );
      const next = base ? `${base}\n\n${injected}` : injected;
      return { systemPrompt: next };
    },
  );
}

/**
 * Register the `task` tool — Mcode's Pi analogue of Claude's Task tool.
 *
 * Each delegated task runs in an IN-PROCESS child `AgentSession` (isolated
 * `SessionManager.inMemory` context, the parent turn's ModelRuntime/model so
 * the user's configured keys and model apply, its own mcode extension
 * instance so approvals, path guards, file snapshots and AskUserQuestion all
 * work, and its own skill+MCP resource loader built through the injected
 * {@link CreateMcodeExtensionOptions.skillLoaderFactory}). This mirrors what
 * pi's official subagent example extension does with spawned CLI processes,
 * but stays inside our process: no CLI binary dependency, events reach the
 * host directly, and the child's file writes land in the PARENT session's
 * FileSnapshot (recordPre uses the parent session id) so they show up on the
 * 「本轮修改」 card and are rewritable.
 *
 * Input accepts a single task (`description` + `prompt`) or a parallel batch
 * (`tasks[]`, capped) — pi's agent loop executes tool calls sequentially, so
 * parallelism is expressed in the input shape (same as the official example).
 */
function registerSubagentTool(pi: ExtensionAPI, opts: CreateMcodeExtensionOptions): void {
  const { ctx, cwd, strict, isolated, sessionId, projectPath, turnNumber, browserToolsEnabled, customPrompt } = opts;

  const spawnChild: SpawnChild = async (spec, callbacks, signal) => {
    if (!opts.modelRuntime) {
      throw new Error("子代理不可用:当前回合没有可复用的模型运行时");
    }
    const sdk = await loadPiSdk();
    // Child extension: same guards/approval wired to the SAME host bridge,
    // but delegation disabled (one level deep) and abort wired to THIS
    // child's signal. recordPre uses the parent sessionId → the parent's
    // FileSnapshot covers subagent writes (rewind parity with Claude).
    const childExtension = createMcodeExtension({
      ctx,
      cwd,
      strict,
      isolated,
      sessionId,
      projectPath,
      turnNumber,
      browserToolsEnabled,
      customPrompt,
      allowSubagents: false,
      abortSignal: signal,
    });
    const loader = await opts.skillLoaderFactory?.(childExtension);
    const { session } = await sdk.createAgentSession({
      cwd,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      modelRuntime: opts.modelRuntime,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
      ...(loader ? { resourceLoader: loader } : {}),
    });

    // pi-event → semantic callback mapping. Message-level granularity: text
    // and thinking are read off the FINALIZED message (message_end), matching
    // the coordinator's replace-trailing-block accumulation.
    let finalText = "";
    let lastAssistant: { stopReason?: string; errorMessage?: string } | undefined;
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_end") {
        const m = event.message as { role?: string; content?: unknown[]; stopReason?: string; errorMessage?: string } | undefined;
        if (!m || m.role !== "assistant") return;
        lastAssistant = m;
        const parts = Array.isArray(m.content) ? m.content : [];
        const text = parts
          .map((p) => (p as { type?: string; text?: string }).type === "text" ? (p as { text?: string }).text ?? "" : "")
          .join("");
        if (text) callbacks.onText(text);
        const thinking = parts
          .map((p) => (p as { type?: string; thinking?: string }).type === "thinking" ? (p as { thinking?: string }).thinking ?? "" : "")
          .join("");
        if (thinking) callbacks.onThinking(thinking);
        return;
      }
      if (event.type === "tool_execution_start") {
        callbacks.onToolStart(event.toolCallId, event.toolName, event.args);
        return;
      }
      if (event.type === "tool_execution_end") {
        callbacks.onToolEnd(event.toolCallId, event.result, event.isError);
      }
    });

    try {
      await session.prompt(spec.prompt);
      let totalTokens = 0;
      try {
        const stats = session.getSessionStats();
        totalTokens = (stats as { tokens?: { total?: number } }).tokens?.total ?? 0;
      } catch {
        // session torn down mid-dispose — no stats this run
      }
      const failed = lastAssistant?.stopReason === "error" || signal.aborted;
      if (signal.aborted) {
        return { status: "killed", finalText, totalTokens, error: "subagent aborted" };
      }
      return {
        status: failed ? "failed" : "completed",
        finalText,
        totalTokens,
        ...(failed ? { error: lastAssistant?.errorMessage ?? "模型调用失败" } : {}),
      };
    } catch (err) {
      if (signal.aborted) {
        return { status: "killed", finalText: "", totalTokens: 0, error: "subagent aborted" };
      }
      return { status: "failed", finalText: "", totalTokens: 0, error: (err as Error).message };
    } finally {
      unsubscribe();
      try {
        session.dispose();
      } catch {
        // already disposed via abort — ignore
      }
    }
  };

  const coordinator = new SubagentCoordinator({
    ctx,
    sessionId,
    spawnChild,
    // The turn's signal — provider interrupt()/done() aborts it, cascading
    // into every running child. No-op when absent (extension options are
    // optional for embedding tests).
    abortSignal: opts.abortSignal ?? new AbortController().signal,
  });

  pi.registerTool({
    name: "task",
    label: "Task",
    description:
      "委派独立子任务给子代理执行(每个子代理有隔离的上下文窗口,可用全部工具)。" +
      "传入 description + prompt 派发单个任务,或传入 tasks 数组并行派发多个任务(上限 8)。" +
      "适用于:并行的独立调研、大范围代码检索、可独立完成的子步骤。" +
      "任务描述要自包含——子代理看不到本对话的上下文,只看到你给的 prompt。" +
      "调用后会等待所有任务完成并返回各任务的最终输出。",
    promptSnippet: "task: 委派子代理执行独立子任务(隔离上下文,支持并行)",
    parameters: Type.Object({
      description: Type.Optional(
        Type.String({ description: "单个任务模式的简短描述(用于进度显示)" }),
      ),
      prompt: Type.Optional(
        Type.String({ description: "单个任务模式:交给子代理的完整任务指令" }),
      ),
      tasks: Type.Optional(
        Type.Array(
          Type.Object({
            description: Type.String({ description: "任务简短描述" }),
            prompt: Type.String({ description: "完整任务指令(自包含,子代理看不到对话历史)" }),
          }),
          { description: "并行模式:多个任务同时派发(上限 8,并发 4)" },
        ),
      ),
    }),
    async execute(toolCallId, params, signal) {
      const p = params as {
        description?: string;
        prompt?: string;
        tasks?: SubagentTaskSpec[];
      };
      const specs: SubagentTaskSpec[] =
        p.tasks && p.tasks.length > 0
          ? p.tasks
          : p.prompt
            ? [{ description: p.description ?? p.prompt.slice(0, 80), prompt: p.prompt }]
            : [];
      if (specs.length === 0) {
        throw new Error("task 工具需要 prompt(单任务)或 tasks(并行)参数");
      }
      // Tool-level abort (the agent loop cancelling this call) also kills the
      // batch. Rare cross-call coupling: the coordinator is per-turn, so an
      // aborted call takes down a concurrently-running sibling batch too —
      // acceptable, both are being torn down anyway on turn abort.
      if (signal) {
        signal.addEventListener("abort", () => coordinator.abortAll("tool call aborted"), { once: true });
      }
      const r = await coordinator.run(toolCallId, specs);
      return {
        content: [{ type: "text", text: r.text || "(子代理无输出)" }],
        details: {},
        ...(r.isError ? { isError: true } : {}),
      };
    },
  });
}

/** 编排规划提交工具：仅在自动编排规划回合注册，与 Claude/Antigravity HTTP MCP
 *  共用 `executeOrchSubmitPlan` 内核（钳制 → 创建或就地修订 planning run）。 */
function registerOrchSubmitPlanTool(pi: ExtensionAPI, sessionId: string): void {
  pi.registerTool({
    name: ORCH_PLAN_TOOL_NAME,
    label: "Submit Orchestration Plan",
    description:
      "提交编排任务图(任务 DAG)。结合会话上下文产出完整的任务列表:每个任务给简报+依赖+执行配置;id 自动编号(t1..tN,deps 按此引用)。若当前会话已有未启动的画布则就地更新,提交后等待用户在画布上确认,不会立即执行。",
    promptSnippet: `${ORCH_PLAN_TOOL_NAME}: submit or revise the orchestration task DAG`,
    parameters: Type.Object({
      goal: Type.String({ description: "总体目标(结合会话上下文完整转述)" }),
      tasks: Type.Array(
        Type.Object({
          spec: Type.String({ description: "任务简报:目标、约束、产物路径、验收标准" }),
          deps: Type.Optional(Type.Array(Type.String(), { description: "依赖的任务编号列表(t1..tN)" })),
          providerId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          model: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          customModelId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          effort: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          permissionMode: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          tags: Type.Optional(Type.Array(Type.String())),
          reviewOf: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          variantGroup: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        }),
        { description: "任务列表" },
      ),
    }),
    async execute(_toolCallId, params) {
      const receipt = await executeOrchSubmitPlan(sessionId, params as Record<string, unknown>);
      return {
        content: [{ type: "text", text: receipt }],
        details: {},
      };
    },
  });
}