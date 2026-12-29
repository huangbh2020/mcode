/**
 * Pure domain helpers for resolving which filesystem workspaces a Bot chat
 * may browse inside the right-hand `FilesPanel` (and `SearchDialog`).
 *
 * Zero DOM / Electron / store imports so these helpers can be unit-tested
 * directly from Node smoke scripts as well as imported from renderer code.
 */
import type { Bot } from "@contracts/bot";
import type { GitWorktreeInfo } from "@contracts/ipc";
import type { Project, Session } from "@contracts/session";

export const BOT_HOME_BUCKET_PREFIX = "__mcode_bots_home__:";
export const WORKTREE_BUCKET_PREFIX = "worktree:";

export type BotFileWorkspaceKind = "project" | "worktree" | "bot-home";
export type BotFileWorkspaceGroup = "default" | "authorized" | "worktree" | "bot-home";
export type BotWorktreeStatus = "missing" | "dirty" | "merged" | "unmerged" | null;

export interface BotFileWorkspaceOption {
  /** Stable selection ID (always equal to `bucketKey`). */
  id: string;
  /** Store bucket key used by `ideOpenFilesByProject` / `ideActiveFileByProject` / etc.
   *  - Real project  → `project.id` (reuses the regular project bucket)
   *  - Worker WT     → `worktree:<normalizedPath>`
   *  - Bot home dir  → `__mcode_bots_home__:<botId>` */
  bucketKey: string;
  group: BotFileWorkspaceGroup;
  kind: BotFileWorkspaceKind;
  name: string;
  path: string;
  /** Owning project id (for projects and for worktrees whose parent project is known). */
  projectId?: string;
  /** Optional cached branch name for worktree entries. */
  branch?: string | null;
  /** Cached worktree status badge (read from `worktreeInfoByRepo`, never triggers git IPC). */
  worktreeStatus?: BotWorktreeStatus;
}

/** Detect case-insensitive filesystems safely in both Electron renderer and Node. */
function isCaseInsensitiveFs(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  if (typeof navigator !== "undefined" && navigator.userAgent) {
    return /Mac|Win/i.test(navigator.userAgent);
  }
  if (typeof process !== "undefined" && process.platform) {
    return process.platform === "win32" || process.platform === "darwin";
  }
  return false;
}

/** Canonical normalized path key (forward slashes, no trailing slash, lowercased on Win/Mac). */
export function normalizeWorkspacePath(p: string, caseInsensitive?: boolean): string {
  const n = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return isCaseInsensitiveFs(caseInsensitive) ? n.toLowerCase() : n;
}

/** True when `absPath` equals `root` or sits inside `root` on a separator boundary. */
export function isPathWithinWorkspace(
  root: string,
  absPath: string,
  caseInsensitive?: boolean,
): boolean {
  const r = normalizeWorkspacePath(root, caseInsensitive);
  const a = normalizeWorkspacePath(absPath, caseInsensitive);
  if (!r || !a) return false;
  return a === r || a.startsWith(`${r}/`);
}

/** Build the per-Bot isolated bucket key for a Bot's home directory (`~/.mcode/bots/<slug>`). */
export function buildBotHomeBucketKey(botId: string): string {
  return `${BOT_HOME_BUCKET_PREFIX}${botId}`;
}

/** Build the isolated bucket key for a materialized Worker worktree checkout. */
export function buildWorktreeBucketKey(worktreePath: string, caseInsensitive?: boolean): string {
  return `${WORKTREE_BUCKET_PREFIX}${normalizeWorkspacePath(worktreePath, caseInsensitive)}`;
}

/** True for synthetic Bot-home or worktree bucket keys that do not correspond
 *  to a persisted `Project.id`. */
export function isEphemeralWorkspaceBucketKey(bucketKey: string): boolean {
  return (
    bucketKey.startsWith(BOT_HOME_BUCKET_PREFIX) ||
    bucketKey.startsWith(WORKTREE_BUCKET_PREFIX)
  );
}

/** Return the list of active (unarchived) projects this Bot is authorized to
 *  access according to `projectScope`, with `defaultProjectId` pinned first. */
export function getAuthorizedBotProjects(
  bot: Pick<Bot, "projectScope" | "defaultProjectId" | "allowedProjectIds"> | null | undefined,
  projects: ReadonlyArray<Project>,
): Project[] {
  if (!bot) return [];
  const active = projects.filter((p) => !p.archived);
  let scoped: Project[];
  if (bot.projectScope === "all") {
    scoped = active;
  } else if (bot.projectScope === "selected") {
    const allowed = new Set(bot.allowedProjectIds);
    if (bot.defaultProjectId) allowed.add(bot.defaultProjectId);
    scoped = active.filter((p) => allowed.has(p.id));
  } else {
    scoped = bot.defaultProjectId
      ? active.filter((p) => p.id === bot.defaultProjectId)
      : [];
  }
  if (bot.defaultProjectId) {
    const defId = bot.defaultProjectId;
    return [...scoped].sort((a, b) =>
      a.id === defId ? -1 : b.id === defId ? 1 : a.name.localeCompare(b.name),
    );
  }
  return [...scoped].sort((a, b) => a.name.localeCompare(b.name));
}

/** Derive a display name from a worktree path (directory basename). */
function worktreeBaseName(worktreePath: string): string {
  const norm = worktreePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = norm.split("/").pop();
  return base || worktreePath;
}

/** Derive cached worktree status from `GitWorktreeInfo` (no git IPC). */
function deriveCachedWorktreeStatus(info: GitWorktreeInfo | null | undefined): BotWorktreeStatus {
  if (!info) return null;
  if (info.missing) return "missing";
  if (info.dirty) return "dirty";
  if (info.merged) return "merged";
  return "unmerged";
}

