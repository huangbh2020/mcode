/**
 * StreamSidebar — the session-first left-bar view ("stream" leftBarMode),
 * modeled on T3 Code's current sidebar (apps/web Sidebar.tsx):
 *
 *   [现状快捷入口: 新建会话 / 搜索]             (SidebarQuickActions,原样式;
 *      新建会话在 scope 指向项目/工作树时改道到该处;连接手机在底部 footer)
 *   [📁 全部项目 ▾]  [+]                        (scope filter + add project)
 *   ── pinned cards ── hairline ── live cards ── (flat, each card carries
 *      its project identity + an inline status label; running rows recede)
 *   ── 已归档 shelf (collapsed) ──
 *
 * Key semantics (from the T3 source):
 *  - Status lives IN the row as a colored label — 运行中(sky)+live duration /
 *    等待输入(amber) / 失败(red) / 完成(accent, unseen) — and yields to the
 *    hover action cluster. Rows that need a human stand out; in-flight rows
 *    recede ("working threads aren't your problem yet").
 *  - Worktree is a ROW attribute, not a container: fork + mcode/* branch on
 *    the card's meta line, unmerged dot beside it; the directory-level
 *    actions (merge back / rename / remove / new sibling) live on the row's
 *    context menu (shared SessionContextMenu's worktree group).
 *  - The tree view stays fully responsible for project management; the scope
 *    dropdown only FILTERS (plus an "add project" entry).
 *
 * Data: the list mirrors the CENTER TAB BAR — only sessions currently open
 * (`openTabs`, tab-strip order) are rendered; rows resolve from the same
 * store buckets the tab strip reads (project windows / pinned / the
 * streamSessions aggregate / archived / orch workers). The aggregate still
 * refetches when streamDirty is set (see sessionStore) — it feeds row
 * resolution, not the visible list.
 */
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import {
  IconArchive,
  IconInbox,
  IconListTree,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconDots,
  IconFolder,
  IconFolderPlus,
  IconFocus,
  IconGitBranch,
  IconGitFork,
  IconLoader2,
  IconMoon,
  IconPin,
  IconPinnedFilled,
  IconPlus,
  IconClock,
  IconSettings,
  IconSun,
  IconTrash,
  IconX,
  IconTerminal,
} from "@renderer/lib/icons.js";
import { cn } from "@renderer/lib/cn.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { describeSchedule } from "@renderer/components/automation/automationFormat.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { formatRelativeTime, formatFullTime } from "@renderer/lib/time.js";
import { normWorktreeKey, worktreeDisplayName } from "@renderer/lib/worktree.js";
import { useTheme, applyThemeClass } from "@renderer/lib/theme.js";
import { Button, ConfirmDialog } from "@renderer/components/ui/index.js";
import { api } from "@renderer/lib/api.js";
import { useCursorAnchor } from "@renderer/hooks/useCursorAnchor.js";
import { useSessionStore, orchRunningAnchors, backgroundActivityKey } from "@renderer/stores/sessionStore.js";
import { WorktreeMergeBackDialog, WorktreeRemoveDialog } from "@renderer/components/chat/WorktreeMergeBack.js";
import { ProjectManageMenuPopup, type ManageMenuState } from "./ProjectManageMenu.js";
import { MobileConnectButton } from "./MobileConnectDialog.js";
import { ArchivedDialogButton } from "./ArchivedDialogButton.js";
import { ArchivedRow, HoverIconButton, RenameDialog, SessionContextMenu } from "./SidebarShared.js";
import { ForkSessionDialog } from "@renderer/components/chat/ForkSessionDialog.js";
import { beginSessionDrag } from "@renderer/lib/sessionDrag.js";
import { ProjectAvatar } from "./ProjectAvatar.js";
import { BrandLogo } from "./BrandLogo.js";
import type { Project, Session } from "@contracts/session";
import type { GitWorktreeInfo } from "@contracts/ipc";
import { useI18n } from "@renderer/lib/i18n/index.js";

/** mm:ss (h:mm:ss past an hour) for the running-turn duration label. */
function formatRunningDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}

/* ── Shared 40px top header for BOTH left-bar views (Tree & Stream) ──
 * Plan B: 40px segmented view switcher (项目 / 动态) + compact "+" add-project
 * button. Locked to h-10 so its bottom border stays flush with the center tab
 * strip and right-panel header. */

export function LeftBarTopHeader({ onAddProject }: { onAddProject: () => void }) {
  const { t } = useI18n();
  const mode = useSessionStore((s) => s.leftBarMode);
  const setLeftBarMode = useSessionStore((s) => s.setLeftBarMode);
  const openTabCount = useSessionStore((s) => s.openTabs.length);
  return (
    <div className="flex h-10 shrink-0 items-center justify-between gap-1.5 border-b border-edge bg-surface px-2">
      <div
        role="tablist"
        aria-label={t("layout.projectViewMode")}
        className="flex min-w-0 flex-1 items-center rounded-lg bg-surface-muted p-[2px] text-xs"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      >
        <button
          type="button"
          role="tab"
          aria-selected={mode === "tree"}
          onClick={() => void setLeftBarMode("tree")}
          title={t("layout.stream.switchToTree")}
          className={cn(
            "flex flex-1 items-center justify-center gap-1.5 rounded-[6px] py-1 font-medium transition-all",
            mode === "tree"
              ? "bg-surface text-content shadow-sm"
              : "text-content-subtle hover:text-content",
          )}
        >
          <IconListTree size={13} className="shrink-0" />
          <span className="truncate">{t("layout.projects")}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "stream"}
          onClick={() => void setLeftBarMode("stream")}
          title={t("layout.stream.switchToStream")}
          className={cn(
            "flex flex-1 items-center justify-center gap-1.5 rounded-[6px] py-1 font-medium transition-all",
            mode === "stream"
              ? "bg-surface text-content shadow-sm"
              : "text-content-subtle hover:text-content",
          )}
        >
          <IconInbox size={13} className="shrink-0" />
          <span className="truncate">{t("layout.sidebar.tabStream")}</span>
          {openTabCount > 0 && (
            <span
              className={cn(
                "shrink-0 rounded-full px-1.5 text-[10px] leading-[15px] tabular-nums",
                mode === "stream"
                  ? "bg-accent/12 text-accent"
                  : "bg-surface-hover text-content-subtle",
              )}
            >
              {openTabCount}
            </span>
          )}
        </button>
      </div>
      <button
        type="button"
        onClick={onAddProject}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        title={t("layout.addProject")}
        aria-label={t("layout.addProject")}
      >
        <IconPlus size={14} className="shrink-0" />
      </button>
    </div>
  );
}

/* ── Card status model ── */

type StreamStatus =
  | { kind: "working"; startedAt: number }
  | { kind: "background"; startedAt: number }
  | { kind: "input" }
  | { kind: "failed" }
  | { kind: "done" }
  | { kind: "time" };

interface StreamStatusSignals {
  runningBySession: Record<string, boolean>;
  runningTurnStartedAt: Record<string, number>;
  /** 编排运行中(画布流)的会话 → loading 起始锚点。与普通回合运行同款
   *  "working" 展示(sky + 走字时长)。 */
  orchRunningAt: Record<string, number>;
  pendingQuestionBySession: Record<string, unknown>;
  turnErrorBySession: Record<string, boolean>;
  unreadBySession: Record<string, number>;
  /** 回合已结束但仍有后台任务在跑(后台命令/子代理,provider 中立名单)。
   *  字符串签名 "<bash><sub>"(backgroundActivityKey),选中行再展开 Set。 */
  backgroundActiveAt: Record<string, number>;
}

function statusOf(s: Session, sig: StreamStatusSignals): StreamStatus {
  if (sig.runningBySession[s.id]) {
    return { kind: "working", startedAt: sig.runningTurnStartedAt[s.id] ?? Date.now() };
  }
  if (sig.orchRunningAt[s.id] != null) {
    return { kind: "working", startedAt: sig.orchRunningAt[s.id] };
  }
  if (sig.backgroundActiveAt[s.id] != null) {
    return { kind: "background", startedAt: sig.backgroundActiveAt[s.id]! };
  }
  if (sig.pendingQuestionBySession[s.id] != null) return { kind: "input" };
  if (sig.turnErrorBySession[s.id]) return { kind: "failed" };
  if ((sig.unreadBySession[s.id] ?? 0) > 0) return { kind: "done" };
  return { kind: "time" };
}

/* ── The sidebar ── */

/** Session ids with background work running while their turn is over. Derived
 *  from a per-session string signature (backgroundActivityKey) so the
 *  selector stays a primitive — the returned Set only changes identity when
 *  some roster actually flips (selector-stability rule). */
