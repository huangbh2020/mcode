/**
 * mobileGitRpc — the mobile git whitelist, reusing the desktop git module's
 * exported helpers so behavior is identical (same path guard, same simple-git
 * loader, same commit-message LLM core).
 *
 * Registered into the mobile RPC table via {@link registerMobileRpcHandlers}.
 * Each handler parses its zod input, applies the same `findContainingProject`
 * path guard the desktop IPC handlers use, and calls simple-git / the shared
 * commit-gen core. Operations are the focused subset the mobile Git panel
 * needs: discover / status / diff / stage / unstage / commit / push / pull /
 * listBranches / checkout / generateCommitMessage. Dangerous ops (discard,
 * resolveConflicts) are intentionally NOT exposed to mobile.
 */
import { relative } from "node:path";
import {
  GitDiscoverReposSchema,
  GitRepoPathSchema,
  GitStageSchema,
  GitUnstageSchema,
  GitCommitSchema,
  GitDiffSchema,
  GitLogSchema,
  GitShowCommitSchema,
  GitGenerateCommitSchema,
  GitCancelGenerateCommitSchema,
  GitCheckoutSchema,
  GitMergeSchema,
  GitWorktreeListSchema,
  GitWorktreeStatusSchema,
  GitWorktreeMergeBackSchema,
  GitWorktreeRemoveSchema,
  type GitRepo,
} from "@contracts/ipc";
import {
  openGit,
  findContainingProject,
  getRepoStatus,
  findGitRepos,
  generateCommitMessageForRepo,
  cancelCommitMessageGeneration,
  listBranchesForRepo,
  checkoutRef,
  pushRepo,
  parseLogOutput,
  loadCommitDetail,
  mergeInProgress,
  mergePreview,
  MAX_SCAN_DEPTH,
} from "@main/ipc/git.js";
import {
  listWorktrees,
  mergeBackWorktree,
  removeWorktree,
  worktreeStatus,
} from "@main/lib/worktreeOps.js";
import { registerMobileRpcHandlers, type RpcHandler } from "./mobileRpc.js";
import { broadcastGitChanged } from "@main/lib/sessionSync.js";
import { log } from "@main/lib/logger.js";
import { isKnownWorkspaceRoot } from "@main/lib/pathGuard.js";
import { runGitOp } from "@main/lib/gitQueue.js";

const REFUSE = "仓库路径不在任何已添加的项目内";

