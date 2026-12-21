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

## Branching & Commit Conventions

- Keep `master` as the only long-lived branch; create short-lived branches from `master`:
  - `feat/<short-name>`, `fix/<issue-or-name>`, `refactor/<name>`, `docs/<name>`, `chore/<name>`
- One branch / PR should focus on **one logical change**. Avoid bundling unrelated features or refactors.
- PRs are merged into `master` via **Squash and merge**, so the **PR title becomes the final commit message**.
- PR title format (checked automatically by CI):

```text
<type>(<scope>): <concise summary>
```

- **Allowed types**: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`
- **Recommended scopes** (optional, pick one — do not comma-join): `chat`, `desktop`, `mobile`, `plugin`, `browser`, `editor`, `git`, `terminal`, `ui`, `provider`, `contracts`, `ci`, `release`
- **Language**: Use concise Chinese consistently for summaries (e.g. `feat(plugin): 支持本地源目录同步`, `fix(chat): 修复光标偏移`).

## Submitting a Pull Request

1. Fork the repository (or push a branch if you have write access) and branch from `master`.
2. Keep changes focused and small; avoid mixing unrelated refactors.
3. Run `pnpm typecheck` and verify your changes locally.
4. Open a PR using the template, with a semantic title, a clear **why** and **what**, plus screenshots or recordings for UI changes.
5. Wait for CI (`Typecheck` and `Semantic PR Title`) to pass before squash-merging.
