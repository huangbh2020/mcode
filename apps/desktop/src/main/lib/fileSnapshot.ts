/**
 * Per-turn file snapshot — backs the "撤销本轮" feature (Claude Code's
 * `/rewind` analog, scoped to a single turn).
 *
 * Lifecycle:
 *   1. `recordPre(cwd, filePath)` is called once for each file Edit/Write
 *      touches in the turn. The first call snapshots; subsequent calls
 *      for the same path are no-ops (the *original* content is what
 *      matters, not the latest).
 *   2. At turn end, `freeze()` returns the list of files for the renderer
 *      and marks the snapshot as "ready to rewind", then RELEASES the
 *      in-memory file contents: the rewind path restores from the frozen
 *      entries (rendered card / persisted turn_files), never from this map,
 *      so keeping the texts would only pin an idle session's last-turn
 *      files in memory forever.
 *   3. What survives freeze are the PATHS (`hasPaths`) — the runtime uses
 *      them to decide whether a rewind targeted the live snapshot before
 *      calling `clear()`.
 *
 * Path safety: every path is `path.resolve(cwd, filePath)`-d before any
 * disk access and rejected if it escapes `cwd`. This prevents a hostile
 * prompt from getting us to write outside the project working directory.
 *
 * Why we don't use git / a real checkpoint: out of scope for v1. The
 * roadmap reserves checkpoint timeline for P5; this is the lightweight
 * "last turn only" version that solves 90% of the actual user pain
 * (accidental file overwrite / wrong edits) without taking on a
 * dependency.
 */
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { TurnFileEntry } from "@contracts/runtime";
import { msysToWindowsPath } from "@main/lib/msysPath.js";

/** Internal record per snapshotted file. */
interface FileRecord {
  /** Path the snapshot was taken from (cwd-resolved, absolute). */
  absPath: string;
  /** True if the file existed when recordPre was called; false if the
   *  file was created by this turn. Restore uses this to choose
   *  writeFile vs unlink. */
  exists: boolean;
  /** Pre-turn content. Empty string for "existed but was empty" or
   *  "didn't exist" (the latter shouldn't be read; we only use
   *  `content` when `exists === true`). */
  content: string;
}

/** @deprecated Use {@link TurnFileEntry} — kept as an alias so existing
 *  imports keep compiling during the payload expansion. */
export type FrozenFile = TurnFileEntry;

export type FilePreListener = (absPath: string, before: string) => void;

export class FileSnapshot {
  /** protected (not private) so CodexFileSnapshot can subclass: codex has no
   *  pre-write hook for auto-approved edits and rebuilds `before` from the
   *  turn's unified diff instead (see codex-sdk/CodexFileSnapshot.ts). */
  protected originals = new Map<string, FileRecord>();
  /** Once frozen, recordPre() is a no-op. Lets us safely call
   *  freeze() at turn end and have any straggling tool_use events
   *  (rare, but possible) be ignored. */
  protected frozen = false;
  private onRecordPre?: FilePreListener;

  setPreListener(listener: FilePreListener | undefined): void {
    this.onRecordPre = listener;
  }

  /** Read the cached pre-turn snapshot for `filePath` if still available
   *  (before freeze() releases contents). Used by adapters whose tool calls
   *  omit inline diff text (e.g. Antigravity ACP edit without oldText/newText). */
  getPreContent(cwd: string, filePath: string): { absPath: string; exists: boolean; content: string } | null {
    if (this.frozen) return null;
    const abs = safeResolve(cwd, filePath);
    if (abs === null) return null;
    const rec = this.originals.get(abs);
    return rec ? { absPath: rec.absPath, exists: rec.exists, content: rec.content } : null;
  }

  /** Number of files currently snapshotted (used by tests and the
   *  empty-after-freeze check). */
  get size(): number {
    return this.originals.size;
  }

  /** Snapshot a file's pre-turn state. Safe to call concurrently — the
   *  Map.set is atomic, and only the first call per path does real
   *  work. Returns silently on any error (ENOENT = created, anything
   *  else = log + skip, never crash the event stream). */
  async recordPre(cwd: string, filePath: string): Promise<void> {
    if (this.frozen) return;
    const abs = safeResolve(cwd, filePath);
    if (abs === null) return; // path escapes cwd — silently ignore
    if (this.originals.has(abs)) return; // already snapshotted
    try {
      const content = await readFile(abs, "utf-8");
      if (!this.originals.has(abs) && !this.frozen) {
        this.originals.set(abs, { absPath: abs, exists: true, content });
        this.onRecordPre?.(abs, content);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        // File didn't exist before — claude will create it. Record
        // exists:false so restore can unlink.
        if (!this.originals.has(abs) && !this.frozen) {
          this.originals.set(abs, { absPath: abs, exists: false, content: "" });
          this.onRecordPre?.(abs, "");
        }
      } else {
        // EACCES, EISDIR, etc. — not safe to restore later, so skip.
        // Logged so devs can see it without crashing the stream.
        console.warn(`FileSnapshot: skip ${abs} (${code ?? (err as Error).message})`);
      }
    }
  }

