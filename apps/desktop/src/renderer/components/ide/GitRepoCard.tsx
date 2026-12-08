import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import type { GitRepo, GitStatusResult } from "@contracts/ipc";
import {
  EMPTY_TURN_FILES,
  useSessionStore,
  selectGitPanelSplitLayout,
} from "@renderer/stores/sessionStore.js";
import type { TurnFileEntry } from "@renderer/lib/turnFiles.js";
import { Button, Dialog } from "@renderer/components/ui/index.js";
import { MergeConflictResolveDialog } from "@renderer/components/ide/MergeConflictResolveDialog.js";
import {
  IconAlertTriangle,
  IconArrowDown,
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconGitBranch,
  IconLoader2,
  IconRefresh,
  IconSparkles,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { partitionGitFiles } from "./git/helpers.js";
import { BranchPicker } from "./git/BranchPicker.js";
import { CommitBox } from "./git/CommitBox.js";
import { FileListSection } from "./git/FileListSection.js";
import { OperationLog } from "./git/OperationLog.js";
import type { CommitMode, GitOpLogEntry } from "./git/types.js";

/** Max number of log entries kept per repo. Older entries are dropped. */
const MAX_LOG_ENTRIES = 20;

let logIdSeq = 0;

/**
 * One git repository's card in the Git panel.
 *
 * Delegates branch management, commit drafting, file list/tree rendering, and
 * operation logging to focused sub-components under `./git/` so local UI edits
 * (e.g. typing in CommitBox) never re-render the entire file list.
 */
export function GitRepoCard({
  repo,
  splitPreview: splitPreviewProp,
}: {
  repo: GitRepo;
  /** Effective split-layout flag from GitPanel (container-width aware). Falls
   *  back to the store selector when rendered standalone. */
  splitPreview?: boolean;
}) {
  const { t } = useI18n();
  const storeSplitPreview = useSessionStore(selectGitPanelSplitLayout);
  const splitPreview = splitPreviewProp ?? storeSplitPreview;

  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [logs, setLogs] = useState<GitOpLogEntry[]>([]);
  const [busy, setBusy] = useState<"push" | "pull" | "commit" | "merge" | null>(null);
  const [pendingDiscard, setPendingDiscard] = useState<string[] | null>(null);

  // Merge-conflict dialog state
  const [conflictFiles, setConflictFiles] = useState<string[] | null>(null);
  const [conflictSource, setConflictSource] = useState<"pull" | "merge" | "state">("pull");
  const [conflictBranch, setConflictBranch] = useState<string | null>(null);

  const collapsedGitRepos = useSessionStore((s) => s.collapsedGitRepos);
  const toggleCollapsedGitRepo = useSessionStore((s) => s.toggleCollapsedGitRepo);
  const collapsed = !!collapsedGitRepos[repo.path];

  const refresh = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const { status: next } = await api.git.status({ repoPath: repo.path });
        setStatus(next);
      } catch {
        if (!opts?.silent) setStatus(null);
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [repo.path],
  );

  // Auto-refresh when the active session finishes a turn that modified files.
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const turnFiles = useSessionStore((s) =>
    activeSessionId ? (s.turnFilesBySession[activeSessionId] ?? EMPTY_TURN_FILES) : EMPTY_TURN_FILES,
  );
  const prevObserved = useRef<{
    sessionId: string | null;
    files: TurnFileEntry[] | null | undefined;
  }>({ sessionId: null, files: undefined });
  useEffect(() => {
    const prev = prevObserved.current;
    prevObserved.current = { sessionId: activeSessionId, files: turnFiles };
    if (prev.files === undefined) return;
    if (prev.sessionId !== activeSessionId) return;
    if (turnFiles !== prev.files) void refresh({ silent: true });
  }, [activeSessionId, turnFiles, refresh]);

  // Single effect for initial load + cross-client `git.changed` broadcasts
  // (eliminates the historical double-fetch on mount).
  const gitChangeVersion = useSessionStore((s) => s.gitChangeVersionByRepo[repo.path] ?? 0);
  const initialLoadedRef = useRef(false);
  useEffect(() => {
    const silent = initialLoadedRef.current;
    initialLoadedRef.current = true;
    void refresh({ silent });
  }, [gitChangeVersion, refresh]);

  // Keep compatibility with any external callers bumping gitStatusNonce.
  const gitStatusNonce = useSessionStore((s) => s.gitStatusNonce);
  const prevGitStatusNonceRef = useRef(gitStatusNonce);
  useEffect(() => {
    if (prevGitStatusNonceRef.current !== gitStatusNonce) {
      prevGitStatusNonceRef.current = gitStatusNonce;
      void refresh({ silent: true });
    }
  }, [gitStatusNonce, refresh]);

  // Silent refresh on window focus so external terminal / IDE edits appear
  // automatically without flashing a loading spinner.
  useEffect(() => {
    const onFocus = () => void refresh({ silent: true });
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refresh]);

  const prependLog = useCallback((entry: Omit<GitOpLogEntry, "id" | "timestamp">) => {
    const full: GitOpLogEntry = {
      ...entry,
      id: `log-${Date.now()}-${logIdSeq++}`,
      timestamp: Date.now(),
    };
    setLogs((prev) => [full, ...prev].slice(0, MAX_LOG_ENTRIES));
  }, []);

  const { conflicted, staged, unstaged } = useMemo(
    () => partitionGitFiles(status?.files ?? []),
    [status],
  );
  const conflictedPaths = useMemo(() => conflicted.map((f) => f.path), [conflicted]);
  const hasStaged = staged.length > 0;
  const hasUnstaged = unstaged.length > 0;
  const totalChanges = status?.files.length ?? 0;

  /* ── operations ── */

  const handleStagePaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      setBusy("commit");
      setError(null);
      try {
        const res = await api.git.stage({ repoPath: repo.path, filePaths: paths });
        if (!res.ok) {
          setError(res.error ?? t("ide.git.stageFailed"));
          prependLog({ op: "stage", status: "failure", message: res.error });
        } else {
          prependLog({ op: "stage", status: "success" });
        }
      } catch (err) {
        const msg = (err as Error).message ?? t("ide.git.stageFailed");
        setError(msg);
        prependLog({ op: "stage", status: "failure", message: msg });
      } finally {
        setBusy(null);
      }
    },
    [repo.path, prependLog, t],
  );

  const handleUnstagePaths = useCallback(
    async (paths: string[]) => {
      if (paths.length === 0) return;
      setBusy("commit");
      setError(null);
      try {
        const res = await api.git.unstage({ repoPath: repo.path, filePaths: paths });
        if (!res.ok) {
          setError(res.error ?? t("ide.git.unstageFailed"));
          prependLog({ op: "unstage", status: "failure", message: res.error });
        } else {
          prependLog({ op: "unstage", status: "success" });
        }
      } catch (err) {
        const msg = (err as Error).message ?? t("ide.git.unstageFailed");
        setError(msg);
        prependLog({ op: "unstage", status: "failure", message: msg });
      } finally {
        setBusy(null);
      }
    },
    [repo.path, prependLog, t],
  );

  const handleRequestDiscard = useCallback((paths: string[]) => {
    setPendingDiscard(paths);
  }, []);

  const handleCommit = useCallback(
    async (msg: string, mode: CommitMode, autoStageAll: boolean): Promise<boolean> => {
      setBusy("commit");
      setError(null);
      try {
        if (autoStageAll && unstaged.length > 0) {
          const stageRes = await api.git.stage({
            repoPath: repo.path,
            filePaths: unstaged.map((f) => f.path),
          });
          if (!stageRes.ok) {
            setError(stageRes.error ?? t("ide.git.stageFailed"));
            prependLog({ op: "stage", status: "failure", message: stageRes.error });
            return false;
          }
        }

        const res = await api.git.commit({ repoPath: repo.path, message: msg });
        if (!res.ok) {
          setError(res.error ?? t("ide.git.commitFailed"));
          prependLog({ op: "commit", status: "failure", message: res.error });
          return false;
        }
        prependLog({ op: "commit", status: "success" });

        if (mode === "push") {
          const pushRes = await api.git.push({
            repoPath: repo.path,
            branch: status?.branch ?? undefined,
          });
          if (!pushRes.ok) {
            setError(pushRes.error ?? t("ide.git.pushFailed"));
            prependLog({ op: "push", status: "failure", message: pushRes.error });
          } else {
            prependLog({ op: "push", status: "success" });
          }
        } else if (mode === "sync") {
          const pullRes = await api.git.pull({ repoPath: repo.path });
          if (!pullRes.ok) {
            setError(pullRes.error ?? t("ide.git.pullFailed"));
            prependLog({ op: "sync", status: "failure", message: pullRes.error });
            return true; // commit already succeeded; stop before push
          }
          if (pullRes.conflict && pullRes.conflictedFiles && pullRes.conflictedFiles.length > 0) {
            setConflictSource("pull");
            setConflictBranch(null);
            setConflictFiles(pullRes.conflictedFiles);
            prependLog({ op: "sync", status: "failure", message: t("ide.git.conflictTitle") });
            return true; // commit succeeded, pull hit conflicts — do NOT push
          }
          const pushRes = await api.git.push({
            repoPath: repo.path,
            branch: status?.branch ?? undefined,
          });
          if (!pushRes.ok) {
            setError(pushRes.error ?? t("ide.git.pushFailed"));
            prependLog({ op: "sync", status: "failure", message: pushRes.error });
          } else {
            prependLog({ op: "sync", status: "success" });
          }
        }
        return true;
      } catch (err) {
        const errMsg = (err as Error).message ?? t("ide.git.commitFailed");
        setError(errMsg);
        prependLog({ op: "commit", status: "failure", message: errMsg });
        return false;
      } finally {
        setBusy(null);
      }
    },
    [repo.path, status?.branch, unstaged, prependLog, t],
  );

  const handlePush = async () => {
    setBusy("push");
    setError(null);
    try {
      const res = await api.git.push({
        repoPath: repo.path,
        branch: status?.branch ?? undefined,
      });
      if (!res.ok) {
        setError(res.error ?? t("ide.git.pushFailed"));
        prependLog({ op: "push", status: "failure", message: res.error });
      } else {
        prependLog({ op: "push", status: "success" });
      }
    } catch (err) {
      const msg = (err as Error).message ?? t("ide.git.pushFailed");
      setError(msg);
      prependLog({ op: "push", status: "failure", message: msg });
    } finally {
      setBusy(null);
    }
  };

  const handlePull = async () => {
    setBusy("pull");
    setError(null);
    try {
      const res = await api.git.pull({ repoPath: repo.path });
      if (!res.ok) {
        setError(res.error ?? t("ide.git.pullFailed"));
        prependLog({ op: "pull", status: "failure", message: res.error });
      } else if (res.conflict && res.conflictedFiles && res.conflictedFiles.length > 0) {
        setConflictSource("pull");
        setConflictBranch(null);
        setConflictFiles(res.conflictedFiles);
      } else {
        prependLog({ op: "pull", status: "success" });
      }
    } catch (err) {
      const msg = (err as Error).message ?? t("ide.git.pullFailed");
      setError(msg);
      prependLog({ op: "pull", status: "failure", message: msg });
    } finally {
      setBusy(null);
    }
  };

  const handleDiscard = async () => {
    if (!pendingDiscard) return;
    setBusy("commit");
    setError(null);
    try {
      const res = await api.git.discard({
        repoPath: repo.path,
        filePaths: pendingDiscard,
      });
      if (!res.ok) {
        setError(res.error ?? t("ide.git.discardFailed"));
        prependLog({ op: "discard", status: "failure", message: res.error });
      } else {
        prependLog({ op: "discard", status: "success" });
      }
      setPendingDiscard(null);
    } catch (err) {
      const msg = (err as Error).message ?? t("ide.git.discardFailed");
      setError(msg);
      prependLog({ op: "discard", status: "failure", message: msg });
    } finally {
      setBusy(null);
    }
  };

  const handleBusyMergeChange = useCallback((merging: boolean) => {
    setBusy(merging ? "merge" : null);
  }, []);

  const handleMergeConflict = useCallback((branch: string, files: string[]) => {
    setConflictSource("merge");
    setConflictBranch(branch);
    setConflictFiles(files);
  }, []);

  return (
    <div className="rounded-lg border border-edge bg-surface">
      {/* ── Header ── */}
      <div className="flex flex-col gap-1 border-b border-edge px-2.5 py-1.5">
        {/* Row 1: repo name + collapsed change badges + collapse toggle */}
        <div className="flex items-center gap-1.5">
          <IconGitBranch size={13} className="shrink-0 text-content-subtle" />
          <span
            className="min-w-0 flex-1 truncate [font-size:var(--right-panel-font-size)] font-medium text-content"
            title={repo.path}
          >
            {repo.name}
          </span>
          {conflictedPaths.length > 0 && (
            <span
              className="shrink-0 rounded bg-danger/15 px-1.5 py-0.5 font-mono [font-size:var(--rp-fs-xxs)] font-semibold text-danger"
              title={t("ide.git.mergeStateBanner", { n: conflictedPaths.length })}
            >
              !{conflictedPaths.length}
            </span>
          )}
          {totalChanges > 0 && (
            <span
              className="shrink-0 rounded bg-surface-muted px-1.5 py-0.5 font-mono [font-size:var(--rp-fs-xxs)] tabular-nums text-content-muted"
              title={t("ide.git.summaryChanges", { n: totalChanges })}
            >
              {totalChanges}
            </span>
          )}
          <ActionButton
            onClick={() => toggleCollapsedGitRepo(repo.path)}
            title={collapsed ? t("ide.tree.expand") : t("ide.git.collapseCard")}
          >
            {collapsed ? <IconChevronRight size={12} /> : <IconChevronDown size={12} />}
          </ActionButton>
        </div>

        {/* Row 2: branch picker + ahead/behind + remote actions */}
        <div className="flex items-center gap-1.5">
          <BranchPicker
            repoPath={repo.path}
            currentBranch={status?.branch ?? ""}
            isDirty={totalChanges > 0}
            onError={setError}
            onLog={prependLog}
            onBusyMergeChange={handleBusyMergeChange}
            onMergeConflict={handleMergeConflict}
          />
          {status && status.ahead > 0 && (
            <span
              className="flex shrink-0 items-center gap-0.5 [font-size:var(--rp-fs-xxs)] text-accent"
              title={t("ide.git.aheadOfUpstream")}
            >
              <IconArrowUp size={10} />
              {status.ahead}
            </span>
          )}
          {status && status.behind > 0 && (
            <span
              className="flex shrink-0 items-center gap-0.5 [font-size:var(--rp-fs-xxs)] text-info"
              title={t("ide.git.behindUpstream")}
            >
              <IconArrowDown size={10} />
              {status.behind}
            </span>
          )}
          <div className="ml-auto flex items-center gap-0.5">
            <ActionButton
              onClick={handlePull}
              disabled={busy !== null || loading}
              busy={busy === "pull"}
              title={t("ide.git.pullFull")}
            >
              <IconArrowDown size={12} />
            </ActionButton>
            <ActionButton
              onClick={handlePush}
              disabled={busy !== null || loading}
              busy={busy === "push"}
              title={t("ide.git.pushFull")}
            >
              <IconArrowUp size={12} />
            </ActionButton>
            <ActionButton
              onClick={() => void refresh()}
              disabled={busy !== null}
              title={t("ide.git.refreshStatus")}
            >
              <IconRefresh size={12} />
            </ActionButton>
          </div>
        </div>
      </div>

      {/* ── Error banner ── */}
      {!collapsed && error && (
        <div className="flex items-start gap-1.5 border-b border-danger/30 bg-danger/10 px-2.5 py-1.5 [font-size:var(--right-panel-font-size)] text-danger">
          <IconAlertTriangle size={12} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="shrink-0 rounded p-0.5 hover:bg-danger/10"
          >
            <IconX size={11} />
          </button>
        </div>
      )}

      {/* ── Merge-in-progress banner ── */}
      {!collapsed && conflictFiles === null && conflictedPaths.length > 0 && (
        <div className="flex items-center gap-1.5 border-b border-warning/30 bg-warning/10 px-2.5 py-1.5 [font-size:var(--right-panel-font-size)] text-warning">
          <IconAlertTriangle size={12} className="shrink-0" />
          <span className="min-w-0 flex-1 break-words">
            {t("ide.git.mergeStateBanner", { n: conflictedPaths.length })}
          </span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              setConflictSource("state");
              setConflictBranch(null);
              setConflictFiles(conflictedPaths);
            }}
          >
            <IconSparkles size={12} />
            {t("ide.git.resolveWithAi")}
          </Button>
        </div>
      )}

      {/* ── Body ── */}
      {!collapsed && (
        <div className="p-2">
          {loading && !status ? (
            <div className="flex items-center gap-1.5 py-2 [font-size:var(--right-panel-font-size)] text-content-subtle">
              <IconLoader2 size={12} className="animate-spin" />
              {t("ide.git.readingStatus")}
            </div>
          ) : !status || status.files.length === 0 ? (
            <div className="flex items-center gap-1.5 py-2 [font-size:var(--right-panel-font-size)] text-content-subtle">
              <IconCheck size={12} className="text-accent" />
              {t("ide.git.workingTreeClean")}
            </div>
          ) : (
            <>
              {/* Always-visible CommitBox whenever the repo has any changes:
                  avoids layout jump and allows one-click stage + commit. */}
              <CommitBox
                repoPath={repo.path}
                hasStaged={hasStaged}
                hasUnstaged={hasUnstaged}
                hasConflicts={conflictedPaths.length > 0}
                disabled={busy !== null}
                busy={busy === "commit"}
                onCommit={handleCommit}
                onError={setError}
              />

              <FileListSection
                repoPath={repo.path}
                repoName={repo.name}
                conflicted={conflicted}
                staged={staged}
                unstaged={unstaged}
                busy={busy !== null}
                splitPreview={splitPreview}
                onStagePaths={handleStagePaths}
                onUnstagePaths={handleUnstagePaths}
                onRequestDiscard={handleRequestDiscard}
              />
            </>
          )}
        </div>
      )}

      {/* ── Operation log ── */}
      {!collapsed && logs.length > 0 && <OperationLog logs={logs} onClear={() => setLogs([])} />}

      {/* ── Discard confirmation dialog ── */}
      <Dialog.Root
        open={pendingDiscard !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDiscard(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="w-[360px] max-w-[90vw] p-4">
            <div className="flex items-start gap-3 pr-6">
              <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-danger/10 text-danger">
                <IconAlertTriangle size={16} />
              </span>
              <div className="min-w-0 flex-1">
                <Dialog.Title>{t("ide.git.discardQ")}</Dialog.Title>
                <Dialog.Description className="mt-1">
                  {t("ide.git.discardDesc", { n: pendingDiscard?.length ?? 0 })}
                </Dialog.Description>
              </div>
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setPendingDiscard(null)}>
                {t("common.cancel")}
              </Button>
              <Button variant="danger" size="sm" onClick={handleDiscard} disabled={busy !== null}>
                {busy === "commit" ? (
                  <IconLoader2 size={12} className="animate-spin" />
                ) : (
                  <IconTrash size={12} />
                )}
                {t("ide.git.discard")}
              </Button>
            </div>
            <Dialog.Close />
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* ── Merge-conflict: AI resolution dialog ── */}
      <MergeConflictResolveDialog
        open={conflictFiles !== null}
        onOpenChange={(o) => {
          if (!o) setConflictFiles(null);
        }}
        repoPath={repo.path}
        conflictedFiles={conflictFiles ?? []}
        source={conflictSource}
        branch={conflictBranch}
        onKickoff={() => {
          setError(null);
          void refresh({ silent: true });
        }}
        onAborted={() => {
          prependLog({ op: "mergeAbort", status: "success" });
          setConflictFiles(null);
        }}
        onAbortError={(msg) => {
          setError(msg);
          prependLog({ op: "mergeAbort", status: "failure", message: msg });
        }}
      />
    </div>
  );
}

function ActionButton({
  children,
  onClick,
  disabled,
  busy,
  title,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  title: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        "flex h-6 w-6 items-center justify-center rounded text-content-muted transition-colors",
        "hover:bg-surface-hover hover:text-content disabled:opacity-40",
      )}
    >
      {busy ? <IconLoader2 size={12} className="animate-spin" /> : children}
    </button>
  );
}
