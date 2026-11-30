/**
 * MobileFilesScreen — touch-first read-only project file browser for the
 * mobile shell.
 *
 * Features:
 *  - No duplicate top header (AppMobile's unified header carries the title +
 *    active project/worktree context).
 *  - Instant file search (`api.file.search`) right above the breadcrumb bar.
 *  - ≥44px touch rows with active feedback and directory breadcrumb navigation.
 *  - Fullscreen FileViewerOverlay with line-numbered Shiki highlighting,
 *    markdown preview toggle, and sibling-image gallery.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useSessionStore, selectActiveEnvPath } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { cn } from "@renderer/lib/cn.js";
import { worktreeDisplayName } from "@renderer/lib/worktree.js";
import type { FileSearchEntry, FileTreeEntry } from "@contracts/ipc";
import { FileViewerOverlay } from "./FileViewer.js";
import {
  IconChevronRight,
  IconArrowUp,
  IconLoader2,
  IconSearch,
  IconX,
} from "@renderer/lib/icons.js";
import { FileTypeIcon, FolderTypeIcon } from "@renderer/lib/fileIcon.js";

export function MobileFilesScreen() {
  const { t } = useI18n();
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const projects = useSessionStore((s) => s.projects);
  const project = useMemo(
    () => projects.find((p) => p.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );
  const envPath = useSessionStore(selectActiveEnvPath);
  const worktreeNames = useSessionStore((s) => s.worktreeNames);

  const [stack, setStack] = useState<Array<{ name: string; path: string }>>([]);
  const [entries, setEntries] = useState<FileTreeEntry[] | null>(null);
  const [openFile, setOpenFile] = useState<{ name: string; path: string } | null>(null);

  // Instant filename search within the active workspace/worktree.
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FileSearchEntry[] | null>(null);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    setStack(envPath ? [{ name: "", path: envPath }] : []);
    setOpenFile(null);
    setQuery("");
    setSearchResults(null);
  }, [envPath]);

  useEffect(() => {
    const q = query.trim();
    if (!q || !envPath) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api.file
        .search({ projectPath: envPath, query: q, limit: 60 })
        .then((res) => {
          if (!cancelled) setSearchResults(res.files);
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, envPath]);

  const rootLabel = useMemo(() => {
    if (!envPath) return "";
    if (!project || envPath === project.path) return project?.name ?? "";
    return worktreeDisplayName(envPath, worktreeNames);
  }, [envPath, project, worktreeNames]);

  const shownStack = useMemo(
    () =>
      stack.length === 0 || stack[0].name === rootLabel
        ? stack
        : [{ ...stack[0], name: rootLabel }, ...stack.slice(1)],
    [stack, rootLabel],
  );

  const current = stack[stack.length - 1];

  const load = useCallback(
    async (dir: { name: string; path: string }) => {
      if (!envPath) return;
      setEntries(null);
      try {
        const dirPath = dir.path.slice(envPath.length).replace(/^[\\/]/, "");
        const res = await api.file.listDir({ projectPath: envPath, dirPath });
        setEntries(res.entries);
      } catch (err) {
        console.warn("mobile files listDir failed:", err);
        setEntries([]);
      }
    },
    [envPath],
  );

  useEffect(() => {
    if (current) void load(current);
  }, [current, load]);

  const descend = (e: FileTreeEntry) => {
    if (e.isDir) {
      setStack((prev) => [...prev, { name: e.name, path: e.path }]);
      setOpenFile(null);
    } else {
      setOpenFile({ name: e.name, path: e.path });
    }
  };

  const up = () => {
    setStack((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
    setOpenFile(null);
  };

  if (!envPath) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-sm text-content-subtle">
        {t("layout.mobile.filesNoProject")}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface">
      {/* Search bar */}
      <div className="shrink-0 border-b border-edge px-3 py-2">
        <div className="flex h-10 items-center gap-2 rounded-xl border border-edge bg-surface-muted/70 px-3">
          <IconSearch size={16} className="shrink-0 text-content-subtle" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("layout.mobile.filesSearchPlaceholder")}
            className="min-w-0 flex-1 bg-transparent text-base text-content outline-none placeholder:text-content-subtle"
          />
          {searching ? (
            <IconLoader2 size={15} className="shrink-0 animate-spin text-content-subtle" />
          ) : query ? (
            <button
              type="button"
              aria-label={t("layout.mobile.clearSearch")}
              onClick={() => setQuery("")}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-subtle active:bg-surface-hover"
            >
              <IconX size={15} />
            </button>
          ) : null}
        </div>
      </div>

      {/* Breadcrumb (hidden while showing search results) */}
      {!searchResults && (
        <div className="flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-edge/80 px-2 py-1.5 text-xs [scrollbar-width:none]">
          {stack.length > 1 && (
            <button
              type="button"
              onClick={up}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
              aria-label={t("layout.mobile.back")}
            >
              <IconArrowUp size={15} />
            </button>
          )}
          {shownStack.map((seg, i) => (
            <span key={seg.path} className="flex shrink-0 items-center gap-0.5">
              {i > 0 && <IconChevronRight size={13} className="text-content-subtle" />}
              <button
                type="button"
                onClick={() => {
                  setStack((prev) => prev.slice(0, i + 1));
                  setOpenFile(null);
                }}
                className={cn(
                  "max-w-[10rem] truncate rounded-lg px-2 py-1.5 text-[13px] active:bg-surface-hover",
                  i === stack.length - 1
                    ? "font-semibold text-content"
                    : "text-content-muted",
                )}
              >
                {seg.name}
              </button>
            </span>
          ))}
        </div>
      )}

      {/* Search results or directory listing */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {searchResults ? (
          searchResults.length === 0 ? (
            <div className="p-8 text-center text-sm text-content-subtle">
              {t("layout.mobile.filesNoMatch")}
            </div>
          ) : (
            searchResults.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => setOpenFile({ name: f.name, path: f.path })}
                className="flex min-h-[48px] w-full items-center gap-2.5 border-b border-edge/50 px-3.5 py-2 text-left active:bg-surface-hover"
              >
                <FileTypeIcon path={f.path} size={19} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13.5px] font-medium text-content">
                    {f.name}
                  </span>
                  <span className="block truncate font-mono text-[11px] text-content-subtle">
                    {f.relativePath}
                  </span>
                </span>
              </button>
            ))
          )
        ) : entries === null ? (
          <div className="flex h-full items-center justify-center text-content-subtle">
            <IconLoader2 size={18} className="animate-spin" />
          </div>
        ) : entries.length === 0 ? (
          <div className="p-8 text-center text-sm text-content-subtle">
            {t("layout.mobile.filesEmptyDir")}
          </div>
        ) : (
          entries.map((e) => (
            <button
              key={e.path}
              type="button"
              onClick={() => descend(e)}
              className="flex min-h-[46px] w-full items-center gap-2.5 border-b border-edge/50 px-3.5 py-2 text-left active:bg-surface-hover"
            >
              {e.isDir ? (
                <FolderTypeIcon path={e.path} size={20} />
              ) : (
                <FileTypeIcon path={e.path} size={20} />
              )}
              <span className="min-w-0 flex-1 truncate text-[14px] text-content">{e.name}</span>
              {e.isDir && <IconChevronRight size={15} className="shrink-0 text-content-subtle/70" />}
            </button>
          ))
        )}
      </div>

      {openFile && (
        <FileViewerOverlay
          name={openFile.name}
          path={openFile.path}
          onClose={() => setOpenFile(null)}
          onNavigate={setOpenFile}
        />
      )}
    </div>
  );
}
