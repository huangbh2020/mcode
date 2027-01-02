/**
 * MobileSessionDrawer — minimal "Recent + flat Projects" session switcher
 * (redesign direction C from prototypes/mobile-session-redesign.html).
 *
 * Replaces the nested desktop tree (Project → indent → Worktree → indent →
 * Session) with two calm, zero-indentation tabs:
 *  - `近期` (default): only pinned & most recent 6 sessions as clean flat
 *    two-line cards, plus a single entry to browse all projects and a quiet
 *    collapsed archived bin at the bottom.
 *  - `项目 (N)`: flat rounded card per project (no tree lines, no chevrons)
 *    with a direct "+ 新建" button and up to 3 compact rows (expandable to
 *    all rows / loadMore on demand).
 *  - Searching hides the segmented bar and shows a flat cross-project list
 *    (matching title via `session:search`, plus loaded project/worktree hits).
 *  - Row actions (pin / rename / archive / two-tap delete) live in a touch
 *    bottom ActionSheet. Worktree stays an inline badge below the title.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { cn } from "@renderer/lib/cn.js";
import { api } from "@renderer/lib/api.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { formatRelativeTime } from "@renderer/lib/time.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import {
  EMPTY_BOT_SESSIONS,
  EMPTY_NEEDS_YOU_SUMMARIES,
  getBotArchivedChatSessions,
  getBotChatSessions,
  useBotStore,
} from "@renderer/stores/botStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { worktreeDisplayName } from "@renderer/lib/worktree.js";
import { Input } from "@renderer/components/ui/index.js";
import { BotAvatarView, type BotAvatarStatus } from "@renderer/components/bots/BotAvatarView.js";
import {
  buildBotSessionIndex,
  collectBotWorkerSessions,
  getBotAttentionSummaryFromIndex,
  getSessionPendingAttention,
} from "@renderer/components/bots/botPendingAttention.js";
import type { MobileConnectionState } from "@renderer/lib/webApi.js";
import type { Bot, BotNeedsYouSummary } from "@contracts/bot";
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
  IconHome,
  IconLink,
  IconArrowDownLeft,
  IconMessage,
  IconMessageCircle,
  IconRobot,
  IconSettings,
  IconShieldLock,
  IconArchive,
  IconPin,
  IconPinnedFilled,
  IconPencil,
  IconTrash,
  IconLoader2,
  IconAlertCircle,
  IconClock,
  IconStack2,
} from "@renderer/lib/icons.js";

/** The phone shell's four destinations. */
export type MobileView = "chat" | "bot" | "files" | "git";

type DrawerTab = "recent" | "bots" | "projects";
type SessionStatus = "waiting" | "failed" | "running" | "unread" | "idle";

const RECENT_LIMIT = 6;
const PROJECT_PREVIEW_LIMIT = 3;
const FEED_PAGE_SIZE = 30;

/** Which row's action sheet is open. Archived rows are discriminated from
 *  active ones so the sheet offers restore instead of archive. */
type SheetTarget =
  | { kind: "session"; session: Session }
  | { kind: "archived-session"; session: Session }
  | { kind: "archived-project"; project: Project }
  | { kind: "bot"; bot: Bot }
  | { kind: "bot-chat"; bot: Bot; session: Session; isRunning: boolean }
  | { kind: "archived-bot-chat"; bot: Bot; session: Session };

