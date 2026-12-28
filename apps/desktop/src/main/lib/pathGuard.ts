/**
 * Shared filesystem path containment helpers used by IDE IPC handlers
 * (files / git / terminal / lsp). Every renderer-supplied path must resolve
 * inside a known project root before main touches the disk or spawns a process.
 *
 * On Windows + macOS (case-insensitive filesystems) path comparisons are
 * case-insensitive so a lowercased drive letter from Monaco/LSP (`d:\foo`)
 * still matches a project stored with an uppercase letter (`D:\foo`).
 */
import { app } from "electron";
import { join, resolve, sep } from "node:path";
import { platform } from "node:os";
import { ProjectRepo, SessionRepo } from "@main/store/repositories.js";
import { BotRepo } from "@main/store/botRepositories.js";
import { getBotHomeDir, resolveBotsRootDir } from "@main/bots/botHome.js";
import { is } from "@main/utils.js";

/** True on case-insensitive filesystems (Windows, macOS). Linux is
 *  case-sensitive. Used to normalize path comparisons. */
const CASE_INSENSITIVE = platform() === "win32" || platform() === "darwin";

/** Normalize a path for comparison: resolve + optional lowercase. */
function norm(p: string): string {
  const r = resolve(p);
  return CASE_INSENSITIVE ? r.toLowerCase() : r;
}

/** Compare two filesystem paths for equality after normalizing (resolving
 *  `.`, `..`, redundant separators, and trailing separators). On
 *  case-insensitive filesystems the comparison is case-insensitive. */
export function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

/** True if `abs` is inside `root` (or equals it), after normalizing both.
 *  Uses `resolve` + a separator-aware prefix check so "/foo/bar" doesn't
 *  match root "/foo/ba". Case-insensitive on Windows/macOS. */
export function pathWithin(root: string, abs: string): boolean {
  const r = norm(root);
  const a = norm(abs);
  if (a === r) return true;
  return a.startsWith(r + sep);
}

/** Verify a path is inside SOME persisted project root. Returns the matching
 *  project root path, or null if the path is outside all roots (refuse). */
export function findContainingProject(absPath: string): string | null {
  const root = ProjectRepo.listPaths().find((p) => pathWithin(p, absPath));
  return root ?? null;
}

/** True if `projectPath` exactly matches a persisted Project.path (normalized,
 *  case-insensitive on Windows/macOS). */
export function isKnownProjectPath(projectPath: string): boolean {
  return ProjectRepo.listPaths().some((p) => samePath(p, projectPath));
}

/* ── Workspace roots: projects ∪ materialized session worktrees ∪ registered bot homes ──
 *  A worktree session's isolated checkout and a Bot coordinator's home dir
 *  (`~/.mcode/bots/<slug>/`) live OUTSIDE every project root by design, yet
 *  the session legitimately operates there (its cwd, its file tree, its
 *  editor). These guards admit those directories as legal workspace roots:
 *  project roots keep priority, followed by worktree roots and registered
 *  bot home directories. */

/** Resolved home directories (`<botsRoot>/<slug>`) of all registered bots. */
function listBotHomeRoots(): string[] {
  let slugs: string[];
  try {
    slugs = BotRepo.listSlugs();
  } catch {
    return [];
  }
  if (slugs.length === 0) return [];
  const root = resolveBotsRootDir({ isDev: is.dev });
  const out: string[] = [];
  for (const slug of slugs) {
    try {
      out.push(getBotHomeDir(root, slug));
    } catch {
      // Skip malformed slug rows defensively.
    }
  }
  return out;
}

/** True if `path` is a registered project root, a registered bot's home
 *  directory, or some session's materialized worktree root.
 *  Check bots (tiny table) before worktree roots (sessions table) so Bot
 *  workspace checks avoid touching the much larger sessions table. */
export function isKnownWorkspaceRoot(path: string): boolean {
  if (isKnownProjectPath(path)) return true;
  if (listBotHomeRoots().some((r) => samePath(r, path))) return true;
  return SessionRepo.listWorktreeRoots().some((r) => samePath(r, path));
}

/** The workspace root containing `absPath` — the matching project root if
 *  any, otherwise the first bot home directory or worktree root that
 *  contains it, else null. */
export function findContainingWorkspaceRoot(absPath: string): string | null {
  const project = findContainingProject(absPath);
  if (project) return project;
  const botHome = listBotHomeRoots().find((r) => pathWithin(r, absPath));
  if (botHome) return botHome;
  const wt = SessionRepo.listWorktreeRoots().find((r) => pathWithin(r, absPath));
  return wt ?? null;
}

/** True if `abs` lives under the app-owned paste-temp dir (temp/mcode-pastes,
 *  written by the `clipboard:saveFile` handler). Files there were created by
 *  THIS app from user pastes (images/files copied into the composer), so
 *  reads are allowed even though the dir sits outside every project root.
 *  Shared by the file-read IPC handlers and the `app-resource://` protocol. */
export function isPasteTempPath(abs: string): boolean {
  const dir = join(app.getPath("temp"), "mcode-pastes");
  return pathWithin(dir, abs);
}
