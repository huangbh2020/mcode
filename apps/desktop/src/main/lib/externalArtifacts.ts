/**
 * External generated-file (artifact) registry & read-only path guard.
 *
 * Files created by an agent OUTSIDE the active project/worktree root (e.g.
 * Antigravity brain outputs, ~/.mcode plans/scratch, browser PDFs/downloads,
 * or tool-written artifacts in temp/home dirs) cannot pass
 * `findContainingWorkspaceRoot()`. Without an explicit read-only allowlist,
 * clicking their links in chat fails at two points:
 *   1. Link resolution only searches inside the project root;
 *   2. Main-side IPC (`file:readFile`, `file:readBinary`, `shell:openFile`,
 *      `shell:showItemInFolder`, `app-resource://`) refuses any path outside
 *      a workspace root.
 *
 * This module maintains a bounded, read-only allowlist of:
 *   - Static app/agent-managed artifact directories (`isManagedArtifactPath`);
 *   - Dynamic per-session external files recorded when tools write/save files
 *     outside workspace roots (persisted in SQLite `external_artifacts`, plus
 *     lazy backfill from persisted `messages` for pre-existing sessions).
 *
 * Security: write/delete/rename/mkdir/listDir/search/grep remain strictly
 * scoped to `findContainingWorkspaceRoot`. Only read/preview/reveal/open-in-OS
 * and copying INTO a project root (`file:copy` source) honor this allowlist.
 */
import { app } from "electron";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { expandTilde } from "@main/lib/bashWriteGuard.js";
import { log } from "@main/lib/logger.js";
import { AGY_APP_DATA_DIR_NAME } from "@main/providers/antigravity-acp/antigravityEnv.js";
import {
  findContainingWorkspaceRoot,
  isPasteTempPath,
  pathWithin,
} from "@main/lib/pathGuard.js";
import { normPathKey } from "@main/lib/pathNorm.js";
import { getDb } from "@main/store/db.js";
import { MessageRepo, ProjectRepo, SessionRepo } from "@main/store/repositories.js";

const MAX_GLOBAL_ARTIFACTS = 1000;
const MAX_SESSION_ARTIFACTS = 200;
const MAX_BRAIN_SCAN_FILES = 150;
const MAX_CANDIDATES = 8;

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

/** Insertion-ordered global registry: normPathKey(abs) -> canonical absPath. */
const globalArtifacts = new Map<string, string>();
/** Per-session insertion-ordered list (newest last; queried newest first). */
const sessionArtifacts = new Map<string, string[]>();
/** Sessions already lazily backfilled from persisted messages. */
const backfilledSessions = new Set<string>();
let dbHydrated = false;

/** Tool names treated as file-creating/editing operations when inspecting live
 *  events or persisted `tool_use` blocks. Matched lowercased. */
const MUTATING_TOOL_NAMES = new Set([
  "write",
  "edit",
  "multiedit",
  "notebookedit",
  "write_file",
  "write_to_file",
  "create_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "save_file",
]);

function hydrateFromDbOnce(): void {
  if (dbHydrated) return;
  try {
    const db = getDb();
    dbHydrated = true;
    // Load oldest → newest so insertion order ends with the most recent last.
    const rows = db
      .prepare(
        "SELECT session_id, path FROM external_artifacts ORDER BY updated_at ASC LIMIT ?",
      )
      .all(MAX_GLOBAL_ARTIFACTS) as Array<{ session_id: string; path: string }>;
    for (const r of rows) {
      recordInMemory(r.path, r.session_id);
    }
  } catch {
    // DB not initialized yet (e.g. unit/smoke context) — retry on next call.
  }
}

function recordInMemory(absPath: string, sessionId?: string): void {
  const key = normPathKey(absPath);
  globalArtifacts.delete(key);
  globalArtifacts.set(key, absPath);
  if (globalArtifacts.size > MAX_GLOBAL_ARTIFACTS) {
    const oldest = globalArtifacts.keys().next().value;
    if (oldest !== undefined) globalArtifacts.delete(oldest);
  }
  if (!sessionId) return;
  const list = sessionArtifacts.get(sessionId) ?? [];
  const filtered = list.filter((p) => normPathKey(p) !== key);
  filtered.push(absPath);
  if (filtered.length > MAX_SESSION_ARTIFACTS) {
    filtered.splice(0, filtered.length - MAX_SESSION_ARTIFACTS);
  }
  sessionArtifacts.set(sessionId, filtered);
}

