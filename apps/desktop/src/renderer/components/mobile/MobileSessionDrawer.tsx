/**
 * MobileSessionDrawer — the touch-first session list for the phone shell.
 *
 * Replaces the desktop LeftBar inside the mobile slide-over. The LeftBar is
 * built around pointer idioms that don't exist on a phone: hover-revealed
 * row actions, right-click context menus, drag-to-reorder, and hover-gated
 * header controls (add project / view-mode toggle). This drawer re-shapes
 * the same store data for fingers:
 *
 *  - Every row is ≥44px tall; the row body and its trailing "…" button are
 *    sibling hit areas (nested buttons are invalid HTML), so picking a
 *    session never fires an action by mistake. Feedback is `active:` state,
 *    not hover.
 *  - Row actions (pin / rename / archive / delete, archived restore/delete)
 *    open a bottom action sheet — the touch equivalent of the desktop context
 *    menus. Delete arms on the first tap and fires on the second, replacing
 *    the desktop inline-confirm icons. New-session-in-project lives on the
 *    project header's always-visible "+" instead (no hover on touch).
 *  - The header hosts the shell's view switcher (会话/文件/Git segmented
 *    control) — the bottom tab bar was removed for screen space, so this is
 *    the only way across views and doubles as the "where am I" cue.
 *  - A title search box rides on the same cross-project `session:search`
 *    RPC as the desktop Ctrl+K palette; picking a result switches project
 *    first, then opens the tab (mirrors CommandPalette).
 *  - Desktop-only surfaces are dropped: add-project (pickFolder is
 *    Electron-bound and absent from the web shim), grouped view + drag
 *    reorder, and the settings / locate / theme rail (settings already
 *    lives in the mobile top bar and MobileSettingsSheet).
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { formatRelativeTime } from "@renderer/lib/time.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { normWorktreeKey, worktreeDisplayName } from "@renderer/lib/worktree.js";
import { Input } from "@renderer/components/ui/index.js";
import type { MobileConnectionState } from "@renderer/lib/webApi.js";
import type { Project, Session } from "@contracts/session";
import {
  IconX,
  IconSearch,
  IconPlus,
  IconDotsVertical,
  IconChevronRight,
  IconFolder,
  IconGitFork,
  IconGitBranch,
  IconMessage,
  IconSettings,
  IconArchive,
  IconPin,
  IconPinnedFilled,
  IconPencil,
  IconTrash,
  IconLoader2,
} from "@renderer/lib/icons.js";

/** The phone shell's three destinations. */
export type MobileView = "chat" | "files" | "git";

/** Which row's action sheet is open. Archived rows are discriminated from
 *  active ones so the sheet offers restore instead of archive. */
type SheetTarget =
  | { kind: "session"; session: Session }
  | { kind: "archived-session"; session: Session }
  | { kind: "archived-project"; project: Project };

