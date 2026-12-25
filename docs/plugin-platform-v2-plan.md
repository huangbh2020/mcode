# Mcode 插件平台 v2（应用扩展层）技术实现方案

> 状态：设计稿（未实施）
> 日期：2026-12-03
> 前置阅读：[`plugin-feasibility.md`](plugin-feasibility.md)（v1，agent 投递插件，已上线）、[`tech-stack.md`](tech-stack.md)
> 设计参考：stablyai/orca（MIT）的插件平台设计——**只借鉴设计与规范，不复用代码**（其实现深耦合 @orca/process-host 等自有架构；其 `docs/reference/plugin-*.md` 8 篇 + JSON schema 同为 MIT，可作为规范对照物）

---

## 0. 一页摘要

Mcode plugin v1 解决的是「给 agent 投递技能/命令/MCP」（兼容 Claude 插件生态）；v2 解决的是另一件事：**扩展 Mcode 应用本身**——编辑器主题、终端主题、语法高亮、面板、自定义编辑器。两者安装管线可复用，运行模型完全不同，互不干扰。

按 execution 档分四期引入，每期独立可发布：

| 期 | execution 档 | 内容 | 规模 |
|---|---|---|---|
| P1 | `data` | 编辑器主题 / 终端主题 / 语法高亮（纯数据，一键装） | ~1-2 周 |
| P2 | `sandboxed-ui` | 面板：隔离 frame（`mcode-plugin-frame://` + per-plugin origin）+ 最小 host API | ~3-6 周 |
| P2.5 | `sandboxed-ui` | 自定义编辑器（复用 P2 frame 设施，加 document 同步协议） | ~1-2 周 |
| P3 | `trusted-worker` | 独立 Node worker 进程（可选，无面板生态需求前不做） | ~2-3 周 |

**刻意不做**（Orca 有但 Mcode 现阶段不需要）：catalog 钉 commit SHA + contentHash 的供应链体系、自动更新 12h 冷却 + kill-list、`orca plugin shot` 隐藏窗口截图工具链（替代方案见 §8.4）。v1 的人工审查模型 + 市场管线在当前生态规模下足够。

---

## 1. 背景与定位

### 1.1 v1 与 v2 的关系

| | plugin v1（2026-09-09 上线） | plugin v2（本方案） |
|---|---|---|
| 插件目标 | 给 agent 投递：skills 进 `/` 菜单、commands/agents 解析展示、MCP 命名空间注入 | 扩展 Mcode 应用：主题/语法/面板/编辑器 |
| 清单格式 | 兼容 Claude 三格式（`.claude-plugin` / `.zcode-plugin` / `.codex-plugin`） | 自有 `mcode-plugin.json`（设计同构 Orca，格式不兼容——见 §12 开放问题 1） |
| 代码执行 | 无（只投递文件路径；hooks 解析展示但永不执行） | P2 起有代码执行（frame 沙箱内） |
| 安装根 | `~/.mcode/plugins/<name>/<version>/` | `~/.mcode/plugin-apps/<publisher>.<id>/`（独立树，零干扰） |
| 运行时 | 每回合 provider 现查现扫 | P1 纯静态读取；P2 起常驻 frame |

v2 **不动 v1 的任何行为**。设置页的「插件」面板（两层页签）追加第三层入口「应用扩展」，或独立面板。

### 1.2 目标

- P1：主题/语法类插件即装即用，安装即生效，无需审批弹窗
- P2：面板插件跑在进程/存储/origin 三重隔离的 frame 里，只能通过版本化的 host API 触达宿主
- 全程：权限模型 = execution 档 × capabilities × 指纹审批；升级权限必须重新批准
- 开发体验：dev 文件夹热重载；类型定义先行；**让 Mcode 里的 Claude 会话当插件作者**（见 §8.4）

### 1.3 非目标

- 不做 catalog 供应链体系（SHA+hash 钉版、自动更新冷却、下架名单）——生态起来之前是过度设计
- 不做 P2 就上 worker 进程、不做跨 worker RPC 广播
- 不做移动端/web 壳支持（与 GitHub 面板同边界：纯桌面，webApi 桩 `webUnsupported`）
- 不兼容 Orca/Claude 的应用扩展插件格式（v1 兼容的是 agent 插件格式，两者无关）

---

## 2. 总体架构

```
Renderer (React 19, sandbox)
  PluginsPanel v2（设置页）          PluginPanelHost（右栏 "plugins" 全局 tab ‖ 主编辑区合成 Tab）
        │  IPC (zod)                       │  <webview> guest（单实例承载）
        ▼                                  ▼  mcode-plugin-frame://<key>/panel.html
Main (Node.js)
  ├── pluginApp/                       ── 新模块目录（main/pluginApp/）
  │   ├── manifest.ts                  清单解析 + zod 校验 + 尺寸限制
  │   ├── store.ts                     安装树扫描 + 状态/审批持久化（settings 表）
  │   ├── approval.ts                  execution × capabilities × 指纹
  │   ├── install.ts                   复用 v1 安装管线（git/zip/本地/市场）
  │   ├── devFolders.ts                dev 目录挂载 + fs.watch 热重载
  │   ├── frameProtocol.ts             mcode-plugin-frame:// 协议 handler（源服务 + 网络封闭）
  │   ├── transpiler.ts                Sucrase TS/TSX 转译（worker_threads，1MB/文件帽）
  │   └── hostApi/                     host API 方法表（surface × capability 门控）
  ├── preload/index.ts                 window.api.pluginApps.* 白名单
  └── data 档挂载点
      ├── editorThemes.ts              Monaco 主题条目合并
      ├── TerminalView                 xterm ITheme 合并
      └── monaco 语言注册              Monarch 语法注册
```

