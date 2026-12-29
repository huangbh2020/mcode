import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { basename, joinPath } from "@renderer/lib/path.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { openFileInBotRightPanel } from "@renderer/lib/activeFilesWorkspace.js";
import type { GitFileStatus } from "@contracts/ipc";

/* ───────────────────────── path & partitioning helpers ───────────────────────── */

/** Split a repo-relative path into its file name and parent directory (empty
 *  when the file sits at the repo root). */
export function splitDirAndName(relPath: string): { name: string; dir: string } {
  const normalized = relPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx === -1) return { name: normalized, dir: "" };
  return {
    name: normalized.slice(idx + 1),
    dir: normalized.slice(0, idx),
  };
}

/** Partition `status.files` into three disjoint-from-conflict groups:
 *  - `conflicted`: unmerged entries (`UU`, `AA`, `DD`, …) — surfaced first.
 *  - `staged`: non-conflicted files with staged index changes.
 *  - `unstaged`: non-conflicted files with working-tree changes or untracked.
 *  Each group is sorted stably by path for predictable scanning. */
export function partitionGitFiles(files: GitFileStatus[]): {
  conflicted: GitFileStatus[];
  staged: GitFileStatus[];
  unstaged: GitFileStatus[];
} {
  const conflicted: GitFileStatus[] = [];
  const staged: GitFileStatus[] = [];
  const unstaged: GitFileStatus[] = [];
  for (const f of files) {
    if (f.index === "unmerged" || f.workingTree === "unmerged") {
      conflicted.push(f);
      continue;
    }
    if (f.index !== "unmodified" && f.index !== "untracked") {
      staged.push(f);
    }
    if (f.workingTree !== "unmodified" || f.index === "untracked") {
      unstaged.push(f);
    }
  }
  const byPath = (a: GitFileStatus, b: GitFileStatus) => a.path.localeCompare(b.path);
  conflicted.sort(byPath);
  staged.sort(byPath);
  unstaged.sort(byPath);
  return { conflicted, staged, unstaged };
}

/* ───────────────────────── tree builder (compact single-child dirs) ───────────────────────── */

export interface GitFileTreeDirNode {
  kind: "dir";
  /** Full directory path relative to repo root (e.g. "apps/desktop/src"). */
  path: string;
  /** Compacted display label (e.g. "apps/desktop/src" when single-child dirs collapse). */
  label: string;
  children: GitFileTreeNode[];
  /** Every file path nested anywhere under this folder (for bulk folder actions). */
  filePaths: string[];
}

export interface GitFileTreeFileNode {
  kind: "file";
  path: string;
  name: string;
  file: GitFileStatus;
}

export type GitFileTreeNode = GitFileTreeDirNode | GitFileTreeFileNode;

interface MutableDir {
  path: string;
  label: string;
  dirs: Map<string, MutableDir>;
  files: GitFileTreeFileNode[];
}

function finalizeDir(dir: MutableDir): GitFileTreeDirNode {
  // Collapse single-child directory chains (no files, exactly one subdir) just
  // like VS Code's compact folder view: `src` -> `components` -> `ide` renders
  // as one `src/components/ide` node.
  let cur = dir;
  let label = cur.label;
  while (cur.files.length === 0 && cur.dirs.size === 1) {
    const only = cur.dirs.values().next().value!;
    label = `${label}/${only.label}`;
    cur = only;
  }

  const childDirs = Array.from(cur.dirs.values())
    .sort((a, b) => a.label.localeCompare(b.label))
    .map(finalizeDir);
  const childFiles = cur.files.sort((a, b) => a.name.localeCompare(b.name));
  const children: GitFileTreeNode[] = [...childDirs, ...childFiles];
  const filePaths: string[] = [
    ...childDirs.flatMap((d) => d.filePaths),
    ...childFiles.map((f) => f.path),
  ];

  return {
    kind: "dir",
    path: cur.path,
    label,
    children,
    filePaths,
  };
}

