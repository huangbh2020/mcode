import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { basename, dirname, joinPath, relativePath } from "@renderer/lib/path.js";
import type { FileTreeEntry } from "@contracts/ipc";
import {
  useSessionStore,
  normalizeIdePathKey as normalizePathKey,
} from "@renderer/stores/sessionStore.js";
import type { TurnFileEntry } from "@renderer/lib/turnFiles.js";
import { FILE_DRAG_MIME } from "@renderer/lib/contentTag.js";
import {
  IconChevronRight,
  IconChevronDown,
  IconFolderOpen,
  IconLoader2,
  IconExternalLink,
  IconClipboard,
  IconClipboardText,
  IconCopy,
  IconMessage,
  IconCheck,
  IconAlertCircle,
  IconFolderPlus,
  IconFilePlus,
  IconFiles,
  IconEdit,
  IconTrash,
  IconWorld,
} from "@renderer/lib/icons.js";
import { FileTypeIcon, FolderTypeIcon } from "@renderer/lib/fileIcon.js";
import { localPathToFileUrl } from "@renderer/lib/browserUrl.js";
import { ConfirmDialog } from "@renderer/components/ui/confirm-dialog.js";
import { MiddleEllipsis } from "@renderer/components/ui/middle-ellipsis.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useFilesScope } from "./FilesWorkspaceContext.js";

/** Stable empty array for the expanded-dirs selector (Zustand Object.is). */
const EMPTY_EXPANDED: string[] = [];

/** Whether `targetPath` is equal to or nested inside `dirPath`. */
function isPathUnderDir(targetPath: string, dirPath: string): boolean {
  const targetKey = normalizePathKey(targetPath);
  const dirKey = normalizePathKey(dirPath);
  return targetKey === dirKey || targetKey.startsWith(dirKey + "/");
}

/** Stable empty set for the rename clash check when no sibling context exists
 *  (e.g. a node rendered at the project root with no parent container). */
const EMPTY_NAMES: Set<string> = new Set();

/**
 * Registry of mounted file-node DOM buttons, keyed by absolute file path.
 * The FileTree root owns the Map and exposes a ref callback via context so
 * every FileNodeRow can register/unregister itself. Used by the reveal
 * effect to scrollIntoView the active file's node once it mounts (which may
 * be delayed while ancestor directories lazily load their children).
 */
type FileNodeRegister = (path: string, el: HTMLButtonElement | null) => void;
const FileNodeRegistryContext = createContext<FileNodeRegister | null>(null);

/** Kind of entry the inline new-entry row creates. */
type NewEntryKind = "file" | "folder";

/** Tree-wide actions exposed by the FileTree root to its descendants.
 *  `reloadSignal` is a monotonically-increasing counter that bumps each time
 *  a tree-wide re-scan is requested; DirNodes put it in their lazy-load effect
 *  deps so a bump drops their cached `children` and re-fetches. `bumpReload`
 *  increments it. The context value is memoized on the signal so consumers
 *  only re-render when it actually changes. */
interface FileTreeActions {
  reloadSignal: number;
  bumpReload: () => void;
}
const FileTreeActionsContext = createContext<FileTreeActions | null>(null);

/** The "create in my parent dir" intent surface. A DirNode (or the FileTree
 *  root) provides a handler that opens the inline new-entry row at the top of
 *  its own children list; FileNodeRow consumes it via context so a file's
 *  right-click "新建" can create a sibling without owning a children list.
 *  Null when rendered outside a container (defensive — the menu item is then
 *  a no-op). */
type StartNewInParent = (kind: NewEntryKind) => void;
const NewInParentContext = createContext<StartNewInParent | null>(null);

/** Sibling-name set provided by a container (DirNode or the FileTree root) to
 *  its direct child rows, used by the inline rename row's clash check. The set
 *  is lowercased basenames of the container's current children (memoized per
 *  load). Null when rendered outside a container — the rename clash check then
 *  falls back to server-side rejection. */
const SiblingNamesContext = createContext<Set<string> | null>(null);

/** Shared clipboard for the file "复制/粘贴" pair. Backed by the session
 *  store (`ideCopiedFile`) so copied files survive tree refreshes and project
 *  switches, AND synced with the OS clipboard (`clipboard:writeFile` /
 *  `clipboard:hasFiles` / `file:pasteFromClipboard`) so users can paste files
 *  into Explorer/Finder/external apps/ChatComposer, or paste external files
 *  into the file tree. Null when rendered outside a FileTree. */
interface FileClipboardValue {
  copiedFile: string | null;
  canPaste: boolean;
  copyFile: (path: string) => void;
  pasteInto: (destDir: string) => Promise<boolean>;
  refreshOsHasFiles: () => void;
}
const FileClipboardContext = createContext<FileClipboardValue | null>(null);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/* ───────────────────────── context menu ───────────────────────── */

/** Shared popup + item classNames for the file-tree right-click menu. Mirrors
 *  the styling used by the Git panel's context menu (GitRepoCard) so the two
 *  surfaces stay visually consistent. */
const MENU_POPUP_CLASS = cn(
  "z-50 min-w-[160px] rounded-md border border-edge bg-surface py-1 shadow-2xl",
  "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
  "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
  "transition-[transform,opacity] duration-100",
);
const MENU_ITEM_CLASS =
  "flex w-full items-center gap-2 px-3 py-1.5 text-left [font-size:var(--right-panel-font-size)] text-content-muted outline-none select-none data-[highlighted]:bg-surface-muted";

/** One context-menu item with a leading icon. Keeps the per-row menus below
 *  compact and the icon+label spacing uniform. */
function MenuItem({
  icon,
  label,
  onClick,
  danger,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <ContextMenu.Item
      onClick={onClick}
      className={cn(MENU_ITEM_CLASS, danger && "text-danger data-[highlighted]:bg-danger/10")}
    >
      <span className="shrink-0">{icon}</span>
      <span className="truncate">{label}</span>
    </ContextMenu.Item>
  );
}

/** A horizontal divider inside a context menu. Rendered between functional
 *  groups (e.g. "new" actions vs. clipboard actions) to aid scanning. */
function MenuSeparator() {
  return <ContextMenu.Separator className="my-1 h-px bg-edge" />;
}

/** The "新建文件夹 / 新建文件" pair shared by all three right-click menus
 *  (directory, file, tree blank area). Both close the menu and then invoke the
 *  supplied starter, which opens the inline new-entry row. Rendered after a
 *  {@link MenuSeparator} so they read as a distinct "create" group. */
function NewEntryMenuItems({ onStart }: { onStart: (kind: NewEntryKind) => void }) {
  const { t } = useI18n();
  return (
    <>
      <MenuItem
        icon={<IconFolderPlus size={12} />}
        label={t("ide.tree.newFolder")}
        onClick={() => onStart("folder")}
      />
      <MenuItem
        icon={<IconFilePlus size={12} />}
        label={t("ide.tree.newFile")}
        onClick={() => onStart("file")}
      />
    </>
  );
}

/** Copy-to-clipboard with a brief inline "已复制" toast pinned to the row's
 *  top-right. Shared by the file and directory context menus. Returns the
 *  copy handler, a standalone `flash` (show the same toast without touching
 *  the OS clipboard — used by the tree-scoped file 复制), and the toast
 *  element (render once per row, near the trigger). */
