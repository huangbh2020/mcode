/**
 * Shared live worktree status badge + one-click merge-back controls for Bot
 * Worker surfaces (`BotWorkerCard`, `TurnReplyQuoteBar`, `BotWorkerHeader`).
 *
 * Reads cached `sessionStore.worktreeInfoByRepo` synchronously and triggers
 * deduplicated `ensureWorktreeInfo(repoPath)` lazily so every visible card,
 * quote bar, and header flips to "Merged" immediately after a merge lands
 * from ANY surface (one-click button, dialog, sidebar, or terminal).
 */
import { memo, useEffect, useMemo, useState } from "react";
import type { GitWorktreeInfo } from "@contracts/ipc";
import type { BotWorkerWorktreeState } from "@contracts/runtime";
import { api, isWebTransport } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { IconCheck, IconGitMerge, IconLoader2 } from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { normWorktreeKey } from "@renderer/lib/worktree.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import {
  WorktreeMergeBackDialog,
  WorktreeRemoveDialog,
} from "@renderer/components/chat/WorktreeMergeBack.js";

/** Pure state resolver shared with headless tests. */
export function resolveLiveWorktreeStatus(input: {
  worktrees: ReadonlyArray<GitWorktreeInfo> | undefined;
  worktreePath: string | null | undefined;
  fallbackState?: BotWorkerWorktreeState | null;
  fallbackBranch?: string | null;
}): { state: BotWorkerWorktreeState | null; branch: string | null } {
  const { worktrees, worktreePath, fallbackState, fallbackBranch } = input;
  if (!worktreePath) {
    return { state: null, branch: null };
  }
  if (worktrees) {
    const key = normWorktreeKey(worktreePath);
    const match = worktrees.find((wt) => normWorktreeKey(wt.path) === key);
    if (match) {
      const state: BotWorkerWorktreeState = match.missing
        ? "missing"
        : match.dirty
          ? "dirty"
          : match.merged
            ? "merged"
            : "unmerged";
      return { state, branch: match.branch || fallbackBranch || null };
    }
    // Worktree directory is no longer registered — preserve "merged" if it
    // already landed before being cleaned up; otherwise mark "missing".
    return {
      state: fallbackState === "merged" ? "merged" : "missing",
      branch: fallbackBranch || null,
    };
  }
  return {
    state: fallbackState ?? null,
    branch: fallbackBranch ?? null,
  };
}

export function useWorkerWorktreeStatus(params: {
  workerSessionId: string;
  projectId?: string;
  worktreePath?: string | null;
  fallbackState?: BotWorkerWorktreeState | null;
  fallbackBranch?: string | null;
}) {
  const { workerSessionId, projectId, worktreePath, fallbackState, fallbackBranch } = params;
  const repoPath = useSessionStore((s) => {
    const resolvedProjectId = projectId ?? s.orchWorkersById[workerSessionId]?.projectId;
    if (!resolvedProjectId) return null;
    return s.projects.find((p) => p.id === resolvedProjectId)?.path ?? null;
  });
  const worktrees = useSessionStore((s) =>
    repoPath ? s.worktreeInfoByRepo[repoPath]?.worktrees : undefined,
  );
  const gitVersion = useSessionStore((s) =>
    repoPath ? (s.gitChangeVersionByRepo[repoPath] ?? 0) : 0,
  );
  const ensureWorktreeInfo = useSessionStore((s) => s.ensureWorktreeInfo);

  useEffect(() => {
    if (isWebTransport || !repoPath || !worktreePath) return;
    void ensureWorktreeInfo(repoPath);
  }, [repoPath, worktreePath, gitVersion, ensureWorktreeInfo]);

  const resolved = useMemo(
    () =>
      resolveLiveWorktreeStatus({
        worktrees,
        worktreePath,
        fallbackState,
        fallbackBranch,
      }),
    [worktrees, worktreePath, fallbackState, fallbackBranch],
  );

  const canMerge = Boolean(
    repoPath &&
      worktreePath &&
      (resolved.state === "dirty" || resolved.state === "unmerged"),
  );

  return {
    repoPath,
    state: resolved.state,
    branch: resolved.branch,
    canMerge,
  };
}

function stateLabelKey(state: BotWorkerWorktreeState) {
  switch (state) {
    case "dirty":
      return "bots.workers.wtDirty" as const;
    case "unmerged":
      return "bots.workers.wtUnmerged" as const;
    case "merged":
      return "bots.workers.wtMerged" as const;
    case "missing":
      return "bots.workers.wtMissing" as const;
  }
}