function useBackgroundActiveTick(
  sessions: Session[],
  runningBySession: Record<string, boolean>,
): Set<string> {
  const sig = useSessionStore((s) =>
    sessions
      .filter((x) => !runningBySession[x.id])
      .map((x) => `${x.id}:${backgroundActivityKey(s, x.id)}`)
      .join("|"),
  );
  return useMemo(() => {
    const out = new Set<string>();
    for (const part of sig.split("|")) {
      if (!part) continue;
      const idx = part.lastIndexOf(":");
      const id = part.slice(0, idx);
      const key = part.slice(idx + 1);
      if (key !== "00") out.add(id);
    }
    return out;
  }, [sig]);
}

function StreamSidebarBase() {
  const { t } = useI18n();
  const projects = useSessionStore((s) => s.projects);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  // The visible list is the open-tab mirror — this is the filter source.
  const openTabs = useSessionStore((s) => s.openTabs);
  const splitGroupsBySession = useSessionStore((s) => s.splitGroupsBySession);
  const sessions = useSessionStore((s) => s.sessions);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const streamSessions = useSessionStore((s) => s.streamSessions);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const streamDirty = useSessionStore((s) => s.streamDirty);
  const archivedSessionsByProject = useSessionStore((s) => s.archivedSessionsByProject);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const runningTurnStartedAt = useSessionStore((s) => s.runningTurnStartedAt);
  const orchRunsBySession = useSessionStore((s) => s.orchRunsBySession);
  const orchRunningAt = useMemo(() => orchRunningAnchors(orchRunsBySession), [orchRunsBySession]);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const turnErrorBySession = useSessionStore((s) => s.turnErrorBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const worktreeInfoByRepo = useSessionStore((s) => s.worktreeInfoByRepo);
  const worktreeNames = useSessionStore((s) => s.worktreeNames);
  const projectColors = useSessionStore((s) => s.projectColors);
  const gitChangeVersionByRepo = useSessionStore((s) => s.gitChangeVersionByRepo);
  // The archive shelf shares the tree view's store field (one data source,
  // persisted under "leftbar.archivedOpen") instead of local component state
  // — a leftBarMode switch must not reset it.
  const archivedViewOpen = useSessionStore((s) => s.archivedViewOpen);

  const loadStreamSessions = useSessionStore((s) => s.loadStreamSessions);
  const ensureWorktreeInfo = useSessionStore((s) => s.ensureWorktreeInfo);
  // Split-view aware session open (member focus / focused-slot takeover /
  // plain openTab outside split view) — same entry semantics as the tree
  // view's rows.
  const openSession = useSessionStore((s) => s.openSessionFromSidebar);
  const startSession = useSessionStore((s) => s.startSession);
  const startTerminalSession = useSessionStore((s) => s.startTerminalSession);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const setSessionPinned = useSessionStore((s) => s.setSessionPinned);
  const renameSession = useSessionStore((s) => s.renameSession);
  const renameWorktree = useSessionStore((s) => s.renameWorktree);
  const archiveProject = useSessionStore((s) => s.archiveProject);
  const setArchivedViewOpen = useSessionStore((s) => s.setArchivedViewOpen);
  const deleteProject = useSessionStore((s) => s.deleteProject);
  const addProject = useSessionStore((s) => s.addProjectFromFolder);
  const setProjectGroup = useSessionStore((s) => s.setProjectGroup);
  const renameProject = useSessionStore((s) => s.renameProject);
  const setProjectColor = useSessionStore((s) => s.setProjectColor);
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);

  // ── Data lifecycle. The aggregate refetches whenever the dirty flag is
  // set while this view is mounted (send / remote change / pin / archive…).
  // Warm+clean mounts are a no-op. Worktree inventories refresh per repo on
  // mount and whenever any repo's git version bumps.
  useEffect(() => {
    void loadStreamSessions();
  }, [streamDirty, loadStreamSessions]);

  useEffect(() => {
    for (const p of projects) void ensureWorktreeInfo(p.path);
  }, [projects, gitChangeVersionByRepo, ensureWorktreeInfo]);

  // ── Project lookup + scope filter. Scope lives in the store (persisted
  // under `ui.streamScope`): null = 全部项目, "g:<name>" = a project group,
  // otherwise a projectId — so the last selected project is still selected
  // the next time the user enters the view.
  const projectById = useMemo(() => {
    const map = new Map<string, Project>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const streamScope = useSessionStore((s) => s.streamScope);
  const streamCollapsedProjects = useSessionStore((s) => s.streamCollapsedProjects);
  const toggleStreamProjectCollapsed = useSessionStore((s) => s.toggleStreamProjectCollapsed);
  const setStreamProjectCollapsed = useSessionStore((s) => s.setStreamProjectCollapsed);
  // Empty projects start collapsed so they stay compact until clicked open.
  const [expandedEmptyProjects, setExpandedEmptyProjects] = useState<Record<string, boolean>>({});
  // Store action, aliased to the old local-setter name — every scope menu
  // row writes through it (persisting the choice for the next visit).
  const setScope = useSessionStore((s) => s.setStreamScope);
  const [scopeOpen, setScopeOpen] = useState(false);
  // A persisted scope can go stale (project deleted / archived, group
  // dissolved) between write and read — degrade those to the unfiltered
  // view instead of an empty list. Reactive (not dropped at hydration)
  // because the project list lands AFTER the sidebar's first paint.
  // Worktree scopes pass through: their matcher is safe and the inventory
  // probe may simply not have landed yet.
  const scope = useMemo(() => {
    if (streamScope == null) return null;
    if (streamScope.startsWith("g:")) {
      const name = streamScope.slice(2);
      return projects.some((p) => !p.archived && p.group === name) ? streamScope : null;
    }
    if (streamScope.startsWith("wt:")) return streamScope;
    const project = projectById.get(streamScope);
    return project && !project.archived ? streamScope : null;
  }, [streamScope, projectById]);
  const scopeMatches = useCallback(
    (s: Session) => {
      if (scope == null) return true;
      if (scope.startsWith("g:")) return projectById.get(s.projectId)?.group === scope.slice(2);
      // "wt:<normWorktreeKey>" — sessions bound to that isolated checkout.
      if (scope.startsWith("wt:")) {
        return s.worktreePath != null && normWorktreeKey(s.worktreePath) === scope.slice(3);
      }
      return s.projectId === scope;
    },
    [scope, projectById],
  );

  // Project → its selectable worktrees (non-main, non-missing entries from
  // the per-repo inventory; empty while the probe hasn't landed). Shared by
  // the scope menu rows, the trigger label, and the quick-action override.
  const worktreesByProject = useMemo(() => {
    const map = new Map<
      string,
      { key: string; name: string; path: string; referencedBy: number }[]
    >();
    for (const p of projects) {
      const info = worktreeInfoByRepo[p.path];
      if (!info) continue;
      const wts = info.worktrees
        .filter((w) => !w.main && !w.missing)
        .map((w) => ({
          key: normWorktreeKey(w.path),
          name: worktreeDisplayName(w.path, worktreeNames),
          path: w.path,
          referencedBy: w.referencedBy,
        }));
      if (wts.length > 0) map.set(p.id, wts);
    }
    return map;
  }, [projects, worktreeInfoByRepo, worktreeNames]);

  // The worktree the scope currently points at, if it can host a new
  // session: the main-side bind validation only accepts MANAGED checkout
  // paths (referenced by at least one existing session), so a foreign /
  // orphaned worktree scope falls back to the default new-session behavior.
  const scopedWorktree = useMemo(() => {
    if (!scope?.startsWith("wt:")) return null;
    const key = scope.slice(3);
    for (const [projectId, wts] of worktreesByProject) {
      const hit = wts.find((w) => w.key === key);
      if (hit) return hit.referencedBy > 0 ? { projectId, path: hit.path } : null;
    }
    return null;
  }, [scope, worktreesByProject]);

  // The plain project the scope points at, if any (group / worktree / null
  // scopes don't single one out). The 新建会话 quick action spawns the new
  // thread HERE instead of the active project — the user filtered to this
  // project, so that's where "new session" should land.
  const scopedProjectId =
    scope != null && !scope.startsWith("g:") && !scope.startsWith("wt:") ? scope : null;

  const scopeLabel = useMemo(() => {
    if (scope == null) return t("layout.stream.scopeAll");
    if (scope.startsWith("g:")) return scope.slice(2);
    if (scope.startsWith("wt:")) {
      const key = scope.slice(3);
      for (const wts of worktreesByProject.values()) {
        const hit = wts.find((w) => w.key === key);
        if (hit) return hit.name;
      }
      // Inventory probe not landed (or raced): fall back to any cached
      // session row bound to that checkout before giving up.
      const bound = useSessionStore
        .getState()
        .streamSessions.find((x) => x.worktreePath && normWorktreeKey(x.worktreePath) === key);
      if (bound?.worktreePath) return worktreeDisplayName(bound.worktreePath, worktreeNames);
      return t("layout.stream.scopeWorktree");
    }
    return projectById.get(scope)?.name ?? t("layout.stream.scopeAll");
  }, [scope, worktreesByProject, worktreeNames, t]);

  const knownGroups = useMemo(() => {
    const set = new Set<string>();
    for (const p of projects) if (!p.archived && p.group) set.add(p.group);
    return Array.from(set);
  }, [projects]);

  // Worktree row info (branch / dirty / merged), resolved from the per-repo
  // inventory; null while the probe hasn't landed yet (chip/dot simply hide).
  const worktreeOf = useCallback(
    (s: Session): GitWorktreeInfo | null => {
      if (!s.worktreePath) return null;
      const proj = projectById.get(s.projectId);
      if (!proj) return null;
      const info = worktreeInfoByRepo[proj.path];
      if (!info) return null;
      const key = normWorktreeKey(s.worktreePath);
      return info.worktrees.find((w) => normWorktreeKey(w.path) === key) ?? null;
    },
    [projectById, worktreeInfoByRepo],
  );

  // Local sessions show the PROJECT ROOT's checked-out branch in the meta
  // line (the main worktree's branch; detached HEAD degrades to the short
  // SHA). null while the probe hasn't landed or the project isn't a git
  // repo — the slot simply stays empty, same as worktree chips.
  const localBranchOf = useCallback(
    (s: Session): string | null => {
      if (s.worktreePath) return null;
      const proj = projectById.get(s.projectId);
      if (!proj) return null;
      const info = worktreeInfoByRepo[proj.path];
      if (!info) return null;
      const main = info.worktrees.find((w) => w.main);
      if (!main) return null;
      return main.branch || (main.head ? main.head.slice(0, 7) : null);
    },
    [projectById, worktreeInfoByRepo],
  );

  // ── Open-tabs mirror. The stream lists ONLY the sessions currently open
  // in the center tab bar (`openTabs`, plus any split-pane members and the
  // active session as fallback), in tab-strip order — it's a richer view of
  // the open tabs, not a session history. Rows resolve from every in-memory
  // bucket plus an on-demand `session.get` fallback so an open tab beyond
  // page 1 of a project cache never silently disappears.
  // Scheduled-task sessions (kind="automation") stay excluded — they render
  // only in the right panel's「定时任务」tab.
  const isChat = (s: { kind: string }): boolean => s.kind !== "automation";
  const [fetchedSessionsById, setFetchedSessionsById] = useState<Record<string, Session>>({});
  const requestedOpenIdsRef = useRef<Set<string>>(new Set());

  const openSessionIds = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const push = (id: string | null | undefined) => {
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push(id);
    };
    for (const id of openTabs) {
      push(id);
      const members = splitGroupsBySession[id];
      if (members) {
        for (const m of members) push(m);
      }
    }
    push(activeSessionId);
    return out;
  }, [openTabs, splitGroupsBySession, activeSessionId]);

  const sessionById = useMemo(() => {
    const map = new Map<string, Session>();
    const add = (list: Session[] | undefined) => {
      if (!list) return;
      for (const s of list) if (!map.has(s.id)) map.set(s.id, s);
    };
    add(sessions);
    for (const list of Object.values(sessionsByProject)) add(list);
    add(pinnedSessions);
    for (const list of Object.values(archivedSessionsByProject)) add(list);
    add(streamSessions);
    for (const [id, w] of Object.entries(orchWorkersById)) {
      if (w && !map.has(id)) map.set(id, w);
    }
    for (const [id, fetched] of Object.entries(fetchedSessionsById)) {
      if (fetched && !map.has(id)) map.set(id, fetched);
    }
    return map;
  }, [sessions, sessionsByProject, pinnedSessions, archivedSessionsByProject, streamSessions, orchWorkersById, fetchedSessionsById]);

  // On-demand hydration for any open tab whose row isn't in any in-memory list
  // bucket yet (e.g. an older thread beyond page 1 opened via palette/restore).
  useEffect(() => {
    const missing = openSessionIds.filter(
      (id) => !sessionById.has(id) && !requestedOpenIdsRef.current.has(id),
    );
    if (missing.length === 0) return;
    let alive = true;
    for (const id of missing) {
      requestedOpenIdsRef.current.add(id);
      void api.session
        .get({ sessionId: id })
        .then((res) => {
          if (!alive || !res.session) return;
          const row = res.session;
          setFetchedSessionsById((prev) => (prev[row.id] ? prev : { ...prev, [row.id]: row }));
        })
        .catch(() => {
          requestedOpenIdsRef.current.delete(id);
        });
    }
    return () => {
      alive = false;
    };
  }, [openSessionIds, sessionById]);

  const allOpenTabSessions = useMemo(
    () =>
      openSessionIds
        .map((id) => sessionById.get(id))
        .filter((s): s is Session => s != null && isChat(s)),
    [openSessionIds, sessionById],
  );
  const openTabSessions = useMemo(
    () => allOpenTabSessions.filter((s) => scopeMatches(s)),
    [allOpenTabSessions, scopeMatches],
  );
  // Auto-heal stale persisted scope on entering the stream view: if an old
  // persisted project/worktree filter hides every currently open tab, reset
  // to "all projects" once so switching to 动态 immediately shows open tabs.
  const didAutoHealScopeRef = useRef(false);
  useEffect(() => {
    if (didAutoHealScopeRef.current) return;
    if (allOpenTabSessions.length === 0) return;
    didAutoHealScopeRef.current = true;
    if (scope != null && openTabSessions.length === 0) {
      setScope(null);
    }
  }, [scope, allOpenTabSessions.length, openTabSessions.length, setScope]);
  const isGroupedByProject = scope == null || scope.startsWith("g:");

  // Order sessions within a project (or flat single-project view): pinned
  // threads first (most recently pinned), then unpinned threads by latest
  // activity (`updatedAt` desc), using `openSessionIds` index as tie-breaker.
  const openOrderById = useMemo(() => {
    const map = new Map<string, number>();
    openSessionIds.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [openSessionIds]);

  const sortWithinProject = useCallback(
    (list: Session[]): Session[] =>
      list.slice().sort((a, b) => {
        const aPinned = a.pinnedAt != null;
        const bPinned = b.pinnedAt != null;
        if (aPinned !== bPinned) return aPinned ? -1 : 1;
        if (aPinned && bPinned && a.pinnedAt !== b.pinnedAt) {
          return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
        }
        if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
        return (openOrderById.get(a.id) ?? 0) - (openOrderById.get(b.id) ?? 0);
      }),
    [openOrderById],
  );

  const pinnedList = useMemo(
    () =>
      openTabSessions
        .filter((s) => s.pinnedAt != null)
        .sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)),
    [openTabSessions],
  );
  const liveSessions = useMemo(
    () =>
      openTabSessions
        .filter((s) => s.pinnedAt == null)
        .sort((a, b) => {
          if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
          return (openOrderById.get(a.id) ?? 0) - (openOrderById.get(b.id) ?? 0);
        }),
    [openTabSessions, openOrderById],
  );

  // Project sections for "全部项目" / group scopes:
  // 1) `projectSections` — projects with open sessions, sorted by latest
  //    activity (`updatedAt` desc) so multi-project streams never interleave.
  // 2) `idleProjects` — remaining non-archived projects in scope with 0 open
  //    sessions, listed below for one-click session creation.
  const { projectSections, idleProjects } = useMemo(() => {
    if (!isGroupedByProject) return { projectSections: [], idleProjects: [] as Project[] };
    const buckets = new Map<string, { projectId: string; sessions: Session[]; maxUpdatedAt: number; firstIdx: number }>();
    openTabSessions.forEach((s, idx) => {
      let bucket = buckets.get(s.projectId);
      if (!bucket) {
        bucket = { projectId: s.projectId, sessions: [], maxUpdatedAt: s.updatedAt, firstIdx: idx };
        buckets.set(s.projectId, bucket);
      }
      bucket.sessions.push(s);
      if (s.updatedAt > bucket.maxUpdatedAt) bucket.maxUpdatedAt = s.updatedAt;
    });
    const sections = Array.from(buckets.values())
      .map((b) => ({
        projectId: b.projectId,
        project: projectById.get(b.projectId) ?? null,
        sessions: sortWithinProject(b.sessions),
        maxUpdatedAt: b.maxUpdatedAt,
        firstIdx: b.firstIdx,
      }))
      .sort((a, b) => {
        if (a.maxUpdatedAt !== b.maxUpdatedAt) return b.maxUpdatedAt - a.maxUpdatedAt;
        return a.firstIdx - b.firstIdx;
      });
    const groupFilter = scope?.startsWith("g:") ? scope.slice(2) : null;
    const idle = projects
      .filter((p) => !p.archived && !buckets.has(p.id) && (groupFilter == null || p.group === groupFilter))
      .sort((a, b) => {
        const aPin = a.pinnedAt != null;
        const bPin = b.pinnedAt != null;
        if (aPin !== bPin) return aPin ? -1 : 1;
        return 0;
      });
    return { projectSections: sections, idleProjects: idle };
  }, [isGroupedByProject, openTabSessions, projectById, sortWithinProject, projects, scope]);

  // ── Live duration ticker: only ticks while something is running (turn,
  //  orchestration, OR background work — the background status row carries a
  //  duration too).
  const anyBackground = useBackgroundActiveTick(openTabSessions, runningBySession);
  const anyRunning =
    liveSessions.some((s) => runningBySession[s.id] || orchRunningAt[s.id] != null) ||
    pinnedList.some((s) => runningBySession[s.id] || orchRunningAt[s.id] != null) ||
    anyBackground.size > 0;
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!anyRunning) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [anyRunning]);

  // Background-activity anchors (stable across renders: derived from string
  // signatures, recomputed only when a roster actually flips).
  const backgroundActiveAt = useMemo(() => {
    const out: Record<string, number> = {};
    if (anyBackground.size === 0) return out;
    for (const s of openTabSessions) {
      if (anyBackground.has(s.id)) out[s.id] = s.updatedAt;
    }
    return out;
  }, [anyBackground, openTabSessions]);

  const statusSignals: StreamStatusSignals = {
    runningBySession,
    runningTurnStartedAt,
    orchRunningAt,
    backgroundActiveAt,
    pendingQuestionBySession,
    turnErrorBySession,
    unreadBySession,
  };

  // ── Archive shelf content: archived projects + archived sessions
  // (flattened across projects, newest first), matching the tree's bin.
  const archivedProjects = useMemo(() => projects.filter((p) => p.archived), [projects]);
  const archivedList = useMemo(() => {
    const out: Session[] = [];
    for (const list of Object.values(archivedSessionsByProject)) out.push(...list);
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }, [archivedSessionsByProject]);
  const archivedCount = archivedProjects.length + archivedList.length;

  // ── Dialogs / menus (same wiring as the tree view).
  const [ctxMenu, setCtxMenu] = useState<{ session: Session; x: number; y: number } | null>(null);
  const [forkSessionTarget, setForkSessionTarget] = useState<Session | null>(null);
  const [renaming, setRenaming] = useState<
    { id: string; title: string; kind: "session" | "project" | "worktree" | "group" } | null
  >(null);
  const [confirmDelete, setConfirmDelete] = useState<
    | { kind: "project"; id: string; name: string }
    | { kind: "session"; id: string; title: string }
    | null
  >(null);
  const [wtMerge, setWtMerge] = useState<{ repoPath: string; worktreePath: string } | null>(null);
  const [wtRemove, setWtRemove] = useState<{ repoPath: string; worktreePath: string } | null>(null);

  // ── Project manage menu (⋯ icon on a scope-dropdown project row) — the
  // same light manager the composer chip shows: rename / group / color.
  const [manageMenu, setManageMenu] = useState<ManageMenuState | null>(null);
  const manageAnchor = useCursorAnchor(manageMenu);
  const openProjectManage = (p: Project, e: React.MouseEvent) => {
    e.stopPropagation();
    setScopeOpen(false);
    setManageMenu({ project: p, x: e.clientX, y: e.clientY });
  };

  // Row-end manage affordance on project rows: faintly visible always, full
  // strength on row hover (matches the chip). stopPropagation keeps the
  // click from switching scope; base-ui never sees it.
  const manageButton = (p: Project) => (
    <button
      type="button"
      onClick={(e) => openProjectManage(p, e)}
      className={cn(
        "-mr-1 flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle opacity-50 transition-opacity",
        "hover:bg-surface-hover hover:text-content group-hover:opacity-100",
      )}
      title={t("layout.projectManageIcon")}
    >
      <IconDots size={12} />
    </button>
  );

  // ── Scroll-to-active (flat version of the tree's locate logic): rows
  // register nodes; when the active row isn't mounted, load pages until it
  // appears (pinned rows are always mounted; archived ones need the shelf).
  const rowNodes = useRef<Map<string, HTMLLIElement>>(new Map());
  const registerNode = useCallback((id: string, el: HTMLLIElement | null) => {
    if (el) rowNodes.current.set(id, el);
    else rowNodes.current.delete(id);
  }, []);

  const locateActiveSession = useCallback((center = false) => {
    const id = useSessionStore.getState().activeSessionId;
    if (!id) return;
    const tryScroll = () => {
      const el = rowNodes.current.get(id);
      if (el) {
        el.scrollIntoView({ block: center ? "center" : "nearest", behavior: "smooth" });
        return true;
      }
      return false;
    };
    if (tryScroll()) return;
    void (async () => {
      await new Promise((r) => requestAnimationFrame(() => r(null)));
      if (tryScroll()) return;
      const st = useSessionStore.getState();
      const activeSess = sessionById.get(id);
      if (isGroupedByProject && activeSess && st.streamCollapsedProjects[activeSess.projectId]) {
        setStreamProjectCollapsed(activeSess.projectId, false);
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        if (tryScroll()) return;
      }
      if (st.archivedSessionsByProject && Object.values(st.archivedSessionsByProject).some((l) => l.some((x) => x.id === id))) {
        setArchivedViewOpen(true);
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        tryScroll();
        return;
      }
      for (;;) {
        const s = useSessionStore.getState();
        if (!s.streamHasMore) break;
        await s.loadMoreStreamSessions();
        if (tryScroll()) break;
      }
    })();
  }, [isGroupedByProject, sessionById, setStreamProjectCollapsed, setArchivedViewOpen]);

  const prevActiveSessionIdRef = useRef<string | null>(activeSessionId);
  useEffect(() => {
    const prev = prevActiveSessionIdRef.current;
    prevActiveSessionIdRef.current = activeSessionId;
    if (!activeSessionId) return;
    // Expand a collapsed project section only when the active session switches
    // to a session inside it — manual collapse of the current project stays folded.
    if (prev !== activeSessionId && isGroupedByProject) {
      const activeSess = sessionById.get(activeSessionId);
      if (activeSess && useSessionStore.getState().streamCollapsedProjects[activeSess.projectId]) {
        setStreamProjectCollapsed(activeSess.projectId, false);
      }
    }
    locateActiveSession();
  }, [activeSessionId, isGroupedByProject, sessionById, setStreamProjectCollapsed, locateActiveSession]);

  // Close a session from the stream view (drops from openTabs or its split
  // grid without archiving/deleting the session itself).
  const closeSessionFromStream = useCallback((sessionId: string) => {
    const st = useSessionStore.getState();
    if (st.openTabs.includes(sessionId)) {
      st.closeTab(sessionId);
      return;
    }
    if (Object.values(st.splitGroupsBySession).some((members) => members.includes(sessionId))) {
      void st.removeFromSplit(sessionId);
      return;
    }
    if (st.activeSessionId === sessionId) {
      useSessionStore.setState({ activeSessionId: null });
    }
  }, []);

  // ── Shared card renderer (project-grouped sections + single-project flat list).
  const showCardProjectIdentity = !!scope?.startsWith("wt:");
  const renderCard = useCallback(
    (s: Session, opts: { pinned: boolean }) => {
      const proj = projectById.get(s.projectId);
      const status = statusOf(s, statusSignals);
      const wt = worktreeOf(s);
      const unmerged = wt != null && (wt.dirty || !wt.merged);
      return (
        <StreamCard
          key={s.id}
          session={s}
          projectName={proj?.name ?? "?"}
          projectColor={proj ? projectDisplayColor(proj, projectColors) : "#71717a"}
          showProjectIdentity={showCardProjectIdentity}
          status={status}
          now={nowTick}
          active={s.id === activeSessionId}
          pinned={opts.pinned}
          worktreeBranch={wt?.branch || null}
          worktreeUnmerged={unmerged}
          localBranch={localBranchOf(s)}
          onSelect={() => void openSession(s.id)}
          onNewSession={() => {
            // Worktree-bound card spawns a sibling thread on the SAME
            // checkout (fork button + worktree wording); a local card
            // starts a plain session under the project.
            if (s.worktreePath) void startSession(s.projectId, { worktreePath: s.worktreePath ?? undefined });
            else void startSession(s.projectId);
          }}
          onTogglePin={() => void setSessionPinned(s.id, s.pinnedAt == null)}
          onArchive={() => void archiveSession(s.id, true)}
          // Same two-step as the tree's SessionRow: the inline √ IS the
          // confirmation — no extra dialog (the ConfirmDialog below is only
          // for the archived shelf, mirroring the tree's bin).
          onDelete={() => void deleteSession(s.id)}
          onCloseTab={() => closeSessionFromStream(s.id)}
          onContext={(x, y) => setCtxMenu({ session: s, x, y })}
          registerNode={registerNode}
        />
      );
    },
    // statusSignals fields are read inside; they're all store slices this
    // component subscribes to already, so the callback refreshes with them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectById, projectColors, showCardProjectIdentity, nowTick, activeSessionId, runningBySession, runningTurnStartedAt,
      orchRunningAt, pendingQuestionBySession, turnErrorBySession, unreadBySession, worktreeOf,
      localBranchOf, openSession, startSession, setSessionPinned, archiveSession, deleteSession, closeSessionFromStream, registerNode],
  );

  const { effective: effectiveTheme } = useTheme();
  const toggleTheme = () => {
    const next = effectiveTheme === "dark" ? "light" : "dark";
    void api.theme.set({ theme: next }).then((s) => {
      applyThemeClass(s.effective);
    });
  };

  const menuItemClass = cn(
    "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs outline-none select-none",
    "text-content-muted data-[highlighted]:bg-surface-muted",
  );

  // Worktree filter rows nested under their owning project's entry
  // (`indentClass` deepens one level for grouped projects). Each row filters
  // sessions bound to that checkout.
  const renderWorktreeItems = (projectId: string, indentClass: string) => {
    const wts = worktreesByProject.get(projectId);
    if (!wts) return null;
    return wts.map((w) => (
      <Menu.Item
        key={w.key}
        className={cn(menuItemClass, indentClass)}
        onClick={() => setScope(`wt:${w.key}`)}
      >
        <IconGitFork size={12} className="shrink-0 text-accent/80" />
        <span className="min-w-0 flex-1 truncate" title={w.path}>
          {w.name}
        </span>
        {scope === `wt:${w.key}` && <IconCheck size={13} className="shrink-0 text-accent" />}
      </Menu.Item>
    ));
  };

  const scopedProject = scopedProjectId ? projectById.get(scopedProjectId) ?? null : null;

  return (
    <div className="flex h-full flex-col [font-size:var(--right-panel-font-size)]">
      {/* 顶部 40px 分段切换头：与项目树视图共享同一顶栏，与中间面板标签栏齐平。 */}
      <LeftBarTopHeader onAddProject={() => void addProject()} />

      <div className="flex min-h-0 flex-1 flex-col px-2 pb-2 pt-1.5">
      {/* 次级轻筛选条：无边框 Ghost 下拉，与树视图范围条保持一致。 */}
      <div className="mb-1 flex shrink-0 items-center justify-between gap-1 px-0.5">
        <div className="min-w-0">
          <Menu.Root open={scopeOpen} onOpenChange={setScopeOpen}>
            <Menu.Trigger
              className={cn(
                "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs transition-colors",
                "text-content-muted hover:bg-surface-hover/70 hover:text-content",
              )}
              title={t("layout.switchProject")}
            >
              {scopedProject ? (
                <>
                  <ProjectAvatar
                    name={scopedProject.name}
                    color={projectDisplayColor(scopedProject, projectColors)}
                  />
                  <span className="min-w-0 truncate font-medium text-content">{scopedProject.name}</span>
                </>
              ) : scope?.startsWith("wt:") ? (
                <>
                  <IconGitFork size={12} className="shrink-0 text-accent/80" />
                  <span className="min-w-0 truncate font-medium text-content">{scopeLabel}</span>
                </>
              ) : scope?.startsWith("g:") ? (
                <>
                  <IconFolder size={13} className="shrink-0 text-content-subtle" />
                  <span className="min-w-0 truncate font-medium text-content">{scopeLabel}</span>
                </>
              ) : (
                <>
                  <span className="shrink-0 text-[11px] text-content-subtle">
                    {t("layout.sidebar.scopePrefix")}
                  </span>
                  <span className="min-w-0 truncate font-medium text-content-muted">
                    {scopeLabel}
                  </span>
                </>
              )}
              <IconChevronDown size={12} className="shrink-0 text-content-subtle" />
            </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner side="bottom" align="start" sideOffset={4}>
              <Menu.Popup
                className={cn(
                  "z-50 min-w-[200px] max-h-80 overflow-y-auto origin-top-left rounded-xl border border-edge bg-surface p-1 shadow-xl",
                  "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                  "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                  "transition-[transform,opacity] duration-100",
                )}
              >
                <Menu.Item className={menuItemClass} onClick={() => setScope(null)}>
                  <IconFolder size={14} className="shrink-0" />
                  <span className="flex-1 truncate">{t("layout.stream.scopeAll")}</span>
                  {scope == null && <IconCheck size={13} className="shrink-0 text-accent" />}
                </Menu.Item>
                {projects
                  .filter((p) => !p.archived && !p.group)
                  .map((p) => (
                    <Fragment key={p.id}>
                      <Menu.Item
                        className={cn(menuItemClass, "group")}
                        onClick={() => setScope(p.id)}
                      >
                        <ProjectAvatar name={p.name} color={projectDisplayColor(p, projectColors)} />
                        <span className="flex-1 truncate">{p.name}</span>
                        {scope === p.id && <IconCheck size={13} className="shrink-0 text-accent" />}
                        {manageButton(p)}
                      </Menu.Item>
                      {renderWorktreeItems(p.id, "pl-7")}
                    </Fragment>
                  ))}
                {knownGroups.length > 0 && (
                  <>
                    <Menu.Separator className="my-1 h-px bg-edge" />
                    <div className="px-3 py-1 text-[10px] uppercase tracking-wide text-content-subtle">
                      {t("layout.stream.scopeGroupCap")}
                    </div>
                    {/* Each group stays directly selectable (filters the
                        whole group), with its member projects listed
                        indented beneath it as their own filter entries. */}
                    {knownGroups.map((g) => {
                      const members = projects.filter((p) => !p.archived && p.group === g);
                      return (
                        <Fragment key={g}>
                          <Menu.Item
                            className={menuItemClass}
                            onClick={() => setScope(`g:${g}`)}
                          >
                            <IconFolder size={14} className="shrink-0" />
                            <span className="flex-1 truncate">{g}</span>
                            {scope === `g:${g}` && <IconCheck size={13} className="shrink-0 text-accent" />}
                          </Menu.Item>
                          {members.map((p) => (
                            <Fragment key={p.id}>
                              <Menu.Item
                                className={cn(menuItemClass, "group", "pl-7")}
                                onClick={() => setScope(p.id)}
                              >
                                <ProjectAvatar name={p.name} color={projectDisplayColor(p, projectColors)} />
                                <span className="flex-1 truncate">{p.name}</span>
                                {scope === p.id && <IconCheck size={13} className="shrink-0 text-accent" />}
                                {manageButton(p)}
                              </Menu.Item>
                              {renderWorktreeItems(p.id, "pl-11")}
                            </Fragment>
                          ))}
                        </Fragment>
                      );
                    })}
                  </>
                )}
                <Menu.Separator className="my-1 h-px bg-edge" />
                <Menu.Item className={menuItemClass} onClick={() => void addProject()}>
                  <IconFolderPlus size={14} className="shrink-0 text-accent" />
                  {t("layout.addProject")}
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
          </Menu.Root>
        </div>
      </div>

      {/* Grouped by project (showing all projects in scope for quick new-session
          creation) under "全部项目" / group scopes, or flat pinned ─ hairline ─ live
          when scoped to a single project/worktree. */}
      <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {isGroupedByProject ? (
          projectSections.length === 0 && idleProjects.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-2 py-8 text-center text-content-subtle [font-size:var(--rp-fs-sm)]">
              <span>{t("layout.stream.empty")}</span>
            </div>
          ) : (
            (() => {
              const renderProjectSection = (
                projectId: string,
                project: Project | null,
                groupSessions: Session[],
              ) => {
                const hasSessions = groupSessions.length > 0;
                const collapsed = hasSessions
                  ? !!streamCollapsedProjects[projectId]
                  : !expandedEmptyProjects[projectId];
                const toggleCollapsed = hasSessions
                  ? () => toggleStreamProjectCollapsed(projectId)
                  : () => setExpandedEmptyProjects((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
                const projectName = project?.name ?? "?";
                const projectColor = project ? projectDisplayColor(project, projectColors) : "#71717a";
                // Surface highest-priority attention dot when a populated project section is collapsed.
                let collapsedDot: { cls: string; title: string } | null = null;
                if (hasSessions && collapsed) {
                  let rank = 0;
                  for (const s of groupSessions) {
                    const st = statusOf(s, statusSignals);
                    if (st.kind === "input" && rank < 5) {
                      rank = 5;
                      collapsedDot = { cls: "bg-[#d97706] dark:bg-[#f59e0b]", title: t("layout.stream.statusInput") };
                    } else if (st.kind === "failed" && rank < 4) {
                      rank = 4;
                      collapsedDot = { cls: "bg-danger", title: t("layout.stream.statusFailed") };
                    } else if (st.kind === "working" && rank < 3) {
                      rank = 3;
                      collapsedDot = {
                        cls: "apple-live-dot bg-[#0369a1] dark:bg-[#38bdf8]",
                        title: t("layout.stream.statusWorking", { dur: "" }).trim(),
                      };
                    } else if (st.kind === "background" && rank < 2) {
                      rank = 2;
                      collapsedDot = {
                        cls: "apple-live-dot bg-warning",
                        title: t("layout.stream.statusBackground", { dur: "" }).trim(),
                      };
                    } else if (st.kind === "done" && rank < 1) {
                      rank = 1;
                      collapsedDot = { cls: "bg-accent", title: t("layout.stream.statusDone") };
                    }
                  }
                }
                return (
                  <section
                    key={projectId}
                    className={cn(
                      "min-w-0 overflow-hidden rounded-xl border shadow-[0_1px_2px_rgb(var(--content)/0.04)]",
                      hasSessions ? "border-edge/75 bg-surface-card/65" : "border-edge/55 bg-surface-card/45",
                    )}
                  >
                    <div
                      className={cn(
                        "group flex items-center gap-1.5 px-2 py-1.5 text-xs transition-colors hover:bg-surface-hover/55",
                        hasSessions ? "bg-surface-card-header/90" : "bg-surface-card-header/60",
                        !collapsed && "border-b border-edge/55",
                      )}
                    >
                      <button
                        type="button"
                        onClick={toggleCollapsed}
                        className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                        title={collapsed ? t("layout.expand") : t("layout.collapse")}
                        aria-expanded={!collapsed}
                      >
                        <IconChevronRight
                          size={11}
                          className={cn("shrink-0 text-content-subtle transition-transform", !collapsed && "rotate-90")}
                        />
                        <ProjectAvatar name={projectName} color={projectColor} />
                        <span
                          className={cn(
                            "min-w-0 flex-1 truncate",
                            hasSessions ? "font-semibold text-content" : "font-medium text-content-muted",
                          )}
                        >
                          {projectName}
                        </span>
                      </button>
                      {collapsedDot && (
                        <span
                          className={cn("h-1.5 w-1.5 shrink-0 rounded-full group-hover:hidden", collapsedDot.cls)}
                          title={collapsedDot.title}
                        />
                      )}
                      <span className="shrink-0 rounded-full border border-edge/60 bg-surface/90 px-1.5 py-[1px] text-[10px] font-medium leading-tight tabular-nums text-content-subtle group-hover:hidden">
                        {groupSessions.length}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void startSession(projectId);
                        }}
                        className="hidden h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-colors group-hover:flex hover:bg-surface-hover hover:text-accent"
                        title={t("layout.newSessionHere")}
                        aria-label={t("layout.newSessionHere")}
                      >
                        <IconPlus size={12} />
                      </button>
                    </div>
                    {!collapsed &&
                      (hasSessions ? (
                        <ul className="space-y-0.5 p-1">
                          {groupSessions.map((s) => renderCard(s, { pinned: s.pinnedAt != null }))}
                        </ul>
                      ) : (
                        <div className="flex items-center justify-between gap-2 px-2.5 py-2 text-[11px] text-content-subtle">
                          <span className="truncate">{t("layout.stream.empty")}</span>
                          <button
                            type="button"
                            onClick={() => void startSession(projectId)}
                            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-edge/70 bg-surface px-2 py-0.5 text-[11px] font-medium text-content-muted transition-colors hover:border-accent/50 hover:bg-surface-hover hover:text-accent"
                            title={t("layout.newSessionHere")}
                          >
                            <IconPlus size={11} />
                            {t("layout.newSession")}
                          </button>
                        </div>
                      ))}
                  </section>
                );
              };

              return (
                <div className="space-y-2">
                  {projectSections.map(({ projectId, project, sessions: groupSessions }) =>
                    renderProjectSection(projectId, project, groupSessions),
                  )}
                  {idleProjects.length > 0 && (
                    <div className="space-y-1.5 pt-0.5">
                      {projectSections.length > 0 && (
                        <div className="flex items-center gap-2 px-1 pt-1 text-[10.5px] font-medium text-content-subtle/80">
                          <span>{t("layout.stream.otherProjects")}</span>
                          <span className="h-px flex-1 bg-edge/50" aria-hidden />
                        </div>
                      )}
                      {idleProjects.map((p) => renderProjectSection(p.id, p, []))}
                    </div>
                  )}
                </div>
              );
            })()
          )
        ) : openTabSessions.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-2 py-8 text-center text-content-subtle [font-size:var(--rp-fs-sm)]">
            <span>
              {scope != null && allOpenTabSessions.length > 0
                ? t("layout.stream.emptyInScope")
                : t("layout.stream.empty")}
            </span>
            {scopedProjectId != null && (
              <button
                type="button"
                onClick={() => void startSession(scopedProjectId)}
                className="inline-flex items-center gap-1 rounded-md bg-accent/10 px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-accent/15"
              >
                <IconPlus size={12} />
                {t("layout.newSessionHere")}
              </button>
            )}
            {scope != null && allOpenTabSessions.length > 0 && (
              <button
                type="button"
                onClick={() => setScope(null)}
                className="rounded-md bg-surface-muted px-2.5 py-1 text-xs font-medium text-accent transition-colors hover:bg-surface-hover"
              >
                {t("layout.stream.showAllOpen", { n: allOpenTabSessions.length })}
              </button>
            )}
          </div>
        ) : (
          <ul className="space-y-0.5">
            {pinnedList.map((s) => renderCard(s, { pinned: true }))}
            {pinnedList.length > 0 && liveSessions.length > 0 && (
              <div className="mx-2.5 my-1.5 h-px bg-edge/60" aria-hidden />
            )}
            {liveSessions.map((s) => renderCard(s, { pinned: false }))}
          </ul>
        )}

      </div>

      {/* Footer — same dock as the tree view. */}
      <div className="mt-2 flex shrink-0 items-center gap-1 border-t border-edge pt-1.5">
        <button
          onClick={() => setSettingsOpen(true)}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2 rounded px-2 py-1.5 text-content-muted transition-colors [font-size:var(--right-panel-font-size)]",
            "hover:bg-surface-hover hover:text-content",
          )}
          title={t("layout.settings")}
        >
          <IconSettings size={14} className="shrink-0" />
          {t("layout.settings")}
        </button>
        <ArchivedDialogButton />
        <button
          onClick={() => locateActiveSession(true)}
          disabled={!activeSessionId}
          className={cn(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded text-content-muted transition-colors [font-size:var(--right-panel-font-size)]",
            "hover:bg-surface-hover hover:text-content disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",
          )}
          title={t("layout.locateSession")}
        >
          <IconFocus size={14} />
        </button>
        <button
          onClick={toggleTheme}
          className={cn(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded text-content-muted transition-colors [font-size:var(--right-panel-font-size)]",
            "hover:bg-surface-hover hover:text-content",
          )}
          title={effectiveTheme === "dark" ? t("layout.themeToLight") : t("layout.themeToDark")}
        >
          {effectiveTheme === "dark" ? <IconSun size={14} /> : <IconMoon size={14} />}
        </button>
        {/* 连接手机 — same footer slot as the tree view: rightmost compact
            icon trigger (self-contained dialog; count badge / accent tint
            signal from the button itself). */}
        <MobileConnectButton />
      </div>
      </div>

      {/* Session context menu — with the worktree action group wired to the
          same dialogs the tree uses. */}
      <SessionContextMenu
        ctxMenu={ctxMenu}
        onClose={() => setCtxMenu(null)}
        onRename={(s) => { setCtxMenu(null); setRenaming({ id: s.id, title: s.title, kind: "session" }); }}
        onCopyTitle={(s) => { void navigator.clipboard.writeText(s.title); setCtxMenu(null); }}
        onFork={(s) => {
          setCtxMenu(null);
          setForkSessionTarget(s);
        }}
        onOpenInSplit={(s) => {
          setCtxMenu(null);
          void useSessionStore.getState().addToSplit(s.id);
        }}
        onOpenFolder={(s) => {
          setCtxMenu(null);
          const proj = projectById.get(s.projectId);
          if (proj) void api.shell.openPath({ path: proj.path });
        }}
        onTogglePin={(s) => { setCtxMenu(null); void setSessionPinned(s.id, s.pinnedAt == null); }}
        onCloseTab={(s) => { setCtxMenu(null); closeSessionFromStream(s.id); }}
        onNewWorktreeSession={(s) => {
          setCtxMenu(null);
          void startSession(s.projectId, { worktreePath: s.worktreePath ?? undefined });
        }}
        onMergeWorktree={(s) => {
          setCtxMenu(null);
          const proj = projectById.get(s.projectId);
          if (proj && s.worktreePath) setWtMerge({ repoPath: proj.path, worktreePath: s.worktreePath });
        }}
        onRenameWorktree={(s) => {
          setCtxMenu(null);
          if (s.worktreePath) setRenaming({ id: s.worktreePath, title: s.worktreePath.split(/[/\\/]/).pop() ?? s.worktreePath, kind: "worktree" });
        }}
        onRemoveWorktree={(s) => {
          setCtxMenu(null);
          const proj = projectById.get(s.projectId);
          if (proj && s.worktreePath) setWtRemove({ repoPath: proj.path, worktreePath: s.worktreePath });
        }}
      />

      <WorktreeRemoveDialog
        open={!!wtRemove}
        onOpenChange={(o) => { if (!o) setWtRemove(null); }}
        repoPath={wtRemove?.repoPath ?? null}
        worktreePath={wtRemove?.worktreePath ?? ""}
      />
      <WorktreeMergeBackDialog
        open={!!wtMerge}
        onOpenChange={(o) => { if (!o) setWtMerge(null); }}
        sessionId={null}
        worktreePath={wtMerge?.worktreePath ?? ""}
        repoPath={wtMerge?.repoPath ?? null}
      />

      {/* Project manage menu — opened from the ⋯ on a scope-dropdown
          project row; cursor-anchored, independent Menu.Root. */}
      <ProjectManageMenuPopup
        manageMenu={manageMenu}
        anchor={manageAnchor}
        knownGroups={knownGroups}
        projectColors={projectColors}
        onClose={() => setManageMenu(null)}
        onRename={(p) => setRenaming({ id: p.id, title: p.name, kind: "project" })}
        onLeaveGroup={(p) => void setProjectGroup(p.id, null)}
        onJoinGroup={(p, g) => void setProjectGroup(p.id, g)}
        onNewGroup={(p) => setRenaming({ id: p.id, title: "", kind: "group" })}
        onSetColor={(p, hex) => void setProjectColor(p.id, hex)}
        menuItemClass={menuItemClass}
      />

      <RenameDialog
        renaming={renaming}
        onClose={() => setRenaming(null)}
        onSubmit={async (id, title, kind) => {
          if (kind === "worktree") await renameWorktree(id, title);
          else if (kind === "project") await renameProject(id, title);
          else if (kind === "group") await setProjectGroup(id, title);
          else await renameSession(id, title);
          setRenaming(null);
        }}
      />

      <ConfirmDialog
        open={confirmDelete != null}
        danger
        title={confirmDelete?.kind === "project" ? t("layout.deleteProject") : t("layout.deleteThread")}
        description={
          confirmDelete?.kind === "project"
            ? t("layout.deleteProjectDesc", { name: confirmDelete.name })
            : t("layout.deleteThreadDesc", { title: confirmDelete?.title ?? "" })
        }
        confirmText={t("common.delete")}
        onOpenChange={(open) => { if (!open) setConfirmDelete(null); }}
        onConfirm={() => {
          if (!confirmDelete) return;
          if (confirmDelete.kind === "project") void deleteProject(confirmDelete.id);
          else void deleteSession(confirmDelete.id);
        }}
      />

      {forkSessionTarget && (
        <ForkSessionDialog
          open={forkSessionTarget != null}
          onOpenChange={(open) => {
            if (!open) setForkSessionTarget(null);
          }}
          sessionId={forkSessionTarget.id}
          initialTitle={forkSessionTarget.title}
        />
      )}
    </div>
  );
}