数据流（P2）：

```
webview guest (origin: mcode-plugin-frame://<key>)
  └─ window.mcode.host.call(method, params, {signal})   ← 预注入的冻结桥
       └─ preload bridge (ipcRenderer.invoke)            ← 每调用带 pluginKey + surface
            └─ main hostApi/methods.ts                   ← zod 校验 + capability 检查 + 执行
```

---

## 3. 插件格式（manifest v2）

### 3.1 清单

根文件 `mcode-plugin.json`，带 `$schema` 指向仓库内 `docs/schemas/mcode-plugin.v1.schema.json`（发布 JSON schema 供编辑器补全）。

```jsonc
{
  "$schema": "./mcode-plugin.v1.schema.json",
  "id": "gleam-syntax",                    // PLUGIN_NAME_RE 复用 v1 校验
  "version": "1.2.0",                      // semver
  "displayName": { "zh": "Gleam 语法", "en": "Gleam Syntax" },
  "description": { "zh": "…", "en": "…" },
  "engines": { "mcode": ">=0.5.0" },       // 应用最低版本；宿主按实际使用字段的 Since 校验
  "pluginApi": 1,                          // 使用 host API 的面板/编辑器才需要（P2+）
  "execution": "data",                     // data | sandboxed-ui | trusted-worker(P3)
  "capabilities": ["themes:apply"],        // §3.3；data 档只允许枚举内的数据能力
  "contributes": {
    "themes": {
      "editor": [{ "id": "mcode-one-dark-pro", "path": "themes/one-dark-pro.json", "dark": true }],
      "terminal": [{ "id": "warm-paper", "path": "themes/warm-paper.json" }]
    },
    "syntaxes": [{ "id": "gleam", "extensions": [".gleam"], "path": "syntaxes/gleam.monarch.json" }]
  },
  // P2 追加：
  "panels": [
    {
      "id": "todos",
      "title": { "zh": "待办", "en": "Todos" },
      "entry": "panel.html",
      "allowMainTab": true,                // 可选，默认 false：允许在主编辑区作为 Tab 打开（宽屏工具类推荐开启）
      "defaultPlacement": "sidebar"        // 可选，"sidebar"(默认) | "mainTab"；仅 allowMainTab: true 时允许为 "mainTab"
    }
  ],
  "customEditors": [{ "id": "scene", "extensions": [".scene"], "entry": "editor.html", "contentKind": "text" }],
  "settings": [{ "key": "apiUrl", "title": { "zh": "服务地址", "en": "Server URL" }, "type": "string", "default": "" }]
}
```

硬性限制（安装与校验双重把关，数值沿用 Orca 的实测基线）：整插件 ≤2000 文件 / ≤50MB；panel/editor `entry` ≤10MB；单个转译的 `.ts/.tsx` ≤1MB。dev 文件夹跳过任何深度的 `.git/`/`node_modules/`/`.mcode/` 不计入限额。

### 3.2 execution 档

| 档 | 允许的 contributes | 审批 |
|---|---|---|
| `data` | themes / syntaxes（P1 全部） | **一键装**，安装即启用 |
| `declarative` | P2 暂不涉及（保留档位值，为未来"声明式命令/快捷键"预留） | 启用前审查 |
| `sandboxed-ui` | panels / customEditors / settings / themes / syntaxes | 安装时弹审查卡（execution + 逐项 capability + 贡献摘要），启用后运行 |
| `trusted-worker` | + `main`（Node worker 入口） | 同 sandboxed-ui，且**无全局开关**（P3） |

选档原则与 Orca 一致：**取覆盖所需功能的最小档**，档位决定用户被要求批准什么。升级档位或新增 capability = 需要重新审批；同档代码变更（含更新）静默生效。

### 3.3 capabilities

细粒度能力，host API 每次调用逐一复查（声明只决定审批时给用户看什么，运行时以方法表 gate 为准）：

| kind | 语义 | 引入期 |
|---|---|---|
| `themes:apply` | 注册编辑器/终端主题 | P1 |
| `syntaxes:apply` | 注册语法 | P1 |
| `ui:panel` | 渲染面板 frame | P2 |
| `ui:editor` | 自定义编辑器 | P2.5 |
| `workspace:read` | 读项目上下文（路径/分支/终端列表） | P2 |
| `session:read` | 读会话列表与状态（不含消息正文） | P2 |
| `terminal:send` | 向终端写文本 | P2 |
| `storage:own` | 插件私有 KV | P2 |
| `settings:own` | 声明式设置读写 | P2 |
| `shell:openExternal` | 经宿主开外链（需用户手势 + 首次域名确认） | P2 |

### 3.4 publisher 派生（防伪造）

沿用 Orca 的 Go module path 姿态：清单里**没有 publisher 字段**，发布者从来源推导——