export function MobileSessionDrawer({
  open,
  onClose,
  onPickSession,
  view,
  onPickView,
  connState,
  onOpenSettings,
}: {
  open: boolean;
  onClose: () => void;
  /** Fired when a session was picked or created — the caller flips the
   *  view back to "chat" so the user lands on the thread. */
  onPickSession: () => void;
  view?: MobileView;
  onPickView?: (view: MobileView) => void;
  connState?: MobileConnectionState;
  onOpenSettings?: () => void;
}) {
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const sessionsHasMoreByProject = useSessionStore((s) => s.sessionsHasMoreByProject);
  const sessionsTotalByProject = useSessionStore((s) => s.sessionsTotalByProject);
  const archivedSessionsByProject = useSessionStore((s) => s.archivedSessionsByProject);
  const archivedHasMoreByProject = useSessionStore((s) => s.archivedHasMoreByProject);
  const loadingArchivedByProject = useSessionStore((s) => s.loadingArchivedByProject);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const expandedProjects = useSessionStore((s) => s.expandedProjects);
  const expandedWorktrees = useSessionStore((s) => s.expandedWorktrees);
  const worktreeNames = useSessionStore((s) => s.worktreeNames);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);

  const toggleProjectExpanded = useSessionStore((s) => s.toggleProjectExpanded);
  const toggleWorktreeExpanded = useSessionStore((s) => s.toggleWorktreeExpanded);
  const loadMoreSessions = useSessionStore((s) => s.loadMoreSessions);
  const loadMoreArchivedSessions = useSessionStore((s) => s.loadMoreArchivedSessions);
  const startSession = useSessionStore((s) => s.startSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const setSessionPinned = useSessionStore((s) => s.setSessionPinned);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const archiveProject = useSessionStore((s) => s.archiveProject);
  const deleteProject = useSessionStore((s) => s.deleteProject);

  const { mounted, entered } = useEnterExit(open, 200);

  const [sheet, setSheet] = useState<SheetTarget | null>(null);
  const { t } = useI18n();
  // Project id → name lookup for pinned chip tooltips.
  const projectNameById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects],
  );
  const [renaming, setRenaming] = useState<Session | null>(null);
  // Two-tap delete arm inside the sheet; reset whenever the sheet changes.
  const [armDelete, setArmDelete] = useState(false);
  // Archived bin expand state (local — the phone renderer has its own store
  // instance, so sharing the desktop's archivedViewOpen key buys nothing).
  const [archiveOpen, setArchiveOpen] = useState(false);

  // Search: a non-empty query swaps the project tree for a flat,
  // cross-project result list.
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Session[] | null>(null);
  const [searching, setSearching] = useState(false);

  // Reset transient state when the drawer closes so it reopens fresh.
  useEffect(() => {
    if (open) return;
    setSheet(null);
    setRenaming(null);
    setArmDelete(false);
    setQuery("");
    setResults(null);
  }, [open]);

  // Debounced cross-project title search (same RPC as Ctrl+K). An error
  // collapses to an empty result so the UI never gets stuck on "搜索中".
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setResults(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const t = setTimeout(() => {
      void api.session
        .search({ query: q, limit: 30 })
        // Terminal sessions are desktop-only surfaces (no PTY on the phone
        // shell) — the shared search RPC now returns them, drop here.
        .then((r) => setResults(r.sessions.filter((s) => s.kind !== "terminal")))
        .catch(() => setResults([]))
        .finally(() => setSearching(false));
    }, 250);
    return () => clearTimeout(t);
  }, [query]);

  const openSheet = useCallback((next: SheetTarget) => {
    setArmDelete(false);
    setSheet(next);
  }, []);

  // Pick a session: switch project first when jumping across projects
  // (openTab assumes the owning project is active), then open the tab.
  const pickSession = useCallback(
    (s: Session) => {
      void (async () => {
        const store = useSessionStore.getState();
        if (s.projectId !== store.activeProjectId) {
          await store.selectProject(s.projectId);
        }
        await store.openTab(s.id);
      })();
      onPickSession();
    },
    [onPickSession],
  );

  const startNewSession = useCallback(
    (projectId: string, worktreePath?: string) => {
      void startSession(projectId, worktreePath ? { worktreePath } : undefined);
      onPickSession();
    },
    [startSession, onPickSession],
  );

  const activeProjects = projects.filter((p) => !p.archived);
  const archivedProjects = projects.filter((p) => p.archived);
  // Archived sessions grouped under their (still-active) parent project,
  // same shape as the desktop bin.
  const archivedGroups = activeProjects
    .map((p) => ({ project: p, sessions: archivedSessionsByProject[p.id] ?? [] }))
    .filter((g) => g.sessions.length > 0);
  const archivedCount =
    archivedProjects.length + archivedGroups.reduce((n, g) => n + g.sessions.length, 0);

  // The header button targets the active project, falling back to the first
  // (the phone can't add projects — pickFolder is Electron-bound).
  const newSessionProjectId = activeProjectId ?? activeProjects[0]?.id ?? null;

  if (!mounted) return null;

  const renderSessionRow = (s: Session, projectLabel?: string) => (
    <SessionRow
      key={s.id}
      session={s}
      active={s.id === activeSessionId}
      isRunning={!!runningBySession[s.id]}
      unreadCount={unreadBySession[s.id] ?? 0}
      projectLabel={projectLabel}
      onPick={() => pickSession(s)}
      onMore={() => openSheet({ kind: "session", session: s })}
    />
  );

  return createPortal(
    <div className="fixed inset-0 z-40">
      <button
        type="button"
        aria-label="关闭会话列表"
        onClick={onClose}
        className={cn(
          "absolute inset-0 bg-black/40 transition-opacity duration-200",
          entered ? "opacity-100" : "opacity-0",
        )}
      />
      <aside
        className={cn(
          "pt-safe absolute inset-y-0 left-0 flex w-[min(86vw,320px)] flex-col border-r border-edge bg-surface-muted shadow-2xl",
          "transition-transform duration-200 ease-out",
          entered ? "translate-x-0" : "-translate-x-full",
        )}
      >
        {/* Unified 40px drawer header: inline search + quick new session + close */}
        <div className="flex h-10 shrink-0 items-center gap-1 border-b border-edge/80 px-2">
          <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-edge bg-surface/80 px-2">
            <IconSearch size={13} className="shrink-0 text-content-subtle" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("layout.mobile.searchThreads")}
              className="min-w-0 flex-1 bg-transparent text-base text-content outline-none placeholder:text-content-subtle"
            />
            {searching ? (
              <IconLoader2 size={12} className="shrink-0 animate-spin text-content-subtle" />
            ) : query ? (
              <button
                type="button"
                aria-label={t("layout.mobile.clearSearch")}
                onClick={() => setQuery("")}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle active:bg-surface-hover"
              >
                <IconX size={12} />
              </button>
            ) : null}
          </div>
          {newSessionProjectId && (
            <button
              type="button"
              aria-label={`${t("layout.newSession")} · ${projectNameById.get(newSessionProjectId) ?? ""}`}
              title={`${t("layout.newSession")} · ${projectNameById.get(newSessionProjectId) ?? ""}`}
              onClick={() => startNewSession(newSessionProjectId)}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-accent text-surface active:opacity-80"
            >
              <IconPlus size={15} />
            </button>
          )}
          <button
            type="button"
            aria-label={t("layout.mobile.close")}
            onClick={onClose}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
          >
            <IconX size={16} />
          </button>
        </div>

        {/* Horizontal pinned strip — saves vertical list height while keeping 1-tap access */}
        {!results && pinnedSessions.length > 0 && (
          <div className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-edge/70 px-2 py-1.5 [scrollbar-width:none]">
            {pinnedSessions.map((s) => {
              const isCur = s.id === activeSessionId;
              const isRun = !!runningBySession[s.id];
              return (
                <div
                  key={s.id}
                  className={cn(
                    "flex h-7 max-w-[165px] shrink-0 items-center rounded-lg border text-[11px] font-medium",
                    isCur
                      ? "border-accent/50 bg-accent/12 text-accent"
                      : "border-edge bg-surface/75 text-content",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => pickSession(s)}
                    title={`${projectNameById.get(s.projectId) ?? ""} · ${s.title}`}
                    className="flex h-full min-w-0 flex-1 items-center gap-1 pl-2 pr-1 text-left active:opacity-75"
                  >
                    {isRun ? (
                      <IconLoader2 size={11} className="shrink-0 animate-spin text-accent" />
                    ) : (
                      <IconPinnedFilled size={10} className="shrink-0 text-accent/80" />
                    )}
                    <span className="truncate">{s.title}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("layout.mobile.moreActions")}
                    onClick={() => openSheet({ kind: "session", session: s })}
                    className="flex h-full w-5 shrink-0 items-center justify-center rounded-r-lg text-content-subtle active:bg-surface-hover"
                  >
                    <IconDotsVertical size={11} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Body */}
        <div
          className={cn(
            "min-h-0 flex-1 select-none overflow-y-auto overscroll-contain pt-1",
            onPickView || onOpenSettings ? "pb-2" : "pb-safe-3",
          )}
        >
          {results ? (
            <ul className="px-1">
              {results.length === 0 ? (
                <li className="px-3 py-6 text-center text-xs text-content-subtle">
                  {t("layout.mobile.noMatchingThreads")}
                </li>
              ) : (
                results.map((s) => renderSessionRow(s))
              )}
            </ul>
          ) : activeProjects.length === 0 ? (
            <div className="px-5 py-8 text-center text-xs leading-relaxed text-content-subtle">
              {t("layout.mobile.noProjectsHint")}
            </div>
          ) : (
            <>
              {activeProjects.map((p) => {
                // Terminal sessions are desktop-only (no PTY on the phone
                // shell) — filter them from the drawer's list + counts.
                const sessions = (sessionsByProject[p.id] ?? []).filter((s) => s.kind !== "terminal");
                // The cache is a two-section array (paginated LOCAL rows, then
                // the full worktree section — see splitSessionSections). The
                // stored total counts the LOCAL section only; the header/load-
                // more counts add the loaded worktree rows back on.
                const localLoaded = sessions.filter((s) => !s.worktreePath).length;
                const total =
                  (sessionsTotalByProject[p.id] ?? localLoaded) +
                  (sessions.length - localLoaded);
                const hasMore = !!sessionsHasMoreByProject[p.id];
                const expanded = !!expandedProjects[p.id];
                // Same bucketing as the desktop tree's ProjectNode: sessions
                // bound to one isolated checkout group under a collapsible
                // directory node (Map insertion order = newest-active group
                // first); local threads stay in the flat list below.
                const buckets = new Map<string, { path: string; sessions: Session[] }>();
                for (const s of sessions) {
                  if (!s.worktreePath) continue;
                  const key = normWorktreeKey(s.worktreePath);
                  const bucket = buckets.get(key);
                  if (bucket) bucket.sessions.push(s);
                  else buckets.set(key, { path: s.worktreePath, sessions: [s] });
                }
                const worktreeGroups = Array.from(buckets.values());
                return (
                  <section key={p.id} className="mb-1">
                    <ProjectHeader
                      project={p}
                      count={total}
                      expanded={expanded}
                      onToggle={() => toggleProjectExpanded(p.id)}
                      onNewSession={() => startNewSession(p.id)}
                    />
                    {expanded && (
                      <div className="ml-5 border-l border-edge/60 pl-1">
                        {sessions.length === 0 ? (
                          <div className="px-3 py-2.5 text-sm text-content-subtle">暂无线程</div>
                        ) : (
                          <ul>
                            {/* Worktree groups FIRST (same shape as the
                                desktop tree), then local threads. Groups start
                                collapsed (absent expandedWorktrees key). */}
                            {worktreeGroups.map((group) => {
                              const key = normWorktreeKey(group.path);
                              const groupExpanded = !!expandedWorktrees[key];
                              return (
                                <li key={key}>
                                  <WorktreeGroupHeader
                                    path={group.path}
                                    displayName={worktreeDisplayName(group.path, worktreeNames)}
                                    count={group.sessions.length}
                                    expanded={groupExpanded}
                                    onToggle={() => toggleWorktreeExpanded(group.path)}
                                    onNewSession={() => startNewSession(p.id, group.path)}
                                  />
                                  {groupExpanded && (
                                    <ul className="ml-3 border-l border-edge/60 pl-1">
                                      {group.sessions.map((s) => renderSessionRow(s))}
                                    </ul>
                                  )}
                                </li>
                              );
                            })}
                            {sessions
                              .filter((s) => !s.worktreePath)
                              .map((s) => renderSessionRow(s))}
                            {hasMore && (
                              <li>
                                <button
                                  type="button"
                                  onClick={() => void loadMoreSessions(p.id)}
                                  className="flex min-h-[44px] w-full items-center rounded-lg px-3 text-left text-sm text-content-subtle active:bg-surface-hover"
                                >
                                  加载更多
                                  {total > sessions.length ? `（还有 ${total - sessions.length} 条）` : ""}
                                </button>
                              </li>
                            )}
                          </ul>
                        )}
                      </div>
                    )}
                  </section>
                );
              })}

              {/* Archived bin */}
              {archivedCount > 0 && (
                <div className="mt-2 border-t border-edge pt-1">
                  <button
                    type="button"
                    onClick={() => setArchiveOpen((v) => !v)}
                    className="flex min-h-[44px] w-full items-center gap-2 rounded-lg px-3 text-left active:bg-surface-hover"
                  >
                    <IconChevronRight
                      size={14}
                      className={cn(
                        "shrink-0 text-content-subtle transition-transform",
                        archiveOpen && "rotate-90",
                      )}
                    />
                    <IconArchive size={15} className="shrink-0 text-content-muted" />
                    <span className="text-sm font-medium text-content">已归档</span>
                    <span className="text-xs text-content-subtle">{archivedCount}</span>
                  </button>
                  {archiveOpen && (
                    <div className="ml-5 border-l border-edge/60 pl-1">
                      {archivedProjects.map((p) => (
                        <ArchivedRow
                          key={p.id}
                          icon={<IconFolder size={16} className="shrink-0 text-content-subtle" />}
                          title={p.name}
                          onMore={() => openSheet({ kind: "archived-project", project: p })}
                        />
                      ))}
                      {archivedGroups.map(({ project, sessions }) => (
                        <div key={project.id}>
                          <div className="flex min-h-[36px] items-center gap-2 px-3 text-xs text-content-subtle">
                            <IconFolder size={13} className="shrink-0 opacity-60" />
                            <span className="truncate">{project.name}</span>
                          </div>
                          <ul>
                            {sessions.map((s) => (
                              <ArchivedRow
                                key={s.id}
                                icon={<SessionRowIcon providerId={s.providerId} />}
                                title={s.title}
                                onMore={() =>
                                  openSheet({ kind: "archived-session", session: s })
                                }
                              />
                            ))}
                            {/* The archived bin paginates over the network
                                (unlike the desktop IPC full load) — surface
                                the remaining pages on demand. */}
                            {archivedHasMoreByProject[project.id] && (
                              <li>
                                <button
                                  type="button"
                                  disabled={loadingArchivedByProject[project.id]}
                                  onClick={() => void loadMoreArchivedSessions(project.id)}
                                  className="flex min-h-[44px] w-full items-center gap-2 rounded-lg px-3 text-left text-sm text-content-subtle active:bg-surface-hover disabled:opacity-60"
                                >
                                  {loadingArchivedByProject[project.id] && (
                                    <IconLoader2 size={13} className="animate-spin" />
                                  )}
                                  {t("layout.loadMore")}
                                </button>
                              </li>
                            )}
                          </ul>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {(onPickView || onOpenSettings) && (
          <div className="pb-safe-2 flex shrink-0 items-center gap-2 border-t border-edge/80 bg-surface-muted px-2 pt-2">
            {onPickView && (
              <div className="flex min-w-0 flex-1 items-center gap-0.5 rounded-xl border border-edge/80 bg-surface-card-well p-0.5">
                {(
                  [
                    { id: "chat", labelKey: "layout.nav.chat", Icon: IconMessage },
                    { id: "files", labelKey: "layout.nav.files", Icon: IconFolder },
                    { id: "git", labelKey: "layout.nav.git", Icon: IconGitBranch },
                  ] as const
                ).map(({ id, labelKey, Icon }) => {
                  const active = view === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onPickView(id)}
                      className={cn(
                        "flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg px-2 text-xs font-medium transition-colors active:opacity-80",
                        active
                          ? "bg-surface font-semibold text-accent-strong shadow-sm"
                          : "text-content-muted",
                      )}
                    >
                      <Icon size={14} className="shrink-0" />
                      <span className="truncate">{t(labelKey)}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {onOpenSettings && (
              <button
                type="button"
                aria-label={t("layout.settings")}
                onClick={onOpenSettings}
                className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-edge/80 bg-surface/80 text-content-muted active:bg-surface-hover"
              >
                <IconSettings size={17} />
                {connState && (
                  <span
                    aria-hidden
                    className={cn(
                      "absolute bottom-1.5 right-1.5 h-1.5 w-1.5 rounded-full",
                      connState === "connected"
                        ? "bg-success"
                        : connState === "offline"
                          ? "bg-danger"
                          : "bg-warning",
                    )}
                  />
                )}
              </button>
            )}
          </div>
        )}
      </aside>

      {/* Sheets render above the drawer panel (later sibling + inset-0). */}
      {sheet && (
        <ActionSheet
          target={sheet}
          armDelete={armDelete}
          onArmDelete={() => setArmDelete(true)}
          onClose={() => setSheet(null)}
          onTogglePin={(s) => {
            void setSessionPinned(s.id, s.pinnedAt == null);
            setSheet(null);
          }}
          onRename={(s) => {
            setRenaming(s);
            setSheet(null);
          }}
          onArchive={(s) => {
            void archiveSession(s.id, true);
            setSheet(null);
          }}
          onRestoreSession={(s) => {
            void archiveSession(s.id, false);
            setSheet(null);
          }}
          onDeleteSession={(s) => {
            void deleteSession(s.id);
            setSheet(null);
          }}
          onRestoreProject={(pid) => {
            void archiveProject(pid, false);
            setSheet(null);
          }}
          onDeleteProject={(pid) => {
            void deleteProject(pid);
            setSheet(null);
          }}
        />
      )}
      {renaming && (
        <RenameSheet
          session={renaming}
          onClose={() => setRenaming(null)}
          onSubmit={(title) => {
            void renameSession(renaming.id, title);
            setRenaming(null);
          }}
        />
      )}
    </div>,
    document.body,
  );
}

/* ── Mount/enter animation helper ──
 * Keeps the node mounted during the exit transition. `entered` flips on two
 * rAFs after mount so the off-screen starting style paints first — a single
 * rAF can coalesce with the mount paint and skip the animation entirely. */
function useEnterExit(open: boolean, exitMs: number) {
  const [mounted, setMounted] = useState(open);
  const [entered, setEntered] = useState(false);
  useEffect(() => {
    if (open) {
      setMounted(true);
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => setEntered(true));
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    setEntered(false);
    const t = setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(t);
  }, [open, exitMs]);
  return { mounted, entered };
}

/* ── Bottom-sheet shell (matches ActivitySheet's idiom) ── */

function SheetShell({
  entered,
  onClose,
  closeLabel,
  children,
}: {
  entered: boolean;
  onClose: () => void;
  closeLabel: string;
  children: ReactNode;
}) {
  return (
    <div className="absolute inset-0 z-10">
      <button
        type="button"
        aria-label={closeLabel}
        onClick={onClose}
        className="absolute inset-0 bg-black/40"
      />
      <div
        className={cn(
          "pb-safe-3 absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto overscroll-contain rounded-t-3xl border-t border-edge bg-surface-muted shadow-2xl",
          "transition-transform duration-200 ease-out",
          entered ? "translate-y-0" : "translate-y-full",
        )}
      >
        <div className="flex justify-center pb-1 pt-2">
          <span className="h-1 w-8 rounded-full bg-edge" />
        </div>
        {children}
      </div>
    </div>
  );
}

/** One full-width sheet row — 48px tall, icon + label, danger for red rows. */
function SheetItem({
  icon,
  label,
  danger,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex min-h-12 w-full items-center gap-3 px-4 text-left text-sm active:bg-surface-hover",
        danger ? "text-danger" : "text-content",
      )}
    >
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

/* ── Row action sheet — the touch equivalent of the desktop context menus.
 *  Deletes arm on the first tap ("再次点击确认删除") and fire on the second,
 *  so a stray tap can't destroy a thread. ── */

function ActionSheet({
  target,
  armDelete,
  onArmDelete,
  onClose,
  onTogglePin,
  onRename,
  onArchive,
  onRestoreSession,
  onDeleteSession,
  onRestoreProject,
  onDeleteProject,
}: {
  target: SheetTarget;
  armDelete: boolean;
  onArmDelete: () => void;
  onClose: () => void;
  onTogglePin: (s: Session) => void;
  onRename: (s: Session) => void;
  /** Active-row 归档 (archive=true). */
  onArchive: (s: Session) => void;
  /** Archived-row 恢复到列表 (archive=false). */
  onRestoreSession: (s: Session) => void;
  onDeleteSession: (s: Session) => void;
  onRestoreProject: (projectId: string) => void;
  onDeleteProject: (projectId: string) => void;
}) {
  const { t } = useI18n();
  const { entered } = useEnterExit(true, 0);

  let body: ReactNode;
  switch (target.kind) {
    case "session": {
      const s = target.session;
      const pinned = s.pinnedAt != null;
      body = (
        <>
          <SheetItem
            icon={pinned ? <IconPinnedFilled size={18} /> : <IconPin size={18} />}
            label={pinned ? t("layout.unpin") : t("layout.pin")}
            onClick={() => onTogglePin(s)}
          />
          <SheetItem
            icon={<IconPencil size={18} />}
            label={t("layout.mobile.rename")}
            onClick={() => onRename(s)}
          />
          <SheetItem
            icon={<IconArchive size={18} />}
            label={t("layout.archive")}
            onClick={() => onArchive(s)}
          />
          <SheetItem
            danger
            icon={<IconTrash size={18} />}
            label={armDelete ? t("layout.mobile.tapAgainToDelete") : t("common.delete")}
            onClick={() => (armDelete ? onDeleteSession(s) : onArmDelete())}
          />
        </>
      );
      break;
    }
    case "archived-session": {
      const s = target.session;
      body = (
        <>
          <SheetItem
            icon={<IconArchive size={18} />}
            label={t("layout.restoreToList")}
            onClick={() => onRestoreSession(s)}
          />
          <SheetItem
            danger
            icon={<IconTrash size={18} />}
            label={armDelete ? t("layout.mobile.tapAgainToDelete") : t("layout.deleteForever")}
            onClick={() => (armDelete ? onDeleteSession(s) : onArmDelete())}
          />
        </>
      );
      break;
    }
    case "archived-project": {
      const p = target.project;
      body = (
        <>
          <SheetItem
            icon={<IconArchive size={18} />}
            label={t("layout.restoreToList")}
            onClick={() => onRestoreProject(p.id)}
          />
          <SheetItem
            danger
            icon={<IconTrash size={18} />}
            label={armDelete ? t("layout.mobile.tapAgainToDelete") : t("layout.deleteForever")}
            onClick={() => (armDelete ? onDeleteProject(p.id) : onArmDelete())}
          />
        </>
      );
      break;
    }
  }

  return (
    <SheetShell entered={entered} onClose={onClose} closeLabel={t("layout.mobile.close")}>
      {body}
    </SheetShell>
  );
}

/* ── Rename sheet — one input, Enter or 保存 submits. ── */

function RenameSheet({
  session,
  onClose,
  onSubmit,
}: {
  session: Session;
  onClose: () => void;
  onSubmit: (title: string) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(session.title);
  const { entered } = useEnterExit(true, 0);
  const trimmed = value.trim();
  const submit = () => {
    if (trimmed) onSubmit(trimmed);
  };

  return (
    <SheetShell entered={entered} onClose={onClose} closeLabel={t("layout.mobile.cancel")}>
      <div className="px-4 pb-3 pt-1">
        <div className="mb-2 text-sm font-semibold text-content">{t("layout.renameThread")}</div>
        <Input
          value={value}
          autoFocus
          placeholder={t("layout.threadTitlePlaceholder")}
          onChange={(e) => setValue((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            }
          }}
          onFocus={(e) => (e.target as HTMLInputElement).select()}
          className="h-11 rounded-lg px-3 font-sans text-base"
        />
        <div className="mt-3 flex gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-10 flex-1 rounded-xl border border-edge text-sm text-content-muted active:bg-surface-hover"
          >
            {t("layout.mobile.cancel")}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!trimmed}
            className="h-10 flex-1 rounded-xl bg-accent text-sm font-medium text-surface active:opacity-80 disabled:opacity-40"
          >
            {t("layout.mobile.save")}
          </button>
        </div>
      </div>
    </SheetShell>
  );
}

/* ── Session row — body button (pick) + "…" button (actions) as siblings. ── */

function SessionRow({
  session,
  active,
  isRunning,
  unreadCount,
  projectLabel,
  onPick,
  onMore,
}: {
  session: Session;
  active: boolean;
  isRunning: boolean;
  unreadCount: number;
  /** Owning project name — pinned-section rows only (rows inside a project's
   *  own list don't need the redundant hint). */
  projectLabel?: string;
  onPick: () => void;
  onMore: () => void;
}) {
  return (
    <li className="flex items-stretch">
      <button
        type="button"
        onClick={onPick}
        className={cn(
          "flex min-h-[38px] min-w-0 flex-1 items-center gap-2 rounded-lg py-1 pl-2.5 pr-1 text-left active:bg-surface-hover",
          active && "bg-surface-hover",
        )}
      >
        <SessionRowIcon providerId={session.providerId} />
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          {session.pinnedAt != null && (
            <IconPinnedFilled size={10} className="shrink-0 text-accent/80" aria-label="已置顶" />
          )}
          <span className="min-w-0 flex-1 truncate text-[13px] text-content">
            {session.title}
          </span>
        </span>
        {projectLabel && (
          <span className="max-w-[64px] shrink-0 truncate text-[10px] text-content-subtle/80">
            {projectLabel}
          </span>
        )}
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-content-subtle">
          {formatRelativeTime(session.updatedAt)}
        </span>
        {isRunning ? (
          <IconLoader2 size={13} className="shrink-0 animate-spin text-accent" />
        ) : unreadCount > 0 ? (
          <span className="shrink-0 min-w-[16px] rounded-full bg-accent/85 px-1 text-center text-[9.5px] font-medium leading-[16px] text-surface">
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        ) : null}
      </button>
      <button
        type="button"
        aria-label="更多操作"
        onClick={onMore}
        className="flex w-9 shrink-0 items-center justify-center self-stretch rounded-lg text-content-subtle active:bg-surface-hover"
      >
        <IconDotsVertical size={16} />
      </button>
    </li>
  );
}

/** Provider-branded leading icon for a session row. */
function SessionRowIcon({ providerId }: { providerId: string }) {
  const { Icon, color } = getProviderIcon(providerId);
  return <Icon size={16} className={cn("shrink-0", color)} />;
}

/* ── Worktree group header — one collapsible directory node per isolated
   checkout (same shape as the desktop tree's WorktreeGroupNode): tap toggles
   expand, always-visible "+" starts a session bound to it (no hover on
   touch). Members render nested underneath while expanded. ── */

function WorktreeGroupHeader({
  path,
  displayName,
  count,
  expanded,
  onToggle,
  onNewSession,
}: {
  /** Raw worktree path — the title tooltip; the label is the (possibly
   *  user-renamed) display name. */
  path: string;
  displayName: string;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  onNewSession: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-stretch">
      <button
        type="button"
        onClick={onToggle}
        title={path}
        className="flex min-h-[34px] min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 text-left active:bg-surface-hover"
      >
        <IconChevronRight
          size={12}
          className={cn("shrink-0 text-content-subtle transition-transform", expanded && "rotate-90")}
        />
        <IconGitFork size={13} className="shrink-0 text-accent/80" />
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-content-muted">{displayName}</span>
        {count > 0 && (
          <span className="shrink-0 rounded bg-surface-muted px-1 text-[11px] text-content-subtle">
            {count}
          </span>
        )}
      </button>
      <button
        type="button"
        aria-label={t("layout.newSessionInWorktree")}
        onClick={onNewSession}
        className="flex w-9 shrink-0 items-center justify-center self-stretch rounded-lg text-content-subtle active:bg-surface-hover"
      >
        <IconPlus size={15} />
      </button>
    </div>
  );
}

/* ── Project header — tap toggles expand, "+" starts a session in it. ── */

function ProjectHeader({
  project,
  count,
  expanded,
  onToggle,
  onNewSession,
}: {
  project: Project;
  count: number;
  expanded: boolean;
  onToggle: () => void;
  onNewSession: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex items-stretch">
      <button
        type="button"
        onClick={onToggle}
        className="flex min-h-[36px] min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2.5 text-left active:bg-surface-hover"
      >
        <IconChevronRight
          size={13}
          className={cn("shrink-0 text-content-subtle transition-transform", expanded && "rotate-90")}
        />
        <IconFolder size={14} className="shrink-0 text-content-muted" />
        <span className="truncate text-[13px] font-medium text-content">{project.name}</span>
        {count > 0 && <span className="shrink-0 text-[11px] text-content-subtle">{count}</span>}
      </button>
      {/* Always visible (no hover on touch) — mirrors the desktop project
          header's hover "+". It replaced the "…" sheet, whose only item was
          this same action. */}
      <button
        type="button"
        aria-label={t("layout.newSessionHere")}
        onClick={onNewSession}
        className="flex w-9 shrink-0 items-center justify-center self-stretch rounded-lg text-content-subtle active:bg-surface-hover"
      >
        <IconPlus size={16} />
      </button>
    </div>
  );
}

/* ── Archived row — non-interactive body + "…" (restore / delete). ── */

function ArchivedRow({
  icon,
  title,
  onMore,
}: {
  icon: ReactNode;
  title: string;
  onMore: () => void;
}) {
  return (
    <li className="flex items-stretch">
      <div className="flex min-h-[36px] min-w-0 flex-1 items-center gap-2 py-1 pl-2.5 pr-1">
        {icon}
        <span className="truncate text-[13px] text-content-muted">{title}</span>
      </div>
      <button
        type="button"
        aria-label="归档项操作"
        onClick={onMore}
        className="flex w-9 shrink-0 items-center justify-center self-stretch rounded-lg text-content-subtle active:bg-surface-hover"
      >
        <IconDotsVertical size={16} />
      </button>
    </li>
  );
}
