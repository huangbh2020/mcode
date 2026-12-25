# Mcode Full Feature Reference

> Looking for the quick overview? Head back to the [README](../README.md).

This document details all IDE, Git, GitHub, LSP, Plugin, and Settings capabilities built into Mcode.

---

## Real-Time Conversation & Multi-Session

- **Structured streaming cards**: Assistant text, thinking blocks, tool calls, tool results, images, Mermaid diagrams, and generated videos render token-by-token.
- **Per-turn file snapshots & rewind**: Every turn snapshots modified files so you can rewind any historical turn in one click.
- **Split view & session forking**: Run up to 4 sessions side-by-side (`2×2`) with a shared composer, or fork any session to explore an alternative approach.
- **Rich composer**: Attach files, paste images, `@`-reference files, invoke slash commands, and dictate via local voice input.
- **Persistence**: Sessions persist to local SQLite (`better-sqlite3`) and auto-archive to stay organized.

## Terminal CLI Sessions

- Run raw interactive TUIs (`claude`, `codex`, `agy`, `pi`, `opencode`) inside app tabs with zero protocol glue.
- Scrollback snapshots restore automatically on reopen, and underlying conversations resume (`--resume` / conversation adoption).
- Existing terminal Pi conversations on disk can be discovered and imported into searchable GUI sessions.

## Workspace, File Tree & Monaco Editor

- **Project & Stream sidebars**: Classic project tree with pinning/grouping/archiving, plus an inbox-style session stream filtered by project, group, or worktree.
- **Agent-touched markers**: Highlights files created or modified during the current turn.
- **Monaco Editor**: 30+ languages, side-by-side `DiffEditor`, and **Preview** mode (Markdown + KaTeX math, Mermaid, images/video, PDF rendering).
- **Wide-panel mode**: Expand the right panel for code-heavy review with drag-to-resize splitters.

## Multi-Repo Git & GitHub Panel

- **Multi-repo discovery**: Recursively detects nested repos, monorepos, and submodules inside a project—one card per repo.
- **Serialized Git queue**: Self-heals stale `index.lock` files on submodules.
- **AI Git helpers**: Conventional-commit message generation from diffs + guided AI merge-conflict resolution.
- **GitHub PR & Issue panel**: Browse, comment, and merge PRs (squash / merge / rebase); triage issues and open `Fixes #N` draft/ready PRs directly from local branches (`safeStorage`-encrypted token or `gh` CLI fallback).

## Built-in Terminal & Language Servers (LSP)

- **Multi-tab terminal**: `xterm.js` + `node-pty` with background keep-alive across project switches and per-project bookmarked commands.
- **One-click LSP**: Install and toggle TypeScript/JavaScript, Python (`basedpyright`), Go (`gopls`), and Java (`jdtls`) for live diagnostics, hover, and go-to-definition inside Monaco.

## Plugins, MCP & Custom Endpoints

- **Cross-engine plugins**: Install plugins from git repos, local folders, or zip files (skills, slash commands, subagents, MCP servers) and deliver them across all engines.
- **MCP manager**: Configure stdio / HTTP MCP servers with per-server toggles and remote OAuth support.
- **Custom model endpoints**: Configure OpenAI-compatible or Anthropic-compatible gateways (per-model context window, thinking mode, custom headers) and assign different models per role (chat, commit messages, conflict resolution).

## Plugin Platform (App Extensions)

- **Extend the app itself**: Beyond agent-facing plugins, Plugin Platform v2 lets extensions contribute Monaco editor themes, terminal themes, syntax grammars, sandboxed UI panels (right sidebar or main editor tabs), custom editors for your own file types, and trusted background Node.js workers.
- **AI & Notification integration (`pluginApi 1.2`)**: Plugins register `@`-mentions (live context injected into the prompt) and controlled chat tools exposed to all five engines through one loopback MCP bridge — read-only tools are auto-approved, write tools go through the approval card; `ai.complete` gives plugins rate-limited one-shot completions from the host model; `notifications:webhook` lets panels and workers reuse host-configured DingTalk/Feishu/WeCom/HTTP webhook channels without handling secrets.
- **Tiered trust**: Every install is fingerprinted by tier × capabilities × contributions; any permission change requires explicit re-approval. Install from the built-in repository ([huangbh2020/mcode-plugins](https://github.com/huangbh2020/mcode-plugins)), a Git URL, local folder, or zip; mount a Dev folder for hot-reload; or type `/plugin` to have the in-app agent write one for you.

## Customization & Preferences

- **Appearance**: Light/dark themes, hand-drawn sketch presets (paper light / kraft dark), custom fonts, chat density.
- **Shortcuts & Mouse Gestures**: Customizable keyboard shortcuts and recorded drag gestures bound to app commands.
- **Notifications & Usage**: Per-category notifications and token usage statistics.
