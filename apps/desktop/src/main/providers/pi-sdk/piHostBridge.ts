/**
 * Loopback HTTP host bridge for the external Mcode Pi extension (`-e`).
 *
 * When `pi --mode rpc` runs as a child process, the Mcode extension inside it
 * cannot directly invoke Electron's IPC bridges, SQLite secret stores, or the
 * FileSnapshot registry. This server exposes a per-process loopback HTTP API
 * (`127.0.0.1:0` with a 48-hex-char random path token and Host header guard)
 * that routes:
 *   - GET  /init              → decrypted providers + MCP servers + git-bash path
 *   - GET  /turn-config       → per-turn system-prompt sections + image flag
 *   - POST /tool-call         → path/bash guards, recordPre, domain gate, approval
 *   - POST /ask-user-question → AskUserQuestion → ctx.requestUserInput
 *   - POST /enter-plan-mode   → mode.change("plan") + plan.update("drafting")
 *   - POST /exit-plan-mode    → plan.update("ready") + ctx.requestPlanApproval
 *   - POST /task              → SubagentCoordinator (spawns child `pi --mode rpc`)
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ProviderContext } from "@contracts/provider";
import type { PermissionMode } from "@contracts/runtime";
import {
  formatAnswersForModel,
  parseQuestions,
} from "@main/lib/askQuestion.js";
import { guardBashCommand, expandTilde } from "@main/lib/bashWriteGuard.js";
import { normalizeToolFilePath, type FileSnapshot } from "@main/lib/fileSnapshot.js";
import { normalizeBashCommand, msysToWindowsPath } from "@main/lib/msysPath.js";
import { guardReadPath } from "@main/lib/readGuard.js";
import { gateBrowserNavigation } from "@main/browser/domainGate.js";
import {
  isBrowserNavigateTool,
  isReadOnlyBrowserTool,
} from "@main/providers/browserMcpNames.js";
import { isDesktopMcpTool } from "@main/desktop/desktopMcpNames.js";
import { isPluginToolsMcpTool } from "@main/pluginApp/pluginToolsMcpNames.js";
import { isAutomationMcpTool } from "@main/automation/automationMcpNames.js";
import { isBotAutoApprovedMcpTool } from "@main/bots/botMcpNames.js";
import { botManager } from "@main/bots/BotManager.js";
import { shouldAutoApproveNotifyMcpTool } from "@main/notifications/notifyMcpNames.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const PI_READONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

export interface PiBridgeProviderEntry {
  name: string;
  config: Record<string, unknown>;
}

export interface PiBridgeMcpEntry {
  name: string;
  config: Record<string, unknown>;
}

export interface PiBridgeInitPayload {
  providers: PiBridgeProviderEntry[];
  mcpServers: PiBridgeMcpEntry[];
  gitBashPath: string | null;
  isChild: boolean;
}

export interface PiBridgeTurnState {
  ctx: ProviderContext;
  sessionId: string;
  cwd: string;
  strict: boolean;
  isolated: boolean;
  snapshots: FileSnapshot;
  systemPromptAppend: string;
  allowImages: boolean;
  abortSignal: AbortSignal;
  onTask?: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{ text: string; isError?: boolean }>;
}

function isAllowedHost(host: string | undefined): boolean {
  if (!host) return false;
  return /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host);
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? (JSON.parse(text) as Record<string, unknown>) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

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
  return { denied: false, path: norm.absPath };
}

function shouldAutoApproveForPi(mode: PermissionMode | undefined, toolName: string): boolean {
  if (isDesktopMcpTool(toolName)) return true;
  if (isPluginToolsMcpTool(toolName)) return true;
  if (!mode) return false;
  if (PI_READONLY_TOOLS.has(toolName)) return true;
  if (mode === "bypassPermissions" || mode === "dontAsk") return true;
  if (mode === "acceptEdits" || mode === "isolated") {
    return toolName === "write" || toolName === "edit";
  }
  return false;
}

export interface PiHostBridge {
  readonly url: string;
  readonly token: string;
  setTurnState(state: PiBridgeTurnState): void;
  setInitPayload(payload: PiBridgeInitPayload): void;
  close(): Promise<void>;
}

export async function startPiHostBridge(
  initialInit: PiBridgeInitPayload,
  initialTurn: PiBridgeTurnState,
): Promise<PiHostBridge> {
  const token = randomBytes(24).toString("hex");
  const prefix = `/pi-bridge/${token}`;
  let initPayload = initialInit;
  let turnState = initialTurn;
  let planModeActive = false;

  const handleToolCall = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const toolName = typeof body.toolName === "string" ? body.toolName : "";
    const rawInput =
      body.input && typeof body.input === "object"
        ? ({ ...(body.input as Record<string, unknown>) } as Record<string, unknown>)
        : {};
    let mutated = false;
    const { ctx, cwd, strict, isolated, sessionId, snapshots } = turnState;

    // 0. Strict Bot coordinator allowlist guard (runs before all mode auto-approvals).
    const coordPath = typeof rawInput.path === "string" ? rawInput.path : undefined;
    const coordCmd =
      toolName === "bash" && typeof rawInput.command === "string" ? rawInput.command : undefined;
    const coordGuard = botManager.guardCoordinatorToolCall(sessionId, {
      toolName,
      filePath: coordPath,
      command: coordCmd,
    });
    if (coordGuard.blocked) {
      return { block: true, reason: coordGuard.reason! };
    }

    // 1. Write / edit path guard + file snapshot pre-read.
    if (toolName === "write" || toolName === "edit") {
      const raw = rawInput.path;
      if (typeof raw === "string" && raw.length > 0) {
        const checked = guardToolPath(cwd, raw, strict);
        if (checked.denied) {
          return { block: true, reason: checked.message };
        }
        if (checked.path !== raw) {
          rawInput.path = checked.path;
          mutated = true;
        }
        await snapshots.recordPre(cwd, checked.path);
      }
    }

    // 2. Win32 WSL/MSYS read-path normalization (matches createMntNormalizingReadTool).
    if (process.platform === "win32" && toolName === "read") {
      const raw = rawInput.path;
      if (typeof raw === "string" && raw.length > 0) {
        const fixed = msysToWindowsPath(raw);
        if (fixed !== raw) {
          rawInput.path = fixed;
          mutated = true;
        }
      }
    }

    // 3. Project isolation read guard.
    if (isolated && PI_READONLY_TOOLS.has(toolName)) {
      const raw = rawInput.path;
      if (typeof raw === "string" && raw.length > 0) {
        const denial = guardReadPath(cwd, raw);
        if (denial) {
          return { block: true, reason: denial };
        }
      }
    }

    // 4. Bash command normalization + write-target guard.
    if (toolName === "bash") {
      const command = rawInput.command;
      if (typeof command === "string" && command.length > 0) {
        const normalized = normalizeBashCommand(command);
        if (normalized !== command) {
          rawInput.command = normalized;
          mutated = true;
        }
        const denial = guardBashCommand(cwd, normalized, strict);
        if (denial) {
          return { block: true, reason: denial };
        }
      }
    }

    // 5. Internal interactive / read-only tools bypass approval.
    if (
      toolName === "EnterPlanMode" ||
      toolName === "ExitPlanMode" ||
      toolName === "AskUserQuestion" ||
      toolName === "task" ||
      isReadOnlyBrowserTool(toolName) ||
      // mcode-plugins gates activation, `readonly` auto-allow, and `write`
      // approval inside PluginToolsMcpHost (no double-prompting here).
      isPluginToolsMcpTool(toolName) ||
      isAutomationMcpTool(toolName) ||
      isBotAutoApprovedMcpTool(toolName) ||
      shouldAutoApproveNotifyMcpTool(toolName, rawInput)
    ) {
      return mutated ? { updatedInput: rawInput } : {};
    }

    // 6. Browser navigation domain gate.
    if (isBrowserNavigateTool(toolName)) {
      const url = rawInput.url;
      if (typeof url === "string" && url.length > 0 && ctx.requestApproval) {
        const gate = await gateBrowserNavigation(url, {
          sessionId,
          mode: ctx.getPermissionMode?.(),
          requestApproval: ctx.requestApproval,
        });
        if (gate.allowed) {
          return mutated ? { updatedInput: rawInput } : {};
        }
        return { block: true, reason: gate.reason ?? "Denied by user" };
      }
    }

    // 7. Permission mode auto-approve (unless in plan mode, where mutating tools ask).
    const mode = ctx.getPermissionMode?.();
    if (!planModeActive && shouldAutoApproveForPi(mode, toolName)) {
      return mutated ? { updatedInput: rawInput } : {};
    }
    if (!planModeActive && ctx.isToolAlwaysAllowed?.(toolName)) {
      return mutated ? { updatedInput: rawInput } : {};
    }

    // 8. Host IPC approval prompt.
    if (!ctx.requestApproval) {
      return mutated ? { updatedInput: rawInput } : {};
    }
    const r = await ctx.requestApproval({
      requestId: randomUUID(),
      toolName,
      input: rawInput,
    });
    if (!r.allow) {
      return { block: true, reason: r.reason ?? "Denied by user" };
    }
    return mutated ? { updatedInput: rawInput } : {};
  };

  const server: Server = createServer(async (req, res) => {
    try {
      if (!isAllowedHost(req.headers.host)) {
        writeJson(res, 403, { error: "Forbidden host" });
        return;
      }
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!reqUrl.pathname.startsWith(prefix)) {
        writeJson(res, 404, { error: "Not found" });
        return;
      }
      const route = reqUrl.pathname.slice(prefix.length);

      if (req.method === "GET" && route === "/init") {
        writeJson(res, 200, initPayload);
        return;
      }

      if (req.method === "GET" && route === "/turn-config") {
        planModeActive = false;
        writeJson(res, 200, {
          systemPromptAppend: turnState.systemPromptAppend,
          allowImages: turnState.allowImages,
        });
        return;
      }

      if (req.method !== "POST") {
        writeJson(res, 405, { error: "Method not allowed" });
        return;
      }

      const body = await readJsonBody(req);

      if (route === "/tool-call") {
        const result = await handleToolCall(body);
        writeJson(res, 200, result);
        return;
      }

      if (route === "/ask-user-question") {
        const { ctx } = turnState;
        const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId : randomUUID();
        if (!ctx.requestUserInput) {
          writeJson(res, 200, { isError: true, text: "User input not available" });
          return;
        }
        const questions = parseQuestions(body.params);
        if (questions.length === 0) {
          writeJson(res, 200, { isError: true, text: "Malformed AskUserQuestion input: no valid questions" });
          return;
        }
        const decision = await ctx.requestUserInput({
          requestId: randomUUID(),
          toolUseId: toolCallId,
          questions,
        });
        if (decision.dismissed) {
          writeJson(res, 200, { isError: true, text: "用户关闭了提问,未提供答案,请继续当前任务" });
          return;
        }
        writeJson(res, 200, { text: formatAnswersForModel(decision.answers, questions) });
        return;
      }

      if (route === "/enter-plan-mode") {
        const { ctx, sessionId } = turnState;
        planModeActive = true;
        ctx.emit({ type: "mode.change", sessionId, mode: "plan", source: "model" });
        ctx.emit({ type: "plan.update", sessionId, plan: "", phase: "drafting" });
        writeJson(res, 200, {
          text: "已进入计划模式。你可以使用 read/grep/find/ls 等只读工具调研,也可以写文件或执行命令做验证(每个修改操作需用户审批)。调研完成后,调用 ExitPlanMode 提交你的计划。",
        });
        return;
      }

      if (route === "/exit-plan-mode") {
        const { ctx, sessionId } = turnState;
        const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId : randomUUID();
        const plan = typeof body.plan === "string" ? body.plan : "";
        ctx.emit({ type: "plan.update", sessionId, plan, phase: "ready" });
        try {
          if (!ctx.requestPlanApproval) {
            planModeActive = false;
            ctx.emit({ type: "mode.change", sessionId, mode: "default", source: "model" });
            writeJson(res, 200, { text: "计划审批不可用,已自动退出计划模式。" });
            return;
          }
          const decision = await ctx.requestPlanApproval({
            requestId: randomUUID(),
            plan,
            toolUseId: toolCallId,
          });
          if (decision.approved) {
            const finalPlan = decision.editedPlan ?? plan;
            planModeActive = false;
            ctx.emit({ type: "mode.change", sessionId, mode: "default", source: "model" });
            const feedback = decision.feedback?.trim();
            const feedbackText = feedback ? `\n\n用户调整意见:${feedback}` : "";
            writeJson(res, 200, { text: `计划已批准,开始执行:\n\n${finalPlan}${feedbackText}` });
            return;
          }
          const reason = decision.reason ?? "用户未提供理由";
          ctx.emit({ type: "plan.update", sessionId, plan, phase: "drafting" });
          writeJson(res, 200, {
            text: `计划被用户拒绝。原因:${reason}。你仍处于计划模式,请修改计划后重新调用 ExitPlanMode 提交。`,
          });
        } catch (err) {
          planModeActive = false;
          ctx.emit({ type: "plan.update", sessionId, plan: "", phase: "cleared" });
          ctx.emit({ type: "mode.change", sessionId, mode: "default", source: "model" });
          writeJson(res, 200, {
            isError: true,
            text: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (route === "/task") {
        const toolCallId = typeof body.toolCallId === "string" ? body.toolCallId : randomUUID();
        const params =
          body.params && typeof body.params === "object"
            ? (body.params as Record<string, unknown>)
            : {};
        if (!turnState.onTask) {
          writeJson(res, 200, { isError: true, text: "子代理功能不可用" });
          return;
        }
        const ac = new AbortController();
        const onOuterAbort = () => ac.abort(turnState.abortSignal.reason);
        if (turnState.abortSignal.aborted) {
          ac.abort(turnState.abortSignal.reason);
        } else {
          turnState.abortSignal.addEventListener("abort", onOuterAbort, { once: true });
        }
        req.on("close", () => {
          if (!res.writableEnded) ac.abort(new Error("tool call closed"));
        });
        try {
          const result = await turnState.onTask(toolCallId, params, ac.signal);
          writeJson(res, 200, result);
        } finally {
          turnState.abortSignal.removeEventListener("abort", onOuterAbort);
        }
        return;
      }

      writeJson(res, 404, { error: "Unknown route" });
    } catch (err) {
      writeJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind Pi host bridge");
  }
  const url = `http://127.0.0.1:${addr.port}${prefix}`;

  return {
    url,
    token,
    setTurnState(next) {
      turnState = next;
    },
    setInitPayload(next) {
      initPayload = next;
    },
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
