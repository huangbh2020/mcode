import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type RefObject } from "react";
import Editor, { DiffEditor, useMonaco } from "@monaco-editor/react";
import type { editor } from "monaco-editor";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { dirname, extname, relativePath } from "@renderer/lib/path.js";
import { useSessionStore, selectActiveEnvPath } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import type { TurnFileEntry } from "@renderer/lib/turnFiles.js";
import { ideDirtyTracker } from "./OpenTabsBar.js";
import {
  IconEye,
  IconEdit,
  IconLoader2,
  IconAlertTriangle,
  IconSquare,
  IconColumns3,
  IconPhotoOff,
  IconArrowLeft,
  IconArrowRight,
  IconDots,
  IconCopy,
  IconX,
  IconLayoutColumns,
  IconLayoutSidebarRight,
  IconVideo,
  IconChevronLeft,
  IconChevronRight,
  IconArrowUp,
  IconArrowDown,
  IconWorld,
  IconFolderOpen,
  IconFileImport,
  IconExternalLink,
  IconLock,
} from "@renderer/lib/icons.js";
import { appResourceUrl } from "@renderer/lib/appResource.js";
import { localPathToFileUrl } from "@renderer/lib/browserUrl.js";
import { isUnderKnownProject } from "@renderer/lib/fileLink.js";
import { Menu } from "@base-ui/react/menu";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { Markdown } from "../chat/Markdown.js";
import {
  ANNOTATABLE_BLOCK_SELECTOR,
  applyDomHighlights,
  captureBlockAnchor,
  captureSelectionAnchor,
  clearDomHighlights,
  scrollToAnnotationMark,
  setDomAnnotationHighlightState,
  type MdAnnotation,
  type SelectionAnchor,
} from "@renderer/lib/mdAnnotations.js";
import {
  MarkdownAnnotationPopover,
  MarkdownSelectionActionBar,
  type ActiveAnnotationPopoverState,
  type PendingSelectionBarState,
} from "./MarkdownAnnotationOverlay.js";
import {
  MarkdownBlockAddButton,
  MarkdownGutterDots,
  MarkdownMarginaliaRail,
  MarkdownReviewHubPill,
} from "./MarkdownMarginaliaRail.js";
// LSP provider bridge: registers definition/references/hover providers, syncs
// documents, and applies diagnostics markers to the model.
import {
  ensureLspProviders,
  useLspDiagnostics,
  useLspGotoActivities,
  openLspDocument,
  closeLspDocument,
  notifyLspChange,
  notifyLspSave,
  bindModelToPath,
  unbindModel,
  filePathToUri,
  monacoLanguageToLsp,
  LSP_LANGUAGE_DISPLAY,
  type GotoKind,
} from "@renderer/lib/lspProviders.js";
// Side-effect import: configures Monaco's worker environment + local instance
// (no CDN). Must run before any <Editor> mounts. See monacoSetup.ts.
import "@renderer/lib/monacoSetup.js";
// PDF preview — lazy so the pdf.js main library only loads when a PDF opens.
const PdfPreviewPane = lazy(() => import("./PdfPreviewPane.js"));
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";
import { setLastCursor, type NavEntry } from "@renderer/lib/editorNav.js";
import { useScrollMemory } from "@renderer/lib/scrollMemory.js";
import { resolveShortcut, acceleratorToDisplayString, isEditableTarget } from "@renderer/lib/shortcuts.js";
// Monaco model cache (keepCurrentModel ownership): hot tab switches reuse the
// cached TextModel — tokenization, undo history and unsaved edits survive.
import {
  getModelEntry,
  getBaseline,
  registerModel,
  updateBaseline,
  disposeModel,
  setDisplayedPath,
} from "@renderer/lib/editorModelCache.js";

/**
 * File editor — wraps Monaco for a single open file. Supports two modes:
 *
 *  - "edit": a normal editable Monaco instance. Ctrl+S saves via
 *    `file.writeFile`. Dirty state (content diverges from last save) is
 *    reported to OpenTabsBar via `ideDirtyTracker` so the tab shows a dot.
 *
 *  - "diff": a side-by-side Monaco DiffEditor comparing the file's
 *    pre-turn `before` snapshot (from turnFilesBySession) against its current
 *    on-disk content. Read-only. Used when the user clicks 审查 on a
 *    turn-files card, or when an agent-touched file is opened.
 *
 * Mode is per-file and lives in the store (ideFileViewMode); a toggle in the
 * toolbar lets the user flip between the two when a `before` snapshot exists.
 * Files without a snapshot can only be edited (no diff to show).
 *
 * Theme follows the app's `.dark` class on <html> via a MutationObserver —
 * Monaco doesn't react to CSS, so we explicitly call `setTheme` on change.
 */