/** Static app/agent-managed directories safe for read-only viewing outside
 *  project roots. Never includes broad system/user roots (`userData` root,
 *  `temp` root, `~` root, etc.). */
export function isManagedArtifactPath(
  absPath: string,
  dirOverrides?: { home?: string; userDataDir?: string; downloadsDir?: string },
): boolean {
  const abs = resolve(absPath);
  const home = dirOverrides?.home ?? homedir();

  let userDataDir = dirOverrides?.userDataDir ?? "";
  let downloadsDir = dirOverrides?.downloadsDir ?? "";
  if (dirOverrides?.userDataDir === undefined || dirOverrides?.downloadsDir === undefined) {
    try {
      if (dirOverrides?.userDataDir === undefined) userDataDir = app.getPath("userData");
      if (dirOverrides?.downloadsDir === undefined) downloadsDir = app.getPath("downloads");
    } catch {
      // Electron app.getPath may be unavailable in pure Node smoke scripts.
    }
  }

  const staticRoots = [
    join(home, ".gemini", "antigravity", "brain"),
    join(home, ".gemini", AGY_APP_DATA_DIR_NAME, "brain"),
    join(home, ".mcode", "plans"),
    join(home, ".mcode", "scratch"),
    join(home, ".mcode", "artifacts"),
    join(home, ".mcode", "debug"),
  ];
  if (userDataDir) {
    staticRoots.push(join(userDataDir, "images"));
  }
  if (downloadsDir) {
    staticRoots.push(join(downloadsDir, "mcode-browser"));
  }

  for (const root of staticRoots) {
    if (pathWithin(root, abs)) return true;
  }

  // Isolated Antigravity account brain directories:
  //   `<userData>/antigravity-homes/<accountId>/antigravity-cli/brain/...`
  //   `<userData>/antigravity-homes/<accountId>/antigravity/brain/...`
  //   `<userData>/antigravity-homes/<accountId>/brain/...`
  if (userDataDir) {
    const agyHomes = join(userDataDir, "antigravity-homes");
    if (pathWithin(agyHomes, abs)) {
      const rel = relative(agyHomes, abs);
      const parts = rel.split(sep).filter(Boolean);
      const p1 = CASE_INSENSITIVE ? parts[1]?.toLowerCase() : parts[1];
      const p2 = CASE_INSENSITIVE ? parts[2]?.toLowerCase() : parts[2];
      if (
        (parts.length >= 2 && p1 === "brain") ||
        (parts.length >= 3 &&
          (p1 === AGY_APP_DATA_DIR_NAME || p1 === "antigravity") &&
          p2 === "brain")
      ) {
        return true;
      }
    }
  }

  return false;
}

/** True if `absPath` was registered as an external artifact written by a
 *  session tool call (in-memory or persisted in SQLite). */
export function isRegisteredExternalArtifact(absPath: string): boolean {
  hydrateFromDbOnce();
  return globalArtifacts.has(normPathKey(absPath));
}

/** True if `absPath` sits in a read-only external artifact location:
 *  app paste-temp, a static managed artifact directory, or a registered
 *  session artifact. */
export function isReadableExternalPath(absPath: string): boolean {
  if (!absPath) return false;
  if (isPasteTempPath(absPath)) return true;
  if (isManagedArtifactPath(absPath)) return true;
  return isRegisteredExternalArtifact(absPath);
}

/** Authoritative read/preview containment guard: true when `absPath` lives
 *  inside any workspace root (project ∪ worktree) OR is a readable external
 *  artifact. */
export function isViewablePath(absPath: string): boolean {
  if (!absPath) return false;
  return findContainingWorkspaceRoot(absPath) !== null || isReadableExternalPath(absPath);
}

/** Record an external file written/created by an agent tool. No-op when the
 *  path already lies inside a known workspace root. */
