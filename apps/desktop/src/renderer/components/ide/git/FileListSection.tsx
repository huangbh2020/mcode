import { memo, useMemo, useState, type ReactNode } from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { cn } from "@renderer/lib/cn.js";
import { joinPath, basename } from "@renderer/lib/path.js";
import type { GitFileStatus } from "@contracts/ipc";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { openFileInBotRightPanel } from "@renderer/lib/activeFilesWorkspace.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { MiddleEllipsis } from "@renderer/components/ui/middle-ellipsis.js";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconEye,
  IconFolder,
  IconFolderOpen,
  IconGitCommit,
  IconList,
  IconListTree,
  IconMinus,
  IconPlus,
  IconSearch,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import {
  buildGitFileTree,
  openGitFileInDialog,
  openGitFileInMainEditor,
  splitDirAndName,
  StatusCodeIcon,
  type GitFileTreeDirNode,
  type GitFileTreeNode,
} from "./helpers.js";
import type { GitFileViewMode } from "./types.js";

const FILE_VIEW_MODE_KEY = "mcode.git.fileViewMode";
const MAX_VISIBLE_GIT_FILES = 100;

function readViewMode(): GitFileViewMode {
  try {
    const saved = localStorage.getItem(FILE_VIEW_MODE_KEY);
    if (saved === "tree" || saved === "list") return saved;
  } catch {
    /* ignore */
  }
  return "list";
}

export interface FileListSectionProps {
  repoPath: string;
  repoName: string;
  conflicted: GitFileStatus[];
  staged: GitFileStatus[];
  unstaged: GitFileStatus[];
  busy: boolean;
  /** Whether the parent GitPanel is currently rendering the split inline diff stage. */
  splitPreview: boolean;
  onStagePaths: (paths: string[]) => void;
  onUnstagePaths: (paths: string[]) => void;
  onRequestDiscard: (paths: string[]) => void;
}