export function FileEditor({
  filePath,
  projectPath,
}: {
  filePath: string;
  projectPath: string;
}) {
  // View mode is scoped to the active project's bucket.
  const pid = useSessionStore((s) => s.activeProjectId);
  const { t } = useI18n();
  const viewMode = useSessionStore((s) =>
    pid ? s.ideFileViewModeByProject[pid]?.[filePath] ?? "edit" : "edit",
  );
  const setViewMode = useSessionStore((s) => s.setIdeFileViewMode);
  const editorMode = useSessionStore((s) => s.ideEditorMode);
  const setEditorMode = useSessionStore((s) => s.setIdeEditorMode);

  // Resolve the before-snapshot for diff mode. Three sources, in priority:
  //  1. Turn-files card override - the card's frozen `before` (passed when
  //     the user clicks a file to review). Works for HISTORICAL turns whose
  //     snapshot is gone from turnFilesBySession.
  //  2. Git panel - the active project's gitDiffByProject bucket (working-tree
  //     or history click). History pairs also carry an explicit `after` blob.
  //  3. Turn-files - the active session's latest-turn snapshot (the agent
  //     edited the file, or the user clicked 审查 on the latest turn's card).
  const turnFile = useTurnFileFor(filePath);
  const gitPair = useGitDiffPair(filePath);
  const diffBeforeOverride = useSessionStore((s) =>
    pid ? s.ideDiffBeforeByProject[pid]?.[filePath] : undefined,
  );
  const diffBefore = diffBeforeOverride ?? gitPair?.before ?? turnFile?.before;
  const diffAfter = gitPair?.after;
  // History diffs are pure blobs — don't offer switching into the live editor,
  // which would show unrelated working-tree content.
  const historyOnly = diffAfter != null;

  // Effective mode:
  //  - diff: history pairs (forced) OR explicitly requested with a snapshot.
  //  - preview: explicitly requested (Markdown rendered read-only).
  //  - edit: the normal editable Monaco instance (default for non-md files).
  const effectiveMode: "edit" | "diff" | "preview" =
    historyOnly || (viewMode === "diff" && diffBefore != null)
      ? "diff"
      : viewMode === "preview"
        ? "preview"
        : "edit";

  // Diff-hunk navigation bridge (toolbar 上一处/下一处差异): the toolbar
  // buttons drive the DiffPane's Monaco widget through this handle, and the
  // pane reports hunk stats back for the position counter. Cleared per file —
  // the pane recomputes and re-reports on every mount / switch.
  const diffNavRef = useRef<DiffNavHandle | null>(null);
  const [diffStats, setDiffStats] = useState<DiffStats | null>(null);
  useEffect(() => {
    setDiffStats(null);
  }, [filePath]);

  const markdown = isMarkdown(filePath);
  const image = isImage(filePath);
  const video = isVideo(filePath);
  const pdf = isPdf(filePath);
  const unsupported = isUnsupported(filePath);
  const html = isHtml(filePath);
  const isExternal = !isUnderKnownProject(filePath);

  return (
    <div data-file-editor="true" className="flex h-full flex-col">
      <EditorToolbar
        filePath={filePath}
        projectPath={projectPath}
        mode={effectiveMode}
        canDiff={diffBefore != null && !historyOnly && !isExternal}
        onToggleMode={() => setViewMode(filePath, effectiveMode === "edit" ? "diff" : "edit")}
        onOpenDiff={() => setViewMode(filePath, "diff")}
        isMarkdown={markdown}
        isImage={image}
        isVideo={video}
        isPdf={pdf}
        isUnsupported={unsupported}
        isHtml={html}
        isExternal={isExternal}
        onSelectViewMode={(m) => setViewMode(filePath, m)}
        diffStats={diffStats}
        diffNavRef={diffNavRef}
        editorMode={editorMode}
        onToggleEditorMode={() => setEditorMode(editorMode === "tabs" ? "replace" : "tabs")}
      />
      <div className="min-h-0 flex-1">
        {effectiveMode === "diff" && diffBefore != null ? (
          <DiffPane
            filePath={filePath}
            before={diffBefore}
            after={diffAfter}
            navRef={diffNavRef}
            onStats={setDiffStats}
          />
        ) : effectiveMode === "preview" ? (
          image ? (
            <ImagePreviewPane filePath={filePath} projectPath={projectPath} />
          ) : video ? (
            <VideoPreviewPane filePath={filePath} />
          ) : pdf ? (
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-content-subtle">
                  <IconLoader2 size={12} className="animate-spin" />
                  {t("ide.editor.readingPdf")}
                </div>
              }
            >
              <PdfPreviewPane filePath={filePath} />
            </Suspense>
          ) : unsupported ? (
            <UnsupportedPane filePath={filePath} />
          ) : (
            <MarkdownPreviewPane
              filePath={filePath}
              projectPath={projectPath}
            />
          )
        ) : (
          <EditPane filePath={filePath} projectPath={projectPath} isExternal={isExternal} />
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── Toolbar ───────────────────────── */

/** Stable empty nav stack for zustand selectors (never return a fresh []). */
const EMPTY_NAV: NavEntry[] = [];

function EditorToolbar({
  filePath,
  projectPath,
  mode,
  canDiff,
  onToggleMode,
  onOpenDiff,
  isMarkdown,
  isImage,
  isVideo,
  isPdf,
  isUnsupported,
  isHtml,
  isExternal,
  onSelectViewMode,
  diffStats,
  diffNavRef,
  editorMode,
  onToggleEditorMode,
}: {
  filePath: string;
  projectPath: string;
  mode: "edit" | "diff" | "preview";
  canDiff: boolean;
  onToggleMode: () => void;
  onOpenDiff: () => void;
  isMarkdown: boolean;
  isImage: boolean;
  isVideo: boolean;
  isPdf: boolean;
  isUnsupported: boolean;
  isHtml: boolean;
  isExternal: boolean;
  onSelectViewMode: (mode: "edit" | "preview") => void;
  /** Diff-hunk position + total, reported live by DiffPane (null until the
   *  first diff computation lands). Drives the prev/next-change nav group. */
  diffStats?: DiffStats | null;
  /** Handle into the live DiffPane — steps between diff hunks. */
  diffNavRef?: RefObject<DiffNavHandle | null>;
  editorMode: "tabs" | "replace";
  onToggleEditorMode: () => void;
}) {
  const { t } = useI18n();
  // Navigation-history (Alt+←/→) back/forward state — enabled iff the active
  // project's stacks are non-empty. The buttons live here (not in a global
  // toolbar) because they act on the editor column.
  const navPid = useSessionStore((s) => s.activeProjectId);
  const canBack = useSessionStore((s) =>
    navPid ? (s.navBackByProject[navPid] ?? EMPTY_NAV).length > 0 : false,
  );
  const canForward = useSessionStore((s) =>
    navPid ? (s.navForwardByProject[navPid] ?? EMPTY_NAV).length > 0 : false,
  );
  const navigateBack = useSessionStore((s) => s.navigateBack);
  const navigateForward = useSessionStore((s) => s.navigateForward);
  // Language-server status for THIS file's language (active project's
  // workspace): "starting" shows a loading pill (jdtls can take minutes),
  // "stopped" with an error shows a failure notice that re-launches the
  // server on click (after the user fixes the environment, e.g. Java).
  // "running"/no-LSP-language show nothing.
  const lspStatus = useSessionStore((s) => {
    const lspLang = monacoLanguageToLsp(languageForExt(extname(filePath)));
    if (!lspLang) return null;
    const pid = s.activeProjectId;
    const projPath = pid ? s.projects.find((p) => p.id === pid)?.path : undefined;
    if (!projPath) return null;
    return s.lspPhasesByWorkspace[`${projPath}::${lspLang}`] ?? null;
  });
  const lspLanguageId = monacoLanguageToLsp(languageForExt(extname(filePath)));
  // Restarting guard: the `lsp:event` stateChanged stream drives the pill
  // through starting → running/stopped on its own; this flag only prevents
  // double-clicks during the brief pre-start window.
  const [restartingLsp, setRestartingLsp] = useState(false);
  const restartLsp = useCallback(async () => {
    if (!lspLanguageId || restartingLsp) return;
    const s = useSessionStore.getState();
    const pid = s.activeProjectId;
    const projPath = pid ? s.projects.find((p) => p.id === pid)?.path : undefined;
    if (!projPath) return;
    setRestartingLsp(true);
    let failure: string | undefined;
    try {
      const result = await api.lsp.restart({ workspacePath: projPath, language: lspLanguageId });
      if (!result.ok) failure = result.error;
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
    } finally {
      setRestartingLsp(false);
    }
    if (failure) {
      useToastStore.getState().push({
        kind: "error",
        title: t("ide.editor.lspRestartFailed", { name: LSP_LANGUAGE_DISPLAY[lspLanguageId] }),
        body: failure,
      });
    }
  }, [lspLanguageId, restartingLsp, t]);
  // Tooltip = label + the EFFECTIVE chord (user override or Alt+←/→ default),
  // so a rebind in settings is reflected here immediately.
  const shortcutOverrides = useSessionStore((s) => s.shortcutOverrides);
  const withChord = (commandId: string, label: string) => {
    const accel = resolveShortcut(commandId, shortcutOverrides);
    return accel ? `${label} (${acceleratorToDisplayString(accel)})` : label;
  };
  const navBackTitle = withChord("editor.nav-back", t("ide.editor.navBack"));
  const navForwardTitle = withChord("editor.nav-forward", t("ide.editor.navForward"));
  // Files that default to a read-only preview pane (markdown rendered, image
  // displayed, video played, PDF rendered, or an unsupported-type notice).
  // These get a Preview/Edit toggle so the user can still drop into the raw
  // Monaco editor if they want.
  const hasPreviewToggle = isMarkdown || isImage || isVideo || isPdf || isUnsupported;
  const [copyingToProject, setCopyingToProject] = useState(false);

  const handleOpenInBrowser = useCallback(() => {
    useSessionStore.getState().openUrlInBrowser(localPathToFileUrl(filePath));
  }, [filePath]);

  const handleCopyToProject = useCallback(async () => {
    if (copyingToProject || !projectPath) return;
    setCopyingToProject(true);
    try {
      const res = await api.file.copy({
        srcPath: filePath,
        destDir: projectPath,
        suffix: t("ide.tree.copyNameSuffix"),
      });
      if (res.ok && res.destPath) {
        const relDest = relativePath(projectPath, res.destPath);
        useToastStore.getState().push({
          kind: "info",
          title: t("ide.editor.copiedToProject"),
          body: relDest,
        });
        const store = useSessionStore.getState();
        store.openFileInIde(res.destPath);
        store.revealInFileTree(res.destPath);
      } else {
        useToastStore.getState().push({
          kind: "error",
          title: t("ide.editor.copyToProjectFailed"),
        });
      }
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("ide.editor.copyToProjectFailed"),
        body: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCopyingToProject(false);
    }
  }, [copyingToProject, filePath, projectPath, t]);

  // Show the path relative to the project root when possible (cleaner in the
  // narrow toolbar); fall back to the full path. Case-insensitive on Windows/
  // macOS so a lowercased drive letter from LSP (`d:\foo`) still matches a
  // project root stored with uppercase (`D:\foo`).
  const lowerFile = filePath.toLowerCase();
  const lowerProj = projectPath.toLowerCase();
  const rel =
    !isExternal && lowerFile.startsWith(lowerProj) && filePath.length > projectPath.length
      ? filePath.slice(projectPath.length).replace(/^[/\\]/, "")
      : filePath;
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge-panel bg-surface-muted/40 px-2.5">
      {/* Back/forward (navigation history) — disabled when the stacks are
          empty. Mirrors the Alt+←/→ global shortcuts. */}
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={navigateBack}
          disabled={!canBack}
          className={cn(
            "flex items-center justify-center rounded p-0.5 transition-colors",
            "text-content-subtle hover:bg-surface-hover hover:text-content",
            "disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-content-subtle",
          )}
          title={navBackTitle}
        >
          <IconArrowLeft size={13} />
        </button>
        <button
          type="button"
          onClick={navigateForward}
          disabled={!canForward}
          className={cn(
            "flex items-center justify-center rounded p-0.5 transition-colors",
            "text-content-subtle hover:bg-surface-hover hover:text-content",
            "disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-content-subtle",
          )}
          title={navForwardTitle}
        >
          <IconArrowRight size={13} />
        </button>
      </div>
      <FileTypeIcon path={filePath} size={15} className="shrink-0" />
      <span className="truncate font-mono text-[11px] text-content-muted" title={filePath}>
        {rel}
      </span>
      {isExternal && (
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded border border-edge bg-surface px-1.5 py-0.5 text-[10px] font-medium text-content-subtle"
          title={t("ide.editor.externalReadOnlyHint")}
        >
          <IconLock size={10} />
          {t("ide.editor.externalReadOnly")}
        </span>
      )}
      <div className="ml-auto flex items-center gap-1">
        {/* Diff-hunk navigation (上一处/下一处差异) — only while a diff is
            displayed. Steps between hunks with wrap-around; the counter shows
            position/total. Buttons stay disabled until the first diff
            computation reports stats (and on a zero-hunk diff). */}
        {mode === "diff" && (
          <div className="flex items-center gap-0.5">
            <button
              type="button"
              onClick={() => diffNavRef?.current?.prev()}
              disabled={!diffStats || diffStats.count === 0}
              className={cn(
                "flex items-center justify-center rounded p-0.5 transition-colors",
                "text-content-subtle hover:bg-surface-hover hover:text-content",
                "disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-content-subtle",
              )}
              title={t("ide.editor.diffPrev")}
            >
              <IconArrowUp size={13} />
            </button>
            {diffStats && diffStats.count > 0 && (
              <span className="min-w-[30px] text-center font-mono text-[10px] tabular-nums text-content-subtle">
                {diffStats.index + 1}/{diffStats.count}
              </span>
            )}
            <button
              type="button"
              onClick={() => diffNavRef?.current?.next()}
              disabled={!diffStats || diffStats.count === 0}
              className={cn(
                "flex items-center justify-center rounded p-0.5 transition-colors",
                "text-content-subtle hover:bg-surface-hover hover:text-content",
                "disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-content-subtle",
              )}
              title={t("ide.editor.diffNext")}
            >
              <IconArrowDown size={13} />
            </button>
          </div>
        )}
        {/* Language-server startup indicator: spinner while the server's
            initialize handshake is in flight, a failure notice (click →
            settings) when it couldn't start. Requests made while starting
            wait for the server, so this pill explains the perceived lag. */}
        {!isExternal && lspStatus?.phase === "starting" && lspLanguageId && (
          <span
            className="flex items-center gap-1 text-[11px] text-content-subtle"
            title={t("ide.editor.lspStartingHint")}
          >
            <IconLoader2 size={11} className="animate-spin" />
            {t("ide.editor.lspStarting", { name: LSP_LANGUAGE_DISPLAY[lspLanguageId] })}
          </span>
        )}
        {!isExternal && lspStatus?.phase === "importing" && lspLanguageId && (
          <span
            className="flex items-center gap-1 text-[11px] text-content-subtle"
            title={t("ide.editor.lspImportingHint")}
          >
            <IconLoader2 size={11} className="animate-spin" />
            {t("ide.editor.lspImporting", { name: LSP_LANGUAGE_DISPLAY[lspLanguageId] })}
            {lspStatus.detail ? ` ${lspStatus.detail}` : ""}
          </span>
        )}
        {!isExternal && lspStatus?.phase === "stopped" && lspStatus.error && lspLanguageId && (
          <button
            type="button"
            onClick={restartLsp}
            disabled={restartingLsp}
            className={cn(
              "flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] transition-colors",
              "text-danger hover:bg-surface-hover",
              restartingLsp && "opacity-60",
            )}
            title={`${lspStatus.error}\n${t("ide.editor.lspRestartHint")}`}
          >
            {restartingLsp ? (
              <IconLoader2 size={11} className="animate-spin" />
            ) : (
              <IconAlertTriangle size={11} />
            )}
            {t("ide.editor.lspFailed", { name: LSP_LANGUAGE_DISPLAY[lspLanguageId] })}
          </button>
        )}
        {/* Markdown Review Hub Pill — replaces a bottom bar with a compact
            toolbar hub when previewing `.md` files with annotations. */}
        {isMarkdown && mode === "preview" && (
          <MarkdownReviewHubPill canDiff={canDiff} onOpenDiff={onOpenDiff} />
        )}
        {/* Preview/source toggle for files that open in a read-only preview
            (markdown/image/unsupported) — always visible so the mode is one
            click away instead of buried in the overflow menu. Shows the TARGET
            mode: eye while editing (click → preview), pencil while previewing
            (click → source). */}
        {hasPreviewToggle && (
          <button
            type="button"
            onClick={() => onSelectViewMode(mode === "preview" ? "edit" : "preview")}
            aria-label={mode === "preview" ? t("ide.editor.editMode") : t("ide.editor.previewMode")}
            title={mode === "preview" ? t("ide.editor.editMode") : t("ide.editor.previewMode")}
            className="flex items-center justify-center rounded p-0.5 text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
          >
            {mode === "preview" ? <IconEdit size={14} /> : <IconEye size={14} />}
          </button>
        )}
        {isHtml && (
          <button
            type="button"
            onClick={handleOpenInBrowser}
            title={t("ide.editor.openInBrowserHint")}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
          >
            <IconWorld size={13} />
            <span className="hidden sm:inline">{t("ide.tree.openInBrowser")}</span>
          </button>
        )}
        {isExternal && (
          <button
            type="button"
            onClick={() => void handleCopyToProject()}
            disabled={copyingToProject}
            title={t("ide.editor.copyToProjectHint")}
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-50"
          >
            {copyingToProject ? (
              <IconLoader2 size={12} className="animate-spin" />
            ) : (
              <IconFileImport size={13} />
            )}
            <span className="hidden sm:inline">{t("ide.editor.copyToProject")}</span>
          </button>
        )}
        <EditorActionsMenu
          filePath={filePath}
          projectPath={projectPath}
          mode={mode}
          canDiff={canDiff}
          onToggleMode={onToggleMode}
          editorMode={editorMode}
          onToggleEditorMode={onToggleEditorMode}
          isExternal={isExternal}
          isHtml={isHtml}
          onOpenInBrowser={handleOpenInBrowser}
          onCopyToProject={() => void handleCopyToProject()}
        />
      </div>
    </div>
  );
}

function EditorActionsMenu({
  filePath,
  projectPath,
  mode,
  canDiff,
  onToggleMode,
  editorMode,
  onToggleEditorMode,
  isExternal,
  isHtml,
  onOpenInBrowser,
  onCopyToProject,
}: {
  filePath: string;
  projectPath: string;
  mode: "edit" | "diff" | "preview";
  canDiff: boolean;
  onToggleMode: () => void;
  editorMode: "tabs" | "replace";
  onToggleEditorMode: () => void;
  isExternal: boolean;
  isHtml: boolean;
  onOpenInBrowser: () => void;
  onCopyToProject: () => void;
}) {
  const { t } = useI18n();
  const tabsFilePreviewPlacement = useSessionStore((s) => s.tabsFilePreviewPlacement);
  const toggleTabsFilePreviewPlacement = useSessionStore((s) => s.toggleTabsFilePreviewPlacement);
  const closeFileInIde = useSessionStore((s) => s.closeFileInIde);

  const copyRelPath = () => {
    const rel = relativePath(projectPath, filePath);
    void navigator.clipboard.writeText(rel);
    useToastStore.getState().push({
      kind: "info",
      title: t("common.copied"),
    });
  };

  const copyAbsPath = () => {
    void navigator.clipboard.writeText(filePath);
    useToastStore.getState().push({
      kind: "info",
      title: t("common.copied"),
    });
  };

  const handleClose = () => {
    closeFileInIde(filePath);
  };

  return (
    <Menu.Root>
      <Menu.Trigger
        className="flex h-6 w-6 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
        title={t("ide.editor.moreActions")}
        aria-label={t("ide.editor.moreActions")}
      >
        <IconDots size={14} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align="end" sideOffset={4}>
          <Menu.Popup
            className={cn(
              "z-50 min-w-[190px] origin-top-right rounded-md border border-edge bg-surface py-1 shadow-2xl",
              "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
              "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
              "transition-[transform,opacity] duration-100",
            )}
          >
            {canDiff && mode !== "preview" && (
              <Menu.Item
                onClick={onToggleMode}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
              >
                {mode === "edit" ? <IconEye size={13} /> : <IconEdit size={13} />}
                <span>{mode === "edit" ? t("ide.editor.switchToDiff") : t("ide.editor.switchToEditView")}</span>
              </Menu.Item>
            )}

            <Menu.Item
              onClick={onToggleEditorMode}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
            >
              {editorMode === "tabs" ? <IconSquare size={13} /> : <IconColumns3 size={13} />}
              <span>
                {editorMode === "tabs"
                  ? t("ide.editor.switchToReplaceMode")
                  : t("ide.editor.switchToTabsMode")}
              </span>
            </Menu.Item>

            <Menu.Item
              onClick={toggleTabsFilePreviewPlacement}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
            >
              {tabsFilePreviewPlacement === "sidebar" ? (
                <IconLayoutColumns size={13} />
              ) : (
                <IconLayoutSidebarRight size={13} />
              )}
              <span>
                {tabsFilePreviewPlacement === "sidebar"
                  ? t("ide.files.placementCenterAction")
                  : t("ide.files.placementSidebarAction")}
              </span>
            </Menu.Item>

            {isHtml && (
              <Menu.Item
                onClick={onOpenInBrowser}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
              >
                <IconWorld size={13} />
                <span>{t("ide.tree.openInBrowser")}</span>
              </Menu.Item>
            )}

            {isExternal && (
              <Menu.Item
                onClick={onCopyToProject}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
              >
                <IconFileImport size={13} />
                <span>{t("ide.editor.copyToProject")}</span>
              </Menu.Item>
            )}

            <Menu.Item
              onClick={() => void api.shell.showItemInFolder({ path: filePath })}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
            >
              <IconFolderOpen size={13} />
              <span>{t("ide.tree.revealInFileManager")}</span>
            </Menu.Item>

            <Menu.Item
              onClick={() => void api.shell.openFile({ path: filePath })}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
            >
              <IconExternalLink size={13} />
              <span>{t("ide.editor.openInSystem")}</span>
            </Menu.Item>

            <Menu.Separator className="my-1 h-px bg-edge" />

            {!isExternal && (
              <Menu.Item
                onClick={copyRelPath}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
              >
                <IconCopy size={13} />
                <span>{t("ide.tree.copyRelPath")}</span>
              </Menu.Item>
            )}

            <Menu.Item
              onClick={copyAbsPath}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content"
            >
              <IconCopy size={13} />
              <span>{t("ide.tree.copyAbsPath")}</span>
            </Menu.Item>

            <Menu.Separator className="my-1 h-px bg-edge" />

            <Menu.Item
              onClick={handleClose}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-danger outline-none select-none hover:bg-danger/10 data-[highlighted]:bg-danger/10"
            >
              <IconX size={13} />
              <span>{t("common.close")}</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/* ───────────────────────── Edit pane ───────────────────────── */

/** Per-file editor view states (scroll position + cursor selection), keyed by
 *  absolute file path. App.tsx mounts FileEditor with `key={filePath}`, so
 *  every file switch tears the Monaco instance down (the TextModel survives
 *  via the model cache — see editorModelCache.ts — but the editor widget and
 *  its view state do not). The @monaco-editor/react built-in view-state cache
 *  also stashes on `keepCurrentModel` unmount, but this eager-stashed cache
 *  is the primary: re-opening a file puts the user back where they left off. */
const viewStateCache = new Map<string, editor.ICodeEditorViewState>();

/** How long a mount-time view-state re-assert keeps trying (see EditPane's
 *  armMountReassert): the fallback for widgets whose post-mount layout change
 *  never arrives. Bounded so a later window resize can't jump the scroll. */
const MOUNT_RESTORE_REASSERT_MS = 400;

/** Per-file DIFF view states (scroll + cursor of BOTH panes), keyed by
 *  absolute file path. The diff pane reuses one anonymous model pair across
 *  file switches and the library resets scroll on every content swap / widget
 *  remount — this cache puts each file back where the user left it. Mirrors
 *  `viewStateCache` (edit pane) above. */
const diffViewStateCache = new Map<
  string,
  {
    original: editor.ICodeEditorViewState;
    modified: editor.ICodeEditorViewState;
  }
>();

/** Editable Monaco instance for one file. Loads content on mount; tracks
 *  dirty state; Ctrl+S saves. Wires LSP document sync + providers when the
 *  file's language has a server enabled. Re-opening a file restores its last
 *  scroll position / cursor from `viewStateCache`. */
/** Context of the file whose model the persistent editor is displaying.
 *  Everything acting on "the current file" (save, LSP notify, dirty tracking,
 *  model ownership) reads this ref so closures survive every model swap. */
interface ReadyCtx {
  path: string;
  projectPath: string;
  pid: string | null;
  external: boolean;
}

/** Ensure a cached model exists for `path` holding `content` — create it (the
 *  EditPane owns model creation; the lib never creates models because `value`
 *  stays undefined for the Editor's whole life) or adopt an orphan lib-side
 *  model. */
function adoptModel(
  monaco: typeof import("monaco-editor"),
  path: string,
  content: string,
): void {
  if (getModelEntry(path)) return;
  const uri = monaco.Uri.parse(filePathToUri(path));
  let model = monaco.editor.getModel(uri) ?? null;
  if (model) {
    // Orphan (created lib-side before the cache knew) — adopt and sync.
    try {
      model.setValue(content);
    } catch {
      model = null; // disposed — fall through to create
    }
  }
  if (!model || model.isDisposed()) {
    model = monaco.editor.createModel(content, languageForExt(extname(path)), uri);
  }
  registerModel(path, model, content);
}

function EditPane({
  filePath,
  projectPath,
  isExternal,
}: {
  filePath: string;
  projectPath: string;
  isExternal: boolean;
}) {
  const { t } = useI18n();
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<typeof import("monaco-editor") | null>(null);
  // Monaco namespace from the loader (local instance — see monacoSetup.ts).
  // Null until the loader resolves; the first model creation waits for it.
  const monacoInstance = useMonaco();
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved" | "error">("idle");
  // PERSISTENT EDITOR: this component is NOT keyed by file. The single Monaco
  // instance below swaps models via the `path` prop (the lib does
  // saveViewState → setModel → restoreViewState on the live widget), so a
  // file switch no longer tears the editor down.
  //
  // readyPath — the file whose model is currently displayed. Warm start: when
  // a cached model already exists for the incoming file, display it on the
  // first render (no spinner frame).
  const [readyPath, setReadyPath] = useState<string | null>(() =>
    filePath && getModelEntry(filePath) ? filePath : null,
  );
  // loadingPath — a file whose first-time content read is in flight (no
  // cached model). While it differs from readyPath, the editor keeps showing
  // the previous file (hold-last-ready) under a loading veil.
  const [loadingPath, setLoadingPath] = useState<string | null>(null);
  // Set when the freshness check finds the DISPLAYED file changed on disk
  // while its model holds unsaved edits — the user decides (reload or keep).
  const [externalChange, setExternalChange] = useState(false);
  // Context of the displayed file (see ReadyCtx).
  const readyCtxRef = useRef<ReadyCtx | null>(null);
  // Latest-ref mirror of the loader's monaco namespace — async callbacks
  // (a read's .then) must never act on a stale null from their own render.
  const monacoInstanceRef = useRef(monacoInstance);
  useEffect(() => {
    monacoInstanceRef.current = monacoInstance;
  }, [monacoInstance]);
  // Set false once the component unmounts; async callbacks check it before
  // touching state / the displayed-model marker.
  const disposedRef = useRef(false);
  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
    };
  }, []);
  // readSeq invalidates in-flight first reads when the target file changes
  // quickly; flipSeq invalidates in-flight freshness checks on every swap.
  const readSeqRef = useRef(0);
  const flipSeqRef = useRef(0);
  // A first read that completed before the loader had a monaco namespace.
  const pendingCreateRef = useRef<{ path: string; content: string; projectPath: string } | null>(
    null,
  );
  // The freshness check is pointless right after a model was created from a
  // fresh read — skip it once for that path.
  const skipVerifyPathRef = useRef<string | null>(null);
  // Cancel hook of a pending mount-time view-state re-assert (see
  // armMountReassert) — dropped by a reveal or by the teardown.
  const cancelMountReassertRef = useRef<(() => void) | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // LSP document-sync version counter (incremented on each didChange).
  const lspVersionRef = useRef(1);
  // Debounce timer for didChange notifications.
  const changeDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Editor event-listener disposables (view-state stash, cursor tracking,
  // reveal re-centering retry) — disposed on unmount.
  const editorDisposablesRef = useRef<{ dispose(): void }[]>([]);
  // Persistent anchor-highlight decorations (chat file links' #L133-L152
  // jumps). One collection per editor instance; `set()` replaces wholesale,
  // so the next range reveal MOVES the highlight instead of stacking another.
  const revealDecorationsRef = useRef<editor.IEditorDecorationsCollection | null>(null);
  // Reveal nonce consumer - re-runs when the store requests a goto-def reveal.
  const ideRevealNonce = useSessionStore((s) => s.ideRevealNonce);
  const idePendingReveal = useSessionStore((s) => s.idePendingReveal);

  // Warm-start init (idempotent): adopt the display context for a cached
  // first file and mark it as the displayed model for the store's ownership
  // rule (store close/rename actions never dispose the displayed model).
  if (readyCtxRef.current === null && readyPath !== null) {
    readyCtxRef.current = {
      path: readyPath,
      projectPath,
      pid: useSessionStore.getState().activeProjectId,
      external: !isUnderKnownProject(readyPath),
    };
    setDisplayedPath(readyPath);
  }

  /** Scroll to + focus the pending reveal target if it targets the DISPLAYED
   *  file, and clear it. Shared by the nonce effect (reveal into the
   *  already-displayed file) and onMount / the post-swap effect.
   *
   *  The target is revealed at the CENTER of the viewport (VS Code behavior).
   *  On a fresh mount the editor may still carry a degenerate layout from
   *  creation time (viewport ≈ 0–1 lines tall) — revealLineInCenter would
   *  then compute a top-aligned offset and the target lands on the FIRST
   *  visible line once automaticLayout settles. Two guards: force a
   *  synchronous layout measure before revealing, and re-assert the
   *  centering on the first post-reveal layout change (bounded to ~1s so a
   *  later user resize never jumps the scroll back). */
  const applyReveal = () => {
    const reveal = useSessionStore.getState().idePendingReveal;
    if (!reveal || reveal.filePath !== readyCtxRef.current?.path) return;
    const ed = editorRef.current;
    if (!ed) return;
    // An explicit jump outranks the mount-time scroll restore.
    cancelMountReassertRef.current?.();
    const doReveal = () => {
      if (reveal.endLine != null && reveal.endLine > reveal.line) {
        // GitHub-style `#L133-L152` anchor: center the whole range in the
        // viewport, select it (the caret lands at the selection's end, Monaco
        // native), and paint a persistent whole-line highlight — the selection
        // alone vanishes on the first click elsewhere, the anchor is meant to
        // stay visible while the user reads the cited lines.
        const model = ed.getModel();
        const range = {
          startLineNumber: reveal.line,
          startColumn: 1,
          endLineNumber: reveal.endLine,
          endColumn: model ? model.getLineMaxColumn(reveal.endLine) : 1,
        };
        ed.setSelection(range);
        ed.revealRangeInCenter(range);
        const decorations = revealDecorationsRef.current ?? ed.createDecorationsCollection();
        revealDecorationsRef.current = decorations;
        decorations.set([
          {
            range,
            options: { className: "ide-reveal-range", isWholeLine: true },
          },
        ]);
      } else {
        ed.revealLineInCenter(reveal.line);
        ed.setPosition({ lineNumber: reveal.line, column: reveal.column });
        // A non-range reveal supersedes a previous anchor highlight.
        revealDecorationsRef.current?.clear();
      }
    };
    ed.layout(); // measure the container NOW so the centering math is real
    doReveal();
    ed.focus();
    useSessionStore.getState().clearIdePendingReveal();
    let retryListener: { dispose(): void } | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const stopRetry = () => {
      retryListener?.dispose();
      if (retryTimer) clearTimeout(retryTimer);
      retryListener = null;
      retryTimer = null;
    };
    retryListener = ed.onDidLayoutChange(() => {
      stopRetry();
      doReveal();
    });
    retryTimer = setTimeout(stopRetry, 1000);
    editorDisposablesRef.current.push({ dispose: stopRetry });
  };

  /** Re-apply a view state that was restored at MOUNT, once the editor has a
   *  real layout.
   *
   *  A mount-time restore is applied to a widget the library has just created
   *  while its container was still effectively un-laid-out (it is `display:
   *  none` until `create()` returns, and Monaco's first layout then runs on a
   *  0-height box). A restore clamped in that window — or a top-of-file
   *  position stashed over the cache by the widget's own init/scroll events —
   *  is exactly the corruption the diff pane already guards against (see
   *  DiffPane's render-time snapshot): the file re-opens at the top instead of
   *  where the user left it. Re-applying the state on the first real layout
   *  change (plus one bounded timeout as a fallback) closes it here too.
   *
   *  Re-applying is idempotent — until the user scrolls, the cache holds what
   *  is already on screen, so a restore that landed correctly costs nothing.
   *  Any wheel / pointer / key input in the editor cancels the retries: a late
   *  restore must never drag the view back out from under the user. */
  const armMountReassert = (
    ed: editor.IStandaloneCodeEditor,
    path: string,
    saved: editor.ICodeEditorViewState,
  ) => {
    cancelMountReassertRef.current?.();
    const maybeDom = ed.getDomNode();
    // Without the DOM node there is no way to tell a user scroll from our own,
    // and a retry that can't be cancelled is worse than no retry at all.
    if (!maybeDom) return;
    // Re-bound as a non-nullable const so the hoisted helpers below can use it.
    const dom: HTMLElement = maybeDom;
    let layoutListener: { dispose(): void } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Function declarations so the two can reference each other.
    function stop() {
      dom.removeEventListener("wheel", onIntent);
      dom.removeEventListener("pointerdown", onIntent);
      dom.removeEventListener("keydown", onIntent);
      layoutListener?.dispose();
      layoutListener = null;
      if (timer) clearTimeout(timer);
      timer = null;
      if (cancelMountReassertRef.current === stop) cancelMountReassertRef.current = null;
    }
    function onIntent() {
      stop();
    }
    const attempt = () => {
      if (disposedRef.current) return stop();
      // A file switch may land inside the retry window; a stale re-assert must
      // not drag the file now on screen to the previous file's position.
      if (readyCtxRef.current?.path !== path) return stop();
      // Re-seed first: the widget may refuse to move (still unmeasured), and
      // the repair must survive that so the next switch isn't top-of-file too.
      viewStateCache.set(path, saved);
      ed.restoreViewState(saved);
    };
    dom.addEventListener("wheel", onIntent, { passive: true });
    dom.addEventListener("pointerdown", onIntent);
    dom.addEventListener("keydown", onIntent);
    layoutListener = ed.onDidLayoutChange(() => attempt());
    timer = setTimeout(() => {
      attempt();
      stop();
    }, MOUNT_RESTORE_REASSERT_MS);
    cancelMountReassertRef.current = stop;
  };

  /** Swap the displayed model to `path` (a cache entry must exist — either a
   *  warm hit or just created by createAndShow). Runs the leave-bookkeeping
   *  for the previously displayed file: dispose its model when it has left
   *  its project's open list (the store skips exactly this file — it may
   *  still be attached to the live editor at action time), close its LSP
   *  document, drop a pending didChange (the didOpen below resends the full
   *  text anyway). */
  const flipTo = (path: string, forProjectPath: string) => {
    const prev = readyCtxRef.current;
    if (prev?.path === path) return;
    flipSeqRef.current += 1;
    if (prev) {
      const open = prev.pid
        ? useSessionStore.getState().ideOpenFilesByProject[prev.pid]
        : undefined;
      if (!open || !open.includes(prev.path)) {
        disposeModel(prev.path);
        ideDirtyTracker.set(prev.path, false);
      }
      if (prev.projectPath && !prev.external) void closeLspDocument(prev.projectPath, prev.path);
      if (changeDebounceRef.current) {
        clearTimeout(changeDebounceRef.current);
        changeDebounceRef.current = null;
      }
    }
    readyCtxRef.current = {
      path,
      projectPath: forProjectPath,
      pid: useSessionStore.getState().activeProjectId,
      external: !isUnderKnownProject(path),
    };
    setDisplayedPath(path);
    setExternalChange(false);
    setReadyPath(path);
  };

  /** First-time display of a file with no cached model: create the model
   *  from the freshly-read content, then swap. The loader may still be
   *  resolving — park the request and let the flush effect finish it. */
  const createAndShow = (path: string, content: string, forProjectPath: string) => {
    if (disposedRef.current) return;
    const monaco = monacoInstanceRef.current;
    if (!monaco) {
      pendingCreateRef.current = { path, content, projectPath: forProjectPath };
      return;
    }
    adoptModel(monaco, path, content);
    skipVerifyPathRef.current = path;
    setLoadingPath(null);
    flipTo(path, forProjectPath);
  };

  // Follow filePath (runs on every file switch): cached model → swap
  // immediately; otherwise read the file, create the model, then swap. Until
  // then the editor keeps displaying the previous file — no spinner, no
  // teardown.
  useEffect(() => {
    if (!filePath) return;
    if (readyCtxRef.current?.path === filePath) {
      // Same file, but its project may have changed underneath (rare) —
      // keep the LSP/workspace context in sync.
      if (readyCtxRef.current.projectPath !== projectPath) {
        readyCtxRef.current = { ...readyCtxRef.current, projectPath };
      }
      return;
    }
    const seq = ++readSeqRef.current;
    if (getModelEntry(filePath)) {
      setLoadingPath(null);
      flipTo(filePath, projectPath);
      return;
    }
    setLoadingPath(filePath);
    api.file
      .readFile({ filePath })
      .then(({ content }) => {
        if (seq !== readSeqRef.current) return;
        createAndShow(filePath, content, projectPath);
      })
      .catch(() => {
        if (seq !== readSeqRef.current) return;
        createAndShow(filePath, "", projectPath); // degrade to empty
      });
  }, [filePath, projectPath]);

  // The loader resolved after a first-read completed — finish the parked
  // model creation + swap (only if the parked file is still the target; a
  // switch in the meantime just keeps the model cached).
  useEffect(() => {
    const p = pendingCreateRef.current;
    if (!monacoInstance || !p || disposedRef.current) return;
    pendingCreateRef.current = null;
    adoptModel(monacoInstance, p.path, p.content);
    if (p.path === filePath) {
      skipVerifyPathRef.current = p.path;
      setLoadingPath(null);
      flipTo(p.path, p.projectPath);
    }
  }, [monacoInstance, filePath]);

  // Post-swap bookkeeping for the newly displayed file: LSP provider
  // registration + didOpen, view-state restore, freshness verification,
  // pending reveal. Declared after the follow effect and running per
  // readyPath change, it executes AFTER the lib's child effects — i.e. after
  // the model swap has actually happened.
  useEffect(() => {
    if (!readyPath) return;
    const ctx = readyCtxRef.current;
    if (!ctx || ctx.path !== readyPath) return;
    const seq = flipSeqRef.current;
    const language = languageForExt(extname(readyPath));
    if (!ctx.external) {
      if (monacoRef.current) ensureLspProviders(monacoRef.current, language);
      // Open the document in the server (lazily starts the server if enabled).
      // If no server is enabled for this language, this is a silent no-op.
      if (ctx.projectPath) void openLspDocument(ctx.projectPath, readyPath, language);
    }
    // Our eager-stashed view state wins over the lib's swap-time restore
    // (both hold the same data; ours is the more recent eager stash).
    const saved = viewStateCache.get(readyPath);
    if (saved) editorRef.current?.restoreViewState(saved);
    // Freshness verification (skipped when the model was just created from a
    // fresh read — its content IS the disk content).
    if (skipVerifyPathRef.current === readyPath) {
      skipVerifyPathRef.current = null;
    } else {
      api.file
        .readFile({ filePath: readyPath })
        .then(({ content: disk }) => {
          if (disposedRef.current || seq !== flipSeqRef.current) return;
          const entry = getModelEntry(readyPath);
          if (!entry || disk === entry.baseline) return;
          if (ideDirtyTracker.has(readyPath)) {
            setExternalChange(true);
          } else {
            try {
              entry.model.setValue(disk);
            } catch {
              return; // model disposed mid-flight
            }
            updateBaseline(readyPath, disk);
            ideDirtyTracker.set(readyPath, false);
          }
        })
        .catch(() => {
          // Unreadable — keep showing the current content.
        });
    }
    applyReveal();
  }, [readyPath]);

  // Goto-definition reveal: when the store has a pending reveal for the
  // DISPLAYED file, scroll to it and clear. Re-runs on the nonce bump (a
  // reveal into the already-displayed file); a reveal targeting a file that
  // is still loading is applied by the post-swap effect above once the swap
  // lands.
  useEffect(() => {
    applyReveal();
  }, [ideRevealNonce, idePendingReveal]);

  // Ctrl+S. Attached once for the editor's lifetime; the handler reads the
  // displayed-file context from a ref so it survives every model swap.
  const handleSave = useCallback(async () => {
    const ed = editorRef.current;
    const ctx = readyCtxRef.current;
    if (!ed || !ctx || ctx.external) return;
    const value = ed.getValue();
    setSaveState("saving");
    const ok = await useSessionStore.getState().saveFileContent(ctx.path, value);
    if (ok) {
      updateBaseline(ctx.path, value);
      ideDirtyTracker.set(ctx.path, false);
      setSaveState("saved");
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      saveTimerRef.current = setTimeout(() => setSaveState("idle"), 1500);
      // Tell the LSP server the file was saved (best-effort).
      if (ctx.projectPath) {
        void notifyLspSave(ctx.projectPath, ctx.path, languageForExt(extname(ctx.path)), value);
      }
    } else {
      setSaveState("error");
    }
  }, []);
  const handleSaveRef = useRef(handleSave);
  useEffect(() => {
    handleSaveRef.current = handleSave;
  }, [handleSave]);

  // Reload from disk after an external change was detected while the model
  // held unsaved edits — the user explicitly chose to discard them.
  const reloadFromDisk = useCallback(() => {
    setExternalChange(false);
    const ctx = readyCtxRef.current;
    if (!ctx) return;
    void api.file
      .readFile({ filePath: ctx.path })
      .then(({ content: disk }) => {
        try {
          getModelEntry(ctx.path)?.model.setValue(disk);
        } catch {
          return; // model disposed — nothing to refresh
        }
        updateBaseline(ctx.path, disk);
        ideDirtyTracker.set(ctx.path, false);
      })
      .catch(() => {
        // Unreadable — keep the current content.
      });
  }, []);

  // Theme: follow the .dark class on <html>.
  const theme = useMonacoTheme();

  // Monaco passes its monaco namespace into onMount, which is where we
  // register Ctrl+S (once for the editor's lifetime) and the LSP providers.
  const handleEditorMount = (editor_: editor.IStandaloneCodeEditor, monaco: typeof import("monaco-editor")) => {
    editorRef.current = editor_;
    monacoRef.current = monaco;
    editor_.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      void handleSaveRef.current();
    });

    // Register LSP providers for the first displayed language (idempotent —
    // once per language id globally). The post-swap effect re-runs this on
    // every model swap so a language change across files stays covered.
    const mountPath = readyCtxRef.current?.path;
    if (mountPath) ensureLspProviders(monaco, languageForExt(extname(mountPath)));

    // Restore the scroll position / cursor from a previous visit of this
    // file (stashed eagerly by the listeners below). A pending goto-def
    // reveal still wins — applyReveal() below runs after this and
    // re-positions. A restore that this brand-new widget clamps (its container
    // has not been laid out yet) is re-applied by armMountReassert once the
    // layout is real — otherwise a file re-opened after the editor column was
    // remounted lands back at the top.
    if (mountPath) {
      const saved = viewStateCache.get(mountPath);
      if (saved) {
        editor_.restoreViewState(saved);
        armMountReassert(editor_, mountPath, saved);
      }
    }

    // Stash the view state eagerly on every scroll / selection change. Paths
    // are resolved from readyCtxRef at event time, so these listeners
    // outlive individual file swaps for the editor's whole life.
    const stashViewState = () => {
      const p = readyCtxRef.current?.path;
      const vs = editor_.saveViewState();
      if (p && vs) viewStateCache.set(p, vs);
    };
    // Track the primary cursor alongside the view state (lib/editorNav): the
    // store's navigation-history actions read it to snapshot the OUTGOING
    // location when the user navigates away (Alt+← back target).
    const stashCursor = () => {
      const p = readyCtxRef.current?.path;
      const pos = editor_.getPosition();
      if (p && pos) setLastCursor(p, { line: pos.lineNumber, column: pos.column });
    };
    // Seed the cursor now (post view-state restore) so a file opened for
    // the first time this session still has a known location.
    stashCursor();
    editorDisposablesRef.current.push(
      editor_.onDidScrollChange(stashViewState),
      editor_.onDidChangeCursorSelection(() => {
        stashViewState();
        stashCursor();
      }),
    );

    // Apply a pending goto-def reveal now that the editor is ready. Needed
    // for cross-file jumps: the reveal effect runs with editorRef still null
    // (onMount hasn't fired), so we must re-check here.
    applyReveal();
  };

  // LSP diagnostics subscription: applies publishDiagnostics markers to the
  // DISPLAYED file's model; re-subscribes (and clears the old file's
  // markers) when the displayed file changes.
  useLspDiagnostics(
    readyPath ?? filePath,
    () => monacoRef.current,
    () => editorRef.current,
  );

  // Final teardown — the editor column went away (focus moved to chat / no
  // active file / mode switched to diff or preview). Model-cache ownership
  // for the last displayed file: dispose when it has left its project's open
  // list; keep it cached otherwise (with unsaved edits + token cache) for an
  // instant remount.
  useEffect(() => {
    return () => {
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (changeDebounceRef.current) clearTimeout(changeDebounceRef.current);
      cancelMountReassertRef.current?.();
      editorDisposablesRef.current.forEach((d) => d.dispose());
      editorDisposablesRef.current = [];
      const ctx = readyCtxRef.current;
      if (ctx) {
        const open = ctx.pid
          ? useSessionStore.getState().ideOpenFilesByProject[ctx.pid]
          : undefined;
        if (!open || !open.includes(ctx.path)) {
          disposeModel(ctx.path);
          ideDirtyTracker.set(ctx.path, false);
        }
        if (ctx.projectPath && !ctx.external) void closeLspDocument(ctx.projectPath, ctx.path);
      }
      setDisplayedPath(null);
    };
  }, []);

  // Before the very first model is ready there is nothing to display.
  if (!readyPath) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-content-subtle">
        <IconLoader2 size={12} className="animate-spin" />
        {t("ide.editor.readingFile")}
      </div>
    );
  }

  return (
    <div className="relative h-full">
      <Editor
        height="100%"
        path={filePathToUri(readyPath)} // model URI = canonical file:// URI (matches LSP server)
        language={languageForExt(extname(readyPath))}
        theme={theme}
        // The lib never syncs content (no `value` prop) and never disposes
        // models on unmount — the model cache owns both jobs. File switches
        // land here as a model swap on the live widget.
        keepCurrentModel
        onChange={(value) => {
          const ctx = readyCtxRef.current;
          if (!ctx) return;
          const v = value ?? "";
          // Dirty if content diverges from the cached baseline (the content
          // the model was loaded/saved with).
          const baseline = getBaseline(ctx.path);
          ideDirtyTracker.set(ctx.path, baseline !== undefined ? v !== baseline : false);
          // Notify the LSP server of the change (debounced). The server needs
          // the full text (incremental sync isn't worth the complexity here).
          if (ctx.projectPath && !ctx.external) {
            if (changeDebounceRef.current) clearTimeout(changeDebounceRef.current);
            lspVersionRef.current += 1;
            const version = lspVersionRef.current;
            const { projectPath: pp, path: p } = ctx;
            changeDebounceRef.current = setTimeout(() => {
              void notifyLspChange(pp, p, languageForExt(extname(p)), v, version);
            }, 300);
          }
        }}
        onMount={handleEditorMount}
        loading={<div className="text-[11px] text-content-subtle">{t("ide.editor.loadingEditor")}</div>}
        options={{
          readOnly: isExternal,
          minimap: { enabled: false },
          fontSize: 12,
          lineNumbers: "on",
          scrollBeyondLastLine: false,
          wordWrap: "on",
          tabSize: 2,
          automaticLayout: true,
          renderWhitespace: "selection",
          scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
        }}
      />
      {/* Hold-last-ready veil: a first-time file is still being read — the
          previous file stays visible (and interactive) underneath. */}
      {loadingPath && loadingPath !== readyPath && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-surface/70">
          <div className="flex items-center gap-1.5 text-[11px] text-content-subtle">
            <IconLoader2 size={12} className="animate-spin" />
            {t("ide.editor.readingFile")}
          </div>
        </div>
      )}
      {/* External-change banner (top-center): the file changed on disk while
          the cached model held unsaved edits. Reload discards them. */}
      {externalChange && (
        <div className="absolute left-1/2 top-3 z-10 flex -translate-x-1/2 items-center gap-2 rounded-md border border-edge bg-surface px-2.5 py-1 text-[11px] shadow-sm">
          <IconAlertTriangle size={12} className="shrink-0 text-content-muted" />
          <span className="text-content-muted">{t("ide.editor.externalChanged")}</span>
          <button
            type="button"
            onClick={reloadFromDisk}
            className="rounded px-1.5 py-0.5 text-accent transition-colors hover:bg-surface-hover"
          >
            {t("ide.editor.reloadFromDisk")}
          </button>
        </div>
      )}
      {/* Save status toast — bottom-right, non-blocking. */}
      {saveState !== "idle" && (
        <div
          className={cn(
            "pointer-events-none absolute bottom-3 right-3 flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] shadow-sm",
            saveState === "saving" && "bg-surface text-content-muted",
            saveState === "saved" && "bg-accent/15 text-accent",
            saveState === "error" && "bg-danger/15 text-danger",
          )}
        >
          {saveState === "saving" && <IconLoader2 size={11} className="animate-spin" />}
          {saveState === "saved" && <span>{t("ide.editor.savedToast")}</span>}
          {saveState === "error" && (
            <>
              <IconAlertTriangle size={11} />
              {t("ide.editor.saveFailed")}
            </>
          )}
          {saveState === "saving" && t("ide.editor.saving")}
        </div>
      )}
      {/* LSP goto activity pill — bottom-center, non-blocking. */}
      <GotoActivityPill />
    </div>
  );
}

