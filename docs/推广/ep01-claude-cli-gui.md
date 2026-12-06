# 用不习惯 Claude CLI 终端？手把手教你给它套一个桌面 GUI 壳

> **别自己重写 Agent Loop，也别去逆向接口。**
> 官方 `claude` CLI 自己就藏了一套无头双向协议。本文用最直白的方式拆解它的通信原理，带你跑通一个 50 行的最小原型，并讲透 **上下文统计、MCP/Skill 挂载、以及从官方 Agent SDK 切换到直连 CLI 的全过程**。看完直接把文章丢给 AI，就能帮你复刻出一个可用的桌面端。

`[配图 1：黑框终端跑 Claude vs 套壳后的桌面 GUI（深色主题全景对比）]`

---

## 一、 核心思路：给 CLI 接上“两条水管”

很多人想给 Claude Code 做桌面端时，第一步就容易走偏——以为要去调 Anthropic 的 `/v1/messages` API，自己拼系统提示词、自己实现 `Bash` / `Edit` 工具、自己写 Agent 循环。

这么做不仅工作量是个无底洞，而且**用不了你已有的 Claude Pro/Max 订阅**，效果也很难和官方终端对齐。

**正确的思路，是把官方 `claude` CLI 当成一个“无头子进程服务”**：
模型调度、工具执行、权限引擎、订阅鉴权全部留在 CLI 内部；你的桌面端（Electron / Tauri / Web 后端）只需要拉起它，并接好操作系统自带的两条管道（像两根单向传输 JSON 的水管）：

- **`stdin`（标准输入）**：你的“嘴”，CLI 的“耳朵”。GUI 往里写用户问题、弹窗选择结果，相当于替你在终端敲键盘。
- **`stdout`（标准输出）**：CLI 的“嘴”，GUI 的“耳朵”。CLI 往外吐 AI 的流式文字、工具调用、弹窗请求，GUI 读出来画成界面。

---

## 二、 为什么我们用了官方 Agent SDK，最后又放弃了？

官方其实提供了 `@anthropic-ai/claude-agent-sdk`。我们在开源项目 **Mcode** 早期也直接用了它，但后来决定彻底移除这个依赖，改为纯手工直连本机 `claude` CLI。

先看两者核心差异：

| 对比维度 | 使用官方 Agent SDK | 直连本机 `claude` CLI（本文方案） |
| :--- | :--- | :--- |
| **依赖体积与版本** | 倾向绑定/托管独立二进制，与本机终端版本、配置割裂 | **零 SDK 依赖**，直接用用户自己装、自己升级的 CLI |
| **底层真相** | 读源码 `sdk.mjs` 发现：**它只是个拼参数、转发管道帧的薄客户端** | 自己实现这层薄客户端，去掉黑盒 |
| **交互体验** | 容易忍不住在 SDK 外层魔改提示词 | **100% 原汁原味**，和终端敲 `claude` 完全一致 |
| **生命周期掌控** | 进程管理、强杀、超时被 SDK 封装 | 常驻复用、Windows 进程树强杀全在自己手里 |

> **放弃 SDK 的代价与兜底**：
> 去掉 SDK 意味着你要自己扛起“兼容用户本机任意新版 CLI”的责任。工程上我们靠三道防线兜底：**① 保守解析**（不认识的 JSON 字段/类型直接忽略）；**② 启动前 `--version` 最低版本校验**；**③ 用模拟 CLI 协议的假进程跑通自动化冒烟测试**。

---

## 三、 先跑起来：55 行代码搞定最小可复刻原型

先把原理跑通，建立手感。下面这段 Node.js 代码已经完整包含了**拉起进程、协议握手、消息分流、以及拦截工具审批弹窗**。你甚至可以直接把它交给 AI 让它帮你套上 React/Electron 界面：

