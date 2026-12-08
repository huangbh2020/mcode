import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import { joinPath } from "@renderer/lib/path.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { Dialog, MiddleEllipsis } from "@renderer/components/ui/index.js";
import {
  IconX,
  IconColumns3,
  IconSquare,
  IconMaximize,
  IconMinimize,
  IconLoader2,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconArrowsMinimize,
  IconArrowsMaximize,
} from "@renderer/lib/icons.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { DiffPane, type DiffNavHandle, type DiffStats } from "./FileEditor.js";
import {
  openGitFileInDialog,
  partitionGitFiles,
  splitDirAndName,
  StatusCodeIcon,
} from "./git/helpers.js";
import type { GitFileStatus, GitStatusResult } from "@contracts/ipc";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";

/**
 * Git diff dialog - the "dialog" open-mode for viewing git file diffs.
 *
 * A floating modal that hosts one or more read-only Monaco diff tabs. Each tab
 * is a full-file `{ before, after? }` snapshot loaded from git blobs.
 */
export function GitDiffDialog() {
  const { t } = useI18n();
  const open = useSessionStore((s) => s.gitDiffDialogOpen);
  const tabs = useSessionStore((s) => s.gitDiffDialogTabs);
  const activeId = useSessionStore((s) => s.gitDiffDialogActiveId);
  const viewMode = useSessionStore((s) => s.gitDiffDialogViewMode);
  const setOpen = useSessionStore((s) => s.setGitDiffDialogOpen);
  const closeTab = useSessionStore((s) => s.closeGitDiffDialogTab);
  const setActive = useSessionStore((s) => s.setGitDiffDialogActive);
  const setViewMode = useSessionStore((s) => s.setGitDiffDialogViewMode);

  const activeTab = tabs.find((t) => t.id === activeId) ?? tabs[0] ?? null;
  const isTabsMode = viewMode === "tabs";
  const sidebarRepoPath = activeTab?.repoPath ?? tabs[0]?.repoPath ?? null;

  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [hideUnchanged, setHideUnchanged] = useState(false);
  const navRef = useRef<DiffNavHandle | null>(null);
  const [hunkStats, setHunkStats] = useState<DiffStats | null>(null);

  const dialogVisible = open && tabs.length > 0;
  useSuppressBrowserView(dialogVisible);

  const repoChangeVersion = useSessionStore((s) =>
    sidebarRepoPath ? (s.gitChangeVersionByRepo[sidebarRepoPath] ?? 0) : 0,
  );

  const refreshStatus = useCallback(async (repoPath: string) => {
    setStatusLoading(true);
    try {
      const { status: next } = await api.git.status({ repoPath });
      setStatus(next);
    } catch {
      setStatus(null);
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !sidebarRepoPath) {
      setStatus(null);
      return;
    }
    void refreshStatus(sidebarRepoPath);
  }, [open, sidebarRepoPath, repoChangeVersion, refreshStatus]);

  const { conflicted, staged, unstaged } = useMemo(
    () => partitionGitFiles(status?.files ?? []),
    [status],
  );

  /** Open (or activate) a working-tree file's full-blob diff from the sidebar. */
  const openWorkingFile = useCallback(
    async (file: GitFileStatus, stagedSide: boolean) => {
      if (!sidebarRepoPath) return;
      const absPath = joinPath(sidebarRepoPath, file.path);
      const tabId = `${absPath}::${stagedSide ? "staged" : "work"}`;
      const existing = useSessionStore.getState().gitDiffDialogTabs.find((x) => x.id === tabId);
      if (existing) {
        setActive(tabId);
        return;
      }
      await openGitFileInDialog(sidebarRepoPath, file.path, stagedSide);
    },
    [sidebarRepoPath, setActive],
  );

  const hasHunks = (hunkStats?.count ?? 0) > 0;

  return (
    <Dialog.Root open={open && tabs.length > 0} onOpenChange={(o) => setOpen(o)}>
      <Dialog.Portal>
        <Dialog.Backdrop />
        <Dialog.Popup
          className={cn(
            "flex flex-col bg-surface-muted p-0",
            fullscreen
              ? "left-0 top-10 h-[calc(100vh-2.5rem)] w-screen max-w-none translate-x-0 translate-y-0 rounded-none"
              : "h-[85vh] max-h-[900px] w-[90vw] max-w-[1400px]",
          )}
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between border-b border-edge px-4 py-2.5">
            <div className="flex items-center gap-2">
              <Dialog.Title className="text-sm font-semibold text-content">
                {t("ide.diff.title")}
              </Dialog.Title>
              <button
                type="button"
                onClick={() => setViewMode(isTabsMode ? "single" : "tabs")}
                title={isTabsMode ? t("ide.diff.switchToSingle") : t("ide.diff.switchToTabs")}
                aria-label={isTabsMode ? t("ide.diff.switchToSingle") : t("ide.diff.switchToTabs")}
                className="flex items-center justify-center rounded p-1 text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
              >
                {isTabsMode ? <IconSquare size={15} /> : <IconColumns3 size={15} />}
              </button>
              <button
                type="button"
                onClick={() => setHideUnchanged((v) => !v)}
                title={hideUnchanged ? t("ide.git.showUnchanged") : t("ide.git.hideUnchanged")}
                className={cn(
                  "flex items-center justify-center rounded p-1 transition-colors",
                  hideUnchanged
                    ? "bg-accent/15 text-accent"
                    : "text-content-subtle hover:bg-surface-hover hover:text-content",
                )}
              >
                {hideUnchanged ? <IconArrowsMaximize size={15} /> : <IconArrowsMinimize size={15} />}
              </button>
              {hasHunks && (
                <div className="flex items-center gap-0.5 rounded border border-edge bg-surface px-1 py-0.5">
                  <button
                    type="button"
                    onClick={() => navRef.current?.prev()}
                    title={t("ide.editor.diffPrev")}
                    className="flex h-4 w-4 items-center justify-center rounded text-content-muted hover:bg-surface-hover hover:text-content"
                  >
                    <IconChevronUp size={12} />
                  </button>
                  <span className="px-1 font-mono text-[10px] tabular-nums text-content-subtle">
                    {(hunkStats?.index ?? 0) + 1}/{hunkStats?.count ?? 0}
                  </span>
                  <button
                    type="button"
                    onClick={() => navRef.current?.next()}
                    title={t("ide.editor.diffNext")}
                    className="flex h-4 w-4 items-center justify-center rounded text-content-muted hover:bg-surface-hover hover:text-content"
                  >
                    <IconChevronDown size={12} />
                  </button>
                </div>
              )}
              <button
                type="button"
                onClick={() => setFullscreen((v) => !v)}
                title={fullscreen ? t("ide.diff.exitFullscreen") : t("ide.diff.fullscreen")}
                aria-label={fullscreen ? t("ide.diff.exitFullscreen") : t("ide.diff.fullscreen")}
                className="flex items-center justify-center rounded p-1 text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
              >
                {fullscreen ? <IconMinimize size={15} /> : <IconMaximize size={15} />}
              </button>
            </div>
            <Dialog.Close className="hover:bg-surface-hover" />
          </div>

          {/* Body */}
          <div className="flex min-h-0 flex-1">
            <div className="flex w-[240px] shrink-0 flex-col overflow-y-auto border-r border-edge bg-surface/50 py-1.5">
              {!sidebarRepoPath ? (
                <div className="px-2.5 py-2 text-[11px] text-content-subtle">{t("ide.diff.noRepo")}</div>
              ) : statusLoading && !status ? (
                <div className="flex items-center gap-1.5 px-2.5 py-2 text-[11px] text-content-subtle">
                  <IconLoader2 size={12} className="animate-spin" />
                  {t("ide.git.readingStatus")}
                </div>
              ) : conflicted.length === 0 && staged.length === 0 && unstaged.length === 0 ? (
                <div className="px-2.5 py-2 text-[11px] text-content-subtle">
                  {activeTab?.source === "history"
                    ? t("ide.diff.cleanHistory")
                    : t("ide.git.workingTreeClean")}
                </div>
              ) : (
                <>
                  {conflicted.length > 0 && (
                    <SidebarFileGroup
                      labelKey="ide.git.conflicts"
                      files={conflicted}
                      staged={false}
                      activeTabId={activeTab?.id ?? null}
                      repoPath={sidebarRepoPath}
                      onSelect={(f) => void openWorkingFile(f, false)}
                    />
                  )}
                  {staged.length > 0 && (
                    <SidebarFileGroup
                      labelKey="ide.git.staged"
                      files={staged}
                      staged
                      activeTabId={activeTab?.id ?? null}
                      repoPath={sidebarRepoPath}
                      onSelect={(f) => void openWorkingFile(f, true)}
                    />
                  )}
                  {unstaged.length > 0 && (
                    <SidebarFileGroup
                      labelKey="ide.git.changes"
                      files={unstaged}
                      staged={false}
                      activeTabId={activeTab?.id ?? null}
                      repoPath={sidebarRepoPath}
                      onSelect={(f) => void openWorkingFile(f, false)}
                    />
                  )}
                </>
              )}
            </div>

            <div className="flex min-w-0 flex-1 flex-col">
              {isTabsMode && (
                <div className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-edge bg-surface/40 px-2 pt-1.5">
                  {tabs.map((tab) => {
                    const isActive = tab.id === (activeTab?.id ?? activeId);
                    return (
                      <div
                        key={tab.id}
                        role="tab"
                        aria-selected={isActive}
                        onClick={() => setActive(tab.id)}
                        className={cn(
                          "group flex max-w-[220px] min-w-0 shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-t-md border-b-2 px-2.5 py-1.5 text-[11px] transition-colors",
                          isActive
                            ? "border-accent bg-surface text-content"
                            : "border-transparent text-content-muted hover:bg-surface-muted/50 hover:text-content",
                        )}
                        title={tab.filePath}
                      >
                        <MiddleEllipsis text={tab.title} className="flex-initial font-mono" />
                        {tab.source === "working" && tab.staged ? (
                          <span className="shrink-0 font-mono text-content-subtle">
                            {t("ide.diff.stagedBadge")}
                          </span>
                        ) : null}
                        <button
                          type="button"
                          aria-label={t("ide.diff.closeTabAria")}
                          onClick={(e) => {
                            e.stopPropagation();
                            closeTab(tab.id);
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className={cn(
                            "ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-opacity hover:bg-surface-hover hover:text-content",
                            isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100",
                          )}
                        >
                          <IconX size={11} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <div className="min-h-0 flex-1">
                {activeTab ? (
                  <DiffPane
                    key={activeTab.id}
                    filePath={activeTab.filePath}
                    before={activeTab.before}
                    after={activeTab.after}
                    navRef={navRef}
                    onStats={setHunkStats}
                    hideUnchangedRegions={hideUnchanged}
                  />
                ) : (
                  <div className="flex h-full items-center justify-center text-[11px] text-content-subtle">
                    {t("ide.diff.noDiff")}
                  </div>
                )}
              </div>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/* ───────────────────────── left sidebar groups ───────────────────────── */

function SidebarFileGroup({
  labelKey,
  files,
  staged,
  activeTabId,
  repoPath,
  onSelect,
}: {
  labelKey: MessageId;
  files: GitFileStatus[];
  staged: boolean;
  activeTabId: string | null;
  repoPath: string;
  onSelect: (file: GitFileStatus) => void;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  return (
    <div className="mb-1">
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="flex w-full items-center gap-1 px-2.5 py-1 text-[10px] font-medium uppercase tracking-wide text-content-subtle"
      >
        {collapsed ? <IconChevronRight size={10} /> : <IconChevronDown size={10} />}
        {t(labelKey)} ({files.length})
      </button>
      {!collapsed && (
        <div>
          {files.map((f) => {
            const absPath = joinPath(repoPath, f.path);
            const tabId = `${absPath}::${staged ? "staged" : "work"}`;
            const isActive = activeTabId === tabId;
            const code =
              f.index === "unmerged" || f.workingTree === "unmerged"
                ? "unmerged"
                : staged
                  ? f.index
                  : f.workingTree;
            return (
              <SidebarFileItem
                key={`${staged ? "s" : "u"}:${f.path}`}
                file={f}
                code={code}
                isActive={isActive}
                onSelect={() => onSelect(f)}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

function SidebarFileItem({
  file,
  code,
  isActive,
  onSelect,
}: {
  file: GitFileStatus;
  code: GitFileStatus["index"];
  isActive: boolean;
  onSelect: () => void;
}) {
  const { name, dir } = splitDirAndName(file.path);
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      title={file.path}
      className={cn(
        "group relative flex cursor-pointer select-none items-center gap-1.5 px-2.5 py-1.5 text-[11px] transition-colors",
        isActive
          ? "bg-surface-hover text-content"
          : "text-content-muted hover:bg-surface-hover/50 hover:text-content",
      )}
    >
      {isActive && (
        <span className="absolute left-0 top-1/2 h-4 w-0.5 -translate-y-1/2 rounded-full bg-accent" />
      )}
      <StatusCodeIcon code={code} />
      <FileTypeIcon path={file.path} size={15} />
      <div className="flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden font-mono">
        <MiddleEllipsis text={name} className="shrink-0 max-w-[65%]" />
        {dir && (
          <span className="min-w-0 flex-1 truncate text-[10px] text-content-subtle opacity-75">
            {dir}
          </span>
        )}
      </div>
    </div>
  );
}