/* ──────────────────────── LSP goto activity pill ──────────────────────── */

/** Kind → label-key map for the goto pill (module-level for stable refs;
 *  `satisfies` keeps the values checkable against the i18n dictionaries). */
const GOTO_KIND_LABEL_KEY = {
  definition: "ide.editor.gotoKind.definition",
  implementation: "ide.editor.gotoKind.implementation",
  references: "ide.editor.gotoKind.references",
} as const satisfies Record<GotoKind, MessageId>;

/** Delay before a PENDING pill appears — warm sub-250ms responses shouldn't
 *  flash UI on every F12. Terminal states bypass the delay (they linger only
 *  ~1.8s, and "未找到实现" is worth showing even for fast queries). */
const GOTO_PILL_DELAY_MS = 250;
/** Show the elapsed-seconds counter once a query runs at least this long. */
const GOTO_ELAPSED_THRESHOLD_SEC = 3;

/** Floating goto-activity pill for the edit pane: a spinner + "正在查找实现…"
 *  while an LSP navigation query (F12 / Ctrl+F12 / Shift+F12) is in flight,
 *  then a brief "未找到实现" / failure notice when it lands. Cold servers
 *  (spawn + initialize + tsserver project load) can take seconds, and the
 *  cross-file path returns null to Monaco — without this pill the user has
 *  no idea whether anything is happening. */