```javascript
import { spawn } from "node:child_process";
import readline from "node:readline";

// 1. 拉起本机 claude CLI（Windows 注意绕过 .cmd 垫片找原生 .exe，见踩坑篇）
const proc = spawn("claude", [
  "--output-format", "stream-json",    // stdout 输出 NDJSON（一行一个 JSON）
  "--verbose",                         // 开启完整事件流
  "--input-format", "stream-json",     // stdin 接收 NDJSON，支持多轮对话
  "--permission-prompt-tool=stdio",    // 核心：把 y/n 审批劫持到管道控制协议
  "--include-partial-messages",        // 输出 token 级打字机增量
  // 若需挂载 MCP / Skill，可追加：
  // "--mcp-config", "/path/to/temp-mcp.json",
  // "--allowedTools", "Skill",
], { stdio: ["pipe", "pipe", "pipe"] });

const send = (obj) => proc.stdin.write(JSON.stringify(obj) + "\n");

// 2. 第一帧：必须先发 initialize 握手（声明支持的弹窗类型）
send({
  type: "control_request",
  request_id: "init-1",
  request: {
    subtype: "initialize",
    supportedDialogKinds: ["permission_exit_plan_mode_v2"],
  },
});

// 3. 逐行读取 stdout，区分「控制帧」和「聊天消息流」
const rl = readline.createInterface({ input: proc.stdout });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  // 拦截 CLI 发来的控制请求（审批 / 提问 / 计划）
  if (msg.type === "control_request") {
    const { request_id, request } = msg;
    if (request.subtype === "can_use_tool") {
      // TODO: 通知前端弹出审批卡片，挂起等待用户点击
      const approved = await askUserInGui(request.tool_name, request.input);
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id,
          response: approved
            ? { behavior: "allow", updatedInput: request.input }
            : { behavior: "deny", message: "用户在界面拒绝了此操作" },
        },
      });
    }
    return; // 控制帧被消费掉，绝对不要传给聊天渲染层
  }

  if (msg.type === "control_response") return;

  // 剩下的 msg 才是聊天流：system / stream_event / assistant / result
  renderMessageToGui(msg);
});

// 4. 发送首轮用户输入（切记：写完千万不要关闭 stdin！）
send({
  type: "user",
  message: { role: "user", content: "帮我检查当前目录的 package.json" },
});
```

---

## 四、 底层原理逐层拆解

跑通了原型，我们把支撑一个完整 IDE 级桌面端所需的 **4 个核心协议机制** 彻底拆开看。

### 4.1 一条管道上的多路复用与 `initialize` 握手

`stdin` 和 `stdout` 虽然各只有一条管道，但上面同时混跑着两类数据：
1. **会话消息流**：`system/init`（环境元信息）、`stream_event`（打字机增量）、`assistant`（完整消息/工具卡片）、`result`（回合结束标志）。
2. **控制帧**：`control_request`（双向请求）、`control_response`（带 `request_id` 的应答）。

**两条铁律：**
- **路由规则**：读到一行 JSON，先看 `type` 是不是控制帧；控制帧直接拦截消费，剩下的才进聊天流。（注：为防文字重复，`assistant` 完整消息只用来补全 `tool_use` 卡片，文字只渲染 `stream_event` 增量）。
- **为什么第一帧必须发 `initialize`？** `supportedDialogKinds` 没有对应的命令行参数，CLI 对此采用 **fail-closed（默认关闭）** 策略——如果握手时不声明支持 `permission_exit_plan_mode_v2`，模型写完计划想请求批准时，CLI 根本不会给你发弹窗请求。握手应答里还会顺带返回 `commands`（可用的斜杠命令与技能列表）和 `models`。

### 4.2 审批、提问、计划弹框是怎么变出来的？

当模型想执行危险操作或需要用户决策时，CLI 会往 `stdout` 发一条 `control_request`，并在**原地阻塞等待**，直到宿主往 `stdin` 回写带相同 `request_id` 的 `control_response`。

