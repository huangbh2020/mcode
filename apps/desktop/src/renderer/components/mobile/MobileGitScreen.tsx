/**
 * MobileGitScreen — the mobile git panel (web/phone shell).
 *
 * Mirrors desktop `GitPanel` + `GitRepoCard` with mobile-first ergonomics:
 *  - Consumes `useActiveFilesWorkspace()` so Bot sessions support switching
 *    across bound/authorized projects and materialized Worker worktrees
 *    (excluding Bot home dir, which is never a git repo).
 *  - Also recognizes active Bot Worker sessions (`kind === "bot-worker"`),
 *    defaulting straight to that Worker's worktree checkout while allowing
 *    switching across the owning Bot's git workspaces.
 *  - Contextual Worktree banner + dedicated Worktrees sub-tab (`变更` /
 *    `已暂存` / `历史` / `工作树`) with one-tap Merge Back and Clean Up via
 *    the shared `WorktreeMergeBackDialog` / `WorktreeRemoveDialog`.
 *  - Single-row branch cockpit (branch sheet, pull/push/sync, refresh),
 *    inline + fullscreen diff viewer, commit history, and AI commit-message
 *    generation. All labels and messages are fully bilingual (zh/en).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useSessionStore, selectActiveEnvPath } from "@renderer/stores/sessionStore.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { cn } from "@renderer/lib/cn.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import {
  buildBotFileWorkspaceOptions,
  buildWorktreeBucketKey,
  normalizeWorkspacePath,
  resolveSelectedBotWorkspace,
  type BotFileWorkspaceOption,
} from "@renderer/lib/botFileWorkspaces.js";
import { collectBotWorkerSessions } from "@renderer/components/bots/botPendingAttention.js";
import { BotWorkspaceSwitcher } from "@renderer/components/ide/BotWorkspaceSwitcher.js";
import {
  WorktreeMergeBackDialog,
  WorktreeRemoveDialog,
} from "@renderer/components/chat/WorktreeMergeBack.js";
import type {
  GitRepo,
  GitStatusResult,
  GitStatusCode,
  GitBranchInfo,
  GitBranchListResult,
  GitCommitInfo,
  GitCommitDetail,
  GitWorktreeInfo,
} from "@contracts/ipc";
import { basename, dirname } from "@renderer/lib/path.js";
import {
  IconGitBranch,
  IconGitFork,
  IconGitMerge,
  IconRefresh,
  IconX,
  IconLoader2,
  IconArrowDown,
  IconArrowUp,
  IconArrowsExchange,
  IconCheck,
  IconSparkles,
  IconCopy,
  IconChevronDown,
  IconChevronLeft,
  IconTag,
  IconPlus,
  IconMinus,
  IconArrowsMaximize,
  IconTrash,
  IconSettings,
} from "@renderer/lib/icons.js";
import { copyText } from "@renderer/lib/clipboard.js";
import { browserUuid } from "@renderer/lib/uuid.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";
import { useMobileBackHandler } from "@renderer/hooks/useMobileBackStack.js";
import { formatRelativeTime } from "@renderer/lib/time.js";
import { parsePatch, PatchRows, type PatchRow } from "./PatchView.js";

const EMPTY_OPTIONS: BotFileWorkspaceOption[] = [];

const STATUS_LABEL_KEY: Partial<Record<GitStatusCode, MessageId>> = {
  modified: "layout.mobile.gitStatusM",
  added: "layout.mobile.gitStatusA",
  deleted: "layout.mobile.gitStatusD",
  renamed: "layout.mobile.gitStatusR",
  copied: "layout.mobile.gitStatusC",
  unmerged: "layout.mobile.gitStatusU",
  ignored: "layout.mobile.gitStatusI",
};

const STATUS_COLOR: Record<string, string> = {
  deleted: "bg-danger/15 text-danger",
  added: "bg-accent/15 text-accent",
  unmerged: "bg-warning/15 text-warning",
  untracked: "bg-surface-hover text-content-muted",
  modified: "bg-surface-hover text-content-muted",
  renamed: "bg-surface-hover text-content-muted",
  copied: "bg-surface-hover text-content-muted",
};

function worktreeStatusBadge(wt: GitWorktreeInfo): {
  labelKey: MessageId;
  className: string;
} {
  if (wt.missing) {
    return {
      labelKey: "ide.files.workspace.wtMissing",
      className: "bg-danger/15 text-danger",
    };
  }
  if (wt.dirty) {
    return {
      labelKey: "ide.files.workspace.wtDirty",
      className: "bg-warning/15 text-warning",
    };
  }
  if (wt.merged) {
    return {
      labelKey: "ide.files.workspace.wtMerged",
      className: "bg-success/15 text-success",
    };
  }
  return {
    labelKey: "ide.files.workspace.wtUnmerged",
    className: "bg-accent/15 text-accent-strong",
  };
}

export function MobileGitScreen() {
  const { t } = useI18n();
  const commitGenModel = useSessionStore((s) => s.commitGenModel);
  const commitGenPrompt = useSessionStore((s) => s.commitGenPrompt);
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const activeSession = useSessionStore((s) =>
    s.activeSessionId ? (s.getSessionById(s.activeSessionId) ?? null) : null,
  );
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const worktreeInfoByRepo = useSessionStore((s) => s.worktreeInfoByRepo);
  const setBotFileWorkspace = useSessionStore((s) => s.setBotFileWorkspace);
  const ensureWorktreeInfo = useSessionStore((s) => s.ensureWorktreeInfo);
  const regularEnvPath = useSessionStore(selectActiveEnvPath);

  const bots = useBotStore((s) => s.bots);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const openBotDetail = useBotStore((s) => s.openBotDetail);

  const {
    isBotContext,
    bot: activeContextBot,
    options: botWorkspaceOptions,
    activeOption: activeBotOption,
  } = useActiveFilesWorkspace();

  const isBotWorkerSession =
    !isBotContext && activeSession?.kind === "bot-worker" && Boolean(activeSession.botId);

  const workerOwningBot = useMemo(
    () =>
      isBotWorkerSession && activeSession?.botId
        ? (bots.find((b) => b.id === activeSession.botId) ?? null)
        : null,
    [isBotWorkerSession, activeSession?.botId, bots],
  );

  // For Bot Worker sessions, build the owning Bot's git workspace list (projects
  // + Worker worktrees, excluding bot-home) so the user can inspect the active
  // Worker's worktree by default OR switch to the parent project / sibling worktrees.
  const workerGitWorkspaceOptions = useMemo<BotFileWorkspaceOption[]>(() => {
    if (!workerOwningBot) return EMPTY_OPTIONS;
    const workers = Array.from(
      collectBotWorkerSessions(workerOwningBot.id, sessionsByBot, orchWorkersById).values(),
    );
    return buildBotFileWorkspaceOptions({
      bot: workerOwningBot,
      botHomePath: null,
      projects,
      workerSessions: workers,
      worktreeInfoByRepo,
    });
  }, [workerOwningBot, sessionsByBot, orchWorkersById, projects, worktreeInfoByRepo]);

  const [workerSelectedWsId, setWorkerSelectedWsId] = useState<string | null>(null);
  useEffect(() => {
    if (!isBotWorkerSession || !activeSession) {
      setWorkerSelectedWsId(null);
      return;
    }
    const preferred = activeSession.worktreePath
      ? buildWorktreeBucketKey(activeSession.worktreePath)
      : activeSession.projectId;
    setWorkerSelectedWsId(preferred);
  }, [isBotWorkerSession, activeSession?.id, activeSession?.worktreePath, activeSession?.projectId]);

  // Bot home folders (`~/.mcode/bots/<slug>`) are never git repositories;
  // exclude them from the Git switcher just like desktop `GitPanel`.
  const effectiveBot = isBotContext ? activeContextBot : workerOwningBot;
  const showBotSwitcher = Boolean(effectiveBot && (isBotContext || isBotWorkerSession));

  const gitWorkspaceOptions = useMemo<BotFileWorkspaceOption[]>(() => {
    if (isBotContext) {
      return botWorkspaceOptions.filter((o) => o.kind !== "bot-home");
    }
    if (isBotWorkerSession) {
      return workerGitWorkspaceOptions;
    }
    return EMPTY_OPTIONS;
  }, [isBotContext, isBotWorkerSession, botWorkspaceOptions, workerGitWorkspaceOptions]);

  const activeGitOption = useMemo(() => {
    if (!showBotSwitcher) return null;
    const selectedId = isBotContext ? (activeBotOption?.id ?? null) : workerSelectedWsId;
    return resolveSelectedBotWorkspace(gitWorkspaceOptions, selectedId);
  }, [showBotSwitcher, isBotContext, activeBotOption?.id, workerSelectedWsId, gitWorkspaceOptions]);

  const envPath = showBotSwitcher
    ? (activeGitOption?.path ?? (isBotWorkerSession ? regularEnvPath : null))
    : regularEnvPath;

  const handleSelectBotWorkspace = useCallback(
    (opt: BotFileWorkspaceOption) => {
      if (isBotContext && activeContextBot) {
        setBotFileWorkspace(activeContextBot.id, opt.id);
      } else if (isBotWorkerSession) {
        setWorkerSelectedWsId(opt.id);
      }
    },
    [isBotContext, activeContextBot, isBotWorkerSession, setBotFileWorkspace],
  );

  const [repos, setRepos] = useState<GitRepo[]>([]);
  const [repoPath, setRepoPath] = useState<string | null>(null);
  const [reposLoading, setReposLoading] = useState(true);
  const [status, setStatus] = useState<GitStatusResult | null>(null);
  const [tab, setTab] = useState<"changes" | "staged" | "history" | "worktrees">("changes");
  const [commits, setCommits] = useState<GitCommitInfo[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [expandedCommit, setExpandedCommit] = useState<string | null>(null);
  const [commitDetails, setCommitDetails] = useState<Record<string, GitCommitDetail | null>>({});
  const [message, setMessage] = useState("");
  const msgRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const ta = msgRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 18;
    ta.style.height = `${Math.max(Math.min(ta.scrollHeight, lineHeight * 4), 30)}px`;
  }, [message]);

  const [busy, setBusy] = useState<string | null>(null);
  const [genLoading, setGenLoading] = useState(false);
  const genCancelledRef = useRef(false);
  const genRequestIdRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [diffPath, setDiffPath] = useState<{ path: string; staged: boolean } | null>(null);
  const [expandedDiffKey, setExpandedDiffKey] = useState<string | null>(null);
  const [inlineDiffCache, setInlineDiffCache] = useState<Record<string, PatchRow[] | null>>({});
  const [branchSheetOpen, setBranchSheetOpen] = useState(false);

  // Worktree list & dialogs (shared across the active worktree strip and Worktrees tab).
  const [worktrees, setWorktrees] = useState<GitWorktreeInfo[]>([]);
  const [worktreesLoading, setWorktreesLoading] = useState(false);
  const [mergeDialogTarget, setMergeDialogTarget] = useState<{
    repoPath: string;
    worktreePath: string;
    sessionId: string | null;
  } | null>(null);
  const [removeDialogTarget, setRemoveDialogTarget] = useState<{
    repoPath: string;
    worktreePath: string;
  } | null>(null);

  const discoverSeqRef = useRef(0);
  const discover = useCallback(async () => {
    const seq = ++discoverSeqRef.current;
    if (!envPath) {
      setRepos([]);
      setRepoPath(null);
      setReposLoading(false);
      return;
    }
    setReposLoading(true);
    setError(null);
    try {
      const res = await api.git.discoverRepos({ projectPath: envPath });
      if (discoverSeqRef.current !== seq) return;
      setRepos(res.repos);
      setRepoPath(res.repos.length > 0 ? res.repos[0].path : null);
    } catch (err) {
      if (discoverSeqRef.current !== seq) return;
      setRepos([]);
      setRepoPath(null);
      setError((err as Error).message);
    } finally {
      if (discoverSeqRef.current === seq) setReposLoading(false);
    }
  }, [envPath]);

  useEffect(() => {
    setRepoPath(null);
    setStatus(null);
    setExpandedDiffKey(null);
    setInlineDiffCache({});
    void discover();
  }, [discover]);

  // Identify the parent/host repository path for worktree listing & merge-back.
  const activeWorktreeParentRepo = useMemo(() => {
    if (activeGitOption?.kind === "worktree" && activeGitOption.projectId) {
      return projects.find((p) => p.id === activeGitOption.projectId)?.path ?? null;
    }
    if (isBotWorkerSession && activeSession?.worktreePath && activeSession.projectId) {
      return projects.find((p) => p.id === activeSession.projectId)?.path ?? null;
    }
    if (!showBotSwitcher && activeProjectId && envPath) {
      const proj = projects.find((p) => p.id === activeProjectId);
      if (proj && normalizeWorkspacePath(proj.path) !== normalizeWorkspacePath(envPath)) {
        return proj.path;
      }
    }
    return null;
  }, [
    activeGitOption,
    isBotWorkerSession,
    activeSession?.worktreePath,
    activeSession?.projectId,
    showBotSwitcher,
    activeProjectId,
    envPath,
    projects,
  ]);

  const activeWorktreePath = useMemo(() => {
    if (activeGitOption?.kind === "worktree") return activeGitOption.path;
    if (isBotWorkerSession && activeSession?.worktreePath && !activeGitOption) {
      return activeSession.worktreePath;
    }
    if (activeWorktreeParentRepo && envPath) return envPath;
    return null;
  }, [activeGitOption, isBotWorkerSession, activeSession?.worktreePath, activeWorktreeParentRepo, envPath]);

  const worktreeHostRepoPath = activeWorktreeParentRepo ?? repoPath;

  const refresh = useCallback(async () => {
    if (!repoPath) return;
    try {
      const res = await api.git.status({ repoPath });
      setStatus(res.status);
      setInlineDiffCache({});
    } catch (err) {
      setError((err as Error).message);
    }
  }, [repoPath]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const gitChangeVersion = useSessionStore(
    (s) => (repoPath ? s.gitChangeVersionByRepo[repoPath] ?? 0 : 0),
  );
  const hostGitChangeVersion = useSessionStore(
    (s) => (worktreeHostRepoPath ? s.gitChangeVersionByRepo[worktreeHostRepoPath] ?? 0 : 0),
  );

  useEffect(() => {
    void refresh();
  }, [gitChangeVersion, refresh]);

  // Keep worktrees hydrated for the active host repo (powers both the active
  // worktree banner, the Worktrees tab, and BotWorkspaceSwitcher badges).
  const loadWorktrees = useCallback(async () => {
    if (!worktreeHostRepoPath) {
      setWorktrees([]);
      return;
    }
    setWorktreesLoading(true);
    try {
      const res = await api.git.worktreeList({ repoPath: worktreeHostRepoPath });
      setWorktrees(res.worktrees);
      void ensureWorktreeInfo(worktreeHostRepoPath);
    } catch {
      setWorktrees([]);
    } finally {
      setWorktreesLoading(false);
    }
  }, [worktreeHostRepoPath, ensureWorktreeInfo]);

  useEffect(() => {
    void loadWorktrees();
  }, [loadWorktrees, hostGitChangeVersion]);

  const linkedWorktrees = useMemo(
    () => worktrees.filter((w) => !w.main),
    [worktrees],
  );

  const activeWorktreeInfo = useMemo(() => {
    if (!activeWorktreePath) return null;
    const norm = normalizeWorkspacePath(activeWorktreePath);
    return linkedWorktrees.find((w) => normalizeWorkspacePath(w.path) === norm) ?? null;
  }, [activeWorktreePath, linkedWorktrees]);

  // Same staged/unstaged split as the desktop GitRepoCard.
  const staged = useMemo(
    () => status?.files.filter((f) => f.index !== "unmodified" && f.index !== "untracked") ?? [],
    [status],
  );
  const unstaged = useMemo(
    () => status?.files.filter((f) => f.workingTree !== "unmodified" || f.index === "untracked") ?? [],
    [status],
  );
  const list = tab === "changes" ? unstaged : staged;

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await fn();
      await refresh();
      if (worktreeHostRepoPath) void loadWorktrees();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const toast = (title: string) =>
    useToastStore.getState().push({ kind: "info", title, duration: 3000 });

  const stage = (path: string) =>
    run("stage", () => api.git.stage({ repoPath: repoPath!, filePaths: [path] }));
  const unstage = (path: string) =>
    run("unstage", () => api.git.unstage({ repoPath: repoPath!, filePaths: [path] }));
  const stageAll = () => {
    if (!repoPath || unstaged.length === 0) return;
    void run("stage-all", () =>
      api.git.stage({ repoPath, filePaths: unstaged.map((f) => f.path) }),
    );
  };
  const unstageAll = () => {
    if (!repoPath || staged.length === 0) return;
    void run("unstage-all", () =>
      api.git.unstage({ repoPath, filePaths: staged.map((f) => f.path) }),
    );
  };

  useEffect(() => {
    if (tab !== "history" || !repoPath) return;
    let cancelled = false;
    setHistoryLoading(true);
    void api.git
      .log({ repoPath, limit: 25 })
      .then((res) => {
        if (!cancelled) setCommits(res.commits);
      })
      .catch(() => {
        if (!cancelled) setCommits([]);
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [tab, repoPath, gitChangeVersion]);

  const toggleCommitDetail = (hash: string) => {
    if (expandedCommit === hash) {
      setExpandedCommit(null);
      return;
    }
    setExpandedCommit(hash);
    if (!repoPath || commitDetails[hash] !== undefined) return;
    void api.git
      .showCommit({ repoPath, commitHash: hash })
      .then((detail) => {
        setCommitDetails((prev) => ({ ...prev, [hash]: detail }));
      })
      .catch(() => {
        setCommitDetails((prev) => ({ ...prev, [hash]: null }));
      });
  };

  const commit = (andPush: boolean) =>
    run(andPush ? "commit+push" : "commit", async () => {
      if (!message.trim()) {
        setError(t("layout.mobile.gitCommitNeedMsg"));
        setBusy(null);
        return;
      }
      const res = await api.git.commit({ repoPath: repoPath!, message: message.trim() });
      if (!res.ok) throw new Error(res.error ?? t("ide.git.commitFailed"));
      setMessage("");
      toast(t("layout.mobile.gitCommitted"));
      if (andPush) {
        const pushRes = await api.git.push({ repoPath: repoPath! });
        if (!pushRes.ok) throw new Error(pushRes.error ?? t("ide.git.pushFailed"));
        toast(t("layout.mobile.gitPushed"));
      }
    });

  const pull = () =>
    run("pull", async () => {
      const res = await api.git.pull({ repoPath: repoPath! });
      if (!res.ok) throw new Error(res.error ?? t("ide.git.pullFailed"));
      if (res.conflict) {
        setError(t("layout.mobile.gitPullConflict", { n: res.conflictedFiles?.length ?? 0 }));
        return;
      }
      toast(t("layout.mobile.gitPulled"));
    });

  const push = () =>
    run("push", async () => {
      const res = await api.git.push({ repoPath: repoPath! });
      if (!res.ok) throw new Error(res.error ?? t("ide.git.pushFailed"));
      toast(t("layout.mobile.gitPushDone"));
    });

  const sync = () =>
    run("sync", async () => {
      const pullRes = await api.git.pull({ repoPath: repoPath! });
      if (!pullRes.ok) throw new Error(pullRes.error ?? t("ide.git.pullFailed"));
      if (pullRes.conflict) {
        setError(t("layout.mobile.gitPullConflict", { n: pullRes.conflictedFiles?.length ?? 0 }));
        return;
      }
      const pushRes = await api.git.push({ repoPath: repoPath! });
      if (!pushRes.ok) throw new Error(pushRes.error ?? t("ide.git.pushFailed"));
      toast(t("layout.mobile.gitSyncDone"));
    });

  const generate = async () => {
    setGenLoading(true);
    genCancelledRef.current = false;
    setError(null);
    const requestId = browserUuid();
    genRequestIdRef.current = requestId;
    try {
      let customModelId: string | null = null;
      let customModelRole: string | null = null;
      if (commitGenModel) {
        const colonIdx = commitGenModel.lastIndexOf(":");
        if (colonIdx > 0) {
          customModelId = commitGenModel.slice(0, colonIdx);
          customModelRole = commitGenModel.slice(colonIdx + 1);
        } else {
          customModelId = commitGenModel;
        }
      }
      if (!customModelId) {
        setError(t("layout.mobile.gitNoGenModel"));
        return;
      }
      const res = await api.git.generateCommitMessage({
        repoPath: repoPath!,
        customModelId,
        customModelRole,
        prompt: commitGenPrompt,
        requestId,
      });
      if (genCancelledRef.current) return;
      if (res.ok && res.message) setMessage(res.message);
      else if (!res.ok) setError(res.error ?? t("ide.git.genFailed"));
    } catch (err) {
      if (!genCancelledRef.current) setError((err as Error).message);
    } finally {
      genRequestIdRef.current = null;
      setGenLoading(false);
    }
  };

  const stopGenerate = () => {
    genCancelledRef.current = true;
    const id = genRequestIdRef.current;
    if (id) void api.git.cancelGenerateCommitMessage({ requestId: id }).catch(() => {});
    setGenLoading(false);
  };

  const toggleInlineDiff = (filePath: string, stagedFlag: boolean) => {
    const key = `${stagedFlag ? "s" : "u"}:${filePath}`;
    if (expandedDiffKey === key) {
      setExpandedDiffKey(null);
      return;
    }
    setExpandedDiffKey(key);
    if (!repoPath || inlineDiffCache[key] !== undefined) return;
    void api.git
      .diff({ repoPath, filePath, staged: stagedFlag })
      .then((res) => {
        setInlineDiffCache((prev) => ({ ...prev, [key]: parsePatch(res.patch) }));
      })
      .catch(() => {
        setInlineDiffCache((prev) => ({ ...prev, [key]: [] }));
      });
  };

  const statusBadgeText = (code: GitStatusCode): string => {
    if (code === "untracked") return "?";
    if (code === "unmodified") return "";
    const key = STATUS_LABEL_KEY[code];
    return key ? t(key) : "?";
  };

  const switcherBar = showBotSwitcher ? (
    <BotWorkspaceSwitcher
      options={gitWorkspaceOptions}
      activeOption={activeGitOption}
      onSelect={handleSelectBotWorkspace}
    />
  ) : null;

  const canMergeActiveWorktree = Boolean(
    activeWorktreeParentRepo &&
      activeWorktreePath &&
      activeWorktreeInfo &&
      !activeWorktreeInfo.missing &&
      (activeWorktreeInfo.dirty || !activeWorktreeInfo.merged),
  );

  const handleInspectWorktree = (wtPath: string) => {
    if (!showBotSwitcher) return;
    const norm = normalizeWorkspacePath(wtPath);
    const match = gitWorkspaceOptions.find((o) => normalizeWorkspacePath(o.path) === norm);
    if (match) {
      handleSelectBotWorkspace(match);
      setTab("changes");
    }
  };

  const handleAfterWorktreeMutate = () => {
    void refresh();
    void loadWorktrees();
    if (worktreeHostRepoPath) void ensureWorktreeInfo(worktreeHostRepoPath);
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface">
      {switcherBar}

      {!envPath ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <IconGitBranch size={22} className="text-content-subtle" />
          <p className="max-w-xs text-xs leading-relaxed text-content-subtle">
            {showBotSwitcher
              ? t("ide.files.workspace.emptyProjectsHint")
              : t("layout.mobile.filesNoProject")}
          </p>
          {showBotSwitcher && effectiveBot && (
            <button
              type="button"
              onClick={() => openBotDetail(effectiveBot.id, "settings")}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-edge bg-surface-card px-3 text-xs font-medium text-content active:bg-surface-hover"
            >
              <IconSettings size={13} />
              <span>{t("layout.mobile.gitOpenBotSettings")}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* Active Worktree quick status + Merge Back / Clean up strip */}
          {activeWorktreePath && activeWorktreeParentRepo && (
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge/75 bg-accent/[0.06] px-2.5 py-1.5">
              <div className="flex min-w-0 flex-1 items-center gap-1.5">
                <IconGitFork size={13} className="shrink-0 text-warning" />
                <span className="truncate font-mono text-[11px] font-semibold text-content">
                  {activeWorktreeInfo?.branch || basename(activeWorktreePath)}
                </span>
                {activeWorktreeInfo && (() => {
                  const badge = worktreeStatusBadge(activeWorktreeInfo);
                  return (
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-semibold leading-none",
                        badge.className,
                      )}
                    >
                      {t(badge.labelKey)}
                    </span>
                  );
                })()}
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {canMergeActiveWorktree && (
                  <button
                    type="button"
                    onClick={() =>
                      setMergeDialogTarget({
                        repoPath: activeWorktreeParentRepo,
                        worktreePath: activeWorktreePath,
                        sessionId: activeSessionId,
                      })
                    }
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-accent/40 bg-accent/14 px-2 text-[10.5px] font-semibold text-accent-strong active:opacity-80"
                  >
                    <IconGitMerge size={11.5} />
                    <span>{t("layout.mobile.gitWorktreeMerge")}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setRemoveDialogTarget({
                      repoPath: activeWorktreeParentRepo,
                      worktreePath: activeWorktreePath,
                    })
                  }
                  aria-label={t("layout.mobile.gitWorktreeRemove")}
                  title={t("layout.mobile.gitWorktreeRemove")}
                  className="flex h-6 w-6 items-center justify-center rounded-md border border-edge bg-surface-card text-content-muted active:bg-surface-hover"
                >
                  <IconTrash size={12} />
                </button>
              </div>
            </div>
          )}

          {/* Repo selector (only when multiple git repos live under this workspace) */}
          {repos.length > 1 && (
            <div className="shrink-0 border-b border-edge/70 px-2 py-1">
              <select
                value={repoPath ?? ""}
                onChange={(e) => setRepoPath(e.target.value)}
                className="h-7 w-full rounded-lg border border-input-edge bg-surface-card px-2 text-xs text-content outline-none"
              >
                {repos.map((r) => (
                  <option key={r.path} value={r.path}>
                    {r.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/* Single-row 38px branch cockpit: [branch ▾ ↑↓] [Pull] [Push] [Sync] [Refresh] */}
          {status && (
            <div className="flex h-[38px] shrink-0 items-center gap-1 border-b border-edge/80 bg-surface px-2">
              <button
                type="button"
                onClick={() => setBranchSheetOpen(true)}
                disabled={!!busy || !repoPath}
                title={t("ide.git.switchBranch")}
                className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-lg border border-edge bg-surface-card px-2 text-left active:bg-surface-hover disabled:opacity-50"
              >
                <IconGitBranch size={13} className="shrink-0 text-accent" />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] font-semibold text-content">
                  {status.branch || t("ide.git.noBranches")}
                </span>
                {status.ahead > 0 && (
                  <span className="flex shrink-0 items-center text-[10px] font-semibold tabular-nums text-accent">
                    ↑{status.ahead}
                  </span>
                )}
                {status.behind > 0 && (
                  <span className="flex shrink-0 items-center text-[10px] font-semibold tabular-nums text-warning">
                    ↓{status.behind}
                  </span>
                )}
                <IconChevronDown size={12} className="shrink-0 text-content-subtle" />
              </button>

              <button
                type="button"
                onClick={() => void pull()}
                disabled={!!busy || !repoPath}
                title={t("layout.mobile.gitPull")}
                aria-label={t("layout.mobile.gitPull")}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-edge bg-surface-card text-content-muted active:bg-surface-hover disabled:opacity-50"
              >
                {busy === "pull" ? <IconLoader2 size={12} className="animate-spin" /> : <IconArrowDown size={13} />}
              </button>
              <button
                type="button"
                onClick={() => void push()}
                disabled={!!busy || !repoPath}
                title={t("layout.mobile.gitPush")}
                aria-label={t("layout.mobile.gitPush")}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-edge bg-surface-card text-content-muted active:bg-surface-hover disabled:opacity-50"
              >
                {busy === "push" ? <IconLoader2 size={12} className="animate-spin" /> : <IconArrowUp size={13} />}
              </button>
              <button
                type="button"
                onClick={() => void sync()}
                disabled={!!busy || !repoPath}
                className="flex h-7 shrink-0 items-center gap-1 rounded-lg bg-accent/14 px-2 text-[11px] font-semibold text-accent active:opacity-80 disabled:opacity-50"
              >
                {busy === "sync" ? <IconLoader2 size={12} className="animate-spin" /> : <IconArrowsExchange size={12} />}
                <span>{t("layout.mobile.gitSync")}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  void refresh();
                  void loadWorktrees();
                }}
                disabled={!!busy}
                aria-label={t("ide.git.refreshStatus")}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover disabled:opacity-50"
              >
                <IconRefresh size={13} />
              </button>
            </div>
          )}

          {reposLoading ? (
            <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-content-subtle">
              <IconLoader2 size={18} className="animate-spin" />
            </div>
          ) : repos.length === 0 ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-6 text-center text-xs text-content-subtle">
              <span>{t("layout.mobile.gitNoRepo")}</span>
              <button
                type="button"
                onClick={() => void discover()}
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-edge bg-surface-card px-2.5 text-[11px] font-medium text-content-muted active:bg-surface-hover"
              >
                <IconRefresh size={12} />
                <span>{t("ide.git.rescan")}</span>
              </button>
            </div>
          ) : (
            <>
              {/* Merged 34px segmented tabs + inline bulk stage/unstage */}
              <div className="flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-edge/70 bg-surface-muted/45 px-2">
                <div className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto text-[11px]">
                  <button
                    type="button"
                    onClick={() => setTab("changes")}
                    className={cn(
                      "h-6 shrink-0 rounded-md px-2 font-semibold transition-colors",
                      tab === "changes" ? "bg-surface text-content shadow-xs" : "text-content-subtle",
                    )}
                  >
                    {t("layout.mobile.gitTabChanges")}{" "}
                    {unstaged.length > 0 && <span className="tabular-nums">{unstaged.length}</span>}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab("staged")}
                    className={cn(
                      "h-6 shrink-0 rounded-md px-2 font-semibold transition-colors",
                      tab === "staged" ? "bg-surface text-content shadow-xs" : "text-content-subtle",
                    )}
                  >
                    {t("layout.mobile.gitStaged")}{" "}
                    {staged.length > 0 && <span className="tabular-nums">{staged.length}</span>}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab("history")}
                    className={cn(
                      "h-6 shrink-0 rounded-md px-2 font-semibold transition-colors",
                      tab === "history" ? "bg-surface text-content shadow-xs" : "text-content-subtle",
                    )}
                  >
                    {t("layout.mobile.gitTabHistory")}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab("worktrees")}
                    className={cn(
                      "h-6 shrink-0 rounded-md px-2 font-semibold transition-colors",
                      tab === "worktrees" ? "bg-surface text-content shadow-xs" : "text-content-subtle",
                    )}
                  >
                    {t("layout.mobile.gitTabWorktrees")}{" "}
                    {linkedWorktrees.length > 0 && (
                      <span className="tabular-nums">{linkedWorktrees.length}</span>
                    )}
                  </button>
                </div>

                {tab === "changes" && unstaged.length > 0 && (
                  <button
                    type="button"
                    onClick={stageAll}
                    disabled={!!busy}
                    className="h-6 shrink-0 rounded-md bg-accent/12 px-2 text-[10.5px] font-semibold text-accent active:opacity-80 disabled:opacity-40"
                  >
                    {t("layout.mobile.gitStageAll")}
                  </button>
                )}
                {tab === "staged" && staged.length > 0 && (
                  <button
                    type="button"
                    onClick={unstageAll}
                    disabled={!!busy}
                    className="h-6 shrink-0 rounded-md bg-surface-hover px-2 text-[10.5px] font-semibold text-content-muted active:opacity-80 disabled:opacity-40"
                  >
                    {t("layout.mobile.gitUnstageAll")}
                  </button>
                )}
              </div>

              {/* Body: dense file list with inline diff preview, commit history, or linked worktrees */}
              <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                {tab === "worktrees" ? (
                  worktreesLoading && linkedWorktrees.length === 0 ? (
                    <div className="flex h-full items-center justify-center text-content-subtle">
                      <IconLoader2 size={18} className="animate-spin" />
                    </div>
                  ) : linkedWorktrees.length === 0 ? (
                    <div className="p-6 text-center text-xs text-content-subtle">
                      {t("layout.mobile.gitNoWorktrees")}
                    </div>
                  ) : (
                    linkedWorktrees.map((wt) => {
                      const normWt = normalizeWorkspacePath(wt.path);
                      const isCurrent = Boolean(envPath && normalizeWorkspacePath(envPath) === normWt);
                      const badge = worktreeStatusBadge(wt);
                      const canInspect =
                        showBotSwitcher &&
                        !isCurrent &&
                        gitWorkspaceOptions.some((o) => normalizeWorkspacePath(o.path) === normWt);
                      const canMerge = !wt.missing && (wt.dirty || !wt.merged);
                      return (
                        <div
                          key={wt.path}
                          className={cn(
                            "border-b border-edge/45 px-2.5 py-2",
                            isCurrent && "bg-accent/[0.05]",
                          )}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <IconGitFork size={13} className="shrink-0 text-warning" />
                                <span className="truncate font-mono text-[12px] font-semibold text-content">
                                  {wt.branch || basename(wt.path)}
                                </span>
                                <span
                                  className={cn(
                                    "shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-semibold leading-none",
                                    badge.className,
                                  )}
                                >
                                  {t(badge.labelKey)}
                                </span>
                                {isCurrent && (
                                  <span className="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-[9.5px] font-semibold leading-none text-accent-strong">
                                    {t("layout.mobile.gitWorktreeCurrent")}
                                  </span>
                                )}
                              </div>
                              <div className="mt-0.5 truncate font-mono text-[10px] text-content-subtle">
                                {wt.path}
                              </div>
                              {wt.referencedBy > 0 && (
                                <div className="mt-0.5 text-[10px] text-content-muted">
                                  {t("layout.mobile.gitWorktreeSessions", { n: wt.referencedBy })}
                                </div>
                              )}
                            </div>
                          </div>
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {canInspect && (
                              <button
                                type="button"
                                onClick={() => handleInspectWorktree(wt.path)}
                                className="inline-flex h-7 items-center gap-1 rounded-lg border border-edge bg-surface-card px-2.5 text-[11px] font-medium text-content active:bg-surface-hover"
                              >
                                <IconGitBranch size={12} />
                                <span>{t("layout.mobile.gitWorktreeInspect")}</span>
                              </button>
                            )}
                            {canMerge && worktreeHostRepoPath && (
                              <button
                                type="button"
                                onClick={() =>
                                  setMergeDialogTarget({
                                    repoPath: worktreeHostRepoPath,
                                    worktreePath: wt.path,
                                    sessionId: activeSessionId,
                                  })
                                }
                                className="inline-flex h-7 items-center gap-1 rounded-lg border border-accent/40 bg-accent/12 px-2.5 text-[11px] font-semibold text-accent-strong active:opacity-80"
                              >
                                <IconGitMerge size={12} />
                                <span>{t("layout.mobile.gitWorktreeMerge")}</span>
                              </button>
                            )}
                            {worktreeHostRepoPath && (
                              <button
                                type="button"
                                onClick={() =>
                                  setRemoveDialogTarget({
                                    repoPath: worktreeHostRepoPath,
                                    worktreePath: wt.path,
                                  })
                                }
                                className="inline-flex h-7 items-center gap-1 rounded-lg border border-edge bg-surface-card px-2.5 text-[11px] font-medium text-content-muted active:bg-surface-hover"
                              >
                                <IconTrash size={12} />
                                <span>{t("layout.mobile.gitWorktreeRemove")}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })
                  )
                ) : tab === "history" ? (
                  historyLoading ? (
                    <div className="flex h-full items-center justify-center text-content-subtle">
                      <IconLoader2 size={18} className="animate-spin" />
                    </div>
                  ) : commits.length === 0 ? (
                    <div className="p-6 text-center text-xs text-content-subtle">
                      {t("layout.mobile.gitNoHistory")}
                    </div>
                  ) : (
                    commits.map((c) => {
                      const isOpen = expandedCommit === c.hash;
                      const detail = commitDetails[c.hash];
                      return (
                        <div key={c.hash} className="border-b border-edge/45 px-2 py-1.5">
                          <button
                            type="button"
                            onClick={() => toggleCommitDetail(c.hash)}
                            className="flex w-full items-center gap-1.5 rounded-lg py-0.5 text-left active:bg-surface-hover"
                          >
                            <span className="shrink-0 rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] text-accent">
                              {c.shortHash}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12.5px] font-medium leading-tight text-content">
                                {c.subject}
                              </span>
                              <span className="block text-[10px] leading-tight text-content-subtle">
                                {c.author} · {formatRelativeTime(Date.parse(c.authoredAt) || Date.now())}
                              </span>
                            </span>
                            <IconChevronDown
                              size={13}
                              className={cn(
                                "shrink-0 text-content-subtle transition-transform",
                                isOpen && "rotate-180",
                              )}
                            />
                          </button>
                          {isOpen && (
                            <div className="mt-1 rounded-lg bg-surface-card-well px-2 py-1.5 text-[11px]">
                              {detail === undefined ? (
                                <div className="flex items-center justify-center py-1.5 text-content-subtle">
                                  <IconLoader2 size={13} className="animate-spin" />
                                </div>
                              ) : detail === null || detail.files.length === 0 ? (
                                <div className="py-0.5 text-content-subtle">{t("layout.mobile.gitNoHistory")}</div>
                              ) : (
                                <div className="flex flex-col gap-0.5">
                                  {detail.files.map((df) => (
                                    <div key={df.path} className="flex items-center gap-1.5 font-mono text-[10.5px]">
                                      <span className="w-3.5 shrink-0 text-center font-bold text-accent">
                                        {df.status}
                                      </span>
                                      <span className="min-w-0 flex-1 truncate text-content-muted">
                                        {df.path}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )
                ) : list.length === 0 ? (
                  <div className="p-6 text-center text-xs text-content-subtle">
                    {t("layout.mobile.gitClean")}
                  </div>
                ) : (
                  list.map((f) => {
                    const isStagedTab = tab === "staged";
                    const code = isStagedTab ? f.index : f.workingTree;
                    const diffKey = `${isStagedTab ? "s" : "u"}:${f.path}`;
                    const isInlineOpen = expandedDiffKey === diffKey;
                    const inlineRows = inlineDiffCache[diffKey];
                    const name = basename(f.path);
                    const dir = dirname(f.path);
                    const dirLabel = dir && dir !== "." ? dir : "";
                    return (
                      <div key={f.path} className="border-b border-edge/45">
                        <div className="flex min-h-[40px] items-center gap-1.5 px-2 py-1">
                          <span
                            className={cn(
                              "flex h-4 w-4 shrink-0 items-center justify-center rounded text-[9.5px] font-bold",
                              STATUS_COLOR[code] ?? "bg-surface-hover text-content-muted",
                            )}
                          >
                            {statusBadgeText(code)}
                          </span>
                          <button
                            type="button"
                            onClick={() => toggleInlineDiff(f.path, isStagedTab)}
                            className="min-w-0 flex-1 text-left active:opacity-70"
                            title={f.path}
                          >
                            <span className="block truncate text-[12.5px] font-medium leading-tight text-content">
                              {name}
                            </span>
                            {dirLabel && (
                              <span className="block truncate font-mono text-[9.5px] leading-tight text-content-subtle">
                                {dirLabel}
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => (isStagedTab ? void unstage(f.path) : void stage(f.path))}
                            disabled={!!busy}
                            aria-label={isStagedTab ? t("layout.mobile.gitUnstage") : t("layout.mobile.gitStage")}
                            title={isStagedTab ? t("layout.mobile.gitUnstage") : t("layout.mobile.gitStage")}
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-edge bg-surface-card text-content-muted active:bg-surface-hover disabled:opacity-50"
                          >
                            {isStagedTab ? <IconMinus size={14} /> : <IconPlus size={14} />}
                          </button>
                        </div>

                        {isInlineOpen && (
                          <div className="border-t border-dashed border-edge/70 bg-surface-card-well px-2 py-1.5">
                            <div className="mb-1 flex items-center justify-between gap-2">
                              <span className="truncate font-mono text-[10px] text-content-subtle">
                                {f.path}
                              </span>
                              <button
                                type="button"
                                onClick={() => setDiffPath({ path: f.path, staged: isStagedTab })}
                                className="flex shrink-0 items-center gap-1 rounded bg-surface-card px-1.5 py-0.5 text-[10px] font-semibold text-accent active:opacity-80"
                              >
                                <IconArrowsMaximize size={10} />
                                {t("layout.gitCommit.viewDiff")}
                              </button>
                            </div>
                            {inlineRows === undefined ? (
                              <div className="flex items-center justify-center py-2 text-content-subtle">
                                <IconLoader2 size={13} className="animate-spin" />
                              </div>
                            ) : inlineRows === null || inlineRows.length === 0 ? (
                              <div className="py-1 text-[10.5px] text-content-subtle">
                                {t("layout.mobile.gitClean")}
                              </div>
                            ) : (
                              <div className="max-h-40 overflow-x-auto overflow-y-auto rounded border border-edge/50 bg-surface/60 py-0.5 font-mono text-[10.5px] leading-[1.45]">
                                {inlineRows.slice(0, 24).map((r, i) =>
                                  r.kind === "hunk" ? (
                                    <div key={i} className="bg-surface-muted/70 px-1.5 text-[10px] text-content-subtle">
                                      {r.label}
                                    </div>
                                  ) : (
                                    <div
                                      key={i}
                                      className={cn(
                                        "whitespace-pre px-1.5",
                                        r.kind === "del"
                                          ? "bg-red-500/15 text-red-600 dark:text-red-400"
                                          : r.kind === "add"
                                            ? "bg-green-500/15 text-green-600 dark:text-green-400"
                                            : "text-content-muted",
                                      )}
                                    >
                                      {r.kind === "del" ? "− " : r.kind === "add" ? "+ " : "  "}
                                      {r.text || "\u00A0"}
                                    </div>
                                  ),
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>

              {/* Compact single-row commit dock — shown on Changes / Staged tabs */}
              {(tab === "changes" || tab === "staged") && (
                <div className="shrink-0 border-t border-edge bg-surface px-2 py-1.5">
                  {error && <ErrorBanner message={error} onDismiss={() => setError(null)} />}
                  <div className="flex items-end gap-1.5">
                    {commitGenModel && (
                      <button
                        type="button"
                        onClick={() => (genLoading ? stopGenerate() : void generate())}
                        disabled={!repoPath || staged.length === 0}
                        title={genLoading ? t("ide.git.stopGenerate") : t("ide.git.generateHint")}
                        aria-label={genLoading ? t("ide.git.stopGenerate") : t("ide.git.generateHint")}
                        className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg border border-edge bg-surface-card text-accent active:bg-surface-hover disabled:opacity-40"
                      >
                        {genLoading ? <IconLoader2 size={14} className="animate-spin" /> : <IconSparkles size={14} />}
                      </button>
                    )}
                    <textarea
                      ref={msgRef}
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                      placeholder={t("layout.mobile.gitCommitPlaceholder")}
                      rows={1}
                      className="min-h-[30px] min-w-0 flex-1 resize-none overflow-hidden rounded-lg border border-input-edge bg-surface-card px-2.5 py-1 text-sm leading-[20px] text-content outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      onClick={() => void commit(false)}
                      disabled={!!busy || staged.length === 0 || !message.trim()}
                      className="flex h-[30px] shrink-0 items-center justify-center gap-1 rounded-lg bg-accent px-2.5 text-[11.5px] font-semibold text-surface active:opacity-85 disabled:opacity-40"
                    >
                      {busy === "commit" ? <IconLoader2 size={13} className="animate-spin" /> : <IconCheck size={13} />}
                      {t("layout.mobile.gitCommit")}
                    </button>
                    <button
                      type="button"
                      onClick={() => void commit(true)}
                      disabled={!!busy || staged.length === 0 || !message.trim()}
                      title={t("ide.git.commitAndPush")}
                      aria-label={t("ide.git.commitAndPush")}
                      className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg border border-edge bg-surface-card text-content-muted active:bg-surface-hover disabled:opacity-40"
                    >
                      {busy === "commit+push" ? <IconLoader2 size={13} className="animate-spin" /> : <IconArrowUp size={13} />}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {branchSheetOpen && repoPath && (
        <BranchSheet
          repoPath={repoPath}
          onClose={() => setBranchSheetOpen(false)}
          onChanged={refresh}
        />
      )}

      {diffPath && repoPath && (
        <DiffOverlay repoPath={repoPath} file={diffPath} onClose={() => setDiffPath(null)} />
      )}

      {mergeDialogTarget && (
        <WorktreeMergeBackDialog
          open
          onOpenChange={(next) => {
            if (!next) {
              setMergeDialogTarget(null);
              handleAfterWorktreeMutate();
            }
          }}
          sessionId={mergeDialogTarget.sessionId}
          worktreePath={mergeDialogTarget.worktreePath}
          repoPath={mergeDialogTarget.repoPath}
          onMerged={handleAfterWorktreeMutate}
          onRemoved={handleAfterWorktreeMutate}
        />
      )}

      {removeDialogTarget && (
        <WorktreeRemoveDialog
          open
          onOpenChange={(next) => {
            if (!next) {
              setRemoveDialogTarget(null);
              handleAfterWorktreeMutate();
            }
          }}
          repoPath={removeDialogTarget.repoPath}
          worktreePath={removeDialogTarget.worktreePath}
          onRemoved={handleAfterWorktreeMutate}
        />
      )}
    </div>
  );
}

/**
 * BranchSheet — the bottom-sheet branch switcher, opened from the branch chip
 * in the status bar.
 */
function BranchSheet({
  repoPath,
  onClose,
  onChanged,
}: {
  repoPath: string;
  onClose: () => void;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [branches, setBranches] = useState<GitBranchListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [checkingOut, setCheckingOut] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.git
      .listBranches({ repoPath })
      .then((res) => {
        if (!cancelled) setBranches(res.branches);
      })
      .catch(() => {
        if (!cancelled) setBranches(null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath]);

  const checkout = async (
    branch: string,
    opts?: { newBranch?: string; busyKey?: string },
  ) => {
    if (checkingOut) return;
    setCheckingOut(opts?.busyKey ?? opts?.newBranch ?? branch);
    setError(null);
    try {
      const res = await api.git.checkout({ repoPath, branch, newBranch: opts?.newBranch });
      if (!res.ok) {
        setError(res.error ?? t("ide.git.checkoutFailed"));
        return;
      }
      useToastStore.getState().push({
        kind: "info",
        title: t("ide.git.switchedTo", { branch: opts?.newBranch ?? branch }),
        duration: 3000,
      });
      await onChanged();
      onClose();
    } catch (err) {
      setError((err as Error).message ?? t("ide.git.checkoutFailed"));
    } finally {
      setCheckingOut(null);
    }
  };

  const pick = (b: GitBranchInfo, localNames: Set<string>) => {
    if (b.current || checkingOut) return;
    if (b.type === "remote") {
      const shortName = b.name.includes("/") ? b.name.slice(b.name.indexOf("/") + 1) : b.name;
      if (localNames.has(shortName)) {
        void checkout(shortName);
      } else {
        void checkout(b.name, { newBranch: shortName, busyKey: b.name });
      }
    } else {
      void checkout(b.name);
    }
  };

  const createNew = () => {
    const name = newName.trim();
    if (!name || checkingOut) return;
    setCreating(false);
    setNewName("");
    void checkout("HEAD", { newBranch: name });
  };

  const filtered = useMemo(() => {
    if (!branches) return null;
    const q = query.trim().toLowerCase();
    if (!q) return branches;
    const match = (b: GitBranchInfo) =>
      b.name.toLowerCase().includes(q) || b.label.toLowerCase().includes(q);
    return {
      current: branches.current,
      detached: branches.detached,
      local: branches.local.filter(match),
      remote: branches.remote.filter(match),
      tags: branches.tags.filter(match),
    };
  }, [branches, query]);

  const localNames = useMemo(
    () => new Set(branches?.local.map((b) => b.name) ?? []),
    [branches],
  );

  const groups: { label: string; items: GitBranchInfo[] }[] | null = filtered
    ? [
        { label: t("ide.git.localBranches"), items: filtered.local },
        { label: t("ide.git.remoteBranches"), items: filtered.remote },
        { label: t("ide.git.tags"), items: filtered.tags },
      ]
    : null;
  const totalRefs = filtered
    ? filtered.local.length + filtered.remote.length + filtered.tags.length
    : 0;

  useMobileBackHandler(true, onClose);
  return (
    <div className="fixed inset-0 z-50">
      <button
        type="button"
        aria-label={t("layout.mobile.close")}
        className="absolute inset-0 bg-black/45"
        onClick={onClose}
      />
      <div className="pb-safe-3 absolute inset-x-0 bottom-0 flex max-h-[82dvh] flex-col rounded-t-3xl border-t border-edge bg-surface-muted shadow-2xl">
        <div className="flex justify-center pb-1 pt-2">
          <span className="h-1 w-8 rounded-full bg-edge" />
        </div>
        <div className="flex h-9 shrink-0 items-center justify-between px-4">
          <span className="text-sm font-semibold text-content">{t("ide.git.switchBranch")}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("layout.mobile.close")}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
          >
            <IconX size={16} />
          </button>
        </div>

        <div className="shrink-0 px-4 pb-2 pt-1">
          <div className="flex h-10 items-center gap-2 rounded-xl border border-edge bg-surface/60 px-3">
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("ide.git.searchBranches")}
              className="min-w-0 flex-1 bg-transparent text-base text-content outline-none placeholder:text-content-subtle"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                aria-label={t("layout.mobile.clearSearch")}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-subtle active:bg-surface-hover"
              >
                <IconX size={13} />
              </button>
            )}
          </div>
        </div>

        <div className="shrink-0 px-4 pb-2">
          {creating ? (
            <div className="flex items-center gap-2">
              <input
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && createNew()}
                placeholder={t("ide.git.newBranchNamePlaceholder")}
                className="h-10 min-w-0 flex-1 rounded-xl border border-input-edge bg-surface/60 px-3 text-base text-content outline-none focus:border-accent"
              />
              <button
                type="button"
                onClick={createNew}
                disabled={!newName.trim() || !!checkingOut}
                className="h-10 shrink-0 rounded-xl border border-edge px-3 text-xs text-content active:bg-surface-hover disabled:opacity-50"
              >
                {t("ide.git.createBranchAction")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setCreating(false);
                  setNewName("");
                }}
                aria-label={t("layout.mobile.gitCancelNewBranch")}
                className="flex h-10 w-9 shrink-0 items-center justify-center rounded-xl text-content-muted active:bg-surface-hover"
              >
                <IconX size={15} />
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setCreating(true)}
              disabled={!!checkingOut}
              className="flex min-h-[40px] w-full items-center gap-1.5 rounded-lg px-1 text-left text-xs text-content-muted active:bg-surface-hover disabled:opacity-50"
            >
              <IconPlus size={14} className="shrink-0" />
              {t("ide.git.newBranch")}
            </button>
          )}
        </div>

        {error && (
          <div className="mx-4 mb-2 shrink-0">
            <ErrorBanner message={error} onDismiss={() => setError(null)} />
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto pb-4">
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <IconLoader2 size={16} className="animate-spin text-content-subtle" />
            </div>
          ) : !filtered ? (
            <div className="py-8 text-center text-xs text-content-subtle">
              {t("ide.git.cannotReadBranches")}
            </div>
          ) : totalRefs === 0 ? (
            <div className="py-8 text-center text-xs text-content-subtle">{t("ide.git.noMatch")}</div>
          ) : (
            groups?.map(({ label, items }) =>
              items.length === 0 ? null : (
                <div key={label}>
                  <div className="px-4 pb-0.5 pt-2 text-[10px] font-medium uppercase tracking-wide text-content-subtle">
                    {label}
                  </div>
                  {items.map((b) => {
                    const switching = checkingOut === b.name;
                    return (
                      <button
                        key={`${b.type}/${b.name}`}
                        type="button"
                        onClick={() => pick(b, localNames)}
                        disabled={!!checkingOut}
                        className={cn(
                          "flex min-h-[44px] w-full items-center gap-2.5 px-4 text-left active:bg-surface-hover disabled:opacity-60",
                          b.current && "text-accent",
                        )}
                      >
                        {switching ? (
                          <IconLoader2 size={14} className="shrink-0 animate-spin" />
                        ) : b.type === "tag" ? (
                          <IconTag size={14} className="shrink-0 text-content-subtle" />
                        ) : (
                          <IconGitBranch size={14} className="shrink-0 text-content-subtle" />
                        )}
                        <span className="min-w-0 flex-1">
                          <span
                            className={cn(
                              "block truncate font-mono text-xs",
                              b.current ? "text-accent" : "text-content",
                            )}
                          >
                            {b.name}
                          </span>
                          {b.label && (
                            <span className="block truncate text-[10px] text-content-subtle">
                              {b.commit} {b.label}
                            </span>
                          )}
                        </span>
                        {b.current && <IconCheck size={14} className="shrink-0" />}
                      </button>
                    );
                  })}
                </div>
              ),
            )
          )}
        </div>
      </div>
    </div>
  );
}

function ErrorBanner({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = async () => {
    if (await copyText(message)) setCopied(true);
  };

  return (
    <div className="mb-2 flex items-start gap-1 rounded-lg border border-danger/30 bg-danger/10 px-2 py-1.5 text-xs text-danger">
      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{message}</span>
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={copied ? t("layout.mobile.filesCopied") : t("layout.mobile.gitCopyError")}
        title={copied ? t("layout.mobile.filesCopied") : t("layout.mobile.gitCopyError")}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-danger/70 hover:bg-danger/10 hover:text-danger"
      >
        {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t("layout.mobile.gitDismissError")}
        title={t("layout.mobile.gitDismissError")}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-danger/70 hover:bg-danger/10 hover:text-danger"
      >
        <IconX size={13} />
      </button>
    </div>
  );
}

function DiffOverlay({
  repoPath,
  file,
  onClose,
}: {
  repoPath: string;
  file: { path: string; staged: boolean };
  onClose: () => void;
}) {
  const { t } = useI18n();
  useMobileBackHandler(true, onClose);
  const [patch, setPatch] = useState("");
  const [loading, setLoading] = useState(true);
  const [wrap, setWrap] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void api.git
      .diff({ repoPath, filePath: file.path, staged: file.staged })
      .then((res) => {
        if (!cancelled) setPatch(res.patch);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath, file.path, file.staged]);
  const rows = useMemo(() => parsePatch(patch), [patch]);
  return (
    <div className="pt-safe fixed inset-0 z-50 flex flex-col bg-surface">
      <div className="flex h-[38px] shrink-0 items-center gap-1 border-b border-edge bg-surface-muted px-1.5">
        <button
          type="button"
          onClick={onClose}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
          aria-label={t("layout.mobile.back")}
        >
          <IconChevronLeft size={17} />
        </button>
        <div className="min-w-0 flex-1 truncate px-1 font-mono text-[12px] font-semibold text-content">
          {file.path}
        </div>
        <button
          type="button"
          onClick={() => setWrap((w) => !w)}
          className={cn(
            "h-6 shrink-0 rounded-md border px-2 text-[10.5px] font-medium active:bg-surface-hover",
            wrap ? "border-accent/50 bg-accent/10 text-accent" : "border-edge bg-surface text-content-muted",
          )}
        >
          {wrap ? t("layout.mobile.filesWrapOn") : t("layout.mobile.filesWrapOff")}
        </button>
      </div>
      {loading ? (
        <div className="flex flex-1 items-center justify-center text-content-subtle">
          <IconLoader2 size={18} className="animate-spin" />
        </div>
      ) : rows.length === 0 ? (
        <div className="flex flex-1 items-center justify-center text-sm text-content-subtle">
          {t("layout.mobile.gitClean")}
        </div>
      ) : (
        <PatchRows rows={rows} wrap={wrap} />
      )}
    </div>
  );
}
