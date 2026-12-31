/**
 * Canonical authoring prompt injected when the user invokes the built-in
 * `/plugin` slash command.
 *
 * Shared between renderer (`ChatPane.tsx` send-time rewrite) and main
 * (`ClaudeAgentSdkProvider.ts` safety fallback) so there is a single source of
 * truth and zero always-on system-prompt overhead when `/plugin` is not used.
 */

export const MCODE_PLUGIN_AUTHOR_SPEC = `你正在为 **Mcode 插件平台 v2（应用扩展层）** 创建或修改插件。请严格遵循以下规范，确保生成后无需构建步骤即可直接挂载运行：

## 1. 目录与文件约定
- 默认在当前项目下创建目录：\`mcode-plugins/<id>/\`（若用户指定了目录或要修改已有插件，则按用户指定路径操作）。
- 插件根目录下必须包含 \`mcode-plugin.json\`；所有引用的文件必须落在插件根目录内（严禁 \`../\` 或符号链接）。
- 建议为面板插件配一个使用 \`stroke="currentColor"\` 的单色 \`icon.svg\`（自动适配 Mcode 浅色/深色主题与高亮色），它会直接显示在 Mcode 右侧边栏与主编辑区 Tab 上。

## 2. \`mcode-plugin.json\` 严格规范（禁止任何未知字段！）
- \`id\`（必填）：匹配 \`^[A-Za-z0-9][A-Za-z0-9._-]*$\`（**不要写 \`publisher\` 字段**，宿主会按来源自动推导为 \`local\`）。
- \`version\`（必填）：严格 semver，如 \`"1.0.0"\`。
- \`displayName\`（必填）：字符串或 \`{ "zh": "中文名", "en": "English Name" }\`。
- \`description\`（可选）：字符串或 \`{ "zh": "...", "en": "..." }\`。
- \`icon\`（可选）：默认图标（插件内相对路径如 \`"icon.svg"\` / \`"icon.png"\` ≤64KB、内置名如 \`"todo"\`/\`"database"\`/\`"sql"\`/\`"board"\`/\`"code"\`/\`"terminal"\`/\`"chart"\`/\`"clock"\`/\`"globe"\`/\`"notes"\`/\`"puzzle"\`，或 Emoji）。
- \`engines\`（可选）：\`{ "mcode": ">=0.1.0" }\`。
- \`pluginApi\`（P2+ 推荐）：\`1\`。
- \`execution\`（必填，按最小权限选档）：
  - \`"data"\`：纯编辑器主题 / 终端主题 / Monarch 语法高亮（仅允许 \`themes:apply\`、\`syntaxes:apply\`）。
  - \`"sandboxed-ui"\`：隔离沙箱面板或自定义编辑器（不能外连网络、无 Node/本地进程）。
  - \`"trusted-worker"\`：需要连接数据库（SQLite/MySQL/PostgreSQL/Redis）、发 HTTP/WebSocket 请求、访问本地文件系统或执行 CLI 时选用，**必须同时声明 \`"main": "worker.mjs"\`**。
- \`capabilities\`（必填数组，只申请实际用到的最小集合）：
  - \`"themes:apply"\` | \`"syntaxes:apply"\` | \`"ui:panel"\`（声明 \`panels\` 必带）| \`"ui:editor"\`（声明 \`customEditors\` 必带）| \`"workspace:read"\` | \`"session:read"\` | \`"terminal:send"\` | \`"storage:own"\` | \`"settings:own"\` | \`"shell:openExternal"\` | \`"chat:mention"\`（仅 \`trusted-worker\`，声明 \`contributes.mentions\` 必带）| \`"chat:tools"\`（仅 \`trusted-worker\`，向主对话 AI 注册受控工具）| \`"ai:complete"\`（\`sandboxed-ui\` / \`trusted-worker\`，复用宿主模型轻量单轮生成）| \`"notifications:webhook"\`（\`sandboxed-ui\` / \`trusted-worker\`，复用宿主全局已配置的 Webhook 渠道发送通知）。
- \`panels\`（可选数组）：每项 \`{ "id", "title", "entry": "panel.html", "icon"?: "icon.svg", "allowMainTab"?: true, "defaultPlacement"?: "sidebar" | "mainTab" }\`。
  - 注意：\`defaultPlacement: "mainTab"\` **必须**同时设 \`allowMainTab: true\`；宽屏工具（SQL 工作台、看板、API 调试、表格等）建议开启 \`allowMainTab: true\`。
- \`customEditors\`（可选数组）：每项 \`{ "id", "title"?, "extensions": [".ext"], "entry": "editor.html", "contentKind": "text" | "bytes", "readOnly"?: boolean }\`（优先级低于内建 \`.md\`/图片/视频；\`contentKind: "bytes"\` 默认只读，\`readOnly: true\` 或二进制文档会隐藏宿主外框的源码编辑切换与保存按钮）。
- \`settings\`（可选数组）：每项 \`{ "key", "title", "description"?, "type": "string" | "number" | "boolean" | "select", "default", "options"?: [{ "value", "label" }], "sensitive"?: boolean }\`。
- \`contributes\`（可选）：\`{ "themes"?: { "editor"?: [{ "id", "name"?, "path", "dark" }], "terminal"?: [{ "id", "name"?, "path", "dark"? }] }, "syntaxes"?: [{ "id", "extensions", "path", "aliases"? }], "mentions"?: [{ "id", "prefix", "title", "description"?, "icon"? }] }\`。
  - \`mentions[].prefix\` 须匹配 \`^[a-z][a-z0-9_-]{0,23}$\`，禁用保留词 \`file\`/\`folder\`/\`code\`/\`web\`/\`session\`；多插件冲突时宿主自动消歧为 \`<pluginId>.<prefix>\`。
- \`main\`（仅 \`trusted-worker\` 必填）：Node worker 入口相对路径，如 \`"worker.mjs"\`。

## 3. 前端沙箱与实时转译规则
- \`panel.html\` 可直接 \`<script type="module" src="./app.ts"></script>\`（支持 \`.ts\` / \`.tsx\` / \`.jsx\` / \`.js\`，主进程内置 Sucrase 实时转译，单文件 ≤1MB，**无需构建步骤**）。
- **零外部 npm 依赖**：沙箱跳过 \`node_modules\`，请使用原生 DOM / HTML / CSS / Canvas / SVG / WebAssembly 编写清晰轻量的前端代码。
- **网络封闭**：\`sandboxed-ui\` 强制 CSP \`connect-src 'none'\` 且拦截一切外连（含 \`localhost\`）；若需求涉及网络请求、数据库或本地命令，请改用 \`execution: "trusted-worker"\` 在 \`worker.mjs\` 中执行，前端通过 \`mcode.plugin.request\` 通信。
- 样式请同时支持浅色与深色（读取 \`colorScheme\` 并监听 \`theme.changed\` 切换 \`html.dark\`），并在 \`allowMainTab: true\` 时根据 \`placement === "mainTab"\` vs \`"sidebar"\` 自适应宽/窄布局。

## 4. \`window.mcode\` Host API（\`pluginApi: 1.2\`，预注入冻结对象）
- \`await mcode.host.call("app.readContext")\` → \`{ appVersion, pluginApi, locale: "zh"|"en", colorScheme: "light"|"dark", placement?: "sidebar"|"mainTab" }\`
- \`await mcode.host.call("project.list")\`（需 \`workspace:read\`）→ \`{ projects: [{ id, name, path }] }\`
- \`await mcode.host.call("session.list")\`（需 \`session:read\`）→ \`{ sessions: [{ id, projectId, title, providerId, status }] }\`
- \`await mcode.host.call("terminal.sendText", { terminalId, text })\`（需 \`terminal:send\`）
- \`await mcode.storage.get(key)\` / \`set(key, value)\` / \`delete(key)\` / \`watch(cb)\`（需 \`storage:own\`，单值 ≤64KiB，总计 ≤4MiB）
- \`await mcode.settings.get(key?)\` / \`set(values)\`（需 \`settings:own\`）
- \`await mcode.host.call("shell.openExternal", { url })\`（需 \`shell:openExternal\` + 点击手势）
- \`await mcode.host.call("ai.complete", { system?, prompt, maxTokens?, purpose? })\`（需 \`ai:complete\`；UI 面板调用需点击手势，Prompt ≤32KiB，\`maxTokens\` ≤2048，单插件限流 20 次/分钟；不写入主会话列表）
- \`await mcode.host.call("notifications.listWebhooks")\`（需 \`notifications:webhook\`）→ \`{ channels: [{ id, name, kind }] }\`（仅返回已启用渠道的元信息，**绝不暴露** Webhook URL 或密钥；\`panel\` / \`editor\` / \`worker\` 均可调用）
- \`await mcode.host.call("notifications.sendWebhook", { channelId?, channelIds?, title, markdown })\`（需 \`notifications:webhook\`；不传 \`channelId\`/\`channelIds\` 时广播到全部已启用渠道；UI 面板调用需点击手势，\`worker\` 可通过 \`bridge.host.call("notifications.sendWebhook", ...)\` 在后台定时提醒或触发器中直接调用；标题 ≤256B、正文 ≤8KiB、单插件限流 10 次/分钟；消息会自动附带来源插件名；严禁在插件设置里要求用户重复填写钉钉/飞书/企微 Webhook 地址，优先复用本宿主能力！）
- 事件订阅：\`mcode.on("theme.changed", ({ colorScheme }) => ...)\`、\`mcode.on("project.changed", ({ projects }) => ...)\`、\`mcode.on("session.status.changed", ({ sessionId, status }) => ...)\`、\`mcode.on("worker.event", ({ event, payload }) => ...)\`
- 自定义编辑器（P2.5）：\`const ses = mcode.editor.session({ decode?, encode?, merge?, debounceMs?, onExternalChange? }); await ses.open(); ses.edit(val);\`（插件永远拿不到文件路径，只处理内容）
- 可信 Worker（P3 \`trusted-worker\`）与 AI 联动（\`pluginApi: 1.2\`）：
  - 前端调用：\`await mcode.plugin.request("methodName", params)\` / \`await mcode.plugin.post("eventName", payload)\`
  - \`worker.mjs\` 模板（运行在独立 Node \`utilityProcess\`）：
    \`\`\`js
    export function activate(bridge) {
      bridge.panels.handle("methodName", async (params) => ({ ok: true }));
      // 需 chat:mention：主聊天框 @<prefix>: 搜索与上下文注入（无需改宿主代码；单条 ≤32KiB，合计 ≤96KiB，搜索超时 2s，解析超时 3s）
      bridge.mentions.register("id", {
        async search(query, { signal, limit }) { return []; },
        async resolve(itemId, { signal }) { return { contextText: "...", suggestedTools: [] }; },
      });
      // 需 chat:tools：向全部 5 个宿主 Provider（Claude / Pi / Antigravity / OpenCode / Codex）统一注册受控工具
      // - 宿主通过单一 loopback HTTP MCP（mcode-plugins）暴露，命名空间 plugin_<pluginId>_<name>（^[a-z][a-z0-9_]{1,47}$），返回 ≤64KiB，超时 30s
      // - activation: "on-mention"（推荐默认，仅本会话 @ 提及本插件后激活）| "always"（无需 @ 即可用，宿主每轮预启动 worker 发现）
      // - riskLevel: "readonly"（全 Provider 全模式免审批放行）| "write"（统一经宿主审批卡，支持本会话始终允许；无审批桥时 fail-closed）
      bridge.tools.register(
        { name: "my_tool", description: "...", inputSchema: { type: "object", properties: {} }, riskLevel: "readonly", activation: "on-mention" },
        async (args, { sessionId, signal }) => ({ content: "..." }),
      );
      // 唤起并聚焦本插件面板（如 AI 提议写操作时拉起确认弹窗，需 ui:panel）
      // await bridge.panels.reveal("panelId", { placement: "mainTab" });
      bridge.onDispose(() => {});
    }
    \`\`\`
  - **零改宿主代码原则**：严禁要求修改 Mcode 宿主源码来接入新插件；所有对外能力必须通过 \`mcode-plugin.json\`（\`contributes.mentions\` + \`capabilities\`）与 \`worker.mjs\`（\`bridge.mentions.register\` / \`bridge.tools.register\`）声明，建议在 \`resolve()\` 中返回 \`suggestedTools\`（填写完整 \`plugin_<pluginId>_<name>\`）引导模型优先调用对应工具。
  - **工具设计规范**：① 工具名使用简短小写下划线（\`list_items\` / \`get_item\` / \`create_item\` / \`update_item\` / \`delete_item\`）；② 所有写操作必须标 \`riskLevel: "write"\` 并提供清晰的 \`description\`（会直接展示在审批卡中）；③ 返回精简纯文本（JSON 或 Markdown），避免倾倒大段无关数据。

## 5. 完成交付要求
1. 写完所有文件后，逐项自查 \`mcode-plugin.json\` 是否存在未知键、\`capabilities\` 与功能是否匹配、所有引用文件（\`entry\` / \`icon\` / \`main\`）是否存在。
2. 在回复末尾明确告知用户生成的插件目录路径，并提醒用户点击 Mcode **顶部工具栏拼图图标（应用扩展）**，点击提示卡中的 **「挂载并审查」**（或「开发文件夹…」选择该目录）批准后即可在右侧边栏看到专属图标并开始使用。`;

/** Build the full prompt sent to the model for a `/plugin` command invocation. */
export function buildPluginAuthorPrompt(userRequest: string): string {
  const body = userRequest.trim();
  if (!body) {
    return `${MCODE_PLUGIN_AUTHOR_SPEC}\n\n---\n\n用户尚未描述具体插件需求，请先用简洁的一两句话询问用户想做什么样的 Mcode 插件（例如：待办事项、SQL 查询工具、JSON 工具、主题/语法包或某类文件的可视化编辑器）。`;
  }
  return `${MCODE_PLUGIN_AUTHOR_SPEC}\n\n---\n\n## 用户需求\n${body}`;
}
