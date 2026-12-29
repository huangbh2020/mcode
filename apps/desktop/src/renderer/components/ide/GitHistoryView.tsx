import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { joinPath, basename } from "@renderer/lib/path.js";
import { formatRelativeTime, formatFullTime } from "@renderer/lib/time.js";
import type { GitRepo, GitCommitInfo, GitCommitFile, GitCommitFileStatus } from "@contracts/ipc";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { openFileInBotRightPanel } from "@renderer/lib/activeFilesWorkspace.js";
import {
  IconArrowLeft,
  IconGitCommit,
  IconLoader2,
  IconRefresh,
  IconAlertTriangle,
  IconSearch,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { MiddleEllipsis } from "@renderer/components/ui/middle-ellipsis.js";
import { layoutCommitGraph, type CommitGraphRow } from "./commitGraph.js";
import { splitDirAndName } from "./git/helpers.js";

const PAGE_SIZE = 50;

const LANE_W = 12;
const LANE_PAD = 7;
const MAX_LANES = 5;
const DOT_Y = 32;
const CURVE_MID = 66;
const FALLBACK_ROW: CommitGraphRow = {
  lane: 0,
  incoming: false,
  connections: [],
  through: [],
  isMerge: false,
};

function laneX(lane: number): number {
  return LANE_PAD + Math.min(lane, MAX_LANES - 1) * LANE_W;
}

function laneColor(lane: number): string {
  return `rgb(var(--git-lane-${Math.min(lane, MAX_LANES - 1)}))`;
}

/**
 * Git history browser for the right-panel Git tab.
 */
export function GitHistoryView({
  repos,
  splitPreview = false,
}: {
  repos: GitRepo[];
  splitPreview?: boolean;
}) {
  const { t } = useI18n();
  const [repoPath, setRepoPath] = useState(repos[0]?.path ?? "");
  const [commits, setCommits] = useState<GitCommitInfo[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState("");

  // Detail view
  const [selected, setSelected] = useState<GitCommitInfo | null>(null);
  const [files, setFiles] = useState<GitCommitFile[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  const selectedGitDiffFile = useSessionStore((s) => s.selectedGitDiffFile);
  const setSelectedGitDiffFile = useSessionStore((s) => s.setSelectedGitDiffFile);

  const activeRepo = useMemo(
    () => repos.find((r) => r.path === repoPath) ?? repos[0] ?? null,
    [repos, repoPath],
  );

  // Keep selected repo valid when the repo list changes.
  useEffect(() => {
    if (repos.length === 0) {
      setRepoPath("");
      return;
    }
    if (!repos.some((r) => r.path === repoPath)) {
      setRepoPath(repos[0]!.path);
    }
  }, [repos, repoPath]);

  const loadCommits = useCallback(
    async (opts?: { append?: boolean; skip?: number }) => {
      if (!repoPath) {
        setCommits([]);
        setHasMore(false);
        setLoading(false);
        return;
      }
      const append = !!opts?.append;
      if (append) setLoadingMore(true);
      else {
        setLoading(true);
        setError(null);
        setSelected(null);
        setFiles([]);
      }
      try {
        const skip = opts?.skip ?? 0;
        const res = await api.git.log({ repoPath, limit: PAGE_SIZE, skip });
        setCommits((prev) => (append ? [...prev, ...res.commits] : res.commits));
        setHasMore(res.hasMore);
      } catch (err) {
        setError((err as Error).message || t("ide.git.loadHistoryFailed"));
        if (!append) setCommits([]);
        setHasMore(false);
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [repoPath, t],
  );

  // Single effect for initial load + cross-client `git.changed` broadcasts
  // (eliminates the duplicate git.log call on mount).
  const gitChangeVersion = useSessionStore((s) =>
    repoPath ? (s.gitChangeVersionByRepo[repoPath] ?? 0) : 0,
  );
  useEffect(() => {
    void loadCommits();
  }, [gitChangeVersion, loadCommits]);

  const trimmedQuery = filterQuery.trim().toLowerCase();
  const visibleCommits = useMemo(() => {
    if (!trimmedQuery) return commits;
    return commits.filter(
      (c) =>
        c.subject.toLowerCase().includes(trimmedQuery) ||
        c.author.toLowerCase().includes(trimmedQuery) ||
        c.shortHash.toLowerCase().includes(trimmedQuery) ||
        c.hash.toLowerCase().includes(trimmedQuery),
    );
  }, [commits, trimmedQuery]);

  // Graph layout computed on full list when unfiltered; when filtered, rails
  // aren't meaningful across dropped intermediate commits so skip the graph.
  const graph = useMemo(
    () => (trimmedQuery ? null : layoutCommitGraph(commits)),
    [commits, trimmedQuery],
  );
  const gutterW = graph
    ? LANE_PAD * 2 + (Math.min(graph.laneCount, MAX_LANES) - 1) * LANE_W
    : 0;

  const openCommit = async (commit: GitCommitInfo) => {
    setSelected(commit);
    setFiles([]);
    setDetailError(null);
    setFileError(null);
    setDetailLoading(true);
    try {
      const detail = await api.git.showCommit({
        repoPath,
        commitHash: commit.hash,
      });
      if (!detail) {
        setDetailError(t("ide.git.loadCommitFailed"));
        return;
      }
      setSelected(detail.commit);
      setFiles(detail.files);
    } catch (err) {
      setDetailError((err as Error).message || t("ide.git.loadDetailFailed"));
    } finally {
      setDetailLoading(false);
    }
  };

  const openFile = async (file: GitCommitFile) => {
    if (!selected) return;
    setFileError(null);

    // Split layout: preview the historical commit file directly in the shared
    // left diff stage for instant, consistent browsing.
    if (splitPreview) {
      setSelectedGitDiffFile({
        source: "history",
        repoPath,
        repoName: activeRepo?.name ?? basename(repoPath),
        filePath: file.path,
        oldPath: file.oldPath,
        commitHash: selected.hash,
        shortHash: selected.shortHash,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
      });
      return;
    }

    try {
      const { before, after } = await api.git.showFile({
        repoPath,
        commitHash: selected.hash,
        filePath: file.path,
        oldPath: file.oldPath,
      });
      const absPath = joinPath(repoPath, file.path);
      const store = useSessionStore.getState();
      if (store.gitDiffOpenMode === "dialog" || store.widePanelOpen) {
        store.openGitDiffDialogTab({
          id: `${absPath}::${selected.shortHash}`,
          filePath: absPath,
          before,
          after,
          title: basename(file.path),
          repoPath,
          source: "history",
        });
        return;
      }
      store.setGitDiffPair(absPath, { before, after });
      openFileInBotRightPanel(absPath, { diff: true });
    } catch (err) {
      setFileError((err as Error).message || t("ide.git.openFileDiffFailed"));
    }
  };

  if (repos.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
        <IconGitCommit size={20} className="text-content-subtle" />
        <p className="[font-size:var(--right-panel-font-size)] text-content-muted">
          {t("ide.git.noRepos")}
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Repo picker (multi-repo) + refresh */}
      <div className="flex shrink-0 items-center gap-1.5 border-b border-edge px-2 py-1.5">
        {repos.length > 1 ? (
          <select
            value={repoPath}
            onChange={(e) => setRepoPath(e.target.value)}
            className="min-w-0 flex-1 truncate rounded border border-edge bg-surface px-1.5 py-0.5 [font-size:var(--right-panel-font-size)] text-content outline-none focus:border-accent"
            title={t("ide.git.selectRepo")}
          >
            {repos.map((r) => (
              <option key={r.path} value={r.path}>
                {r.name}
              </option>
            ))}
          </select>
        ) : (
          <span
            className="min-w-0 flex-1 truncate [font-size:var(--right-panel-font-size)] text-content-muted"
            title={repoPath}
          >
            {repos[0]?.name}
          </span>
        )}
        <button
          type="button"
          onClick={() => void loadCommits()}
          className="flex shrink-0 items-center rounded px-1.5 py-0.5 text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
          title={t("ide.git.refreshHistory")}
        >
          <IconRefresh size={12} />
        </button>
      </div>

      {/* Commit filter bar (shown on list view) */}
      {!selected && commits.length > 0 && (
        <div className="shrink-0 border-b border-edge px-2 py-1.5">
          <div className="relative flex items-center">
            <IconSearch
              size={11}
              className="pointer-events-none absolute left-2 text-content-subtle"
            />
            <input
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder={t("ide.git.filterCommitsPlaceholder")}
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
        </div>
      )}

      {error && (
        <div className="flex items-start gap-1.5 border-b border-edge bg-danger/10 px-2 py-1.5 [font-size:var(--right-panel-font-size)] text-danger">
          <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {selected ? (
          <CommitDetail
            commit={selected}
            files={files}
            loading={detailLoading}
            error={detailError}
            fileError={fileError}
            selectedFilePath={
              splitPreview &&
              selectedGitDiffFile?.source === "history" &&
              selectedGitDiffFile.repoPath === repoPath &&
              selectedGitDiffFile.commitHash === selected.hash
                ? selectedGitDiffFile.filePath
                : null
            }
            onBack={() => {
              setSelected(null);
              setFiles([]);
              setDetailError(null);
              setFileError(null);
            }}
            onOpenFile={(f) => void openFile(f)}
          />
        ) : loading ? (
          <div className="flex items-center gap-1.5 px-3 py-3 [font-size:var(--right-panel-font-size)] text-content-subtle">
            <IconLoader2 size={12} className="animate-spin" />
            {t("ide.git.loadingHistory")}
          </div>
        ) : commits.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-1 px-4 py-10 text-center">
            <IconGitCommit size={18} className="text-content-subtle" />
            <p className="[font-size:var(--right-panel-font-size)] text-content-muted">
              {t("ide.git.noCommits")}
            </p>
          </div>
        ) : visibleCommits.length === 0 ? (
          <div className="px-4 py-8 text-center [font-size:var(--right-panel-font-size)] text-content-subtle">
            {t("ide.git.noFilteredCommits")}
          </div>
        ) : (
          <div className="py-1">
            {visibleCommits.map((c, i) => (
              <CommitRow
                key={c.hash}
                commit={c}
                graph={graph ? (graph.rows[i] ?? FALLBACK_ROW) : null}
                gutterW={gutterW}
                isHead={!trimmedQuery && i === 0}
                onClick={() => void openCommit(c)}
              />
            ))}
            {hasMore && (
              <div className="px-2 py-2">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void loadCommits({ append: true, skip: commits.length })}
                  className="flex w-full items-center justify-center gap-1 rounded px-2 py-1.5 [font-size:var(--right-panel-font-size)] text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-50"
                >
                  {loadingMore ? (
                    <>
                      <IconLoader2 size={12} className="animate-spin" />
                      {t("common.loading")}
                    </>
                  ) : (
                    t("ide.git.loadMore")
                  )}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── rows ───────────────────────── */

function CommitRow({
  commit,
  graph,
  gutterW,
  isHead,
  onClick,
}: {
  commit: GitCommitInfo;
  graph: CommitGraphRow | null;
  gutterW: number;
  isHead: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "relative flex w-full flex-col gap-0.5 py-1.5 pr-2.5 text-left transition-colors hover:bg-surface-hover/50",
        !graph && "pl-2.5",
      )}
    >
      {graph && <GraphRails graph={graph} gutterW={gutterW} />}
      <div className="flex min-w-0 items-center gap-1.5">
        {graph && (
          <span className="relative shrink-0 self-stretch" style={{ width: gutterW }}>
            <CommitDot graph={graph} isHead={isHead} />
          </span>
        )}
        <span className="shrink-0 font-mono [font-size:var(--rp-fs-xxs)] text-accent">
          {commit.shortHash}
        </span>
        <span className="min-w-0 truncate [font-size:var(--right-panel-font-size)] text-content">
          {commit.subject}
        </span>
      </div>
      <div
        className="flex items-center gap-1.5 [font-size:var(--rp-fs-xxs)] text-content-subtle"
        style={graph ? { paddingLeft: gutterW + 6 } : undefined}
      >
        <span className="truncate">{commit.author}</span>
        <span>·</span>
        <span className="shrink-0" title={formatFullTime(commit.authoredAt)}>
          {formatRelativeTime(commit.authoredAt)}
        </span>
      </div>
    </button>
  );
}

function GraphRails({ graph, gutterW }: { graph: CommitGraphRow; gutterW: number }) {
  return (
    <svg
      className="pointer-events-none absolute left-0 top-0 h-full"
      width={gutterW}
      viewBox={`0 0 ${gutterW} 100`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      {graph.through.map((lane) => (
        <line
          key={`t-${lane}`}
          x1={laneX(lane)}
          y1={0}
          x2={laneX(lane)}
          y2={100}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          style={{ stroke: laneColor(lane) }}
        />
      ))}
      {graph.incoming && (
        <line
          x1={laneX(graph.lane)}
          y1={0}
          x2={laneX(graph.lane)}
          y2={DOT_Y}
          strokeWidth={1.5}
          vectorEffect="non-scaling-stroke"
          style={{ stroke: laneColor(graph.lane) }}
        />
      )}
      {graph.connections.map((conn, i) =>
        conn.toLane === conn.fromLane ? (
          <line
            key={`c-${i}`}
            x1={laneX(conn.toLane)}
            y1={DOT_Y}
            x2={laneX(conn.toLane)}
            y2={100}
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
            style={{ stroke: laneColor(conn.toLane) }}
          />
        ) : (
          <path
            key={`c-${i}`}
            d={`M ${laneX(conn.fromLane)} ${DOT_Y} C ${laneX(conn.fromLane)} ${CURVE_MID}, ${laneX(conn.toLane)} ${CURVE_MID}, ${laneX(conn.toLane)} 100`}
            fill="none"
            strokeWidth={1.5}
            vectorEffect="non-scaling-stroke"
            style={{ stroke: laneColor(conn.toLane) }}
          />
        ),
      )}
    </svg>
  );
}

function CommitDot({ graph, isHead }: { graph: CommitGraphRow; isHead: boolean }) {
  const size = graph.isMerge || isHead ? 9 : 7;
  return (
    <span
      className="absolute top-1/2 -translate-y-1/2 rounded-full"
      style={{
        left: laneX(graph.lane) - size / 2,
        width: size,
        height: size,
        backgroundColor: laneColor(graph.lane),
      }}
    />
  );
}

function CommitDetail({
  commit,
  files,
  loading,
  error,
  fileError,
  selectedFilePath,
  onBack,
  onOpenFile,
}: {
  commit: GitCommitInfo;
  files: GitCommitFile[];
  loading: boolean;
  error: string | null;
  fileError: string | null;
  selectedFilePath: string | null;
  onBack: () => void;
  onOpenFile: (file: GitCommitFile) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-col">
      <div className="border-b border-edge px-2 py-1.5">
        <button
          type="button"
          onClick={onBack}
          className="mb-1.5 flex items-center gap-1 rounded px-1 py-0.5 [font-size:var(--right-panel-font-size)] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconArrowLeft size={12} />
          {t("ide.git.backToList")}
        </button>
        <div className="flex min-w-0 items-start gap-1.5">
          <IconGitCommit size={13} className="mt-0.5 shrink-0 text-content-subtle" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-1.5">
              <span className="font-mono [font-size:var(--rp-fs-xxs)] text-accent">
                {commit.shortHash}
              </span>
              <span className="[font-size:var(--right-panel-font-size)] font-medium text-content">
                {commit.subject}
              </span>
            </div>
            {commit.body && (
              <p className="mt-1 whitespace-pre-wrap [font-size:var(--right-panel-font-size)] text-content-muted">
                {commit.body}
              </p>
            )}
            <div className="mt-1 flex flex-wrap items-center gap-1.5 [font-size:var(--rp-fs-xxs)] text-content-subtle">
              <span>{commit.author}</span>
              <span>·</span>
              <span title={commit.authoredAt}>{formatFullTime(commit.authoredAt)}</span>
            </div>
          </div>
        </div>
      </div>

      {fileError && (
        <div className="flex items-start gap-1.5 border-b border-edge bg-danger/10 px-2 py-1.5 [font-size:var(--right-panel-font-size)] text-danger">
          <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 break-words">{fileError}</span>
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-1.5 px-3 py-3 [font-size:var(--right-panel-font-size)] text-content-subtle">
          <IconLoader2 size={12} className="animate-spin" />
          {t("ide.git.loadingFiles")}
        </div>
      ) : error ? (
        <div className="flex items-start gap-1.5 px-3 py-3 [font-size:var(--right-panel-font-size)] text-danger">
          <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span>{error}</span>
        </div>
      ) : files.length === 0 ? (
        <div className="px-3 py-4 text-center [font-size:var(--right-panel-font-size)] text-content-subtle">
          {t("ide.git.noFileChanges")}
        </div>
      ) : (
        <div className="py-1">
          <div className="px-2.5 py-1 [font-size:var(--rp-fs-xxs)] font-medium uppercase tracking-wide text-content-subtle">
            {t("ide.git.fileCount", { n: files.length })}
          </div>
          {files.map((f) => (
            <CommitFileRow
              key={`${f.status}:${f.oldPath ?? ""}:${f.path}`}
              file={f}
              isSelected={selectedFilePath === f.path}
              onClick={() => onOpenFile(f)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function CommitFileRow({
  file,
  isSelected,
  onClick,
}: {
  file: GitCommitFile;
  isSelected: boolean;
  onClick: () => void;
}) {
  const isRename = file.status === "renamed" || file.status === "copied";
  const fullPath = isRename ? `${file.oldPath ?? "?"} -> ${file.path}` : file.path;
  const { name, dir } = splitDirAndName(file.path);
  const label = isRename ? `${basename(file.oldPath ?? "?")} -> ${name}` : name;

  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "group flex w-full items-center gap-1.5 px-2.5 py-1 text-left transition-colors",
        isSelected
          ? "bg-accent/15 text-accent font-medium"
          : "hover:bg-surface-hover/50 text-content-muted",
      )}
      title={fullPath}
    >
      <CommitFileStatusIcon status={file.status} />
      <FileTypeIcon path={file.path} size={14} />
      <span className="flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden font-mono">
        <MiddleEllipsis
          text={label}
          className={cn(
            "shrink-0 [font-size:var(--right-panel-font-size)]",
            dir ? "max-w-[70%]" : "max-w-full",
            isSelected ? "text-accent font-medium" : "text-content",
          )}
        />
        {dir && (
          <span className="min-w-0 flex-1 truncate [font-size:var(--rp-fs-xxs)] text-content-subtle opacity-75">
            {dir}
          </span>
        )}
      </span>
      {(file.additions != null || file.deletions != null) && (
        <span className="flex shrink-0 items-center gap-0.5 font-mono [font-size:var(--rp-fs-xxs)] tabular-nums">
          {file.additions != null && file.additions > 0 && (
            <span className="text-success">+{file.additions}</span>
          )}
          {file.deletions != null && file.deletions > 0 && (
            <span className="text-danger">−{file.deletions}</span>
          )}
        </span>
      )}
    </button>
  );
}

function CommitFileStatusIcon({ status }: { status: GitCommitFileStatus }) {
  const letter =
    status === "added"
      ? "A"
      : status === "deleted"
        ? "D"
        : status === "renamed"
          ? "R"
          : status === "copied"
            ? "C"
            : "M";
  return (
    <span
      className={cn(
        "w-3 shrink-0 text-center font-mono [font-size:var(--rp-fs-xxs)] font-semibold",
        status === "added" && "text-accent",
        status === "deleted" && "text-danger",
        status === "modified" && "text-warning",
        (status === "renamed" || status === "copied") && "text-content-muted",
      )}
    >
      {letter}
    </span>
  );
}