function useCopyFeedback() {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flash = useCallback(() => {
    setCopied(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  }, []);
  const copy = useCallback(
    (text: string) => {
      void navigator.clipboard.writeText(text).then(flash);
    },
    [flash],
  );
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const toast = copied ? (
    <div className="pointer-events-none absolute right-2 top-0 z-50 flex -translate-y-full items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-accent [font-size:var(--right-panel-font-size)] shadow-sm">
      <IconCheck size={10} />
      {t("common.copied")}
    </div>
  ) : null;
  return { copy, flash, toast };
}

/** Paste-failure feedback: a brief danger toast pinned like the copy toast.
 *  Success needs no toast — the refreshed tree (plus the auto-expanded target
 *  directory) is the feedback. */
function usePasteFailure() {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportPasteFailed = useCallback(() => {
    setFailed(true);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setFailed(false), 2000);
  }, []);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const toast = failed ? (
    <div className="pointer-events-none absolute right-2 top-0 z-50 flex -translate-y-full items-center gap-1 rounded-md bg-danger/15 px-1.5 py-0.5 text-danger [font-size:var(--right-panel-font-size)] shadow-sm">
      <IconAlertCircle size={10} />
      {t("ide.tree.pasteFailed")}
    </div>
  ) : null;
  return { reportPasteFailed, toast };
}

/* ───────────────────────── inline new-entry row ───────────────────────── */

/** Characters that are illegal in a filename on at least one platform.
 *  Rejecting them up front avoids OS-level errors from mkdir/writeFile. */
const ILLEGAL_NAME_CHARS = /[/\\:*?"<>|]/;
/** Reserved Windows filenames (case-insensitive, with optional extension) —
 *  creating these is refused to match Explorer behavior. */
const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** A temporary inline input row rendered at the top of a container's children
 *  list (or the root listing) after the user picks "新建文件夹/文件". Mirrors
 *  VS Code's explorer: focus in, pre-select the logical name part, Enter to
 *  create, Esc/blur to cancel. Indentation matches sibling rows via `depth`.
 *
 *  Validation rejects empty names, path separators, reserved names, and names
 *  already present among the container's existing siblings (passed in so we
 *  don't have to re-list). On a valid name it calls the matching IPC
 *  (mkdir for folders, writeFile for files), then reports success to the
 *  parent so it can bump the tree-wide reload signal. */
function InlineNewEntryRow({
  depth,
  kind,
  parentPath,
  existingNames,
  onCancel,
  onCreated,
}: {
  depth: number;
  kind: NewEntryKind;
  /** Absolute path of the directory the new entry will live in. */
  parentPath: string;
  /** Basenames already in that directory (lowercased for a case-insensitive
   *  clash check, matching how macOS/Windows filesystems behave by default). */
  existingNames: Set<string>;
  onCancel: () => void;
  /** Called with the created entry's absolute path on success. */
  onCreated: (newPath: string) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Tracks an in-flight create so a second Enter doesn't double-submit.
  const submittingRef = useRef(false);

  // Autofocus + preselect on mount. For folders there's no extension, so the
  // whole placeholder is selected; for files we select up to the last dot so
  // the user can type the base name and keep the extension.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const dot = kind === "file" ? el.value.lastIndexOf(".") : -1;
    el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
  }, [kind]);

  const create = useCallback(async () => {
    if (submittingRef.current) return;
    const name = value.trim();
    if (!name) {
      onCancel();
      return;
    }
    if (ILLEGAL_NAME_CHARS.test(name) || RESERVED_NAMES.test(name)) {
      setError(t("ide.tree.nameIllegal"));
      return;
    }
    if (existingNames.has(name.toLowerCase())) {
      setError(t("ide.tree.nameExists"));
      return;
    }
    submittingRef.current = true;
    const targetPath = joinPath(parentPath, name);
    const result =
      kind === "folder"
        ? await api.file.mkdir({ dirPath: targetPath })
        : await api.file.writeFile({ filePath: targetPath, content: "" });
    submittingRef.current = false;
    if (!result.ok) {
      setError(t("ide.tree.createFailed"));
      return;
    }
    onCreated(targetPath);
  }, [value, kind, parentPath, existingNames, onCancel, onCreated, t]);

  const trimmedValue = value.trim();

  return (
    <div
      className="relative flex items-center gap-1.5 py-[3px] pr-2"
      style={{ paddingLeft: depth * 12 + 6 }}
    >
      {/* Spacer to align the icon column with directory chevrons. */}
      <span className="w-3 shrink-0" />
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-content-subtle">
        {trimmedValue ? (
          kind === "folder" ? (
            <FolderTypeIcon path={joinPath(parentPath, trimmedValue)} size={16} />
          ) : (
            <FileTypeIcon path={joinPath(parentPath, trimmedValue)} size={16} />
          )
        ) : kind === "folder" ? (
          <IconFolderPlus size={14} />
        ) : (
          <IconFilePlus size={14} />
        )}
      </span>
      <input
        ref={inputRef}
        value={value}
        // Placeholder differs by kind so the user remembers what they're making.
        placeholder={kind === "folder" ? t("ide.tree.folderNamePlaceholder") : t("ide.tree.fileNamePlaceholder")}
        onChange={(e) => {
          setValue(e.target.value);
          if (error) setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void create();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        // Commit on blur (Enter path); cancel-only on blur if empty so an
        // accidental click-away on an untouched row doesn't error-flash.
        onBlur={() => {
          if (submittingRef.current) return;
          if (value.trim() === "") onCancel();
          else void create();
        }}
        className={cn(
          "min-w-0 flex-1 rounded border bg-surface px-1 py-0 text-content outline-none",
          "[font-size:var(--right-panel-font-size)]",
          error ? "border-danger" : "border-accent focus:border-accent",
        )}
      />
      {error && (
        <span className="pointer-events-none absolute right-2 top-0 z-10 -translate-y-full whitespace-nowrap rounded bg-danger/90 px-1.5 py-0.5 text-[10px] text-white shadow">
          {error}
        </span>
      )}
    </div>
  );
}

/* ───────────────────────── inline rename row ───────────────────────── */

/** A temporary inline input row that replaces a node's label while renaming.
 *  Mirrors InlineNewEntryRow's UX (focus in, pre-select the logical name part,
 *  Enter to commit, Esc to cancel) but edits an existing entry instead of
 *  creating one. Validation rejects empty names, path separators, reserved
 *  names, and clashes with siblings — the entry's own current name is excluded
 *  via `excludeSelf` so renaming to itself (or just adjusting case) is allowed.
 *  On a valid name it calls `api.file.rename` (same-directory rename only,
 *  enforced server-side), then reports the new path to the parent. */
function InlineRenameRow({
  depth,
  initialName,
  isDir,
  parentPath,
  existingNames,
  excludeSelf,
  onCancel,
  onRenamed,
}: {
  depth: number;
  /** Current basename of the entry being renamed (pre-fills the input). */
  initialName: string;
  /** Whether the entry is a directory — controls name preselection. */
  isDir: boolean;
  /** Absolute path of the directory the entry lives in. */
  parentPath: string;
  /** Lowercased sibling basenames (for clash detection). */
  existingNames: Set<string>;
  /** The entry's own current name (lowercased); excluded from clash check so
   *  renaming to the same name (or a case-only change) is permitted. */
  excludeSelf: string;
  onCancel: () => void;
  /** Called with the new absolute path on success. */
  onRenamed: (newPath: string) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initialName);
  const [error, setError] = useState<string | null>(null);
  // Tracks an in-flight rename so a second Enter doesn't double-submit.
  const submittingRef = useRef(false);

  // Autofocus + preselect on mount. For folders the whole name is selected;
  // for files we select up to the last dot so the extension is preserved.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const dot = isDir ? -1 : el.value.lastIndexOf(".");
    el.setSelectionRange(0, dot > 0 ? dot : el.value.length);
  }, [isDir]);

  const commit = useCallback(async () => {
    if (submittingRef.current) return;
    const name = value.trim();
    if (!name) {
      onCancel();
      return;
    }
    if (ILLEGAL_NAME_CHARS.test(name) || RESERVED_NAMES.test(name)) {
      setError(t("ide.tree.nameIllegal"));
      return;
    }
    // Allow a no-op / case-only rename (exclude the entry itself from clash).
    if (name.toLowerCase() !== excludeSelf && existingNames.has(name.toLowerCase())) {
      setError(t("ide.tree.nameExists"));
      return;
    }
    // Nothing changed — just cancel (server would reject a same-path rename).
    if (name === initialName) {
      onCancel();
      return;
    }
    submittingRef.current = true;
    const oldPath = joinPath(parentPath, initialName);
    const newPath = joinPath(parentPath, name);
    const result = await api.file.rename({ oldPath, newPath });
    submittingRef.current = false;
    if (!result.ok) {
      setError(t("ide.tree.renameFailed"));
      return;
    }
    onRenamed(newPath);
  }, [value, initialName, isDir, parentPath, existingNames, excludeSelf, onCancel, onRenamed, t]);

  const previewPath = joinPath(parentPath, value.trim() || initialName);

  return (
    <div
      className="relative flex items-center gap-1.5 py-[3px] pr-2"
      style={{ paddingLeft: depth * 12 + 6 }}
    >
      <span className="w-3 shrink-0" />
      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-content-subtle">
        {isDir ? <FolderTypeIcon path={previewPath} size={16} /> : <FileTypeIcon path={previewPath} size={16} />}
      </span>
      <input
        ref={inputRef}
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          if (error) setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        onBlur={() => {
          if (submittingRef.current) return;
          if (value.trim() === "") onCancel();
          else void commit();
        }}
        className={cn(
          "min-w-0 flex-1 rounded border bg-surface px-1 py-0 text-content outline-none",
          "[font-size:var(--right-panel-font-size)]",
          error ? "border-danger" : "border-accent focus:border-accent",
        )}
      />
      {error && (
        <span className="pointer-events-none absolute right-2 top-0 z-10 -translate-y-full whitespace-nowrap rounded bg-danger/90 px-1.5 py-0.5 text-[10px] text-white shadow">
          {error}
        </span>
      )}
    </div>
  );
}