function GotoActivityPill() {
  const { t } = useI18n();
  const activities = useLspGotoActivities();
  const latest = activities.length > 0 ? activities[activities.length - 1] : null;

  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!latest || latest.state !== "pending") {
      setVisible(!!latest);
      return;
    }
    setVisible(false);
    const timer = setTimeout(() => setVisible(true), GOTO_PILL_DELAY_MS);
    return () => clearTimeout(timer);
    // Re-run when the driving activity changes (new query / state flip / the
    // lingering terminal entry dropping out of the snapshot).
  }, [latest?.id, latest?.state]);

  // Tick once per second while a pending pill is visible so the
  // elapsed-seconds counter updates.
  const [, tick] = useReducer((x: number) => x + 1, 0);
  const pending = latest?.state === "pending";
  useEffect(() => {
    if (!pending || !visible) return;
    const iv = setInterval(tick, 1000);
    return () => clearInterval(iv);
  }, [pending, visible]);

  if (!visible || !latest || latest.state === "done") return null;
  const elapsedSec = Math.floor((Date.now() - latest.startedAt) / 1000);
  const kind = t(GOTO_KIND_LABEL_KEY[latest.kind]);

  return (
    <div
      className={cn(
        "pointer-events-none absolute bottom-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-[11px] shadow-sm",
        latest.state === "pending" && "bg-surface text-content-muted",
        latest.state === "empty" && "bg-surface text-content-subtle",
        latest.state === "error" && "bg-danger/15 text-danger",
      )}
    >
      {latest.state === "pending" && (
        <>
          <IconLoader2 size={11} className="animate-spin" />
          {t("ide.editor.gotoSearching", { kind })}
          {elapsedSec >= GOTO_ELAPSED_THRESHOLD_SEC && (
            <span className="text-content-subtle">{elapsedSec}s</span>
          )}
        </>
      )}
      {latest.state === "empty" && <span>{t("ide.editor.gotoNoneFound", { kind })}</span>}
      {latest.state === "error" && (
        <span className="max-w-[420px] truncate" title={latest.message}>
          {t("ide.editor.gotoFailed", { kind })}
        </span>
      )}
    </div>
  );
}

