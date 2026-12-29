/**
 * Active file-explorer workspace resolver for `FilesPanel`, `SearchDialog`,
 * `ChatPane` file links, and `@project` mention clicks.
 *
 * Deliberately separate from `lib/activeWorkspace.ts` (`useActiveFileWorkspace`),
 * whose global semantics stay unchanged so `TerminalPanel`, `BrowserPanel`,
 * `GitHubPanel`, and `CommandPalette` are unaffected.
 *
 * - Regular project sessions → identical to `useActiveFileWorkspace()`:
 *   `bucketKey = activeProjectId`, `path = project.path`.
 * - Bot sessions → resolves the Bot's ordered workspace list (default project,
 *   other authorized projects, deduplicated Worker worktrees, Bot home dir),
 *   respects per-Bot persisted selection (`sessionStore.botFileWorkspaceByBot`),
 *   and defaults to the bound default project (falling back to Bot home dir).
 */
import { useEffect, useMemo } from "react";
import { BOT_HOME_PROJECT_ID, type Bot } from "@contracts/bot";
import type { FileViewMode } from "@contracts/ipc";
import { isWebTransport } from "@renderer/lib/api.js";
import {
  buildBotFileWorkspaceOptions,
  findWorkspaceOptionForPath,
  resolveSelectedBotWorkspace,
  type BotFileWorkspaceOption,
} from "@renderer/lib/botFileWorkspaces.js";
import { collectBotWorkerSessions } from "@renderer/components/bots/botPendingAttention.js";
import { resolveBotHomePath, useBotStore } from "@renderer/stores/botStore.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";

const EMPTY_OPTIONS: BotFileWorkspaceOption[] = [];

export interface ActiveFilesWorkspace {
  isBotContext: boolean;
  bot: Bot | null;
  /** Effective filesystem root path for `FilesPanel` / `SearchDialog` / `FileLink`. */
  path: string | null;
  /** Display name for the active workspace. */
  name: string | null;
  /** Store bucket key (`project.id` for real projects, `worktree:<norm>`, or `__mcode_bots_home__:<botId>`). */
  bucketKey: string | null;
  /** Candidate workspaces when in a Bot context (empty for regular sessions). */
  options: BotFileWorkspaceOption[];
  /** Currently selected option when in a Bot context. */
  activeOption: BotFileWorkspaceOption | null;
}

function resolveBotForSession(
  bots: ReadonlyArray<Bot>,
  botId: string | null | undefined,
  sessionId: string | null | undefined,
): Bot | null {
  if (botId) {
    const byId = bots.find((b) => b.id === botId);
    if (byId) return byId;
  }
  if (sessionId) {
    return bots.find((b) => b.homeSessionId === sessionId) ?? null;
  }
  return null;
}

export function useActiveFilesWorkspace(): ActiveFilesWorkspace {
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? (s.getSessionById(s.activeSessionId) ?? null) : null,
  );
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const worktreeInfoByRepo = useSessionStore((s) => s.worktreeInfoByRepo);
  const botFileWorkspaceByBot = useSessionStore((s) => s.botFileWorkspaceByBot);

  const bots = useBotStore((s) => s.bots);
  const botsRoot = useBotStore((s) => s.botsRoot);
  const botsLoaded = useBotStore((s) => s.loaded);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);

  const isBotContext =
    activeProjectId === BOT_HOME_PROJECT_ID || activeSession?.kind === "bot";

  useEffect(() => {
    if (!botsLoaded && !isWebTransport && isBotContext) {
      void useBotStore.getState().loadBots();
    }
  }, [botsLoaded, isBotContext]);

  const bot = useMemo(
    () =>
      isBotContext
        ? resolveBotForSession(bots, activeSession?.botId, activeSessionId)
        : null,
    [isBotContext, bots, activeSession?.botId, activeSessionId],
  );

  // Ensure the Bot's session list is hydrated so Worker worktrees populate in the switcher.
  useEffect(() => {
    if (!bot || isWebTransport) return;
    if (useBotStore.getState().sessionsByBot[bot.id] === undefined) {
      void useBotStore.getState().loadBotSessions(bot.id);
    }
  }, [bot]);

  const botOptions = useMemo<BotFileWorkspaceOption[]>(() => {
    if (!bot) return EMPTY_OPTIONS;
    const workers = Array.from(
      collectBotWorkerSessions(bot.id, sessionsByBot, orchWorkersById).values(),
    );
    const botHomePath = resolveBotHomePath(botsRoot, bot.slug);
    return buildBotFileWorkspaceOptions({
      bot,
      botHomePath,
      projects,
      workerSessions: workers,
      worktreeInfoByRepo,
    });
  }, [bot, botsRoot, projects, sessionsByBot, orchWorkersById, worktreeInfoByRepo]);

  return useMemo<ActiveFilesWorkspace>(() => {
    if (activeProjectId && activeProjectId !== BOT_HOME_PROJECT_ID) {
      const proj = projects.find((p) => p.id === activeProjectId);
      if (proj) {
        return {
          isBotContext: false,
          bot: null,
          path: proj.path,
          name: proj.name,
          bucketKey: proj.id,
          options: EMPTY_OPTIONS,
          activeOption: null,
        };
      }
    }
    if (isBotContext && bot) {
      const selectedId = botFileWorkspaceByBot[bot.id] ?? null;
      const activeOption = resolveSelectedBotWorkspace(botOptions, selectedId);
      return {
        isBotContext: true,
        bot,
        path: activeOption?.path ?? null,
        name: activeOption?.name ?? null,
        bucketKey: activeOption?.bucketKey ?? null,
        options: botOptions,
        activeOption,
      };
    }
    return {
      isBotContext,
      bot: null,
      path: null,
      name: null,
      bucketKey: activeProjectId,
      options: EMPTY_OPTIONS,
      activeOption: null,
    };
  }, [activeProjectId, projects, isBotContext, bot, botFileWorkspaceByBot, botOptions]);
}

