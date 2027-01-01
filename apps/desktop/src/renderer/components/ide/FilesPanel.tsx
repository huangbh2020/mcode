import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { EMPTY_TURN_FILES, useSessionStore } from "@renderer/stores/sessionStore.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import type { BotFileWorkspaceOption } from "@renderer/lib/botFileWorkspaces.js";
import type { TurnFileEntry } from "@renderer/lib/turnFiles.js";
import { FileTree } from "./FileTree.js";
import { BotWorkspaceSwitcher } from "./BotWorkspaceSwitcher.js";
import { FilesWorkspaceProvider, type FilesWorkspaceScope } from "./FilesWorkspaceContext.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertTriangle,
  IconFolder,
  IconFolderPlus,
  IconHome,
  IconRefresh,
  IconSearch,
  IconLayoutSidebarRight,
  IconCode,
} from "@renderer/lib/icons.js";
import { FolderTypeIcon } from "@renderer/lib/fileIcon.js";
import { Divider } from "@renderer/components/layout/Divider.js";
import { OpenTabsBar } from "./OpenTabsBar.js";
import { basename } from "@renderer/lib/path.js";
import { MiddleEllipsis } from "@renderer/components/ui/middle-ellipsis.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { RenderErrorBoundary } from "@renderer/components/chat/RenderErrorBoundary.js";

const EMPTY_OPEN_FILES: string[] = [];

const FileEditor = lazy(() =>
  import("./FileEditor.js").then((m) => ({ default: m.FileEditor })),
);


/**
 * Files panel - the right-panel "Files" tab body.
 *
 * The tree header's sidebar button (2026-11-17) toggles TREE VISIBILITY:
 * hidden → the editor/preview column renders full-width (the button moves
 * into the editor's header so it can always bring the tree back); shown →
 * the layout below. `ui.fileTreeHidden` persists the choice.
 *
 * With the file preview placed in the sidebar (`tabsFilePreviewPlacement ===
 * "sidebar"`) and the tree visible, this panel splits into two columns:
 *  - Left column: file preview/editor (Monaco FileEditor), with path and close button;
 *  - Divider: draggable handle to resize split share (fileTreeSplitPct);
 *  - Right column: the directory FileTree for navigating and switching files.
 *
 * Otherwise (center placement) it renders the classic single-column file
 * navigator. (Placement itself is switched from the editor's ⋯ menu and the
 * unified tab bar — not from this panel anymore.)
 */