export const BotWorktreeControls = memo(function BotWorktreeControls({
  workerSessionId,
  projectId,
  worktreePath,
  fallbackState,
  fallbackBranch,
  running = false,
  compact = false,
  hideMergeButton = false,
}: {
  workerSessionId: string;
  projectId?: string;
  worktreePath: string | null | undefined;
  fallbackState?: BotWorkerWorktreeState | null;
  fallbackBranch?: string | null;
  running?: boolean;
  compact?: boolean;
  hideMergeButton?: boolean;
}) {
  const { t } = useI18n();
  const ensureWorktreeInfo = useSessionStore((s) => s.ensureWorktreeInfo);
  const { repoPath, state, branch, canMerge } = useWorkerWorktreeStatus({
    workerSessionId,
    projectId,
    worktreePath,
    fallbackState,
    fallbackBranch,
  });

  const [merging, setMerging] = useState(false);
  const [mergeDialogOpen, setMergeDialogOpen] = useState(false);
  const [removeDialogOpen, setRemoveDialogOpen] = useState(false);

  if (!worktreePath || (!state && compact)) return null;

  const stateLabel = state ? t(stateLabelKey(state)) : t("bots.workerHeader.worktree");
  const tooltip = state
    ? t("bots.worktree.stateTooltip", {
        state: stateLabel,
        branch: branch ? ` (${branch})` : "",
        path: worktreePath,
      })
    : worktreePath;

  const badgeClass =
    state === "dirty"
      ? "border-warning/35 bg-warning/12 text-warning"
      : state === "unmerged"
        ? "border-accent/35 bg-accent/12 text-accent-strong"
        : state === "merged"
          ? "border-success/30 bg-success/10 text-success"
          : state === "missing"
            ? "border-edge/70 bg-content/[0.05] text-content-subtle"
            : "border-success/30 bg-success/10 text-success";

  const handleQuickMerge = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!repoPath || !worktreePath || merging || running) return;
    setMerging(true);
    try {
      const res = await api.git.worktreeMergeBack({ repoPath, worktreePath });
      if (!res.ok) {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.worktree.quickMergeFailed", {
            error: res.error ?? t("ide.git.mergeFailed"),
          }),
          dedupKey: `wt-merge-err:${worktreePath}`,
        });
        return;
      }
      if (res.conflict) {
        useToastStore.getState().push({
          kind: "warning",
          title: t("bots.worktree.quickMergeConflict"),
          dedupKey: `wt-merge-conflict:${worktreePath}`,
        });
        setMergeDialogOpen(true);
        return;
      }
      void ensureWorktreeInfo(repoPath);
      useToastStore.getState().push({
        kind: "info",
        title: t("bots.worktree.quickMergeSuccess", {
          branch: res.targetBranch ?? "HEAD",
        }),
        ...(res.committedChanges
          ? { body: t("bots.worktree.quickMergeAutoCommitted") }
          : {}),
        actionLabel: t("bots.worktree.cleanupAction"),
        onAction: () => setRemoveDialogOpen(true),
        dedupKey: `wt-merge-ok:${worktreePath}`,
        duration: 8000,
      });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("bots.worktree.quickMergeFailed", {
          error: (err as Error).message || t("ide.git.mergeFailed"),
        }),
        dedupKey: `wt-merge-err:${worktreePath}`,
      });
    } finally {
      setMerging(false);
    }
  };

  return (
    <>
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-full border font-medium leading-none",
          compact ? "px-1.5 py-[2.5px] text-[10px]" : "px-2 py-0.5 text-[10px]",
          badgeClass,
        )}
        title={tooltip}
        onClick={(e) => e.stopPropagation()}
      >
        {state === "merged" && <IconCheck size={10} stroke={2.6} className="shrink-0" />}
        <span>{stateLabel}</span>
      </span>

      {canMerge && !hideMergeButton && !isWebTransport && (
        <button
          type="button"
          disabled={merging || running}
          onClick={(e) => void handleQuickMerge(e)}
          title={running ? t("bots.workers.mergeRunningTip") : t("bots.worktree.quickMergeTip")}
          aria-label={t("bots.worktree.quickMerge")}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-md border border-accent/40 bg-accent/12 font-medium text-accent-strong transition-colors hover:bg-accent/20 disabled:cursor-not-allowed disabled:opacity-55",
            compact ? "h-5 px-1.5 text-[10px]" : "h-[22px] px-2 text-[10.5px]",
          )}
        >
          {merging ? (
            <IconLoader2 size={10.5} className="shrink-0 animate-spin" />
          ) : (
            <IconGitMerge size={11} className="shrink-0" />
          )}
          <span>
            {merging
              ? t("bots.worktree.quickMerging")
              : compact
                ? t("bots.worktree.quickMergeCompact")
                : t("bots.worktree.quickMerge")}
          </span>
        </button>
      )}

      {mergeDialogOpen && repoPath && (
        <WorktreeMergeBackDialog
          open={mergeDialogOpen}
          onOpenChange={(next) => {
            setMergeDialogOpen(next);
            if (!next) void ensureWorktreeInfo(repoPath);
          }}
          sessionId={workerSessionId}
          worktreePath={worktreePath}
          repoPath={repoPath}
          onMerged={() => void ensureWorktreeInfo(repoPath)}
          onRemoved={() => void ensureWorktreeInfo(repoPath)}
        />
      )}

      {removeDialogOpen && repoPath && (
        <WorktreeRemoveDialog
          open={removeDialogOpen}
          onOpenChange={(next) => {
            setRemoveDialogOpen(next);
            if (!next) void ensureWorktreeInfo(repoPath);
          }}
          repoPath={repoPath}
          worktreePath={worktreePath}
          onRemoved={() => void ensureWorktreeInfo(repoPath)}
        />
      )}
    </>
  );
});