| 安装来源 | publisher |
|---|---|
| 市场条目 | 市场条目 `id` 里声明的 owner |
| Git URL | URL 的 owner（`.`/`_` → `-`），小写 |
| 本地 / dev 文件夹 | 恒 `local` |

安装键 = `<publisher>.<id>`；保留名拒绝：`official`、`mcode` 及 `mcode-` 前缀。

### 3.5 路径安全

清单引用的所有文件（themes/syntaxes/panels entry/settings 默认值）resolve 后必须落在插件根内，逃逸条目静默丢弃（对齐 v1 的组件路径守卫）。协议 handler 对每个请求做同样的 containment + 归一化（`..` 与符号链接都拒）。

---

## 4. 安装、存储与信任

### 4.1 安装管线（复用 v1）

`main/pluginApp/install.ts` 包装 v1 的四路来源（`ipc/plugins.ts` 的 git clone / 本地目录 / zip / 市场条目），差异点：

- staging 后先探测 `mcode-plugin.json`（v1 探测 `.claude-plugin` 三格式），**同一市场仓库可以同时容纳 v1 与 v2 插件**，按清单类型分流
- 复用 v1 的包裹下钻（`findPluginManifestDeep` 同款）、git 死代理自愈、URL→git 分流、原子落位、单版本 prune
- 落位后读清单 → 计算**审批指纹** → 写状态

安装根：`~/.mcode/plugin-apps/<publisher>.<id>/`（单版本模型，重装即替换，对齐 v1）。

### 4.2 审批模型：档位 × 能力 × 指纹

- **指纹** = FNV-1a hex（canonical JSON of `{execution, capabilities[], contributions 摘要, sourceKind, sourceIdentity}`）——沿用 automation 提案卡的指纹模式（`automation.confirmedProposals` 先例）
- **批准一次、按级授权**：同指纹的更新静默生效；指纹变化时 diff 出「新增了什么」（新增 capability / 升档 / 新增 panel-editor-entry）列进审批卡，用户点「批准并更新」才换版
- **换源即重新审批**（git URL 变化 → 新指纹）
- data 档指纹同样计算但审批卡可跳过（一键装 = 隐式批准）

### 4.3 持久化（settings 表，SettingRepo）

| key | 内容 |
|---|---|
| `pluginApps.installed` | `Array<{key, fingerprint, enabled, sourceKind, sourceIdentity, installedAt}>` |
| `pluginApps.enabled` | 启用集合（与 installed 分离，方便「全部禁用」） |
| `pluginApps.devFolders` | dev 目录列表 `{path, fingerprint, addedAt}` |
| `pluginApps.storage.<key>` | P2 插件私有 KV（`storage:own`），值 JSON，按插件 key 命名空间隔离 |
| `pluginApps.settings.<key>` | 声明式设置实例值（按清单 schema 校验后写） |

主题/语法选择复用现有槽：`ui.editorTheme`（editorThemes.ts 已有明暗双槽机制）扩展为「内建预设 ‖ 插件主题 id」；终端主题新增 `ui.terminalTheme`（默认内建）。

---

## 5. 隔离 frame（P2 核心）

### 5.1 特权 scheme

`main/index.ts` 在 `app ready` 之前追加注册（与 `app-resource://` 同一位置、同一纪律——Electron 之后冻结特权 scheme）：

```ts
registerPluginFrameScheme(); // standard: true, secure: true, supportFetchAPI: true, stream: true
```

`standard: true` 让每个插件拿到真实 origin（`mcode-plugin-frame://<key>/`）——localStorage、相对 URL、worker 全按插件隔离；`secure: true` 使其成为 secure context。

### 5.2 guest 承载：`<webview>` + per-plugin partition

- renderer 挂 `<webview src="mcode-plugin-frame://<key>/panel.html">`，`partition = persist:pluginapps-<key>`——**每个插件独立的持久 session**（cookie/storage/缓存天然隔离）
- **前置改动**：BrowserWindow `webPreferences.webviewTag: true`（当前未开）。配套强制 `will-attach-webview` 守卫：只放行 `src` 以 `mcode-plugin-frame://` 开头、`partition` 匹配 `persist:pluginapps-<已安装 key>` 的 guest，其余一律 `event.preventDefault()`——webview tag 的攻击面靠这一道闸收窄
- 备选方案（已否决）：WebContentsView + bounds 手动同步——Mcode 浏览器面板证明可行，但面板是 DOM 常驻内容，跟随滚动/布局的同步成本远高于 webview tag

### 5.3 源服务（协议 handler）

`frameProtocol.ts` 注册 `protocol.handle`（whenReady 后，与 initAppResourceProtocol 并列）：

- URL 解析出 pluginKey → 校验已安装且启用 → 归一化路径 → containment 检查（§3.5）→ 从插件目录读文件流式返回
- **响应头由宿主统一注入**：每类资源的 `Content-Type` 白名单 + `CSP: default-src 'self' mcode-plugin-frame:; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'; …`——`connect-src 'none'` 是网络封闭的第二道闸（第一道在 §5.4 的 session 级拦截）
- **TS/TSX 直服**：`.ts/.tsx/.jsx` 请求经转译器（§5.5）现转现发，带 `Cache-Control: no-cache`（dev 热重载依赖）；`.mjs/.js` 原样
- 模块解析：相对 import 的 `./util`、`./util.js`、`./util.ts` 都命中 `util.ts`（镜像 Orca 语义，转译器内做）

