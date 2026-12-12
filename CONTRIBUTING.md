# Contributing to Mcode

Thank you for your interest in contributing to **Mcode**! Whether it's fixing a bug, improving documentation, or proposing a workflow improvement, your help is welcome.

## Prerequisites

- **Node.js** >= 22.13
- **pnpm** >= 9 (`corepack enable && corepack prepare pnpm@latest --activate`)
- At least one supported agent CLI for end-to-end testing (e.g., `claude`, `@openai/codex`, or `agy`).

## Development Setup

```bash
git clone https://github.com/huangbh2020/mcode.git
cd mcode
pnpm install
pnpm dev
```

Before opening a pull request, please verify type-checking and build pass:

```bash
pnpm typecheck
pnpm build
```

## Architecture Overview

- `packages/contracts/` — Shared cross-process schemas (`zod`), `RuntimeEvent`, and IPC contracts.
- `apps/desktop/src/main/` — Electron main process, `AgentProvider` implementations (`claude-sdk`, `pi-sdk`, etc.), SQLite persistence, IDE services (git, terminal, LSP).
- `apps/desktop/src/preload/` — `contextBridge` whitelist API.
- `apps/desktop/src/renderer/` — React 19 + Zustand + Tailwind CSS UI.

For detailed technical conventions and protocol notes, see [AGENTS.md](AGENTS.md) and [docs/tech-stack.md](docs/tech-stack.md).

## Submitting a Pull Request

1. Fork the repository and create a branch from `master`.
2. Keep changes focused and small; avoid mixing unrelated refactors.
3. Run `pnpm typecheck` and verify your changes locally.
4. Open a PR with a clear description of the **why** and **what**, plus screenshots or recordings for UI changes.