const handlers: Record<string, RpcHandler> = {
  "git:discoverRepos": async (raw) => {
    const input = GitDiscoverReposSchema.parse(raw);
    // Same boundary as the desktop handler: a known workspace root — a
    // persisted project OR a session's materialized worktree. The worktree
    // lives outside every project root by design, and the mobile Git screen
    // scans the ACTIVE session's environment (selectActiveEnvPath), so a
    // project-only check made every worktree session show an empty Git tab.
    // (Repo-level handlers below already admit worktree paths through the
    // shared findContainingProject wrapper.)
    const known = isKnownWorkspaceRoot(input.projectPath);
    if (!known) return { repos: [] };
    try {
      const repoPaths = await findGitRepos(input.projectPath, MAX_SCAN_DEPTH);
      const repos: GitRepo[] = repoPaths.map((p) => {
        const rel = relative(input.projectPath, p);
        const name = rel === "" ? input.projectPath.split(/[/\\]/).pop() || p : rel;
        return { path: p, name, isRepo: true as const };
      });
      repos.sort((a, b) => a.name.localeCompare(b.name));
      return { repos };
    } catch (err) {
      log.warn(`mobile git.discoverRepos failed: ${(err as Error).message}`);
      return { repos: [] };
    }
  },

  "git:status": async (raw) => {
    const input = GitRepoPathSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) {
      return { status: { branch: "", ahead: 0, behind: 0, files: [] } };
    }
    try {
      // Queued like the desktop handler — status shares the submodule
      // index.lock a concurrent commit needs (see ipc/git.ts header note).
      return { status: await getRepoStatus(input.repoPath) };
    } catch (err) {
      log.warn(`mobile git.status failed for ${input.repoPath}: ${(err as Error).message}`);
      return { status: { branch: "", ahead: 0, behind: 0, files: [] } };
    }
  },

  "git:diff": async (raw) => {
    const input = GitDiffSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { patch: "" };
    try {
      const git = await openGit(input.repoPath);
      const args = input.staged ? ["--cached", "--", input.filePath] : ["--", input.filePath];
      const patch = await git.diff(args);
      return { patch };
    } catch (err) {
      log.warn(`mobile git.diff failed: ${(err as Error).message}`);
      return { patch: "" };
    }
  },

  "git:stage": async (raw) => {
    const input = GitStageSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    try {
      await runGitOp(input.repoPath, async () => {
        const git = await openGit(input.repoPath);
        await git.add(input.filePaths);
      });
      broadcastGitChanged(input.repoPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },

  "git:unstage": async (raw) => {
    const input = GitUnstageSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    try {
      await runGitOp(input.repoPath, async () => {
        const git = await openGit(input.repoPath);
        await git.reset(input.filePaths.length > 0 ? ["--", ...input.filePaths] : []);
      });
      broadcastGitChanged(input.repoPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },

  "git:commit": async (raw) => {
    const input = GitCommitSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    try {
      await runGitOp(input.repoPath, async () => {
        const git = await openGit(input.repoPath);
        await git.commit(input.message);
      });
      broadcastGitChanged(input.repoPath);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },

  "git:push": async (raw) => {
    const input = GitRepoPathSchema.parse(raw);
    return pushRepo(input.repoPath);
  },

  "git:pull": async (raw) => {
    const input = GitRepoPathSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    try {
      const res = await runGitOp(input.repoPath, async (): Promise<{
        ok: true;
        conflict?: boolean;
        conflictedFiles?: string[];
      }> => {
        const git = await openGit(input.repoPath);
        try {
          await git.pull();
        } catch (pullErr) {
          const st = await git.status().catch(() => null);
          const conflicted = st?.conflicted ?? [];
          if (conflicted.length > 0) {
            return { ok: true, conflict: true, conflictedFiles: conflicted };
          }
          throw pullErr;
        }
        const st = await git.status().catch(() => null);
        const conflicted = st?.conflicted ?? [];
        if (conflicted.length > 0) {
          return { ok: true, conflict: true, conflictedFiles: conflicted };
        }
        return { ok: true };
      });
      broadcastGitChanged(input.repoPath);
      return res;
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },

  "git:listBranches": async (raw) => {
    const input = GitRepoPathSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) {
      return { branches: { current: "", detached: false, local: [], remote: [], tags: [] } };
    }
    try {
      return { branches: await listBranchesForRepo(input.repoPath) };
    } catch (err) {
      log.warn(`mobile git.listBranches failed for ${input.repoPath}: ${(err as Error).message}`);
      return { branches: { current: "", detached: false, local: [], remote: [], tags: [] } };
    }
  },

  "git:checkout": async (raw) => {
    const input = GitCheckoutSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    return checkoutRef(input.repoPath, input.branch, input.newBranch);
  },

  "git:generateCommitMessage": async (raw) => {
    const input = GitGenerateCommitSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    return generateCommitMessageForRepo({
      repoPath: input.repoPath,
      prompt: input.prompt,
      customModelId: input.customModelId ?? undefined,
      customModelRole: input.customModelRole ?? undefined,
      requestId: input.requestId,
      scope: input.scope,
    });
  },

  "git:cancelGenerateCommitMessage": async (raw) => {
    const input = GitCancelGenerateCommitSchema.parse(raw);
    cancelCommitMessageGeneration(input.requestId);
    return { ok: true };
  },

  "git:log": async (raw) => {
    const input = GitLogSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { commits: [], hasMore: false };
    const limit = input.limit ?? 30;
    const skip = input.skip ?? 0;
    try {
      const git = await openGit(input.repoPath);
      const args = [
        "log",
        `--max-count=${limit + 1}`,
        `--skip=${skip}`,
        "--topo-order",
        "--format=%H%x1f%h%x1f%s%x1f%b%x1f%an%x1f%aI%x1f%P%x1e",
      ];
      if (input.ref) args.push(input.ref);
      const rawLog = await git.raw(args);
      const commits = parseLogOutput(rawLog);
      const hasMore = commits.length > limit;
      return { commits: hasMore ? commits.slice(0, limit) : commits, hasMore };
    } catch (err) {
      log.warn(`mobile git.log failed for ${input.repoPath}: ${(err as Error).message}`);
      return { commits: [], hasMore: false };
    }
  },

  "git:showCommit": async (raw) => {
    const input = GitShowCommitSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return null;
    try {
      const git = await openGit(input.repoPath);
      return await loadCommitDetail(git, input.commitHash);
    } catch (err) {
      log.warn(`mobile git.showCommit failed for ${input.repoPath}@${input.commitHash}: ${(err as Error).message}`);
      return null;
    }
  },

  "git:mergePreview": async (raw) => {
    const input = GitMergeSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) {
      return { ok: false, upToDate: false, fastForward: false, incomingCommits: 0, error: REFUSE };
    }
    try {
      const git = await openGit(input.repoPath);
      return await mergePreview(git, input.source);
    } catch (err) {
      const msg = (err as Error).message;
      log.warn(`mobile git.mergePreview failed for ${input.repoPath}: ${msg}`);
      return { ok: false, upToDate: false, fastForward: false, incomingCommits: 0, error: msg };
    }
  },

  "git:merge": async (raw) => {
    const input = GitMergeSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    try {
      const res = await runGitOp(input.repoPath, async (): Promise<{
        ok: boolean;
        error?: string;
        upToDate?: boolean;
        conflict?: boolean;
        conflictedFiles?: string[];
        fastForward?: boolean;
      }> => {
        const git = await openGit(input.repoPath);
        if (await mergeInProgress(git)) {
          return { ok: false, error: "已有进行中的合并,请先解决冲突或放弃本次合并" };
        }
        const preview = await mergePreview(git, input.source);
        if (!preview.ok) return { ok: false, error: preview.error };
        if (preview.upToDate) return { ok: true, upToDate: true };

        const sourceTip = (await git.revparse([input.source])).trim();
        try {
          await git.raw(["merge", "--no-edit", input.source]);
        } catch (mergeErr) {
          const st = await git.status().catch(() => null);
          const conflicted = st?.conflicted ?? [];
          if (conflicted.length > 0) {
            return { ok: true, conflict: true, conflictedFiles: conflicted };
          }
          throw mergeErr;
        }
        const st = await git.status().catch(() => null);
        const conflicted = st?.conflicted ?? [];
        if (conflicted.length > 0) {
          return { ok: true, conflict: true, conflictedFiles: conflicted };
        }
        const headAfter = (await git.revparse(["HEAD"])).trim();
        return { ok: true, fastForward: headAfter === sourceTip };
      });
      if (res.ok !== false) broadcastGitChanged(input.repoPath);
      return res;
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },

  "git:mergeAbort": async (raw) => {
    const input = GitRepoPathSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    try {
      const res = await runGitOp(input.repoPath, async () => {
        const git = await openGit(input.repoPath);
        if (!(await mergeInProgress(git))) {
          return { ok: false as const, error: "当前没有进行中的合并" };
        }
        await git.raw(["merge", "--abort"]);
        return { ok: true as const };
      });
      if (res.ok) broadcastGitChanged(input.repoPath);
      return res;
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  },

  "git:worktreeList": async (raw) => {
    const input = GitWorktreeListSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { worktrees: [] };
    try {
      return { worktrees: await listWorktrees(input.repoPath) };
    } catch (err) {
      log.warn(`mobile git.worktreeList failed for ${input.repoPath}: ${(err as Error).message}`);
      return { worktrees: [] };
    }
  },

  "git:worktreeStatus": async (raw) => {
    const input = GitWorktreeStatusSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { status: null };
    try {
      return { status: await worktreeStatus(input.repoPath, input.worktreePath) };
    } catch (err) {
      log.warn(`mobile git.worktreeStatus failed for ${input.repoPath}: ${(err as Error).message}`);
      return { status: null };
    }
  },

  "git:worktreeMergeBack": async (raw) => {
    const input = GitWorktreeMergeBackSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    const res = await runGitOp(input.repoPath, () =>
      mergeBackWorktree(input.repoPath, input.worktreePath, {
        message: input.message,
      }),
    );
    if (res.ok) broadcastGitChanged(input.repoPath);
    return res;
  },

  "git:worktreeRemove": async (raw) => {
    const input = GitWorktreeRemoveSchema.parse(raw);
    if (!findContainingProject(input.repoPath)) return { ok: false, error: REFUSE };
    const res = await runGitOp(input.repoPath, () =>
      removeWorktree(input.repoPath, input.worktreePath, {
        force: input.force,
        exportPatch: input.exportPatch,
      }),
    );
    if (res.ok) broadcastGitChanged(input.repoPath);
    return res;
  },
};

/** Register the git subset into the mobile RPC whitelist. Called once at boot. */
export function registerMobileGitRpc(): void {
  registerMobileRpcHandlers(handlers);
  log.info("mobile: git RPC handlers registered");
}