/* ───────────────────────── FileTree root ───────────────────────── */

/**
 * File tree — a lazily-loaded, expandable directory tree scoped to a single
 * project root. Root-level entries are fetched on mount; deeper levels fetch
 * on first expand. Expanded-dir state is persisted in the session store so
 * it survives restarts.
 *
 * The tree also surfaces "agent-touched" files: any file in the active
 * session's `turnFilesBySession` gets a colored dot so the user can spot
 * what the agent just changed without scanning every node.
 */
export function FileTree({
  projectPath,
  onRootLoadError,
}: {
  projectPath: string;
  onRootLoadError?: (failed: boolean) => void;
}) {
  const { t } = useI18n();
  const { bucketKey: pid, forceSidebar } = useFilesScope();
  const activeFile = useSessionStore((s) =>
    pid ? s.ideActiveFileByProject[pid] ?? null : null,
  );
  const setDirExpandedStore = useSessionStore((s) => s.setDirExpanded);
  const setDirExpanded = useCallback(
    (dirPath: string, open: boolean) => setDirExpandedStore(dirPath, open, pid ?? undefined),
    [setDirExpandedStore, pid],
  );
  const openFileInIde = useSessionStore((s) => s.openFileInIde);
  const clearIdeTreeReveal = useSessionStore((s) => s.clearIdeTreeReveal);

  // Root-level listing. Refetched when the project root changes (different
  // active session -> different project) OR when `reloadSignal` bumps (a
  // descendant created/deleted an entry and asked the tree to re-scan).
  const [entries, setEntries] = useState<FileTreeEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [reloadSignal, setReloadSignal] = useState(0);
  const bumpReload = useCallback(() => setReloadSignal((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api.file
      .listDir({ projectPath, dirPath: "" })
      .then(({ entries }) => {
        if (!cancelled) {
          setEntries(entries);
          setLoading(false);
          onRootLoadError?.(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setEntries([]);
          setLoading(false);
          onRootLoadError?.(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectPath, reloadSignal, onRootLoadError]);

  // Root-level inline new-entry row, opened by the blank-area context menu.
  // Lives at the top of the entries list (depth 0 == project root). After a
  // successful create we bump the reload signal to re-scan the root.
  const [creating, setCreating] = useState<NewEntryKind | null>(null);
  const startCreating = useCallback((kind: NewEntryKind) => setCreating(kind), []);
  const handleCreated = useCallback(
    (newPath: string) => {
      const wasFile = creating === "file";
      setCreating(null);
      bumpReload();
      // Open files in the center editor (VS Code parity); folders just appear.
      if (wasFile) {
        openFileInIde(newPath, {
          bucketKey: pid ?? undefined,
          forceSidebar: forceSidebar || undefined,
        });
      }
    },
    [bumpReload, creating, openFileInIde, pid, forceSidebar],
  );

  // Shared clipboard for the 复制/粘贴 pair (see FileClipboardContext).
  const copiedFile = useSessionStore((s) => s.ideCopiedFile);
  const setIdeCopiedFile = useSessionStore((s) => s.setIdeCopiedFile);
  const [osHasFiles, setOsHasFiles] = useState(false);
  const refreshOsHasFiles = useCallback(() => {
    void api.clipboardFile
      .hasFiles()
      .then(({ hasFiles }) => setOsHasFiles(hasFiles))
      .catch(() => setOsHasFiles(false));
  }, []);
  useEffect(() => {
    refreshOsHasFiles();
    window.addEventListener("focus", refreshOsHasFiles);
    return () => window.removeEventListener("focus", refreshOsHasFiles);
  }, [refreshOsHasFiles]);
  const copyFile = useCallback(
    (filePath: string) => {
      setIdeCopiedFile(filePath);
      void api.clipboardFile.writeFile({ filePath }).then((res) => {
        if (res.ok) {
          setOsHasFiles(true);
        } else {
          console.warn("clipboardFile.writeFile failed:", res.error);
        }
      }).catch((err) => {
        console.warn("clipboardFile.writeFile failed:", err);
      });
    },
    [setIdeCopiedFile],
  );
  const pasteInto = useCallback(
    async (destDir: string): Promise<boolean> => {
      const suffix = t("ide.tree.copyNameSuffix");
      const { hasFiles } = await api.clipboardFile
        .hasFiles()
        .catch(() => ({ hasFiles: false }));
      if (hasFiles) {
        const res = await api.file.pasteFromClipboard({ destDir, suffix });
        if (res.ok) {
          bumpReload();
          return true;
        }
        return false;
      }
      if (!copiedFile) return false;
      const result = await api.file.copy({
        srcPath: copiedFile,
        destDir,
        suffix,
      });
      if (!result.ok) return false;
      bumpReload();
      return true;
    },
    [copiedFile, bumpReload, t],
  );
  const fileClipboard = useMemo<FileClipboardValue>(
    () => ({
      copiedFile,
      canPaste: Boolean(copiedFile) || osHasFiles,
      copyFile,
      pasteInto,
      refreshOsHasFiles,
    }),
    [copiedFile, osHasFiles, copyFile, pasteInto, refreshOsHasFiles],
  );
  const { reportPasteFailed, toast: pasteFailedToast } = usePasteFailure();
  // Paste into the project root. Name clashes are resolved main-side
  // ("name 副本.ext", never overwrites); failure pins a danger toast.
  const handlePasteRoot = useCallback(async () => {
    const ok = await pasteInto(projectPath);
    if (!ok) reportPasteFailed();
  }, [pasteInto, projectPath, reportPasteFailed]);

  // Registry of mounted file-node buttons, used by the reveal effect below.
  // useRef (not state) so register/unregister never triggers a re-render; the
  // reveal effect polls it via rAF. Cleared implicitly on remount
  // (key={projectPath} in FilesPanel).
  const nodeMap = useRef<Map<string, HTMLButtonElement>>(new Map());
  const registerNode = useCallback((path: string, el: HTMLButtonElement | null) => {
    const key = normalizePathKey(path);
    if (el) nodeMap.current.set(key, el);
    else nodeMap.current.delete(key);
  }, []);

  // Reveal a file in the tree: expand its ancestor dirs (so the node
  // mounts - DirNode only renders children when open) then scroll it into
  // view. Ancestor expansion is an async chain (setDirExpanded -> re-render ->
  // DirNode lazy-loads children -> child mounts), so we can't scroll
  // synchronously; we poll the node registry across rAF frames until the node
  // appears (or give up after ~1.5s). Shared by the active-file reveal
  // effect and the store-driven ideTreeReveal effect (turn-files card click
  // and 定位到工作树 button). Returns a cancel fn for the caller's effect cleanup.
  const revealPath = useCallback(
    (
      filePath: string,
      block: ScrollLogicalPosition = "nearest",
      onDone?: () => void,
    ): (() => void) => {
      // Build the ancestor dir chain from projectPath down to the file's parent
      // dir using projectPath's native separator so expanded keys match the
      // DirNode entry.path strings returned by listDir.
      const sep = projectPath.includes("\\") ? "\\" : "/";
      const rootTrimmed = projectPath.replace(/[\\/]+$/, "");
      const rootParts = rootTrimmed.replace(/\\/g, "/").split("/").filter(Boolean);
      const fileParts = filePath.trim().replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
      const rootKey = normalizePathKey(projectPath);
      const fileKey = normalizePathKey(filePath);
      if (fileKey.startsWith(rootKey + "/") && fileParts.length > rootParts.length + 1) {
        let acc = rootTrimmed;
        for (let i = rootParts.length; i < fileParts.length - 1; i++) {
          acc = `${acc}${sep}${fileParts[i]}`;
          setDirExpanded(acc, true);
        }
      }

      const targetKey = fileKey;
      let frames = 0;
      const MAX_FRAMES = 90; // ~1.5s @60fps - enough for nested async dir loads
      let raf = 0;
      const tryScroll = () => {
        const node = nodeMap.current.get(targetKey);
        if (node) {
          node.scrollIntoView({ block, behavior: "smooth" });
          onDone?.();
          return;
        }
        if (++frames < MAX_FRAMES) {
          raf = requestAnimationFrame(tryScroll);
        } else {
          // Ancestors still loading after the budget - give up silently.
          onDone?.();
        }
      };
      raf = requestAnimationFrame(tryScroll);
      return () => cancelAnimationFrame(raf);
    },
    [projectPath, setDirExpanded],
  );

  // Diff reviews render in the center editor and must not drag the tree
  // around (per-click ancestor expansion + smooth scroll is pure noise);
  // plain (edit/preview) opens keep the classic "follow the editor" below.
  const activeFileIsDiff = useSessionStore((s) =>
    pid != null &&
    activeFile != null &&
    (s.ideFileViewModeByProject[pid]?.[activeFile] ?? null) === "diff",
  );

  // Reveal the currently-active editor file (classic "follow the editor").
  // Wait until the root listing finishes loading so rAF frames aren't spent
  // while the tree is still rendering the loading spinner. Track the last
  // revealed target so a tree reload (create/delete/refresh) does not
  // re-expand folders the user deliberately collapsed.
  const lastRevealedRef = useRef<string | null>(null);
  useEffect(() => {
    if (loading || !activeFile || !isPathUnderDir(activeFile, projectPath)) {
      if (!activeFile) lastRevealedRef.current = null;
      return;
    }
    if (activeFileIsDiff) return;
    const target = `${normalizePathKey(projectPath)}\0${normalizePathKey(activeFile)}`;
    if (lastRevealedRef.current === target) return;
    lastRevealedRef.current = target;
    return revealPath(activeFile, "nearest");
  }, [loading, activeFile, activeFileIsDiff, projectPath, revealPath]);

  // Reveal an explicitly-requested target (store action revealInFileTree,
  // fired by clicking a turn-files card row or its 定位到工作树 button).
  // Identity-driven: the action always sets a fresh {filePath, nonce} object,
  // so each request re-runs this effect even for the same path. Wait until
  // root loading finishes, center the target row, then clear the consumed
  // request so later tab switches / tree refreshes don't re-scroll to it.
  const treeReveal = useSessionStore((s) => s.ideTreeReveal);
  useEffect(() => {
    if (loading || !treeReveal || !isPathUnderDir(treeReveal.filePath, projectPath)) return;
    return revealPath(treeReveal.filePath, "center", () => clearIdeTreeReveal(treeReveal.nonce));
  }, [loading, treeReveal, projectPath, revealPath, clearIdeTreeReveal]);

  // Precompute lowercased sibling names for the root-level clash check so the
  // InlineNewEntryRow gets a stable Set (no per-render allocation in the row).
  // MUST run before the `loading` early-return below: useMemoLowercasedNames
  // wraps useMemo, and the Rules of Hooks require the same hooks in the same
  // order on every render. Calling it while loading is harmless — `entries`
  // is [] then, so it just memoizes an empty Set.
  const rootNames = useMemoLowercasedNames(entries);

  if (loading) {
    return (
      <div className="flex items-center gap-1.5 px-3 py-2 text-content-subtle [font-size:var(--rp-fs-xs)]">
        <IconLoader2 size={12} className="animate-spin" />
        {t("ide.files.readingDir")}
      </div>
    );
  }

  // The blank-area context menu (new file/folder at the project root) wraps
  // the whole tree body, including the empty-directory case so a brand-new
  // project can still create its first entry via right-click. The body is
  // `relative` so the paste-failure toast can pin to its top-right.
  const treeBody = (
    <div
      className="relative min-h-full py-1 [font-size:var(--right-panel-font-size)]"
      onKeyDown={(e) => {
        if (isEditableTarget(e.target)) return;
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "v") {
          if (!fileClipboard.canPaste) return;
          e.preventDefault();
          void handlePasteRoot();
        }
      }}
    >
      {pasteFailedToast}
      {creating && (
        <InlineNewEntryRow
          depth={0}
          kind={creating}
          parentPath={projectPath}
          existingNames={rootNames}
          onCancel={() => setCreating(null)}
          onCreated={handleCreated}
        />
      )}
      {entries.length === 0 && !creating ? (
        <div className="px-3 py-2 text-content-subtle [font-size:var(--rp-fs-xs)]">
          {t("ide.files.emptyDir")}
        </div>
      ) : (
        <SiblingNamesContext.Provider value={rootNames}>
          {entries.map((e) => (
            <TreeNode key={e.path} entry={e} depth={0} projectPath={projectPath} />
          ))}
        </SiblingNamesContext.Provider>
      )}
    </div>
  );

  return (
    <FileClipboardContext.Provider value={fileClipboard}>
      <FileNodeRegistryContext.Provider value={registerNode}>
        <FileTreeActionsContext.Provider value={{ reloadSignal, bumpReload }}>
          {/* NewInParentContext at the root level: a file row whose nearest
              container IS the project root forwards "新建" here, opening the
              root-level inline row. Deeper DirNodes override this provider. */}
          <NewInParentContext.Provider value={startCreating}>
            <ContextMenu.Root
              onOpenChange={(open) => {
                if (open) refreshOsHasFiles();
              }}
            >
              <ContextMenu.Trigger
                render={<div className="min-h-full" />}
              >
                {treeBody}
              </ContextMenu.Trigger>
              <ContextMenu.Portal>
                <ContextMenu.Positioner>
                  <ContextMenu.Popup className={MENU_POPUP_CLASS}>
                    <NewEntryMenuItems onStart={startCreating} />
                    {fileClipboard.canPaste && (
                      <>
                        <MenuSeparator />
                        <MenuItem
                          icon={<IconClipboardText size={12} />}
                          label={t("ide.tree.paste")}
                          onClick={() => void handlePasteRoot()}
                        />
                      </>
                    )}
                  </ContextMenu.Popup>
                </ContextMenu.Positioner>
              </ContextMenu.Portal>
            </ContextMenu.Root>
          </NewInParentContext.Provider>
        </FileTreeActionsContext.Provider>
      </FileNodeRegistryContext.Provider>
    </FileClipboardContext.Provider>
  );
}

/** Build a lowercased Set of entry basenames for the InlineNewEntryRow clash
 *  check. Memoized so the row receives a stable reference across re-renders. */
function useMemoLowercasedNames(entries: FileTreeEntry[]): Set<string> {
  return useMemo(() => {
    const set = new Set<string>();
    for (const e of entries) set.add(e.name.toLowerCase());
    return set;
  }, [entries]);
}

/** Maximum number of single-subdir levels to absorb into one row. Caps a
 *  pathological deep chain so the compact loop can't block the renderer. */
const MAX_COMPACT_DEPTH = 24;

/** Load `startPath`'s entries, then keep descending as long as the dir has
 *  exactly one entry and it's a subdir, absorbing each step into a compact
 *  chain (VS Code "Compact Folders"). Returns the end dir's absolute path, the
 *  absorbed name segments (excluding startPath's own name), and the end dir's
 *  entries. */
async function loadAndCompact(
  projectPath: string,
  startPath: string,
): Promise<{
  endPath: string;
  extraSegments: string[];
  children: FileTreeEntry[];
}> {
  const extraSegments: string[] = [];
  let currentPath = startPath;
  let entries: FileTreeEntry[] = [];
  const rootTrimmed = projectPath.replace(/[\\/]+$/, "");
  for (let i = 0; i < MAX_COMPACT_DEPTH; i++) {
    // dirPath is relative to projectPath; compute it from the absolute path
    // (same trick the old lazy-load used).
    const dirPath = currentPath.slice(rootTrimmed.length).replace(/^[\\/]/, "");
    const result = await api.file.listDir({ projectPath, dirPath });
    entries = result.entries;
    // Compact only when there's exactly one entry and it's a directory.
    if (entries.length === 1 && entries[0].isDir) {
      extraSegments.push(entries[0].name);
      currentPath = entries[0].path;
    } else {
      break;
    }
  }
  return { endPath: currentPath, extraSegments, children: entries };
}

/* ───────────────────────── TreeNode ───────────────────────── */

/** One node in the tree — either a directory (expandable, lazy-loads children)
 *  or a file (clickable, opens in the editor). Indentation is driven by
 *  `depth` via inline padding-left so the tree needs no nested DOM for
 *  alignment. */
function TreeNode({
  entry,
  depth,
  projectPath,
}: {
  entry: FileTreeEntry;
  depth: number;
  projectPath: string;
}) {
  // Expanded dirs + active file are scoped to the active workspace bucket.
  const { bucketKey: pid, forceSidebar } = useFilesScope();
  // Select membership as a primitive instead of the array reference: the old
  // array selector returned a fresh bucket per toggle, and since Zustand
  // compares selector results with Object.is, EVERY node re-rendered whenever
  // ANY dir expanded/collapsed. A boolean only re-renders this node when its
  // own membership flips.
  const entryKey = normalizePathKey(entry.path);
  const isOpen = useSessionStore((s) =>
    pid ? (s.ideExpandedDirsByProject[pid] ?? EMPTY_EXPANDED).some((d) => normalizePathKey(d) === entryKey) : false,
  );
  const toggleDirExpandedStore = useSessionStore((s) => s.toggleDirExpanded);
  const setDirExpandedStore = useSessionStore((s) => s.setDirExpanded);
  const openFileInIde = useSessionStore((s) => s.openFileInIde);
  const setDirExpanded = useCallback(
    (dirPath: string, open: boolean) => setDirExpandedStore(dirPath, open, pid ?? undefined),
    [setDirExpandedStore, pid],
  );
  const activeFile = useSessionStore((s) =>
    pid ? s.ideActiveFileByProject[pid] ?? null : null,
  );

  const isActiveFile = activeFile != null && normalizePathKey(activeFile) === entryKey;

  if (entry.isDir) {
    return (
      <DirNode
        entry={entry}
        depth={depth}
        projectPath={projectPath}
        isOpen={isOpen}
        onToggle={() => toggleDirExpandedStore(entry.path, pid ?? undefined)}
        setDirExpanded={setDirExpanded}
      />
    );
  }

  return (
    <FileNodeRow
      name={entry.name}
      path={entry.path}
      depth={depth}
      active={isActiveFile}
      onClick={() =>
        openFileInIde(entry.path, {
          bucketKey: pid ?? undefined,
          forceSidebar: forceSidebar || undefined,
        })
      }
      projectPath={projectPath}
    />
  );
}

/** Directory node — toggles expansion; children load lazily on first open.
 *  Directories stay collapsed until the user clicks them (no auto-open of
 *  single-level subdir chains); the active-file reveal effect below expands
 *  ancestors programmatically instead.
 *
 *  Owns the inline new-entry row for its own children list: the "新建" menu
 *  items (from this dir's context menu OR from a child file's menu, via
 *  {@link NewInParentContext}) open a {@link InlineNewEntryRow} at the top of
 *  the children. On create it bumps the tree-wide reload signal so the new
 *  entry re-renders as a real node. */
function DirNode({
  entry,
  depth,
  projectPath,
  isOpen,
  onToggle,
  setDirExpanded,
}: {
  entry: FileTreeEntry;
  depth: number;
  projectPath: string;
  isOpen: boolean;
  onToggle: () => void;
  setDirExpanded: (dirPath: string, open: boolean) => void;
}) {
  const { t } = useI18n();
  // Tree-wide reload signal: a bump means a sibling/dir was created or
  // deleted somewhere, so drop this node's cached children and re-fetch.
  const actions = useContext(FileTreeActionsContext);
  const reloadSignal = actions?.reloadSignal ?? 0;
  const openFileInIde = useSessionStore((s) => s.openFileInIde);

  const [children, setChildren] = useState<FileTreeEntry[] | null>(null);
  const [extraSegments, setExtraSegments] = useState<string[]>([]);
  const [endPath, setEndPath] = useState<string>(entry.path);
  const [loading, setLoading] = useState(false);
  // Inline new-entry row state: null = hidden, "file"|"folder" = showing.
  const [creating, setCreating] = useState<NewEntryKind | null>(null);
  // Inline rename mode: when true the directory label is replaced by an input.
  const [renaming, setRenaming] = useState(false);
  // Pending delete confirmation dialog state.
  const [pendingDelete, setPendingDelete] = useState(false);
  const { copy: copyWithFeedback, toast: copiedToast } = useCopyFeedback();
  const { reportPasteFailed, toast: pasteFailedToast } = usePasteFailure();
  const fileClipboard = useContext(FileClipboardContext);
  const closeFilesUnderDir = useSessionStore((s) => s.closeFilesUnderDir);
  const renamePathInIde = useSessionStore((s) => s.renamePathInIde);
  // In-flight delete guard so a double-confirm can't fire twice.
  const deletingRef = useRef(false);

  // Track the last reload signal we acted on so we can diff and force a
  // re-load even when `children` is already cached (the normal guard would
  // skip re-fetch once children is non-null).
  const lastReloadRef = useRef(reloadSignal);

  // Lazy-load + compact when first expanded, and re-load when the tree-wide
  // reload signal bumps (a create/delete happened). On a forced reload we
  // bypass the `children !== null` cache guard by comparing the signal to the
  // last-seen value.
  useEffect(() => {
    if (!isOpen) return;
    // Skip work if children are loaded AND the signal hasn't moved since.
    if (children !== null && reloadSignal === lastReloadRef.current) return;
    lastReloadRef.current = reloadSignal;
    let cancelled = false;
    setLoading(true);
    loadAndCompact(projectPath, entry.path)
      .then(({ endPath: ep, extraSegments: segs, children: kids }) => {
        if (cancelled) return;
        setChildren(kids);
        setExtraSegments(segs);
        setEndPath(ep);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setChildren([]);
        setExtraSegments([]);
        setEndPath(entry.path);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // `children` intentionally omitted: including it would re-run on every
    // successful load (setChildren) and cancel the in-flight request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, entry.path, projectPath, reloadSignal]);

  // If the active file lives under endPath (the compacted dir), make sure
  // endPath is in the store's expandedDirs so the reveal effect can descend.
  // Compaction means the intermediate dirs in the chain don't have their own
  // DirNode rows, so the store wouldn't otherwise know to expand them.
  const { bucketKey: scopePid, forceSidebar } = useFilesScope();
  const activeFile = useSessionStore((s) =>
    scopePid ? s.ideActiveFileByProject[scopePid] ?? null : null,
  );
  useEffect(() => {
    if (!isOpen || !activeFile) return;
    if (endPath !== entry.path && isPathUnderDir(activeFile, endPath)) {
      setDirExpanded(endPath, true);
    }
  }, [isOpen, activeFile, endPath, entry.path, setDirExpanded]);

  // Build the display label: entry.name + absorbed segments, joined by "/".
  // e.g. entry.name="apps", extraSegments=["desktop","src"] -> "apps/desktop/src".
  const label =
    extraSegments.length > 0 ? `${entry.name}/${extraSegments.join("/")}` : entry.name;

  // Open the inline new-entry row. Expands the dir first so the row (rendered
  // inside the children block) is visible; children lazy-load in parallel.
  const startCreating = useCallback(
    (kind: NewEntryKind) => {
      if (!isOpen) onToggle();
      setCreating(kind);
    },
    [isOpen, onToggle],
  );

  const handleCreated = useCallback(
    (newPath: string) => {
      setCreating(null);
      actions?.bumpReload();
      if (creating === "file") {
        openFileInIde(newPath, {
          bucketKey: scopePid ?? undefined,
          forceSidebar: forceSidebar || undefined,
        });
      }
    },
    [actions, creating, openFileInIde, scopePid, forceSidebar],
  );

  // Rename the directory. On success: exit rename mode, re-scan the tree, and
  // migrate any editor state (open tabs / expanded dirs) keyed under the old
  // path to the new one so nothing dangles.
  const handleRenamed = useCallback(
    (newPath: string) => {
      setRenaming(false);
      actions?.bumpReload();
      renamePathInIde(endPath, newPath, true, scopePid ?? undefined);
    },
    [actions, endPath, renamePathInIde, scopePid],
  );

  // Confirm-approved delete: trash the dir, re-scan, and close any editor tabs
  // that lived under it. Guarded so a re-confirm can't double-fire.
  const handleDelete = useCallback(async () => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    const result = await api.file.delete({ targetPath: endPath });
    deletingRef.current = false;
    if (!result.ok) return;
    actions?.bumpReload();
    closeFilesUnderDir(endPath, {
      bucketKey: scopePid ?? undefined,
      forceSidebar: forceSidebar || undefined,
    });
  }, [actions, endPath, closeFilesUnderDir, scopePid, forceSidebar]);

  // Paste the tree's stashed file into this directory. On success the row is
  // expanded (a collapsed dir would otherwise swallow the result silently)
  // and the tree re-scans; on failure a danger toast pins to the row. The
  // destination uses `endPath` so a compact-folders row pastes into the real
  // (deepest) dir it displays.
  const handlePaste = useCallback(async () => {
    if (!fileClipboard) return;
    const ok = await fileClipboard.pasteInto(endPath);
    if (!ok) {
      reportPasteFailed();
      return;
    }
    setDirExpanded(entry.path, true);
  }, [fileClipboard, endPath, entry.path, setDirExpanded, reportPasteFailed]);

  // Lowercased child names for the inline row's clash check (stable per load).
  const childNames = useMemo(() => {
    const set = new Set<string>();
    if (children) for (const c of children) set.add(c.name.toLowerCase());
    return set;
  }, [children]);

  // This dir's own siblings (provided by the parent container) — used by the
  // rename row to detect a name clash with a sibling dir/file. Null at the root
  // (no parent container); falls back to server-side rejection.
  const siblingNames = useContext(SiblingNamesContext);

  return (
    <div className="relative">
      {/* Provide a "create sibling" handler to descendant file rows so their
          right-click "新建" routes here (into this dir's children list). */}
      <NewInParentContext.Provider value={startCreating}>
        {renaming ? (
          // Rename mode replaces the label row with an inline input. Use the
          // real leaf basename of endPath (handles compact-folders where
          // entry.name is only the first segment).
          <InlineRenameRow
            depth={depth}
            initialName={basename(endPath)}
            isDir
            parentPath={dirname(endPath)}
            existingNames={siblingNames ?? EMPTY_NAMES}
            excludeSelf={basename(endPath).toLowerCase()}
            onCancel={() => setRenaming(false)}
            onRenamed={handleRenamed}
          />
        ) : (
        <ContextMenu.Root
          onOpenChange={(open) => {
            if (open) fileClipboard?.refreshOsHasFiles();
          }}
        >
          <ContextMenu.Trigger
            render={
              <button
                type="button"
                onClick={onToggle}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "v") {
                    if (!fileClipboard?.canPaste) return;
                    e.preventDefault();
                    e.stopPropagation();
                    void handlePaste();
                  }
                }}
                className={cn(
                  "flex w-full items-center gap-1.5 py-[3px] pr-2 text-left transition-colors hover:bg-surface-hover/50",
                )}
                style={{ paddingLeft: depth * 12 + 6 }}
                title={endPath}
              />
            }
          >
            <span className="flex w-3 shrink-0 items-center justify-center text-content-subtle">
              {isOpen ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
            </span>
            <FolderTypeIcon path={endPath} open={isOpen} size={16} />
            <MiddleEllipsis text={label} className="text-content-muted" />
            {loading && <IconLoader2 size={10} className="ml-auto shrink-0 animate-spin text-content-subtle" />}
          </ContextMenu.Trigger>
          <ContextMenu.Portal>
            <ContextMenu.Positioner>
              <ContextMenu.Popup className={MENU_POPUP_CLASS}>
                <MenuItem
                  icon={<IconFolderOpen size={12} />}
                  label={isOpen ? t("ide.tree.collapse") : t("ide.tree.expand")}
                  onClick={onToggle}
                />
                <MenuSeparator />
                <NewEntryMenuItems onStart={startCreating} />
                <MenuSeparator />
                <MenuItem
                  icon={<IconExternalLink size={12} />}
                  label={t("ide.tree.revealInFileManager")}
                  onClick={() => void api.shell.showItemInFolder({ path: endPath })}
                />
                <MenuItem
                  icon={<IconClipboard size={12} />}
                  label={t("ide.tree.copyAbsPath")}
                  onClick={() => copyWithFeedback(endPath)}
                />
                <MenuItem
                  icon={<IconCopy size={12} />}
                  label={t("ide.tree.copyRelPath")}
                  onClick={() => copyWithFeedback(relativePath(endPath, projectPath))}
                />
                {fileClipboard?.canPaste && (
                  <MenuItem
                    icon={<IconClipboardText size={12} />}
                    label={t("ide.tree.paste")}
                    onClick={() => void handlePaste()}
                  />
                )}
                <MenuSeparator />
                <MenuItem
                  icon={<IconEdit size={12} />}
                  label={t("common.rename")}
                  onClick={() => setRenaming(true)}
                />
                <MenuItem
                  icon={<IconTrash size={12} />}
                  label={t("common.delete")}
                  danger
                  onClick={() => setPendingDelete(true)}
                />
              </ContextMenu.Popup>
            </ContextMenu.Positioner>
          </ContextMenu.Portal>
        </ContextMenu.Root>
        )}
        {copiedToast}
        {pasteFailedToast}
        <ConfirmDialog
          open={pendingDelete}
          title={t("ide.tree.deleteFolderTitle")}
          description={
            <>
              {t("ide.tree.deleteConfirmQ", { name: label })}
              <br />
              <span className="text-content-subtle">{t("ide.tree.deleteFolderNote")}</span>
            </>
          }
          confirmText={t("common.delete")}
          cancelText={t("common.cancel")}
          danger
          onOpenChange={(open) => {
            if (!open) setPendingDelete(false);
          }}
          onConfirm={() => void handleDelete()}
        />
        {isOpen && children && (
          <div className="relative">
            {/* Subtle VS Code-style vertical indent guide aligned under the parent chevron. */}
            <span
              aria-hidden
              className="pointer-events-none absolute bottom-0 top-0 w-px bg-edge/50"
              style={{ left: depth * 12 + 12 }}
            />
            {creating && (
              <InlineNewEntryRow
                depth={depth + 1}
                kind={creating}
                parentPath={endPath}
                existingNames={childNames}
                onCancel={() => setCreating(null)}
                onCreated={handleCreated}
              />
            )}
            <SiblingNamesContext.Provider value={childNames}>
              {children.map((c) => (
                <TreeNode key={c.path} entry={c} depth={depth + 1} projectPath={projectPath} />
              ))}
            </SiblingNamesContext.Provider>
          </div>
        )}
      </NewInParentContext.Provider>
    </div>
  );
}

/** File node row — shared by the top-level listing and nested children. Shows
 *  an agent-touched marker if this file is in the active session's turn-files. */
function FileNodeRow({
  name,
  path,
  depth,
  active,
  onClick,
  projectPath,
}: {
  name: string;
  path: string;
  depth: number;
  active: boolean;
  onClick: () => void;
  projectPath: string;
}) {
  const { t } = useI18n();
  // Agent-touched marker: look up this file in the active session's turn-files.
  const turnFile = useAgentTouchedFile(path);
  // Register this button with the FileTree's node registry so the reveal
  // effect can scrollIntoView it once mounted (may be delayed while ancestor
  // dirs lazily load). Null when rendered outside a FileTree (defensive).
  const registerNode = useContext(FileNodeRegistryContext);
  // "Create sibling" intent surface: opens the inline new-entry row in the
  // nearest container (the file's parent dir). Null outside a FileTree.
  const startNewInParent = useContext(NewInParentContext);
  const { copy: copyWithFeedback, flash: flashCopied, toast: copiedToast } = useCopyFeedback();
  const { reportPasteFailed, toast: pasteFailedToast } = usePasteFailure();
  // Tree-scoped file clipboard: stash this file for a later 粘贴 into any
  // directory (or the project root). Null outside a FileTree — item hidden.
  const fileClipboard = useContext(FileClipboardContext);
  const enqueueChatFile = useSessionStore((s) => s.enqueueChatFile);
  // Tree-wide reload signal — used to re-scan after rename/delete. Null when
  // rendered outside a FileTree (the menu items are then hidden anyway).
  const actions = useContext(FileTreeActionsContext);
  // Sibling names (lowercased) for the rename clash check; provided by the
  // containing DirNode / FileTree root. Null outside a tree.
  const siblingNames = useContext(SiblingNamesContext);
  const { bucketKey: scopePid, forceSidebar } = useFilesScope();
  const closeFileInIde = useSessionStore((s) => s.closeFileInIde);
  const renamePathInIde = useSessionStore((s) => s.renamePathInIde);
  // Inline rename mode and pending-delete confirmation dialog.
  const [renaming, setRenaming] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(false);
  // In-flight delete guard so a double-confirm can't fire twice.
  const deletingRef = useRef(false);

  const handleRenamed = useCallback(
    (newPath: string) => {
      setRenaming(false);
      actions?.bumpReload();
      renamePathInIde(path, newPath, false, scopePid ?? undefined);
    },
    [actions, path, renamePathInIde, scopePid],
  );

  const handleDelete = useCallback(async () => {
    if (deletingRef.current) return;
    deletingRef.current = true;
    const result = await api.file.delete({ targetPath: path });
    deletingRef.current = false;
    if (!result.ok) return;
    const store = useSessionStore.getState();
    if (store.ideCopiedFile === path) store.setIdeCopiedFile(null);
    actions?.bumpReload();
    closeFileInIde(path, {
      bucketKey: scopePid ?? undefined,
      forceSidebar: forceSidebar || undefined,
    });
  }, [actions, path, closeFileInIde, scopePid, forceSidebar]);

  // Paste the tree's stashed file into this file's parent dir (VS Code parity:
  // pasting on a file targets its containing folder). The parent is necessarily
  // expanded — this row is rendered inside it — so the pasted entry appears as
  // soon as the tree re-scans; failure pins a danger toast to the row.
  const handlePaste = useCallback(async () => {
    if (!fileClipboard) return;
    const ok = await fileClipboard.pasteInto(dirname(path));
    if (!ok) reportPasteFailed();
  }, [fileClipboard, path, reportPasteFailed]);

  return (
    <div className="relative">
      {renaming ? (
        <InlineRenameRow
          depth={depth}
          initialName={name}
          isDir={false}
          parentPath={dirname(path)}
          existingNames={siblingNames ?? EMPTY_NAMES}
          excludeSelf={name.toLowerCase()}
          onCancel={() => setRenaming(false)}
          onRenamed={handleRenamed}
        />
      ) : (
      <ContextMenu.Root
        onOpenChange={(open) => {
          if (open) fileClipboard?.refreshOsHasFiles();
        }}
      >
        <ContextMenu.Trigger
          render={
            <button
              type="button"
              ref={registerNode ? (el) => registerNode(path, el) : undefined}
              draggable
              onDragStart={(e) => {
                // Stash the file path in a custom MIME type so the composer's drop
                // handler can read it. effectAllowed=copy signals "this creates a
                // new reference" (not a move).
                e.dataTransfer.setData(FILE_DRAG_MIME, path);
                e.dataTransfer.effectAllowed = "copy";
              }}
              onClick={onClick}
              onKeyDown={(e) => {
                if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey) return;
                const k = e.key.toLowerCase();
                if (k === "c") {
                  if (window.getSelection()?.toString() || !fileClipboard) return;
                  e.preventDefault();
                  e.stopPropagation();
                  fileClipboard.copyFile(path);
                  flashCopied();
                } else if (k === "v") {
                  if (!fileClipboard?.canPaste) return;
                  e.preventDefault();
                  e.stopPropagation();
                  void handlePaste();
                }
              }}
              className={cn(
                "flex w-full items-center gap-1.5 py-[3px] pr-2 text-left transition-colors",
                active ? "bg-accent/15 text-content" : "text-content-muted hover:bg-surface-hover/50",
                // Copied-file marker (VS Code parity): the row sitting in the
                // tree clipboard stays dimmed until pasted or another file is
                // copied, making the pending 粘贴 visible at a glance.
                fileClipboard?.copiedFile === path && "opacity-60",
              )}
              style={{ paddingLeft: depth * 12 + 6 }}
              title={path}
            />
          }
        >
          {/* Spacer to align with directory chevrons. */}
          <span className="w-3 shrink-0" />
          <FileTypeIcon path={path} size={16} />
          <MiddleEllipsis text={name} />
          {/* Agent-touched dot: accent for created, danger-ish for modified. */}
          {turnFile && (
            <span
              className={cn(
                "ml-auto h-1.5 w-1.5 shrink-0 rounded-full",
                turnFile.kind === "created" ? "bg-accent" : "bg-info",
              )}
              title={turnFile.kind === "created" ? t("ide.tree.touchedCreated") : t("ide.tree.touchedModified")}
            />
          )}
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Positioner>
            <ContextMenu.Popup className={MENU_POPUP_CLASS}>
              <MenuItem icon={<FileTypeIcon path={path} size={14} />} label={t("common.open")} onClick={onClick} />
              {/* "新建" creates a sibling in this file's parent dir; only shown
                  when a container context is available (i.e. inside a tree). */}
              {startNewInParent && (
                <>
                  <MenuSeparator />
                  <NewEntryMenuItems onStart={startNewInParent} />
                </>
              )}
              <MenuSeparator />
              <MenuItem
                icon={<IconExternalLink size={12} />}
                label={t("ide.tree.revealInFileManager")}
                onClick={() => void api.shell.showItemInFolder({ path })}
              />
              {fileClipboard && (
                <MenuItem
                  icon={<IconFiles size={12} />}
                  label={t("ide.tree.copyFile")}
                  onClick={() => {
                    fileClipboard.copyFile(path);
                    flashCopied();
                  }}
                />
              )}
              {fileClipboard?.canPaste && (
                <MenuItem
                  icon={<IconClipboardText size={12} />}
                  label={t("ide.tree.paste")}
                  onClick={() => void handlePaste()}
                />
              )}
              <MenuItem
                icon={<IconClipboard size={12} />}
                label={t("ide.tree.copyAbsPath")}
                onClick={() => copyWithFeedback(path)}
              />
              <MenuItem
                icon={<IconCopy size={12} />}
                label={t("ide.tree.copyRelPath")}
                onClick={() => copyWithFeedback(relativePath(path, projectPath))}
              />
              <MenuItem
                icon={<IconMessage size={12} />}
                label={t("ide.tree.addToChat")}
                onClick={() => enqueueChatFile(path)}
              />
              {/\.html?$/i.test(path) && (
                <MenuItem
                  icon={<IconWorld size={12} />}
                  label={t("ide.tree.openInBrowser")}
                  onClick={() =>
                    useSessionStore.getState().openUrlInBrowser(localPathToFileUrl(path))
                  }
                />
              )}
              <MenuSeparator />
              <MenuItem
                icon={<IconEdit size={12} />}
                label={t("common.rename")}
                onClick={() => setRenaming(true)}
              />
              <MenuItem
                icon={<IconTrash size={12} />}
                label={t("common.delete")}
                danger
                onClick={() => setPendingDelete(true)}
              />
            </ContextMenu.Popup>
          </ContextMenu.Positioner>
        </ContextMenu.Portal>
      </ContextMenu.Root>
      )}
      {copiedToast}
      {pasteFailedToast}
      <ConfirmDialog
        open={pendingDelete}
        title={t("ide.tree.deleteFileTitle")}
        description={
          <>
            {t("ide.tree.deleteConfirmQ", { name })}
            <br />
            <span className="text-content-subtle">{t("ide.tree.deleteFileNote")}</span>
          </>
        }
        confirmText={t("common.delete")}
        cancelText={t("common.cancel")}
        danger
        onOpenChange={(open) => {
          if (!open) setPendingDelete(false);
        }}
        onConfirm={() => void handleDelete()}
      />
    </div>
  );
}

/* ───────────────────────── agent-touched hook ───────────────────────── */

/** Returns the TurnFileEntry for `path` if it's among the active session's
 *  most-recent-turn files, else undefined. Used to mark tree nodes. */
function useAgentTouchedFile(path: string): TurnFileEntry | undefined {
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const turnFiles = useSessionStore((s) =>
    activeSessionId ? s.turnFilesBySession[activeSessionId] : undefined,
  );
  if (!turnFiles) return undefined;
  const key = normalizePathKey(path);
  return turnFiles.find((f) => normalizePathKey(f.filePath) === key);
}