```mermaid
sequenceDiagram
    participant GUI as 桌面 GUI (宿主)
    participant CLI as claude CLI 子进程
    GUI->>CLI: control_request (initialize 握手)
    CLI-->>GUI: control_response (返回 commands / models / 能力表)
    GUI->>CLI: user ("帮我跑一下测试")
    CLI-->>GUI: stream_event (打字机文本增量 × N)
    CLI-->>GUI: assistant (tool_use: Bash)
    CLI-->>GUI: control_request (can_use_tool, request_id="r1")
    Note over CLI: 原地阻塞，等待宿主应答
    Note over GUI: 挂起 Promise，弹出【允许 / 拒绝】卡片
    GUI->>CLI: control_response (r1: allow + updatedInput)
    CLI-->>GUI: user (tool_result) & assistant (总结)
    CLI-->>GUI: result (本回合结束)
```

`[配图 2：Mcode 中弹出的工具审批卡片 / 计划审批卡片实机特写]`

三种常见交互的协议细节差异如下：

| 交互类型 | CLI 发来的控制请求 `subtype` | 宿主回写 `control_response` 的关键要点 |
| :--- | :--- | :--- |
| **工具审批** | `can_use_tool` | 允许回 `{ behavior: "allow", updatedInput }`（可合法改写参数，如修正 Windows 路径）；拒绝回 `{ behavior: "deny", message }`（会作为报错喂给模型让它换思路，**不会中断对话**）。 |
| **结构化提问** | `can_use_tool` (`tool_name: "AskUserQuestion"`) | 提问本质也是个工具！渲染出单选/多选按钮后，回 `behavior: "allow"` 并把答案塞进 `updatedInput.answers`（键=问题原文，值=选项标签）。 |
| **计划审批** | `request_user_dialog` (`dialog_kind: "permission_exit_plan_mode_v2"`) | 批准回 `{ behavior: "completed", result: { approved: true, plan } }`；带意见否决回 `approved: false, reason`。**切忌对不认识的 kind 回 `cancelled`**，那代表“用户主动关闭弹窗”，会触发默认行为。 |

### 4.3 上下文与 Token 统计原理（如何画出精准进度条？）

桌面端通常要展示“当前上下文窗口占用了多少”，甚至拆分出系统提示词、MCP、历史对话各占多少。

**1. 真实占用公式（极易算错）**
开启 Prompt Caching 后，API 返回的 `input_tokens` 只是**没命中缓存的新增部分**。但缓存命中虽然计费便宜，模型推理时依然要完整读取它们，占用上下文窗口的全额空间！正确公式是：
```text
逻辑上下文占用 = input_tokens + cache_creation_input_tokens + cache_read_input_tokens
```

**2. 三条互为补充的数据路径**

| 路径 | 触发时机与数据来源 | 作用与工程处理 |
| :--- | :--- | :--- |
| **Path A（过程实时）** | 每次 `assistant` 消息自带 `usage` | 对话进行中实时估算，驱动顶部进度条平滑跳动。 |
| **Path B（权威明细）** | 宿主主动向 `stdin` 发 `control_request` (`subtype: "get_context_usage"`) | 相当于 `/context` 的结构化版本，返回精确的 `totalTokens`、`maxTokens`、`percentage` 以及 **`categories` 分类明细**（系统提示词 / MCP 工具 / 记忆 / 消息各自占比）。 |
| **Path C（回合末兜底）** | `result` 帧自带整轮累计 `usage` 与 `costUsd` | **关键兜底**：部分第三方代理网关响应 `get_context_usage` 极慢（实测可达 17~36 秒）。工程上 Path B 必须在回合结束后异步跑，并套上超时竞态，超时无缝回退到 `Path A + C` 合并，绝不卡死界面。 |

`[配图 3：Mcode 上下文占用与分类明细面板实机截图]`

### 4.4 MCP 与 Skill 是怎么接进来的？

脱离官方 SDK 后，MCP 服务器和 Skill 技能依然可以 100% 原生使用，全靠 CLI 的标准参数：