### 5.4 网络封闭（安全核心）

在该插件 partition 的 session 上装拦截：

```ts
part.session.webRequest.onBeforeRequest({ urls: ["*://*/*", "ws://*/*", "wss://*/*"] },
  (details, cb) => cb({ cancel: details.url.startsWith("mcode-plugin-frame://") === false }))
```

frame 只能加载自己 origin 的资源与 `data:`/`blob:`；任何外连（http/ws/custom scheme）在 session 层直接 cancel，无论插件自己的页面怎么写。被拦请求按 kind+origin 聚合，每 5s 记一条 WARN 进 main.log（防刷屏，取证用）。

已知边界：`mcode-plugin-frame:` scheme 的请求不经 webRequest 拦截（走 protocol.handle），由 §5.3 的 containment 兜住；`file:` 永不可达。

### 5.5 TS/TSX 转译

- 依赖：`sucrase`（轻量、保留行号、TS/TSX/JSX/imports 转换齐全；esbuild-wasm 过重且不保行号）
- 跑在 `worker_threads` Worker（`transpiler.ts`，池大小 2；转译阻塞不能碰主进程事件循环）
- 入参：文件内容 + 路径 + 是否 production；出参：代码 + sourceMap（堆栈映射到源行号，frame 内 console.error 上报时还原）
- 每个 `.ts/.tsx` 文件转译前查 1MB 帽，超限直接返回 413 语义的错误页
- dev 热重载依赖 `no-cache`；生产环境按文件 mtime 记忆化（进程内 LRU ≤256 条）

### 5.6 渲染端宿主（右栏面板 + 主编辑区 Tab）

- **右栏统一入口**：`components/plugins/PluginPanelHost.tsx` 挂在右栏新增全局 tab `"plugins"`（`RightPanelTabSchema` 追加；全局层，非会话级——面板不跟会话走），列出所有已启用插件的面板；默认点选后在右栏渲染对应 `<webview>`
- **主编辑区 Tab 开关（`allowMainTab`）**：为 SQL 客户端、看板、API 调试台等宽屏工具提供主区承载，复用 Mcode 现有的合成 Tab 骨架（先例：`OpenTabsBar.tsx` 的 `PLAN_TAB_KEY = "__plan__"`），不新增独立表面（仍属 `surface: "panel"` / `ui:panel` 能力，不增加审批项）：
  - **清单开关**：`panels[]` 可选声明 `allowMainTab: true`（默认 `false`）与 `defaultPlacement: "sidebar" | "mainTab"`（默认 `"sidebar"`；`allowMainTab` 非 `true` 时配 `"mainTab"` 校验报错）
  - **用户切换**：对声明了 `allowMainTab: true` 的面板，右栏面板标题栏及列表项提供「在主编辑区作为 Tab 打开 / 移回右栏」切换按钮；`defaultPlacement === "mainTab"` 的面板在右栏点选时默认以主区 Tab 打开
  - **布局接线**：合成 Tab 键 `plugin-panel:<pluginKey>:<panelId>`，打开列表存 `sessionStore` 全局态（不随项目/会话切换丢失）：
    - `tabsFilePreviewPlacement` 为 `"center"` / `"sidebar"` 时，挂入 `CenterFileSubbar`（激活时 `centerTabFocus = "editor"` 占满中间宽幅区域；若处于 `widePanelOpen` 宽屏态，显式打开插件主区 Tab 时自动退出 wide 态）
    - `tabsFilePreviewPlacement` 为 `"center-split"` 时，挂入右侧分栏的 `OpenTabsBar`，天然支持「左侧与 Agent 对话 + 右侧宽幅插件工作台」分屏协作
  - **单实例互斥与保活**：同一 `(pluginKey, panelId)` 同一时间只挂载**一个** `<webview>` 实例——在主编辑区打开时，右栏该面板位显示轻量占位卡（「已在主编辑区打开」+ 定位/移回按钮），避免双实例竞态与内存翻倍；主区切到聊天或其他文件 Tab 时，已打开的插件 Tab 保持 CSS `hidden` 保活（同 `ChatPane`/`TerminalSessionPane`），点 Tab `×` 关闭或禁用/卸载插件时才销毁 webview 并清理对应 Tab
- `useSuppressBrowserView` 家族追加 PluginPanelHost 的弹层场景（内嵌浏览器遮挡判定已有全局 portal 检测器兜底，确认覆盖即可）
- frame 内 `console.error/warn` / 未捕获异常 → `console-message` 事件（main 已转发 renderer console 的同款管道）→ 按 pluginKey 前缀过滤 → `pluginApps:event` 推送 → 设置页「应用扩展」行内日志区（20 条/10s 节流，防刷屏）

---

## 6. Host API（pluginApi 1）

### 6.1 契约原则（对齐 Orca 的稳定性承诺）