  /** Freeze and return the list of files for the renderer, enriched with
   *  per-file change tallies (`adds` / `dels`) and the pre-turn `before`
   *  content. The contents are released before returning: everything the
   *  rewind needs lives in the returned entries (which the renderer renders
   *  and `turn.files` persists), and post-freeze consumers of this map are
   *  keys-only (`hasPaths`) plus `clear()`. Without the release, an idle
   *  session would pin the full text of its last turn's edited files until
   *  the session was deleted.
   *
   *  Not re-entrant: freezing twice returns nothing — there is no second
   *  turn end (adapters call this exactly once from flushFinal).
   *
   *  Async because we read each file's current on-disk content to diff
   *  against the snapshotted `before`. Read failures (deleted mid-turn,
   *  binary, permission) degrade gracefully to adds=dels=0 and before=""
   *  so a single bad file never blocks the whole turn-files event. */
  async freeze(): Promise<TurnFileEntry[]> {
    if (this.frozen) return [];
    this.frozen = true;
    const out: TurnFileEntry[] = [];
    for (const [path, rec] of this.originals) {
      const before = rec.exists ? rec.content : "";
      let after = "";
      try {
        after = await readFile(rec.absPath, "utf-8");
      } catch {
        // File is unreadable (gone, binary, EACCES, …). Fall back to an
        // empty "after" so the tallies show the whole `before` as deleted.
        after = "";
      }
      const { adds, dels } = countLineDiff(before, after);
      // Net-zero against the pre-turn state: the content is byte-identical
      // (no-op rewrite), or a created file that is gone again by turn end
      // (written then deleted mid-turn, or the write never landed). Such an
      // entry has nothing to review and nothing to restore, so drop it from
      // BOTH the emitted list and the snapshot — the card's path set must
      // keep matching hasPaths()/restore() for the rewind flow.
      if (adds === 0 && dels === 0) {
        this.originals.delete(path);
        continue;
      }
      out.push({
        filePath: rec.absPath,
        kind: rec.exists ? "modified" : "created",
        adds,
        dels,
        before,
      });
    }
    // Hand the contents to the GC: the entries above carry `before` to the
    // renderer + DB, and post-freeze readers of this map need keys only.
    for (const rec of this.originals.values()) {
      rec.content = "";
    }
    return out;
  }

  /** Drop the restore records. Now only called after a successful LIVE
   *  rewind (the contents are back on disk, nothing left to restore).
   *  Turn start and session dispose drop the whole registry entry
   *  instead (fileSnapshotRegistry.dropFileSnapshot) — an interrupted
   *  turn's adapter keeps its own instance, so its late freeze() still
   *  sees the records and its `frozen` flag can't leak into the next
   *  turn's snapshot. */
  clear(): void {
    this.originals.clear();
    this.frozen = false;
  }

  /** Snapshot keys (cwd-resolved absolute paths) — used by the runtime
   *  to decide whether a rewind's `files` argument matches the live
   *  snapshot (so it can clear() safely) or came from elsewhere (e.g.
   *  the DB, for a historical-turn rewind) and shouldn't touch the
   *  live snapshot. */
  hasPaths(paths: string[]): boolean {
    if (paths.length !== this.originals.size) return false;
    return paths.every((p) => this.originals.has(p));
  }
}

/** Restore an arbitrary set of {@link TurnFileEntry} to their `before`
 *  state. The single source of truth for the restore operation — used
 *  both by {@link FileSnapshot.restore} (live latest-turn rewind) and
 *  by `RuntimeManager.rewindTurn` when it receives explicit entries
 *  (historical-turn rewind, or a session reopened after restart where
 *  the in-memory snapshot is gone).
 *
 *  Path safety: every entry's `filePath` is re-checked against `cwd`
 *  via {@link safeResolveOk} — a path that escapes cwd is refused and
 *  excluded from the result. This keeps the restore guard identical to
 *  the one that governed the original write.
 *
 *  Returns the paths actually restored (failures are logged and dropped,
 *  so the renderer knows what really landed back on disk). */