- **外部 MCP 服务器（stdio / HTTP）**：
  把标准 `{ "mcpServers": { ... } }` 写入一个 `0600` 权限的临时 JSON 文件，启动时传 `--mcp-config <临时文件路径>`，进程退出后自动删掉（避免放命令行触发长度上限或泄露凭据）。
- **宿主内置能力做成 MCP（比如让 Claude 操控 GUI 的内嵌浏览器）**：
  以前靠 SDK 的 `createSdkMcpServer`，现在直接在宿主主进程里起一个监听 `127.0.0.1` 随机端口的 **无状态 Streamable-HTTP MCP 服务器**，以 `{ type: "http", url: "http://127.0.0.1:<port>/<随机48位token>" }` 并入同一个 `--mcp-config`。工具函数直接在主进程内存里操控浏览器，无需跨进程转发。（*安全要点：URL 必须带随机 Token 防本机其他进程越权，并校验 `Host` 头防 DNS 重绑定*）。
- **连上没有怎么判断？**：看启动后的 `system/init` 帧里的 `mcp_servers` 数组，直接给出了每个服务的 `connected` / `failed` 状态。
- **Skill 与插件挂载**：
  - 用 `--setting-sources project,local` 指定配置源，或用 `--plugin-dir <路径>`（跳过插件自带 MCP 则用 `--plugin-dir-no-mcp`）挂载外部插件；
  - 用 `--allowedTools Skill` 或 `--allowedTools Skill(技能名1),Skill(技能名2)` 精确放行技能权限；
  - 前端直接读取 `initialize` 应答里的 `commands` 做输入框 `/` 自动补全；模型自主调用技能时，按普通 `tool_name === "Skill"` 的工具卡片渲染即可。

---

## 五、 工程深水区：6 个最容易翻车的真实坑

把上面代码跑通只需半小时，但要做到日常稳定可用，这 6 个我们在 Mcode 里真实踩过的坑必须提前绕开：

### 坑 1：发完 Prompt 就关 `stdin`
- **现象**：做标题生成或单轮问答时，一旦模型尝试调用工具，进程直接永久卡死。
- **根因**：`stdin` 在协议里同时是“控制应答入口”和“优雅停止信号（EOF）”。发完 Prompt 就调用 `stdin.end()`，CLI 发来 `can_use_tool` 时宿主根本回写不进去。
- **解法**：一个回合进行中 `stdin` 必须保持打开，至少等到 `result` 帧到达且没有挂起请求再考虑关闭。

### 坑 2：把“进程退出”当成“回合结束”
- **现象**：模型执行 `npm run dev` 启动了一个测试服务器后，回答明明已经输出完了，但 GUI 还在一直转圈、输入框锁死。
- **根因**：CLI 为了照看后台启动的子任务，会一直保持进程存活（实测关了 `stdin` 9 分多钟都不会退）。
- **解法**：解耦**逻辑结束**与**进程存活**。前端只要收到 `result` 且没有运行中的子代理，就立即解锁输入框，进程留在后台继续服务下一轮。

### 坑 3：每轮都新起进程 `--resume`
- **现象**：多轮对话冷启动慢，且偶发 `ExitPlanMode` 审批瞬间报错 `AbortError: Stream closed`。
- **根因**：**“两个写者”竞态**——上一轮的后台子代理刚写完，新一轮又拉起新进程去写同一个会话文件，造成状态撕裂。
- **解法**：一个会话只维护一个常驻 CLI 进程，后续消息直接往存活进程的 `stdin` 写 `user` 帧；只有工作目录、模型、权限模式或 MCP 配置指纹变化时才重启进程。

### 坑 4：Windows 直接 `spawn("claude")` 失败或参数错乱
- **现象**：在 Windows 上 `npm i -g @anthropic-ai/claude-code` 后，`spawn` 报错 `ENOENT`，或开了 `shell: true` 后 JSON 参数引号全乱、拿不到真实 PID。
- **根因**：npm 全局安装生成的是 `claude.cmd` 垫片，`CreateProcess` 无法直接拉起 `.cmd`；而 `shell: true` 会经过 `cmd.exe` 二次解析且返回的 PID 是 shell 的。
- **解法**：把 `.cmd` / sh 垫片当文本指针来读，正则解析出包内真实的原生二进制（`...\@anthropic-ai\claude-code\bin\claude.exe`）后直接 `spawn`。