/* ───────────────────────── Markdown preview ───────────────────────── */

const EMPTY_MD_ANNOTATIONS: MdAnnotation[] = [];

/** Read-only rendered Markdown preview for `.md` files with inline review
 *  annotations. Loads the file content via `file.readFile` (and reloads when
 *  a turn touches this file), renders with `annotateSourceLines`, and applies
 *  non-destructive `<mark>` highlights for saved annotations. */
const NARROW_PANE_THRESHOLD_PX = 820;

function MarkdownPreviewPane({
  filePath,
  projectPath,
}: {
  filePath: string;
  projectPath: string;
}) {
  const { t } = useI18n();
  const [content, setContent] = useState<string | null>(null); // null = loading
  const [contentVersion, setContentVersion] = useState(0);
  const paneRef = useRef<HTMLDivElement>(null);
  const scrollRef = useScrollMemory(`ide-preview:${filePath}`);
  const scrollInnerRef = useRef<HTMLDivElement>(null);
  const markdownBodyRef = useRef<HTMLDivElement>(null);

  const [isNarrow, setIsNarrow] = useState(false);
  const [selectionBar, setSelectionBar] = useState<PendingSelectionBarState | null>(null);
  const [popoverState, setPopoverState] = useState<ActiveAnnotationPopoverState | null>(null);
  const [hoveredAnnotationId, setHoveredAnnotationId] = useState<string | null>(null);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const [hoveredBlock, setHoveredBlock] = useState<{
    el: HTMLElement;
    top: number;
    left: number;
  } | null>(null);

  const pid = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const isRunning = useSessionStore((s) =>
    activeSessionId ? Boolean(s.runningBySession[activeSessionId]) : false,
  );
  const turnFileEntry = useTurnFileFor(filePath);
  const allProjectAnnotations = useSessionStore((s) =>
    pid ? s.mdAnnotationsByProject[pid] ?? EMPTY_MD_ANNOTATIONS : EMPTY_MD_ANNOTATIONS,
  );
  const pendingAnnotationJump = useSessionStore((s) => s.pendingAnnotationJump);
  const addMdAnnotation = useSessionStore((s) => s.addMdAnnotation);
  const updateMdAnnotation = useSessionStore((s) => s.updateMdAnnotation);
  const removeMdAnnotation = useSessionStore((s) => s.removeMdAnnotation);
  const markMdAnnotationsStatus = useSessionStore((s) => s.markMdAnnotationsStatus);
  const clearPendingAnnotationJump = useSessionStore((s) => s.clearPendingAnnotationJump);
  const setMdAnnotationRailOpen = useSessionStore((s) => s.setMdAnnotationRailOpen);

  const fileAnnotations = useMemo(
    () => allProjectAnnotations.filter((a) => a.filePath === filePath),
    [allProjectAnnotations, filePath],
  );

  // Measure preview pane width directly (not window width) so narrow split
  // panes switch to zero-squeeze floating glass drawer mode automatically.
  const prevNarrowRef = useRef<boolean | null>(null);
  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const syncWidth = (width: number) => {
      if (width <= 0) return;
      const narrow = width < NARROW_PANE_THRESHOLD_PX;
      setIsNarrow(narrow);
      if (prevNarrowRef.current === false && narrow) {
        setMdAnnotationRailOpen(false);
      }
      prevNarrowRef.current = narrow;
    };
    syncWidth(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? el.clientWidth;
      syncWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [content !== null, setMdAnnotationRailOpen]);

  const loadFile = useCallback(
    (showLoading: boolean) => {
      let cancelled = false;
      if (showLoading) setContent(null);
      api.file
        .readFile({ filePath })
        .then(({ content: next }) => {
          if (cancelled) return;
          setContent((prev) => {
            if (prev === next) return prev;
            setContentVersion((v) => v + 1);
            return next;
          });
        })
        .catch(() => {
          if (!cancelled && showLoading) setContent("");
        });
      return () => {
        cancelled = true;
      };
    },
    [filePath],
  );

  useEffect(() => {
    setSelectionBar(null);
    setPopoverState(null);
    setHoveredAnnotationId(null);
    setActiveAnnotationId(null);
    setHoveredBlock(null);
    return loadFile(true);
  }, [loadFile]);

  // Reload silently when the active turn touches this file or finishes running.
  const prevRunningRef = useRef(isRunning);
  useEffect(() => {
    const justFinished = prevRunningRef.current && !isRunning;
    prevRunningRef.current = isRunning;
    if (turnFileEntry || justFinished) {
      return loadFile(false);
    }
    return undefined;
  }, [turnFileEntry, isRunning, loadFile]);

  // Apply non-destructive DOM <mark> highlights; cleanup restores raw text
  // nodes before React re-renders or unmounts so Virtual DOM never desyncs.
  useLayoutEffect(() => {
    const container = markdownBodyRef.current;
    if (!container || content === null) return;
    const { unmatchedIds } = applyDomHighlights(container, fileAnnotations);
    if (unmatchedIds.length > 0) {
      const changedSubmitted = fileAnnotations
        .filter((a) => a.status === "submitted" && unmatchedIds.includes(a.id))
        .map((a) => a.id);
      if (changedSubmitted.length > 0) {
        markMdAnnotationsStatus(changedSubmitted, "changed");
      }
    }
    return () => {
      clearDomHighlights(container);
    };
  }, [content, contentVersion, fileAnnotations, markMdAnnotationsStatus]);

  // Sync hover / active emphasis onto `<mark>` elements without rebuilding DOM.
  useEffect(() => {
    const container = markdownBodyRef.current;
    if (!container) return;
    setDomAnnotationHighlightState(container, hoveredAnnotationId, activeAnnotationId);
  }, [hoveredAnnotationId, activeAnnotationId, content, contentVersion, fileAnnotations]);

  // Consume cross-file jump requests targeting this file.
  useEffect(() => {
    if (!pendingAnnotationJump || pendingAnnotationJump.filePath !== filePath || content === null) {
      return;
    }
    const container = markdownBodyRef.current;
    setActiveAnnotationId(pendingAnnotationJump.annotationId);
    if (!isNarrow) {
      setMdAnnotationRailOpen(true);
    }
    if (container) {
      scrollToAnnotationMark(container, pendingAnnotationJump.annotationId);
    }
    clearPendingAnnotationJump(pendingAnnotationJump.nonce);
  }, [pendingAnnotationJump, filePath, content, contentVersion, isNarrow, clearPendingAnnotationJump, setMdAnnotationRailOpen]);

  const handleMouseUp = useCallback(() => {
    const container = markdownBodyRef.current;
    if (!container) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    const anchor = captureSelectionAnchor(container, range);
    if (!anchor) return;
    const rect = range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    setPopoverState(null);
    setSelectionBar({
      rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
      anchor,
    });
  }, []);

  const handleStartAnnotate = useCallback(() => {
    if (!selectionBar) return;
    const next: ActiveAnnotationPopoverState = {
      kind: "new",
      rect: selectionBar.rect,
      anchor: selectionBar.anchor,
    };
    setSelectionBar(null);
    window.getSelection()?.removeAllRanges();
    setPopoverState(next);
  }, [selectionBar]);

  const handleCanvasMouseMove = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    // Keep current hovered block when cursor moves onto the "+" button itself.
    if (target.closest("[data-no-annotate='true']")) return;

    const mark = target.closest<HTMLElement>("mark[data-md-annotation-id]");
    const markId = mark?.getAttribute("data-md-annotation-id") ?? null;
    setHoveredAnnotationId((prev) => (prev === markId ? prev : markId));

    const body = markdownBodyRef.current;
    const wrapper = scrollInnerRef.current;
    if (!body || !wrapper) return;
    const blockEl = target.closest<HTMLElement>(ANNOTATABLE_BLOCK_SELECTOR);
    if (!blockEl || !body.contains(blockEl)) {
      setHoveredBlock((prev) => (prev ? null : prev));
      return;
    }
    setHoveredBlock((prev) => {
      if (prev?.el === blockEl) return prev;
      const bRect = blockEl.getBoundingClientRect();
      const wRect = wrapper.getBoundingClientRect();
      const top = Math.max(0, bRect.top - wRect.top + 2);
      const left = Math.max(2, bRect.left - wRect.left - 26);
      return { el: blockEl, top, left };
    });
  }, []);

  const handleCanvasMouseLeave = useCallback(() => {
    setHoveredAnnotationId(null);
    setHoveredBlock(null);
  }, []);

  const handleBlockQuickAnnotate = useCallback(() => {
    const body = markdownBodyRef.current;
    if (!body || !hoveredBlock) return;
    const anchor = captureBlockAnchor(body, hoveredBlock.el);
    if (!anchor) return;
    const rect = hoveredBlock.el.getBoundingClientRect();
    setSelectionBar(null);
    window.getSelection()?.removeAllRanges();
    setPopoverState({
      kind: "new",
      rect: { top: rect.top, bottom: Math.min(rect.bottom, rect.top + 36), left: rect.left, right: rect.right },
      anchor,
    });
  }, [hoveredBlock]);

  const handleBodyClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      const mark = target?.closest<HTMLElement>("mark[data-md-annotation-id]");
      if (!mark) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const annId = mark.getAttribute("data-md-annotation-id");
      if (!annId) return;
      const ann = fileAnnotations.find((a) => a.id === annId);
      if (!ann) return;
      setActiveAnnotationId(annId);
      // In narrow overlay mode or when the rail is closed, open an inline
      // popover right beside the highlight instead of covering the prose.
      if (isNarrow || !useSessionStore.getState().mdAnnotationRailOpen) {
        const rect = mark.getBoundingClientRect();
        setSelectionBar(null);
        setPopoverState({
          kind: "view",
          rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
          annotation: ann,
        });
      }
    },
    [fileAnnotations, isNarrow],
  );

  const handleLocateLocal = useCallback((annotationId: string) => {
    setActiveAnnotationId(annotationId);
    const container = markdownBodyRef.current;
    if (!container) return;
    scrollToAnnotationMark(container, annotationId);
  }, []);

  const handleGutterDotClick = useCallback(
    (annotationId: string) => {
      setMdAnnotationRailOpen(true);
      setActiveAnnotationId(annotationId);
      const container = markdownBodyRef.current;
      if (container) scrollToAnnotationMark(container, annotationId);
    },
    [setMdAnnotationRailOpen],
  );

  const handleSaveNew = useCallback(
    (anchor: SelectionAnchor, comment: string) => {
      const created = addMdAnnotation(filePath, anchor, comment);
      if (created) {
        setActiveAnnotationId(created.id);
        // Wide mode: open docked rail so the new card appears beside the text.
        // Narrow mode: keep rail closed so continuous reading isn't blocked.
        if (!isNarrow) setMdAnnotationRailOpen(true);
      }
    },
    [addMdAnnotation, filePath, isNarrow, setMdAnnotationRailOpen],
  );

  const handleUpdate = useCallback(
    (id: string, comment: string) => {
      updateMdAnnotation(id, { comment });
    },
    [updateMdAnnotation],
  );

  const handleToggleStatus = useCallback(
    (id: string, nextStatus: "draft" | "submitted") => {
      markMdAnnotationsStatus([id], nextStatus);
    },
    [markMdAnnotationsStatus],
  );

  if (content === null) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-content-subtle">
        <IconLoader2 size={12} className="animate-spin" />
        {t("ide.editor.readingFile")}
      </div>
    );
  }
  return (
    <div
      ref={paneRef}
      className="relative flex h-full min-h-0 overflow-hidden bg-surface"
    >
      {/* Centered Editorial Reading Canvas — protects prose width on narrow panes */}
      <div
        ref={scrollRef}
        onMouseMove={handleCanvasMouseMove}
        onMouseLeave={handleCanvasMouseLeave}
        className={cn(
          "relative min-w-0 flex-1 overflow-auto [--chat-font-size:13.5px]",
          isNarrow ? "py-5 pl-8 pr-5" : "px-10 py-7",
        )}
      >
        <div ref={scrollInnerRef} className="relative mx-auto max-w-[720px]">
          {hoveredBlock && !popoverState && (
            <MarkdownBlockAddButton
              top={hoveredBlock.top}
              left={hoveredBlock.left}
              onClick={handleBlockQuickAnnotate}
            />
          )}
          <div
            ref={markdownBodyRef}
            onMouseUp={handleMouseUp}
            onClick={handleBodyClick}
          >
            <Markdown
              key={`${filePath}:${contentVersion}`}
              projectPath={projectPath}
              baseDir={dirname(filePath) || projectPath}
              annotateSourceLines
            >
              {content}
            </Markdown>
          </div>
        </div>
      </div>

      {/* Collapsed-mode right-edge anchor dots */}
      <MarkdownGutterDots
        annotations={fileAnnotations}
        onClickDot={handleGutterDotClick}
      />

      {/* Adaptive Marginalia Rail (Docked on wide, Floating Glass Drawer on narrow) */}
      <MarkdownMarginaliaRail
        filePath={filePath}
        projectPath={projectPath}
        overlay={isNarrow}
        activeId={activeAnnotationId}
        hoveredId={hoveredAnnotationId}
        onHover={setHoveredAnnotationId}
        onSelectLocal={handleLocateLocal}
        onClose={() => setMdAnnotationRailOpen(false)}
      />

      {selectionBar && (
        <MarkdownSelectionActionBar
          state={selectionBar}
          onStartAnnotate={handleStartAnnotate}
          onClose={() => setSelectionBar(null)}
        />
      )}

      {popoverState && (
        <MarkdownAnnotationPopover
          state={popoverState}
          onSaveNew={handleSaveNew}
          onUpdate={handleUpdate}
          onDelete={removeMdAnnotation}
          onToggleStatus={handleToggleStatus}
          onClose={() => setPopoverState(null)}
        />
      )}
    </div>
  );
}

