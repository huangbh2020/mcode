/**
 * MobileFilesScreen — touch-first read-only file browser for the mobile shell.
 *
 * Features:
 *  - Consumes `useActiveFilesWorkspace()` so Bot sessions gain full
 *    multi-workspace switching (default bound project, authorized projects,
 *    materialized Worker worktrees, and Bot home dir) via `BotWorkspaceSwitcher`.
 *  - Auto-refreshes the active directory listing when `botStore.filesRevisionByBot`
 *    or per-session `turnFiles` updates (preserving current breadcrumb path).
 *  - Missing/broken Bot worktree fallback with one-tap jump back to Bot home
 *    or another authorized project (mirroring desktop `FilesPanel`).
 *  - Instant file search (`api.file.search`) inside the active workspace.
 *  - Opens files through `sessionStore.openMobileViewer` so file taps here and
 *    file clicks inside chat share one unified fullscreen preview + Back stack.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import type { BotFileWorkspaceOption } from "@renderer/lib/botFileWorkspaces.js";
import {
  EMPTY_TURN_FILES,
  useSessionStore,
  selectActiveEnvPath,
} from "@renderer/stores/sessionStore.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { cn } from "@renderer/lib/cn.js";
import { worktreeDisplayName } from "@renderer/lib/worktree.js";
import type { TurnFileEntry } from "@renderer/lib/turnFiles.js";
import type { FileSearchEntry, FileTreeEntry } from "@contracts/ipc";
import { BotWorkspaceSwitcher } from "@renderer/components/ide/BotWorkspaceSwitcher.js";
import {
  IconAlertTriangle,
  IconArrowUp,
  IconChevronRight,
  IconFolder,
  IconHome,
  IconLoader2,
  IconRefresh,
  IconSearch,
  IconX,
} from "@renderer/lib/icons.js";
import { FileTypeIcon, FolderTypeIcon } from "@renderer/lib/fileIcon.js";

export function MobileFilesScreen() {
  const { t } = useI18n();
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? (s.getSessionById(s.activeSessionId) ?? null) : null,
  );
  const projects = useSessionStore((s) => s.projects);
  const project = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );
  const {
    isBotContext,
    bot,
    path: botWsPath,
    name: botWsName,
    options: botWorkspaceOptions,
    activeOption: activeBotOption,
  } = useActiveFilesWorkspace();
  const regularEnvPath = useSessionStore(selectActiveEnvPath);
  const envPath = isBotContext ? botWsPath : regularEnvPath;
  const worktreeNames = useSessionStore((s) => s.worktreeNames);
  const setBotFileWorkspace = useSessionStore((s) => s.setBotFileWorkspace);
  const openMobileViewer = useSessionStore((s) => s.openMobileViewer);

  const trackedBotId = bot?.id ?? activeSession?.botId ?? null;
  const botFilesRevision = useBotStore((s) =>
    trackedBotId ? (s.filesRevisionByBot[trackedBotId] ?? 0) : 0,
  );
  const turnFiles = useSessionStore((s) =>
    activeSessionId ? (s.turnFilesBySession[activeSessionId] ?? EMPTY_TURN_FILES) : EMPTY_TURN_FILES,
  );

  const [stack, setStack] = useState<Array<{ name: string; path: string }>>([]);
  const [entries, setEntries] = useState<FileTreeEntry[] | null>(null);
  const [rootLoadFailed, setRootLoadFailed] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const loadSeqRef = useRef(0);

  // Instant filename search within the active workspace/worktree.
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FileSearchEntry[] | null>(null);
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setStack(envPath ? [{ name: "", path: envPath }] : []);
    setRootLoadFailed(false);
    setSearchOpen(false);
    setQuery("");
    setSearchResults(null);
  }, [envPath]);

  // Auto-refresh when the Bot's files change (e.g. SOUL.md / MEMORY.md / Worker edits)
  // without discarding the user's current directory stack.
  const prevBotRevRef = useRef<{ botId: string | null; rev: number }>({
    botId: null,
    rev: 0,
  });
  useEffect(() => {
    const prev = prevBotRevRef.current;
    prevBotRevRef.current = { botId: trackedBotId, rev: botFilesRevision };
    if (prev.botId !== null && prev.botId === trackedBotId && botFilesRevision !== prev.rev) {
      setRefreshNonce((n) => n + 1);
    }
  }, [trackedBotId, botFilesRevision]);

  // Also refresh when the active session writes/creates files in the current turn.
  const prevTurnFilesRef = useRef<{ sessionId: string | null; files: TurnFileEntry[] | undefined }>({
    sessionId: null,
    files: undefined,
  });
  useEffect(() => {
    const prev = prevTurnFilesRef.current;
    prevTurnFilesRef.current = { sessionId: activeSessionId, files: turnFiles };
    if (prev.files === undefined) return;
    if (prev.sessionId !== activeSessionId) return;
    if (turnFiles !== prev.files) setRefreshNonce((n) => n + 1);
  }, [activeSessionId, turnFiles]);

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

  useEffect(() => {
    const q = query.trim();
    if (!q || !envPath) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api.file
        .search({ projectPath: envPath, query: q, limit: 60 })
        .then((res) => {
          if (!cancelled) setSearchResults(res.files);
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, envPath, refreshNonce]);

  const rootLabel = useMemo(() => {
    if (!envPath) return "";
    if (isBotContext) {
      return botWsName ?? envPath.split(/[\\/]/).pop() ?? "";
    }
    if (!project || envPath === project.path) return project?.name ?? "";
    return worktreeDisplayName(envPath, worktreeNames);
  }, [envPath, isBotContext, botWsName, project, worktreeNames]);

  const shownStack = useMemo(
    () =>
      stack.length === 0 || stack[0].name === rootLabel
        ? stack
        : [{ ...stack[0], name: rootLabel }, ...stack.slice(1)],
    [stack, rootLabel],
  );

  const current = stack[stack.length - 1];

  const load = useCallback(
    async (dir: { name: string; path: string }, opts?: { silent?: boolean }) => {
      if (!envPath) return;
      const seq = ++loadSeqRef.current;
      const isRootDir = dir.path === envPath;
      if (opts?.silent) {
        setRefreshing(true);
      } else {
        setEntries(null);
      }
      try {
        const dirPath = dir.path.slice(envPath.length).replace(/^[\\/]/, "");
        const res = await api.file.listDir({ projectPath: envPath, dirPath });
        if (loadSeqRef.current !== seq) return;
        setRootLoadFailed(false);
        setEntries(res.entries);
      } catch (err) {
        if (loadSeqRef.current !== seq) return;
        console.warn("mobile files listDir failed:", err);
        if (isRootDir) setRootLoadFailed(true);
        setEntries([]);
      } finally {
        if (loadSeqRef.current === seq) setRefreshing(false);
      }
    },
    [envPath],
  );

  const lastLoadedDirRef = useRef<string | null>(null);
  useEffect(() => {
    if (!current) return;
    const silent = lastLoadedDirRef.current === current.path && entries !== null;
    lastLoadedDirRef.current = current.path;
    void load(current, { silent });
    // Intentionally triggered on `current`, `load`, and `refreshNonce` only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, load, refreshNonce]);

  const handleSelectBotWorkspace = useCallback(
    (opt: BotFileWorkspaceOption) => {
      if (!bot) return;
      setRootLoadFailed(false);
      setBotFileWorkspace(bot.id, opt.id);
    },
    [bot, setBotFileWorkspace],
  );

  const handleManualRefresh = useCallback(() => {
    setRootLoadFailed(false);
    setRefreshNonce((n) => n + 1);
  }, []);

  const descend = (e: FileTreeEntry) => {
    if (e.isDir) {
      setStack((prev) => [...prev, { name: e.name, path: e.path }]);
    } else {
      openMobileViewer({ kind: "file", name: e.name, path: e.path });
    }
  };

  const up = () => {
    setStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  };

  const botHomeOpt = isBotContext
    ? (botWorkspaceOptions.find((o) => o.kind === "bot-home") ?? null)
    : null;
  const altProjectOpt = isBotContext
    ? (botWorkspaceOptions.find((o) => o.kind === "project" && o.id !== activeBotOption?.id) ?? null)
    : null;
  const showBrokenWorkspaceFallback =
    isBotContext && (rootLoadFailed || activeBotOption?.worktreeStatus === "missing");

  const switcherBar =
    isBotContext && bot ? (
      <BotWorkspaceSwitcher
        options={botWorkspaceOptions}
        activeOption={activeBotOption}
        onSelect={handleSelectBotWorkspace}
        trailing={
          <button
            type="button"
            onClick={handleManualRefresh}
            title={t("ide.files.refreshDir")}
            aria-label={t("ide.files.refreshDir")}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-edge/75 bg-surface text-content-muted transition-colors active:bg-surface-hover"
          >
            <IconRefresh size={13} className={cn(refreshing && "animate-spin")} />
          </button>
        }
      />
    ) : null;

  if (!envPath) {
    return (
      <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface">
        {switcherBar}
        <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-content-subtle">
          {isBotContext
            ? t("ide.files.workspace.emptyProjectsHint")
            : t("layout.mobile.filesNoProject")}
        </div>
      </div>
    );
  }

  const toggleSearch = () => {
    if (searchOpen) {
      setSearchOpen(false);
      setQuery("");
      setSearchResults(null);
    } else {
      setSearchOpen(true);
    }
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface">
      {switcherBar}

      {/* Merged 38px breadcrumb + search morph bar */}
      <div className="flex h-[38px] shrink-0 items-center gap-1 border-b border-edge/85 bg-surface px-1.5">
        {searchOpen ? (
          <>
            <button
              type="button"
              aria-label={t("layout.mobile.close")}
              onClick={toggleSearch}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
            >
              <IconX size={15} />
            </button>
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") toggleSearch();
              }}
              placeholder={t("layout.mobile.filesSearchPlaceholder")}
              className="h-7 min-w-0 flex-1 rounded-lg border border-accent/60 bg-surface-card px-2 text-base text-content outline-none placeholder:text-content-subtle"
            />
            {searching ? (
              <IconLoader2 size={14} className="mr-1 shrink-0 animate-spin text-content-subtle" />
            ) : query ? (
              <button
                type="button"
                aria-label={t("layout.mobile.clearSearch")}
                onClick={() => setQuery("")}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-subtle active:bg-surface-hover"
              >
                <IconX size={14} />
              </button>
            ) : null}
          </>
        ) : (
          <>
            {stack.length > 1 && (
              <button
                type="button"
                onClick={up}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
                aria-label={t("layout.mobile.back")}
              >
                <IconArrowUp size={14} />
              </button>
            )}
            <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-[12px] [scrollbar-width:none]">
              {shownStack.map((seg, i) => (
                <span key={seg.path} className="flex shrink-0 items-center gap-0.5">
                  {i > 0 && <IconChevronRight size={12} className="text-content-subtle" />}
                  <button
                    type="button"
                    onClick={() => setStack((prev) => prev.slice(0, i + 1))}
                    className={cn(
                      "max-w-[9rem] truncate rounded-md px-1.5 py-0.5 active:bg-surface-hover",
                      i === stack.length - 1
                        ? "bg-surface-card font-semibold text-content"
                        : "text-content-muted",
                    )}
                  >
                    {seg.name}
                  </button>
                </span>
              ))}
            </div>
            {!isBotContext && (
              <button
                type="button"
                aria-label={t("ide.files.refreshDir")}
                title={t("ide.files.refreshDir")}
                onClick={handleManualRefresh}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
              >
                <IconRefresh size={14} className={cn(refreshing && "animate-spin")} />
              </button>
            )}
            <button
              type="button"
              aria-label={t("layout.mobile.filesSearchPlaceholder")}
              onClick={toggleSearch}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
            >
              <IconSearch size={15} />
            </button>
          </>
        )}
      </div>

      {/* Broken / missing Bot worktree recovery card */}
      {showBrokenWorkspaceFallback && !searchResults ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center">
          <span className="flex h-10 w-10 items-center justify-center rounded-full bg-warning/12 text-warning">
            <IconAlertTriangle size={20} />
          </span>
          <div className="text-xs font-semibold text-content">
            {t("ide.files.workspace.readFailedTitle")}
          </div>
          <p className="max-w-xs text-[11.5px] leading-relaxed text-content-subtle">
            {t("ide.files.workspace.readFailedDesc")}
          </p>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            {botHomeOpt && botHomeOpt.id !== activeBotOption?.id && (
              <button
                type="button"
                onClick={() => handleSelectBotWorkspace(botHomeOpt)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-surface-card px-3 text-xs font-medium text-content active:bg-surface-hover"
              >
                <IconHome size={13} />
                <span>{t("ide.files.workspace.backToBotHome")}</span>
              </button>
            )}
            {altProjectOpt && (
              <button
                type="button"
                onClick={() => handleSelectBotWorkspace(altProjectOpt)}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-surface-card px-3 text-xs font-medium text-content active:bg-surface-hover"
              >
                <IconFolder size={13} />
                <span>{altProjectOpt.name}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        /* Search results or directory listing */
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {searchResults ? (
            searchResults.length === 0 ? (
              <div className="p-6 text-center text-xs text-content-subtle">
                {t("layout.mobile.filesNoMatch")}
              </div>
            ) : (
              searchResults.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() =>
                    openMobileViewer({ kind: "file", name: f.name, path: f.path })
                  }
                  className="flex min-h-[42px] w-full items-center gap-2 border-b border-edge/45 px-2.5 py-1.5 text-left active:bg-surface-hover"
                >
                  <FileTypeIcon path={f.path} size={17} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[12.5px] font-medium leading-tight text-content">
                      {f.name}
                    </span>
                    <span className="block truncate font-mono text-[10px] leading-tight text-content-subtle">
                      {f.relativePath}
                    </span>
                  </span>
                </button>
              ))
            )
          ) : entries === null ? (
            <div className="flex h-full items-center justify-center text-content-subtle">
              <IconLoader2 size={18} className="animate-spin" />
            </div>
          ) : entries.length === 0 ? (
            <div className="p-6 text-center text-xs text-content-subtle">
              {t("layout.mobile.filesEmptyDir")}
            </div>
          ) : (
            entries.map((e) => (
              <button
                key={e.path}
                type="button"
                onClick={() => descend(e)}
                className="flex min-h-[42px] w-full items-center gap-2 border-b border-edge/45 px-2.5 py-1.5 text-left active:bg-surface-hover"
              >
                {e.isDir ? (
                  <FolderTypeIcon path={e.path} size={18} />
                ) : (
                  <FileTypeIcon path={e.path} size={18} />
                )}
                <span className="min-w-0 flex-1 truncate text-[13px] text-content">{e.name}</span>
                {e.isDir && (
                  <IconChevronRight size={14} className="shrink-0 text-content-subtle/70" />
                )}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}