### 坑 5：Windows 点击“停止”后，开发服务器端口还占着（进程树强杀）
- **现象**：用户在 GUI 里点停止，聊天停了，但刚才让 AI 起的 `localhost:3000` 还在后台跑。
- **根因**：模型通过 `Bash` 工具拉起了子进程（如 `node.exe`）。在 Windows 上直接调用 `proc.kill()` 只会杀掉 `claude.exe` 自己，它启动的子进程会变成**孤儿进程**继续占端口。
- **解法**：点停止时先关闭 `stdin` 给 2 秒宽限期让 CLI 自己收尾；超时未退再强杀，且在 Windows 上必须通过 `taskkill /T /F /PID <pid>` 把 `claude.exe` 连同它的所有子孙进程（整棵进程树）连根拔起。

### 坑 6：用 `--max-turns 0` 做健康检查
- **现象**：启动软件想探测 CLI 能不能用，起了一个 `--max-turns 0` 的会话等 `init`，结果发现还是触发了 API 请求并在历史里留下空记录。
- **根因**：CLI 的 `--max-turns 0` 并不阻止它向模型端点发请求。
- **解法**：可用性探测直接执行 `claude --version`，零副作用。

---

## 六、 给 AI 的复刻约束清单（可直接连同本文喂给 AI）

如果你想把这篇文章直接发给 AI 助手，让它帮你从零生成一套精简版桌面客户端，请附带以下 5 条硬约束：
1. **传输协议**：使用 `--output-format stream-json --verbose --input-format stream-json --permission-prompt-tool=stdio --include-partial-messages`，按行解析 NDJSON。
2. **握手顺序**：写入任何 `user` 消息前，必须先往 `stdin` 发送 `initialize` 控制请求并声明 `supportedDialogKinds: ["permission_exit_plan_mode_v2"]`。
3. **帧分流与防重复**：先拦截 `control_request` / `control_response`；聊天文本只渲染 `stream_event` 增量，完整 `assistant` 消息只用于提取 `tool_use`。
4. **管道生命周期**：严禁发完 Prompt 就关 `stdin`；以收到 `result` 作为前端解锁输入框的信号，保持单会话进程常驻复用；停止时先关 `stdin` 宽限 2 秒，超时执行进程树强杀。
5. **跨平台与安全**：Windows 需解析 npm 垫片直连原生 `.exe`；`--mcp-config` 写 `0600` 临时文件，内置 HTTP MCP 需带随机 Token 并校验 `Host` 头。

---

### 参考开源实现

如果你不想从零踩一遍上面这些坑，我已经把整套直连架构连同 **单轮文件快照回退（Rewind）、Git Worktree 隔离并行、Markdown 批注、以及多引擎接入（Codex / Gemini Antigravity）** 全部开源在了 **Mcode（MIT 协议）** 中：

- **GitHub 仓库**：`https://github.com/huangbh2020/mcode`
- **核心模块对照**（位于 `apps/desktop/src/main/providers/claude-sdk/` 与 `lib/`）：
  - `claudeExecutable.ts`：绕过 `.cmd` 垫片定位原生二进制与版本探测
  - `cliTransport.ts`：进程托管、NDJSON 帧路由与宽限期进程树强杀
  - `claudeCliQuery.ts`：参数翻译、`initialize` 握手、Skill 白名单与控制请求映射
  - `hostMcpHttp.ts`：带随机 Token 与 Host 校验的回环 HTTP MCP 服务器
  - `claudeTokenUsage.ts` & `SdkMessageAdapter.ts`：三路径上下文统计、流式去重与乱序防护