- **版本化**：`pluginApi: 1` 是稳定契约——方法名、参数、结果、错误码只加不改；破坏性变更 = pluginApi 2
- **严格参数**：宿主 zod 校验 `strict()`——未知字段以 `invalid_params` 拒绝（防静默漂移；Mcode 的 IPC zod 纪律直接复用）
- **surface 门控**：每个方法声明允许的表面（`panel` / `editor`）；frame 桥只放行列了对应 surface 的方法
- **capability 复查**：方法表逐调用检查该插件的已批准能力，未批返回 `not_permitted`
- **错误码枚举**：`invalid_params` / `not_permitted` / `cancelled` / `rate_limited`(+`retryAfterMs`) / `too_large` / `conflict` / `action_failed`（未知一律按 `action_failed` 处理的约定写进类型包文档）
- **预注入冻结桥**：协议 handler 对 `bridge.html`（frame 加载的第一个页面）注入冻结的 `window.mcode`：`{ api: {major, minor}, host: {call, has}, on, plugin: {request, post}, storage, settings, log }`——消息通道本身不承诺稳定

### 6.2 P2 方法面（首发集合，刻意最小）

| 方法 | surface | capability | 语义 |
|---|---|---|---|
| `app.readContext` | panel | — | 应用信息（版本/pluginApi/locale/主题态/当前面板承载位 `placement: "sidebar" \| "mainTab"`） |
| `project.list` | panel | `workspace:read` | 已打开项目列表（路径/名称/分支） |
| `session.list` | panel | `session:read` | 会话列表轻行（id/标题/provider/status——**不含消息**） |
| `terminal.sendText` | panel | `terminal:send` | 向指定终端写入文本（terminalId 来自 project.readContext） |
| `storage.get/set/delete/watch` | panel | `storage:own` | 插件私有 KV（64KiB/值，落 settings 表） |
| `settings.get/set` | panel | `settings:own` | 声明式设置读写（写前按清单 schema 校验） |
| `shell.openExternal` | panel | `shell:openExternal` | **需 frame 内用户手势**（无手势 reject `not_permitted`）+ 非首次域名宿主确认（复用浏览器域名信任的交互模式） |

后续加方法（`files.readText`、`git.status` 等）只增不改，minor 递增。

### 6.3 事件

| 事件 | capability | 载荷 |
|---|---|---|
| `theme.changed` | — | `{ colorScheme }`（frame 不重载，宿主只更新 CSS 变量 + 发事件，对齐 Orca） |
| `session.status.changed` | `session:read` | `{ sessionId, status }`（复用 sessionStore 已有状态源） |
| `project.changed` | `workspace:read` | `{ projects }`（订阅即发一次，之后边沿推送——面板永不轮询） |

订阅经 `mcode.on(event, handler)` 返回 `{dispose()}`；事件路由走 main 侧的现有 observer 挂点（addObserver 体系）。

### 6.4 版本化与废弃

- `docs/schemas/mcode-plugin.v1.schema.json` + `docs/plugin-host-api.md`（方法表：Since 版本/参数/错误码）随仓库维护
- 校验器静态扫描代码里 `mcode.host.call('name')` 字面量：调不存在的方法 = fail；调未发布方法但有 `host.has` 守卫 = warning（对齐 Orca 的守卫语义）

---

## 7. 自定义编辑器（P2.5）

复用 P2 的全部 frame 设施（scheme/partition/转译/host API 桥），新增一层**文档同步协议**：

- Mcode 已有先例：PDF 预览（宿主管加载，渲染面可插拔）、Monaco（宿主管 buffer/dirty/保存）。自定义编辑器 = 把"渲染面"开放给插件
- 宿主保留：buffer、dirty 态、Ctrl+S 保存、外部变更横幅、只读 tab；**插件永远拿不到文件路径**，只拿内容
- 同步协议（镜像 Orca `document.session()` 的被验证语义，直接抄设计）：
  - `editor.session({decode?, encode?, merge?, debounceMs?})` → 单飞行编辑 + 合并；`applyEdit({baseVersion, content})` 乐观并发，外部变更 reject `conflict`；有 `merge` 时三方合并（base=最后一次接受的值），无 `merge` 时外部赢（agent 可能写过文件——**丢弃草稿是安全默认**）
  - `contentKind: "text" | "bytes"`；文档/编辑帽 64MiB（超限 `too_large`）
  - 保存前宿主发 `editor.flush` 事件等插件应答（≤1s 超时走横幅）
- 落点：`FileEditor` 的 preview 槽按 `customEditors[].extensions` 匹配插件编辑器，优先级低于内建（.md/.pdf 等内建面不抢）

---

## 8. 开发者体验

### 8.1 dev 文件夹

- 设置页「应用扩展 → 开发文件夹…」添加本地目录 → 挂载为 `local.<dirName>`，覆盖同 key 已装版本
- 挂载即审查（打印 execution + 将获得的 capability，点批准才加载——**dev 不绕审批**，对齐 Orca）；已批权限内改码免重审，新增 capability/升档重弹
- `devFolders.ts` 用 `fs.watch`（300ms debounce）监控清单与文件变化 → 重扫清单 → 变更指纹则要求重批，否则热重载（frame reload；主题/语法直接重注册）
- 跳过 `.git/`/`node_modules/`/`.mcode/` 任何深度

### 8.2 类型与校验