export async function restoreFiles(
  cwd: string,
  entries: TurnFileEntry[],
): Promise<string[]> {
  const restored: string[] = [];
  // Process created-files first (unlink) so a parent that was also
  // modified can be cleanly rewritten without the child blocking.
  const created = entries.filter((e) => e.kind === "created");
  const modified = entries.filter((e) => e.kind === "modified");
  for (const entry of [...created, ...modified]) {
    if (!safeResolveOk(cwd, entry.filePath)) {
      console.warn(`restoreFiles: refused, escapes cwd: ${entry.filePath}`);
      continue;
    }
    try {
      if (entry.kind === "modified") {
        // Ensure parent dir exists in case the user (or another tool)
        // deleted it mid-turn.
        await mkdir(dirname(entry.filePath), { recursive: true });
        await writeFile(entry.filePath, entry.before, "utf-8");
      } else {
        try {
          await unlink(entry.filePath);
        } catch (err) {
          // Already gone — nothing to do.
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
      restored.push(entry.filePath);
    } catch (err) {
      console.warn(`restoreFiles: failed for ${entry.filePath} (${(err as Error).message})`);
    }
  }
  return restored;
}

/* ──────────────────────────── path safety ──────────────────────────── */
/* Exported so the on-demand file-read IPC handler reuses the exact same
   cwd-escape guard the snapshot uses, rather than re-implementing it. */

/** File-mutating tools whose `file_path` / `notebook_path` input must be
 *  normalized (WSL → Windows) and confined to the project working directory.
 *  Shared between the provider's canUseTool guard and the adapter's rewind
 *  snapshot so both sides agree on the target path. */
export const FILE_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

/** Extract the target path from a file-mutating tool's input. Returns ""
 *  when the input is missing/malformed. NotebookEdit names its field
 *  `notebook_path`; the rest use `file_path`. */
export function getToolFilePath(toolName: string, input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const obj = input as Record<string, unknown>;
  const raw = toolName === "NotebookEdit" ? obj.notebook_path : obj.file_path;
  return typeof raw === "string" ? raw : "";
}

/** Read-only file tools whose path argument is confined to the project working
 *  directory under the "isolated" permission mode (project isolation). Unlike
 *  the write guard — which denies out-of-project targets in EVERY mode except
 *  bypassPermissions/dontAsk — read confinement is opt-in: reading elsewhere
 *  (docs, config, a sibling repo) is often legitimate, so it is only denied
 *  when the user explicitly picked the isolated mode. Used by the Claude
 *  provider's canUseTool guard; Pi's extension maps its lowercase
 *  `read`/`grep`/`find`/`ls` tool names onto the same containment check. */
export const FILE_READING_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
]);

/** Extract the target path from a read-only file tool's input. Returns ""
 *  when the input is missing/malformed or the tool didn't specify a path
 *  (Glob/Grep/LS default to cwd — inside the project, nothing to guard).
 *  Read names its field `file_path`; the others use `path`. */
export function getToolReadPath(toolName: string, input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const obj = input as Record<string, unknown>;
  const raw = toolName === "Read" ? obj.file_path : obj.path;
  return typeof raw === "string" ? raw : "";
}

/** Normalize a file path coming out of a file-mutating tool input:
 *  fix the WSL/MSYS-path footguns and classify it relative to the project
 *  root.
 *
 *  Claude occasionally emits `/mnt/<drive>/...` (WSL-style) or `/d/...`
 *  (Git Bash-style) paths even on native Windows — both notations are baked
 *  into its training data. On Windows `path.resolve()` treats such a path as
 *  root-relative on the current drive, so `/mnt/d/foo.md` would silently land
 *  in a garbage `D:\mnt\d\foo.md` folder. We translate both dialects to
 *  native paths first, then resolve against cwd.
 *
 *  Returns `{ absPath, insideProject }`:
 *    - absPath: the absolute path the write should actually target (the
 *      provider rewrites the tool input to this).
 *    - insideProject: whether absPath stays within cwd (the project root).
 *  Returns null when the path can't be resolved (caller skips silently). */
export function normalizeToolFilePath(
  cwd: string,
  filePath: string,
): { absPath: string; insideProject: boolean } | null {
  // WSL/MSYS dialect → native Windows path: /mnt/d/foo → D:\foo, /d/foo →
  // D:/foo (shared with the Pi read-tool override and the bash-command
  // normalizer, so every path check agrees on the same translation).
  const win = msysToWindowsPath(filePath);
  let abs: string;
  try {
    abs = resolve(cwd, win);
  } catch {
    return null;
  }
  return { absPath: abs, insideProject: safeResolveOk(cwd, abs) };
}

/** Resolve `filePath` against `cwd` and refuse any path that escapes.
 *  Returns null if the path is unsafe (caller should skip silently). */
export function safeResolve(cwd: string, filePath: string): string | null {
  let abs: string;
  try {
    abs = resolve(cwd, filePath);
  } catch {
    return null;
  }
  return safeResolveOk(cwd, abs) ? abs : null;
}

/** Re-check that an already-resolved absolute path stays within cwd.
 *  Used by restore() to defend against the cwd changing between
 *  recordPre and restore. */
