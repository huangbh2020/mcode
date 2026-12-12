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

[为什么选 Mcode](#-为什么选-mcode) · [竞品对比](#-竞品对比) · [快速安装](#-快速安装) · [核心能力](#-核心能力) · [源码开发](#-环境要求与源码开发) · [社区与贡献](#-社区与贡献)

</div>

<br />

![Mcode - 多 Agent 并行指挥中心](docs/images/hero-cockpit.png)

> **免费开源（MIT）· 本地优先 · 无遥测追踪 · 直接复用你现有的官方订阅**

---

## 🎯 为什么选 Mcode？

AI 编程 Agent 散落在各自的终端和独立客户端里。**Mcode** 把你本机已有的官方 CLI（`claude`、`codex`、`agy`、`pi`、`opencode`）统一收进一个桌面指挥舱：

1. **原生协议直连，零锁定**：直接拉起本机 `claude` CLI（`stream-json`）与 `agy` CLI（`ACP`）——**无 Agent SDK 中间层、无内置魔改二进制、无系统提示词注入**。你的 **Claude Pro/Max 订阅**与 **Google Antigravity 账号**开箱即用。
2. **真正的多 Agent 并行**：把复杂需求拆解后派发到隔离的 **Git Worktree** 并行改代码，在多仓库 Git 面板审查 Diff，随时一键回滚任意轮次。
3. **随时随地手机遥控**：局域网扫码或通过你自己的 VPS 建立 SSH 反向隧道，在手机上实时看输出、审批工具调用、查看 Diff，零第三方中继服务器。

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
