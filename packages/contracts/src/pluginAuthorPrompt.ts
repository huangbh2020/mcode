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
  - \`"themes:apply"\` | \`"syntaxes:apply"\` | \`"ui:panel"\`（声明 \`panels\` 必带）| \`"ui:editor"\`（声明 \`customEditors\` 必带）| \`"workspace:read"\` | \`"session:read"\` | \`"terminal:send"\` | \`"storage:own"\` | \`"settings:own"\` | \`"shell:openExternal"\`。
- \`panels\`（可选数组）：每项 \`{ "id", "title", "entry": "panel.html", "icon"?: "icon.svg", "allowMainTab"?: true, "defaultPlacement"?: "sidebar" | "mainTab" }\`。
  - 注意：\`defaultPlacement: "mainTab"\` **必须**同时设 \`allowMainTab: true\`；宽屏工具（SQL 工作台、看板、API 调试、表格等）建议开启 \`allowMainTab: true\`。
- \`customEditors\`（可选数组）：每项 \`{ "id", "title"?, "extensions": [".ext"], "entry": "editor.html", "contentKind": "text" | "bytes" }\`（优先级低于内建 \`.md\`/\`.pdf\`/图片/视频）。
- \`settings\`（可选数组）：每项 \`{ "key", "title", "description"?, "type": "string" | "number" | "boolean" | "select", "default", "options"?: [{ "value", "label" }], "sensitive"?: boolean }\`。
- \`contributes\`（可选）：\`{ "themes"?: { "editor"?: [{ "id", "name"?, "path", "dark" }], "terminal"?: [{ "id", "name"?, "path", "dark"? }] }, "syntaxes"?: [{ "id", "extensions", "path", "aliases"? }] }\`。
- \`main\`（仅 \`trusted-worker\` 必填）：Node worker 入口相对路径，如 \`"worker.mjs"\`。

## 3. 前端沙箱与实时转译规则
- \`panel.html\` 可直接 \`<script type="module" src="./app.ts"></script>\`（支持 \`.ts\` / \`.tsx\` / \`.jsx\` / \`.js\`，主进程内置 Sucrase 实时转译，单文件 ≤1MB，**无需构建步骤**）。
- **零外部 npm 依赖**：沙箱跳过 \`node_modules\`，请使用原生 DOM / HTML / CSS / Canvas / SVG / WebAssembly 编写清晰轻量的前端代码。
- **网络封闭**：\`sandboxed-ui\` 强制 CSP \`connect-src 'none'\` 且拦截一切外连（含 \`localhost\`）；若需求涉及网络请求、数据库或本地命令，请改用 \`execution: "trusted-worker"\` 在 \`worker.mjs\` 中执行，前端通过 \`mcode.plugin.request\` 通信。
- 样式请同时支持浅色与深色（读取 \`colorScheme\` 并监听 \`theme.changed\` 切换 \`html.dark\`），并在 \`allowMainTab: true\` 时根据 \`placement === "mainTab"\` vs \`"sidebar"\` 自适应宽/窄布局。

## 4. \`window.mcode\` Host API（\`pluginApi: 1\`，预注入冻结对象）
- \`await mcode.host.call("app.readContext")\` → \`{ appVersion, pluginApi, locale: "zh"|"en", colorScheme: "light"|"dark", placement?: "sidebar"|"mainTab" }\`
- \`await mcode.host.call("project.list")\`（需 \`workspace:read\`）→ \`{ projects: [{ id, name, path }] }\`
- \`await mcode.host.call("session.list")\`（需 \`session:read\`）→ \`{ sessions: [{ id, projectId, title, providerId, status }] }\`
- \`await mcode.host.call("terminal.sendText", { terminalId, text })\`（需 \`terminal:send\`）
- \`await mcode.storage.get(key)\` / \`set(key, value)\` / \`delete(key)\` / \`watch(cb)\`（需 \`storage:own\`，单值 ≤64KiB，总计 ≤4MiB）
- \`await mcode.settings.get(key?)\` / \`set(values)\`（需 \`settings:own\`）
- \`await mcode.host.call("shell.openExternal", { url })\`（需 \`shell:openExternal\` + 点击手势）
- 事件订阅：\`mcode.on("theme.changed", ({ colorScheme }) => ...)\`、\`mcode.on("project.changed", ({ projects }) => ...)\`、\`mcode.on("session.status.changed", ({ sessionId, status }) => ...)\`、\`mcode.on("worker.event", ({ event, payload }) => ...)\`
- 自定义编辑器（P2.5）：\`const ses = mcode.editor.session({ decode?, encode?, merge?, debounceMs?, onExternalChange? }); await ses.open(); ses.edit(val);\`（插件永远拿不到文件路径，只处理内容）
- 可信 Worker（P3 \`trusted-worker\`）：
  - 前端调用：\`await mcode.plugin.request("methodName", params)\` / \`await mcode.plugin.post("eventName", payload)\`
  - \`worker.mjs\` 模板（运行在独立 Node \`utilityProcess\`）：
    \`\`\`js
    export function activate(bridge) {
      bridge.panels.handle("methodName", async (params) => {
        return { ok: true };
      });
      bridge.onDispose(() => {});
    }
    \`\`\`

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