export function registerExternalArtifact(rawPath: string, sessionId?: string): void {
  const trimmed = rawPath.trim();
  if (!trimmed) return;
  const expanded = expandTilde(trimmed);
  if (!isAbsolute(expanded)) return;
  const abs = resolve(expanded);
  // In-project files already pass `findContainingWorkspaceRoot`.
  if (findContainingWorkspaceRoot(abs) !== null) return;

  hydrateFromDbOnce();
  recordInMemory(abs, sessionId);

  if (sessionId) {
    try {
      const db = getDb();
      db.prepare(
        `INSERT INTO external_artifacts (session_id, path, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id, path) DO UPDATE SET updated_at = excluded.updated_at`,
      ).run(sessionId, abs, Date.now());
    } catch {
      // Best-effort persistence (ignore if session row missing or DB unready).
    }
  }
}

/** Extract mutated file paths from a tool invocation (supports Claude, Pi,
 *  OpenCode, Codex, and Antigravity field names). */
export function extractMutatedFilePaths(toolName: string, input: unknown): string[] {
  const lower = toolName.trim().toLowerCase();
  if (!MUTATING_TOOL_NAMES.has(lower)) return [];
  if (!input || typeof input !== "object") return [];
  const o = input as Record<string, unknown>;
  const keys = [
    "file_path",
    "filePath",
    "path",
    "Path",
    "notebook_path",
    "TargetFile",
    "target_file",
    "AbsolutePath",
  ];
  const out: string[] = [];
  for (const k of keys) {
    const val = o[k];
    if (typeof val === "string" && val.trim()) {
      out.push(val.trim());
      break;
    }
  }
  return out;
}

function isExistingFile(absPath: string): boolean {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function resolveForCwd(rawPath: string, cwd: string | null): string | null {
  const expanded = expandTilde(rawPath.trim());
  if (!expanded) return null;
  if (isAbsolute(expanded)) return resolve(expanded);
  return cwd ? resolve(cwd, expanded) : null;
}

/** Lazily scan persisted `tool_use` blocks for `sessionId` once per process
 *  so historical sessions created before `external_artifacts` existed still
 *  have their out-of-project generated files registered. */
function backfillSessionExternalArtifacts(sessionId: string): void {
  if (backfilledSessions.has(sessionId)) return;
  backfilledSessions.add(sessionId);

  let sessionCwd: string | null = null;
  try {
    const sess = SessionRepo.getSlim(sessionId);
    if (sess) {
      sessionCwd = sess.worktreePath ?? ProjectRepo.get(sess.projectId)?.path ?? null;
    }
    const { messages } = MessageRepo.listBySession(sessionId);
    for (const m of messages) {
      if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
      for (const block of m.content) {
        if (!block || typeof block !== "object") continue;
        const rec = block as {
          kind?: unknown;
          toolName?: unknown;
          input?: unknown;
          status?: unknown;
        };
        if (rec.kind !== "tool_use" || rec.status === "error") continue;
        if (typeof rec.toolName !== "string") continue;
        const paths = extractMutatedFilePaths(rec.toolName, rec.input);
        for (const p of paths) {
          const abs = resolveForCwd(p, sessionCwd);
          if (!abs) continue;
          if (findContainingWorkspaceRoot(abs) !== null) continue;
          if (isExistingFile(abs)) {
            registerExternalArtifact(abs, sessionId);
          }
        }
      }
    }
  } catch (err) {
    log.warn(`externalArtifacts backfill failed for ${sessionId}: ${(err as Error).message}`);
  }
}

/** Collect files from Antigravity brain directories matching this session's
 *  id or providerSessionId (handles sessions where the model wrote into its
 *  brain dir via internal/bash tools without an explicit Write tool card). */
function collectSessionBrainFiles(sessionId: string): string[] {
  const ids = new Set<string>([sessionId]);
  try {
    const sess = SessionRepo.getSlim(sessionId);
    if (sess?.claudeSessionId) ids.add(sess.claudeSessionId);
  } catch {
    /* ignore */
  }

  const dirs: string[] = [];
  const home = homedir();
  for (const sub of ["antigravity", AGY_APP_DATA_DIR_NAME]) {
    const homeBrain = join(home, ".gemini", sub, "brain");
    for (const id of ids) dirs.push(join(homeBrain, id));
  }

  try {
    const agyHomes = join(app.getPath("userData"), "antigravity-homes");
    const accounts = readdirSync(agyHomes, { withFileTypes: true });
    for (const acc of accounts) {
      if (!acc.isDirectory()) continue;
      for (const id of ids) {
        dirs.push(join(agyHomes, acc.name, "brain", id));
        dirs.push(join(agyHomes, acc.name, AGY_APP_DATA_DIR_NAME, "brain", id));
        dirs.push(join(agyHomes, acc.name, "antigravity", "brain", id));
      }
    }
  } catch {
    /* agyHomes may not exist */
  }

  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || found.length >= MAX_BRAIN_SCAN_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (found.length >= MAX_BRAIN_SCAN_FILES) return;
      if (ent.name === ".system_generated") continue;
      const full = join(dir, ent.name);
      if (ent.isFile()) {
        found.push(full);
      } else if (ent.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  };

  for (const d of dirs) walk(d, 0);
  return found;
}

function cleanExternalToken(raw: string): string {
  let s = raw.trim().replace(/^["'`]|["'`]$/g, "");
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/(?:localhost)?/i, "");
    if (/^\/[A-Za-z]:[\\/]/.test(s)) s = s.slice(1);
    if (s.includes("%")) {
      s = s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
        try {
          return decodeURIComponent(run);
        } catch {
          return run;
        }
      });
    }
  }
  return expandTilde(s);
}

