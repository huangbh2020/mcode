/**
 * Standalone external Pi extension materializer.
 *
 * When Mcode spawns `pi --mode rpc`, it passes `-e <temp-file.mjs>`. Because
 * the external `pi` CLI process runs outside Electron's `app.asar` and does
 * not share Mcode's bundle, this file emits a self-contained ESM module with
 * ZERO external package imports (using standard JSON Schema objects and global
 * `fetch` against `MCODE_PI_BRIDGE_URL`).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXTENSION_SOURCE = `// Auto-generated Mcode Pi CLI extension (do not edit).
const BRIDGE_URL = process.env.MCODE_PI_BRIDGE_URL;

async function bridgeGet(route) {
  const res = await fetch(BRIDGE_URL + route, { method: "GET" });
  if (!res.ok) {
    throw new Error("Mcode bridge GET " + route + " failed: " + res.status);
  }
  return await res.json();
}

async function bridgePost(route, body, signal) {
  const res = await fetch(BRIDGE_URL + route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok) {
    throw new Error("Mcode bridge POST " + route + " failed: " + res.status);
  }
  return await res.json();
}

export default async function mcodePiExtension(pi) {
  if (!BRIDGE_URL) return;

  const init = await bridgeGet("/init");

  // Inject user-configured provider API keys in memory (never written to disk).
  for (const p of init.providers ?? []) {
    try {
      pi.registerProvider(p.name, p.config);
    } catch {
      // Ignore invalid/unconfigured provider entries so one bad config doesn't abort startup.
    }
  }

  // Register Mcode's MCP servers (user ~/.mcode/.claude.json, allowlisted .mcp.json,
  // and in-process browser / orchestrator / desktop HTTP MCP servers).
  for (const m of init.mcpServers ?? []) {
    try {
      pi.registerMcpServer(m.name, m.config);
    } catch {
      // Ignore conflict or invalid server config; extension_error / diagnostics surface if critical.
    }
  }

  // Guard + normalize + file-snapshot + host approval for every tool call.
  pi.on("tool_call", async (event) => {
    const res = await bridgePost("/tool-call", {
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      input: event.input,
    });
    if (res && res.updatedInput && event.input && typeof event.input === "object") {
      Object.assign(event.input, res.updatedInput);
    }
    if (res && res.block) {
      return { block: true, reason: res.reason || "Denied by user" };
    }
  });

  // Per-turn system prompt injection + user-attached image capability patch.
  pi.on("before_agent_start", async (event, ctx) => {
    const cfg = await bridgeGet("/turn-config");
    if (cfg.allowImages && ctx && ctx.model) {
      const cur = Array.isArray(ctx.model.input) ? ctx.model.input : [];
      if (!cur.includes("image")) {
        ctx.model.input = [...cur, "image"];
      }
    }
    const append = typeof cfg.systemPromptAppend === "string" ? cfg.systemPromptAppend.trim() : "";
    if (!append) return;
    const base = event.systemPrompt || "";
    return { systemPrompt: base ? base + "\\n\\n" + append : append };
  });

  // Native AskUserQuestion tool.
  pi.registerTool({
    name: "AskUserQuestion",
    label: "Ask User Question",
    description:
      "Ask the user a question when you need information or a decision. " +
      "Provide a clear question and 2-4 options the user can choose from. " +
      "After calling this tool, STOP and wait for the user's answer.",
    promptSnippet: "AskUserQuestion: ask the user a question with selectable options",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              header: { type: "string", description: "A short label for the question" },
              question: { type: "string", description: "The full question text" },
              multiSelect: { type: "boolean", description: "Whether the user can select multiple options" },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string", description: "The option label" },
                    description: { type: "string", description: "Why this option, or its consequence" },
                  },
                  required: ["label"],
                },
              },
            },
            required: ["header", "question", "multiSelect", "options"],
          },
        },
      },
      required: ["questions"],
    },
    async execute(toolCallId, params) {
      const r = await bridgePost("/ask-user-question", { toolCallId, params });
      if (r.isError) throw new Error(r.text || "AskUserQuestion failed");
      return { content: [{ type: "text", text: r.text || "" }], details: {} };
    },
  });

  // Plan mode tools.
  pi.registerTool({
    name: "EnterPlanMode",
    label: "Enter Plan Mode",
    description:
      "进入计划模式。在计划模式中你可以进行只读探索(读文件、搜索)来调研问题,也可以写文件/执行命令做验证——" +
      "但每个修改操作都需要用户审批。充分调研后,调用 ExitPlanMode 提交你的执行计划给用户审批。" +
      "适用于复杂任务或涉及重要修改的场景。",
    promptSnippet: "EnterPlanMode: 进入计划模式,调研+验证(写操作需审批),完成后用 ExitPlanMode 提交",
    parameters: { type: "object", properties: {} },
    async execute() {
      const r = await bridgePost("/enter-plan-mode", {});
      return { content: [{ type: "text", text: r.text || "" }], details: {} };
    },
  });

  pi.registerTool({
    name: "ExitPlanMode",
    label: "Exit Plan Mode",
    description:
      "提交你的执行计划给用户审批。用户可以批准(退出计划模式开始执行)、拒绝(留在计划模式修改计划)或编辑计划内容。" +
      "调用此工具后会暂停等待用户决策。计划应为结构化的 Markdown 文本,包含目标、步骤和影响范围。",
    promptSnippet: "ExitPlanMode({plan}): 提交计划给用户审批,批准后退出计划模式",
    parameters: {
      type: "object",
      properties: {
        plan: { type: "string", description: "完整的执行计划(Markdown 格式),包含目标、步骤、影响范围" },
      },
      required: ["plan"],
    },
    async execute(toolCallId, params) {
      const r = await bridgePost("/exit-plan-mode", { toolCallId, plan: params && params.plan });
      if (r.isError) throw new Error(r.text || "ExitPlanMode failed");
      return { content: [{ type: "text", text: r.text || "" }], details: {} };
    },
  });

  // Subagent delegation tool (top-level sessions only, one level deep).
  if (!init.isChild) {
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
      parameters: {
        type: "object",
        properties: {
          description: { type: "string", description: "单个任务模式的简短描述(用于进度显示)" },
          prompt: { type: "string", description: "单个任务模式:交给子代理的完整任务指令" },
          tasks: {
            type: "array",
            description: "并行模式:多个任务同时派发(上限 8,并发 4)",
            items: {
              type: "object",
              properties: {
                description: { type: "string", description: "任务简短描述" },
                prompt: { type: "string", description: "完整任务指令(自包含,子代理看不到对话历史)" },
              },
              required: ["description", "prompt"],
            },
          },
        },
      },
      async execute(toolCallId, params, signal) {
        const r = await bridgePost("/task", { toolCallId, params }, signal);
        return {
          content: [{ type: "text", text: r.text || "(子代理无输出)" }],
          details: {},
          ...(r.isError ? { isError: true } : {}),
        };
      },
    });
  }
}
`;

let cachedExtensionPath: string | null = null;

/**
 * Materialize the standalone Mcode Pi extension into a deterministic temp
 * path (keyed by content hash) and return its path for `-e <path>`.
 */
export function ensurePiMcodeExtensionFile(): string {
  if (cachedExtensionPath && existsSync(cachedExtensionPath)) {
    return cachedExtensionPath;
  }
  const hash = createHash("sha256").update(EXTENSION_SOURCE).digest("hex").slice(0, 12);
  const dir = join(tmpdir(), "mcode-pi-ext");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `mcode-pi-${hash}.mjs`);
  if (!existsSync(filePath)) {
    writeFileSync(filePath, EXTENSION_SOURCE, { encoding: "utf8", mode: 0o600 });
  }
  cachedExtensionPath = filePath;
  return filePath;
}