export const FileListSection = memo(function FileListSection({
  repoPath,
  repoName,
  conflicted,
  staged,
  unstaged,
  busy,
  splitPreview,
  onStagePaths,
  onUnstagePaths,
  onRequestDiscard,
}: FileListSectionProps) {
  const { t } = useI18n();
  const [filterQuery, setFilterQuery] = useState("");
  const [viewMode, setViewMode] = useState<GitFileViewMode>(readViewMode);

  const toggleViewMode = (next: GitFileViewMode) => {
    setViewMode(next);
    try {
      localStorage.setItem(FILE_VIEW_MODE_KEY, next);
    } catch {
      /* ignore */
    }
  };

  const totalCount = conflicted.length + staged.length + unstaged.length;
  const q = filterQuery.trim().toLowerCase();

  const filteredConflicted = useMemo(
    () => (q ? conflicted.filter((f) => f.path.toLowerCase().includes(q)) : conflicted),
    [conflicted, q],
  );
  const filteredStaged = useMemo(
    () => (q ? staged.filter((f) => f.path.toLowerCase().includes(q)) : staged),
    [staged, q],
  );
  const filteredUnstaged = useMemo(
    () => (q ? unstaged.filter((f) => f.path.toLowerCase().includes(q)) : unstaged),
    [unstaged, q],
  );

  const filteredTotal =
    filteredConflicted.length + filteredStaged.length + filteredUnstaged.length;

  return (
    <div>
      {/* Filter input + List/Tree view switch */}
      {totalCount > 0 && (
        <div className="mb-2 flex items-center gap-1">
          <div className="relative flex min-w-0 flex-1 items-center">
            <IconSearch
              size={11}
              className="pointer-events-none absolute left-2 text-content-subtle"
            />
            <input
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder={t("ide.git.filterFilesPlaceholder")}
              className="w-full rounded border border-edge bg-surface py-0.5 pl-6 pr-5 [font-size:var(--rp-fs-xxs)] text-content outline-none placeholder:text-content-subtle focus:border-accent"
            />
            {filterQuery && (
              <button
                type="button"
                onClick={() => setFilterQuery("")}
                title={t("ide.git.clearFilter")}
                className="absolute right-1 flex h-4 w-4 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content"
              >
                <IconX size={10} />
              </button>
            )}
          </div>
          <div className="flex shrink-0 items-center rounded border border-edge bg-surface p-0.5">
            <button
              type="button"
              onClick={() => toggleViewMode("list")}
              title={t("ide.git.viewModeList")}
              className={cn(
                "flex h-5 w-5 items-center justify-center rounded transition-colors",
                viewMode === "list"
                  ? "bg-accent/15 text-accent"
                  : "text-content-subtle hover:text-content",
              )}
            >
              <IconList size={11} />
            </button>
            <button
              type="button"
              onClick={() => toggleViewMode("tree")}
              title={t("ide.git.viewModeTree")}
              className={cn(
                "flex h-5 w-5 items-center justify-center rounded transition-colors",
                viewMode === "tree"
                  ? "bg-accent/15 text-accent"
                  : "text-content-subtle hover:text-content",
              )}
            >
              <IconListTree size={11} />
            </button>
          </div>
        </div>
      )}

      {q && filteredTotal === 0 ? (
        <div className="py-3 text-center [font-size:var(--right-panel-font-size)] text-content-subtle">
          {t("ide.git.noFilteredMatch")}
        </div>
      ) : (
        <div className="space-y-2">
          {/* 1. Merge conflicts (always pinned at top when present) */}
          {filteredConflicted.length > 0 && (
            <FileGroup
              labelKey="ide.git.conflicts"
              accentTone="danger"
              files={filteredConflicted}
              repoPath={repoPath}
              repoName={repoName}
              viewMode={viewMode}
              splitPreview={splitPreview}
              busy={busy}
              isConflictGroup
              onBulkAction={() => onStagePaths(filteredConflicted.map((f) => f.path))}
              bulkActionLabel={t("ide.git.markResolved")}
              onStagePaths={onStagePaths}
            />
          )}

          {/* 2. Staged */}
          {filteredStaged.length > 0 && (
            <FileGroup
              labelKey="ide.git.staged"
              files={filteredStaged}
              repoPath={repoPath}
              repoName={repoName}
              staged
              viewMode={viewMode}
              splitPreview={splitPreview}
              busy={busy}
              onBulkAction={() => onUnstagePaths(filteredStaged.map((f) => f.path))}
              bulkActionLabel={t("ide.git.unstageAll")}
              onUnstagePaths={onUnstagePaths}
            />
          )}

          {/* 3. Changes (unstaged / untracked) */}
          {filteredUnstaged.length > 0 && (
            <FileGroup
              labelKey="ide.git.changes"
              files={filteredUnstaged}
              repoPath={repoPath}
              repoName={repoName}
              viewMode={viewMode}
              splitPreview={splitPreview}
              busy={busy}
              onBulkAction={() => onStagePaths(filteredUnstaged.map((f) => f.path))}
              bulkActionLabel={t("ide.git.stageAll")}
              onDiscardAll={() => onRequestDiscard(filteredUnstaged.map((f) => f.path))}
              onStagePaths={onStagePaths}
              onDiscardPaths={onRequestDiscard}
            />
          )}
        </div>
      )}
    </div>
  );
});

/* ───────────────────────── file group ───────────────────────── */