/** Synchronous snapshot for event handlers (`FileLink`, `@project` click, etc.). */
export function getActiveFilesWorkspaceSnapshot(botIdOverride?: string | null): ActiveFilesWorkspace {
  const s = useSessionStore.getState();
  const b = useBotStore.getState();
  const activeSession = s.activeSessionId ? (s.getSessionById(s.activeSessionId) ?? null) : null;
  const isBotContext =
    Boolean(botIdOverride) ||
    s.activeProjectId === BOT_HOME_PROJECT_ID ||
    activeSession?.kind === "bot";

  if (!isBotContext) {
    const proj = s.activeProjectId
      ? s.projects.find((p) => p.id === s.activeProjectId)
      : undefined;
    return {
      isBotContext: false,
      bot: null,
      path: proj?.path ?? null,
      name: proj?.name ?? null,
      bucketKey: proj?.id ?? s.activeProjectId,
      options: EMPTY_OPTIONS,
      activeOption: null,
    };
  }

  const bot = resolveBotForSession(
    b.bots,
    botIdOverride ?? activeSession?.botId,
    s.activeSessionId,
  );
  if (!bot) {
    return {
      isBotContext: true,
      bot: null,
      path: null,
      name: null,
      bucketKey: null,
      options: EMPTY_OPTIONS,
      activeOption: null,
    };
  }

  const workers = Array.from(
    collectBotWorkerSessions(bot.id, b.sessionsByBot, s.orchWorkersById).values(),
  );
  const botHomePath = resolveBotHomePath(b.botsRoot, bot.slug);
  const options = buildBotFileWorkspaceOptions({
    bot,
    botHomePath,
    projects: s.projects,
    workerSessions: workers,
    worktreeInfoByRepo: s.worktreeInfoByRepo,
  });
  const selectedId = s.botFileWorkspaceByBot[bot.id] ?? null;
  const activeOption = resolveSelectedBotWorkspace(options, selectedId);

  return {
    isBotContext: true,
    bot,
    path: activeOption?.path ?? null,
    name: activeOption?.name ?? null,
    bucketKey: activeOption?.bucketKey ?? null,
    options,
    activeOption,
  };
}

/** Switch the active Bot's right-panel `FilesPanel` to a specific workspace
 *  (e.g. from `@project` mention click or `BotDetailDialog` Workers tab) and
 *  reveal the right panel `files` tab without touching `centerTabFocus`. */
export function openBotWorkspaceInFilesPanel(botId: string, workspaceId: string): boolean {
  const snap = getActiveFilesWorkspaceSnapshot(botId);
  if (!snap.bot) return false;
  const target = snap.options.find((o) => o.id === workspaceId);
  if (!target) return false;
  const s = useSessionStore.getState();
  s.setBotFileWorkspace(botId, target.id);
  s.revealRightFilesPanel();
  return true;
}

/** Open a file from inside a Bot conversation, honoring the configured
 *  `tabsFilePreviewPlacement` (`center` / `center-split` / `sidebar`) just like
 *  regular sessions. Automatically switches the Bot's active file workspace if
 *  the file belongs to another authorized project / worktree / Bot home dir. */
export function openFileInBotRightPanel(
  filePath: string,
  opts?: {
    line?: number;
    column?: number;
    endLine?: number;
    viewMode?: FileViewMode;
    diff?: boolean;
    before?: string;
    botId?: string | null;
  },
): void {
  const snap = getActiveFilesWorkspaceSnapshot(opts?.botId);
  const s = useSessionStore.getState();
  if (!snap.isBotContext || !snap.bot) {
    s.openFileInIde(filePath, {
      line: opts?.line,
      column: opts?.column,
      endLine: opts?.endLine,
      viewMode: opts?.viewMode,
      diff: opts?.diff,
      before: opts?.before,
    });
    return;
  }

  const matched = findWorkspaceOptionForPath(
    snap.options,
    filePath,
    snap.activeOption?.id ?? null,
  );
  if (matched && matched.id !== snap.activeOption?.id) {
    s.setBotFileWorkspace(snap.bot.id, matched.id);
  }
  const bucketKey = matched?.bucketKey ?? snap.bucketKey ?? undefined;
  s.openFileInIde(filePath, {
    line: opts?.line,
    column: opts?.column,
    endLine: opts?.endLine,
    viewMode: opts?.viewMode,
    diff: opts?.diff,
    before: opts?.before,
    bucketKey,
  });
}