- 类型包 `@mcode/plugin-types`（后续发布 npm）：三个表面的 d.ts + `declare module '@mcode/plugin-types' { interface PluginRequests; interface PluginPanelEvents }` 协议合并声明；首发版本先以仓库内 `docs/schemas/plugin-types.d.ts` 形态存在
- `scripts/plugin-app-validate.mjs`（或 CLI）：与宿主同规则校验（未知键/限额/贡献点 vs 档位/engines 覆盖/引用文件存在），退出码 0 合法 / 1 错误 / 2 非法——挂 CI

### 8.3 安装即用的数据插件（P1 开发体验）

P1 不需要任何工具链：文件夹 + `mcode-plugin.json` + JSON 资源文件，拖进设置页即挂载；改 JSON 即生效（重新注册 Monaco 主题/语法）。市场发布沿用 v1 的市场仓库 + 条目格式（清单字段换成 v2）。

### 8.4 Mcode 特色：让 Claude 会话写插件（替代 orca shot）

Orca 的 `orca plugin shot`（隐藏窗口截图 + `--act` 驱动 + atom 回滚）是为「agent 看不到 UI」建的。Mcode 的 agent 就跑在 UI 旁边，**不需要截图绕道**：

- 用户在聊天里说「帮我写个 xxx 面板插件」→ Claude 会话用普通文件工具直接写插件目录 → dev 文件夹已挂载时 fs.watch 触发热重载 → 用户立刻在右栏看到面板
- 权限提升（插件要新 capability）→ 审批卡弹给**人**，agent 无法自批（指纹模型天然保证）
- 插件目录建议放 `<项目>/mcode-plugins/<name>/`（项目内，agent 的写守卫覆盖得到）——dev 文件夹支持项目相对路径

这条链路 P1（主题/语法）就能跑通，是 P1→P2 之间最好的 dogfood 场景。

---

## 9. 分阶段实施计划

### Phase 1 — data 档（~1-2 周）

| 改动点 | 文件 |
|---|---|
| 契约 | `packages/contracts/src/pluginApp.ts`（新）：manifest zod、`PluginAppInfo`、IPC schema + 通道常量 |
| 清单/存储 | `main/pluginApp/manifest.ts`、`store.ts`（新） |
| 安装 | `main/pluginApp/install.ts`（新，包装 `main/plugins/pluginManager.ts` 的来源管线 + 市场分流） |
| IPC | `main/ipc/pluginApps.ts`（新）：list/install/installFromFolder/remove/setEnabled；`ipc/index.ts` 注册；preload 白名单 `api.pluginApps.*` |
| 主题挂载 | `renderer/lib/editorThemes.ts`：条目集合并入插件主题（明暗双槽已支持动态列表）；`TerminalView`：xterm theme 合并；`ui.terminalTheme` 设置键 |
| 语法挂载 | Monaco 语言注册（Monarch tokenizer；`monacoSetup.ts` 追加动态注册入口） |
| UI | 设置页「应用扩展」区（`PluginsPanel` 同款布局）；启用/禁用/删除/审查卡 |
| i18n | `settings.pluginApps.*`（zh/en 同步） |
| 冒烟 | `scripts/plugin-apps-smoke/run.sh`（§11） |

**格式决定（P1 定死）**：语法用 **Monaco Monarch JSON**（宿主原生、零依赖），不做 tmLanguage 兼容（Monaco-TM 集成依赖重；Shiki 侧的聊天代码块本期不动）。终端主题 = xterm `ITheme` 子集。编辑器主题 = Monaco theme JSON（`editorThemes.ts` 现有条目形态）。**不兼容 Orca 插件**——三家的数据格式本来就互不相通。

### Phase 2 — sandboxed-ui 面板（~3-6 周）

1. 特权 scheme 注册 + `webviewTag: true` + `will-attach-webview` 守卫
2. `frameProtocol.ts`：源服务 + CSP 注入 + containment
3. 网络封闭（per-partition webRequest）
4. `transpiler.ts`：Sucrase + worker 池
5. `hostApi/`：方法表 + 冻结桥注入 + zod strict 校验 + capability 复查
6. `PluginPanelHost.tsx` + 右栏 `"plugins"` tab + `allowMainTab` 主编辑区合成 Tab 接线（`CenterFileSubbar` / `OpenTabsBar` / `UnifiedTabbedPane`，单实例互斥 + `hidden` 保活）
7. 审批卡升级：execution/capability/贡献摘要 diff 展示
8. `storage:own` / `settings:own` 落库（按 key 命名空间）
9. 事件面（theme/session/project）
10. 冒烟扩充：frame 协议敌意用例 + host API 门控矩阵

### Phase 2.5 — 自定义编辑器（~1-2 周）

document 同步协议（§7）+ `FileEditor` preview 槽接线 + bytes 形态。

### Phase 3 — trusted-worker（可选，~2-3 周）

`utilityProcess` 承载 `main` 入口（`activate(bridge)` 默认导出契约）；env 过滤（扣 token/shell-rc/DISPLAY，保 PATH/HOME/USER/SSH_AUTH_SOCK，强制 `GIT_TERMINAL_PROMPT=0`）；panel↔worker RPC（`panels.handle`/`plugin.request`）；空闲停机 + 崩溃重启防循环 + 槽位池（简化版监督）。**不做**：跨插件通信、全量 Orca 监督框架。