/** Build a sorted, compact-folder tree from a flat list of git files. */
export function buildGitFileTree(files: GitFileStatus[]): GitFileTreeNode[] {
  const root: MutableDir = { path: "", label: "", dirs: new Map(), files: [] };

  for (const file of files) {
    const normalized = file.path.replace(/\\/g, "/");
    const segments = normalized.split("/").filter(Boolean);
    if (segments.length <= 1) {
      root.files.push({
        kind: "file",
        path: file.path,
        name: segments[0] ?? file.path,
        file,
      });
      continue;
    }

    let cur = root;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      let next = cur.dirs.get(seg);
      if (!next) {
        const nextPath = cur.path ? `${cur.path}/${seg}` : seg;
        next = { path: nextPath, label: seg, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    const fileName = segments[segments.length - 1]!;
    cur.files.push({ kind: "file", path: file.path, name: fileName, file });
  }

  const topDirs = Array.from(root.dirs.values())
    .sort((a, b) => a.label.localeCompare(b.label))
    .map(finalizeDir);
  const topFiles = root.files.sort((a, b) => a.name.localeCompare(b.name));
  return [...topDirs, ...topFiles];
}

/* ───────────────────────── unified diff loaders ───────────────────────── */

/** Load full-file `{ before, after? }` contents from git blobs for a working-
 *  tree or staged file.
 *  - Staged (`HEAD` vs `index`): returns both `before` and `after` strings.
 *  - Unstaged (`index` vs working tree): returns `before` (index blob) and
 *    leaves `after` undefined unless `readDiskAfter` is true (so DiffPane can
 *    either read live disk or receive an explicit string). */
export async function loadWorkingFileDiffPair(
  repoPath: string,
  filePath: string,
  staged: boolean,
  opts?: { readDiskAfter?: boolean },
): Promise<{ before: string; after?: string }> {
  if (staged) {
    const [headRes, indexRes] = await Promise.allSettled([
      api.git.fileBlob({ repoPath, filePath, side: "HEAD" }),
      api.git.fileBlob({ repoPath, filePath, side: "index" }),
    ]);
    return {
      before: headRes.status === "fulfilled" ? headRes.value.content : "",
      after: indexRes.status === "fulfilled" ? indexRes.value.content : "",
    };
  }

  const indexRes = await api.git
    .fileBlob({ repoPath, filePath, side: "index" })
    .catch(() => ({ content: "" }));

  if (opts?.readDiskAfter) {
    const absPath = joinPath(repoPath, filePath);
    const diskRes = await api.file
      .readFile({ filePath: absPath })
      .catch(() => ({ content: "" }));
    return {
      before: indexRes.content,
      after: diskRes.content.replace(/\r\n/g, "\n"),
    };
  }

  return { before: indexRes.content };
}

/** Stash a full-file diff pair in the session store and open the file in the
 *  center IDE editor in diff mode. Shared by GitRepoCard (compact click +
 *  context menu "Open in main editor") and ToolbarGitCommit. */
export async function openGitFileInMainEditor(
  repoPath: string,
  filePath: string,
  staged: boolean,
): Promise<void> {
  const absPath = joinPath(repoPath, filePath);
  const store = useSessionStore.getState();
  try {
    const pair = await loadWorkingFileDiffPair(repoPath, filePath, staged);
    store.setGitDiffPair(absPath, pair);
  } catch {
    // Still open with empty before so newly created files render as additions
    store.setGitDiffPair(absPath, { before: "" });
  }
  openFileInBotRightPanel(absPath, { diff: true });
}

/** Open a working-tree or staged file in the floating GitDiffDialog using
 *  full-file blobs (accurate line numbers and full context — never truncated
 *  patch fragments). */
export async function openGitFileInDialog(
  repoPath: string,
  filePath: string,
  staged: boolean,
): Promise<void> {
  const absPath = joinPath(repoPath, filePath);
  const pair = await loadWorkingFileDiffPair(repoPath, filePath, staged).catch(() => ({
    before: "",
    after: staged ? "" : undefined,
  }));
  useSessionStore.getState().openGitDiffDialogTab({
    id: `${absPath}::${staged ? "staged" : "work"}`,
    filePath: absPath,
    before: pair.before,
    after: staged ? (pair.after ?? "") : undefined,
    title: basename(filePath),
    repoPath,
    source: "working",
    staged,
  });
}

/* ───────────────────────── shared status icon ───────────────────────── */

export function StatusCodeIcon({ code }: { code: GitFileStatus["index"] }) {
  const label =
    code === "unmerged"
      ? "U"
      : code === "modified"
        ? "M"
        : code === "added"
          ? "A"
          : code === "deleted"
            ? "D"
            : code === "untracked"
              ? "?"
              : code === "renamed"
                ? "R"
                : code === "copied"
                  ? "C"
                  : "·";
  const color =
    code === "unmerged"
      ? "text-danger"
      : code === "added" || code === "untracked"
        ? "text-accent"
        : code === "modified" || code === "renamed" || code === "copied"
          ? "text-warning"
          : code === "deleted"
            ? "text-danger"
            : "text-content-subtle";
  return (
    <span
      className={cn(
        "w-3 shrink-0 text-center font-mono [font-size:var(--rp-fs-xxs)] font-bold",
        color,
      )}
      title={code}
    >
      {label}
    </span>
  );
}