type RenameTarget =
  | { kind: "session"; session: Session }
  | { kind: "bot-chat"; bot: Bot; session: Session; initialTitle: string };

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
   *  view back to "chat" so the user lands on the thread. Passes the picked
   *  session when known so off-page feed picks render their title immediately. */
  onPickSession: (session?: Session) => void;
  view?: MobileView;
  onPickView?: (view: MobileView) => void;
  connState?: MobileConnectionState;
  onOpenSettings?: () => void;
}) {
  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const sessionsHasMoreByProject = useSessionStore((s) => s.sessionsHasMoreByProject);
  const sessionsTotalByProject = useSessionStore((s) => s.sessionsTotalByProject);
  const archivedSessionsByProject = useSessionStore((s) => s.archivedSessionsByProject);
  const archivedHasMoreByProject = useSessionStore((s) => s.archivedHasMoreByProject);
  const loadingArchivedByProject = useSessionStore((s) => s.loadingArchivedByProject);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const worktreeNames = useSessionStore((s) => s.worktreeNames);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const turnErrorBySession = useSessionStore((s) => s.turnErrorBySession);
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);

  const loadMoreSessions = useSessionStore((s) => s.loadMoreSessions);
  const loadMoreArchivedSessions = useSessionStore((s) => s.loadMoreArchivedSessions);
  const startSession = useSessionStore((s) => s.startSession);
  const renameSession = useSessionStore((s) => s.renameSession);
  const setSessionPinned = useSessionStore((s) => s.setSessionPinned);
  const archiveSession = useSessionStore((s) => s.archiveSession);
  const deleteSession = useSessionStore((s) => s.deleteSession);
  const archiveProject = useSessionStore((s) => s.archiveProject);
  const deleteProject = useSessionStore((s) => s.deleteProject);
  const openTab = useSessionStore((s) => s.openTab);

  // Bot store slices (stable references only)
  const bots = useBotStore((s) => s.bots);
  const botsLoaded = useBotStore((s) => s.loaded);
  const sessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const needsYouSummariesByBot = useBotStore((s) => s.needsYouSummariesByBot);
  const openWorkerTabsByBot = useBotStore((s) => s.openWorkerTabsByBot);
  const workerOriginsById = useBotStore((s) => s.workerOriginsById);
  const loadBots = useBotStore((s) => s.loadBots);
  const loadBotSessions = useBotStore((s) => s.loadBotSessions);
  const openBotHomeChat = useBotStore((s) => s.openBotHomeChat);
  const openBotLastChat = useBotStore((s) => s.openBotLastChat);
  const openBotChatTab = useBotStore((s) => s.openBotChatTab);
  const openBotWorkerTab = useBotStore((s) => s.openBotWorkerTab);
  const startBotChat = useBotStore((s) => s.startBotChat);
  const renameBotChat = useBotStore((s) => s.renameBotChat);
  const archiveBotChat = useBotStore((s) => s.archiveBotChat);
  const deleteBotChat = useBotStore((s) => s.deleteBotChat);
  const setBotPinned = useBotStore((s) => s.setPinned);
  const openBotDetail = useBotStore((s) => s.openBotDetail);
  const openBotNeedsYou = useBotStore((s) => s.openBotNeedsYou);
  const openCreateDialog = useBotStore((s) => s.openCreateDialog);

  const { mounted, entered } = useEnterExit(open, 200);
  const { t } = useI18n();

  const [tab, setTab] = useState<DrawerTab>("recent");
  const [sheet, setSheet] = useState<SheetTarget | null>(null);
  const [renaming, setRenaming] = useState<RenameTarget | null>(null);
  const [armDelete, setArmDelete] = useState(false);
  const [armArchiveRunning, setArmArchiveRunning] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  // Tracks which project cards are showing more than `PROJECT_PREVIEW_LIMIT` rows.
  const [expandedProjCards, setExpandedProjCards] = useState<Record<string, boolean>>({});
  // Tracks which Bot cards have expanded full chat lists or archived chat sections.
  const [expandedBotCards, setExpandedBotCards] = useState<Record<string, boolean>>({});
  const [expandedBotArchive, setExpandedBotArchive] = useState<Record<string, boolean>>({});
  const prefetchedBotIdsRef = useRef<Set<string>>(new Set());

  // Cross-project recent feed fetched via `session:listAll` (non-pinned rows).
  const [feedSessions, setFeedSessions] = useState<Session[]>([]);
  const [feedTotal, setFeedTotal] = useState<number | null>(null);
  const [feedLoading, setFeedLoading] = useState(false);
  const [removedIds, setRemovedIds] = useState<ReadonlySet<string>>(() => new Set());
  const fetchSeqRef = useRef(0);

  // Search state: non-empty query hides tabs and swaps to flat results.
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Session[] | null>(null);
  const [searching, setSearching] = useState(false);

  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  const archivedProjects = useMemo(() => projects.filter((p) => p.archived), [projects]);

  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects],
  );
  const activeProjectIds = useMemo(
    () => new Set(activeProjects.map((p) => p.id)),
    [activeProjects],
  );

  // Reset transient overlays when the drawer closes; pick a calm default tab on open.
  useEffect(() => {
    if (!open) {
      setSheet(null);
      setRenaming(null);
      setArmDelete(false);
      setArmArchiveRunning(false);
      setQuery("");
      setSearchResults(null);
      setExpandedProjCards({});
      setExpandedBotCards({});
      setExpandedBotArchive({});
      return;
    }
    const activeRow = activeSessionId ? orchWorkersById[activeSessionId] : undefined;
    const isBotActive =
      activeRow?.kind === "bot" ||
      activeRow?.kind === "bot-worker" ||
      (activeSessionId != null && bots.some((b) => b.homeSessionId === activeSessionId));
    if (isBotActive || (activeProjects.length === 0 && bots.length > 0)) {
      setTab("bots");
    } else {
      setTab("recent");
    }
  }, [open]);

  // Hydrate Bot roster + per-bot sessions when drawer opens so conversation
  // counts, archived chats, and Worker statuses are immediately available.
  useEffect(() => {
    if (!open) return;
    if (!botsLoaded) {
      void loadBots();
    }
  }, [open, botsLoaded, loadBots]);

  useEffect(() => {
    if (!open || !botsLoaded) return;
    for (const bot of bots) {
      if (sessionsByBot[bot.id] !== undefined) continue;
      if (prefetchedBotIdsRef.current.has(bot.id)) continue;
      prefetchedBotIdsRef.current.add(bot.id);
      void loadBotSessions(bot.id);
    }
  }, [open, botsLoaded, bots, sessionsByBot, loadBotSessions]);

  // Refresh the cross-project recent feed whenever the drawer opens.
  useEffect(() => {
    if (!open) return;
    const seq = ++fetchSeqRef.current;
    setFeedLoading(true);
    setRemovedIds(new Set());
    void api.session
      .listAll({ offset: 0, limit: FEED_PAGE_SIZE })
      .then((res) => {
        if (seq !== fetchSeqRef.current) return;
        setFeedSessions(res.sessions.filter((s) => s.kind !== "terminal"));
        setFeedTotal(res.total);
      })
      .catch(() => {
        // Fall back silently to merged store buckets.
      })
      .finally(() => {
        if (seq === fetchSeqRef.current) setFeedLoading(false);
      });
  }, [open]);

  // Debounced cross-project search (title RPC + local project/worktree match).
  useEffect(() => {
    const q = query.trim();
    if (!q) {
      setSearchResults(null);
      setSearching(false);
      return;
    }
    const qLower = q.toLowerCase();
    setSearching(true);
    const timer = setTimeout(() => {
      void api.session
        .search({ query: q, limit: 30 })
        .then((r) => {
          const map = new Map<string, Session>();
          for (const s of r.sessions) {
            if (s.kind !== "terminal" && !removedIds.has(s.id) && activeProjectIds.has(s.projectId)) {
              map.set(s.id, s);
            }
          }
          const candidateSources: Session[][] = [
            feedSessions,
            pinnedSessions,
            ...Object.values(sessionsByProject),
          ];
          for (const list of candidateSources) {
            for (const s of list) {
              if (s.kind === "terminal" || s.archived || removedIds.has(s.id)) continue;
              if (!activeProjectIds.has(s.projectId) || map.has(s.id)) continue;
              const pName = projectById.get(s.projectId)?.name.toLowerCase() ?? "";
              const wtName = s.worktreePath
                ? worktreeDisplayName(s.worktreePath, worktreeNames).toLowerCase()
                : "";
              if (
                s.title.toLowerCase().includes(qLower) ||
                pName.includes(qLower) ||
                wtName.includes(qLower)
              ) {
                map.set(s.id, s);
              }
            }
          }
          const merged = Array.from(map.values()).sort(
            (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt,
          );
          setSearchResults(merged);
        })
        .catch(() => setSearchResults([]))
        .finally(() => setSearching(false));
    }, 250);
    return () => clearTimeout(timer);
  }, [
    query,
    feedSessions,
    pinnedSessions,
    sessionsByProject,
    removedIds,
    activeProjectIds,
    projectById,
    worktreeNames,
  ]);

  const waitingSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const p of pendingApprovals) ids.add(p.sessionId);
    for (const sid of Object.keys(pendingQuestionBySession)) ids.add(sid);
    for (const sid of Object.keys(pendingPlanApprovalBySession)) ids.add(sid);
    return ids;
  }, [pendingApprovals, pendingQuestionBySession, pendingPlanApprovalBySession]);

  const archivedIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const list of Object.values(archivedSessionsByProject)) {
      for (const s of list) ids.add(s.id);
    }
    return ids;
  }, [archivedSessionsByProject]);

  // Merge `feedSessions` + live `sessionsByProject` + `pinnedSessions`.
  // In the `近期` tab, pinned rows float to the top so users never lose them,
  // followed by the most recently updated sessions (capped to `RECENT_LIMIT`).
  const allMergedSessions = useMemo(() => {
    const map = new Map<string, Session>();
    const add = (s: Session, preferOverwrite: boolean) => {
      if (s.kind === "terminal" || s.archived) return;
      if (removedIds.has(s.id) || archivedIdSet.has(s.id)) return;
      if (!activeProjectIds.has(s.projectId)) return;
      const existing = map.get(s.id);
      if (!existing || preferOverwrite || s.updatedAt >= existing.updatedAt) {
        map.set(s.id, s);
      }
    };
    for (const s of feedSessions) add(s, false);
    for (const list of Object.values(sessionsByProject)) {
      for (const s of list) add(s, true);
    }
    for (const s of pinnedSessions) add(s, true);

    return Array.from(map.values()).sort((a, b) => {
      const aPin = a.pinnedAt != null ? 1 : 0;
      const bPin = b.pinnedAt != null ? 1 : 0;
      if (aPin !== bPin) return bPin - aPin;
      return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
    });
  }, [feedSessions, sessionsByProject, pinnedSessions, removedIds, archivedIdSet, activeProjectIds]);

  const recentSessions = useMemo(
    () => allMergedSessions.slice(0, RECENT_LIMIT),
    [allMergedSessions],
  );

  const visiblePinnedCount = useMemo(
    () =>
      pinnedSessions.filter(
        (s) => s.kind !== "terminal" && !s.archived && !removedIds.has(s.id) && activeProjectIds.has(s.projectId),
      ).length,
    [pinnedSessions, removedIds, activeProjectIds],
  );

  const totalSessionCount = useMemo(() => {
    if (feedTotal != null) return Math.max(allMergedSessions.length, feedTotal + visiblePinnedCount);
    return allMergedSessions.length;
  }, [feedTotal, allMergedSessions.length, visiblePinnedCount]);

  // Per-project grouped lists for the flat `项目` tab (zero tree lines).
  const sessionsForProject = useCallback(
    (projectId: string) => {
      const map = new Map<string, Session>();
      const add = (s: Session, preferOverwrite: boolean) => {
        if (s.projectId !== projectId || s.kind === "terminal" || s.archived) return;
        if (removedIds.has(s.id) || archivedIdSet.has(s.id)) return;
        const existing = map.get(s.id);
        if (!existing || preferOverwrite || s.updatedAt >= existing.updatedAt) {
          map.set(s.id, s);
        }
      };
      for (const s of feedSessions) add(s, false);
      for (const s of sessionsByProject[projectId] ?? []) add(s, true);
      for (const s of pinnedSessions) add(s, true);
      return Array.from(map.values()).sort((a, b) => {
        const aPin = a.pinnedAt != null ? 1 : 0;
        const bPin = b.pinnedAt != null ? 1 : 0;
        if (aPin !== bPin) return bPin - aPin;
        return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
      });
    },
    [feedSessions, sessionsByProject, pinnedSessions, removedIds, archivedIdSet],
  );

  const projectCountById = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of activeProjects) {
      const cached = (sessionsByProject[p.id] ?? []).filter((s) => s.kind !== "terminal");
      const localLoaded = cached.filter((s) => !s.worktreePath).length;
      const storedTotal = sessionsTotalByProject[p.id];
      const base = storedTotal != null ? storedTotal + (cached.length - localLoaded) : cached.length;
      const mergedLen = sessionsForProject(p.id).length;
      counts.set(p.id, Math.max(base, mergedLen));
    }
    return counts;
  }, [activeProjects, sessionsByProject, sessionsTotalByProject, sessionsForProject]);

  const getStatus = useCallback(
    (s: Session): SessionStatus => {
      if (waitingSessionIds.has(s.id)) return "waiting";
      if (turnErrorBySession[s.id]) return "failed";
      if (runningBySession[s.id]) return "running";
      if ((unreadBySession[s.id] ?? 0) > 0) return "unread";
      return "idle";
    },
    [waitingSessionIds, turnErrorBySession, runningBySession, unreadBySession],
  );

  const openSheet = useCallback((next: SheetTarget) => {
    setArmDelete(false);
    setArmArchiveRunning(false);
    setSheet(next);
  }, []);

  // Ordered Bot list (pinned first) + live attention / conversations / workers summary.
  const orderedBots = useMemo(() => {
    const pinned = bots.filter((b) => b.pinnedAt != null);
    const rest = bots.filter((b) => b.pinnedAt == null);
    return [...pinned, ...rest];
  }, [bots]);

  const activeWorkerOrigin = activeSessionId ? (workerOriginsById[activeSessionId] ?? null) : null;

  const { botMetaById, totalBotApprovals, totalBotNeedsYou } = useMemo(() => {
    const index = buildBotSessionIndex(sessionsByBot, orchWorkersById);
    const metaMap = new Map<
      string,
      {
        chatSessions: Session[];
        archivedSessions: Session[];
        workerSessions: Session[];
        highlightedWorkers: Session[];
        homeSession: Session | null;
        isContactActive: boolean;
        effectiveActiveChatId: string | null;
        pendingApprovalCount: number;
        firstBlockedSessionId: string | null;
        runningWorkerCount: number;
        botNeedsYou: number;
        needsYouSummaries: BotNeedsYouSummary[];
        avatarStatus: BotAvatarStatus;
      }
    >();
    let approvalSum = 0;
    let needsSum = 0;

    for (const bot of orderedBots) {
      const attention = getBotAttentionSummaryFromIndex(
        bot.id,
        bot.homeSessionId,
        index,
        runningBySession,
        pendingApprovals,
        pendingPlanApprovalBySession,
        pendingQuestionBySession,
      );
      approvalSum += attention.totalPending;

      const chatSessions = getBotChatSessions(bot, sessionsByBot[bot.id], orchWorkersById);
      const archivedSessions = getBotArchivedChatSessions(
        bot,
        sessionsByBot[bot.id],
        orchWorkersById,
      );
      const homeSession =
        chatSessions.find((cs) => cs.botRole === "home" || cs.id === bot.homeSessionId) ?? null;
      const ownChatIds =
        chatSessions.length > 0
          ? chatSessions.map((cs) => cs.id)
          : bot.homeSessionId
            ? [bot.homeSessionId]
            : [];

      const workerSessions = Array.from(
        collectBotWorkerSessions(bot.id, sessionsByBot, orchWorkersById).values(),
      )
        .filter((s) => s.kind === "bot-worker")
        .sort((a, b) => {
          const aWait = waitingSessionIds.has(a.id) ? 1 : 0;
          const bWait = waitingSessionIds.has(b.id) ? 1 : 0;
          if (aWait !== bWait) return bWait - aWait;
          const aRun = runningBySession[a.id] ? 1 : 0;
          const bRun = runningBySession[b.id] ? 1 : 0;
          if (aRun !== bRun) return bRun - aRun;
          return (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt);
        });

      const openWorkerSet = new Set(openWorkerTabsByBot[bot.id] ?? []);
      const highlightedWorkers = workerSessions.filter(
        (w) =>
          waitingSessionIds.has(w.id) ||
          Boolean(runningBySession[w.id]) ||
          openWorkerSet.has(w.id) ||
          w.id === activeSessionId,
      );

      // Locate the first blocked session (prefer own chat, then blocked worker/descendant).
      let firstBlockedSessionId: string | null = null;
      for (const sid of ownChatIds) {
        if (waitingSessionIds.has(sid)) {
          firstBlockedSessionId = sid;
          break;
        }
      }
      if (!firstBlockedSessionId) {
        for (const w of workerSessions) {
          if (waitingSessionIds.has(w.id)) {
            firstBlockedSessionId = w.id;
            break;
          }
        }
      }
      if (!firstBlockedSessionId && attention.totalPending > 0) {
        // Fallback: scan all subordinate sessions (e.g. delegated peer-Bot subtrees).
        const subMap = collectBotWorkerSessions(bot.id, sessionsByBot, orchWorkersById);
        for (const sid of subMap.keys()) {
          if (waitingSessionIds.has(sid)) {
            firstBlockedSessionId = sid;
            break;
          }
        }
      }

      const effectiveActiveChatId =
        activeSessionId && ownChatIds.includes(activeSessionId)
          ? activeSessionId
          : activeWorkerOrigin && ownChatIds.includes(activeWorkerOrigin)
            ? activeWorkerOrigin
            : null;
      const isContactActive =
        effectiveActiveChatId !== null ||
        workerSessions.some((w) => w.id === activeSessionId);

      const isAnyRunning =
        ownChatIds.some((sid) => Boolean(runningBySession[sid])) || attention.runningWorkers > 0;
      const needsYouSummaries = needsYouSummariesByBot[bot.id] ?? EMPTY_NEEDS_YOU_SUMMARIES;
      const botNeedsYou = needsYouCounts[bot.id] ?? needsYouSummaries.length;
      needsSum += botNeedsYou;

      const avatarStatus: BotAvatarStatus =
        attention.totalPending > 0
          ? "approval"
          : isAnyRunning
            ? "running"
            : bot.paused
              ? "paused"
              : "online";

      metaMap.set(bot.id, {
        chatSessions,
        archivedSessions,
        workerSessions,
        highlightedWorkers,
        homeSession,
        isContactActive,
        effectiveActiveChatId,
        pendingApprovalCount: attention.totalPending,
        firstBlockedSessionId,
        runningWorkerCount: attention.runningWorkers,
        botNeedsYou,
        needsYouSummaries,
        avatarStatus,
      });
    }

    return {
      botMetaById: metaMap,
      totalBotApprovals: approvalSum,
      totalBotNeedsYou: needsSum,
    };
  }, [
    orderedBots,
    sessionsByBot,
    orchWorkersById,
    runningBySession,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
    waitingSessionIds,
    openWorkerTabsByBot,
    activeSessionId,
    activeWorkerOrigin,
    needsYouCounts,
    needsYouSummariesByBot,
  ]);

  const getBotChatLabel = useCallback(
    (bot: Bot, s: Session, chatList: ReadonlyArray<Session>, index?: number): string => {
      const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
      if (isHome) {
        if (!s.title || s.title === bot.name || s.title === `${bot.name} · Home`) {
          return t("bots.tabs.home");
        }
        return s.title;
      }
      if (!s.title || s.title === "New session") {
        const idx =
          index !== undefined && index >= 0 ? index : chatList.findIndex((c) => c.id === s.id);
        return t("bots.tabs.chatFallback", { n: Math.max(1, idx + 1) });
      }
      return s.title;
    },
    [t],
  );

  const describeBotSubtitle = useCallback(
    (bot: Bot): string => {
      if (bot.defaultProjectId) {
        const name = projectById.get(bot.defaultProjectId)?.name;
        if (name) return t("bots.boundProjectTag", { name });
      }
      if (bot.description.trim()) return bot.description.trim();
      if (bot.projectScope === "all") return t("bots.allProjectsTag");
      if (bot.projectScope === "selected" && bot.allowedProjectIds.length > 0) {
        return t("bots.selectedProjectsTag", { n: bot.allowedProjectIds.length });
      }
      return t("bots.noProjectTag");
    },
    [projectById, t],
  );

  const handleOpenBotPrimary = useCallback(
    (bot: Bot) => {
      const meta = botMetaById.get(bot.id);
      if (meta?.homeSession && (bot.firstRunCompleted || bot.description.trim().length === 0)) {
        void openBotLastChat(bot.id);
      } else {
        void openBotHomeChat(bot.id);
      }
      onPickSession(meta?.homeSession ?? undefined);
    },
    [botMetaById, openBotHomeChat, openBotLastChat, onPickSession],
  );

  const handleOpenBotChat = useCallback(
    (bot: Bot, s: Session) => {
      void openBotChatTab(bot.id, s.id);
      onPickSession(s);
    },
    [openBotChatTab, onPickSession],
  );

  const handleOpenBotWorker = useCallback(
    (bot: Bot, worker: Session) => {
      const originSessionId =
        worker.parentSessionId ?? botMetaById.get(bot.id)?.effectiveActiveChatId ?? bot.homeSessionId ?? undefined;
      void openBotWorkerTab(bot.id, worker.id, { originSessionId });
      onPickSession(worker);
    },
    [botMetaById, openBotWorkerTab, onPickSession],
  );

  const handleOpenBotBlockedSession = useCallback(
    (bot: Bot) => {
      const meta = botMetaById.get(bot.id);
      const blockedId = meta?.firstBlockedSessionId ?? null;
      if (!blockedId) {
        void openBotLastChat(bot.id);
        onPickSession();
        return;
      }
      const blockedWorker = meta?.workerSessions.find((w) => w.id === blockedId);
      if (blockedWorker) {
        handleOpenBotWorker(bot, blockedWorker);
        return;
      }
      const blockedChat = meta?.chatSessions.find((c) => c.id === blockedId);
      if (blockedChat) {
        handleOpenBotChat(bot, blockedChat);
        return;
      }
      void openTab(blockedId);
      onPickSession();
    },
    [botMetaById, handleOpenBotChat, handleOpenBotWorker, openBotLastChat, openTab, onPickSession],
  );

  const handleStartBotChat = useCallback(
    (bot: Bot) => {
      void startBotChat(bot.id)
        .then((session) => onPickSession(session))
        .catch((err) => {
          useToastStore.getState().push({
            kind: "error",
            title: t("bots.tabs.createFailed", { error: (err as Error).message }),
          });
        });
    },
    [onPickSession, startBotChat, t],
  );

  const handleArchiveBotChat = useCallback(
    (bot: Bot, s: Session, archived: boolean, activateAfterRestore = false) => {
      const meta = botMetaById.get(bot.id);
      const label = getBotChatLabel(bot, s, meta?.chatSessions ?? EMPTY_BOT_SESSIONS);
      const wasActive = useSessionStore.getState().activeSessionId === s.id;
      void archiveBotChat(bot.id, s.id, archived)
        .then(async () => {
          if (archived) {
            useToastStore.getState().push({
              kind: "info",
              title: t("bots.tabs.closedToHistoryToast", { title: label }),
              dedupKey: `bot-archive:${s.id}`,
              duration: 6000,
              actionLabel: t("bots.tabs.undo"),
              onAction: () => {
                void archiveBotChat(bot.id, s.id, false).then(() => {
                  if (wasActive) return openBotChatTab(bot.id, s.id);
                  return undefined;
                });
              },
            });
          } else {
            if (activateAfterRestore) {
              await openBotChatTab(bot.id, s.id);
              onPickSession(s);
            }
            useToastStore.getState().push({
              kind: "info",
              title: t("bots.tabs.reopenedToast", { title: label }),
              dedupKey: `bot-reopen:${s.id}`,
              duration: 3500,
            });
          }
        })
        .catch((err) => {
          useToastStore.getState().push({
            kind: "error",
            title: t(archived ? "bots.tabs.archiveFailed" : "bots.tabs.reopenFailed", {
              error: (err as Error).message,
            }),
          });
        });
    },
    [archiveBotChat, botMetaById, getBotChatLabel, onPickSession, openBotChatTab, t],
  );

  // Bot + Bot chat matches for drawer search
  const botSearchMatches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return null;
    const matchedBots: Bot[] = [];
    const matchedChats: Array<{ bot: Bot; session: Session; label: string }> = [];
    for (const bot of orderedBots) {
      const botHit =
        bot.name.toLowerCase().includes(q) || bot.description.toLowerCase().includes(q);
      if (botHit) matchedBots.push(bot);
      const chats = botMetaById.get(bot.id)?.chatSessions ?? EMPTY_BOT_SESSIONS;
      chats.forEach((s, idx) => {
        const label = getBotChatLabel(bot, s, chats, idx);
        if (label.toLowerCase().includes(q) || s.title.toLowerCase().includes(q)) {
          matchedChats.push({ bot, session: s, label });
        }
      });
    }
    return { bots: matchedBots, chats: matchedChats };
  }, [query, orderedBots, botMetaById, getBotChatLabel]);

  const pickSession = useCallback(
    (s: Session) => {
      void (async () => {
        const store = useSessionStore.getState();
        if (s.projectId !== store.activeProjectId) {
          await store.selectProject(s.projectId);
        }
        await store.openTab(s.id);
      })();
      onPickSession(s);
    },
    [onPickSession],
  );

  const newSessionProjectId = activeProjectId ?? activeProjects[0]?.id ?? null;

  const startNewSession = useCallback(
    (projectId: string) => {
      void startSession(projectId);
      onPickSession();
    },
    [startSession, onPickSession],
  );

  const markRemoved = useCallback((id: string) => {
    setRemovedIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    setFeedSessions((prev) => prev.filter((s) => s.id !== id));
    setSearchResults((prev) => (prev ? prev.filter((s) => s.id !== id) : null));
  }, []);

  const archivedGroups = useMemo(
    () =>
      activeProjects
        .map((p) => ({
          project: p,
          sessions: (archivedSessionsByProject[p.id] ?? []).filter((s) => s.kind !== "terminal"),
        }))
        .filter((g) => g.sessions.length > 0),
    [activeProjects, archivedSessionsByProject],
  );
  const archivedCount =
    archivedProjects.length + archivedGroups.reduce((n, g) => n + g.sessions.length, 0);

  if (!mounted) return null;

  const renderCard = (s: Session, opts?: { showProject?: boolean; compact?: boolean }) => {
    const showProject = opts?.showProject ?? true;
    const proj = projectById.get(s.projectId);
    const wtLabel = s.worktreePath ? worktreeDisplayName(s.worktreePath, worktreeNames) : null;
    return (
      <SessionCard
        key={s.id}
        session={s}
        active={s.id === activeSessionId}
        status={getStatus(s)}
        unreadCount={unreadBySession[s.id] ?? 0}
        projectName={showProject ? proj?.name : undefined}
        projectColor={proj ? projectDisplayColor(proj, projectColors) : undefined}
        worktreeLabel={wtLabel}
        compact={opts?.compact}
        onPick={() => pickSession(s)}
        onMore={() => openSheet({ kind: "session", session: s })}
      />
    );
  };

  const newSessionProjectName = newSessionProjectId
    ? projectById.get(newSessionProjectId)?.name ?? ""
    : "";

  return createPortal(
    <div className="fixed inset-0 z-40">
      <button
        type="button"
        aria-label={t("layout.mobile.closeDrawer")}
        onClick={onClose}
        className={cn(
          "absolute inset-0 bg-black/45 transition-opacity duration-200",
          entered ? "opacity-100" : "opacity-0",
        )}
      />
      <aside
        className={cn(
          "pt-safe absolute inset-y-0 left-0 flex w-[min(88vw,342px)] flex-col border-r border-edge bg-surface-muted shadow-2xl",
          "transition-transform duration-200 ease-out",
          entered ? "translate-x-0" : "-translate-x-full",
        )}
      >
        {/* Top bar: quick search + new session + close */}
        <div className="flex shrink-0 items-center gap-1.5 px-2.5 pb-2 pt-2.5">
          <div className="flex h-9 min-w-0 flex-1 items-center gap-1.5 rounded-[10px] border border-edge/90 bg-surface px-2.5 focus-within:border-accent/70">
            <IconSearch size={14} className="shrink-0 text-content-subtle" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("layout.mobile.searchQuick")}
              className="min-w-0 flex-1 bg-transparent text-base text-content outline-none placeholder:text-content-subtle"
            />
            {searching ? (
              <IconLoader2 size={13} className="shrink-0 animate-spin text-content-subtle" />
            ) : query ? (
              <button
                type="button"
                aria-label={t("layout.mobile.clearSearch")}
                onClick={() => setQuery("")}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-content-subtle active:bg-surface-hover"
              >
                <IconX size={13} />
              </button>
            ) : null}
          </div>
          {newSessionProjectId && (
            <button
              type="button"
              aria-label={`${t("layout.newSession")} · ${newSessionProjectName}`}
              title={`${t("layout.newSession")} · ${newSessionProjectName}`}
              onClick={() => startNewSession(newSessionProjectId)}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-accent text-surface active:opacity-80"
            >
              <IconPlus size={16} />
            </button>
          )}
          <button
            type="button"
            aria-label={t("layout.mobile.close")}
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
          >
            <IconX size={16} />
          </button>
        </div>

        {/* 3-segment switcher: Recent | Bots | Projects */}
        {!searchResults && (activeProjects.length > 0 || orderedBots.length > 0) && (
          <div className="shrink-0 px-3 pb-2">
            <div className="flex items-center gap-0.5 rounded-[10px] border border-edge/65 bg-surface-card-well p-0.5">
              <button
                type="button"
                onClick={() => setTab("recent")}
                className={cn(
                  "flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg px-1.5 text-[11.5px] font-medium transition-colors",
                  tab === "recent"
                    ? "bg-surface font-semibold text-content shadow-sm"
                    : "text-content-muted active:text-content",
                )}
              >
                <IconClock size={13} className="shrink-0" />
                <span className="truncate">{t("layout.mobile.tabRecent")}</span>
              </button>
              <button
                type="button"
                onClick={() => setTab("bots")}
                className={cn(
                  "flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg px-1.5 text-[11.5px] font-medium transition-colors",
                  tab === "bots"
                    ? "bg-surface font-semibold text-content shadow-sm"
                    : "text-content-muted active:text-content",
                )}
              >
                <IconRobot size={13} className="shrink-0" />
                <span className="truncate">
                  {orderedBots.length > 0
                    ? t("layout.mobile.tabBots", { n: orderedBots.length })
                    : t("layout.mobile.tabBotsEmpty")}
                </span>
                {totalBotApprovals > 0 && (
                  <span
                    aria-label={t("layout.mobile.approvalBadgeLabel", { n: totalBotApprovals })}
                    className="inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-full bg-warning/20 px-1 text-[9.5px] font-bold tabular-nums leading-none text-warning"
                  >
                    {totalBotApprovals}
                  </span>
                )}
                {totalBotNeedsYou > 0 && (
                  <span
                    aria-label={t("layout.mobile.needsYouBadgeLabel", { n: totalBotNeedsYou })}
                    className="inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-full bg-rose-500/18 px-1 text-[9.5px] font-bold tabular-nums leading-none text-rose-500"
                  >
                    {totalBotNeedsYou}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setTab("projects")}
                className={cn(
                  "flex h-7 min-w-0 flex-1 items-center justify-center gap-1 rounded-lg px-1.5 text-[11.5px] font-medium transition-colors",
                  tab === "projects"
                    ? "bg-surface font-semibold text-content shadow-sm"
                    : "text-content-muted active:text-content",
                )}
              >
                <IconStack2 size={13} className="shrink-0" />
                <span className="truncate">
                  {t("layout.mobile.tabProjects", { n: activeProjects.length })}
                </span>
              </button>
            </div>
          </div>
        )}

        {/* Body */}
        <div
          className={cn(
            "min-h-0 flex-1 select-none overflow-y-auto overscroll-contain pt-0.5",
            onPickView || onOpenSettings ? "pb-2" : "pb-safe-3",
          )}
        >
          {searchResults ? (
            searchResults.length === 0 &&
            (!botSearchMatches ||
              (botSearchMatches.bots.length === 0 && botSearchMatches.chats.length === 0)) ? (
              <div className="px-5 py-9 text-center text-xs text-content-subtle">
                {t("layout.mobile.noMatchingThreads")}
              </div>
            ) : (
              <>
                {botSearchMatches &&
                  (botSearchMatches.bots.length > 0 || botSearchMatches.chats.length > 0) && (
                    <>
                      <SectionHeader
                        label={t("layout.mobile.searchBotsSection")}
                        count={botSearchMatches.bots.length + botSearchMatches.chats.length}
                      />
                      <div className="mb-1.5 flex flex-col gap-1 px-2">
                        {botSearchMatches.bots.map((bot) => {
                          const meta = botMetaById.get(bot.id);
                          return (
                            <button
                              key={`bot-hit:${bot.id}`}
                              type="button"
                              onClick={() => handleOpenBotPrimary(bot)}
                              className="flex min-h-[46px] items-center gap-2.5 rounded-xl border border-edge/50 bg-surface-card px-2.5 py-1.5 text-left active:bg-surface-hover/65"
                            >
                              <BotAvatarView
                                avatar={bot.avatar}
                                name={bot.name}
                                size={26}
                                radius={8}
                                paused={bot.paused}
                                status={meta?.avatarStatus}
                              />
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-[13px] font-semibold text-content">
                                  {bot.name}
                                </div>
                                <div className="truncate text-[11px] text-content-subtle">
                                  {describeBotSubtitle(bot)}
                                </div>
                              </div>
                              {meta && meta.pendingApprovalCount > 0 && (
                                <span className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full bg-warning/18 px-1.5 text-[10px] font-semibold text-warning">
                                  <IconShieldLock size={11} />
                                  {meta.pendingApprovalCount}
                                </span>
                              )}
                              {meta && meta.botNeedsYou > 0 && (
                                <span className="inline-flex h-5 shrink-0 items-center gap-0.5 rounded-full border border-rose-500/35 bg-rose-500/15 px-1.5 text-[10px] font-semibold text-rose-500">
                                  <IconAlertCircle size={11} />
                                  {meta.botNeedsYou}
                                </span>
                              )}
                            </button>
                          );
                        })}
                        {botSearchMatches.chats.map(({ bot, session, label }) => (
                          <button
                            key={`bot-chat-hit:${session.id}`}
                            type="button"
                            onClick={() => handleOpenBotChat(bot, session)}
                            className="flex min-h-[44px] items-center gap-2.5 rounded-xl border border-edge/40 bg-surface/75 px-2.5 py-1.5 text-left active:bg-surface-hover/65"
                          >
                            <BotAvatarView avatar={bot.avatar} name={bot.name} size={22} radius={6} />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-[13px] font-medium text-content">
                                {label}
                              </div>
                              <div className="truncate text-[11px] text-content-subtle">
                                {bot.name}
                              </div>
                            </div>
                            <span className="shrink-0 text-[10.5px] tabular-nums text-content-subtle">
                              {formatRelativeTime(session.updatedAt)}
                            </span>
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                {searchResults.length > 0 && (
                  <>
                    <SectionHeader
                      label={t("layout.mobile.searchResultsSection")}
                      count={searchResults.length}
                    />
                    <div className="flex flex-col gap-0.5 px-2">
                      {searchResults.map((s) => renderCard(s, { showProject: true }))}
                    </div>
                  </>
                )}
              </>
            )
          ) : activeProjects.length === 0 && orderedBots.length === 0 ? (
            <div className="px-5 py-9 text-center text-xs leading-relaxed text-content-subtle">
              {t("layout.mobile.noProjectsHint")}
            </div>
          ) : tab === "bots" ? (
            /* Flat Bots tab — rounded card per Bot with chats, archived chats, workers & independent badges */
            <>
              <div className="flex items-center justify-between px-3.5 pb-1 pt-2">
                <span className="text-[11px] font-semibold tracking-[0.02em] text-content-subtle">
                  {t("layout.mobile.botsFlatHeader")} · {orderedBots.length}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    openCreateDialog();
                  }}
                  className="inline-flex h-6 items-center gap-0.5 rounded-md bg-accent/14 px-2 text-[11px] font-semibold text-accent-strong active:opacity-75"
                >
                  <IconPlus size={12} />
                  <span>{t("bots.newBot")}</span>
                </button>
              </div>
              {orderedBots.length === 0 ? (
                <div className="flex flex-col items-center gap-3 px-5 py-9 text-center text-xs leading-relaxed text-content-subtle">
                  <p>{t("layout.mobile.noBotsWorkbenchHint")}</p>
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      openCreateDialog();
                    }}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-accent px-4 text-xs font-semibold text-surface active:opacity-80"
                  >
                    <IconPlus size={14} />
                    <span>{t("bots.newBot")}</span>
                  </button>
                </div>
              ) : (
                <div className="flex flex-col gap-2 px-2">
                  {orderedBots.map((bot) => {
                    const meta = botMetaById.get(bot.id);
                    const chats = meta?.chatSessions ?? EMPTY_BOT_SESSIONS;
                    const archivedChats = meta?.archivedSessions ?? EMPTY_BOT_SESSIONS;
                    const workers = meta?.highlightedWorkers ?? EMPTY_BOT_SESSIONS;
                    const isExpanded = Boolean(expandedBotCards[bot.id]);
                    const visibleChats = isExpanded ? chats : chats.slice(0, PROJECT_PREVIEW_LIMIT);
                    const hasHiddenChats = chats.length > PROJECT_PREVIEW_LIMIT;
                    const isArchiveExpanded = Boolean(expandedBotArchive[bot.id]);
                    const pendingApprovalCount = meta?.pendingApprovalCount ?? 0;
                    const botNeedsYou = meta?.botNeedsYou ?? 0;
                    const firstNeedsYou = meta?.needsYouSummaries[0] ?? null;
                    const runningWorkerCount = meta?.runningWorkerCount ?? 0;

                    return (
                      <section
                        key={bot.id}
                        className={cn(
                          "overflow-hidden rounded-[14px] border bg-surface-card",
                          meta?.isContactActive
                            ? "border-accent/45 shadow-sm"
                            : pendingApprovalCount > 0
                              ? "border-warning/45"
                              : botNeedsYou > 0
                                ? "border-rose-500/35"
                                : "border-edge/65",
                        )}
                      >
                        {/* Bot card header */}
                        <div className="flex items-center gap-1.5 border-b border-edge/45 py-2 pl-2.5 pr-1.5">
                          <button
                            type="button"
                            onClick={() => handleOpenBotPrimary(bot)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left active:opacity-75"
                          >
                            <BotAvatarView
                              avatar={bot.avatar}
                              name={bot.name}
                              size={28}
                              radius={8}
                              paused={bot.paused}
                              status={meta?.avatarStatus}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1">
                                {bot.pinnedAt != null && (
                                  <IconPinnedFilled
                                    size={10}
                                    className="shrink-0 text-accent"
                                    aria-label={t("bots.pin")}
                                  />
                                )}
                                <span className="truncate text-[13px] font-semibold text-content">
                                  {bot.name}
                                </span>
                                {bot.paused && (
                                  <span className="shrink-0 rounded bg-surface-muted px-1 text-[9.5px] text-content-subtle">
                                    {t("bots.paused")}
                                  </span>
                                )}
                              </div>
                              <div
                                className={cn(
                                  "truncate text-[10.5px]",
                                  pendingApprovalCount > 0
                                    ? "font-medium text-warning"
                                    : botNeedsYou > 0
                                      ? "font-medium text-rose-500"
                                      : runningWorkerCount > 0
                                        ? "text-accent-strong"
                                        : "text-content-subtle",
                                )}
                              >
                                {pendingApprovalCount > 0
                                  ? t("bots.approval.sidebarWaiting", { n: pendingApprovalCount })
                                  : botNeedsYou > 0
                                    ? firstNeedsYou
                                      ? t("bots.needsYou.sidebarLine", { title: firstNeedsYou.title })
                                      : t("bots.needsYou.sidebarCount", { n: botNeedsYou })
                                    : runningWorkerCount > 0
                                      ? t("bots.contact.workersActive", { n: runningWorkerCount })
                                      : describeBotSubtitle(bot)}
                              </div>
                            </div>
                          </button>

                          {/* Independent Approval & Needs-You badges */}
                          {pendingApprovalCount > 0 && (
                            <button
                              type="button"
                              aria-label={t("layout.mobile.approvalBadgeLabel", {
                                n: pendingApprovalCount,
                              })}
                              onClick={() => handleOpenBotBlockedSession(bot)}
                              className="inline-flex h-[24px] shrink-0 items-center gap-0.5 rounded-full border border-warning/40 bg-warning/16 px-1.5 text-[10.5px] font-semibold tabular-nums text-warning active:opacity-75"
                            >
                              <IconShieldLock size={11.5} className="shrink-0 animate-pulse" />
                              <span>{pendingApprovalCount}</span>
                            </button>
                          )}
                          {botNeedsYou > 0 && (
                            <button
                              type="button"
                              aria-label={t("layout.mobile.needsYouBadgeLabel", { n: botNeedsYou })}
                              onClick={() => {
                                onClose();
                                void openBotNeedsYou(bot.id, firstNeedsYou?.id);
                              }}
                              className="inline-flex h-[24px] shrink-0 items-center gap-0.5 rounded-full border border-rose-500/40 bg-rose-500/14 px-1.5 text-[10.5px] font-semibold tabular-nums text-rose-500 active:opacity-75"
                            >
                              <IconAlertCircle size={11.5} className="shrink-0" />
                              <span>{botNeedsYou}</span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => handleStartBotChat(bot)}
                            className="flex h-[26px] shrink-0 items-center gap-0.5 rounded-[7px] bg-accent/12 px-2 text-[11px] font-semibold text-accent-strong active:opacity-75"
                          >
                            <IconPlus size={12} />
                            <span>{t("layout.mobile.newShort")}</span>
                          </button>
                          <button
                            type="button"
                            aria-label={t("layout.mobile.moreActions")}
                            onClick={() => openSheet({ kind: "bot", bot })}
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-subtle active:bg-surface-hover active:text-content"
                          >
                            <IconDotsVertical size={15} />
                          </button>
                        </div>

                        {/* Conversation rows */}
                        <div className="flex flex-col gap-0.5 p-1">
                          {visibleChats.length === 0 ? (
                            <button
                              type="button"
                              onClick={() => handleOpenBotPrimary(bot)}
                              className="flex min-h-[42px] items-center gap-2 rounded-lg px-2.5 text-left text-xs text-content-muted active:bg-surface-hover/60"
                            >
                              <IconHome size={13} className="shrink-0 text-content-subtle" />
                              <span>{t("bots.tabs.home")}</span>
                            </button>
                          ) : (
                            visibleChats.map((s, idx) => {
                              const isHome = s.botRole === "home" || s.id === bot.homeSessionId;
                              const isActiveChat = s.id === meta?.effectiveActiveChatId;
                              const isRunningChat = Boolean(runningBySession[s.id]);
                              const hasPendingChat = Boolean(
                                getSessionPendingAttention(
                                  s.id,
                                  pendingApprovals,
                                  pendingPlanApprovalBySession,
                                  pendingQuestionBySession,
                                ),
                              );
                              const unread = unreadBySession[s.id] ?? 0;
                              const label = getBotChatLabel(bot, s, chats, idx);
                              return (
                                <div
                                  key={s.id}
                                  className={cn(
                                    "flex items-stretch rounded-xl border transition-colors",
                                    isActiveChat
                                      ? hasPendingChat
                                        ? "border-warning/60 bg-surface shadow-sm"
                                        : "border-accent/50 bg-surface shadow-sm"
                                      : hasPendingChat
                                        ? "border-warning/30 bg-warning/[0.07]"
                                        : "border-transparent",
                                  )}
                                >
                                  <button
                                    type="button"
                                    onClick={() => handleOpenBotChat(bot, s)}
                                    className="flex min-h-[42px] min-w-0 flex-1 items-center gap-2 rounded-l-xl py-1.5 pl-2.5 pr-1 text-left active:bg-surface-hover/55"
                                  >
                                    <BotChatRoleGlyph
                                      session={s}
                                      isHome={isHome}
                                      isActive={isActiveChat}
                                      isRunning={isRunningChat}
                                      hasPending={hasPendingChat}
                                    />
                                    <span
                                      className={cn(
                                        "min-w-0 flex-1 truncate text-[13px]",
                                        isActiveChat || hasPendingChat
                                          ? "font-semibold text-content"
                                          : "font-medium text-content-muted",
                                      )}
                                    >
                                      {label}
                                    </span>
                                    {hasPendingChat ? (
                                      <span className="shrink-0 rounded-full bg-warning/16 px-1.5 py-[1px] text-[10px] font-semibold text-warning">
                                        {t("layout.mobile.statusWaiting")}
                                      </span>
                                    ) : isRunningChat ? (
                                      <span className="shrink-0 rounded-full bg-accent/12 px-1.5 py-[1px] text-[10px] font-semibold text-accent-strong">
                                        {t("layout.mobile.statusRunning")}
                                      </span>
                                    ) : unread > 0 ? (
                                      <span className="shrink-0 rounded-full bg-success/14 px-1.5 py-[1px] text-[10px] font-semibold text-success tabular-nums">
                                        {unread > 9 ? "9+" : unread}
                                      </span>
                                    ) : (
                                      <span className="shrink-0 text-[10.5px] tabular-nums text-content-subtle">
                                        {formatRelativeTime(s.updatedAt)}
                                      </span>
                                    )}
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={t("layout.mobile.moreActions")}
                                    onClick={() =>
                                      openSheet({
                                        kind: "bot-chat",
                                        bot,
                                        session: s,
                                        isRunning: isRunningChat,
                                      })
                                    }
                                    className="flex w-[32px] shrink-0 items-center justify-center rounded-r-xl text-content-subtle active:bg-surface-hover active:text-content"
                                  >
                                    <IconDotsVertical size={15} />
                                  </button>
                                </div>
                              );
                            })
                          )}

                          {hasHiddenChats && (
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedBotCards((prev) => ({
                                  ...prev,
                                  [bot.id]: !isExpanded,
                                }))
                              }
                              className="flex h-8 w-full items-center justify-center rounded-lg text-[11.5px] font-medium text-content-subtle active:bg-surface-hover/60"
                            >
                              {isExpanded
                                ? t("layout.mobile.collapseShort")
                                : t("layout.mobile.showAllCount", { n: chats.length })}
                            </button>
                          )}

                          {/* Active / awaiting-approval / open Worker quick-jump strip */}
                          {workers.length > 0 && (
                            <div className="mt-0.5 border-t border-edge/40 px-1.5 pb-1 pt-1.5">
                              <div className="mb-1 flex items-center gap-1 px-1 text-[10px] font-semibold text-content-subtle">
                                <IconGitFork size={11} className="shrink-0" />
                                <span>
                                  {t("layout.mobile.botWorkersActive", { n: workers.length })}
                                </span>
                              </div>
                              <div className="flex flex-col gap-1">
                                {workers.map((w) => {
                                  const wPending = waitingSessionIds.has(w.id);
                                  const wRunning = Boolean(runningBySession[w.id]);
                                  const wActive = w.id === activeSessionId;
                                  return (
                                    <button
                                      key={w.id}
                                      type="button"
                                      onClick={() => handleOpenBotWorker(bot, w)}
                                      className={cn(
                                        "flex min-h-[36px] w-full items-center gap-1.5 rounded-lg border px-2 py-1 text-left text-[12px] transition-colors active:opacity-80",
                                        wPending
                                          ? "border-warning/45 bg-warning/10 text-warning"
                                          : wActive
                                            ? "border-accent/55 bg-accent/10 text-content"
                                            : "border-dashed border-edge/80 bg-surface-muted/50 text-content-muted",
                                      )}
                                    >
                                      <span className="shrink-0 rounded bg-content/[0.08] px-1 py-[1px] font-mono text-[9px] font-bold">
                                        {t("bots.workerTabs.prefix")}
                                      </span>
                                      {wPending ? (
                                        <IconShieldLock
                                          size={12}
                                          className="shrink-0 animate-pulse text-warning"
                                        />
                                      ) : wRunning ? (
                                        <IconLoader2
                                          size={12}
                                          className="shrink-0 animate-spin text-accent"
                                        />
                                      ) : (
                                        <IconGitFork
                                          size={11.5}
                                          className="shrink-0 text-content-subtle"
                                        />
                                      )}
                                      <span className="min-w-0 flex-1 truncate font-medium">
                                        {w.title || "Worker"}
                                      </span>
                                      <IconChevronRight
                                        size={12}
                                        className="shrink-0 opacity-60"
                                      />
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          )}

                          {/* Per-Bot collapsible archived chats */}
                          {archivedChats.length > 0 && (
                            <div className="mt-0.5 border-t border-edge/40 pt-1">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedBotArchive((prev) => ({
                                    ...prev,
                                    [bot.id]: !isArchiveExpanded,
                                  }))
                                }
                                className="flex h-8 w-full items-center gap-1.5 rounded-lg px-2 text-left text-[11px] text-content-subtle active:bg-surface-hover/60"
                              >
                                <IconChevronRight
                                  size={12}
                                  className={cn(
                                    "shrink-0 transition-transform",
                                    isArchiveExpanded && "rotate-90",
                                  )}
                                />
                                <IconArchive size={12.5} className="shrink-0" />
                                <span className="flex-1 truncate">
                                  {t("layout.mobile.botArchivedChats", {
                                    n: archivedChats.length,
                                  })}
                                </span>
                              </button>
                              {isArchiveExpanded && (
                                <div className="mt-1 flex flex-col gap-1 px-1 pb-1">
                                  {archivedChats.map((s) => (
                                    <ArchivedRow
                                      key={s.id}
                                      dotColor={bot.avatar.color}
                                      title={getBotChatLabel(bot, s, chats)}
                                      restoreLabel={t("layout.mobile.restoreShort")}
                                      onRestore={() => handleArchiveBotChat(bot, s, false, false)}
                                      onMore={() =>
                                        openSheet({ kind: "archived-bot-chat", bot, session: s })
                                      }
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      </section>
                    );
                  })}
                </div>
              )}
            </>
          ) : tab === "recent" ? (
            <>
              <SectionHeader
                label={t("layout.mobile.pinnedAndRecent")}
                countLabel={
                  totalSessionCount > 0
                    ? `${recentSessions.length} / ${totalSessionCount}`
                    : undefined
                }
              />
              {recentSessions.length === 0 && feedLoading ? (
                <div className="flex items-center justify-center px-5 py-10">
                  <IconLoader2 size={15} className="animate-spin text-accent" />
                </div>
              ) : recentSessions.length === 0 ? (
                <div className="px-5 py-8 text-center text-xs text-content-subtle">
                  {t("layout.mobile.emptyProjectThreads")}
                </div>
              ) : (
                <div className="flex flex-col gap-1 px-2">
                  {recentSessions.map((s) => renderCard(s, { showProject: true }))}
                </div>
              )}

              {/* Direct entry to Bots tab (with independent Approval & Needs-You badges) */}
              {orderedBots.length > 0 && (
                <div className="px-2.5 pt-2.5">
                  <button
                    type="button"
                    onClick={() => setTab("bots")}
                    className={cn(
                      "flex h-[38px] w-full items-center gap-2 rounded-[10px] border px-2.5 text-left text-xs font-medium active:bg-surface-hover/70",
                      totalBotApprovals > 0
                        ? "border-warning/45 bg-warning/[0.06] text-content"
                        : totalBotNeedsYou > 0
                          ? "border-rose-500/35 bg-rose-500/[0.05] text-content"
                          : "border-edge/85 bg-surface/65 text-content-muted",
                    )}
                  >
                    <IconRobot size={14} className="shrink-0 text-content-subtle" />
                    <span className="flex-1 truncate">
                      {t("layout.mobile.browseAllBots", { n: orderedBots.length })}
                    </span>
                    {totalBotApprovals > 0 && (
                      <span
                        aria-label={t("layout.mobile.approvalBadgeLabel", { n: totalBotApprovals })}
                        className="inline-flex h-4.5 min-w-[18px] shrink-0 items-center gap-0.5 rounded-full bg-warning/18 px-1.5 text-[10px] font-semibold tabular-nums text-warning"
                      >
                        <IconShieldLock size={10.5} />
                        {totalBotApprovals}
                      </span>
                    )}
                    {totalBotNeedsYou > 0 && (
                      <span
                        aria-label={t("layout.mobile.needsYouBadgeLabel", { n: totalBotNeedsYou })}
                        className="inline-flex h-4.5 min-w-[18px] shrink-0 items-center gap-0.5 rounded-full border border-rose-500/35 bg-rose-500/14 px-1.5 text-[10px] font-semibold tabular-nums text-rose-500"
                      >
                        <IconAlertCircle size={10.5} />
                        {totalBotNeedsYou}
                      </span>
                    )}
                    <IconChevronRight size={13} className="shrink-0 text-content-subtle" />
                  </button>
                </div>
              )}

              {/* Direct entry to flat Projects tab */}
              {activeProjects.length > 0 && (
                <div className="px-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => setTab("projects")}
                  className="flex h-[38px] w-full items-center gap-2 rounded-[10px] border border-edge/85 bg-surface/65 px-2.5 text-left text-xs font-medium text-content-muted active:bg-surface-hover/70"
                >
                  <IconStack2 size={14} className="shrink-0 text-content-subtle" />
                  <span className="flex-1 truncate">
                    {t("layout.mobile.browseAllProjects", { n: activeProjects.length })}
                  </span>
                  <IconChevronRight size={13} className="shrink-0 text-content-subtle" />
                </button>
              </div>
              )}

              {/* Quiet collapsed archived bin */}
              {archivedCount > 0 && (
                <div className="px-2.5 pt-2">
                  <button
                    type="button"
                    onClick={() => setArchiveOpen((v) => !v)}
                    className="flex h-[38px] w-full items-center gap-1.5 rounded-[10px] border border-dashed border-edge/85 bg-surface/45 px-2.5 text-left text-xs text-content-subtle active:bg-surface-hover/60"
                  >
                    <IconChevronRight
                      size={13}
                      className={cn(
                        "shrink-0 transition-transform",
                        archiveOpen && "rotate-90",
                      )}
                    />
                    <IconArchive size={14} className="shrink-0" />
                    <span className="flex-1 truncate">{t("layout.mobile.archivedSessions")}</span>
                    <span className="tabular-nums">{archivedCount}</span>
                  </button>

                  {archiveOpen && (
                    <div className="mt-1.5 flex flex-col gap-1">
                      {archivedProjects.map((p) => (
                        <ArchivedRow
                          key={p.id}
                          dotColor={projectDisplayColor(p, projectColors)}
                          title={p.name}
                          onMore={() => openSheet({ kind: "archived-project", project: p })}
                        />
                      ))}
                      {archivedGroups.map(({ project, sessions }) => (
                        <div key={project.id} className="flex flex-col gap-1">
                          {sessions.map((s) => (
                            <ArchivedRow
                              key={s.id}
                              dotColor={projectDisplayColor(project, projectColors)}
                              title={s.title}
                              restoreLabel={t("layout.mobile.restoreShort")}
                              onRestore={() => void archiveSession(s.id, false)}
                              onMore={() => openSheet({ kind: "archived-session", session: s })}
                            />
                          ))}
                          {archivedHasMoreByProject[project.id] && (
                            <button
                              type="button"
                              disabled={loadingArchivedByProject[project.id]}
                              onClick={() => void loadMoreArchivedSessions(project.id)}
                              className="flex h-9 w-full items-center justify-center gap-1.5 rounded-lg text-xs text-content-subtle active:bg-surface-hover disabled:opacity-60"
                            >
                              {loadingArchivedByProject[project.id] && (
                                <IconLoader2 size={12} className="animate-spin" />
                              )}
                              {t("layout.loadMore")}
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            /* Flat Projects tab — rounded card per project, zero tree lines or chevrons */
            <>
              <SectionHeader label={t("layout.mobile.projectsFlatHeader")} />
              <div className="flex flex-col gap-2 px-2">
                {activeProjects.map((p) => {
                  const items = sessionsForProject(p.id);
                  const total = projectCountById.get(p.id) ?? items.length;
                  const isExpanded = !!expandedProjCards[p.id];
                  const visibleItems = isExpanded ? items : items.slice(0, PROJECT_PREVIEW_LIMIT);
                  const hasHiddenLocal = items.length > PROJECT_PREVIEW_LIMIT;
                  const hasServerMore = !!sessionsHasMoreByProject[p.id];
                  const projColor = projectDisplayColor(p, projectColors);
                  return (
                    <section
                      key={p.id}
                      className="overflow-hidden rounded-[14px] border border-edge/65 bg-surface-card"
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-edge/45 py-2 pl-3 pr-2.5">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            aria-hidden
                            className="h-2 w-2 shrink-0 rounded-full"
                            style={{ backgroundColor: projColor }}
                          />
                          <span className="truncate text-[13px] font-semibold text-content">
                            {p.name}
                          </span>
                          <span className="shrink-0 text-[11px] tabular-nums text-content-subtle">
                            {total}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => startNewSession(p.id)}
                          className="flex h-[26px] shrink-0 items-center gap-1 rounded-[7px] bg-accent/12 px-2 text-[11px] font-semibold text-accent-strong active:opacity-75"
                        >
                          <IconPlus size={12} />
                          <span>{t("layout.mobile.newShort")}</span>
                        </button>
                      </div>

                      <div className="flex flex-col gap-0.5 p-1">
                        {visibleItems.length === 0 ? (
                          <div className="px-2.5 py-3 text-center text-xs text-content-subtle">
                            {t("layout.mobile.emptyProjectThreads")}
                          </div>
                        ) : (
                          visibleItems.map((s) =>
                            renderCard(s, { showProject: false, compact: true }),
                          )
                        )}

                        {(hasHiddenLocal || (isExpanded && hasServerMore)) && (
                          <div className="flex items-center gap-1 pt-0.5">
                            {hasHiddenLocal && (
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedProjCards((prev) => ({
                                    ...prev,
                                    [p.id]: !isExpanded,
                                  }))
                                }
                                className="flex h-8 flex-1 items-center justify-center rounded-lg text-[11.5px] font-medium text-content-subtle active:bg-surface-hover/60"
                              >
                                {isExpanded
                                  ? t("layout.mobile.collapseShort")
                                  : t("layout.mobile.showAllCount", { n: total })}
                              </button>
                            )}
                            {isExpanded && hasServerMore && (
                              <button
                                type="button"
                                onClick={() => void loadMoreSessions(p.id)}
                                className="flex h-8 flex-1 items-center justify-center rounded-lg text-[11.5px] font-medium text-accent-strong active:bg-surface-hover/60"
                              >
                                {t("layout.loadMore")}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </section>
                  );
                })}
              </div>
            </>
          )}
        </div>

        {/* Bottom navigation dock */}
        {(onPickView || onOpenSettings) && (
          <div className="pb-safe-2 flex shrink-0 items-center gap-2 border-t border-edge/80 bg-surface-muted px-2.5 pt-2">
            {onPickView && (
              <div className="flex min-w-0 flex-1 items-center gap-0.5 rounded-[11px] border border-edge/75 bg-surface-card-well p-0.5">
                {(
                  [
                    { id: "chat", labelKey: "layout.nav.chat", Icon: IconMessage },
                    { id: "bot", labelKey: "layout.nav.bot", Icon: IconRobot },
                    { id: "files", labelKey: "layout.nav.files", Icon: IconFolder },
                    { id: "git", labelKey: "layout.nav.git", Icon: IconGitBranch },
                  ] as const
                ).map(({ id, labelKey, Icon }) => {
                  const active = view === id;
                  const showApprovalDot = id === "chat" && waitingSessionIds.size > 0;
                  const showNeedsDot = id === "bot" && totalBotNeedsYou > 0;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => onPickView(id)}
                      className={cn(
                        "relative flex h-8 min-w-0 flex-1 items-center justify-center gap-1 rounded-[9px] px-1 text-[11px] font-medium transition-colors active:opacity-80",
                        active
                          ? "bg-surface font-semibold text-accent-strong shadow-sm"
                          : "text-content-muted",
                      )}
                    >
                      <Icon size={13.5} className="shrink-0" />
                      <span className="truncate">{t(labelKey)}</span>
                      {showApprovalDot && (
                        <span
                          aria-hidden
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning"
                        />
                      )}
                      {showNeedsDot && (
                        <span
                          aria-hidden
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-500"
                        />
                      )}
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
                className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-[11px] border border-edge/80 bg-surface/85 text-content-muted active:bg-surface-hover"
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

      {/* Bottom ActionSheet / RenameSheet render above the drawer panel. */}
      {sheet && (
        <ActionSheet
          target={sheet}
          armDelete={armDelete}
          armArchiveRunning={armArchiveRunning}
          onArmDelete={() => setArmDelete(true)}
          onArmArchiveRunning={() => setArmArchiveRunning(true)}
          onClose={() => setSheet(null)}
          onTogglePin={(s) => {
            void setSessionPinned(s.id, s.pinnedAt == null);
            setSheet(null);
          }}
          onRename={(s) => {
            setRenaming({ kind: "session", session: s });
            setSheet(null);
          }}
          onArchive={(s) => {
            markRemoved(s.id);
            void archiveSession(s.id, true);
            setSheet(null);
          }}
          onRestoreSession={(s) => {
            void archiveSession(s.id, false);
            setSheet(null);
          }}
          onDeleteSession={(s) => {
            markRemoved(s.id);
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
          onTogglePinBot={(b) => {
            void setBotPinned(b.id, b.pinnedAt == null);
            setSheet(null);
          }}
          onNewBotChat={(b) => {
            setSheet(null);
            handleStartBotChat(b);
          }}
          onOpenBotDetail={(b) => {
            setSheet(null);
            openBotDetail(b.id, "overview");
            onClose();
          }}
          onRenameBotChat={(b, s) => {
            const chats = botMetaById.get(b.id)?.chatSessions ?? EMPTY_BOT_SESSIONS;
            setRenaming({
              kind: "bot-chat",
              bot: b,
              session: s,
              initialTitle: getBotChatLabel(b, s, chats),
            });
            setSheet(null);
          }}
          onArchiveBotChat={(b, s) => {
            setSheet(null);
            handleArchiveBotChat(b, s, true, false);
          }}
          onRestoreBotChat={(b, s, openAfter) => {
            setSheet(null);
            handleArchiveBotChat(b, s, false, openAfter);
          }}
          onDeleteBotChat={(b, s) => {
            setSheet(null);
            void deleteBotChat(b.id, s.id);
          }}
          onReturnToDelegatedParent={(parentSessionId) => {
            setSheet(null);
            void openTab(parentSessionId);
            onPickSession();
          }}
        />
      )}
      {renaming && (
        <RenameSheet
          initialTitle={
            renaming.kind === "bot-chat" ? renaming.initialTitle : renaming.session.title
          }
          onClose={() => setRenaming(null)}
          onSubmit={(title) => {
            if (renaming.kind === "bot-chat") {
              void renameBotChat(renaming.bot.id, renaming.session.id, title);
            } else {
              const targetId = renaming.session.id;
              setFeedSessions((prev) =>
                prev.map((s) => (s.id === targetId ? { ...s, title } : s)),
              );
              void renameSession(targetId, title);
            }
            setRenaming(null);
          }}
        />
      )}
    </div>,
    document.body,
  );
}

/* ── Section header ── */

function SectionHeader({
  label,
  count,
  countLabel,
}: {
  label: string;
  count?: number;
  countLabel?: string;
}) {
  return (
    <div className="flex items-center justify-between px-3.5 pb-1 pt-2 text-[11px] font-semibold tracking-[0.02em] text-content-subtle">
      <span>{label}</span>
      {countLabel ? (
        <span className="tabular-nums">{countLabel}</span>
      ) : count != null ? (
        <span className="tabular-nums">{count}</span>
      ) : null}
    </div>
  );
}

/* ── Flat two-line session card (sibling pick + "…" hit targets) ── */

function SessionCard({
  session,
  active,
  status,
  unreadCount,
  projectName,
  projectColor,
  worktreeLabel,
  compact,
  onPick,
  onMore,
}: {
  session: Session;
  active: boolean;
  status: SessionStatus;
  unreadCount: number;
  projectName?: string;
  projectColor?: string;
  worktreeLabel?: string | null;
  compact?: boolean;
  onPick: () => void;
  onMore: () => void;
}) {
  const { t } = useI18n();
  const { Icon, color } = getProviderIcon(session.providerId);

  const ringClass =
    status === "waiting"
      ? "bg-warning animate-pulse"
      : status === "failed"
        ? "bg-danger"
        : status === "running"
          ? "bg-accent"
          : status === "unread"
            ? "bg-success"
            : "";

  return (
    <div
      className={cn(
        "flex items-stretch rounded-xl border transition-colors",
        active
          ? status === "waiting"
            ? "border-warning/65 bg-surface shadow-sm"
            : "border-accent/50 bg-surface shadow-sm"
          : status === "waiting"
            ? "border-warning/30 bg-warning/[0.07]"
            : status === "failed"
              ? "border-danger/25 bg-danger/[0.06]"
              : "border-transparent bg-transparent",
      )}
    >
      <button
        type="button"
        onClick={onPick}
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2.5 rounded-l-xl pl-2.5 pr-1 text-left active:bg-surface-hover/55",
          compact ? "min-h-[46px] py-1.5" : "min-h-[54px] py-2",
        )}
      >
        <span className="relative flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] border border-edge/65 bg-surface-card">
          <Icon size={15} className={color} />
          {ringClass && (
            <span
              aria-hidden
              className={cn(
                "absolute -bottom-0.5 -right-0.5 h-[9px] w-[9px] rounded-full ring-2",
                active ? "ring-surface" : compact ? "ring-surface-card" : "ring-surface-muted",
                ringClass,
              )}
            />
          )}
        </span>

        <span className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span className="flex min-w-0 items-center gap-1.5">
            {session.pinnedAt != null && (
              <IconPinnedFilled size={10} className="shrink-0 text-accent" aria-label={t("layout.pinned")} />
            )}
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-[13.5px] leading-snug",
                active || status === "waiting"
                  ? "font-semibold text-content"
                  : status === "running"
                    ? "font-medium text-content-muted"
                    : "font-medium text-content",
              )}
            >
              {session.title}
            </span>
            <span className="shrink-0 text-[10.5px] tabular-nums text-content-subtle">
              {formatRelativeTime(session.updatedAt)}
            </span>
          </span>

          <span className="flex min-w-0 items-center gap-1.5 text-[11px] leading-tight text-content-subtle">
            {projectName && (
              <span className="flex max-w-[100px] min-w-0 items-center gap-1">
                {projectColor && (
                  <span
                    aria-hidden
                    className="h-[6px] w-[6px] shrink-0 rounded-full"
                    style={{ backgroundColor: projectColor }}
                  />
                )}
                <span className="truncate">{projectName}</span>
              </span>
            )}
            {worktreeLabel && (
              <span className="flex max-w-[120px] min-w-0 items-center gap-0.5 rounded-[5px] bg-accent/10 px-1.5 py-[1px] text-[10px] font-medium text-accent-strong">
                <IconGitFork size={10} className="shrink-0" />
                <span className="truncate">{worktreeLabel}</span>
              </span>
            )}
            {!projectName && !worktreeLabel && status === "idle" && (
              <span>{t("layout.mobile.localBranch")}</span>
            )}

            {status === "waiting" && (
              <span className="ml-auto flex shrink-0 items-center gap-1 rounded-full bg-warning/15 px-1.5 py-[1px] text-[10.5px] font-semibold text-warning">
                <IconAlertCircle size={11} className="shrink-0" />
                <span>{t("layout.mobile.statusWaiting")}</span>
              </span>
            )}
            {status === "failed" && (
              <span className="ml-auto shrink-0 rounded-full bg-danger/15 px-1.5 py-[1px] text-[10.5px] font-semibold text-danger">
                {t("layout.mobile.statusFailed")}
              </span>
            )}
            {status === "running" && (
              <span className="ml-auto flex shrink-0 items-center gap-1 rounded-full bg-accent/12 px-1.5 py-[1px] text-[10.5px] font-semibold text-accent-strong">
                <IconLoader2 size={10} className="shrink-0 animate-spin" />
                <span>{t("layout.mobile.statusRunning")}</span>
              </span>
            )}
            {status === "unread" && unreadCount > 0 && (
              <span className="ml-auto shrink-0 rounded-full bg-success/14 px-1.5 py-[1px] text-[10.5px] font-semibold text-success tabular-nums">
                {t("layout.mobile.statusUnread", { n: unreadCount > 9 ? "9+" : unreadCount })}
              </span>
            )}
          </span>
        </span>
      </button>

      <button
        type="button"
        aria-label={t("layout.mobile.moreActions")}
        onClick={onMore}
        className="flex w-[34px] shrink-0 items-center justify-center rounded-r-xl text-content-subtle active:bg-surface-hover active:text-content"
      >
        <IconDotsVertical size={16} />
      </button>
    </div>
  );
}

/* ── Archived row — compact flat card with quick restore or "…" sheet ── */

function ArchivedRow({
  dotColor,
  title,
  restoreLabel,
  onRestore,
  onMore,
}: {
  dotColor: string;
  title: string;
  restoreLabel?: string;
  onRestore?: () => void;
  onMore: () => void;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-h-[40px] items-center rounded-[10px] border border-edge/45 bg-surface/50 pl-2.5 opacity-85">
      <span
        aria-hidden
        className="mr-2 h-[7px] w-[7px] shrink-0 rounded-full"
        style={{ backgroundColor: dotColor }}
      />
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-content-muted">{title}</span>
      {onRestore && restoreLabel && (
        <button
          type="button"
          onClick={onRestore}
          className="h-9 shrink-0 px-2 text-[11px] font-semibold text-accent-strong active:opacity-70"
        >
          {restoreLabel}
        </button>
      )}
      <button
        type="button"
        aria-label={t("layout.mobile.archivedActions")}
        onClick={onMore}
        className="flex h-9 w-8 shrink-0 items-center justify-center rounded-r-[10px] text-content-subtle active:bg-surface-hover"
      >
        <IconDotsVertical size={14} />
      </button>
    </div>
  );
}

/* ── Mount/enter animation helper ── */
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
    const timer = setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(timer);
  }, [open, exitMs]);
  return { mounted, entered };
}

/* ── Bottom-sheet shell ── */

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
        className="absolute inset-0 bg-black/45"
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

function BotChatRoleGlyph({
  session,
  isHome,
  isActive,
  isRunning,
  hasPending,
}: {
  session: Session;
  isHome: boolean;
  isActive: boolean;
  isRunning: boolean;
  hasPending: boolean;
}) {
  if (hasPending) {
    return (
      <IconShieldLock size={14} stroke={2} className="shrink-0 animate-pulse text-warning" />
    );
  }
  if (isRunning) {
    return <IconLoader2 size={14} stroke={2} className="shrink-0 animate-spin text-accent" />;
  }
  if (isHome) {
    return (
      <IconHome
        size={14}
        className={cn("shrink-0", isActive ? "text-accent-strong" : "text-content-subtle")}
      />
    );
  }
  if (session.botRole === "channel") {
    return (
      <IconLink
        size={14}
        className={cn("shrink-0", isActive ? "text-emerald-500" : "text-content-subtle")}
      />
    );
  }
  if (session.botRole === "delegated") {
    return (
      <IconArrowDownLeft
        size={14}
        className={cn("shrink-0", isActive ? "text-sky-400" : "text-sky-400/80")}
      />
    );
  }
  return (
    <IconMessageCircle
      size={14}
      className={cn("shrink-0", isActive ? "text-accent-strong" : "text-content-subtle")}
    />
  );
}

/* ── Row action sheet (two-tap delete arm) ── */

function ActionSheet({
  target,
  armDelete,
  armArchiveRunning,
  onArmDelete,
  onArmArchiveRunning,
  onClose,
  onTogglePin,
  onRename,
  onArchive,
  onRestoreSession,
  onDeleteSession,
  onRestoreProject,
  onDeleteProject,
  onTogglePinBot,
  onNewBotChat,
  onOpenBotDetail,
  onRenameBotChat,
  onArchiveBotChat,
  onRestoreBotChat,
  onDeleteBotChat,
  onReturnToDelegatedParent,
}: {
  target: SheetTarget;
  armDelete: boolean;
  armArchiveRunning: boolean;
  onArmDelete: () => void;
  onArmArchiveRunning: () => void;
  onClose: () => void;
  onTogglePin: (s: Session) => void;
  onRename: (s: Session) => void;
  onArchive: (s: Session) => void;
  onRestoreSession: (s: Session) => void;
  onDeleteSession: (s: Session) => void;
  onRestoreProject: (projectId: string) => void;
  onDeleteProject: (projectId: string) => void;
  onTogglePinBot: (bot: Bot) => void;
  onNewBotChat: (bot: Bot) => void;
  onOpenBotDetail: (bot: Bot) => void;
  onRenameBotChat: (bot: Bot, s: Session) => void;
  onArchiveBotChat: (bot: Bot, s: Session) => void;
  onRestoreBotChat: (bot: Bot, s: Session, openAfter: boolean) => void;
  onDeleteBotChat: (bot: Bot, s: Session) => void;
  onReturnToDelegatedParent: (parentSessionId: string) => void;
}) {
  const { t } = useI18n();
  const { entered } = useEnterExit(true, 0);

  let headerTitle = "";
  let body: ReactNode;
  switch (target.kind) {
    case "session": {
      const s = target.session;
      const pinned = s.pinnedAt != null;
      headerTitle = s.title;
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
      headerTitle = s.title;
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
      headerTitle = p.name;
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
    case "bot": {
      const b = target.bot;
      const pinned = b.pinnedAt != null;
      headerTitle = b.name;
      body = (
        <>
          <SheetItem
            icon={<IconPlus size={18} />}
            label={t("bots.tabs.newChat")}
            onClick={() => onNewBotChat(b)}
          />
          <SheetItem
            icon={pinned ? <IconPinnedFilled size={18} /> : <IconPin size={18} />}
            label={pinned ? t("bots.unpin") : t("bots.pin")}
            onClick={() => onTogglePinBot(b)}
          />
          <SheetItem
            icon={<IconSettings size={18} />}
            label={t("layout.mobile.openBotDetail")}
            onClick={() => onOpenBotDetail(b)}
          />
        </>
      );
      break;
    }
    case "bot-chat": {
      const { bot: b, session: s, isRunning } = target;
      const isHome = s.botRole === "home" || s.id === b.homeSessionId;
      const canArchiveOrDelete = !isHome && s.botRole === "chat";
      headerTitle = s.title || b.name;
      body = (
        <>
          <SheetItem
            icon={<IconPencil size={18} />}
            label={t("layout.mobile.rename")}
            onClick={() => onRenameBotChat(b, s)}
          />
          {s.botRole === "delegated" && s.parentSessionId && (
            <SheetItem
              icon={<IconArrowDownLeft size={18} />}
              label={t("layout.mobile.botBackToChat")}
              onClick={() => onReturnToDelegatedParent(s.parentSessionId!)}
            />
          )}
          {canArchiveOrDelete && (
            <>
              {isRunning && armArchiveRunning && (
                <div className="mx-4 my-1 rounded-lg border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
                  {t("layout.mobile.archiveRunningWarn")}
                </div>
              )}
              <SheetItem
                icon={<IconArchive size={18} />}
                label={
                  isRunning && armArchiveRunning
                    ? t("layout.mobile.tapAgainToArchive")
                    : t("layout.archive")
                }
                onClick={() =>
                  isRunning && !armArchiveRunning
                    ? onArmArchiveRunning()
                    : onArchiveBotChat(b, s)
                }
              />
              <SheetItem
                danger
                icon={<IconTrash size={18} />}
                label={armDelete ? t("layout.mobile.tapAgainToDelete") : t("common.delete")}
                onClick={() => (armDelete ? onDeleteBotChat(b, s) : onArmDelete())}
              />
            </>
          )}
        </>
      );
      break;
    }
    case "archived-bot-chat": {
      const { bot: b, session: s } = target;
      headerTitle = s.title || b.name;
      body = (
        <>
          <SheetItem
            icon={<IconMessage size={18} />}
            label={t("layout.mobile.restoreAndOpen")}
            onClick={() => onRestoreBotChat(b, s, true)}
          />
          <SheetItem
            icon={<IconArchive size={18} />}
            label={t("layout.restoreToList")}
            onClick={() => onRestoreBotChat(b, s, false)}
          />
          <SheetItem
            danger
            icon={<IconTrash size={18} />}
            label={armDelete ? t("layout.mobile.tapAgainToDelete") : t("layout.deleteForever")}
            onClick={() => (armDelete ? onDeleteBotChat(b, s) : onArmDelete())}
          />
        </>
      );
      break;
    }
  }

  return (
    <SheetShell entered={entered} onClose={onClose} closeLabel={t("layout.mobile.close")}>
      {headerTitle && (
        <div className="truncate border-b border-edge/55 px-4 pb-2 pt-0.5 text-xs text-content-subtle">
          {headerTitle}
        </div>
      )}
      {body}
    </SheetShell>
  );
}

/* ── Rename sheet ── */

function RenameSheet({
  initialTitle,
  onClose,
  onSubmit,
}: {
  initialTitle: string;
  onClose: () => void;
  onSubmit: (title: string) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initialTitle);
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
