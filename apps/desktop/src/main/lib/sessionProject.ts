/**
 * Resolve the owning Project's root path for a session.
 *
 * Worktree sessions run with `cwd` pointing at an isolated checkout outside
 * the project root, while project-scoped UI surfaces (like the embedded
 * browser tab strip) key off the owning project's root path. Falls back to
 * `fallbackCwd` when the session or project isn't in the DB (e.g. headless
 * smoke runs).
 */
import { ProjectRepo, SessionRepo } from "@main/store/repositories.js";

export function resolveSessionProjectRoot(
  sessionId: string | undefined,
  fallbackCwd: string,
): string {
  if (!sessionId) return fallbackCwd;
  try {
    const sess = SessionRepo.get(sessionId);
    const project = sess?.projectId ? ProjectRepo.get(sess.projectId) : undefined;
    return project?.path || fallbackCwd;
  } catch {
    return fallbackCwd;
  }
}
