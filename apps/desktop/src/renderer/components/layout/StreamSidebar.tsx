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
  IconAlertCircle,
  IconInbox,
  IconListTree,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconDots,
  IconFolder,
  IconFolderPlus,
  IconFocus,
  IconGitFork,
  IconLoader2,
  IconMoon,
  IconPinnedFilled,
  IconPlus,
  IconClock,
  IconSettings,
  IconSun,
  IconX,
  IconTerminal,
} from "@renderer/lib/icons.js";
import { cn } from "@renderer/lib/cn.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { describeSchedule } from "@renderer/components/automation/automationFormat.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { hexToTriplet } from "@renderer/lib/colorUtils.js";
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
        className="flex min-w-0 flex-1 items-center rounded-lg bg-surface-muted p-[2px] [font-size:var(--rp-fs-sm)]"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
      >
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
                "shrink-0 rounded-full px-1.5 [font-size:var(--rp-fs-xxs)] leading-[1.5] tabular-nums",
                mode === "stream"
                  ? "bg-accent/12 text-accent"
                  : "bg-surface-hover text-content-subtle",
              )}
            >
              {openTabCount}
            </span>
          )}
        </button>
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
  | { kind: "background" }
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
  /** 回合已结束但仍有后台任务/服务在跑(provider 中立名单)。
   *  字符串签名 "<bash><sub>"(backgroundActivityKey),选中行再展开 Set。 */
  backgroundActive: Set<string>;
}

function statusOf(s: Session, sig: StreamStatusSignals): StreamStatus {
  if (sig.runningBySession[s.id]) {
    return { kind: "working", startedAt: sig.runningTurnStartedAt[s.id] ?? Date.now() };
  }
  if (sig.orchRunningAt[s.id] != null) {
    return { kind: "working", startedAt: sig.orchRunningAt[s.id] };
  }
  if (sig.backgroundActive.has(s.id)) {
    return { kind: "background" };
  }
  if (sig.pendingQuestionBySession[s.id] != null) return { kind: "input" };
  if (sig.turnErrorBySession[s.id]) return { kind: "failed" };
  if ((sig.unreadBySession[s.id] ?? 0) > 0) return { kind: "done" };
  return { kind: "time" };
}

