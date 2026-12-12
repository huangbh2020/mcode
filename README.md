<div align="center">

<img src="apps/desktop/build/icon.png" alt="Mcode Logo" width="84" height="84" />

# Mcode

**Command Claude Code, Codex & Antigravity from one cockpit — and your phone.**

[![GitHub release](https://img.shields.io/github/v/release/huangbh2020/mcode?style=flat-square&color=38bdf8)](https://github.com/huangbh2020/mcode/releases)
[![GitHub stars](https://img.shields.io/github/stars/huangbh2020/mcode?style=flat-square&color=fbbf24)](https://github.com/huangbh2020/mcode/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e.svg?style=flat-square)](LICENSE)
[![Electron](https://img.shields.io/badge/Electron-37-47848F?style=flat-square)](https://www.electronjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?style=flat-square)](https://www.typescriptlang.org/)

**English** · [简体中文](README.zh-CN.md)

[Why Mcode](#-why-mcode) · [Comparison](#-how-mcode-compares) · [Quick Install](#-quick-install) · [Core Capabilities](#-core-capabilities) · [Development](#-requirements--development) · [Community](#-community--contributing)

</div>

<br />

![Mcode - Multi-agent command center](docs/images/hero-cockpit.png)

> **Free · Open Source (MIT) · Local-first · Zero telemetry · Uses your existing subscriptions**

---

## 🎯 Why Mcode?

Modern AI coding workflows are split across terminal windows and single-vendor apps. **Mcode** brings your **existing local agent CLIs** (`claude`, `codex`, `agy`, `pi`, `opencode`) into one unified desktop command center:

1. **Zero Lock-in, Native Protocols**: Mcode directly spawns your local `claude` CLI (`stream-json`) and `agy` CLI (`ACP`) — **no Agent SDK middleman, no bundled binaries, no system-prompt injection**. Your **Claude Pro/Max** and **Google Antigravity** logins work out of the box.
2. **True Parallel Execution**: Orchestrate multiple agents across isolated **Git worktrees**, review diffs in a multi-repo Git panel, and rewind any turn in one click.
3. **Code From Anywhere**: Pair your phone via LAN QR code or your own SSH reverse tunnel to monitor streaming output, approve tool calls, and inspect diffs without third-party relay servers.

---

## 📊 How Mcode Compares

| Capability | Mcode | Claude Desktop | Cursor | Opcode |
| :--- | :---: | :---: | :---: | :---: |
| **Claude Code + Codex + Antigravity in one UI** | ✅ | ❌ | ❌ | ❌ |
| **Uses your existing Claude Pro/Max & CLI logins** | ✅ | ✅ | ❌ (API / Sub) | ✅ |
| **Native CLI protocol (no SDK middleman, no prompt injection)** | ✅ | ✅ | ❌ | SDK wrapper |
| **Multi-agent orchestration + Git Worktree isolation** | ✅ | ❌ | Background agents | Basic |
| **Mobile remote control (LAN / SSH reverse tunnel)** | ✅ | ❌ | ❌ | ❌ |
| **Embedded browser with DOM element picking** | ✅ | ❌ | Basic | ❌ |
| **Open Source (MIT)** | ✅ | ❌ | ❌ | ✅ |

---

## ⚡ Quick Install

Download pre-built installers from [**GitHub Releases**](https://github.com/huangbh2020/mcode/releases):
- **macOS**: `.dmg` (Apple Silicon `arm64` & Intel `x64`)
- **Windows**: `.exe` NSIS installer (`x64`, per-user, no admin required)

<details>
<summary>First-launch notes for unsigned builds (macOS / Windows)</summary>

Mcode is a free MIT project without paid Apple Developer / Windows code-signing certificates, so direct downloads trigger an OS warning on first launch:
- **macOS**: Run `xattr -dr com.apple.quarantine /Applications/Mcode.app` after dragging Mcode to Applications (or on macOS 26+, open **System Settings → Privacy & Security → Open Anyway**).
- **Windows**: Click **More info → Run anyway** on the SmartScreen dialog.

</details>

---

## 🚀 Core Capabilities

### 1. Five Native Engines, One Cockpit & Multi-Repo Git
Switch agent providers per session (`Claude Code`, `Codex`, `Antigravity`, `Pi`, `OpenCode`), manage multi-account Antigravity quotas with isolated `--gemini-dir` homes, and stage/commit diffs across monorepos & submodules without leaving the cockpit.

| Engine | Protocol | Auth / Subscription | Notes |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `claude` CLI (`stream-json`) | Claude Pro/Max or API key | Zero prompt injection; custom Anthropic endpoints supported |
| **Google Antigravity** | `agy acp` (JSON-RPC 2.0) | Google OAuth / Gemini Key / GCP | Multi-account switching + zero-cost live quota bar |
| **OpenAI Codex** | `@openai/codex` App-Server | OpenAI / Responses API | Auto-downloaded on first use; custom endpoints supported |
| **Pi & OpenCode** | Native SDK / v2 | Custom OpenAI / Anthropic endpoints | Imports existing `.pi` terminal transcripts |

![Engine switcher and multi-repo Git panel](docs/images/engines-switcher.png)

---

### 2. Multi-Agent Orchestration & Mobile Remote

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>🧠 Visual Orchestration &amp; Git Worktrees</h4>
      <p>Decompose a goal into a dependency graph, dispatch parallel workers into isolated <strong>Git worktrees</strong>, supervise approvals, and merge back in one click. Split view supports up to <code>2×2</code> sessions with per-turn file rewind.</p>
      <img src="docs/images/orchestration-canvas.png" alt="Multi-agent orchestration overview" />
    </td>
    <td width="50%" valign="top">
      <h4>📱 Mobile Remote Control (LAN / SSH)</h4>
      <p>Scan the QR code over LAN or tunnel through your own VPS via <strong>SSH reverse tunnel</strong>. Watch tokens stream live, approve/deny tool calls, review diffs, and rewind turns straight from your phone.</p>
      <img src="docs/images/mobile-remote.png" alt="Mobile remote pairing dialog" />
    </td>
  </tr>
</table>

---

### 3. Embedded Browser, Terminal TUIs & Full IDE

- **Embedded Browser & Element Picker**: Multi-tab Chromium view with persistent logins, mobile/desktop device presets, and one-click DOM element picking that injects HTML + stable selectors into your prompt.
- **Raw CLI Terminal Tabs**: Run interactive `claude`, `codex`, `agy`, `pi`, or `opencode` TUIs with scrollback restore and `--resume`.
- **IDE Essentials**: Monaco Editor (30+ languages + side-by-side Diff), GitHub PR/Issue panel, cross-engine Plugins & MCP manager, and one-click LSP setup (TS, Python, Go, Java).

👉 See [docs/features.md](docs/features.md) for the complete feature breakdown.

---

## 🛠 Requirements & Development

### Agent CLI Prerequisites
- **Claude Code**: `npm i -g @anthropic-ai/claude-code` (`v2.1.218+`), logged in via `claude`.
- **Google Antigravity**: `agy` CLI (`v1.5.5+`), logged in via `agy acp --login` (or Gemini API key / GCP).
- **Codex / Pi**: Runtimes download automatically on first use; configure endpoints in **Settings → Models**.

### Build from Source
Requires **Node.js ≥ 22.13** and **pnpm ≥ 9**.

```bash
git clone https://github.com/huangbh2020/mcode.git
cd mcode
pnpm install
pnpm dev
```

```bash
pnpm typecheck   # Type-check all packages
pnpm build       # Build with electron-vite
pnpm package     # Build macOS / Windows installers -> apps/desktop/release/
```

---

## 🤝 Community & Contributing

- **Issues & Ideas**: [Open an issue](https://github.com/huangbh2020/mcode/issues)
- **Pull Requests**: Read [CONTRIBUTING.md](CONTRIBUTING.md)
- **WeChat User Group**:

<details>
<summary>Scan QR code to join the WeChat group (Chinese community)</summary>

![Mcode WeChat user group QR code](docs/images/沟通群二维码.png)

*If the QR code has expired, please open an [issue](https://github.com/huangbh2020/mcode/issues) and we'll refresh it.*

</details>

---

<div align="center">

If Mcode helps your workflow, please **⭐ star the repo** to help more developers discover it!

</div>