export function safeResolveOk(cwd: string, abs: string): boolean {
  // path.relative with the second arg outside cwd returns a path
  // starting with "..". On Windows an absolute result also means
  //  "different root" (different drive).
  const rel = relative(cwd, abs);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/* ──────────────────────────── line counting ──────────────────────────── */

/** Split text into lines, dropping a single trailing empty produced by a
 *  final `\n` (matches the renderer's lineDiff.splitLines so before/after
 *  are counted on the same basis). */
function splitLines(s: string): string[] {
  if (s === "") return [];
  const parts = s.split("\n");
  if (parts.length > 0 && parts[parts.length - 1] === "" && s.endsWith("\n")) {
    parts.pop();
  }
  return parts;
}

/** Tally added/deleted line counts between two texts via an LCS table walk.
 *  A counting-only sibling of the renderer's `lineDiff` — we don't need the
 *  actual diff *lines* in main, just the `+N -M` numbers for the folded card,
 *  so this stays allocation-light (one Int32Array, no output array).
 *
 *  MEMORY: the LCS table has (m+1)×(n+1) Int32 cells — 4 bytes each — so
 *  3k lines ≈ 36 MB and 10k lines ≈ 400 MB, and a single edited JSON/lock/
 *  generated file could allocate gigabytes and take the main process down
 *  (it runs on the turn-end path, on the main thread). Two guards:
 *
 *   1. the common prefix/suffix is trimmed first. Those lines belong to
 *      EVERY longest common subsequence, so the adds/dels counts are
 *      unchanged — and the table shrinks to the part that actually differs
 *      (a typical edit touches a few lines of a big file);
 *   2. what remains is bounded by {@link LCS_CELL_BUDGET}. Beyond it the
 *      exact LCS is not worth its cost, so a linear-time approximation
 *      (unique-line matching) is used instead — the card then shows an
 *      OVER-count of the changes, which is the honest direction for a
 *      summary badge. */
function countLineDiff(oldText: string, newText: string): { adds: number; dels: number } {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const m = oldLines.length;
  const n = newLines.length;
  // Fast paths: identical, or one side empty.
  if (m === 0) return { adds: n, dels: 0 };
  if (n === 0) return { adds: 0, dels: m };

  // Trim the common prefix / suffix (they are in every LCS, so the counts
  // are unaffected) — this is what keeps the table small for real edits.
  let start = 0;
  while (start < m && start < n && oldLines[start] === newLines[start]) start++;
  let endOld = m;
  let endNew = n;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld--;
    endNew--;
  }
  const a = oldLines.slice(start, endOld);
  const b = newLines.slice(start, endNew);
  const rows = a.length;
  const cols = b.length;
  if (rows === 0) return { adds: cols, dels: 0 };
  if (cols === 0) return { adds: 0, dels: rows };

  if (rows * (cols + 1) > LCS_CELL_BUDGET) {
    return approximateLineCounts(a, b);
  }

  const lcs = new Int32Array((rows + 1) * (cols + 1));
  for (let i = 1; i <= rows; i++) {
    for (let j = 1; j <= cols; j++) {
      if (a[i - 1] === b[j - 1]) {
        lcs[i * (cols + 1) + j] = lcs[(i - 1) * (cols + 1) + (j - 1)] + 1;
      } else {
        const up = lcs[(i - 1) * (cols + 1) + j];
        const left = lcs[i * (cols + 1) + (j - 1)];
        lcs[i * (cols + 1) + j] = up > left ? up : left;
      }
    }
  }
  // Walk back to count deletes/inserts (same logic as lineDiff, but tally
  // instead of push).
  let adds = 0;
  let dels = 0;
  let i = rows;
  let j = cols;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      i--;
      j--;
    } else if (lcs[(i - 1) * (cols + 1) + j] >= lcs[i * (cols + 1) + (j - 1)]) {
      dels++;
      i--;
    } else {
      adds++;
      j--;
    }
  }
  while (i > 0) {
    dels++;
    i--;
  }
  while (j > 0) {
    adds++;
    j--;
  }
  return { adds, dels };
}

/** Upper bound on the LCS table's cell count (~16 MB of Int32). Beyond it
 *  the exact diff would cost more memory than the summary badge is worth. */
const LCS_CELL_BUDGET = 4_000_000;

/** Linear-time fallback for files too large for an exact LCS: count how many
 *  of B's lines also occur in A (multiset intersection) and treat the rest
 *  as changes. The result OVER-counts the changes (the true LCS is at least
 *  this long), which is the safe direction for a "+N -M" summary. */
function approximateLineCounts(a: string[], b: string[]): { adds: number; dels: number } {
  const available = new Map<string, number>();
  for (const line of a) available.set(line, (available.get(line) ?? 0) + 1);
  let matched = 0;
  for (const line of b) {
    const c = available.get(line) ?? 0;
    if (c > 0) {
      available.set(line, c - 1);
      matched++;
    }
  }
  return { adds: b.length - matched, dels: a.length - matched };
}