export function FilesPanel() {
  const { t } = useI18n();
  const {
    isBotContext,
    bot,
    path: projectPath,
    name: projectName,
    bucketKey,
    options: botWorkspaceOptions,
    activeOption: activeBotOption,
  } = useActiveFilesWorkspace();
  const botId = bot?.id ?? null;
  const setBotFileWorkspace = useSessionStore((s) => s.setBotFileWorkspace);
  const botFilesRevision = useBotStore((s) => (botId ? (s.filesRevisionByBot[botId] ?? 0) : 0));
  const setSearchDialogOpen = useSessionStore((s) => s.setSearchDialogOpen);
  const tabsFilePreviewPlacement = useSessionStore((s) => s.tabsFilePreviewPlacement);
  const fileTreeHidden = useSessionStore((s) => s.fileTreeHidden);
  const toggleFileTreeHidden = useSessionStore((s) => s.toggleFileTreeHidden);
  const activeFile = useSessionStore((s) =>
    bucketKey ? s.ideActiveFileByProject[bucketKey] ?? null : null,
  );
  const openFiles = useSessionStore((s) =>
    bucketKey ? s.ideOpenFilesByProject[bucketKey] ?? EMPTY_OPEN_FILES : EMPTY_OPEN_FILES,
  );
  const editorMode = useSessionStore((s) => s.ideEditorMode);
  const fileTreeSplitPct = useSessionStore((s) => s.fileTreeSplitPct);

  const adjustFileTreeSplitPct = useSessionStore((s) => s.adjustFileTreeSplitPct);
  const resetFileTreeSplitPct = useSessionStore((s) => s.resetFileTreeSplitPct);

  // Bumped on refresh to remount <FileTree> and re-scan the filesystem.
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [rootLoadFailed, setRootLoadFailed] = useState(false);

  useEffect(() => {
    setRootLoadFailed(false);
  }, [projectPath, refreshNonce]);

  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const turnFiles = useSessionStore((s) =>
    activeSessionId ? (s.turnFilesBySession[activeSessionId] ?? EMPTY_TURN_FILES) : EMPTY_TURN_FILES,
  );
  const prevObserved = useRef<{ sessionId: string | null; files: TurnFileEntry[] | null | undefined }>({
    sessionId: null,
    files: undefined,
  });
  useEffect(() => {
    const prev = prevObserved.current;
    prevObserved.current = { sessionId: activeSessionId, files: turnFiles };
    if (prev.files === undefined) return;
    if (prev.sessionId !== activeSessionId) return;
    if (turnFiles !== prev.files) setRefreshNonce((n) => n + 1);
  }, [activeSessionId, turnFiles]);

  const prevBotRev = useRef<{ botId: string | null; rev: number }>({
    botId: null,
    rev: 0,
  });
  useEffect(() => {
    const prev = prevBotRev.current;
    prevBotRev.current = { botId, rev: botFilesRevision };
    if (prev.botId !== null && prev.botId === botId && botFilesRevision !== prev.rev) {
      setRefreshNonce((n) => n + 1);
    }
  }, [botId, botFilesRevision]);

  const containerRef = useRef<HTMLDivElement>(null);
  const handleSplitResize = (deltaPx: number) => {
    const el = containerRef.current;
    if (!el) return;
    const w = el.getBoundingClientRect().width;
    if (w <= 0) return;
    adjustFileTreeSplitPct((deltaPx / w) * 100);
  };

  const scope = useMemo<FilesWorkspaceScope>(
    () => ({
      bucketKey,
      rootPath: projectPath,
      forceSidebar: false,
      isBotContext,
      botId,
    }),
    [bucketKey, projectPath, isBotContext, botId],
  );

  const handleSelectBotWorkspace = (opt: BotFileWorkspaceOption) => {
    if (!botId) return;
    setRootLoadFailed(false);
    setBotFileWorkspace(botId, opt.id);
  };

  if (!projectPath) {
    return <EmptyState />;
  }

  const isSplitLayout = tabsFilePreviewPlacement === "sidebar";
  const showBrokenWorkspaceFallback =
    isBotContext && (rootLoadFailed || activeBotOption?.worktreeStatus === "missing");

  const botHomeOpt = isBotContext
    ? (botWorkspaceOptions.find((o) => o.kind === "bot-home") ?? null)
    : null;
  const altProjectOpt = isBotContext
    ? (botWorkspaceOptions.find((o) => o.kind === "project" && o.id !== activeBotOption?.id) ?? null)
    : null;

  const treeToggleBtn = (
    <button
      type="button"
      onClick={toggleFileTreeHidden}
      title={fileTreeHidden ? t("ide.files.showTree") : t("ide.files.hideTree")}
      aria-label={fileTreeHidden ? t("ide.files.showTree") : t("ide.files.hideTree")}
      aria-pressed={fileTreeHidden}
      className={cn(
        "flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors",
        fileTreeHidden
          ? "bg-surface-hover text-content"
          : "text-content-subtle hover:bg-surface-hover hover:text-content",
      )}
    >
      <IconLayoutSidebarRight size={14} />
    </button>
  );

  const switcherBar =
    isBotContext && bot ? (
      <BotWorkspaceSwitcher
        options={botWorkspaceOptions}
        activeOption={activeBotOption}
        onSelect={handleSelectBotWorkspace}
        onSearch={() => setSearchDialogOpen(true)}
        trailing={
          <>
            <button
              type="button"
              onClick={() => setRefreshNonce((n) => n + 1)}
              title={t("ide.files.refreshDir")}
              aria-label={t("ide.files.refreshDir")}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-edge/75 bg-surface text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            >
              <IconRefresh size={13} />
            </button>
            <button
              type="button"
              onClick={toggleFileTreeHidden}
              title={fileTreeHidden ? t("ide.files.showTree") : t("ide.files.hideTree")}
              aria-label={fileTreeHidden ? t("ide.files.showTree") : t("ide.files.hideTree")}
              aria-pressed={fileTreeHidden}
              className={cn(
                "flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-edge/75 transition-colors",
                fileTreeHidden
                  ? "bg-surface-hover text-content"
                  : "bg-surface text-content-muted hover:bg-surface-hover hover:text-content",
              )}
            >
              <IconLayoutSidebarRight size={13} />
            </button>
          </>
        }
      />
    ) : null;

  const editorHeaderFor = (hidden: boolean) => {
    if (editorMode === "tabs" && openFiles.length > 0) {
      return <OpenTabsBar trailing={hidden && !isBotContext ? treeToggleBtn : undefined} />;
    }
    if (hidden) {
      if (isBotContext && !activeFile) return null;
      return (
        <div className={cn("flex shrink-0 items-center gap-2 border-b border-edge bg-surface-muted/30 pl-2.5 pr-1.5", isBotContext ? "h-8" : "h-10")}>
          <span
            className="ide-empty-fade-in min-w-0 flex-1 truncate text-[11px] font-medium text-content-subtle/70 select-none"
            title={activeFile ?? undefined}
          >
            {activeFile ? basename(activeFile) : t("ide.files.editorPlaceholder")}
          </span>
          {!isBotContext && treeToggleBtn}
        </div>
      );
    }
    if (!activeFile) {
      return (
        <div className={cn("flex shrink-0 items-center border-b border-edge bg-surface-muted/30 px-2.5", isBotContext ? "h-8" : "h-10")}>
          <span className="ide-empty-fade-in text-[11px] font-medium text-content-subtle/70 select-none">
            {t("ide.files.editorPlaceholder")}
          </span>
        </div>
      );
    }
    return null;
  };

  const editorBody = activeFile ? (
    <div className="ide-empty-fade-in min-h-0 flex-1 overflow-hidden">
      <RenderErrorBoundary resetKey={activeFile} fullPane>
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-content-subtle">
              {t("layout.loadingEditor")}
            </div>
          }
        >
          <FileEditor filePath={activeFile} projectPath={projectPath} />
        </Suspense>
      </RenderErrorBoundary>
    </div>
  ) : (
    <div className="ide-empty-fade-in flex min-h-0 flex-1 flex-col items-center justify-center select-none p-6 text-center text-content-subtle">
      <IconCode size={36} className="mb-2.5 text-content-subtle/50" />
      <div className="text-xs font-medium text-content-muted">{t("ide.files.noFileOpen")}</div>
      <div className="mt-1 text-[11px] text-content-subtle">{t("ide.files.noFileOpenHint")}</div>
    </div>
  );

  const treeColumn = (
    <div data-files-panel="true" className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {!isBotContext && (
        <div className="flex h-10 shrink-0 items-center justify-between gap-1.5 border-b border-edge px-2.5">
          <span
            className="flex min-w-0 flex-1 items-center gap-1.5 text-[12px] font-medium text-content-muted"
            title={projectPath}
          >
            <FolderTypeIcon path={projectPath} open size={15} />
            {projectName && <MiddleEllipsis text={projectName} />}
          </span>
          <button
            type="button"
            onClick={() => setRefreshNonce((n) => n + 1)}
            title={t("ide.files.refreshDir")}
            aria-label={t("ide.files.refreshDir")}
            className={cn(
              "flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors",
              "text-content-subtle hover:bg-surface-hover hover:text-content",
            )}
          >
            <IconRefresh size={14} />
          </button>
          <button
            type="button"
            onClick={() => setSearchDialogOpen(true)}
            title={t("ide.files.searchFilesHint")}
            aria-label={t("ide.files.searchFiles")}
            className={cn(
              "flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors",
              "text-content-subtle hover:bg-surface-hover hover:text-content",
            )}
          >
            <IconSearch size={14} />
          </button>
          {treeToggleBtn}
        </div>
      )}

      {isBotContext && (
        <div className="flex h-8 shrink-0 items-center gap-1.5 border-b border-edge px-2 text-[11px] font-medium text-content-muted">
          <FolderTypeIcon path={projectPath} open size={14} />
          {projectName && <MiddleEllipsis text={projectName} />}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden">
        <FileTree
          key={`${projectPath}:${refreshNonce}`}
          projectPath={projectPath}
          onRootLoadError={isBotContext ? setRootLoadFailed : undefined}
        />
      </div>
    </div>
  );

  const body = showBrokenWorkspaceFallback ? (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2.5 p-6 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-danger/15 text-danger">
        <IconAlertTriangle size={20} />
      </div>
      <p className="text-xs font-semibold text-content">{t("ide.files.workspace.readFailedTitle")}</p>
      <p className="max-w-full truncate rounded border border-edge bg-surface-muted px-2 py-1 font-mono text-[10.5px] text-danger">
        {projectPath}
      </p>
      <p className="max-w-[320px] text-[11px] leading-relaxed text-content-subtle">
        {t("ide.files.workspace.readFailedDesc")}
      </p>
      <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
        {botHomeOpt && activeBotOption?.id !== botHomeOpt.id && (
          <button
            type="button"
            onClick={() => handleSelectBotWorkspace(botHomeOpt)}
            className="inline-flex h-7 items-center gap-1.5 rounded-md bg-accent px-2.5 text-[11.5px] font-medium text-white transition-opacity hover:opacity-90"
          >
            <IconHome size={12} />
            {t("ide.files.workspace.backToBotHome")}
          </button>
        )}
        {altProjectOpt && (
          <button
            type="button"
            onClick={() => handleSelectBotWorkspace(altProjectOpt)}
            className="inline-flex h-7 items-center gap-1.5 rounded-md border border-edge bg-surface-card px-2.5 text-[11.5px] font-medium text-content transition-colors hover:bg-surface-hover"
          >
            <IconFolder size={12} />
            {t("ide.files.workspace.switchOtherProject", { name: altProjectOpt.name })}
          </button>
        )}
        <button
          type="button"
          onClick={() => setRefreshNonce((n) => n + 1)}
          className="inline-flex h-7 items-center gap-1.5 rounded-md border border-edge bg-surface-card px-2.5 text-[11.5px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconRefresh size={12} />
          {t("ide.files.workspace.retry")}
        </button>
      </div>
    </div>
  ) : fileTreeHidden ? (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {editorHeaderFor(true)}
      {editorBody}
    </div>
  ) : !isSplitLayout ? (
    treeColumn
  ) : (
    <div ref={containerRef} className="flex min-h-0 flex-1 w-full overflow-hidden">
      <div
        className="flex min-h-0 min-w-0 flex-col overflow-hidden bg-surface"
        style={{ flexGrow: 0, flexBasis: `${fileTreeSplitPct}%` }}
      >
        {editorHeaderFor(false)}
        {editorBody}
      </div>

      <Divider
        orientation="vertical"
        onResize={handleSplitResize}
        onDoubleClick={resetFileTreeSplitPct}
      />

      <div
        className="flex min-h-0 min-w-0 flex-col overflow-hidden border-l border-edge bg-surface"
        style={{ flexGrow: 0, flexBasis: `${100 - fileTreeSplitPct}%` }}
      >
        {treeColumn}
      </div>
    </div>
  );

  return (
    <FilesWorkspaceProvider value={scope}>
      <div data-files-panel="true" className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-surface">
        {switcherBar}
        {body}
      </div>
    </FilesWorkspaceProvider>
  );
}




/** Empty state shown when no project is active. Points the user at the
 *  left-bar's add-project affordance. */
function EmptyState() {
  const { t } = useI18n();
  return (
    <div data-files-panel="true" className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-surface-muted text-content-subtle">
        <IconFolderPlus size={20} />
      </div>
      <p className="text-xs font-medium text-content-muted">{t("ide.files.noProjectTitle")}</p>
      <p className="text-[11px] leading-relaxed text-content-subtle">
        {t("ide.files.noProjectDesc")}
      </p>
    </div>
  );
}