export interface BuildBotWorkspaceOptionsInput {
  bot: Pick<Bot, "id" | "slug" | "name" | "projectScope" | "defaultProjectId" | "allowedProjectIds">;
  botHomePath: string | null;
  projects: ReadonlyArray<Project>;
  workerSessions: ReadonlyArray<Pick<Session, "projectId" | "envMode" | "worktreePath">>;
  worktreeInfoByRepo: Record<string, { worktrees: ReadonlyArray<GitWorktreeInfo> } | undefined>;
  caseInsensitive?: boolean;
}

/** Build the ordered, grouped workspace candidates for a Bot's `FilesPanel`:
 *  1. Default bound project (`defaultProjectId`, if active)
 *  2. Other authorized projects (`projectScope`)
 *  3. Materialized Worker worktrees (deduped by normalized `worktreePath`, cached status only)
 *  4. Bot home directory (`~/.mcode/bots/<slug>`) */
export function buildBotFileWorkspaceOptions(
  input: BuildBotWorkspaceOptionsInput,
): BotFileWorkspaceOption[] {
  const { bot, botHomePath, projects, workerSessions, worktreeInfoByRepo, caseInsensitive } = input;
  const out: BotFileWorkspaceOption[] = [];
  const projectById = new Map<string, Project>();
  for (const p of projects) projectById.set(p.id, p);

  const authorized = getAuthorizedBotProjects(bot, projects);
  for (const proj of authorized) {
    const isDefault = bot.defaultProjectId === proj.id;
    out.push({
      id: proj.id,
      bucketKey: proj.id,
      group: isDefault ? "default" : "authorized",
      kind: "project",
      name: proj.name,
      path: proj.path,
      projectId: proj.id,
    });
  }

  // Worker worktrees (deduped by normalized path; status strictly read from cache).
  const seenWorktrees = new Set<string>();
  for (const w of workerSessions) {
    if (!w.worktreePath) continue;
    const normWt = normalizeWorkspacePath(w.worktreePath, caseInsensitive);
    if (!normWt || seenWorktrees.has(normWt)) continue;
    seenWorktrees.add(normWt);

    const repoPath = projectById.get(w.projectId)?.path;
    const wtList = repoPath ? worktreeInfoByRepo[repoPath]?.worktrees : undefined;
    const wtInfo = wtList?.find(
      (x) => normalizeWorkspacePath(x.path, caseInsensitive) === normWt,
    );
    const bucketKey = buildWorktreeBucketKey(w.worktreePath, caseInsensitive);
    out.push({
      id: bucketKey,
      bucketKey,
      group: "worktree",
      kind: "worktree",
      name: worktreeBaseName(w.worktreePath),
      path: w.worktreePath,
      projectId: projectById.has(w.projectId) ? w.projectId : undefined,
      branch: wtInfo?.branch ?? null,
      worktreeStatus: deriveCachedWorktreeStatus(wtInfo),
    });
  }

  if (botHomePath) {
    const bucketKey = buildBotHomeBucketKey(bot.id);
    out.push({
      id: bucketKey,
      bucketKey,
      group: "bot-home",
      kind: "bot-home",
      name: bot.slug || bot.name,
      path: botHomePath,
    });
  }

  return out;
}

/** Resolve the effective workspace for a Bot:
 *  1. If `selectedId` is still present in `options`, keep it.
 *  2. Otherwise prefer the default bound project (`group === "default"`).
 *  3. Otherwise fall back to the Bot home directory (`group === "bot-home"`).
 *  4. Otherwise the first available option, or `null`. */
export function resolveSelectedBotWorkspace(
  options: ReadonlyArray<BotFileWorkspaceOption>,
  selectedId: string | null | undefined,
): BotFileWorkspaceOption | null {
  if (options.length === 0) return null;
  if (selectedId) {
    const hit = options.find((o) => o.id === selectedId);
    if (hit) return hit;
  }
  return (
    options.find((o) => o.group === "default") ??
    options.find((o) => o.group === "bot-home") ??
    options[0] ??
    null
  );
}

const GROUP_PRIORITY: Record<BotFileWorkspaceGroup, number> = {
  default: 0,
  authorized: 1,
  worktree: 2,
  "bot-home": 3,
};

/** Find which workspace option owns `absPath`.
 *  Prefers:
 *   1. `preferredId` if `absPath` is inside it
 *   2. Longest matching root path (so nested worktrees win over parent repo)
 *   3. Group priority (`default` > `authorized` > `worktree` > `bot-home`). */
export function findWorkspaceOptionForPath(
  options: ReadonlyArray<BotFileWorkspaceOption>,
  absPath: string,
  preferredId?: string | null,
  caseInsensitive?: boolean,
): BotFileWorkspaceOption | null {
  if (!absPath || options.length === 0) return null;

  if (preferredId) {
    const pref = options.find((o) => o.id === preferredId);
    if (pref && isPathWithinWorkspace(pref.path, absPath, caseInsensitive)) {
      return pref;
    }
  }

  let best: BotFileWorkspaceOption | null = null;
  let bestLen = -1;
  let bestPrio = 999;

  for (const opt of options) {
    if (!isPathWithinWorkspace(opt.path, absPath, caseInsensitive)) continue;
    const len = normalizeWorkspacePath(opt.path, caseInsensitive).length;
    const prio = GROUP_PRIORITY[opt.group];
    if (len > bestLen || (len === bestLen && prio < bestPrio)) {
      best = opt;
      bestLen = len;
      bestPrio = prio;
    }
  }

  return best;
}