### Phase 3.5 — AI 联动扩展（`pluginApi 1.1`，已落地）

- **新增能力（3 项）**：`"chat:mention"`（`trusted-worker`）、`"chat:tools"`（`trusted-worker`）、`"ai:complete"`（`sandboxed-ui` / `trusted-worker`），均纳入 FNV-1a 审批指纹与差异展示（含 `addedMentions`）。
- **`contributes.mentions`**：`prefix` 匹配 `^[a-z][a-z0-9_-]{0,23}$`，禁用保留前缀（`file`/`folder`/`code`/`web`/`session`），多插件冲突自动消歧为 `<pluginId>.<prefix>`。
- **Worker Bridge 扩展**：`bridge.mentions.register`、`bridge.tools.register`、`bridge.panels.reveal`，并支持 `abort` 帧透传 `AbortSignal`（搜索超时 `2s`、解析 `3s`、工具 `30s`）。
- **主对话接入（2026-12-19 统一收口至全部 5 个 Provider）**：`FileMentionPicker` 支持 `@` 列出插件前缀及 `@<prefix>:` 防抖搜索；`handleSend` 预解析提及并处理失败确认；新增纯 Node `pluginToolsMcpNames.ts` + `pluginToolsMcpHost.ts`（镜像 `desktopMcpHost.ts`），作为全应用唯一 loopback Streamable-HTTP MCP 代理 `mcode-plugins`：
  - 会话级路由 `POST /<token>/s/<sessionId>` 供 **Claude CLI / Pi / Antigravity ACP** 使用，按 `always` + 本会话已 `@` 提及插件返回 `tools/list`，并将工具名纳入会话传输指纹；
  - 进程共享路由 `POST /<token>/p/<providerId>?v=<hash>` 供 **OpenCode / Codex** 使用，`tools/list` 暴露已注册工具全集、URL 携带工具哈希以触发指纹刷新，`tools/call` 仍严格按当前活跃会话执行激活与审批校验；
  - `RuntimeManager.sendTurn` / `dispose` 集中维护会话绑定，全部 4 个原生权限桥（Claude / Pi / Antigravity / OpenCode）通过 `isPluginToolsMcpTool(...)` 直通交由 `PluginToolsMcpHost` 单点判定：消除 Claude `default` 模式下误拦 `readonly` 工具与 `write` 工具双重弹窗的问题；`write` 工具在无审批桥时 fail-closed；
  - 插件创作规范已同步更新至 `packages/contracts/src/pluginAuthorPrompt.ts` 与插件仓库 `PLUGIN_SPEC.md` §4.6.1。
- **`activation` 两种语义（2026-12-19 补齐）**：`on-mention` 工具只在插件被 `@` 提及的会话里注入（`activePluginToolKeys` 会话级粘性）；`always` 工具无需提及即可用——但工具定义是 worker 运行时注册的，worker 空闲停机（10 min）后定义会随之消失。因此 `prebootPluginToolWorkers` 在每轮开始前与 MCP `tools/list` / `tools/call` 时**预启动** worker：本轮提及的插件、已知含 `always` 工具的插件（`workerManager.pluginHasAlwaysTools`，进程内记忆）、以及每个 `chat:tools` 插件的首次探测（未知插件只探测一次）；预启动整体 4s 预算封顶，慢 worker 的工具留到下一轮出现。`isPluginToolsMcpTool` 与 `isReadOnlyPluginTool` 对各 provider 拼写都识别（Claude `mcp__mcode-plugins__plugin_…`、Pi 把 `-` 清洗成 `_` 的 `mcp__mcode_plugins__…`、agy `mcp_…_plugin_…`、OpenCode `mcode-plugins_…`、裸名）。首个消费方：`todos` 插件 v2.1（`task_lists/list/get/summary` 只读 + `task_create/update/delete` 写 + `@todos` 提及），worker 侧 KV 分桶任务存储让 AI 在面板关闭时也能读写任务。
- **宿主 `ai.complete`**：校验 `ai:complete` 能力与 UI 点击手势，限制 Prompt `≤ 32 KiB`、`maxTokens ≤ 2048`、单插件 `20 次/分钟`；复用 `runClaudeOneShot`（`tools: []`，不写入主会话列表）。
- **配套 Schema / 类型**：已同步至 `docs/schemas/mcode-plugin.v1.schema.json` 与 `docs/schemas/plugin-types.d.ts`；冒烟用例见 `scripts/plugin-apps-smoke/main.ts`（26/26 通过）。

### Phase 3.6 — 宿主 Webhook 通知复用（`pluginApi 1.2`，已落地）

- **新增能力（1 项）**：`"notifications:webhook"`（`sandboxed-ui` / `trusted-worker`，纳入 FNV-1a 审批指纹与风险审查卡）。
- **新增 Host API（2 项，支持 `panel` / `editor` / `worker` 三端）**：
  - `notifications.listWebhooks`：返回宿主已启用 Webhook 渠道的 `{ id, name, kind }`，严禁暴露 URL、签名密钥或自定义请求头。
  - `notifications.sendWebhook`：参数 `{ channelId?, channelIds?, title, markdown }`（严格校验；标题 `≤ 256 B`、正文 `≤ 8 KiB`；UI 面板调用需点击手势；单插件限流 `10 次/分钟`），经宿主统一 Webhook 引擎投递并自动标注来源插件名。