export const StreamSidebar = memo(StreamSidebarBase);

/* ── One rich card (3 lines: project identity+status / title / branch+provider) ── */

function StreamCard({
  session, projectName, projectColor, showProjectIdentity = true, status, now, active, pinned,
  worktreeBranch, worktreeUnmerged, localBranch, onSelect, onNewSession, onTogglePin, onArchive, onDelete,
  onCloseTab, onContext, registerNode,
}: {
  session: Session;
  projectName: string;
  projectColor: string;
  /** False when the enclosing project section header (or single-project scope)
   *  already displays the project identity — collapses the card to 2 lines. */
  showProjectIdentity?: boolean;
  status: StreamStatus;
  /** Ticker snapshot for the running duration; only advances while running. */
  now: number;
  active: boolean;
  pinned: boolean;
  /** Checked-out branch (null = detached or probe not landed). */
  worktreeBranch: string | null;
  /** dirty || !merged — the amber "work waiting to land" dot. */
  worktreeUnmerged: boolean;
  /** Project root's checked-out branch for LOCAL sessions (null = probe
   *  not landed / not a git repo / worktree session). */
  localBranch: string | null;
  onSelect: () => void;
  /** Spawn a new session: worktree-bound card → sibling on the same
   *  checkout; local card → plain session under the project. */
  onNewSession: () => void;
  onTogglePin: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onCloseTab: () => void;
  onContext: (x: number, y: number) => void;
  registerNode: (id: string, el: HTMLLIElement | null) => void;
}) {
  const { t } = useI18n();
  const [pendingConfirm, setPendingConfirm] = useState<null | "archive" | "delete">(null);
  const [hovered, setHovered] = useState(false);
  // True while this card is the active HTML5 drag source (split-view drag).
  const [dragging, setDragging] = useState(false);
  const idle = pendingConfirm === null && status.kind !== "working";
  const showActions = idle && hovered;
  const { Icon: ProviderIcon, color: providerColor, label: providerLabel, dot: providerDot } =
    getProviderIcon(session.providerId);

  // In-flight recede: a running row that ISN'T the active one dims — the
  // prominence budget stays with rows that need a human (T3 semantics).
  const recede = status.kind === "working" && !active;

  // The meta line (L3) only ever carries content for a worktree-bound
  // session (fork + branch) or a local session whose project root is a git
  // repo (checked-out branch). A local session in a NON-git project has
  // neither — the card degrades to two lines and the provider icon moves up
  // next to the title instead of orphaning an empty row.
  const hasMetaLine = session.worktreePath != null || localBranch != null;

  // 定时任务(v2):任务会话时钟 + 发起者徽标。automations 用渲染期快照 ——
  // automation.event 会驱动列表重渲染,徽标计数随之更新(行本身已有订阅链)。
  const automations = useSessionStore.getState().automations;
  const openSchedPanel = useSessionStore.getState().openSchedPanel;
  const isTask = session.kind === "automation";
  const ownTask = isTask ? automations.find((a) => a.taskSessionId === session.id) : undefined;
  const parentTaskCount = !isTask
    ? automations.filter((a) => a.parentSessionId === session.id && !a.deletedAt).length
    : 0;

  const statusLabel = (() => {
    if (status.kind === "working") {
      return (
        <span className="flex items-center gap-1 font-semibold text-[#0369a1] dark:text-[#38bdf8]">
          <IconLoader2 size={11} className="animate-spin" />
          {t("layout.stream.statusWorking", { dur: formatRunningDuration(now - status.startedAt) })}
        </span>
      );
    }
    if (status.kind === "background") {
      return (
        <span className="flex items-center gap-1 font-semibold text-warning">
          <span className="apple-live-dot bg-warning" />
          {t("layout.stream.statusBackground", { dur: formatRunningDuration(now - status.startedAt) })}
        </span>
      );
    }
    if (status.kind === "input") {
      return (
        <span className="font-semibold text-[#b45309] dark:text-[#fbbf24]">
          {t("layout.stream.statusInput")}
        </span>
      );
    }
    if (status.kind === "failed") {
      return <span className="font-semibold text-danger">{t("layout.stream.statusFailed")}</span>;
    }
    if (status.kind === "done") {
      return (
        <span className="flex items-center gap-1 font-semibold text-accent-strong">
          <IconCheck size={12} />
          {t("layout.stream.statusDone")}
        </span>
      );
    }
    return (
      <span className="text-content-subtle/80">
        {formatRelativeTime(session.updatedAt)}
      </span>
    );
  })();

  const statusOrActionsSlot = (
    <span className="ml-auto flex h-4 min-w-8 shrink-0 items-center justify-end text-[10.5px]">
      {!showActions && statusLabel}
      {showActions && (
        <span className="flex items-center gap-0.5">
          {/* Worktree-bound rows fork a sibling on the same checkout
              (fork icon + worktree wording, same as the tree view's
              SessionRow); local rows start a plain project session. */}
          <HoverIconButton
            onClick={onNewSession}
            title={session.worktreePath ? t("layout.newSessionInWorktree") : t("layout.newSessionHere")}
            className="opacity-100"
          >
            {session.worktreePath ? <IconGitFork size={12} /> : <IconPlus size={12} />}
          </HoverIconButton>
          <HoverIconButton onClick={onTogglePin} title={pinned ? t("layout.unpin") : t("layout.pin")} className="opacity-100">
            {pinned ? <IconPinnedFilled size={12} className="text-accent" /> : <IconPin size={12} />}
          </HoverIconButton>
          <HoverIconButton onClick={() => setPendingConfirm("archive")} title={t("layout.archive")} className="opacity-100">
            <IconArchive size={12} />
          </HoverIconButton>
          <HoverIconButton onClick={() => setPendingConfirm("delete")} title={t("common.delete")} danger className="opacity-100">
            <IconTrash size={12} />
          </HoverIconButton>
        </span>
      )}
      {pendingConfirm === "archive" && (
        <span className="flex items-center gap-0.5">
          <button
            onClick={(e) => { e.stopPropagation(); setPendingConfirm(null); onArchive(); }}
            className="flex items-center rounded px-1 text-accent hover:bg-surface-hover"
            title={t("layout.confirmArchive")}
          >
            <IconCheck size={12} />
          </button>
          <button
            onClick={(e) => { e.stopPropagation(); setPendingConfirm(null); }}
            className="flex items-center rounded px-1 text-content-subtle hover:bg-surface-hover hover:text-content"
            title={t("common.cancel")}
          >
            <IconX size={12} />
          </button>
        </span>
      )}
      {pendingConfirm === "delete" && (
        <span className="flex items-center gap-0.5">
          <button
            onClick={(e) => { e.stopPropagation(); setPendingConfirm(null); onDelete(); }}
            className="flex items-center rounded px-1 text-danger hover:bg-surface-hover"
            title={t("layout.confirmDelete")}
          >
            <IconCheck size={12} />
          </button>
          <button
            onClick={(e) => { e.stopPropagation(); setPendingConfirm(null); }}
            className="flex items-center rounded px-1 text-content-subtle hover:bg-surface-hover hover:text-content"
            title={t("common.cancel")}
          >
            <IconX size={12} />
          </button>
        </span>
      )}
    </span>
  );

  const branchMeta = hasMetaLine ? (
    session.worktreePath ? (
      <span className="flex min-w-0 items-center gap-1">
        <IconGitFork size={10} className="shrink-0 text-accent/80" />
        <span className="min-w-0 truncate font-mono text-[9.5px]" title={session.worktreePath}>
          {worktreeBranch || session.worktreePath.split(/[/\\/]/).pop()}
        </span>
        {worktreeUnmerged && (
          <span className="flex shrink-0 items-center gap-1 text-[9.5px] text-[#b45309] dark:text-[#fbbf24]" title={t("layout.stream.unmerged")}>
            <span className="h-[5px] w-[5px] rounded-full bg-[#d97706] dark:bg-[#f59e0b]" aria-hidden />
            {t("layout.stream.unmerged")}
          </span>
        )}
      </span>
    ) : (
      <span className="flex min-w-0 items-center gap-1" title={localBranch ?? undefined}>
        <IconGitBranch size={10} className="shrink-0 text-content-subtle/80" />
        <span className="min-w-0 truncate font-mono text-[9.5px]">{localBranch}</span>
      </span>
    )
  ) : null;

  // Dedicated top-right close button: always isolated from secondary/destructive
  // actions on row 2 so closing frequent tabs is one clean click with zero
  // risk of misclicking Delete. Softly visible on the active card, full on hover.
  const closeButton = pendingConfirm === null && (hovered || active) && (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onCloseTab();
      }}
      title={t("layout.closeTab")}
      aria-label={t("layout.closeTab")}
      className={cn(
        "flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-content-subtle transition-colors",
        "hover:bg-black/10 hover:text-content dark:hover:bg-white/15",
        !hovered && active && "opacity-55",
      )}
    >
      <IconX size={12} />
    </button>
  );

  return (
    <li
      ref={(el) => registerNode(session.id, el)}
      // Split-view drag source — same payload contract as the tree view's
      // SessionRow (lib/sessionDrag.ts); themed ghost pill + lifted row.
      draggable
      onDragStart={(e) => {
        beginSessionDrag(e, session, providerDot);
        setDragging(true);
      }}
      onDragEnd={() => setDragging(false)}
      onClick={() => { setPendingConfirm(null); onSelect(); }}
      onMouseEnter={() => {
        setHovered(true);
        void useSessionStore.getState().prefetchSessionMessages(session.id);
      }}
      onMouseLeave={() => setHovered(false)}
      onContextMenu={(e) => {
        if (pendingConfirm) return;
        e.preventDefault();
        onContext(e.clientX, e.clientY);
      }}
      title={`${session.title}\n${formatFullTime(session.updatedAt)}`}
      className={cn(
        "sk-session-card group relative flex cursor-pointer flex-col gap-[3px] rounded-lg px-2.5 py-2",
        active
          ? "sk-session-card-active bg-surface-hover text-content"
          : "text-content-muted hover:bg-surface-hover/60",
        recede && "opacity-75 transition-opacity hover:opacity-100",
        // Lifted look while this card is the drag source.
        dragging && "opacity-40",
      )}
    >
      {active && (
        <span className="sk-session-active-bar absolute bottom-1.5 left-0 top-1.5 w-[2px] rounded-full bg-accent" />
      )}

      {/* L1 (full card only) — project identity + status/actions + top-right close. */}
      {showProjectIdentity && (
        <div className="flex h-4 min-w-0 items-center gap-1.5">
          <ProjectAvatar name={projectName} color={projectColor} />
          <span className="min-w-0 flex-1 truncate text-[10.5px] font-medium text-content-subtle">
            {projectName}
          </span>
          {pinned && <IconPinnedFilled size={10} className="shrink-0 text-accent/70" aria-label={t("layout.pinned")} />}
          {statusOrActionsSlot}
          {closeButton && (
            <span className={cn("flex shrink-0 items-center", showActions && "ml-0.5 border-l border-edge/60 pl-1")}>
              {closeButton}
            </span>
          )}
        </div>
      )}

      {/* Title row (top-right close lives here on the standard 2-line card) */}
      <div className="flex min-w-0 items-center gap-1.5 [font-size:var(--right-panel-font-size)]">
        {session.kind === "automation" && (
          <IconClock size={12} className="shrink-0 text-accent" aria-label={t("layout.automation")} />
        )}
        {session.kind === "terminal" && (
          <IconTerminal size={12} className="shrink-0 text-accent" aria-label={t("layout.terminalSession")} />
        )}
        <span className="min-w-0 flex-1 truncate">{session.title}</span>
        {parentTaskCount > 0 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              openSchedPanel(session.id);
            }}
            className="flex shrink-0 items-center gap-0.5 rounded border border-accent/55 px-1 text-[9.5px] font-bold leading-[1.5] text-accent hover:bg-accent/10"
            title={t("automation.parentBadge", { n: parentTaskCount })}
          >
            <IconClock size={9} />
            {parentTaskCount}
          </button>
        )}
        {showProjectIdentity && !hasMetaLine && (
          <span className="flex shrink-0 items-center" title={providerLabel || undefined}>
            <ProviderIcon size={12} className={cn("shrink-0", providerColor)} />
          </span>
        )}
        {!showProjectIdentity && closeButton}
      </div>

      {/* Compact meta + status row (grouped / single-project cards) */}
      {!showProjectIdentity && (
        <div className="flex h-4 min-w-0 items-center gap-1.5 text-[10.5px] text-content-subtle">
          <span className="flex shrink-0 items-center" title={providerLabel || undefined}>
            <ProviderIcon size={11} className={cn("shrink-0", providerColor)} />
          </span>
          {pinned && <IconPinnedFilled size={10} className="shrink-0 text-accent/70" aria-label={t("layout.pinned")} />}
          {branchMeta}
          {statusOrActionsSlot}
        </div>
      )}

      {/* L3 (full card only) — worktree/branch + provider icon. */}
      {showProjectIdentity && hasMetaLine && (
        <div className="flex h-3.5 min-w-0 items-center gap-1.5 text-[10.5px] text-content-subtle">
          {branchMeta}
          <span className="ml-auto flex shrink-0 items-center" title={providerLabel || undefined}>
            <ProviderIcon size={12} className={cn("shrink-0", providerColor)} />
          </span>
        </div>
      )}
    </li>
  );
}
