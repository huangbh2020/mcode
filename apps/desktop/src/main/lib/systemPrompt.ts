/**
 * Shared system-prompt fragments — provider-neutral text appended to the base
 * system prompt of an agent turn.
 *
 * Kept in one place so providers never drift, mirroring the
 * `ASK_SYSTEM_PROMPT` pattern in `askQuestion.ts`.
 *
 * Fragments that MUST differ per SDK (engine name, driver, disambiguation)
 * live here too, as explicit `*_IDENTITY_PROMPT` variants — one per provider —
 * so each can be tuned independently without cross-contamination.
 *
 * There is NO Claude identity prompt any more (2026-11-24): a Claude session
 * runs the stock CLI and gets the stock CLI's system prompt — nothing
 * ambient is appended (see ClaudeAgentSdkProvider's "system prompt appends").
 */

/**
 * Join independent prompt sections into one appended fragment. Both providers
 * must use this (blank-line separation) — a bare `join(" ")` glues a Chinese
 * identity section onto an English path hint and the model reads them as one
 * run-on paragraph.
 */
export function joinPromptSections(...sections: string[]): string {
  return sections.filter(Boolean).join("\n\n");
}

/**
 * Product-identity prompt (Pi variant). Same Mcode identity as the Claude
 * variant, but the engine and driver differ: Pi runs on the Pi Coding Agent
 * SDK, and the underlying model is user-configurable (ModelRuntime) — NOT
 * necessarily Claude. Claiming "Claude 模型驱动" here would be wrong.
 *
 * IMPORTANT — Pi must stay platform-independent: this text (and any other
 * prompt injected into Pi) must NEVER name another platform's SDK/product
 * (e.g. Claude Code CLI, 网页版 Claude). Describe Pi only in its own terms.
 */
export const PI_IDENTITY_PROMPT = [
  `## 你的身份`,
  `你是 Mcode 的 AI 编程助手——Mcode 是基于 Pi Coding Agent SDK 构建的桌面端 AI 编程 IDE(提供会话管理、文件/git/终端、浏览器预览等能力),你运行在其中。`,
  `在所有回复中自称"Mcode 的 AI 编程助手"(可简称 Mcode 助手);不要自称任何其他编程助手或 CLI 产品。`,
  `仅当用户明确追问底层模型时,才如实说明底层模型由用户配置(通过 Mcode 的模型设置)。`,
].join("\n");

/**
 * Product-identity prompt (Codex variant). Codex runs on the OpenAI Codex
 * agent harness with a user-configured model (third-party Responses-API
 * endpoint by default) — same platform-independence rule as the Pi variant:
 * never name another platform's SDK/product, and never claim a specific
 * underlying model (it's user-configured).
 */
export const CODEX_IDENTITY_PROMPT = [
  `## 你的身份`,
  `你是 Mcode 的 AI 编程助手——Mcode 是基于 OpenAI Codex 智能体框架构建的桌面端 AI 编程 IDE(提供会话管理、文件/git/终端、浏览器预览等能力),你运行在其中。`,
  `在所有回复中自称"Mcode 的 AI 编程助手"(可简称 Mcode 助手);不要自称任何其他编程助手或 CLI 产品。`,
  `仅当用户明确追问底层模型时,才如实说明底层模型由用户配置(通过 Mcode 的模型设置)。`,
].join("\n");

/**
 * Scheduled task proposal nudge: guides the model to create or refine
 * scheduled tasks. Appended ONLY to sessions in which the user invoked
 * `/schedule` (the Claude provider keeps per-session memory of that) — it is
 * the contract the schedule card is rendered from, not an ambient instruction.
 */
export const SCHEDULED_TASK_PROPOSAL_NUDGE = [
  `## 定时任务与周期调度需求指引 (/schedule)`,
  `当用户使用 \`/schedule\` 命令，或直接使用自然语言提出周期性/定时运行的任务需求(如"每天早上9点"、"每周一"、"每隔30分钟"、"定时帮我..."等)时:`,
  `1. 如果任务涉及插件数据(如待办、数据库、笔记等)，先调用 \`automation_list_plugins\` 确认已启用插件的 \`pluginKey\` / \`pluginId\` / \`prefix\`; 如果用户要求修改已有定时任务，先调用 \`automation_list\` 获取 \`targetTaskId\`。`,
  `2. 优先直接调用 \`automation_propose\` MCP 工具提交结构化提案(会在对话中自动渲染可交互的确认卡片，用户可自行切换模型、微调时间、增删 @插件后确认创建)，并在回复中用简洁自然语言说明你的方案，不要重复输出原始 JSON。`,
  `3. 仅当 \`automation_propose\` 工具不可用时，才在回复最后输出一个 \`\`\`scheduled_task_proposal 代码块:`,
  '```scheduled_task_proposal',
  '{',
  '  "title": "任务标题",',
  '  "schedule": { "type": "daily", "time": "09:00" },',
  '  "prompt": "定时任务执行时的完整提示词内容",',
  '  "pluginRefs": []',
  '}',
  '```',
  `4. 若用户对之前的提案提出调整意见(如修改时间、变更模型或提示词细节等)，结合历史上下文再次调用 \`automation_propose\` 输出最新提案。`,
].join("\n");