- **配套规范与 Schema**：已同步更新至 `packages/contracts/src/pluginAuthorPrompt.ts`、`docs/schemas/mcode-plugin.v1.schema.json` 与 `docs/schemas/plugin-types.d.ts`。

---

## 10. 威胁模型与安全边界

| 威胁 | 缓解 |
|---|---|
| 插件 frame 加载任意外部网页/外传数据 | session 级 webRequest 全 cancel（§5.4）+ CSP `connect-src 'none'`（§5.3）双闸；拦截日志可取证 |
| 路径逃逸读宿主任意文件 | 协议 handler containment + 符号链接拒绝（§3.5） |
| 冒充其他插件/宿主 | publisher 从来源推导不可伪造（§3.4）；per-plugin partition + origin 隔离 |
| 插件触碰 Node | renderer 沙箱不变（`webviewTag` 的 guest 默认无 nodeIntegration；`will-attach-webview` 强制校验）；host API 是唯一通道且逐调用校验 |
| 静默提权 | 指纹 diff 审批（§4.2）；agent 写插件也绕不过（dev 挂载要人批） |
| 恶意主题/语法（P1） | 纯数据消费方（Monaco/xterm），无执行面；尺寸限制防资源耗尽 |
| webview tag 引入的新攻击面 | 仅放行 `mcode-plugin-frame://` src + 匹配 partition 的 guest，其余 preventDefault（§5.2） |

诚实边界（写进设置页文案）：sandboxed-ui 的 frame 隔离是进程/存储/网络三重围栏，但 host API 一旦放行 `terminal:send` 等能力，插件获得的实际权限等于该能力本身——**安装即信任**，审查卡是唯一的把关点。

---

## 11. 冒烟测试计划

`scripts/plugin-apps-smoke/run.sh`（沿用 esbuild bundle + 桩 electron/repositories 的既有手法）：

- P1：清单解析（各档/未知键拒/engines 覆盖校验/尺寸帽/`allowMainTab` 与 `defaultPlacement` 组合校验）、路径逃逸拒、publisher 推导（Git owner/本地/local 保留名）、指纹稳定性与 diff、Monaco 主题 JSON / xterm theme / Monarch 三类数据装载、市场条目分流（v1 清单不误收）
- P2：协议 handler 真跑（fixture 插件：正常资源 200、`../` 逃逸 403、未安装 key 404、TS 请求转译往返、CSP 头存在）、webRequest 封闭 cancel 断言、host API 门控矩阵（未批 capability → not_permitted、strict 参数 → invalid_params、surface 不符 → 拒）、转译 worker 1MB 帽
- 红绿验证：去掉 containment 检查 → 逃逸用例全红

---

## 12. 风险与开放问题

1. **格式不兼容 Orca**：清单字段设计同构但不互通。若未来想直接收纳 Orca 生态插件，需要加适配层（解析 orca-plugin.json → 映射），本期明确不做；P1 数据格式（Monarch/xtheme）与 Orca（tmLanguage）本来就不同源
2. **webviewTag 开启的回归面**：现有 renderer 未开 webview，开启后需确认与 `useSuppressBrowserView`/手势/内嵌浏览器的交互；`will-attach-webview` 必须与 P2 同 PR 落地，不留裸窗口期
3. **pluginApi 冻结承诺**：P2 上线即对第三方生效，方法面的每一次放宽都要过「只加不改」审查——建议 host API 变更走 docs/plugin-host-api.md 变更日志纪律
4. **Monaco 动态语法注册的内存回收**：禁用插件时 dispose 语言/主题（Monaco 支持 setMonarchTokensProvider null + theme 切换回落），需要在冒烟里覆盖禁用路径
5. **Sucrase 版本跟进**：TS 新语法（decorators 元数据等）转译支持有滞后——host API 不受影响，但插件作者会遇到；文档标注支持的 TS 特性范围
6. **声明式档（declarative）暂空**：Mcode 的命令面板/快捷键体系若开放给插件，走这一档——设计延后到有真实需求
7. **移动端**：面板不进手机壳（与 GitHub 面板同边界）；若未来要投递，走 `mobileRpc` 白名单模式（参考 antigravity 用量的先例）

---

## 13. 参考资料

- Orca 插件设计（MIT，规范对照物）：
  - `docs/reference/plugin-authoring.md`（全流程）/ `plugin-manifest.md` / `plugin-host-api.md` / `plugin-isolated-frames.md` / `plugin-declarative-ui.md` / `plugin-catalog.md`
  - `docs/schemas/plugins/orca-plugin.v2.schema.json`
- Mcode 既有资产：`main/plugins/`（v1 管线）、`lib/editorThemes.ts`、`lib/monacoSetup.ts`、`index.ts`（app-resource 特权 scheme 先例）、`automation.confirmedProposals`（指纹先例）、`browser/domainGate.ts`（域名确认交互先例）
- Electron：`registerSchemesAsPrivileged`（app ready 前冻结）、`<webview>` + `will-attach-webview`、`utilityProcess`