/** "进行中" = 当前被打开的会话（或仍在后台运行/待处理中的会话）；未打开的历史会话归入历史抽屉。 */
function isInProgressSession(s: Session, st: StreamStatus, openSet: Set<string>): boolean {
  if (openSet.has(s.id)) return true;
  return (
    st.kind === "working" ||
    st.kind === "background" ||
    st.kind === "input" ||
    st.kind === "failed" ||
    st.kind === "done"
  );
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
  const sessionsHasMoreByProject = useSessionStore((s) => s.sessionsHasMoreByProject);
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
  const loadMoreSessions = useSessionStore((s) => s.loadMoreSessions);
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

  const openSessionSet = useMemo(() => new Set(openSessionIds), [openSessionIds]);
  const openOrderById = useMemo(() => {
    const map = new Map<string, number>();
    openSessionIds.forEach((id, idx) => map.set(id, idx));
    return map;
  }, [openSessionIds]);

  // Aggregate all non-archived chat/terminal sessions across open tabs,
  // per-project pages, pinned list, and the cross-project stream cache.
  const allStreamPool = useMemo(() => {
    const map = new Map<string, Session>();
    const upsert = (s: Session | undefined) => {
      if (!s || s.archived || !isChat(s)) return;
      const proj = projectById.get(s.projectId);
      if (proj?.archived) return;
      const prev = map.get(s.id);
      if (!prev || s.updatedAt > prev.updatedAt) map.set(s.id, s);
    };
    for (const id of openSessionIds) upsert(sessionById.get(id));
    for (const s of pinnedSessions) upsert(s);
    for (const list of Object.values(sessionsByProject)) {
      if (list) for (const s of list) upsert(s);
    }
    for (const s of streamSessions) upsert(s);
    for (const s of sessions) upsert(s);
    return Array.from(map.values());
  }, [openSessionIds, sessionById, pinnedSessions, sessionsByProject, streamSessions, sessions, projectById]);

  const scopedSessions = useMemo(
    () => allStreamPool.filter((s) => scopeMatches(s)),
    [allStreamPool, scopeMatches],
  );

  // Auto-heal stale persisted scope on entering the stream view: if an old
  // persisted project/worktree filter hides every session, reset to "all
  // projects" once so switching to 动态 immediately shows content.
  const didAutoHealScopeRef = useRef(false);
  useEffect(() => {
    if (didAutoHealScopeRef.current) return;
    if (allStreamPool.length === 0) return;
    didAutoHealScopeRef.current = true;
    if (scope != null && scopedSessions.length === 0 && scopedProjectId == null) {
      setScope(null);
    }
  }, [scope, allStreamPool.length, scopedSessions.length, scopedProjectId, setScope]);

  // Fixed project order independent of session `updatedAt` so active project
  // sections never jump around when turns update or finish.
  const projectOrderById = useMemo(() => {
    const sorted = projects.slice().sort((a, b) => {
      if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return a.id.localeCompare(b.id);
    });
    const map = new Map<string, number>();
    sorted.forEach((p, idx) => map.set(p.id, idx));
    return map;
  }, [projects]);

  // Open tabs act like vertical browser tabs: their position stays fixed
  // (tab-strip order / creation time fallback) instead of jumping on updatedAt.
  const sortInProgress = useCallback(
    (list: Session[]): Session[] =>
      list.slice().sort((a, b) => {
        const aPinned = a.pinnedAt != null;
        const bPinned = b.pinnedAt != null;
        if (aPinned !== bPinned) return aPinned ? -1 : 1;
        if (aPinned && bPinned && a.pinnedAt !== b.pinnedAt) {
          return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
        }
        const aOrder = openOrderById.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const bOrder = openOrderById.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        if (aOrder !== bOrder) return aOrder - bOrder;
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
        return a.id.localeCompare(b.id);
      }),
    [openOrderById],
  );

  // History drawer rows remain newest-first by updatedAt.
  const sortCompleted = useCallback(
    (list: Session[]): Session[] =>
      list.slice().sort((a, b) => {
        const aPinned = a.pinnedAt != null;
        const bPinned = b.pinnedAt != null;
        if (aPinned !== bPinned) return aPinned ? -1 : 1;
        if (aPinned && bPinned && a.pinnedAt !== b.pinnedAt) {
          return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
        }
        if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
        if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
        return a.id.localeCompare(b.id);
      }),
    [],
  );

  // ── Live duration ticker: only ticks while a turn or orchestration is actively
  //  running (background services alone stay calm and don't spin a timer).
  const anyBackground = useBackgroundActiveTick(scopedSessions, runningBySession);
  const anyRunning = scopedSessions.some(
    (s) => runningBySession[s.id] || orchRunningAt[s.id] != null,
  );
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!anyRunning) return;
    const id = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(id);
  }, [anyRunning]);

  const statusSignals: StreamStatusSignals = useMemo(
    () => ({
      runningBySession,
      runningTurnStartedAt,
      orchRunningAt,
      backgroundActive: anyBackground,
      pendingQuestionBySession,
      turnErrorBySession,
      unreadBySession,
    }),
    [
      runningBySession,
      runningTurnStartedAt,
      orchRunningAt,
      anyBackground,
      pendingQuestionBySession,
      turnErrorBySession,
      unreadBySession,
    ],
  );

  // Group sessions by project and split each project into "进行中" and
  // "已完成（历史会话）". Active project sections keep a fixed order based
  // on project sortOrder so they never jump when a session's updatedAt bumps;
  // dormant history-only projects still sort by most recent activity.
  const projectSections = useMemo(() => {
    const buckets = new Map<
      string,
      {
        projectId: string;
        inProgress: Session[];
        completed: Session[];
        maxUpdatedAt: number;
        firstIdx: number;
      }
    >();
    scopedSessions.forEach((s, idx) => {
      let bucket = buckets.get(s.projectId);
      if (!bucket) {
        bucket = {
          projectId: s.projectId,
          inProgress: [],
          completed: [],
          maxUpdatedAt: s.updatedAt,
          firstIdx: idx,
        };
        buckets.set(s.projectId, bucket);
      }
      const st = statusOf(s, statusSignals);
      if (isInProgressSession(s, st, openSessionSet)) {
        bucket.inProgress.push(s);
      } else {
        bucket.completed.push(s);
      }
      if (s.updatedAt > bucket.maxUpdatedAt) bucket.maxUpdatedAt = s.updatedAt;
    });
    if (scopedProjectId && !buckets.has(scopedProjectId) && projectById.get(scopedProjectId)) {
      buckets.set(scopedProjectId, {
        projectId: scopedProjectId,
        inProgress: [],
        completed: [],
        maxUpdatedAt: 0,
        firstIdx: 0,
      });
    }
    return Array.from(buckets.values())
      .map((b) => ({
        projectId: b.projectId,
        project: projectById.get(b.projectId) ?? null,
        inProgress: sortInProgress(b.inProgress),
        completed: sortCompleted(b.completed),
        maxUpdatedAt: b.maxUpdatedAt,
        firstIdx: b.firstIdx,
      }))
      .sort((a, b) => {
        const aHasLive = a.inProgress.length > 0;
        const bHasLive = b.inProgress.length > 0;
        if (aHasLive !== bHasLive) return aHasLive ? -1 : 1;
        if (aHasLive && bHasLive) {
          const aOrder = projectOrderById.get(a.projectId) ?? Number.MAX_SAFE_INTEGER;
          const bOrder = projectOrderById.get(b.projectId) ?? Number.MAX_SAFE_INTEGER;
          if (aOrder !== bOrder) return aOrder - bOrder;
          return a.projectId.localeCompare(b.projectId);
        }
        if (a.maxUpdatedAt !== b.maxUpdatedAt) return b.maxUpdatedAt - a.maxUpdatedAt;
        return a.firstIdx - b.firstIdx;
      });
  }, [scopedSessions, scopedProjectId, projectById, projectOrderById, statusSignals, openSessionSet, sortInProgress, sortCompleted]);

  // Scheme A: active focus cards (inProgress > 0) sit on top with a collapsed
  // footer history drawer; dormant projects (inProgress === 0) collapse into
  // compact 1-line rows below so old history never swamps the activity view.
  const activeSections = useMemo(
    () => projectSections.filter((s) => s.inProgress.length > 0),
    [projectSections],
  );
  const dormantSections = useMemo(
    () => projectSections.filter((s) => s.inProgress.length === 0),
    [projectSections],
  );
  const [historyDrawerOpenById, setHistoryDrawerOpenById] = useState<Record<string, boolean>>({});
  const toggleHistoryDrawer = useCallback((projectId: string) => {
    setHistoryDrawerOpenById((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
  }, []);
  const [dormantSectionOpen, setDormantSectionOpen] = useState(false);
  const [dormantExpandedById, setDormantExpandedById] = useState<Record<string, boolean>>({});
  const toggleDormantExpanded = useCallback((projectId: string) => {
    setDormantExpandedById((prev) => ({ ...prev, [projectId]: !prev[projectId] }));
  }, []);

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
  const [ctxMenu, setCtxMenu] = useState<{ session: Session; x: number; y: number; isTab?: boolean } | null>(null);
  const [projectCtxMenu, setProjectCtxMenu] = useState<
    { projectId: string; inProgress: Session[]; x: number; y: number } | null
  >(null);
  const projectCtxAnchor = useCursorAnchor(projectCtxMenu);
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
      if (activeSess && st.streamCollapsedProjects[activeSess.projectId]) {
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
  }, [sessionById, setStreamProjectCollapsed, setArchivedViewOpen]);

  const prevActiveSessionIdRef = useRef<string | null>(activeSessionId);
  useEffect(() => {
    const prev = prevActiveSessionIdRef.current;
    prevActiveSessionIdRef.current = activeSessionId;
    if (!activeSessionId) return;
    // Expand a collapsed project section only when the active session switches
    // to a session inside it — manual collapse of the current project stays folded.
    if (prev !== activeSessionId) {
      const activeSess = sessionById.get(activeSessionId);
      if (activeSess && useSessionStore.getState().streamCollapsedProjects[activeSess.projectId]) {
        setStreamProjectCollapsed(activeSess.projectId, false);
      }
    }
    locateActiveSession();
  }, [activeSessionId, sessionById, setStreamProjectCollapsed, locateActiveSession]);

  // Open tabs and failed/done cards can be closed/dismissed from the stream
  // view (failed/done cards may appear even when no longer in `openTabs`).
  const isClosable = useCallback(
    (s: Session) => {
      if (openSessionSet.has(s.id)) return true;
      const st = statusOf(s, statusSignals);
      return st.kind === "failed" || st.kind === "done";
    },
    [openSessionSet, statusSignals],
  );

  // Close a session from the stream view (drops from openTabs or its split
  // grid and clears stale failed/unread badges without archiving/deleting it).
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
    useSessionStore.setState((s) => {
      const hadError = !!s.turnErrorBySession[sessionId];
      const hadUnread = !!s.unreadBySession[sessionId];
      const clearActive = s.activeSessionId === sessionId;
      if (!hadError && !hadUnread && !clearActive) return {};
      const turnErrorBySession = hadError ? { ...s.turnErrorBySession } : s.turnErrorBySession;
      if (hadError) delete turnErrorBySession[sessionId];
      const unreadBySession = hadUnread ? { ...s.unreadBySession } : s.unreadBySession;
      if (hadUnread) delete unreadBySession[sessionId];
      return {
        ...(clearActive ? { activeSessionId: null } : {}),
        ...(hadError ? { turnErrorBySession } : {}),
        ...(hadUnread ? { unreadBySession } : {}),
      };
    });
  }, []);

  const closeSessionTabsFromStream = useCallback(
    (sessionIds: string[]) => {
      const unique = Array.from(new Set(sessionIds));
      if (unique.length === 0) return;
      // Pass 1: close openTabs entries first so split-group roots dissolve cleanly
      // before any split-only member is handled (avoids removeFromSplit reopening a root).
      const initialOpen = new Set(useSessionStore.getState().openTabs);
      const remaining: string[] = [];
      for (const id of unique) {
        if (initialOpen.has(id)) {
          useSessionStore.getState().closeTab(id);
        } else {
          remaining.push(id);
        }
      }
      // Pass 2: remove any remaining split-only members.
      const cleared: string[] = [];
      for (const id of remaining) {
        const st = useSessionStore.getState();
        if (Object.values(st.splitGroupsBySession).some((members) => members.includes(id))) {
          void st.removeFromSplit(id);
        } else {
          cleared.push(id);
        }
      }
      // Pass 3: clear leftover active/error/unread state in one atomic update.
      if (cleared.length > 0) {
        const clearedSet = new Set(cleared);
        useSessionStore.setState((s) => {
          let turnErrorBySession = s.turnErrorBySession;
          let unreadBySession = s.unreadBySession;
          let hadError = false;
          let hadUnread = false;
          for (const id of cleared) {
            if (s.turnErrorBySession[id]) {
              if (!hadError) {
                turnErrorBySession = { ...s.turnErrorBySession };
                hadError = true;
              }
              delete turnErrorBySession[id];
            }
            if (s.unreadBySession[id]) {
              if (!hadUnread) {
                unreadBySession = { ...s.unreadBySession };
                hadUnread = true;
              }
              delete unreadBySession[id];
            }
          }
          const clearActive = s.activeSessionId != null && clearedSet.has(s.activeSessionId);
          if (!hadError && !hadUnread && !clearActive) return {};
          return {
            ...(clearActive ? { activeSessionId: null } : {}),
            ...(hadError ? { turnErrorBySession } : {}),
            ...(hadUnread ? { unreadBySession } : {}),
          };
        });
      }
    },
    [],
  );

  // Close a project card in the stream view: close every tab, split member,
  // and failed/unread indicator belonging to that project without archiving or
  // deleting the project itself.
  const closeProjectFromStream = useCallback(
    (projectId: string, inProgress: Session[]) => {
      const st = useSessionStore.getState();
      const ids = new Set<string>();
      for (const s of inProgress) ids.add(s.id);
      for (const id of st.openTabs) {
        if (sessionById.get(id)?.projectId === projectId) ids.add(id);
        const members = st.splitGroupsBySession[id];
        if (members) {
          for (const m of members) {
            if (sessionById.get(m)?.projectId === projectId) ids.add(m);
          }
        }
      }
      if (st.activeSessionId && sessionById.get(st.activeSessionId)?.projectId === projectId) {
        ids.add(st.activeSessionId);
      }
      for (const [sid, hasErr] of Object.entries(st.turnErrorBySession)) {
        if (hasErr && sessionById.get(sid)?.projectId === projectId) ids.add(sid);
      }
      for (const [sid, count] of Object.entries(st.unreadBySession)) {
        if (count > 0 && sessionById.get(sid)?.projectId === projectId) ids.add(sid);
      }
      closeSessionTabsFromStream(Array.from(ids));
    },
    [sessionById, closeSessionTabsFromStream],
  );

  // Visual top-to-bottom order of open/dismissible vertical tabs in the current view.
  const visibleTabIds = useMemo(
    () =>
      activeSections.flatMap((sec) =>
        sec.inProgress.filter((s) => isClosable(s)).map((s) => s.id),
      ),
    [activeSections, isClosable],
  );

  const ctxTabMeta = useMemo(() => {
    if (!ctxMenu?.isTab || !isClosable(ctxMenu.session)) return null;
    const targetId = ctxMenu.session.id;
    const targetProjectId = ctxMenu.session.projectId;
    const idx = visibleTabIds.indexOf(targetId);
    const otherIds = visibleTabIds.filter((id) => id !== targetId);
    const aboveIds = idx > 0 ? visibleTabIds.slice(0, idx) : [];
    const belowIds = idx >= 0 && idx < visibleTabIds.length - 1 ? visibleTabIds.slice(idx + 1) : [];
    const sameProjectIds = visibleTabIds.filter((id) => sessionById.get(id)?.projectId === targetProjectId);
    const otherProjectIds = visibleTabIds.filter((id) => sessionById.get(id)?.projectId !== targetProjectId);
    return {
      total: visibleTabIds.length,
      otherIds,
      aboveIds,
      belowIds,
      sameProjectIds,
      otherProjectIds,
    };
  }, [ctxMenu, isClosable, visibleTabIds, sessionById]);

  const isCtxWorking = ctxMenu ? statusOf(ctxMenu.session, statusSignals).kind === "working" : false;

  // ── Shared card renderer inside project sections.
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
          showProjectIdentity={false}
          canCloseTab={isClosable(s)}
          status={status}
          now={nowTick}
          active={s.id === activeSessionId}
          pinned={opts.pinned}
          worktreeBranch={wt?.branch || null}
          worktreeUnmerged={unmerged}
          localBranch={localBranchOf(s)}
          onSelect={() => void openSession(s.id)}
          onCloseTab={() => closeSessionFromStream(s.id)}
          onContext={(x, y) => setCtxMenu({ session: s, x, y, isTab: true })}
          registerNode={registerNode}
        />
      );
    },
    // statusSignals fields are read inside; they're all store slices this
    // component subscribes to already, so the callback refreshes with them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectById, projectColors, isClosable, nowTick, activeSessionId, runningBySession, runningTurnStartedAt,
      orchRunningAt, pendingQuestionBySession, turnErrorBySession, unreadBySession, worktreeOf,
      localBranchOf, openSession, closeSessionFromStream, registerNode],
  );

  const { effective: effectiveTheme } = useTheme();
  const toggleTheme = () => {
    const next = effectiveTheme === "dark" ? "light" : "dark";
    void api.theme.set({ theme: next }).then((s) => {
      applyThemeClass(s.effective);
    });
  };

  const menuItemClass = cn(
    "flex w-full items-center gap-2 px-3 py-1.5 text-left [font-size:var(--rp-fs-sm)] outline-none select-none",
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
                "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 text-left [font-size:var(--rp-fs-sm)] transition-colors",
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
                  <span className="shrink-0 [font-size:var(--rp-fs-xs)] text-content-subtle">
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
                    <div className="px-3 py-1 [font-size:var(--rp-fs-xxs)] uppercase tracking-wide text-content-subtle">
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

      {/* Scheme A: active focus cards on top (with collapsible footer history
          drawer) + dormant projects collapsed to compact single rows below. */}
      <div className="min-h-0 flex-1 overflow-y-auto pb-2">
        {projectSections.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-2 py-8 text-center text-content-subtle [font-size:var(--rp-fs-sm)]">
            <span>
              {scope != null && allStreamPool.length > 0
                ? t("layout.stream.emptyInScope")
                : t("layout.stream.empty")}
            </span>
            {scopedProjectId != null && (
              <button
                type="button"
                onClick={() => void startSession(scopedProjectId)}
                className="inline-flex items-center gap-1 rounded-md bg-accent/10 px-2.5 py-1 [font-size:var(--rp-fs-sm)] font-medium text-accent transition-colors hover:bg-accent/15"
              >
                <IconPlus size={12} />
                {t("layout.newSessionHere")}
              </button>
            )}
            {scope != null && allStreamPool.length > 0 && (
              <button
                type="button"
                onClick={() => setScope(null)}
                className="rounded-md bg-surface-muted px-2.5 py-1 [font-size:var(--rp-fs-sm)] font-medium text-accent transition-colors hover:bg-surface-hover"
              >
                {t("layout.stream.showAllOpen", { n: allStreamPool.length })}
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3 pt-0.5">
            {activeSections.length > 0 ? (
              <div className="space-y-2.5">
                {activeSections.map(({ projectId, project, inProgress, completed }) => {
                  const collapsed = !!streamCollapsedProjects[projectId];
                  const projectName = project?.name ?? "?";
                  const projectColor = project ? projectDisplayColor(project, projectColors) : "#71717a";
                  const colorTriplet = hexToTriplet(projectColor);
                  const headerTint = colorTriplet
                    ? `linear-gradient(90deg, rgb(${colorTriplet} / 0.13) 0%, rgb(${colorTriplet} / 0.03) 42%, transparent 78%)`
                    : undefined;
                  const hasMoreHistory = !!sessionsHasMoreByProject[projectId];
                  const hasHistory = completed.length > 0 || hasMoreHistory;
                  const histOpen = !!historyDrawerOpenById[projectId];
                  const historyCountLabel = `${completed.length}${hasMoreHistory ? "+" : ""}`;

                  // Surface highest-priority status dot on the project card header
                  // so users can scan active/attention projects at a glance.
                  let headerDot: { cls: string; title: string } | null = null;
                  {
                    let rank = 0;
                    for (const s of inProgress) {
                      const st = statusOf(s, statusSignals);
                      if (st.kind === "input" && rank < 5) {
                        rank = 5;
                        headerDot = { cls: "bg-[#d97706] dark:bg-[#f59e0b]", title: t("layout.stream.statusInput") };
                      } else if (st.kind === "failed" && rank < 4) {
                        rank = 4;
                        headerDot = { cls: "bg-danger", title: t("layout.stream.statusFailed") };
                      } else if (st.kind === "working" && rank < 3) {
                        rank = 3;
                        headerDot = {
                          cls: "apple-live-dot bg-[#0369a1] dark:bg-[#38bdf8]",
                          title: t("layout.stream.statusWorking", { dur: "" }).trim(),
                        };
                      } else if (st.kind === "background" && rank < 2) {
                        rank = 2;
                        headerDot = {
                          cls: "bg-warning/80",
                          title: t("layout.stream.statusBackground"),
                        };
                      } else if (st.kind === "done" && rank < 1) {
                        rank = 1;
                        headerDot = { cls: "bg-success", title: t("layout.stream.statusDone") };
                      }
                    }
                  }

                  return (
                    <section
                      key={projectId}
                      className="flex min-w-0 flex-col overflow-hidden rounded-[10px] border border-edge/75 bg-surface-card shadow-[0_1px_3px_rgb(15_23_42/0.05)] dark:bg-surface-card-well dark:shadow-[0_2px_8px_rgb(0_0_0/0.22)]"
                    >
                      <div
                        className={cn(
                          "group flex items-center gap-1.5 bg-surface-card-header px-2 py-1.5 [font-size:var(--rp-fs-sm)] transition-colors",
                          !collapsed && "border-b border-edge/65",
                        )}
                        style={headerTint ? { backgroundImage: headerTint } : undefined}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setProjectCtxMenu({
                            projectId,
                            inProgress,
                            x: e.clientX,
                            y: e.clientY,
                          });
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => toggleStreamProjectCollapsed(projectId)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                          title={collapsed ? t("layout.expand") : t("layout.collapse")}
                          aria-expanded={!collapsed}
                        >
                          <IconChevronRight
                            size={11}
                            className={cn("shrink-0 text-content-subtle/75 transition-transform", !collapsed && "rotate-90")}
                          />
                          <span
                            className="h-[7px] w-[7px] shrink-0 rounded-full"
                            style={{ backgroundColor: projectColor }}
                            aria-hidden
                          />
                          <span className="min-w-0 flex-1 truncate [font-size:var(--rp-fs-sm)] font-semibold text-content">
                            {projectName}
                          </span>
                        </button>

                        {headerDot && (
                          <span
                            className={cn("h-[7px] w-[7px] shrink-0 rounded-full", headerDot.cls)}
                            title={headerDot.title}
                          />
                        )}

                        {hasHistory && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (collapsed) setStreamProjectCollapsed(projectId, false);
                              toggleHistoryDrawer(projectId);
                            }}
                            aria-expanded={histOpen && !collapsed}
                            title={t("layout.stream.historyDrawer", { n: historyCountLabel })}
                            className={cn(
                              "inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 [font-size:var(--rp-fs-xs)] tabular-nums transition-colors",
                              histOpen && !collapsed
                                ? "bg-surface-hover/85 text-content"
                                : "text-content-subtle hover:bg-surface-hover/75 hover:text-content",
                            )}
                          >
                            <IconClock size={11} className="shrink-0 opacity-85" />
                            <span>{historyCountLabel}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (collapsed) setStreamProjectCollapsed(projectId, false);
                            void startSession(projectId);
                          }}
                          className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-content-subtle opacity-70 transition-all hover:bg-surface-hover hover:text-accent hover:opacity-100 group-hover:opacity-100"
                          title={t("layout.newSessionHere")}
                          aria-label={t("layout.newSessionHere")}
                        >
                          <IconPlus size={12} />
                        </button>

                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            closeProjectFromStream(projectId, inProgress);
                          }}
                          className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-content-subtle opacity-0 transition-all hover:bg-surface-hover hover:text-danger hover:opacity-100 focus-visible:opacity-100 group-hover:opacity-100"
                          title={t("layout.stream.closeProjectTitle")}
                          aria-label={t("layout.stream.closeProject")}
                        >
                          <IconX size={12} />
                        </button>
                      </div>

                      {!collapsed && (
                        <>
                          <ul className="space-y-0.5 p-1">
                            {inProgress.map((s) => renderCard(s, { pinned: s.pinnedAt != null }))}
                          </ul>

                          {hasHistory && histOpen && (
                            <div className="border-t border-dashed border-edge/60 bg-surface-muted/70 px-1.5 py-1.5">
                              <div className="flex items-center justify-between px-1.5 pb-1 [font-size:var(--rp-fs-xxs)] text-content-subtle">
                                <span>{t("layout.stream.historyDrawer", { n: historyCountLabel })}</span>
                              </div>
                              <ul className="space-y-0.5">
                                {completed.map((s) => (
                                  <HistorySessionRow
                                    key={s.id}
                                    session={s}
                                    onSelect={() => void openSession(s.id)}
                                    onContext={(x, y) => setCtxMenu({ session: s, x, y, isTab: false })}
                                  />
                                ))}
                              </ul>
                              {hasMoreHistory && (
                                <button
                                  type="button"
                                  onClick={() => void loadMoreSessions(projectId)}
                                  className="mt-0.5 w-full rounded-md py-1 text-center [font-size:var(--rp-fs-xs)] text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-accent"
                                >
                                  {t("layout.loadMore")}
                                </button>
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </section>
                  );
                })}
              </div>
            ) : (
              <div className="px-3 py-5 text-center [font-size:var(--rp-fs-sm)] text-content-subtle">
                {t("layout.stream.emptyInProgress")}
              </div>
            )}

            {dormantSections.length > 0 && (
              <div className="border-t border-edge/40 pt-1.5">
                {scopedProjectId == null && (
                  <button
                    type="button"
                    onClick={() => setDormantSectionOpen((prev) => !prev)}
                    aria-expanded={dormantSectionOpen}
                    className="flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left [font-size:var(--rp-fs-xs)] text-content-subtle transition-colors hover:bg-surface-hover/50 hover:text-content"
                  >
                    <IconChevronRight
                      size={11}
                      className={cn("shrink-0 opacity-75 transition-transform", dormantSectionOpen && "rotate-90")}
                    />
                    <span className="min-w-0 flex-1 truncate">{t("layout.stream.otherProjects")}</span>
                    <span className="shrink-0 [font-size:var(--rp-fs-xxs)] tabular-nums opacity-75">{dormantSections.length}</span>
                  </button>
                )}

                {(dormantSectionOpen || scopedProjectId != null) && (
                  <div className="mt-0.5 space-y-0.5">
                    {dormantSections.map(({ projectId, project, completed }) => {
                      const projectName = project?.name ?? "?";
                      const projectColor = project ? projectDisplayColor(project, projectColors) : "#71717a";
                      const hasMoreHistory = !!sessionsHasMoreByProject[projectId];
                      const historyCountLabel = `${completed.length}${hasMoreHistory ? "+" : ""}`;
                      const expanded =
                        dormantExpandedById[projectId] ?? (scopedProjectId === projectId);

                      return (
                        <div key={projectId} className="min-w-0">
                          <div className="group flex items-center gap-1.5 rounded-md px-1.5 py-1 [font-size:var(--rp-fs-sm)] transition-colors hover:bg-surface-hover/50">
                            <button
                              type="button"
                              onClick={() => toggleDormantExpanded(projectId)}
                              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                              aria-expanded={expanded}
                              title={expanded ? t("layout.collapse") : t("layout.expand")}
                            >
                              <IconChevronRight
                                size={11}
                                className={cn("shrink-0 text-content-subtle/75 transition-transform", expanded && "rotate-90")}
                              />
                              <span
                                className="h-2 w-2 shrink-0 rounded-full opacity-75"
                                style={{ backgroundColor: projectColor }}
                                aria-hidden
                              />
                              <span className="min-w-0 flex-1 truncate [font-size:var(--rp-fs-sm)] font-medium text-content-muted group-hover:text-content">
                                {projectName}
                              </span>
                              {completed.length > 0 && (
                                <span className="shrink-0 [font-size:var(--rp-fs-xxs)] tabular-nums text-content-subtle">
                                  {t("layout.stream.historyCountShort", { n: historyCountLabel })}
                                </span>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void startSession(projectId);
                              }}
                              className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded text-content-subtle opacity-0 transition-opacity hover:bg-surface-hover hover:text-accent group-hover:opacity-100"
                              title={t("layout.newSessionHere")}
                              aria-label={t("layout.newSessionHere")}
                            >
                              <IconPlus size={12} />
                            </button>
                          </div>

                          {expanded && (
                            <div className="ml-[9px] border-l-[1.5px] border-edge/50 pl-2 pt-0.5">
                              {completed.length === 0 ? (
                                <div className="py-1.5 pl-1.5 [font-size:var(--rp-fs-xs)] text-content-subtle">
                                  {t("layout.stream.emptyCompleted")}
                                </div>
                              ) : (
                                <>
                                  <ul className="space-y-0.5">
                                    {completed.map((s) => (
                                      <HistorySessionRow
                                        key={s.id}
                                        session={s}
                                        onSelect={() => void openSession(s.id)}
                                        onContext={(x, y) => setCtxMenu({ session: s, x, y, isTab: false })}
                                      />
                                    ))}
                                  </ul>
                                  {hasMoreHistory && (
                                    <button
                                      type="button"
                                      onClick={() => void loadMoreSessions(projectId)}
                                      className="mt-0.5 w-full rounded-md py-1 text-center [font-size:var(--rp-fs-xs)] text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-accent"
                                    >
                                      {t("layout.loadMore")}
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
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
        activeSessionId={activeSessionId}
        onReferenceInCurrent={(s) => {
          setCtxMenu(null);
          useSessionStore.getState().enqueueChatSessionRef({
            sessionId: s.id,
            title: s.title,
            providerId: s.providerId,
            projectId: s.projectId,
          });
        }}
        onReferenceInNew={(s) => {
          setCtxMenu(null);
          void (async () => {
            await startSession(s.projectId);
            useSessionStore.getState().enqueueChatSessionRef({
              sessionId: s.id,
              title: s.title,
              providerId: s.providerId,
              projectId: s.projectId,
            });
          })();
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
        onCloseTab={ctxTabMeta ? (s) => { setCtxMenu(null); closeSessionFromStream(s.id); } : undefined}
        onCloseOtherTabs={ctxTabMeta ? () => { const ids = ctxTabMeta.otherIds; setCtxMenu(null); closeSessionTabsFromStream(ids); } : undefined}
        canCloseOtherTabs={ctxTabMeta ? ctxTabMeta.otherIds.length > 0 : false}
        onCloseTabsAbove={ctxTabMeta ? () => { const ids = ctxTabMeta.aboveIds; setCtxMenu(null); closeSessionTabsFromStream(ids); } : undefined}
        canCloseTabsAbove={ctxTabMeta ? ctxTabMeta.aboveIds.length > 0 : false}
        onCloseTabsBelow={ctxTabMeta ? () => { const ids = ctxTabMeta.belowIds; setCtxMenu(null); closeSessionTabsFromStream(ids); } : undefined}
        canCloseTabsBelow={ctxTabMeta ? ctxTabMeta.belowIds.length > 0 : false}
        onCloseAllTabs={ctxTabMeta ? () => { const ids = visibleTabIds; setCtxMenu(null); closeSessionTabsFromStream(ids); } : undefined}
        canCloseAllTabs={ctxTabMeta ? ctxTabMeta.total > 0 : false}
        onCloseProjectTabs={
          ctxTabMeta && ctxTabMeta.sameProjectIds.length >= 2
            ? () => { const ids = ctxTabMeta.sameProjectIds; setCtxMenu(null); closeSessionTabsFromStream(ids); }
            : undefined
        }
        onCloseOtherProjectTabs={
          ctxTabMeta && ctxTabMeta.otherProjectIds.length > 0
            ? () => { const ids = ctxTabMeta.otherProjectIds; setCtxMenu(null); closeSessionTabsFromStream(ids); }
            : undefined
        }
        onArchive={
          !isCtxWorking
            ? (s) => { setCtxMenu(null); void archiveSession(s.id, true); }
            : undefined
        }
        onDelete={
          !isCtxWorking
            ? (s) => { setCtxMenu(null); setConfirmDelete({ kind: "session", id: s.id, title: s.title }); }
            : undefined
        }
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

      {/* Project header context menu — new session or close all tabs in project. */}
      <Menu.Root
        open={!!projectCtxMenu}
        onOpenChange={(open) => { if (!open) setProjectCtxMenu(null); }}
      >
        <Menu.Portal>
          <Menu.Positioner anchor={projectCtxAnchor} side="bottom" align="start">
            <Menu.Popup
              className={cn(
                "z-50 min-w-[180px] origin-top-left rounded-md border border-edge bg-surface py-1 shadow-2xl",
                "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                "transition-[transform,opacity] duration-100",
              )}
            >
              <Menu.Item
                className={menuItemClass}
                onClick={() => {
                  const target = projectCtxMenu;
                  setProjectCtxMenu(null);
                  if (!target) return;
                  if (streamCollapsedProjects[target.projectId]) {
                    setStreamProjectCollapsed(target.projectId, false);
                  }
                  void startSession(target.projectId);
                }}
              >
                <IconPlus size={14} className="shrink-0" />
                {t("layout.newSessionHere")}
              </Menu.Item>
              <Menu.Separator className="my-1 h-px bg-edge" />
              <Menu.Item
                className={cn(menuItemClass, "hover:text-danger data-[highlighted]:text-danger")}
                onClick={() => {
                  const target = projectCtxMenu;
                  setProjectCtxMenu(null);
                  if (!target) return;
                  closeProjectFromStream(target.projectId, target.inProgress);
                }}
              >
                <IconX size={14} className="shrink-0" />
                {t("layout.stream.closeProject")}
              </Menu.Item>
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>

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
          sourceProviderId={forkSessionTarget.providerId}
          sourceWorktreePath={forkSessionTarget.worktreePath}
        />
      )}
    </div>
  );
}

export const StreamSidebar = memo(StreamSidebarBase);

/* ── One rich card (3 lines: project identity+status / title / branch+provider) ── */

function StreamCard({
  session, projectName, projectColor, showProjectIdentity = true, canCloseTab = true, status, now, active, pinned,
  worktreeBranch, worktreeUnmerged, localBranch, onSelect,
  onCloseTab, onContext, registerNode,
}: {
  session: Session;
  projectName: string;
  projectColor: string;
  /** False when the enclosing project section header (or single-project scope)
   *  already displays the project identity — collapses the card to 2 lines. */
  showProjectIdentity?: boolean;
  canCloseTab?: boolean;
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
  onCloseTab: () => void;
  onContext: (x: number, y: number) => void;
  registerNode: (id: string, el: HTMLLIElement | null) => void;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  // True while this card is the active HTML5 drag source (split-view drag).
  const [dragging, setDragging] = useState(false);
  const showCloseButton = hovered && canCloseTab;
  const { Icon: ProviderIcon, color: providerColor, label: providerLabel, dot: providerDot } =
    getProviderIcon(session.providerId);

  const isIdle = status.kind === "time";

  // 定时任务(v2):任务会话时钟 + 发起者徽标。automations 用渲染期快照 ——
  // automation.event 会驱动列表重渲染,徽标计数随之更新(行本身已有订阅链)。
  const automations = useSessionStore.getState().automations;
  const openSchedPanel = useSessionStore.getState().openSchedPanel;
  const isTask = session.kind === "automation";
  const parentTaskCount = !isTask
    ? automations.filter((a) => a.parentSessionId === session.id && !a.deletedAt).length
    : 0;

  const leftStatusIcon = (() => {
    if (status.kind === "working") {
      return (
        <span
          className="flex h-4 w-4 shrink-0 items-center justify-center text-[#0369a1] dark:text-[#38bdf8]"
          title={t("layout.stream.statusWorking", { dur: formatRunningDuration(now - status.startedAt) })}
        >
          <IconLoader2 size={13} className="animate-spin" />
        </span>
      );
    }
    if (status.kind === "input") {
      return (
        <span
          className="flex h-4 w-4 shrink-0 items-center justify-center text-[#b45309] dark:text-[#fbbf24]"
          title={t("layout.stream.statusInput")}
        >
          <IconAlertCircle size={13} />
        </span>
      );
    }
    if (status.kind === "failed") {
      return (
        <span
          className="flex h-4 w-4 shrink-0 items-center justify-center text-danger"
          title={t("layout.stream.statusFailed")}
        >
          <IconAlertCircle size={13} />
        </span>
      );
    }
    if (status.kind === "done") {
      return (
        <span
          className="flex h-4 w-4 shrink-0 items-center justify-center text-success"
          title={t("layout.stream.statusDone")}
        >
          <IconCheck size={13} />
        </span>
      );
    }
    if (status.kind === "background") {
      return (
        <span
          className="flex h-4 w-4 shrink-0 items-center justify-center"
          title={t("layout.stream.statusBackground")}
        >
          <span className="h-[7px] w-[7px] rounded-full bg-warning/85" />
        </span>
      );
    }
    return (
      <span className="flex h-4 w-4 shrink-0 items-center justify-center" aria-hidden>
        <span className="h-[7px] w-[7px] rounded-full border-[1.5px] border-content-subtle/60" />
      </span>
    );
  })();

  const statusChip = (() => {
    if (status.kind === "working") {
      const dur = formatRunningDuration(now - status.startedAt);
      return (
        <span
          className="inline-flex items-center rounded-[5px] bg-accent/15 px-1.5 py-[2px] font-mono [font-size:var(--rp-fs-xs)] font-semibold leading-none tabular-nums text-accent-strong"
          title={t("layout.stream.statusWorking", { dur })}
        >
          {dur}
        </span>
      );
    }
    if (status.kind === "background") {
      return (
        <span className="inline-flex items-center rounded-[5px] bg-warning/15 px-1.5 py-[2px] [font-size:var(--rp-fs-xs)] font-semibold leading-none text-warning">
          {t("layout.stream.statusBackground")}
        </span>
      );
    }
    if (status.kind === "input") {
      return (
        <span className="inline-flex items-center rounded-[5px] bg-warning/15 px-1.5 py-[2px] [font-size:var(--rp-fs-xs)] font-semibold leading-none text-[#b45309] dark:text-[#fbbf24]">
          {t("layout.stream.statusInput")}
        </span>
      );
    }
    if (status.kind === "failed") {
      return (
        <span className="inline-flex items-center rounded-[5px] bg-danger/15 px-1.5 py-[2px] [font-size:var(--rp-fs-xs)] font-semibold leading-none text-danger">
          {t("layout.stream.statusFailed")}
        </span>
      );
    }
    if (status.kind === "done") {
      return (
        <span className="inline-flex items-center rounded-[5px] bg-success/15 px-1.5 py-[2px] [font-size:var(--rp-fs-xs)] font-semibold leading-none text-success">
          {t("layout.stream.statusDone")}
        </span>
      );
    }
    return (
      <span className="[font-size:var(--rp-fs-xs)] tabular-nums text-content-subtle/85">
        {formatRelativeTime(session.updatedAt)}
      </span>
    );
  })();

  const rightSlot = (
    <span className="flex shrink-0 items-center justify-end">
      {!showCloseButton && statusChip}
      {showCloseButton && (
        <HoverIconButton
          onClick={onCloseTab}
          title={t("layout.closeTab")}
          className="opacity-100 hover:bg-accent/15 hover:text-accent-strong"
        >
          <IconX size={12} />
        </HoverIconButton>
      )}
    </span>
  );

  // Unused props kept on signature for compatibility with callers
  void projectName;
  void projectColor;
  void showProjectIdentity;
  void localBranch;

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
      onClick={onSelect}
      onMouseEnter={() => {
        setHovered(true);
        void useSessionStore.getState().prefetchSessionMessages(session.id);
      }}
      onMouseLeave={() => setHovered(false)}
      onContextMenu={(e) => {
        e.preventDefault();
        onContext(e.clientX, e.clientY);
      }}
      title={`${session.title}\n${formatFullTime(session.updatedAt)}`}
      className={cn(
        "sk-session-card group relative flex cursor-pointer items-center gap-2 rounded-[7px] px-2.5 py-[6px] transition-colors",
        active
          ? "sk-session-card-active bg-surface text-content shadow-[0_1px_2px_rgb(15_23_42/0.07)] ring-1 ring-inset ring-edge/50 dark:bg-surface-card-item/85 dark:shadow-[0_1px_3px_rgb(0_0_0/0.22)] dark:ring-white/[0.06]"
          : "hover:bg-surface-hover/55",
        dragging && "opacity-40",
      )}
    >
      {active && (
        <span className="sk-session-active-bar absolute bottom-[7px] left-[3px] top-[7px] w-[2px] rounded-full bg-accent/90" />
      )}

      {leftStatusIcon}

      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <div className="flex min-h-[17px] min-w-0 items-center gap-1">
          {session.kind === "automation" && (
            <IconClock size={11} className="shrink-0 text-accent" aria-label={t("layout.automation")} />
          )}
          {session.kind === "terminal" && (
            <IconTerminal size={11} className="shrink-0 text-accent" aria-label={t("layout.terminalSession")} />
          )}
          <span
            className={cn(
              "min-w-0 flex-1 truncate [font-size:var(--rp-fs-md)] leading-[1.35]",
              active
                ? "font-semibold text-content"
                : !isIdle
                  ? "font-medium text-content"
                  : "font-normal text-content-muted group-hover:text-content",
            )}
          >
            {session.title}
          </span>
          {pinned && (
            <IconPinnedFilled size={10} className="shrink-0 text-accent/75" aria-label={t("layout.pinned")} />
          )}
          {parentTaskCount > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openSchedPanel(session.id);
              }}
              className="flex shrink-0 items-center gap-0.5 rounded border border-accent/55 px-1 [font-size:var(--rp-fs-xxs)] font-bold leading-[1.5] text-accent hover:bg-accent/10"
              title={t("automation.parentBadge", { n: parentTaskCount })}
            >
              <IconClock size={9} />
              {parentTaskCount}
            </button>
          )}
        </div>

        <div className="flex min-h-[15px] min-w-0 items-center gap-1.5 [font-size:var(--rp-fs-xs)] text-content-subtle">
          <span className="flex shrink-0 items-center" title={providerLabel || undefined}>
            <ProviderIcon size={11} className={cn("shrink-0", providerColor)} />
          </span>
          {session.worktreePath ? (
            <span className="flex min-w-0 items-center gap-1 text-accent-strong">
              <IconGitFork size={10} className="shrink-0" />
              <span className="min-w-0 truncate font-mono [font-size:var(--rp-fs-xxs)]" title={session.worktreePath}>
                {worktreeBranch || session.worktreePath.split(/[/\\/]/).pop()}
              </span>
              {worktreeUnmerged && (
                <span
                  className="flex shrink-0 items-center gap-1 [font-size:var(--rp-fs-xxs)] text-[#b45309] dark:text-[#fbbf24]"
                  title={t("layout.stream.unmerged")}
                >
                  <span className="h-[5px] w-[5px] rounded-full bg-[#d97706] dark:bg-[#f59e0b]" aria-hidden />
                  {t("layout.stream.unmerged")}
                </span>
              )}
            </span>
          ) : (
            providerLabel && <span className="min-w-0 truncate">{providerLabel}</span>
          )}
        </div>
      </div>

      {rightSlot}
    </li>
  );
}

/** Compact single-line history row inside Scheme A's collapsed project drawer. */
function HistorySessionRow({
  session,
  onSelect,
  onContext,
}: {
  session: Session;
  onSelect: () => void;
  onContext: (x: number, y: number) => void;
}) {
  const { t } = useI18n();
  const { Icon: ProviderIcon, color: providerColor, label: providerLabel, dot: providerDot } =
    getProviderIcon(session.providerId);

  return (
    <li
      draggable
      onDragStart={(e) => beginSessionDrag(e, session, providerDot)}
      onClick={onSelect}
      onMouseEnter={() => {
        void useSessionStore.getState().prefetchSessionMessages(session.id);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onContext(e.clientX, e.clientY);
      }}
      title={`${session.title}\n${formatFullTime(session.updatedAt)}`}
      className="flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 [font-size:var(--rp-fs-sm)] text-content-muted transition-colors hover:bg-surface-hover/80 hover:text-content"
    >
      <span className="flex shrink-0 items-center" title={providerLabel || undefined}>
        <ProviderIcon size={11} className={cn("shrink-0", providerColor)} />
      </span>
      {session.pinnedAt != null && (
        <IconPinnedFilled size={9} className="shrink-0 text-accent/70" aria-label={t("layout.pinned")} />
      )}
      <span className="min-w-0 flex-1 truncate">{session.title}</span>
      <span className="shrink-0 [font-size:var(--rp-fs-xxs)] tabular-nums text-content-subtle">
        {formatRelativeTime(session.updatedAt)}
      </span>
    </li>
  );
}