function FileGroup({
  labelKey,
  accentTone,
  files,
  repoPath,
  repoName,
  staged,
  isConflictGroup,
  viewMode,
  splitPreview,
  busy,
  onBulkAction,
  bulkActionLabel,
  onDiscardAll,
  onStagePaths,
  onUnstagePaths,
  onDiscardPaths,
}: {
  labelKey: MessageId;
  accentTone?: "danger";
  files: GitFileStatus[];
  repoPath: string;
  repoName: string;
  staged?: boolean;
  isConflictGroup?: boolean;
  viewMode: GitFileViewMode;
  splitPreview: boolean;
  busy: boolean;
  onBulkAction: () => void;
  bulkActionLabel: string;
  onDiscardAll?: () => void;
  onStagePaths?: (paths: string[]) => void;
  onUnstagePaths?: (paths: string[]) => void;
  onDiscardPaths?: (paths: string[]) => void;
}) {
  const { t } = useI18n();
  const label = t(labelKey);
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);

  const visibleFiles = showAll ? files : files.slice(0, MAX_VISIBLE_GIT_FILES);
  const hiddenCount = files.length - visibleFiles.length;

  const treeNodes = useMemo(
    () => (viewMode === "tree" ? buildGitFileTree(visibleFiles) : []),
    [viewMode, visibleFiles],
  );

  return (
    <div>
      <div className="group mb-1 flex items-center gap-1">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className={cn(
            "flex items-center gap-1 [font-size:var(--rp-fs-xxs)] font-medium uppercase tracking-wide",
            accentTone === "danger" ? "text-danger" : "text-content-subtle",
          )}
        >
          {collapsed ? <IconChevronRight size={10} /> : <IconChevronDown size={10} />}
          {label} ({files.length})
        </button>
        <div className="ml-auto flex items-center gap-1">
          {onDiscardAll && (
            <button
              type="button"
              onClick={onDiscardAll}
              disabled={busy}
              title={t("ide.git.discardAllHint", { group: label })}
              aria-label={t("ide.git.discardAllHint", { group: label })}
              className="rounded p-0.5 text-content-subtle opacity-0 transition-all hover:bg-danger/10 hover:text-danger focus-visible:opacity-100 group-hover:opacity-100 disabled:opacity-0"
            >
              <IconTrash size={13} />
            </button>
          )}
          <button
            type="button"
            onClick={onBulkAction}
            disabled={busy}
            className="rounded px-1.5 py-0.5 [font-size:var(--rp-fs-xxs)] text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-40"
          >
            {bulkActionLabel}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="space-y-0.5">
          {viewMode === "tree"
            ? treeNodes.map((node) => (
                <TreeNodeRow
                  key={node.kind === "dir" ? `d:${node.path}` : `f:${node.path}`}
                  node={node}
                  depth={0}
                  repoPath={repoPath}
                  repoName={repoName}
                  staged={staged}
                  isConflictGroup={isConflictGroup}
                  splitPreview={splitPreview}
                  onStagePaths={onStagePaths}
                  onUnstagePaths={onUnstagePaths}
                  onDiscardPaths={onDiscardPaths}
                />
              ))
            : visibleFiles.map((f) => (
                <FileRow
                  key={f.path}
                  file={f}
                  repoPath={repoPath}
                  repoName={repoName}
                  staged={staged}
                  isConflictGroup={isConflictGroup}
                  showDir
                  splitPreview={splitPreview}
                  onStagePaths={onStagePaths}
                  onUnstagePaths={onUnstagePaths}
                  onDiscardPaths={onDiscardPaths}
                />
              ))}
          {hiddenCount > 0 && (
            <div className="mt-1 flex items-center justify-between rounded bg-surface-muted/50 px-2 py-1 [font-size:var(--rp-fs-xxs)] text-content-subtle">
              <span>{t("ide.git.moreFilesTruncated", { count: hiddenCount })}</span>
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className="font-medium text-accent underline hover:opacity-80"
              >
                {t("ide.git.showAllFiles")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── tree node row ───────────────────────── */

function TreeNodeRow({
  node,
  depth,
  repoPath,
  repoName,
  staged,
  isConflictGroup,
  splitPreview,
  onStagePaths,
  onUnstagePaths,
  onDiscardPaths,
}: {
  node: GitFileTreeNode;
  depth: number;
  repoPath: string;
  repoName: string;
  staged?: boolean;
  isConflictGroup?: boolean;
  splitPreview: boolean;
  onStagePaths?: (paths: string[]) => void;
  onUnstagePaths?: (paths: string[]) => void;
  onDiscardPaths?: (paths: string[]) => void;
}) {
  if (node.kind === "file") {
    return (
      <FileRow
        file={node.file}
        repoPath={repoPath}
        repoName={repoName}
        staged={staged}
        isConflictGroup={isConflictGroup}
        showDir={false}
        indentPx={depth * 12}
        splitPreview={splitPreview}
        onStagePaths={onStagePaths}
        onUnstagePaths={onUnstagePaths}
        onDiscardPaths={onDiscardPaths}
      />
    );
  }
  return (
    <TreeDirRow
      dir={node}
      depth={depth}
      repoPath={repoPath}
      repoName={repoName}
      staged={staged}
      isConflictGroup={isConflictGroup}
      splitPreview={splitPreview}
      onStagePaths={onStagePaths}
      onUnstagePaths={onUnstagePaths}
      onDiscardPaths={onDiscardPaths}
    />
  );
}

function TreeDirRow({
  dir,
  depth,
  repoPath,
  repoName,
  staged,
  isConflictGroup,
  splitPreview,
  onStagePaths,
  onUnstagePaths,
  onDiscardPaths,
}: {
  dir: GitFileTreeDirNode;
  depth: number;
  repoPath: string;
  repoName: string;
  staged?: boolean;
  isConflictGroup?: boolean;
  splitPreview: boolean;
  onStagePaths?: (paths: string[]) => void;
  onUnstagePaths?: (paths: string[]) => void;
  onDiscardPaths?: (paths: string[]) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);

  return (
    <div>
      <div
        style={{ paddingLeft: 6 + depth * 12 }}
        className="group relative flex items-center gap-1 rounded py-0.5 pr-1.5 text-content-muted transition-colors hover:bg-surface-hover/40"
      >
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-1 items-center gap-1 text-left"
          title={dir.path}
        >
          {expanded ? (
            <IconChevronDown size={11} className="shrink-0 text-content-subtle" />
          ) : (
            <IconChevronRight size={11} className="shrink-0 text-content-subtle" />
          )}
          {expanded ? (
            <IconFolderOpen size={13} className="shrink-0 text-content-subtle" />
          ) : (
            <IconFolder size={13} className="shrink-0 text-content-subtle" />
          )}
          <span className="min-w-0 truncate font-mono [font-size:var(--right-panel-font-size)] text-content-muted">
            {dir.label}
          </span>
          <span className="shrink-0 [font-size:var(--rp-fs-xxs)] text-content-subtle group-hover:opacity-0">
            {dir.filePaths.length}
          </span>
        </button>

        {/* Folder-level hover actions */}
        <div className="absolute right-0.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
          {staged && onUnstagePaths && (
            <RowActionIcon
              icon={<IconMinus size={11} />}
              title={t("ide.git.unstageFolder")}
              onClick={(e) => {
                e.stopPropagation();
                onUnstagePaths(dir.filePaths);
              }}
            />
          )}
          {!staged && onStagePaths && (
            <RowActionIcon
              icon={isConflictGroup ? <IconCheck size={11} /> : <IconPlus size={11} />}
              title={isConflictGroup ? t("ide.git.markResolved") : t("ide.git.stageFolder")}
              onClick={(e) => {
                e.stopPropagation();
                onStagePaths(dir.filePaths);
              }}
            />
          )}
          {!staged && !isConflictGroup && onDiscardPaths && (
            <RowActionIcon
              icon={<IconTrash size={11} />}
              title={t("ide.git.discardFolder")}
              danger
              onClick={(e) => {
                e.stopPropagation();
                onDiscardPaths(dir.filePaths);
              }}
            />
          )}
        </div>
      </div>

      {expanded && (
        <div className="space-y-0.5">
          {dir.children.map((child) => (
            <TreeNodeRow
              key={child.kind === "dir" ? `d:${child.path}` : `f:${child.path}`}
              node={child}
              depth={depth + 1}
              repoPath={repoPath}
              repoName={repoName}
              staged={staged}
              isConflictGroup={isConflictGroup}
              splitPreview={splitPreview}
              onStagePaths={onStagePaths}
              onUnstagePaths={onUnstagePaths}
              onDiscardPaths={onDiscardPaths}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── file row ───────────────────────── */

function FileRow({
  file,
  repoPath,
  repoName,
  staged,
  isConflictGroup,
  showDir,
  indentPx = 0,
  splitPreview,
  onStagePaths,
  onUnstagePaths,
  onDiscardPaths,
}: {
  file: GitFileStatus;
  repoPath: string;
  repoName: string;
  staged?: boolean;
  isConflictGroup?: boolean;
  showDir: boolean;
  indentPx?: number;
  splitPreview: boolean;
  onStagePaths?: (paths: string[]) => void;
  onUnstagePaths?: (paths: string[]) => void;
  onDiscardPaths?: (paths: string[]) => void;
}) {
  const { t } = useI18n();
  const selectedGitDiffFile = useSessionStore((s) => s.selectedGitDiffFile);
  const setSelectedGitDiffFile = useSessionStore((s) => s.setSelectedGitDiffFile);
  const gitDiffOpenMode = useSessionStore((s) => s.gitDiffOpenMode);

  const absPath = joinPath(repoPath, file.path);
  const code = isConflictGroup ? "unmerged" : staged ? file.index : file.workingTree;
  const stats = staged ? file.stagedStats : file.unstagedStats;
  const { name, dir } = splitDirAndName(file.path);

  const isSelected =
    splitPreview &&
    selectedGitDiffFile?.source !== "history" &&
    selectedGitDiffFile?.repoPath === repoPath &&
    selectedGitDiffFile?.filePath === file.path &&
    selectedGitDiffFile?.staged === !!staged;

  const handleClick = async () => {
    if (isConflictGroup) {
      // Conflict files contain inline <<<<<<< markers — open in editor directly
      // so the user can inspect or edit them immediately.
      openFileInBotRightPanel(absPath);
      return;
    }
    if (splitPreview) {
      setSelectedGitDiffFile({
        source: "working",
        repoPath,
        repoName: repoName || basename(repoPath),
        filePath: file.path,
        staged: !!staged,
        status: code,
        additions: stats?.additions,
        deletions: stats?.deletions,
      });
      return;
    }
    if (gitDiffOpenMode === "dialog" || useSessionStore.getState().widePanelOpen) {
      await openGitFileInDialog(repoPath, file.path, !!staged);
      return;
    }
    await openGitFileInMainEditor(repoPath, file.path, !!staged);
  };

  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger
        render={
          <div
            style={indentPx > 0 ? { paddingLeft: 6 + indentPx } : undefined}
            className={cn(
              "group relative flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors",
              isSelected
                ? "border border-accent/30 bg-accent/15 font-medium text-accent"
                : "border border-transparent text-content-muted hover:bg-surface-hover/40",
            )}
          />
        }
      >
        <button
          type="button"
          onClick={() => void handleClick()}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          title={file.path}
        >
          <StatusCodeIcon code={code} />
          <FileTypeIcon path={file.path} size={14} />
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden font-mono">
            <MiddleEllipsis
              text={name}
              className={cn(
                "shrink-0 max-w-full [font-size:var(--right-panel-font-size)]",
                showDir && dir ? "max-w-[70%]" : "",
                isSelected ? "font-medium text-accent" : "text-content",
              )}
            />
            {showDir && dir && (
              <span className="min-w-0 flex-1 truncate [font-size:var(--rp-fs-xxs)] text-content-subtle opacity-75">
                {dir}
              </span>
            )}
          </span>
        </button>

        {/* Batched +/- tally from backend numstat (zero per-row git processes) */}
        {stats && (stats.additions > 0 || stats.deletions > 0) && (
          <span className="flex shrink-0 items-center gap-0.5 font-mono [font-size:var(--rp-fs-xxs)] tabular-nums group-hover:opacity-0">
            {stats.additions > 0 && <span className="text-success">+{stats.additions}</span>}
            {stats.deletions > 0 && <span className="text-danger">−{stats.deletions}</span>}
          </span>
        )}

        {/* Hover action buttons */}
        <div className="absolute right-0.5 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
          {staged ? (
            <RowActionIcon
              icon={<IconMinus size={11} />}
              title={t("ide.git.unstage")}
              onClick={(e) => {
                e.stopPropagation();
                onUnstagePaths?.([file.path]);
              }}
            />
          ) : (
            <RowActionIcon
              icon={isConflictGroup ? <IconCheck size={11} /> : <IconPlus size={11} />}
              title={isConflictGroup ? t("ide.git.markResolved") : t("ide.git.stage")}
              onClick={(e) => {
                e.stopPropagation();
                onStagePaths?.([file.path]);
              }}
            />
          )}
          {!staged && !isConflictGroup && onDiscardPaths && (
            <RowActionIcon
              icon={<IconTrash size={11} />}
              title={t("ide.git.discard")}
              danger
              onClick={(e) => {
                e.stopPropagation();
                onDiscardPaths([file.path]);
              }}
            />
          )}
        </div>
      </ContextMenu.Trigger>

      <ContextMenu.Portal>
        <ContextMenu.Positioner>
          <ContextMenu.Popup
            className={cn(
              "z-50 min-w-[150px] rounded-md border border-edge bg-surface py-1 shadow-2xl",
              "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
              "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
              "transition-[transform,opacity] duration-100",
            )}
          >
            <ContextMenu.Item
              onClick={() => void handleClick()}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left [font-size:var(--right-panel-font-size)] text-content-muted outline-none select-none data-[highlighted]:bg-surface-muted"
            >
              <IconEye size={12} />
              {t("ide.git.viewDiff")}
            </ContextMenu.Item>
            {splitPreview && !isConflictGroup && (
              <ContextMenu.Item
                onClick={() => void openGitFileInMainEditor(repoPath, file.path, !!staged)}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left [font-size:var(--right-panel-font-size)] text-content-muted outline-none select-none data-[highlighted]:bg-surface-muted"
              >
                <IconEye size={12} />
                {t("ide.git.openInMainEditor")}
              </ContextMenu.Item>
            )}
            <ContextMenu.Item
              onClick={() => openFileInBotRightPanel(absPath)}
              className="flex w-full items-center gap-2 px-3 py-1.5 text-left [font-size:var(--right-panel-font-size)] text-content-muted outline-none select-none data-[highlighted]:bg-surface-muted"
            >
              <IconGitCommit size={12} />
              {t("ide.git.viewSource")}
            </ContextMenu.Item>
            {!staged && !isConflictGroup && onDiscardPaths && (
              <ContextMenu.Item
                onClick={() => onDiscardPaths([file.path])}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left [font-size:var(--right-panel-font-size)] text-danger outline-none select-none data-[highlighted]:bg-danger/10"
              >
                <IconTrash size={12} />
                {t("ide.git.discardEllipsis")}
              </ContextMenu.Item>
            )}
          </ContextMenu.Popup>
        </ContextMenu.Positioner>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}

function RowActionIcon({
  icon,
  title,
  onClick,
  danger,
}: {
  icon: ReactNode;
  title: string;
  onClick: (e: React.MouseEvent) => void;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={cn(
        "flex h-5 w-5 items-center justify-center rounded text-content-subtle transition-colors",
        "hover:bg-surface-hover",
        danger ? "hover:text-danger" : "hover:text-content",
      )}
    >
      {icon}
    </button>
  );
}