/* ───────────────────────── Image preview ───────────────────────── */

/** Comparison key for matching a `file.listDir` entry against the active file
 *  path — different producers emit different drive-letter casing and `\\` vs
 *  `/` separators, so compare normalized + case-insensitive. */
function imagePathKey(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

/** Read-only image preview. Fetches the file as a base64 `data:` URL via the
 *  `file.readBinary` IPC (the main process reads the bytes and enforces the
 *  project-root path guard), then renders it in an `<img>`. Centered, with a
 *  checkerboard backdrop so transparent PNGs read clearly. Zoom-to-fit by
 *  default; clicking toggles 1:1 (natural size) with scroll.
 *
 *  Uses a data URL (not a custom protocol or `file://`) so it works under the
 *  production CSP (`img-src 'self' data:`) with no extra privilege grants.
 *  No dirty tracking - images are read-only.
 *
 *  Sibling gallery: the pane lists the containing directory (via
 *  `file.listDir`, same ordering the file tree shows — dirs first, then
 *  alphabetical) and, when OTHER images sit beside the current one, offers
 *  prev/next chevrons + a position counter + ←/→ keys. Stepping calls the
 *  store's `replaceIdeFile`, which swaps the open tab IN PLACE (one tab per
 *  folder browse, not one per image) and re-points this pane at the new file.
 *  The nav chrome lives OUTSIDE the scrolling stage (and above the loading /
 *  error states) so it survives image-to-image swaps. */
function ImagePreviewPane({
  filePath,
  projectPath,
}: {
  filePath: string;
  projectPath: string;
}) {
  const { t } = useI18n();
  const [natural, setNatural] = useState(false);
  // null = loading, "" = error/empty, non-empty = valid data URL
  const [dataUrl, setDataUrl] = useState<string | null>(null);

  /* ── sibling-image gallery ── */
  // null = listing not (yet) available; empty = no siblings → no nav chrome.
  const [siblings, setSiblings] = useState<string[] | null>(null);
  const replaceIdeFile = useSessionStore((s) => s.replaceIdeFile);
  // Root of the pane — used to prove visibility before honoring ←/→ (the
  // editor column survives focus flips as a hidden keep-alive in wide mode;
  // `offsetParent` is null under `display:none`).
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setDataUrl(null);
    setNatural(false);
    api.file
      .readBinary({ filePath })
      .then(({ dataUrl: url }) => {
        if (!cancelled) setDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setDataUrl("");
      });
    return () => {
      cancelled = true;
    };
  }, [filePath]);

  // Fetch the folder listing for the gallery. listDir refuses paths outside
  // the project root (returns []) — the chrome just doesn't appear there.
  useEffect(() => {
    let cancelled = false;
    setSiblings(null);
    const rel = relativePath(dirname(filePath), projectPath);
    api.file
      .listDir({ projectPath, dirPath: rel })
      .then(({ entries }) => {
        if (cancelled) return;
        setSiblings(entries.filter((e) => !e.isDir && isImage(e.path)).map((e) => e.path));
      })
      .catch(() => {
        if (!cancelled) setSiblings([]);
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, projectPath]);

  const gallery = siblings != null && siblings.length > 1 ? siblings : null;
  const galleryIdx = gallery
    ? gallery.findIndex((p) => imagePathKey(p) === imagePathKey(filePath))
    : -1;

  const step = (delta: number) => {
    if (!gallery || galleryIdx < 0) return;
    const next = gallery[galleryIdx + delta];
    if (!next) return;
    replaceIdeFile(filePath, next);
  };

  // ←/→ step through the gallery. Bare arrows only: modified chords belong to
  // the shortcut system; editable targets (composer, Monaco, terminal) keep
  // their caret; open dialogs/menus (chat lightbox, confirm boxes, pickers)
  // own their arrows; and a hidden pane (wide-mode keep-alive) never steals
  // keys from the visible surface.
  useEffect(() => {
    if (!gallery || galleryIdx < 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (isEditableTarget(e.target)) return;
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      const root = rootRef.current;
      if (!root || root.offsetParent === null) return;
      e.preventDefault();
      step(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gallery, galleryIdx, filePath, replaceIdeFile]);

  const prevTitle = t("ide.editor.imagePrev");
  const nextTitle = t("ide.editor.imageNext");

  return (
    <div ref={rootRef} className="relative h-full">
      <div
        className="h-full overflow-auto bg-surface"
        style={{
          backgroundImage:
            "linear-gradient(45deg, var(--color-surface-muted) 25%, transparent 25%), linear-gradient(-45deg, var(--color-surface-muted) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, var(--color-surface-muted) 75%), linear-gradient(-45deg, transparent 75%, var(--color-surface-muted) 75%)",
          backgroundSize: "16px 16px",
          backgroundPosition: "0 0, 0 8px, 8px -8px, -8px 0",
        }}
      >
        {dataUrl === null ? (
          // Loading state.
          <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-content-subtle">
            <IconLoader2 size={12} className="animate-spin" />
            {t("ide.editor.readingImage")}
          </div>
        ) : !dataUrl ? (
          // Error / empty (refused or unreadable).
          <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
            <IconPhotoOff size={32} className="text-content-subtle" />
            <p className="text-[12px] font-medium text-content-muted">{t("ide.editor.imageLoadFailed")}</p>
            <p className="max-w-[320px] text-[11px] leading-relaxed text-content-subtle">
              {t("ide.editor.imageLoadFailedDesc")}
            </p>
          </div>
        ) : (
          <div
            className="flex min-h-full min-w-full items-center justify-center p-6"
            onClick={() => setNatural((n) => !n)}
            title={natural ? t("ide.editor.imageFitHint") : t("ide.editor.imageNaturalHint")}
          >
            <img
              src={dataUrl}
              alt={filePath}
              className={cn(
                "transition-shadow",
                natural ? "cursor-zoom-out" : "cursor-zoom-in",
                "max-h-full max-w-full object-contain shadow-lg",
              )}
              style={natural ? { maxHeight: "none", maxWidth: "none" } : undefined}
            />
          </div>
        )}
      </div>
      {/* Gallery chrome — floats over the stage, never scrolls with it. */}
      {gallery && galleryIdx >= 0 && (
        <>
          <button
            type="button"
            onClick={() => step(-1)}
            disabled={galleryIdx <= 0}
            title={prevTitle}
            aria-label={prevTitle}
            className={cn(
              "absolute left-3 top-1/2 z-10 flex h-8 w-8 -translate-y-1/2 items-center justify-center",
              "rounded-full border border-edge bg-surface/90 text-content-muted shadow-md backdrop-blur-sm",
              "transition-colors hover:bg-surface-hover hover:text-content",
              "disabled:pointer-events-none disabled:opacity-30",
            )}
          >
            <IconChevronLeft size={16} />
          </button>
          <button
            type="button"
            onClick={() => step(1)}
            disabled={galleryIdx >= gallery.length - 1}
            title={nextTitle}
            aria-label={nextTitle}
            className={cn(
              "absolute right-3 top-1/2 z-10 flex h-8 w-8 -translate-y-1/2 items-center justify-center",
              "rounded-full border border-edge bg-surface/90 text-content-muted shadow-md backdrop-blur-sm",
              "transition-colors hover:bg-surface-hover hover:text-content",
              "disabled:pointer-events-none disabled:opacity-30",
            )}
          >
            <IconChevronRight size={16} />
          </button>
          <span className="pointer-events-none absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full border border-edge bg-surface/90 px-2.5 py-0.5 text-[11px] font-medium tabular-nums text-content-muted shadow-md backdrop-blur-sm">
            {galleryIdx + 1} / {gallery.length}
          </span>
        </>
      )}
    </div>
  );
}

/* ───────────────────────── Video preview pane ───────────────────────── */

/** `<video>` player for local video files (tutorial-rendered MP4s etc.).
 *  Streams via the guarded `app-resource://` protocol — NOT a base64 data
 *  URL like images: videos are far too large to hold in the renderer, and
 *  the protocol's Range support is what makes the scrubber seekable.
 *  Chromium only decodes what it supports (MP4/H.264, WebM, Ogg; many AVI/
 *  MKV/MOV codec variants fail), so an unplayable file falls back to a
 *  notice with an "open in system player" escape hatch.
 *
 *  No dirty tracking - videos are read-only. */
function VideoPreviewPane({ filePath }: { filePath: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");

  useEffect(() => {
    setState("loading");
  }, [filePath]);

  if (state === "error") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
        <div className="flex h-16 w-16 items-center justify-center rounded-full bg-surface-muted text-content-subtle">
          <IconVideo size={28} />
        </div>
        <div className="space-y-1">
          <p className="text-[13px] font-medium text-content">{t("ide.editor.videoUnsupported")}</p>
          <p className="max-w-[360px] text-[11px] leading-relaxed text-content-subtle">
            {t("ide.editor.videoUnsupportedDesc")}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void api.shell.openFile({ path: filePath })}
          className="flex items-center gap-1.5 rounded-md border border-edge bg-surface px-3 py-1.5 text-[12px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
          title={t("ide.editor.openInSystemHint")}
        >
          {t("ide.editor.openInSystem")}
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex h-full items-center justify-center overflow-auto bg-surface p-6">
      <video
        controls
        preload="metadata"
        src={appResourceUrl(filePath)}
        onLoadedMetadata={() => setState("ready")}
        onError={() => setState("error")}
        className="max-h-full max-w-full rounded-md shadow-lg"
      />
      {state === "loading" && (
        <div className="absolute inset-0 flex items-center justify-center gap-1.5 bg-surface/80 text-[11px] text-content-subtle">
          <IconLoader2 size={12} className="animate-spin" />
          {t("ide.editor.readingVideo")}
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── Unsupported-file pane ───────────────────────── */

/** Friendly "can't preview" pane for binary file types the editor can't handle
 *  (Office docs, archives, binaries, audio, fonts). Shows the file
 *  type, a short explanation, and an "open externally" hint. Read-only, no
 *  Monaco - loading these as utf-8 would show garbled bytes. */
function UnsupportedPane({ filePath }: { filePath: string }) {
  const { t } = useI18n();
  const ext = extname(filePath).replace(/^\./, "").toUpperCase() || t("ide.editor.unknownExt");
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-surface-muted text-content-subtle">
        <IconPhotoOff size={28} />
      </div>
      <div className="space-y-1">
        <p className="text-[13px] font-medium text-content">
          {t("ide.editor.cannotPreview", { ext })}
        </p>
        <p className="max-w-[360px] text-[11px] leading-relaxed text-content-subtle">
          {t("ide.editor.unsupportedDesc")}
        </p>
      </div>
      <button
        type="button"
        onClick={() => void api.shell.openFile({ path: filePath })}
        className="flex items-center gap-1.5 rounded-md border border-edge bg-surface px-3 py-1.5 text-[12px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        title={t("ide.editor.openInSystemHint")}
      >
        {t("ide.editor.openInSystem")}
      </button>
    </div>
  );
}

/* ───────────────────────── Diff pane ───────────────────────── */

/** Toolbar → DiffPane navigation handle: step to the previous/next diff hunk
 *  (wrap-around). The pane publishes an instance into the caller's ref while
 *  its widget is alive and clears it on teardown. */
interface DiffNavHandle {
  prev: () => void;
  next: () => void;
}

/** Hunk-position snapshot for the toolbar counter: current hunk (0-based) of
 *  `count` total. */
interface DiffStats {
  index: number;
  count: number;
}

/** Side-by-side diff: `before` vs `after` (or current on-disk content when
 *  `after` is omitted). Read-only — the diff is for review, not editing.
 *
 *  Uses `keepCurrentOriginalModel` / `keepCurrentModifiedModel` and a manual
 *  onMount cleanup to avoid the "TextModel got disposed before
 *  DiffEditorWidget model got reset" error. The @monaco-editor/react library's
 *  default unmount disposes the TextModels BEFORE the DiffEditorWidget, which
 *  triggers the widget's model-change listener on an already-disposed model.
 *  By keeping the models alive past the widget's disposal, we break that race.
 *  We then dispose the models ourselves in the correct order (widget first,
 *  then models) via the onMount ref. */
export function DiffPane({
  filePath,
  before,
  after,
  navRef,
  onStats,
}: {
  filePath: string;
  before: string;
  /** Explicit modified-side content (history commits). When omitted the pane
   *  reads the working-tree file from disk. */
  after?: string;
  /** Populated with the prev/next hunk navigation handle while the widget is
   *  alive (consumed by the editor toolbar). Optional — GitDiffDialog mounts
   *  this pane without toolbar nav. */
  navRef?: RefObject<DiffNavHandle | null>;
  /** Hunk stats reported on every diff (re)computation and navigation; null
   *  on teardown so the toolbar counter resets. */
  onStats?: (stats: DiffStats | null) => void;
}) {
  const { t } = useI18n();
  const diffShowLineNumbers = useSessionStore((s) => s.diffShowLineNumbers);
  const [modified, setModified] = useState<string | null>(after ?? null);
  const theme = useMonacoTheme();
  const language = languageForExt(extname(filePath));
  // Stash the editor + monaco instances so we can dispose in the right order
  // on unmount (widget first, then models).
  const editorRef = useRef<import("monaco-editor").editor.IDiffEditor | null>(null);
  const monacoRef = useRef<typeof import("monaco-editor") | null>(null);
  // The diff's two sides are ANONYMOUS Monaco models (inmemory://model/N) —
  // kept in state so the LSP binding effect re-runs once the DiffEditor has
  // actually mounted (onMount) and whenever a file switch recreates them.
  // ALSO the disposal handle: Monaco keeps every model in a global registry
  // for the page's lifetime, and `editor.dispose()` only DETACHES the models
  // from the widget. Without an explicit `model.dispose()` every remount
  // (the loading veil unmounts the editor on each working-tree read, and
  // switching files remounts it) leaked a full pair of models — text, token
  // cache and view state. For .ts/.js files the leak is worse: the TS worker
  // mirrors every registered model into its program, so diagnostics slowed
  // down the longer the session ran.
  const [diffModels, setDiffModels] = useState<{
    original: import("monaco-editor").editor.ITextModel;
    modified: import("monaco-editor").editor.ITextModel;
  } | null>(null);
  // The models of the CURRENTLY MOUNTED widget. Kept in a ref (not the state
  // above) so the unmount cleanup can dispose exactly the pair it owns —
  // the state may already have been replaced by a newer mount's pair.
  const ownedDiffModelsRef = useRef<{
    original: import("monaco-editor").editor.ITextModel;
    modified: import("monaco-editor").editor.ITextModel;
  } | null>(null);

  // ── Scroll-position persistence (per file, mirrors EditPane's cache) ──
  // Latest-ref mirror of filePath: the stash/restore listeners below attach
  // to the widget's sub-editors in onMount and outlive file switches (the
  // widget only remounts when a working-tree read flashes the loading veil),
  // so they must resolve the file being VIEWED at event time.
  const filePathRef = useRef(filePath);
  filePathRef.current = filePath;
  // Snapshot of the INCOMING file's cached view state, taken at render time —
  // before the library's content-swap effects run (child effects precede the
  // parent's, and their setValue resets scroll, which would otherwise stash
  // the reset position over the cache entry). Every restore re-seeds the
  // cache from this snapshot first, so swap-time corruption is repaired; the
  // snapshot is replaced on the next switch/mount. Two corruption windows
  // exist: ① the library setValue's the two sides in DIFFERENT commits during
  // a live swap, and ② on a FRESH pane mount (the pane was unmounted while
  // another file was open in edit mode) the widget's init/layout events stash
  // a top-of-file position between onMount and the first restore. A "suppress
  // stash until settled" flag can't cover either (the windows span commits
  // with no stable edge); the snapshot sidesteps ordering entirely.
  const pendingRestoreRef = useRef<{
    original: editor.ICodeEditorViewState;
    modified: editor.ICodeEditorViewState;
  } | null>(null);
  // Null-initialized so the FIRST render of every pane instance also takes a
  // snapshot (a remount must repair ② — its cache entry is all it has).
  const prevFilePathRef = useRef<string | null>(null);
  if (prevFilePathRef.current !== filePath) {
    prevFilePathRef.current = filePath;
    pendingRestoreRef.current = diffViewStateCache.get(filePath) ?? null;
  }
  // Listener disposables of the CURRENT widget incarnation — replaced on
  // every onMount (remount) and disposed on unmount.
  const diffListenersRef = useRef<{ dispose(): void }[]>([]);
  // Set by the stash handler on every scroll, cleared on every successful
  // restore. The onDidUpdateDiff re-assertion only fires while this is false:
  // on a huge file the diff computation finishes long after the swap, and a
  // user scroll in that window must not be reverted by it.
  const dirtySinceRestoreRef = useRef(false);

  /** Re-apply the cached view state (both panes) for the file being viewed.
   *  Re-seeds the cache from the render-time snapshot first (repairing any
   *  reset-position stash the library's own setValue / the widget init
   *  produced during this switch or mount), then restores. Returns whether a
   *  restore actually landed on a live widget. Safe to call repeatedly —
   *  until the user scrolls again the cache holds exactly what's on screen,
   *  so re-restores are no-ops. */
  const restoreViewState = useCallback((): boolean => {
    const diffEditor = editorRef.current;
    const path = filePathRef.current;
    if (!diffEditor || !path) return false;
    const originalEditor = diffEditor.getOriginalEditor();
    const modifiedEditor = diffEditor.getModifiedEditor();
    // An incarnation mid-teardown (loading veil) still answers get*Editor()
    // but its models are gone — restoring into it is a no-op and must not
    // count as success (the caller would clear the pending snapshot).
    if (!originalEditor.getModel() || !modifiedEditor.getModel()) return false;
    const pending = pendingRestoreRef.current;
    if (pending) diffViewStateCache.set(path, pending);
    const cached = diffViewStateCache.get(path);
    if (!cached) return false;
    try {
      originalEditor.restoreViewState(cached.original);
      modifiedEditor.restoreViewState(cached.modified);
      dirtySinceRestoreRef.current = false;
      return true;
    } catch {
      // widget torn down mid-restore
      return false;
    }
  }, []);

  // Restore after every swap / mount / content change. Child effects (the
  // library's setValue) run first, so this always lands after any reset
  // stashes; onDidUpdateDiff re-asserts the position later — before the diff
  // is computed the widget's scroll sync is a flat 1:1 mapping, so the panes
  // can drift briefly until it lands. A run whose commit saw NO rendered
  // content change AND whose restore landed is a spurious re-run after the
  // swap fully settled (e.g. the diffModels state update right after a mount
  // or switch): the snapshot's job is done — clear it, or a later same-file
  // content change would restore the stale snapshot over the user's latest
  // scroll position. Mount-time runs (nothing swapped yet) and failed
  // restores (dead widget) keep it armed for the post-mount run.

  // ── Diff-hunk navigation (toolbar 上一处/下一处差异) ──
  // Current hunk index + latest-ref mirror of the stats callback (the
  // onMount scroll listeners below outlive every render).
  const changesIdxRef = useRef(0);
  const onStatsRef = useRef(onStats);
  useEffect(() => {
    onStatsRef.current = onStats;
  }, [onStats]);
  // rAF coalescing for the scroll-follow listener below (onDidScrollChange
  // fires per frame chunk; the derivation only needs to run once per frame).
  const hunkTrackRafRef = useRef(0);
  // Until this timestamp, scroll-derived hunk tracking is suppressed. Set by
  // goToChange: revealLinesInCenter cannot center a hunk near the end of the
  // file (scrollBeyondLastLine:false clamps at max scroll), so the scroll
  // events it fires would recompute a PREVIOUS hunk and snap the counter
  // back. During the window the counter keeps the clicked position; the
  // user's next real scroll resumes scroll-following.
  const navSuppressUntilRef = useRef(0);

  /** Derive the "current" hunk from the modified pane's scroll position: the
   *  LAST hunk whose first line sits at/above the viewport midline. Syncs
   *  changesIdxRef + reports stats only on change, so scrolling within a
   *  hunk never re-renders the toolbar. No-ops while the nav-suppress window
   *  (navSuppressUntilRef) is open and on zero-hunk diffs. */
  const trackCurrentHunk = useCallback(() => {
    const diffEditor = editorRef.current;
    if (!diffEditor) return;
    if (Date.now() < navSuppressUntilRef.current) return;
    let changes: editor.ILineChange[] | null = null;
    try {
      changes = diffEditor.getLineChanges();
    } catch {
      return; // widget torn down mid file-switch
    }
    const count = changes?.length ?? 0;
    if (count === 0) return;
    const modifiedEditor = diffEditor.getModifiedEditor();
    // Midline reference: a hunk counts as "reached" once its first line is
    // at/above it — the same spot revealLinesInCenter parks a hunk at, so a
    // nav click and the scroll events it triggers agree on the index (+2px
    // epsilon for the centered line's sub-pixel placement).
    const refY = modifiedEditor.getScrollTop() + modifiedEditor.getLayoutInfo().height / 2 + 2;
    let idx = -1;
    for (let i = 0; i < count; i++) {
      const change = changes![i];
      // Pure deletions carry an empty modified range — clamp to line 1 like
      // goToChange so their top stays computable.
      const line = Math.max(change.modifiedStartLineNumber, 1);
      if (modifiedEditor.getTopForLineNumber(line) <= refY) idx = i;
    }
    if (idx >= 0 && idx !== changesIdxRef.current) {
      changesIdxRef.current = idx;
      onStatsRef.current?.({ index: idx, count });
    }
  }, []);

  /** Reveal hunk `idx` (wrap-around) in the modified pane, park the cursor at
   *  its first line, and report the new position. No-ops while the widget is
   *  mid-swap (loading veil tears it down) or when the diff has no hunks. */
  const goToChange = useCallback(
    (idx: number) => {
      const diffEditor = editorRef.current;
      if (!diffEditor) return;
      let changes: editor.ILineChange[] | null = null;
      try {
        changes = diffEditor.getLineChanges();
      } catch {
        return; // widget torn down mid file-switch
      }
      const count = changes?.length ?? 0;
      if (count === 0) return;
      const wrapped = ((idx % count) + count) % count;
      const change = changes![wrapped];
      if (!change) return;
      changesIdxRef.current = wrapped;
      navSuppressUntilRef.current = Date.now() + 250;
      // A pure deletion carries an empty modified range (end < start) — clamp
      // to the line after the deletion point so the reveal still lands there.
      const start = Math.max(change.modifiedStartLineNumber, 1);
      const end = Math.max(change.modifiedEndLineNumber, start);
      const modifiedEditor = diffEditor.getModifiedEditor();
      modifiedEditor.revealLinesInCenter(start, end);
      modifiedEditor.setPosition({ lineNumber: start, column: 1 });
      onStatsRef.current?.({ index: wrapped, count });
    },
    [],
  );

  // Publish the toolbar nav handle for this pane incarnation; on teardown
  // clear it and the toolbar counter.
  useEffect(() => {
    if (!navRef) return;
    navRef.current = {
      prev: () => goToChange(changesIdxRef.current - 1),
      next: () => goToChange(changesIdxRef.current + 1),
    };
    return () => {
      navRef.current = null;
      onStatsRef.current?.(null);
    };
  }, [navRef, goToChange]);

  const prevSwapContentRef = useRef<{
    filePath: string;
    before: string;
    modified: string | null;
  } | null>(null);
  useEffect(() => {
    const prev = prevSwapContentRef.current;
    const swapped =
      prev === null ||
      prev.filePath !== filePath ||
      prev.before !== before ||
      prev.modified !== modified;
    prevSwapContentRef.current = { filePath, before, modified };
    const restored = restoreViewState();
    if (!swapped && restored) pendingRestoreRef.current = null;
  }, [filePath, before, modified, diffModels, restoreViewState]);

  useEffect(() => {
    // History pair: both sides are already known — don't touch the disk.
    if (after != null) {
      setModified(after);
      return;
    }
    let cancelled = false;
    setModified(null);
    api.file
      .readFile({ filePath })
      .then(({ content }) => {
        if (!cancelled) setModified(content);
      })
      .catch(() => {
        if (!cancelled) setModified("");
      });
    return () => {
      cancelled = true;
    };
  }, [filePath, after]);

  // LSP navigation in the diff view (F12 / Ctrl+F12 / Shift+F12 / hover /
  // references peek): ① bind the anonymous models to the real file so
  // requests resolve to a file:// URI the server knows; ② didOpen the file
  // on the server (lazily starts it; the diff may be the FIRST editor
  // surface the user opens — e.g. 审查 on a turn-files card — before
  // EditPane has ever run). The workspace follows the providers' own routing
  // (selectActiveEnvPath, worktree-aware) so the doc and the queries land on
  // the same server. History diffs (`after != null`) query against the
  // on-disk file, so positions in heavily changed regions are approximate —
  // the same trade-off as any diff review surface; unchanged code navigates
  // exactly.
  useEffect(() => {
    if (!diffModels) return;
    bindModelToPath(diffModels.original, filePath);
    bindModelToPath(diffModels.modified, filePath);
    const envPath = selectActiveEnvPath(useSessionStore.getState());
    if (envPath) void openLspDocument(envPath, filePath, language);
    return () => {
      unbindModel(diffModels.original);
      unbindModel(diffModels.modified);
      if (envPath) void closeLspDocument(envPath, filePath);
    };
  }, [diffModels, filePath, language]);

  // On unmount: dispose this incarnation's listeners, then the widget FIRST,
  // then the models. This is the reverse of what the library does by default,
  // and avoids the listener race. (The view-state cache was already stashed
  // eagerly on every scroll — nothing to save here.)
  useEffect(() => {
    return () => {
      if (hunkTrackRafRef.current) {
        cancelAnimationFrame(hunkTrackRafRef.current);
        hunkTrackRafRef.current = 0;
      }
      diffListenersRef.current.forEach((d) => d.dispose());
      diffListenersRef.current = [];
      const editor = editorRef.current;
      const monaco = monacoRef.current;
      if (editor && monaco) {
        // Dispose the diff editor widget before touching its models so no
        // model-change listener fires on a disposed model.
        try {
          editor.dispose();
        } catch {
          // already disposed — ignore
        }
      }
      editorRef.current = null;
      monacoRef.current = null;
      // And then the MODELS. `keepCurrentOriginalModel` /
      // `keepCurrentModifiedModel` tell the library not to dispose them, and
      // the widget's own dispose only detaches them — Monaco's global model
      // registry would keep every pair alive for the page's lifetime.
      const owned = ownedDiffModelsRef.current;
      ownedDiffModelsRef.current = null;
      if (owned) {
        for (const model of [owned.original, owned.modified]) {
          try {
            if (!model.isDisposed()) model.dispose();
          } catch {
            // already disposed — ignore
          }
        }
      }
    };
  }, []);

  if (modified === null) {
    return (
      <div className="flex h-full items-center justify-center gap-1.5 text-[11px] text-content-subtle">
        <IconLoader2 size={12} className="animate-spin" />
        {t("ide.editor.readingDiff")}
      </div>
    );
  }

  return (
    <div className="relative h-full">
      <DiffEditor
        height="100%"
        language={language}
        original={before}
        modified={modified}
        theme={theme}
        // Prevent the library from disposing models on unmount — we handle it
        // ourselves (widget first) to avoid the dispose-order race.
        keepCurrentOriginalModel
        keepCurrentModifiedModel
        loading={<div className="text-[11px] text-content-subtle">{t("ide.editor.loadingDiff")}</div>}
        onMount={(editor, monaco) => {
          editorRef.current = editor;
          monacoRef.current = monaco;
          // Register the navigation providers for this language (idempotent)
          // and hand this mount's models to the LSP binding effect above.
          ensureLspProviders(monaco, language);
          const originalModel = editor.getOriginalEditor().getModel();
          const modifiedModel = editor.getModifiedEditor().getModel();
          if (originalModel && modifiedModel) {
            // Ownership for the unmount cleanup: this pair is disposed there
            // (the library is told to keep them, so nobody else would).
            ownedDiffModelsRef.current = {
              original: originalModel,
              modified: modifiedModel,
            };
            setDiffModels({ original: originalModel, modified: modifiedModel });
          }
          // Re-wire the scroll persistence listeners to THIS widget
          // incarnation (the previous incarnation's disposables are dead
          // after its unmount). Stashes are unconditional — the restore path
          // repairs any reset-position stash the widget init and the
          // library's own setValue produce during a switch or mount (see
          // pendingRestoreRef).
          diffListenersRef.current.forEach((d) => d.dispose());
          const stashViewState = () => {
            const path = filePathRef.current;
            const originalVs = editor.getOriginalEditor().saveViewState();
            const modifiedVs = editor.getModifiedEditor().saveViewState();
            dirtySinceRestoreRef.current = true;
            if (path && originalVs && modifiedVs) {
              diffViewStateCache.set(path, { original: originalVs, modified: modifiedVs });
            }
          };
          diffListenersRef.current = [
            editor.getOriginalEditor().onDidScrollChange(stashViewState),
            editor.getModifiedEditor().onDidScrollChange(stashViewState),
            // Scroll-follow for the toolbar counter: derive the current hunk
            // from the modified pane's scroll position (rAF-throttled; only
            // reports on hunk change). Keeps the "n/m" readout truthful while
            // the user drags the scrollbar instead of stepping with the
            // arrows. trackCurrentHunk resolves the widget through refs, so
            // this listener survives file swaps for the widget's lifetime.
            editor.getModifiedEditor().onDidScrollChange(() => {
              if (hunkTrackRafRef.current) return;
              hunkTrackRafRef.current = requestAnimationFrame(() => {
                hunkTrackRafRef.current = 0;
                trackCurrentHunk();
              });
            }),
            // Re-assert the cached position once diffs are (re)computed: the
            // post-swap restore can land before the diff exists, while the
            // widget's two panes still scroll 1:1. Skipped when the user has
            // scrolled since the last restore — never revert their scroll.
            // Also reports hunk stats for the toolbar's prev/next-change nav
            // (computation completion is the point where getLineChanges()
            // becomes valid); the index resets with each recompute.
            editor.onDidUpdateDiff(() => {
              if (!dirtySinceRestoreRef.current) restoreViewState();
              let changes: editor.ILineChange[] | null = null;
              try {
                changes = editor.getLineChanges();
              } catch {
                changes = null;
              }
              changesIdxRef.current = 0;
              onStatsRef.current?.({ index: 0, count: changes?.length ?? 0 });
            }),
          ];
        }}
        options={{
          readOnly: true,
          renderSideBySide: true,
          // Center column is often <900px (chat | editor split). Monaco's default
          // then collapses side-by-side into inline mode, which paints TWO line-
          // number gutters (original | modified) on a single pane — looks like a
          // duplicated 行号栏. Keep true side-by-side regardless of width.
          useInlineViewWhenSpaceIsLimited: false,
          minimap: { enabled: false },
          fontSize: 12,
          scrollBeyondLastLine: false,
          automaticLayout: true,
          // Slim gutters: no breakpoint glyph column, tighter line-number width.
          glyphMargin: false,
          folding: false,
          lineNumbers: diffShowLineNumbers ? "on" : "off",
          lineDecorationsWidth: diffShowLineNumbers ? 8 : 0,
          lineNumbersMinChars: diffShowLineNumbers ? 3 : 1,
          scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
        }}
      />
      {/* LSP goto activity pill — bottom-center, non-blocking, same as the
          edit pane: a diff-pane F12 can take seconds on a cold server, and
          cross-file jumps hand off to the store, so the query needs visible
          feedback. */}
      <GotoActivityPill />
    </div>
  );
}

/* ───────────────────────── hooks & helpers ───────────────────────── */

/** Look up the active session's turn-files entry for `filePath`. Returns
 *  undefined if the file wasn't touched in the latest turn (no diff). */
function useTurnFileFor(filePath: string): TurnFileEntry | undefined {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const turnFiles = useSessionStore((s) =>
    activeSessionId ? s.turnFilesBySession[activeSessionId] : undefined,
  );
  if (!turnFiles) return undefined;
  return turnFiles.find((f) => f.filePath === filePath);
}

/** Look up the active project's git-diff pair for `filePath`.
 *  Returns undefined if the Git panel hasn't stashed a diff for this file. */
function useGitDiffPair(
  filePath: string,
): { before: string; after?: string } | undefined {
  const pid = useSessionStore((s) => s.activeProjectId);
  const projMap = useSessionStore((s) =>
    pid ? s.gitDiffByProject[pid] : undefined,
  );
  return projMap?.[filePath];
}

/** Tracks the effective Monaco theme by watching the `.dark` class on <html>
 *  and layering the user's editor color-scheme choice (Settings → 外观) on
 *  top: dark mode renders the user's dark scheme, light mode their light one
 *  (defaults "mcode-dark" / "mcode-light"). Monaco can't react to CSS, so we
 *  explicitly switch its theme when the app theme flips.
 *
 *  The switch is deferred ~150ms after the class change so it lands as the
 *  CSS theme transition (styles.css .theme-transition, 180ms) finishes —
 *  flipping instantly would flash the old palette's editor while the chrome
 *  is still fading. The MutationObserver fires on every class change (the
 *  transition flag class too), so the timeout is re-armed each time; the
 *  final arm lands after the flip settles, which is exactly what we want. */
export function useMonacoTheme(): string {
  const [dark, setDark] = useState(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : true,
  );
  useEffect(() => {
    const el = document.documentElement;
    let timer: number | undefined;
    const observer = new MutationObserver(() => {
      const isDark = el.classList.contains("dark");
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setDark(isDark), 150);
    });
    observer.observe(el, { attributes: true, attributeFilter: ["class"] });
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, []);
  const darkScheme = useSessionStore((s) => s.editorTheme.dark);
  const lightScheme = useSessionStore((s) => s.editorTheme.light);
  return dark ? darkScheme : lightScheme;
}

/** True for `.md` / `.markdown` files - gates the preview/edit toolbar toggle
 *  and the preview render branch. */
function isMarkdown(filePath: string): boolean {
  const ext = extname(filePath);
  return ext === ".md" || ext === ".markdown";
}

/** True for image files the editor previews as a data-URL `<img>` (loaded via
 *  `file:readBinary`; works under the production CSP's `img-src 'self' data:`).
 *  SVG is text but also renders as an image, so it's included. */
function isImage(filePath: string): boolean {
  switch (extname(filePath)) {
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".gif":
    case ".bmp":
    case ".ico":
    case ".webp":
    case ".svg":
    case ".tif":
    case ".tiff":
    case ".avif":
      return true;
    default:
      return false;
  }
}

/** True for video files the editor plays via the guarded `app-resource://`
 *  streaming protocol. Container/codec coverage follows Chromium's decoder
 *  set — MP4/WebM play everywhere; AVI/MKV/MOV depend on the codecs inside,
 *  and failures surface as the pane's "open in system player" fallback
 *  rather than a crash. Mirrors `isVideoPath` in sessionStore.ts (first-open
 *  preview default) — keep the lists in sync. */
function isVideo(filePath: string): boolean {
  switch (extname(filePath)) {
    case ".mp4":
    case ".m4v":
    case ".webm":
    case ".mov":
    case ".mkv":
    case ".ogv":
    case ".avi":
      return true;
    default:
      return false;
  }
}

/** True for PDF files the editor renders with pdf.js (PdfPreviewPane, lazy
 *  chunk). Mirrors `isPdfPath` in sessionStore.ts (first-open preview
 *  default) — keep the lists in sync. */
function isPdf(filePath: string): boolean {
  return extname(filePath) === ".pdf";
}

/** True for HTML files that can be previewed in the embedded browser. */
function isHtml(filePath: string): boolean {
  const ext = extname(filePath);
  return ext === ".html" || ext === ".htm";
}

/** True for binary file types the editor can neither edit (Monaco is text-only)
 *  nor meaningfully preview (no built-in renderer). These get a friendly
 *  "can't preview" pane instead of garbled Monaco content. Covers Office docs,
 *  archives, binaries, audio, and databases. */
function isUnsupported(filePath: string): boolean {
  switch (extname(filePath)) {
    // Office documents
    case ".doc":
    case ".docx":
    case ".rtf":
    case ".xls":
    case ".xlsx":
    case ".ppt":
    case ".pptx":
    case ".odt":
    case ".ods":
    case ".odp":
    // Archives
    case ".zip":
    case ".gz":
    case ".tar":
    case ".tgz":
    case ".rar":
    case ".7z":
    case ".bz2":
    case ".xz":
    // Binaries / compiled
    case ".exe":
    case ".dll":
    case ".so":
    case ".dylib":
    case ".bin":
    case ".class":
    case ".jar":
    case ".wasm":
    // Audio (video containers are handled by isVideo above)
    case ".mp3":
    case ".ogg":
    case ".flac":
    case ".wav":
    case ".m4a":
    // Databases
    case ".db":
    case ".sqlite":
    case ".sqlite3":
    // Fonts
    case ".woff":
    case ".woff2":
    case ".ttf":
    case ".otf":
    case ".eot":
      return true;
    default:
      return false;
  }
}

/** Map a file extension to a Monaco language id. Covers the common cases;
 *  unknown extensions fall back to plaintext (Monaco's default). */
export function languageForExt(ext: string): string {
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "typescript";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascript";
    case ".json":
      return "json";
    case ".md":
    case ".markdown":
      return "markdown";
    case ".css":
      return "css";
    case ".scss":
      return "scss";
    case ".less":
      return "less";
    case ".html":
    case ".htm":
      return "html";
    case ".xml":
    case ".svg":
      return "xml";
    case ".py":
      return "python";
    case ".rb":
      return "ruby";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".java":
      return "java";
    case ".kt":
      return "kotlin";
    case ".swift":
      return "swift";
    case ".c":
    case ".h":
      return "c";
    case ".cpp":
    case ".cc":
    case ".cxx":
    case ".hpp":
      return "cpp";
    case ".cs":
      return "csharp";
    case ".php":
      return "php";
    case ".sh":
    case ".bash":
    case ".zsh":
      return "shell";
    case ".yml":
    case ".yaml":
      return "yaml";
    case ".toml":
      return "ini";
    case ".ini":
    case ".cfg":
    case ".conf":
      return "ini";
    case ".sql":
      return "sql";
    case ".dockerfile":
      return "dockerfile";
    case ".vue":
      return "html";
    default:
      return "plaintext";
  }
}
