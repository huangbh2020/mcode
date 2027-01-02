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
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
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
  const activeFilesWs = useActiveFilesWorkspace();
  const regularEnvPath = useSessionStore(selectActiveEnvPath);
  const envPath = activeFilesWs.isBotContext ? activeFilesWs.path : regularEnvPath;
  const worktreeNames = useSessionStore((s) => s.worktreeNames);

  const [stack, setStack] = useState<Array<{ name: string; path: string }>>([]);
  const [entries, setEntries] = useState<FileTreeEntry[] | null>(null);
  const [openFile, setOpenFile] = useState<{ name: string; path: string } | null>(null);

  // Instant filename search within the active workspace/worktree.
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FileSearchEntry[] | null>(null);
  const [searching, setSearching] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setStack(envPath ? [{ name: "", path: envPath }] : []);
    setOpenFile(null);
    setSearchOpen(false);
    setQuery("");
    setSearchResults(null);
  }, [envPath]);

  useEffect(() => {
    if (searchOpen) {
      requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [searchOpen]);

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
    if (activeFilesWs.isBotContext) {
      return activeFilesWs.name ?? envPath.split(/[\\/]/).pop() ?? "";
    }
    if (!project || envPath === project.path) return project?.name ?? "";
    return worktreeDisplayName(envPath, worktreeNames);
  }, [envPath, activeFilesWs.isBotContext, activeFilesWs.name, project, worktreeNames]);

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

  const toggleSearch = () => {
    if (searchOpen) {
      setSearchOpen(false);
      setQuery("");
      setSearchResults(null);
    } else {
      setSearchOpen(true);
    }
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-surface">
      {/* Merged 38px breadcrumb + search morph bar (replaces stacked 56px search + 44px breadcrumb) */}
      <div className="flex h-[38px] shrink-0 items-center gap-1 border-b border-edge/85 bg-surface px-1.5">
        {searchOpen ? (
          <>
            <button
              type="button"
              aria-label={t("layout.mobile.close")}
              onClick={toggleSearch}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
            >
              <IconX size={15} />
            </button>
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") toggleSearch();
              }}
              placeholder={t("layout.mobile.filesSearchPlaceholder")}
              className="h-7 min-w-0 flex-1 rounded-lg border border-accent/60 bg-surface-card px-2 text-base text-content outline-none placeholder:text-content-subtle"
            />
            {searching ? (
              <IconLoader2 size={14} className="mr-1 shrink-0 animate-spin text-content-subtle" />
            ) : query ? (
              <button
                type="button"
                aria-label={t("layout.mobile.clearSearch")}
                onClick={() => setQuery("")}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-subtle active:bg-surface-hover"
              >
                <IconX size={14} />
              </button>
            ) : null}
          </>
        ) : (
          <>
            {stack.length > 1 && (
              <button
                type="button"
                onClick={up}
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
                aria-label={t("layout.mobile.back")}
              >
                <IconArrowUp size={14} />
              </button>
            )}
            <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto text-[12px] [scrollbar-width:none]">
              {shownStack.map((seg, i) => (
                <span key={seg.path} className="flex shrink-0 items-center gap-0.5">
                  {i > 0 && <IconChevronRight size={12} className="text-content-subtle" />}
                  <button
                    type="button"
                    onClick={() => {
                      setStack((prev) => prev.slice(0, i + 1));
                      setOpenFile(null);
                    }}
                    className={cn(
                      "max-w-[9rem] truncate rounded-md px-1.5 py-0.5 active:bg-surface-hover",
                      i === stack.length - 1
                        ? "bg-surface-card font-semibold text-content"
                        : "text-content-muted",
                    )}
                  >
                    {seg.name}
                  </button>
                </span>
              ))}
            </div>
            <button
              type="button"
              aria-label={t("layout.mobile.filesSearchPlaceholder")}
              onClick={toggleSearch}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
            >
              <IconSearch size={15} />
            </button>
          </>
        )}
      </div>

      {/* Search results or directory listing */}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {searchResults ? (
          searchResults.length === 0 ? (
            <div className="p-6 text-center text-xs text-content-subtle">
              {t("layout.mobile.filesNoMatch")}
            </div>
          ) : (
            searchResults.map((f) => (
              <button
                key={f.path}
                type="button"
                onClick={() => setOpenFile({ name: f.name, path: f.path })}
                className="flex min-h-[38px] w-full items-center gap-2 border-b border-edge/45 px-2.5 py-1 text-left active:bg-surface-hover"
              >
                <FileTypeIcon path={f.path} size={17} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[12.5px] font-medium leading-tight text-content">
                    {f.name}
                  </span>
                  <span className="block truncate font-mono text-[10px] leading-tight text-content-subtle">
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
          <div className="p-6 text-center text-xs text-content-subtle">
            {t("layout.mobile.filesEmptyDir")}
          </div>
        ) : (
          entries.map((e) => (
            <button
              key={e.path}
              type="button"
              onClick={() => descend(e)}
              className="flex min-h-[38px] w-full items-center gap-2 border-b border-edge/45 px-2.5 py-1 text-left active:bg-surface-hover"
            >
              {e.isDir ? (
                <FolderTypeIcon path={e.path} size={18} />
              ) : (
                <FileTypeIcon path={e.path} size={18} />
              )}
              <span className="min-w-0 flex-1 truncate text-[13px] text-content">{e.name}</span>
              {e.isDir && <IconChevronRight size={14} className="shrink-0 text-content-subtle/70" />}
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