function matchesToken(candidateAbs: string, normToken: string, hasSlash: boolean): boolean {
  if (!hasSlash) {
    const base = basename(candidateAbs);
    return CASE_INSENSITIVE
      ? base.toLowerCase() === normToken.toLowerCase()
      : base === normToken;
  }
  const normCand = candidateAbs.replace(/\\/g, "/");
  const hay = CASE_INSENSITIVE ? normCand.toLowerCase() : normCand;
  const needle = CASE_INSENSITIVE ? normToken.toLowerCase() : normToken;
  return hay === needle || hay.endsWith("/" + needle);
}

function filterMatchingFiles(paths: Iterable<string>, normToken: string, hasSlash: boolean): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const key = normPathKey(p);
    if (seen.has(key)) continue;
    if (!matchesToken(p, normToken, hasSlash)) continue;
    if (!isExistingFile(p)) continue;
    seen.add(key);
    out.push(p);
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

/**
 * Resolve a path token (absolute path, `~/...`, `file:///...`, relative
 * suffix, or bare filename) against readable external artifacts.
 * Only returns paths that exist on disk and pass `isViewablePath()`.
 */
export function resolveExternalArtifact(
  token: string,
  sessionId?: string,
): { path: string | null; candidates: string[] } {
  hydrateFromDbOnce();
  if (sessionId) {
    backfillSessionExternalArtifacts(sessionId);
  }

  const clean = cleanExternalToken(token);
  if (!clean) return { path: null, candidates: [] };

  // 1) Absolute path: accept directly iff it passes the read-only guard and exists.
  if (isAbsolute(clean)) {
    const abs = resolve(clean);
    if (isViewablePath(abs) && isExistingFile(abs)) {
      return { path: abs, candidates: [] };
    }
    return { path: null, candidates: [] };
  }

  // 2) Bare filename or relative suffix: match session artifacts first, then
  //    Antigravity brain files for this session, then global recent artifacts.
  const normToken = clean.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normToken) return { path: null, candidates: [] };
  const hasSlash = normToken.includes("/");

  if (sessionId) {
    const sessionList = [...(sessionArtifacts.get(sessionId) ?? [])].reverse();
    const brainList = collectSessionBrainFiles(sessionId);
    const sessionHits = filterMatchingFiles([...sessionList, ...brainList], normToken, hasSlash);
    if (sessionHits.length === 1) return { path: sessionHits[0], candidates: [] };
    if (sessionHits.length > 1) return { path: null, candidates: sessionHits };
  }

  const globalList = Array.from(globalArtifacts.values()).reverse();
  const globalHits = filterMatchingFiles(globalList, normToken, hasSlash);
  if (globalHits.length === 1) return { path: globalHits[0], candidates: [] };
  if (globalHits.length > 1) return { path: null, candidates: globalHits };

  return { path: null, candidates: [] };
}
