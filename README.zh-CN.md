<div align="center">

<img src="apps/desktop/build/icon.png" alt="Mcode Logo" width="84" height="84" />

# Mcode

**一个指挥舱，并行调度 Claude Code、Codex 与 Antigravity，手机随时遥控。**

[![GitHub release](https://img.shields.io/github/v/release/huangbh2020/mcode?style=flat-square&color=38bdf8)](https://github.com/huangbh2020/mcode/releases)
[![GitHub stars](https://img.shields.io/github/stars/huangbh2020/mcode?style=flat-square&color=fbbf24)](https://github.com/huangbh2020/mcode/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e.svg?style=flat-square)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-37-47848F?style=flat-square)](https://www.electronjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square)](https://www.typescriptlang.org/)

[English](README.md) · **简体中文**

[为什么选 Mcode](#-为什么选-mcode) · [竞品对比](#-竞品对比) · [快速安装](#-快速安装) · [核心能力](#-核心能力) · [插件平台](#-插件平台扩展-mcode-本身) · [源码开发](#-环境要求与源码开发) · [社区与贡献](#-社区与贡献)

</div>

<br />

![Mcode - 多 Agent 并行指挥中心](docs/images/mcode-demo.gif)

> **免费开源（MIT）· 本地优先 · 无遥测追踪 · 直接复用你现有的官方订阅**

---

## 🎯 为什么选 Mcode？

AI 编程 Agent 散落在各自的终端和独立客户端里。**Mcode** 把你本机已有的官方 CLI（`claude`、`codex`、`agy`、`pi`、`opencode`）统一收进一个桌面指挥舱：

1. **原生协议直连，零锁定**：直接拉起本机 `claude` CLI（`stream-json`）与 `agy` CLI（`ACP`）——**无 Agent SDK 中间层、无内置魔改二进制、无系统提示词注入**。你的 **Claude Pro/Max 订阅**与 **Google Antigravity 账号**开箱即用。
2. **真正的多 Agent 并行**：把复杂需求拆解后派发到隔离的 **Git Worktree** 并行改代码，在多仓库 Git 面板审查 Diff，随时一键回滚任意轮次。
3. **随时随地手机遥控**：局域网扫码或通过你自己的 VPS 建立 SSH 反向隧道，在手机上实时看输出、审批工具调用、查看 Diff，零第三方中继服务器。
4. **应用本身可扩展**：开放的[插件平台](#-插件平台扩展-mcode-本身)——主题、沙箱面板、自定义编辑器与后台 Worker，并通过 `@` 提及与 AI 可调用的工具接入对话。用 `/plugin` 向 Agent 描述需求即可写出一个插件。

---

## 📊 竞品对比

| 核心能力 | Mcode | Claude Desktop | Cursor | Opcode |
| :--- | :---: | :---: | :---: | :---: |
| **Claude Code + Codex + Antigravity 统一驾驶舱** | ✅ | ❌ | ❌ | ❌ |
| **直接复用 Claude Pro/Max 与本地 CLI 登录态** | ✅ | ✅ | ❌ | ✅ |
| **原生 CLI 协议直连（无 SDK 中间层、无提示词注入）** | ✅ | ✅ | ❌ | SDK 封装 |
| **可视化多 Agent 编排 + Git Worktree 隔离并行** | ✅ | ❌ | 后台 Agent | 基础支持 |
| **手机端实时遥控（局域网 / SSH 反向隧道流式与审批）** | ✅ | ❌ | ❌ | ❌ |
| **内置浏览器 + DOM 元素级拾取** | ✅ | ❌ | 基础支持 | ❌ |
| **完全开源（MIT）** | ✅ | ❌ | ❌ | ✅ |

---

## ⚡ 快速安装

前往 [**GitHub Releases**](https://github.com/huangbh2020/mcode/releases) 下载最新版本：
- **macOS**：`.dmg`（Apple Silicon `arm64` / Intel `x64`）
- **Windows**：`.exe` NSIS 安装包（`x64`，单用户安装，无需管理员权限）

<details>
<summary>首次启动未签名提示处理说明（macOS / Windows）</summary>

Mcode 为免费 MIT 开源项目，暂未购买付费代码签名证书，直接下载安装包首次打开会触发系统安全提示：
- **macOS**：将应用拖入「应用程序」后，在终端执行 `xattr -dr com.apple.quarantine /Applications/Mcode.app`（macOS 26+ 请前往「系统设置 → 隐私与安全性 → 仍要打开」）。
- **Windows**：在 SmartScreen 弹窗中点击 **更多信息 → 仍要运行**。

</details>

---

## 🚀 核心能力

### 1. 五大原生引擎统一切换 & 多仓库 Git 管理
会话前自由选择引擎（`Claude Code`、`Codex`、`Antigravity`、`Pi`、`OpenCode`），支持 Antigravity 多账号独立隔离与零消耗配额监控，并在右侧直接完成多仓库/子模块 Git Diff 审查与提交。

| 引擎 | 协议通道 | 鉴权 / 订阅方式 | 特性说明 |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude` CLI (`stream-json`) | Claude Pro/Max 或 API Key | 零提示词注入，支持自定义 Anthropic 兼容中转端点 |
| **Google Antigravity** | `agy acp` (JSON-RPC 2.0) | Google OAuth / Gemini Key / GCP | 多账号 `--gemini-dir` 隔离 + 零消耗实时配额条 |
| **OpenAI Codex** | `@openai/codex` App-Server | OpenAI / Responses API | 首次使用自动下载运行时，支持第三方中转端点 |
| **Pi & OpenCode** | 原生 SDK / v2 | 自定义 OpenAI / Anthropic 端点 | 支持扫描并导入 `.pi` 终端历史会话 |

![多引擎切换与多仓库 Git 面板](docs/images/engines-switcher.png)

---

### 2. 多 Agent 自动编排 & 手机端实时遥控

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>🧠 可视化编排 &amp; Git Worktree 并行</h4>
      <p>自动将目标拆解为带依赖的任务图，为每个 Worker 分配隔离的 <strong>Git Worktree</strong> 并行修改代码，完成后一键合并回主分支。支持最多 <code>2×2</code> 分屏与单轮文件快照回滚。</p>
      <img src="docs/images/orchestration-canvas.png" alt="多 Agent 编排总览" />
    </td>
    <td width="50%" valign="top">
      <h4>📱 手机端远程遥控（LAN / SSH 隧道）</h4>
      <p>局域网扫码直连，或通过你自己的 VPS 建立 <strong>SSH 反向隧道</strong>随时随地访问。在手机上实时观看流式输出、批准/拒绝工具调用、查看 Diff 并回滚轮次。</p>
      <img src="docs/images/mobile-remote.png" alt="手机端配对弹窗" />
    </td>
  </tr>
</table>

---

### 3. 内置浏览器拾取、原生终端 TUI 与全套 IDE

- **内置浏览器与元素拾取**：多标签浏览器持久化保留登录态，支持桌面/手机视口模拟；点击页面任意元素即可把 HTML 与稳定选择器直接注入对话输入框。
- **原生终端 CLI 标签页**：直接在应用内运行 `claude` / `codex` / `agy` / `pi` / `opencode` 原生 TUI，支持画面恢复与 `--resume` 对话续接。
- **完整 IDE 能力**：Monaco 编辑器（30+ 语言高亮与并排 Diff）、GitHub PR/Issue 面板、跨引擎插件与 MCP 管理、一键启用 LSP（TS、Python、Go、Java）。

👉 完整功能清单请查看 [docs/features.md](docs/features.md)。

---

## 🧩 插件平台：扩展 Mcode 本身

Mcode 不仅能为 Agent 扩展（技能、斜杠命令、MCP 服务），更能扩展**应用本身**：主题、UI 面板、自定义文件编辑器，以及直接接入 AI 对话的后台工作进程。

<div align="center">

**📦 官方插件仓库 · [github.com/huangbh2020/mcode-plugins](https://github.com/huangbh2020/mcode-plugins)**

[![插件仓库](https://img.shields.io/badge/Plugin_Repo-huangbh2020%2Fmcode--plugins-22c55e?style=flat-square)](https://github.com/huangbh2020/mcode-plugins)
[![开发规范](https://img.shields.io/badge/Spec-PLUGIN__SPEC.md-38bdf8?style=flat-square)](https://github.com/huangbh2020/mcode-plugins/blob/master/PLUGIN_SPEC.md)

</div>

### 插件能做什么

| 执行档位 | 可构建 | 信任模型 |
| :--- | :--- | :--- |
| **纯数据** | Monaco 编辑器主题、终端主题、语法高亮 | 一键安装——纯数据，不运行任何代码 |
| **沙箱 UI** | 右侧边栏面板或主编辑区 Tab 面板；为自定义文件类型提供专属编辑器 | 独立 origin 与存储分区的隔离 frame，**网络完全封闭**，版本化的 `window.mcode` Host API |
| **可信 Worker** | 以上全部 + 后台 Node.js 工作进程（SQLite/MySQL/PostgreSQL、HTTP/WebSocket、本地文件、CLI） | 需显式批准；以独立 `utilityProcess` 运行 |

**为 AI 而生**（`pluginApi 1.1`）：

- **`@` 提及**——插件可注册 `@todos`、`@db` 等：输入即搜索、选中即把实时上下文注入提示词。
- **对话工具**——插件向**全部五大引擎**（Claude Code、Codex、Antigravity、Pi、OpenCode）统一注册受控工具（`readonly` / `write`），经单一 loopback MCP 桥暴露；只读工具免审批，写工具走标准审批卡。
- **`ai.complete`**——插件可向宿主模型请求限流的轻量单轮生成，不写入会话历史。

**权限模型**：每次安装按「档位 × 能力 × 贡献点」计算指纹。权限不变的更新静默生效；新增能力、档位升级或来源变更都必须显式重新审批——即使是 AI Agent 替你写的插件。

### 现成插件

| 插件 | 功能 |
| :--- | :--- |
| **待办事项**（`todos`） | 滴答清单风格的任务工作台：多级子任务、Markdown 笔记、排期。在对话里用 `@todos` 引用任务，面板关着也能让 AI 查询 / 创建 / 更新。 |
| **数据库工作台**（`dbconsole`） | MySQL / PostgreSQL / SQLite 工作台：自动补全、片段库、增删改查、危险 SQL 二次确认。`@db` 引用一张表，直接问 AI。 |

### 几秒装好

点击标题栏的 **🧩 拼图图标**，或打开 **设置 → 插件 → 应用扩展**：

1. **扩展仓库**页签 → 对 [`huangbh2020/mcode-plugins`](https://github.com/huangbh2020/mcode-plugins) 里的任意插件一键**启用**（内置仓库，支持一键更新）。
2. 也可以从**本地文件夹**、**`.zip`** 或 **Git 仓库**安装；开发时挂载「开发文件夹」实时热重载。

### 说一句话，写一个插件

在任意会话输入 **`/plugin` + 你的需求**。Mcode 会注入完整的[插件平台规范与 Host API 参考](https://github.com/huangbh2020/mcode-plugins/blob/master/PLUGIN_SPEC.md)，Agent 在项目内写出 `mcode-plugins/<id>/`（**无需构建**——TS/TSX 实时转译），随后弹出的**「挂载并审查」**卡片把权限决定权交还给*你*。Schema 与类型：[`mcode-plugin.v1.schema.json`](docs/schemas/mcode-plugin.v1.schema.json) · [`plugin-types.d.ts`](docs/schemas/plugin-types.d.ts)。

---

## 🛠 环境要求与源码开发

### 运行环境要求
- **Claude Code**：本机安装 `npm i -g @anthropic-ai/claude-code`（`v2.1.218+`）并完成 `claude` 登录。
- **Google Antigravity**：安装 `agy` CLI（`v1.5.5+`）并登录（或配置 API Key / GCP）。
- **Codex / Pi**：首次使用时自动按需下载运行时，在 **设置 → 模型配置** 中配置模型端点即可。

### 本地源码运行
需要 **Node.js ≥ 22.13** 与 **pnpm ≥ 9**：

```bash
git clone https://github.com/huangbh2020/mcode.git
cd mcode
pnpm install
pnpm dev
```

```bash
pnpm typecheck   # 全量 TypeScript 类型检查
pnpm build       # 构建生产包
pnpm package     # 打包 macOS / Windows 安装包 -> apps/desktop/release/
```

---

## 🤝 社区与贡献

- **问题反馈与建议**：[提交 Issue](https://github.com/huangbh2020/mcode/issues)
- **参与贡献**：查看 [CONTRIBUTING.md](CONTRIBUTING.md)
- **微信交流群**：

![Mcode 微信交流群二维码](docs/images/沟通群二维码.png)

*如二维码过期，欢迎通过 [Issue](https://github.com/huangbh2020/mcode/issues) 联系更新。*

---

<div align="center">

如果 Mcode 对你有帮助，欢迎点一颗 **⭐ Star** 支持项目发展！

</div>
