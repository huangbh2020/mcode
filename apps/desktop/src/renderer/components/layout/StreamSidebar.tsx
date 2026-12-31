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
  IconBolt,
  IconInbox,
  IconListTree,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconDots,
  IconFolder,
  IconFolderPlus,
  IconGitFork,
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
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { formatRelativeTime, formatFullTime } from "@renderer/lib/time.js";
import { normWorktreeKey, worktreeDisplayName } from "@renderer/lib/worktree.js";
import { useTheme, applyThemeClass } from "@renderer/lib/theme.js";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import { api } from "@renderer/lib/api.js";
import { BotsSidebarSection } from "@renderer/components/bots/BotsSidebarSection.js";
import { useCursorAnchor } from "@renderer/hooks/useCursorAnchor.js";
import { useSessionStore, orchRunningAnchors, selectBackgroundActiveSig } from "@renderer/stores/sessionStore.js";
import { WorktreeMergeBackDialog, WorktreeRemoveDialog } from "@renderer/components/chat/WorktreeMergeBack.js";
import { ProjectManageMenuPopup, type ManageMenuState } from "./ProjectManageMenu.js";
import { MobileConnectButton } from "./MobileConnectDialog.js";
import { ArchivedDialogButton } from "./ArchivedDialogButton.js";
import { SchedCenterButton } from "@renderer/components/automation/SchedCenterButton.js";
import { HoverIconButton, RenameDialog, SessionContextMenu } from "./SidebarShared.js";
import { ForkSessionDialog } from "@renderer/components/chat/ForkSessionDialog.js";
import { beginSessionDrag } from "@renderer/lib/sessionDrag.js";
import { ProjectAvatar } from "./ProjectAvatar.js";
import type { Project, Session } from "@contracts/session";
import type { GitWorktreeInfo } from "@contracts/ipc";
import type { ApprovalRequestEvent, PlanApprovalRequestEvent } from "@contracts/runtime";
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
  // Primitive count selector (Zustand stability rule): surfaces pending
  // approvals right on the 动态 tab even while the user is in the 项目 tree.
  const pendingApprovalCount = useSessionStore((s) => {
    const ids = new Set<string>();
    for (const ap of s.pendingApprovals) ids.add(ap.sessionId);
    for (const sid of Object.keys(s.pendingPlanApprovalBySession)) ids.add(sid);
    for (const sid of Object.keys(s.pendingQuestionBySession)) ids.add(sid);
    return ids.size;
  });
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
          {pendingApprovalCount > 0 ? (
            <span
              className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-[#d97706] px-1.5 [font-size:var(--rp-fs-xxs)] font-bold leading-[1.5] tabular-nums text-white dark:bg-[#f59e0b] dark:text-[#111318]"
              title={t("layout.stream.summaryApproval", { n: pendingApprovalCount })}
            >
              <IconBolt size={9} className="shrink-0" />
              {pendingApprovalCount}
            </span>
          ) : (
            openTabCount > 0 && (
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
            )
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
  | { kind: "input"; reason: "tool" | "plan" | "question"; detail?: string }
  | { kind: "failed" }
  | { kind: "done" }
  | { kind: "time" };

interface StreamStatusSignals {
  runningBySession: Record<string, boolean>;
  runningTurnStartedAt: Record<string, number>;
  /** 编排运行中(画布流)的会话 → loading 起始锚点。与普通回合运行同款
   *  "working" 展示(sky + 走字时长)。 */
  orchRunningAt: Record<string, number>;
  pendingApprovalBySession: Map<string, ApprovalRequestEvent>;
  pendingPlanApprovalBySession: Record<string, PlanApprovalRequestEvent>;
  pendingQuestionBySession: Record<string, unknown>;
  turnErrorBySession: Record<string, boolean>;
  unreadBySession: Record<string, number>;
  /** 回合已结束但仍有后台任务/服务在跑(provider 中立名单)。
   *  字符串签名 "<bash><sub>"(backgroundActivityKey),选中行再展开 Set。 */
  backgroundActive: Set<string>;
}

function formatApprovalDetail(ap: ApprovalRequestEvent): string {
  if (ap.domain) return `${ap.toolName} · ${ap.domain}`;
  if (ap.desktopApp) return `${ap.toolName} · ${ap.desktopApp}`;
  if (ap.description) {
    const trimmed = ap.description.trim().replace(/\s+/g, " ");
    if (trimmed) return `${ap.toolName} · ${trimmed}`;
  }
  return ap.toolName;
}

function statusOf(s: Session, sig: StreamStatusSignals): StreamStatus {
  // Pending approvals / plan approvals / user questions take highest priority
  // — even while the turn is technically "running", the agent is blocked waiting
  // for human input.
  const toolApproval = sig.pendingApprovalBySession.get(s.id);
  if (toolApproval) {
    return { kind: "input", reason: "tool", detail: formatApprovalDetail(toolApproval) };
  }
  if (sig.pendingPlanApprovalBySession[s.id] != null) {
    return { kind: "input", reason: "plan" };
  }
  if (sig.pendingQuestionBySession[s.id] != null) {
    return { kind: "input", reason: "question" };
  }
  if (sig.runningBySession[s.id]) {
    return { kind: "working", startedAt: sig.runningTurnStartedAt[s.id] ?? Date.now() };
  }
  if (sig.orchRunningAt[s.id] != null) {
    return { kind: "working", startedAt: sig.orchRunningAt[s.id] };
  }
  if (sig.backgroundActive.has(s.id)) {
    return { kind: "background" };
  }
  if (sig.turnErrorBySession[s.id]) return { kind: "failed" };
  if ((sig.unreadBySession[s.id] ?? 0) > 0) return { kind: "done" };
  return { kind: "time" };
}

/** "进行中" = 当前被打开的会话（或未被手动关闭且仍在后台运行/待处理中的会话）；未打开的历史会话归入历史抽屉。 */
function isInProgressSession(
  s: Session,
  st: StreamStatus,
  openSet: Set<string>,
  dismissed: Record<string, true>,
): boolean {
  if (openSet.has(s.id)) return true;
  if (dismissed[s.id]) return false;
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
  const sig = useSessionStore(selectBackgroundActiveSig);
  return useMemo(() => {
    const out = new Set<string>();
    if (!sig) return out;
    const allowed = new Set(sessions.filter((x) => !runningBySession[x.id]).map((x) => x.id));
    for (const part of sig.split("|")) {
      if (!part) continue;
      const idx = part.lastIndexOf(":");
      if (idx <= 0) continue;
      const id = part.slice(0, idx);
      const key = part.slice(idx + 1);
      if (key !== "00" && allowed.has(id)) out.add(id);
    }
    return out;
  }, [sig, sessions, runningBySession]);
}

function StreamSidebarBase() {
  const { t } = useI18n();
  const projects = useSessionStore((s) => s.projects);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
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
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const pendingApprovalBySession = useMemo(() => {
    const map = new Map<string, ApprovalRequestEvent>();
    for (const ap of pendingApprovals) {
      if (!map.has(ap.sessionId)) map.set(ap.sessionId, ap);
    }
    return map;
  }, [pendingApprovals]);
  const turnErrorBySession = useSessionStore((s) => s.turnErrorBySession);
  const streamDismissedBySession = useSessionStore((s) => s.streamDismissedBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const worktreeInfoByRepo = useSessionStore((s) => s.worktreeInfoByRepo);
  const worktreeNames = useSessionStore((s) => s.worktreeNames);
  const projectColors = useSessionStore((s) => s.projectColors);
  const gitChangeVersionByRepo = useSessionStore((s) => s.gitChangeVersionByRepo);

  const loadStreamSessions = useSessionStore((s) => s.loadStreamSessions);
  const ensureWorktreeInfo = useSessionStore((s) => s.ensureWorktreeInfo);
  // Split-view aware session open (member focus / focused-slot takeover /
  // plain openTab outside split view) — same entry semantics as the tree
  // view's rows.
  const openSession = useSessionStore((s) => s.openSessionFromSidebar);
  const dismissStreamSessions = useSessionStore((s) => s.dismissStreamSessions);
  const startSession = useSessionStore((s) => s.startSession);
  const startTerminalSession = useSessionStore((s) => s.startTerminalSession);
  const [sessionsOpen, setSessionsOpen] = useState(true);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const setSessionPinned = useSessionStore((s) => s.setSessionPinned);
  const renameSession = useSessionStore((s) => s.renameSession);
  const renameWorktree = useSessionStore((s) => s.renameWorktree);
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
  const streamRecentProjectIds = useSessionStore((s) => s.streamRecentProjectIds);
  const recordStreamRecentProject = useSessionStore((s) => s.recordStreamRecentProject);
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
  // only in the right panel's「定时任务」tab; Bot contact chats & workers live
  // in the dedicated Bots contact section above instead of duplicating here.
  const isChat = (s: { kind: string }): boolean =>
    s.kind !== "automation" && s.kind !== "bot" && s.kind !== "bot-worker";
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

  // Keep open session positions stable (never jump when `updatedAt` bumps on
  // each turn), while ordering newest-created sessions first so newly created
  // sessions appear at the top.
  const sortInProgress = useCallback(
    (list: Session[]): Session[] =>
      list.slice().sort((a, b) => {
        const aPinned = a.pinnedAt != null;
        const bPinned = b.pinnedAt != null;
        if (aPinned !== bPinned) return aPinned ? -1 : 1;
        if (aPinned && bPinned && a.pinnedAt !== b.pinnedAt) {
          return (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
        }
        if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
        const aOrder = openOrderById.get(a.id) ?? -1;
        const bOrder = openOrderById.get(b.id) ?? -1;
        if (aOrder !== bOrder) return bOrder - aOrder;
        return a.id.localeCompare(b.id);
      }),
    [openOrderById],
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
      pendingApprovalBySession,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
      turnErrorBySession,
      unreadBySession,
    }),
    [
      runningBySession,
      runningTurnStartedAt,
      orchRunningAt,
      anyBackground,
      pendingApprovalBySession,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
      turnErrorBySession,
      unreadBySession,
    ],
  );

  // ── Route 1: Status-First Dispatch buckets (orthogonal to the Project Tree
  // tab). Collect all in-progress/open sessions in scope and partition them by
  // human-attention priority: urgent (approval / failed) → running (working /
  // background) → done (unseen) → idle (collapsible).
  type StatusFilter = "all" | "input" | "working" | "done" | "failed";
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [idleOpen, setIdleOpen] = useState(true);

  const inProgressSessions = useMemo(() => {
    const list: Session[] = [];
    for (const s of scopedSessions) {
      const st = statusOf(s, statusSignals);
      if (isInProgressSession(s, st, openSessionSet, streamDismissedBySession)) {
        list.push(s);
      }
    }
    return sortInProgress(list);
  }, [scopedSessions, statusSignals, openSessionSet, streamDismissedBySession, sortInProgress]);

  const statusCounts = useMemo(() => {
    let input = 0;
    let working = 0;
    let done = 0;
    let failed = 0;
    for (const s of inProgressSessions) {
      const st = statusOf(s, statusSignals);
      if (st.kind === "input") input++;
      else if (st.kind === "working" || st.kind === "background") working++;
      else if (st.kind === "done") done++;
      else if (st.kind === "failed") failed++;
    }
    return { all: inProgressSessions.length, input, working, done, failed };
  }, [inProgressSessions, statusSignals]);

  // Auto-reset an active status filter pill when that bucket empties (e.g. the
  // user just approved the last pending approval) so the view never stalls empty.
  useEffect(() => {
    if (statusFilter === "input" && statusCounts.input === 0) setStatusFilter("all");
    else if (statusFilter === "failed" && statusCounts.failed === 0) setStatusFilter("all");
  }, [statusFilter, statusCounts.input, statusCounts.failed]);

  const statusBuckets = useMemo(() => {
    const urgentInput: Session[] = [];
    const urgentFailed: Session[] = [];
    const runWorking: Session[] = [];
    const runBg: Session[] = [];
    const doneList: Session[] = [];
    const idleList: Session[] = [];

    for (const s of inProgressSessions) {
      const st = statusOf(s, statusSignals);
      if (statusFilter === "input" && st.kind !== "input") continue;
      if (statusFilter === "working" && st.kind !== "working" && st.kind !== "background") continue;
      if (statusFilter === "done" && st.kind !== "done") continue;
      if (statusFilter === "failed" && st.kind !== "failed") continue;

      if (st.kind === "input") urgentInput.push(s);
      else if (st.kind === "failed") urgentFailed.push(s);
      else if (st.kind === "working") runWorking.push(s);
      else if (st.kind === "background") runBg.push(s);
      else if (st.kind === "done") doneList.push(s);
      else idleList.push(s);
    }

    return {
      urgent: [...urgentInput, ...urgentFailed],
      running: [...runWorking, ...runBg],
      done: doneList,
      idle: idleList,
    };
  }, [inProgressSessions, statusSignals, statusFilter]);

  const totalFilteredCount =
    statusBuckets.urgent.length +
    statusBuckets.running.length +
    statusBuckets.done.length +
    statusBuckets.idle.length;

  // ── Dialogs / menus (same wiring as the tree view).
  const [ctxMenu, setCtxMenu] = useState<{ session: Session; x: number; y: number; isTab?: boolean } | null>(null);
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
  }, [setArchivedViewOpen]);

  useEffect(() => {
    if (!activeSessionId) return;
    locateActiveSession();
  }, [activeSessionId, locateActiveSession]);

  // Every card rendered in the active ("inProgress") stream list can be closed
  // or dismissed — open tabs as well as failed, done, background, working, and
  // input cards that may appear even when no longer in `openTabs`.
  const isClosable = useCallback(
    (s: Session) => {
      if (openSessionSet.has(s.id)) return true;
      const st = statusOf(s, statusSignals);
      return isInProgressSession(s, st, openSessionSet, streamDismissedBySession);
    },
    [openSessionSet, statusSignals, streamDismissedBySession],
  );

  // Close a session from the stream view (drops from openTabs or its split
  // grid, clears stale failed/unread badges, and marks it dismissed so
  // background/working/input/failed cards leave the active list cleanly).
  const closeSessionFromStream = useCallback(
    (sessionId: string) => {
      dismissStreamSessions([sessionId]);
    },
    [dismissStreamSessions],
  );

  const closeSessionTabsFromStream = useCallback(
    (sessionIds: string[]) => {
      dismissStreamSessions(sessionIds);
    },
    [dismissStreamSessions],
  );

  // Visual top-to-bottom order of open/dismissible rows in the current status-grouped view.
  const visibleTabIds = useMemo(() => {
    const ordered = [
      ...statusBuckets.urgent,
      ...statusBuckets.running,
      ...statusBuckets.done,
      ...(idleOpen ? statusBuckets.idle : []),
    ];
    return ordered.filter((s) => isClosable(s)).map((s) => s.id);
  }, [statusBuckets, idleOpen, isClosable]);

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

  // ── Route 1 Refined A card renderer (~39px 2-line: title+status / full project name+branch).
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
          canCloseTab={isClosable(s)}
          status={status}
          now={nowTick}
          active={s.id === activeSessionId}
          pinned={opts.pinned}
          worktreeBranch={wt?.branch || null}
          worktreeUnmerged={unmerged}
          onSelect={() => void openSession(s.id)}
          onCloseTab={() => closeSessionFromStream(s.id)}
          onContext={(x, y) => setCtxMenu({ session: s, x, y, isTab: true })}
          registerNode={registerNode}
        />
      );
    },
    [
      projectById,
      projectColors,
      isClosable,
      nowTick,
      activeSessionId,
      statusSignals,
      worktreeOf,
      openSession,
      closeSessionFromStream,
      registerNode,
    ],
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

  // Candidate non-archived projects for the "+ 新建" trigger under the current
  // scope (all projects, a group, a single project, or a worktree). Ordered by
  // most-recently-selected project first (`streamRecentProjectIds`, persisted
  // under `ui.streamRecentProjects`), falling back to floating the active
  // project when no selection has been recorded yet.
  const newSessionProjects = useMemo(() => {
    let list: Project[];
    if (scopedProject) {
      list = [scopedProject];
    } else if (scope?.startsWith("g:")) {
      const groupName = scope.slice(2);
      list = projects.filter((p) => !p.archived && p.group === groupName);
    } else {
      list = projects.filter((p) => !p.archived);
    }
    if (list.length <= 1) return list;
    if (streamRecentProjectIds.length > 0) {
      const rank = new Map<string, number>();
      streamRecentProjectIds.forEach((id, idx) => rank.set(id, idx));
      return list.slice().sort((a, b) => {
        const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb;
      });
    }
    if (!activeProjectId) return list;
    const active = list.find((p) => p.id === activeProjectId);
    if (!active) return list;
    return [active, ...list.filter((p) => p.id !== activeProjectId)];
  }, [projects, scope, scopedProject, activeProjectId, streamRecentProjectIds]);

  const handleNewSessionDefault = () => {
    if (scopedWorktree) {
      recordStreamRecentProject(scopedWorktree.projectId);
      void startSession(scopedWorktree.projectId, { worktreePath: scopedWorktree.path });
      return;
    }
    const target = newSessionProjects[0];
    if (target) {
      recordStreamRecentProject(target.id);
      void startSession(target.id);
    }
  };

  const handleNewTerminalDefault = () => {
    const targetProjectId = scopedWorktree?.projectId ?? newSessionProjects[0]?.id;
    void startTerminalSession(targetProjectId);
  };

  const renderNewSessionTrigger = (variant: "compact" | "empty") => {
    if (newSessionProjects.length === 0 && !scopedWorktree) return null;

    if (variant === "empty") {
      return (
        <div className="mt-1 flex items-center justify-center gap-1.5">
          <button
            type="button"
            onClick={handleNewSessionDefault}
            className="inline-flex h-[26px] items-center gap-1 rounded-[7px] border border-accent/35 bg-accent/12 px-2.5 [font-size:var(--rp-fs-xs)] font-semibold text-accent-strong transition-colors hover:bg-accent/20 dark:text-accent"
            title={scopedWorktree ? t("layout.newSessionInWorktree") : t("layout.newSession")}
          >
            <IconPlus size={12} className="shrink-0" />
            <span>{t("layout.stream.newChatShort")}</span>
          </button>
          <button
            type="button"
            onClick={handleNewTerminalDefault}
            className="inline-flex h-[26px] items-center gap-1 rounded-[7px] border border-edge bg-surface-card px-2.5 [font-size:var(--rp-fs-xs)] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            title={t("layout.stream.newTerminalShort")}
          >
            <IconTerminal size={12} className="shrink-0" />
            <span>{t("layout.stream.newTerminalShort")}</span>
          </button>
        </div>
      );
    }

    if (scopedWorktree) {
      return (
        <div className="inline-flex h-[22px] shrink-0 items-stretch overflow-hidden rounded-[6px] border border-edge bg-surface-card">
          <button
            type="button"
            onClick={handleNewSessionDefault}
            className="inline-flex items-center gap-1 px-1.5 [font-size:var(--rp-fs-xs)] font-medium text-content transition-colors hover:bg-surface-hover"
            title={t("layout.newSessionInWorktree")}
            aria-label={t("layout.newSessionInWorktree")}
          >
            <IconPlus size={11.5} className="shrink-0" />
            <span>{t("layout.stream.newSessionShort")}</span>
          </button>
          <button
            type="button"
            onClick={handleNewTerminalDefault}
            className="inline-flex items-center border-l border-edge/70 px-1 text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
            title={t("layout.stream.newTerminalShort")}
            aria-label={t("layout.stream.newTerminalShort")}
          >
            <IconTerminal size={11} className="shrink-0" />
          </button>
        </div>
      );
    }

    return (
      <div className="inline-flex h-[22px] shrink-0 items-stretch overflow-hidden rounded-[6px] border border-edge bg-surface-card">
        <button
          type="button"
          onClick={handleNewSessionDefault}
          className="inline-flex items-center gap-1 px-1.5 [font-size:var(--rp-fs-xs)] font-medium text-content transition-colors hover:bg-surface-hover"
          title={t("layout.newSession")}
          aria-label={t("layout.newSession")}
        >
          <IconPlus size={11.5} className="shrink-0" />
          <span>{t("layout.stream.newSessionShort")}</span>
        </button>
        <Menu.Root>
          <Menu.Trigger
            className="inline-flex items-center border-l border-edge/70 px-1 text-content-subtle outline-none transition-colors hover:bg-surface-hover hover:text-content data-[popup-open]:bg-surface-hover data-[popup-open]:text-content"
            title={t("layout.stream.pickProjectForNewSession")}
            aria-label={t("layout.stream.pickProjectForNewSession")}
          >
            <IconChevronDown size={11} className="shrink-0" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Positioner side="bottom" align="end" sideOffset={4} className="z-50">
              <Menu.Popup
                className={cn(
                  "max-h-80 min-w-[200px] max-w-[260px] origin-top-right overflow-y-auto rounded-xl border border-edge bg-surface p-1 shadow-xl",
                  "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
                  "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
                  "transition-[transform,opacity] duration-100",
                )}
              >
                <div className="px-2.5 py-1 [font-size:var(--rp-fs-xxs)] font-medium text-content-subtle">
                  {t("layout.stream.pickProjectForNewSession")}
                </div>
                {newSessionProjects.map((p) => (
                  <Menu.Item
                    key={p.id}
                    className={menuItemClass}
                    onClick={() => {
                      recordStreamRecentProject(p.id);
                      void startSession(p.id);
                    }}
                  >
                    <ProjectAvatar name={p.name} color={projectDisplayColor(p, projectColors)} />
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    {p.id === activeProjectId && (
                      <span className="h-[5px] w-[5px] shrink-0 rounded-full bg-accent" aria-hidden />
                    )}
                  </Menu.Item>
                ))}
                <Menu.Separator className="my-1 h-px bg-edge/70" />
                <Menu.Item
                  className={menuItemClass}
                  onClick={handleNewTerminalDefault}
                >
                  <IconTerminal size={13} className="shrink-0 text-content-subtle" />
                  <span className="min-w-0 flex-1 truncate">{t("layout.stream.newTerminalShort")}</span>
                </Menu.Item>
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      </div>
    );
  };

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

        {inProgressSessions.length > 0 && (
          <span className="shrink-0 pr-1 font-mono [font-size:var(--rp-fs-xxs)] tabular-nums text-content-subtle">
            {t("layout.stream.activeCount", { n: inProgressSessions.length })}
          </span>
        )}
      </div>

      {/* Scrollable body: symmetric BOTS section + Sessions section. */}
      <div className="min-h-0 flex-1 overflow-y-auto pb-1.5">
        <BotsSidebarSection />

        {/* Symmetric Sessions section header matching BotsSidebarSection */}
        <section className="min-w-0">
          <div className="flex items-center justify-between gap-1 px-1 py-0.5">
            <button
              type="button"
              onClick={() => setSessionsOpen((v) => !v)}
              aria-expanded={sessionsOpen}
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1 rounded px-0.5 py-0.5 font-medium uppercase tracking-wide [font-size:var(--rp-fs-md)]",
                "text-content-subtle transition-colors hover:bg-surface-hover/60 hover:text-content",
              )}
            >
              <IconChevronRight
                size={12}
                className={cn("shrink-0 transition-transform", sessionsOpen && "rotate-90")}
              />
              <IconClock size={12} className="shrink-0 text-content-subtle" />
              <span className="truncate">
                {inProgressSessions.length > 0
                  ? t("layout.stream.sessionsSectionCount", { n: inProgressSessions.length })
                  : t("layout.stream.sessionsSection")}
              </span>
              {statusCounts.input > 0 && (
                <span className="ml-1 inline-flex items-center gap-0.5 rounded-full bg-[#d97706]/15 px-1.5 text-[10px] font-semibold tabular-nums text-[#b45309] ring-1 ring-[#d97706]/35 dark:bg-[#f59e0b]/15 dark:text-[#fbbf24] dark:ring-[#f59e0b]/40">
                  <IconBolt size={9} className="shrink-0" />
                  {statusCounts.input}
                </span>
              )}
            </button>
            <div className="shrink-0">{renderNewSessionTrigger("compact")}</div>
          </div>

          {sessionsOpen && (
            <div className="mt-1">
              {/* Route 1 status radar filter pills — scoped right under Sessions header. */}
              {inProgressSessions.length > 0 && (
                <div className="no-scrollbar mb-2 flex shrink-0 items-center gap-1 overflow-x-auto px-0.5">
                  <button
                    type="button"
                    onClick={() => setStatusFilter("all")}
                    className={cn(
                      "inline-flex h-[21px] shrink-0 items-center gap-1 rounded-full border px-2 [font-size:var(--rp-fs-xxs)] font-semibold transition-colors",
                      statusFilter === "all"
                        ? "border-edge bg-surface-muted text-content"
                        : "border-transparent text-content-subtle hover:bg-surface-hover/70 hover:text-content",
                    )}
                  >
                    <span>{t("layout.stream.filterAll")}</span>
                    <span className="font-mono tabular-nums opacity-85">{statusCounts.all}</span>
                  </button>

                  {statusCounts.input > 0 && (
                    <button
                      type="button"
                      onClick={() => setStatusFilter((cur) => (cur === "input" ? "all" : "input"))}
                      className={cn(
                        "inline-flex h-[21px] shrink-0 items-center gap-0.5 rounded-full border px-2 [font-size:var(--rp-fs-xxs)] font-semibold transition-colors",
                        statusFilter === "input"
                          ? "border-transparent bg-[#d97706] text-white dark:bg-[#f59e0b] dark:text-[#111318]"
                          : "border-[#d97706]/25 bg-[#d97706]/12 text-[#b45309] hover:bg-[#d97706]/18 dark:border-[#f59e0b]/25 dark:bg-[#f59e0b]/15 dark:text-[#fbbf24]",
                      )}
                    >
                      <IconBolt size={9} className="shrink-0" />
                      <span>{t("layout.stream.statusApprovalShort")}</span>
                      <span className="font-mono tabular-nums">{statusCounts.input}</span>
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => setStatusFilter((cur) => (cur === "working" ? "all" : "working"))}
                    className={cn(
                      "inline-flex h-[21px] shrink-0 items-center gap-1 rounded-full border px-2 [font-size:var(--rp-fs-xxs)] font-semibold transition-colors",
                      statusFilter === "working"
                        ? "border-accent/35 bg-accent/12 text-accent-strong"
                        : "border-transparent text-content-subtle hover:bg-surface-hover/70 hover:text-content",
                    )}
                  >
                    <span className="h-[5px] w-[5px] rounded-full bg-accent" aria-hidden />
                    <span>{t("layout.stream.filterWorking")}</span>
                    <span className="font-mono tabular-nums opacity-85">{statusCounts.working}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setStatusFilter((cur) => (cur === "done" ? "all" : "done"))}
                    className={cn(
                      "inline-flex h-[21px] shrink-0 items-center gap-0.5 rounded-full border px-2 [font-size:var(--rp-fs-xxs)] font-semibold transition-colors",
                      statusFilter === "done"
                        ? "border-success/35 bg-success/12 text-success"
                        : "border-transparent text-content-subtle hover:bg-surface-hover/70 hover:text-content",
                    )}
                  >
                    <IconCheck size={9} className="shrink-0 text-success" />
                    <span>{t("layout.stream.statusDone")}</span>
                    <span className="font-mono tabular-nums opacity-85">{statusCounts.done}</span>
                  </button>

                  {statusCounts.failed > 0 && (
                    <button
                      type="button"
                      onClick={() => setStatusFilter((cur) => (cur === "failed" ? "all" : "failed"))}
                      className={cn(
                        "inline-flex h-[21px] shrink-0 items-center gap-1 rounded-full border px-2 [font-size:var(--rp-fs-xxs)] font-semibold transition-colors",
                        statusFilter === "failed"
                          ? "border-danger/35 bg-danger/12 text-danger"
                          : "border-transparent text-danger/90 hover:bg-danger/10",
                      )}
                    >
                      <span>{t("layout.stream.statusFailed")}</span>
                      <span className="font-mono tabular-nums">{statusCounts.failed}</span>
                    </button>
                  )}
                </div>
              )}

              {inProgressSessions.length === 0 ? (
                <div className="mx-0.5 mt-1 flex flex-col items-center gap-1.5 rounded-[10px] border border-dashed border-edge/80 bg-surface-muted/35 px-3 py-4 text-center">
                  <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-surface-hover/80 text-content-subtle">
                    <IconClock size={14} />
                  </div>
                  <div className="[font-size:var(--rp-fs-sm)] font-semibold text-content-muted">
                    {scope != null && allStreamPool.length > 0
                      ? t("layout.stream.emptyInScope")
                      : t("layout.stream.empty")}
                  </div>
                  <p className="max-w-[200px] [font-size:var(--rp-fs-xs)] leading-relaxed text-content-subtle">
                    {t("layout.stream.emptyHint")}
                  </p>
                  {renderNewSessionTrigger("empty")}
                  {scope != null && allStreamPool.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setScope(null)}
                      className="mt-0.5 rounded-md bg-surface-muted px-2.5 py-1 [font-size:var(--rp-fs-xs)] font-medium text-accent transition-colors hover:bg-surface-hover"
                    >
                      {t("layout.stream.showAllOpen", { n: allStreamPool.length })}
                    </button>
                  )}
                </div>
              ) : totalFilteredCount === 0 ? (
                <div className="flex flex-col items-center gap-2 px-2 py-8 text-center text-content-subtle [font-size:var(--rp-fs-sm)]">
                  <span>{t("layout.stream.emptyInFilter")}</span>
                  <button
                    type="button"
                    onClick={() => setStatusFilter("all")}
                    className="rounded-md bg-surface-muted px-2.5 py-1 [font-size:var(--rp-fs-sm)] font-medium text-accent transition-colors hover:bg-surface-hover"
                  >
                    {t("layout.stream.showAllStatus")}
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {statusBuckets.urgent.length > 0 && (
                    <section className="min-w-0">
                      <div className="flex items-center justify-between px-1 pb-1.5 [font-size:var(--rp-fs-xxs)] font-bold tracking-wide text-[#b45309] dark:text-[#fbbf24]">
                        <span className="inline-flex items-center gap-1">
                          <IconBolt size={10} className="shrink-0" />
                          <span>{t("layout.stream.sectionUrgent")}</span>
                        </span>
                        <span className="font-mono tabular-nums">{statusBuckets.urgent.length}</span>
                      </div>
                      <ul className="space-y-[5px]">
                        {statusBuckets.urgent.map((s) => renderCard(s, { pinned: s.pinnedAt != null }))}
                      </ul>
                    </section>
                  )}

                  {statusBuckets.running.length > 0 && (
                    <section className="min-w-0">
                      <div className="flex items-center justify-between px-1 pb-1.5 [font-size:var(--rp-fs-xxs)] font-bold tracking-wide text-content-subtle">
                        <span className="inline-flex items-center gap-1.5">
                          <span className="h-[5px] w-[5px] rounded-full bg-accent" aria-hidden />
                          <span>{t("layout.stream.sectionRunning")}</span>
                        </span>
                        <span className="font-mono tabular-nums">{statusBuckets.running.length}</span>
                      </div>
                      <ul className="space-y-[5px]">
                        {statusBuckets.running.map((s) => renderCard(s, { pinned: s.pinnedAt != null }))}
                      </ul>
                    </section>
                  )}

                  {statusBuckets.done.length > 0 && (
                    <section className="min-w-0">
                      <div className="flex items-center justify-between px-1 pb-1.5 [font-size:var(--rp-fs-xxs)] font-bold tracking-wide text-success">
                        <span className="inline-flex items-center gap-1">
                          <IconCheck size={10} className="shrink-0" />
                          <span>{t("layout.stream.sectionDone")}</span>
                        </span>
                        <span className="font-mono tabular-nums">{statusBuckets.done.length}</span>
                      </div>
                      <ul className="space-y-[5px]">
                        {statusBuckets.done.map((s) => renderCard(s, { pinned: s.pinnedAt != null }))}
                      </ul>
                    </section>
                  )}

                  {statusBuckets.idle.length > 0 && (
                    <section className="min-w-0">
                      <button
                        type="button"
                        onClick={() => setIdleOpen((prev) => !prev)}
                        aria-expanded={idleOpen}
                        className="mb-1.5 flex w-full items-center justify-between rounded-[5px] px-1 py-0.5 text-left [font-size:var(--rp-fs-xxs)] font-bold tracking-wide text-content-subtle transition-colors hover:bg-surface-muted hover:text-content"
                      >
                        <span className="inline-flex items-center gap-1">
                          <IconChevronRight
                            size={10}
                            className={cn("shrink-0 opacity-75 transition-transform", idleOpen && "rotate-90")}
                          />
                          <span>{t("layout.stream.sectionIdle")}</span>
                        </span>
                        <span className="font-mono tabular-nums">{statusBuckets.idle.length}</span>
                      </button>
                      {idleOpen && (
                        <ul className="space-y-[5px]">
                          {statusBuckets.idle.map((s) => renderCard(s, { pinned: s.pinnedAt != null }))}
                        </ul>
                      )}
                    </section>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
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
        <SchedCenterButton />
        <ArchivedDialogButton />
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
        {/* 设备与远程 — unified dialog for phone LAN pairing, VPS remote access,
            and remote desktop computers. */}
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

/* ── Route 1 Refined A card (~39px 2-line: Agent + Title + Status /
 *    Full Project Name + Worktree Branch, left project bar + live rail) ── */

function StreamCard({
  session, projectName, projectColor, canCloseTab = true, status, now, active, pinned,
  worktreeBranch, worktreeUnmerged, onSelect, onCloseTab, onContext, registerNode,
}: {
  session: Session;
  projectName: string;
  projectColor: string;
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
  const isApproval = status.kind === "input";
  const isWorking = status.kind === "working";
  const isDone = status.kind === "done";
  const isFailed = status.kind === "failed";
  const isBackground = status.kind === "background";

  // 定时任务(v2):任务会话时钟 + 发起者徽标。automations 用渲染期快照 ——
  // automation.event 会驱动列表重渲染,徽标计数随之更新(行本身已有订阅链)。
  const automations = useSessionStore.getState().automations;
  const openSchedPanel = useSessionStore.getState().openSchedPanel;
  const isTask = session.kind === "automation";
  const parentTaskCount = !isTask
    ? automations.filter((a) => a.parentSessionId === session.id && !a.deletedAt).length
    : 0;

  // 18×18 merged Agent brand icon + spinning ring (working) / corner status pip.
  const agentSlotTitle = isWorking
    ? `${providerLabel || "Agent"} · ${t("layout.stream.statusWorking", { dur: formatRunningDuration(now - status.startedAt) })}`
    : isApproval
      ? `${providerLabel || "Agent"} · ${t("layout.stream.statusInput")}`
      : isDone
        ? `${providerLabel || "Agent"} · ${t("layout.stream.statusDone")}`
        : isFailed
          ? `${providerLabel || "Agent"} · ${t("layout.stream.statusFailed")}`
          : isBackground
            ? `${providerLabel || "Agent"} · ${t("layout.stream.statusBackground")}`
            : providerLabel || undefined;

  const mergedAgentIcon = (
    <span
      className="relative flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px]"
      title={agentSlotTitle}
    >
      <ProviderIcon
        size={13}
        className={cn("shrink-0 transition-opacity", providerColor, isIdle && !active && "opacity-80 group-hover:opacity-100")}
      />
      {isWorking && (
        <span
          className="pointer-events-none absolute -inset-[1.5px] animate-spin rounded-full border-[1.5px] border-transparent border-r-accent border-t-accent"
          aria-hidden
        />
      )}
      {isApproval && (
        <span
          className="pointer-events-none absolute -bottom-[1.5px] -right-[1.5px] h-[7px] w-[7px] animate-pulse rounded-full border-[1.5px] border-surface bg-[#d97706] dark:bg-[#f59e0b]"
          aria-hidden
        />
      )}
      {isDone && (
        <span
          className="pointer-events-none absolute -bottom-[1.5px] -right-[1.5px] h-[7px] w-[7px] rounded-full border-[1.5px] border-surface bg-success"
          aria-hidden
        />
      )}
      {isFailed && (
        <span
          className="pointer-events-none absolute -bottom-[1.5px] -right-[1.5px] h-[7px] w-[7px] rounded-full border-[1.5px] border-surface bg-danger"
          aria-hidden
        />
      )}
      {isBackground && (
        <span
          className="pointer-events-none absolute -bottom-[1.5px] -right-[1.5px] h-[7px] w-[7px] animate-pulse rounded-full border-[1.5px] border-surface bg-warning"
          aria-hidden
        />
      )}
    </span>
  );

  const statusChip = (() => {
    if (status.kind === "input") {
      return (
        <span
          className="inline-flex items-center rounded-[4px] bg-[#d97706] px-1.5 py-[2px] [font-size:var(--rp-fs-xxs)] font-bold leading-none text-white dark:bg-[#f59e0b] dark:text-[#111318]"
          title={t("layout.stream.statusInput")}
        >
          {t("layout.stream.statusApprovalShort")}
        </span>
      );
    }
    if (status.kind === "working") {
      const dur = formatRunningDuration(now - status.startedAt);
      return (
        <span
          className="inline-flex items-center rounded-[4px] bg-accent/14 px-1.5 py-[2px] font-mono [font-size:var(--rp-fs-xxs)] font-bold leading-none tabular-nums text-accent-strong"
          title={t("layout.stream.statusWorking", { dur })}
        >
          {dur}
        </span>
      );
    }
    if (status.kind === "done") {
      return (
        <span
          className="inline-flex items-center gap-0.5 rounded-[4px] bg-success/14 px-1.5 py-[2px] [font-size:var(--rp-fs-xxs)] font-bold leading-none text-success"
          title={t("layout.stream.statusDone")}
        >
          <IconCheck size={10} className="shrink-0" />
          <span>{t("layout.stream.statusDone")}</span>
        </span>
      );
    }
    if (status.kind === "failed") {
      return (
        <span
          className="inline-flex items-center rounded-[4px] bg-danger/14 px-1.5 py-[2px] [font-size:var(--rp-fs-xxs)] font-bold leading-none text-danger"
          title={t("layout.stream.statusFailed")}
        >
          {t("layout.stream.statusFailed")}
        </span>
      );
    }
    if (status.kind === "background") {
      return (
        <span
          className="inline-flex items-center rounded-[4px] bg-warning/15 px-1.5 py-[2px] [font-size:var(--rp-fs-xxs)] font-semibold leading-none text-warning"
          title={t("layout.stream.statusBackground")}
        >
          {t("layout.stream.statusBackgroundShort")}
        </span>
      );
    }
    return (
      <span className="font-mono [font-size:var(--rp-fs-xxs)] tabular-nums text-content-subtle/80">
        {formatRelativeTime(session.updatedAt)}
      </span>
    );
  })();

  const rightSlot = (
    <span className="flex shrink-0 items-center justify-end gap-1">
      {/* Keep the urgent approval pill visible even on hover alongside close. */}
      {(isApproval || !showCloseButton) && statusChip}
      {showCloseButton && (
        <HoverIconButton
          onClick={onCloseTab}
          title={t("layout.closeTab")}
          className="h-[17px] w-[17px] justify-center px-0 opacity-100 hover:bg-surface-hover hover:text-content"
        >
          <IconX size={11} />
        </HoverIconButton>
      )}
    </span>
  );

  const wtLabel = session.worktreePath
    ? worktreeBranch || session.worktreePath.split(/[/\\/]/).pop() || null
    : null;

  const tooltipLines = [
    session.title,
    `${projectName}${providerLabel ? ` · ${providerLabel}` : ""} · ${formatFullTime(session.updatedAt)}`,
  ];
  if (wtLabel) {
    tooltipLines.push(`⎇ ${wtLabel}${worktreeUnmerged ? ` (${t("layout.stream.unmerged")})` : ""}`);
  }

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
      title={tooltipLines.join("\n")}
      className={cn(
        "sk-session-card group relative flex cursor-pointer items-center gap-2 overflow-hidden rounded-[8px] px-2 py-[5px] transition-[background-color,box-shadow]",
        isApproval
          ? active
            ? "sk-session-card-active bg-[#d97706]/[0.15] text-content shadow-[0_1px_3px_rgb(217_119_6/0.12)] ring-1 ring-inset ring-[#d97706]/65 dark:bg-[#f59e0b]/[0.19] dark:ring-[#f59e0b]/70"
            : "bg-[#d97706]/[0.09] text-content shadow-[0_1px_2px_rgb(217_119_6/0.06)] ring-1 ring-inset ring-[#d97706]/30 hover:bg-[#d97706]/[0.14] dark:bg-[#f59e0b]/[0.12] dark:ring-[#f59e0b]/35 dark:hover:bg-[#f59e0b]/[0.17]"
          : isFailed
            ? active
              ? "sk-session-card-active bg-danger/[0.14] text-content shadow-[0_1px_3px_rgb(220_38_38/0.10)] ring-1 ring-inset ring-danger/50"
              : "bg-danger/[0.08] text-content ring-1 ring-inset ring-danger/25 hover:bg-danger/[0.13]"
            : active
              ? "sk-session-card-active bg-accent/[0.10] text-content shadow-[0_1px_3px_rgb(2_132_199/0.08)] ring-1 ring-inset ring-accent/40 dark:bg-accent/[0.16] dark:shadow-[0_1px_4px_rgb(0_0_0/0.24)] dark:ring-accent/45"
              : "bg-surface-card/90 shadow-[0_1px_2px_rgb(15_23_42/0.03)] ring-1 ring-inset ring-edge/45 hover:bg-surface hover:ring-edge/70 dark:bg-surface-card/75 dark:shadow-[0_1px_2px_rgb(0_0_0/0.16)] dark:ring-white/[0.06] dark:hover:bg-surface-card dark:hover:ring-white/[0.11]",
        dragging && "opacity-40",
      )}
    >
      {mergedAgentIcon}

      <div className="flex min-w-0 flex-1 flex-col gap-[2px]">
        {/* Line 1: Full-width Session Title — no right-side chips competing for space */}
        <div className="flex min-w-0 items-center gap-1">
          {session.kind === "automation" && (
            <IconClock size={10} className="shrink-0 text-accent" aria-label={t("layout.automation")} />
          )}
          {session.kind === "terminal" && providerLabel && (
            <IconTerminal size={10} className="shrink-0 text-content-subtle" aria-label={t("layout.terminalSession")} />
          )}
          <span
            className={cn(
              "min-w-0 flex-1 truncate [font-size:var(--rp-fs-sm)] leading-[1.3]",
              active || isApproval || isWorking || isDone
                ? "font-semibold text-content"
                : "font-normal text-content-muted group-hover:text-content",
            )}
          >
            {session.title}
          </span>
        </div>

        {/* Line 2: Project Name + Worktree Branch + Pin/Sched + Right Status/Timer/Close */}
        <div className="flex min-h-[16px] min-w-0 items-center gap-[5px] [font-size:var(--rp-fs-xxs)] leading-[1.25] text-content-subtle">
          <span
            className="h-[5.5px] w-[5.5px] shrink-0 rounded-full"
            style={{ backgroundColor: projectColor }}
            aria-hidden
          />
          <span className="min-w-0 flex-1 truncate font-medium" title={projectName}>
            {projectName}
          </span>
          {wtLabel && (
            <span
              className="inline-flex max-w-[36%] shrink-0 items-center gap-[2.5px] rounded-[4px] bg-accent/12 px-[4px] py-[0.5px] font-mono [font-size:9.5px] text-accent-strong"
              title={session.worktreePath ?? wtLabel}
            >
              <IconGitFork size={9} className="shrink-0" />
              <span className="min-w-0 truncate">{wtLabel}</span>
              {worktreeUnmerged && (
                <span
                  className="h-[4px] w-[4px] shrink-0 rounded-full bg-[#d97706] dark:bg-[#f59e0b]"
                  title={t("layout.stream.unmerged")}
                />
              )}
            </span>
          )}
          {pinned && (
            <IconPinnedFilled size={9} className="shrink-0 text-accent/75" aria-label={t("layout.pinned")} />
          )}
          {parentTaskCount > 0 && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openSchedPanel(session.id);
              }}
              className="flex shrink-0 items-center gap-0.5 rounded border border-accent/55 px-1 [font-size:9px] font-bold leading-[1.4] text-accent hover:bg-accent/10"
              title={t("automation.parentBadge", { n: parentTaskCount })}
            >
              <IconClock size={8} />
              {parentTaskCount}
            </button>
          )}
          {rightSlot}
        </div>
      </div>

      {/* Zero-height flowing bottom progress rail for actively running turns */}
      {isWorking && (
        <span
          className="stream-live-rail pointer-events-none absolute bottom-0 left-2 right-2 h-[1.5px] rounded-full opacity-80"
          aria-hidden
        />
      )}
    </li>
  );
}
