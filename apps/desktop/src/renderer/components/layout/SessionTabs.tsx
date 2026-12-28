import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { cn } from "@renderer/lib/cn.js";
import { IconAlertCircle, IconArrowBackUp, IconX, SpinnerIcon } from "@renderer/lib/icons.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { EMPTY_NEEDS_YOU_SUMMARIES, useBotStore } from "@renderer/stores/botStore.js";
import { BotAvatarView } from "@renderer/components/bots/BotAvatarView.js";
import {
  getBotAttentionSummary,
  hasAnyPendingAttention,
  type PendingPlanMap,
  type PendingQuestionMap,
} from "@renderer/components/bots/botPendingAttention.js";
import type { ApprovalRequestEvent } from "@contracts/runtime";
import type { Session } from "@contracts/session";
import { ProjectAvatar } from "./ProjectAvatar.js";
import { TabInverseCorners } from "./TabBarChrome.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

const EMPTY_BOT_SESSIONS_BY_BOT: Record<string, Session[]> = {};
const EMPTY_ORCH_WORKERS: Record<string, Session> = {};
const EMPTY_RUNNING_BY_SESSION: Record<string, boolean> = {};
const EMPTY_PENDING_APPROVALS: ApprovalRequestEvent[] = [];
const EMPTY_PENDING_PLANS: PendingPlanMap = {};
const EMPTY_PENDING_QUESTIONS: PendingQuestionMap = {};

function useBotTabPendingCount(botId: string | null): number {
  const hasAnyPending = useSessionStore((s) =>
    botId
      ? hasAnyPendingAttention(
          s.pendingApprovals,
          s.pendingPlanApprovalBySession,
          s.pendingQuestionBySession,
        )
      : false,
  );
  const watch = Boolean(botId) && hasAnyPending;
  const botHomeSessionId = useBotStore((s) =>
    watch ? s.bots.find((b) => b.id === botId)?.homeSessionId : undefined,
  );
  const botSessionsByBot = useBotStore((s) =>
    watch ? s.sessionsByBot : EMPTY_BOT_SESSIONS_BY_BOT,
  );
  const orchWorkersById = useSessionStore((s) =>
    watch ? s.orchWorkersById : EMPTY_ORCH_WORKERS,
  );
  const pendingApprovals = useSessionStore((s) =>
    watch ? s.pendingApprovals : EMPTY_PENDING_APPROVALS,
  );
  const pendingPlanApprovalBySession = useSessionStore((s) =>
    watch ? s.pendingPlanApprovalBySession : EMPTY_PENDING_PLANS,
  );
  const pendingQuestionBySession = useSessionStore((s) =>
    watch ? s.pendingQuestionBySession : EMPTY_PENDING_QUESTIONS,
  );

  return useMemo(() => {
    if (!watch || !botId) return 0;
    return getBotAttentionSummary(
      botId,
      botHomeSessionId,
      botSessionsByBot,
      orchWorkersById,
      EMPTY_RUNNING_BY_SESSION,
      pendingApprovals,
      pendingPlanApprovalBySession,
      pendingQuestionBySession,
    ).totalPending;
  }, [
    watch,
    botId,
    botHomeSessionId,
    botSessionsByBot,
    orchWorkersById,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
  ]);
}

function useBotTabNeedsYou(botId: string | null): { count: number; firstTitle: string | null } {
  const count = useBotStore((s) => (botId ? (s.needsYouCounts[botId] ?? 0) : 0));
  const firstTitle = useBotStore((s) => {
    if (!botId || count === 0) return null;
    const list = s.needsYouSummariesByBot[botId] ?? EMPTY_NEEDS_YOU_SUMMARIES;
    return list[0]?.title ?? null;
  });
  return { count, firstTitle };
}

function BotTabAvatar({
  botId,
  running,
  botPendingCount,
  botNeedsYouCount,
}: {
  botId: string;
  running: boolean;
  botPendingCount: number;
  botNeedsYouCount: number;
}) {
  const botContact = useBotStore((s) => s.bots.find((b) => b.id === botId));

  if (!botContact) return null;
  return (
    <span className="relative inline-flex shrink-0 items-center justify-center">
      <BotAvatarView
        avatar={botContact.avatar}
        name={botContact.name}
        size={16}
        radius={5}
      />
      {botPendingCount > 0 ? (
        <span
          aria-hidden
          className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full bg-amber-500 ring-1 ring-surface animate-pulse"
        />
      ) : botNeedsYouCount > 0 ? (
        <span
          aria-hidden
          className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full bg-amber-500 ring-1 ring-surface"
        />
      ) : running ? (
        <span
          aria-hidden
          className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-sky-400 ring-1 ring-surface"
        />
      ) : null}
    </span>
  );
}

function BotTabTrailing({
  botName,
  botPendingCount,
  botNeedsYouCount,
  botNeedsYouTitle,
  isActive,
  unreadCount,
}: {
  botName: string;
  botPendingCount: number;
  botNeedsYouCount: number;
  botNeedsYouTitle: string | null;
  isActive: boolean;
  unreadCount: number;
}) {
  const { t } = useI18n();
  if (botPendingCount > 0) {
    return (
      <span
        className="shrink-0 rounded-full bg-amber-500/20 px-1 text-center text-[9px] font-semibold leading-[14px] text-amber-500 ring-1 ring-amber-500/40 min-w-[14px] group-hover:hidden"
        title={t("bots.approval.sidebarTooltip", { n: botPendingCount })}
      >
        {botPendingCount}
      </span>
    );
  }
  if (botNeedsYouCount > 0) {
    const tooltip = botNeedsYouTitle
      ? t("bots.needsYou.tabTooltip", {
          name: botName,
          n: botNeedsYouCount,
          title: botNeedsYouTitle,
        })
      : t("bots.needsYouBadge", { n: botNeedsYouCount });
    return (
      <span
        className="inline-flex shrink-0 items-center gap-0.5 rounded-full border border-amber-500/35 bg-amber-500/15 px-1 text-center text-[9px] font-semibold leading-[13px] text-amber-500 min-w-[14px] group-hover:hidden"
        title={tooltip}
      >
        <IconAlertCircle size={9} className="shrink-0" aria-hidden />
        {botNeedsYouCount}
      </span>
    );
  }
  if (!isActive && unreadCount > 0) {
    return (
      <span
        className={cn(
          "shrink-0 rounded-full bg-accent px-1 text-center text-[9px] font-medium leading-[14px] text-white",
          "min-w-[14px] group-hover:hidden",
        )}
      >
        {unreadCount > 9 ? "9+" : unreadCount}
      </span>
    );
  }
  return null;
}

/** Session tab chip, rendered inside the titlebar's unified tab strip
 *  (UnifiedTabsBar). The strip itself lives in the titlebar since the
 *  2026-10-31 single-row merge — the old standalone SessionTabs strip below
 *  the titlebar was retired then (its session-only wide-mode variant
 *  included); only this chip and `findSession` remain exported.
 *
 *  Each chip shows the session's title, a running indicator (spinner while
 *  the session has a turn in flight) and a close button. Clicking the chip
 *  body activates it; the × removes it from the strip (the session's
 *  in-flight turn is NOT cancelled — see `closeTab` in the store).
 *  Middle-click closes (browser tab-bar convention). The chip opts out of
 *  the titlebar's window-drag region so dnd-kit reorder drags work. */

interface SortableTabProps {
  session: Session | undefined;
  sessionId: string;
  isActive: boolean;
  /** Visual presentation: "floating" (Plan A rounded pill in muted titlebar)
   *  or "attached" (legacy Chrome-style bottom-merged tab). */
  variant?: "floating" | "attached";
  /** True when this is the leftmost tab in the strip (attached variant only). */
  isFirst?: boolean;
  /** True when a subtle vertical separator should appear at the right edge
   *  between two inactive floating tabs. */
  showDivider?: boolean;
  /** True when the next tab belongs to a different project — adds a slightly
   *  wider cluster gap and a dedicated cross-project separator. */
  groupDividerAfter?: boolean;
  /** Project badge style: "avatar" (colored initial square on the first tab of
   *  a contiguous project cluster), "dot" (compact color dot on subsequent
   *  same-project tabs), or "none" (omitted when every open tab belongs to the
   *  same project already shown in the titlebar's ActiveProjectChip). */
  projectBadgeMode?: "avatar" | "dot" | "none";
  /** True when only 1–2 tabs are open — lifts the max-width cap so short-list
   *  tabs expand cleanly into the free titlebar space instead of truncating. */
  fewTabs?: boolean;
  /** Hover preview callbacks (handled at the strip level so sweeping across
   *  adjacent tabs switches the preview card with zero delay). */
  onHoverEnter?: (node: HTMLDivElement) => void;
  onHoverLeave?: () => void;
  running: boolean;
  /** Background work running past the turn's end — amber pulsing dot on the
   *  chip (deliberately not a spinner: the turn isn't active). */
  backgroundActive?: boolean;
  /** Unread event count for this session (0 = no badge). Rendered as a small
   *  accent-colored count badge on non-active tabs so the user can see which
   *  background tabs have new activity. */
  unreadCount: number;
  /** Split-pane count for the tab's per-tab group (undefined/≤1 = no
   *  badge). Rendered as a small neutral count pill whenever the tab hosts
   *  ≥ 2 sessions — "this tab is a grid of N". */
  sessionCount?: number;
  registerNode: (node: HTMLDivElement | null) => void;
  onActivate: () => void;
  onClose: () => void;
  /** Right-click: opens the session tab context menu at the cursor
   *  (close / close others / close right / close all / open in split). */
  onContextMenu?: (e: React.MouseEvent) => void;
  /** True when the active session lost center focus to a file/plan editor;
   *  morphs the active tab into an animated "click to return" capsule. */
  returnToChat?: boolean;
}

/** A single session tab. Exported so the unified tab bar can render session
 *  tabs inside its own DndContext — `useSortable` binds per-item, so the
 *  same component works under any shared context. */
export function SortableSessionTab({
  session,
  sessionId,
  isActive,
  variant = "floating",
  isFirst = false,
  showDivider = false,
  groupDividerAfter = false,
  projectBadgeMode = "avatar",
  fewTabs = false,
  onHoverEnter,
  onHoverLeave,
  running,
  backgroundActive,
  unreadCount,
  sessionCount,
  registerNode,
  onActivate,
  onClose,
  onContextMenu,
  returnToChat = false,
}: SortableTabProps) {
  const { t } = useI18n();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: sessionId });

  const title = session?.title ?? t("layout.tabUnknownSession");

  // Project identity for the tab: resolved from the store here (not passed
  // down) so the unified tab bar gets the avatar without touching its prop
  // plumbing. Unknown project (worker rows / init race) renders no avatar.
  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const isBotTab = session?.kind === "bot" && Boolean(session.botId);
  const botContactName = useBotStore((s) =>
    isBotTab && session?.botId ? s.bots.find((b) => b.id === session.botId)?.name : undefined,
  );
  const hasBotContact = botContactName !== undefined;
  const botPendingCount = useBotTabPendingCount(
    hasBotContact && session?.botId ? session.botId : null,
  );
  const botNeedsYou = useBotTabNeedsYou(
    hasBotContact && session?.botId ? session.botId : null,
  );
  const project = session
    ? projects.find((p) => p.id === session.projectId)
    : undefined;

  // Provider identity — which agent drives this session (Claude / Pi /
  // Codex / terminal). Migrated from the old titlebar ActiveThreadTitle in
  // the single-row merge so the chip still says what kind of session it is.
  const { Icon: ProviderIcon, color: providerColor } = getProviderIcon(session?.providerId);

  const nodeRef = useRef<HTMLDivElement | null>(null);
  const titleRef = useRef<HTMLSpanElement | null>(null);
  const [titleOverflow, setTitleOverflow] = useState(false);

  // Merge the dnd-kit node ref with our registry ref and local ref.
  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      nodeRef.current = node;
      setNodeRef(node);
      registerNode(node);
    },
    [setNodeRef, registerNode],
  );

  // Only apply the right-edge fade mask when the title actually overflows so
  // short titles stay crisp at their right edge.
  useLayoutEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    const measure = () => {
      const next = el.scrollWidth > el.clientWidth + 1;
      setTitleOverflow((prev) => (prev === next ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [title, isActive, fewTabs, projectBadgeMode, running, returnToChat]);

  // The sortable transform reorders visually during a drag; while dragging
  // the source tab is dimmed and lifted slightly. no-drag: the chip sits in
  // the titlebar's window-drag region, and dnd reorder must win over window
  // dragging on the chip itself.
  const style: React.CSSProperties = {
    WebkitAppRegion: "no-drag",
    transform: CSS.Transform.toString(transform),
    transition,
    ...(isDragging
      ? { zIndex: 10, opacity: 0.6 }
      : undefined),
  } as React.CSSProperties;

  const handleClose = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onClose();
    },
    [onClose],
  );

  // Middle-click closes (browser tab-bar convention); primary mouse-down
  // activates immediately without waiting for mouse-up click (also returns
  // focus from center file/plan preview back to chat when clicking an active tab).
  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button === 1) {
        e.preventDefault();
        onClose();
      } else if (e.button === 0) {
        onActivate();
      }
    },
    [onClose, onActivate],
  );

  const isFloating = variant === "floating";
  const showReturnAffordance = isFloating && isActive && returnToChat;

  return (
    <div
      ref={setRefs}
      style={style}
      {...attributes}
      {...listeners}
      onClick={() => {
        // Fallback if activated via keyboard / without mousedown.
        onActivate();
      }}
      onMouseDown={onMouseDown}
      onMouseEnter={() => {
        if (nodeRef.current && onHoverEnter) onHoverEnter(nodeRef.current);
      }}
      onMouseLeave={() => {
        onHoverLeave?.();
      }}
      onContextMenu={onContextMenu}
      role="tab"
      aria-selected={isActive}
      title={
        showReturnAffordance
          ? t("layout.backToChat")
          : onHoverEnter
            ? undefined
            : project
              ? `${project.name} / ${title}`
              : title
      }
      className={cn(
        "group relative flex cursor-pointer select-none items-center gap-1.5 min-w-0",
        isFloating
          ? cn(
              // 方案 A 悬浮胶囊：激活态优先弹性宽度；1~2 个 Tab 时自动展开吃满空闲空间。
              "h-[30px] px-2 text-[11.5px] transition-all duration-200",
              showReturnAffordance ? "rounded-full" : "rounded-lg",
              isActive
                ? fewTabs
                  ? "min-w-[184px] max-w-[380px] flex-[0_1_auto]"
                  : "min-w-[184px] max-w-[310px] flex-[1.8_0.35_280px]"
                : fewTabs
                  ? "min-w-[116px] max-w-[280px] flex-[0_1_auto]"
                  : "min-w-[116px] max-w-[224px] flex-[1_1_184px]",
              groupDividerAfter && "mr-2.5",
              showReturnAffordance
                ? "session-return-capsule z-10 border border-accent/40 bg-accent/12 font-medium text-content shadow-[0_0_0_1px_rgb(var(--accent)/0.08)] hover:border-accent/65 hover:bg-accent/20 hover:shadow-[0_2px_10px_rgb(var(--accent)/0.16)]"
                : isActive
                  ? "z-10 border border-edge/90 bg-surface font-medium text-content shadow-[0_1px_2px_rgb(15_23_42/0.08)] dark:shadow-[0_1px_3px_rgb(0_0_0/0.3)]"
                  : "border border-transparent text-content-muted hover:bg-surface-hover/65 hover:text-content",
            )
          : cn(
              "h-[34px] max-w-[200px] shrink-0 rounded-t-xl rounded-b-none px-2.5 text-[11px]",
              isActive
                ? "z-10 pb-px bg-surface text-content font-medium border-t border-x border-edge"
                : "text-content-muted hover:text-content hover:bg-surface-hover/50 border-t border-x border-transparent",
            ),
        isDragging && "shadow-lg opacity-80 z-20",
      )}
    >
      {isFloating && isActive && !showReturnAffordance && (
        <span
          aria-hidden
          className="sk-tab-underline pointer-events-none absolute inset-x-2.5 -bottom-px h-[2px] rounded-full bg-accent/90"
        />
      )}
      {showReturnAffordance && (
        <IconArrowBackUp
          size={12}
          stroke={2.2}
          className="session-return-arrow shrink-0 text-accent-strong dark:text-accent"
        />
      )}
      {isFloating && groupDividerAfter && (
        <span
          aria-hidden
          className="pointer-events-none absolute -right-[7px] top-[6px] bottom-[6px] w-px bg-edge"
        />
      )}
      {isFloating && !groupDividerAfter && !isActive && showDivider && (
        <span
          aria-hidden
          className="pointer-events-none absolute -right-[2px] top-[7px] bottom-[7px] w-px bg-edge/75 transition-opacity group-hover:opacity-0"
        />
      )}
      {!isFloating && isActive && <TabInverseCorners showLeft={!isFirst} />}
      {/* Project identity leads the tab: hidden when every open tab belongs to
          the same project already shown in ActiveProjectChip ("none"); in
          multi-project strips the first tab of a contiguous cluster shows the
          colored initial badge and subsequent same-project tabs collapse to a
          compact color dot. */}
      {project &&
        projectBadgeMode !== "none" &&
        (projectBadgeMode === "dot" ? (
          <span
            aria-hidden
            className="h-1.5 w-1.5 shrink-0 rounded-full opacity-85"
            style={{ backgroundColor: projectDisplayColor(project, projectColors) }}
          />
        ) : (
          <ProjectAvatar
            name={project.name}
            color={projectDisplayColor(project, projectColors)}
          />
        ))}
      {/* Provider / running slot — running spinner replaces the provider icon
          in-place so starting a turn never shrinks the title by another 18px.
          Background-only work adds a tiny corner dot over the provider icon. */}
      {hasBotContact && session?.botId ? (
        <BotTabAvatar
          botId={session.botId}
          running={running}
          botPendingCount={botPendingCount}
          botNeedsYouCount={botNeedsYou.count}
        />
      ) : running ? (
        <SpinnerIcon size={12} className="shrink-0 animate-spin text-accent" />
      ) : (
        <span className="relative inline-flex shrink-0 items-center justify-center">
          <ProviderIcon size={12} className={cn("shrink-0", providerColor)} />
          {backgroundActive && (
            <span
              aria-hidden
              className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-warning ring-1 ring-surface"
            />
          )}
        </span>
      )}
      {/* Title fills every free pixel of the chip (flex-1). Uses a soft right
          fade mask when overflowing instead of "..." to reclaim ~12px. */}
      <span
        ref={titleRef}
        className={cn(
          "min-w-0 flex-1 overflow-hidden whitespace-nowrap",
          isFloating ? titleOverflow && "tab-title-fade" : "truncate",
        )}
      >
        {botContactName !== undefined
          ? session?.botRole === "chat" && title && title !== "New session"
            ? `${botContactName} · ${title}`
            : botContactName
          : title}
      </span>
      {showReturnAffordance && (
        <span className="shrink-0 rounded-full bg-accent/18 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-accent-strong dark:text-accent">
          {t("layout.returnToChatPill")}
        </span>
      )}
      {/* Split-pane count — the tab hosts N sessions (per-tab split grid).
          Always visible (unlike the unread badge); ≤1 renders nothing. */}
      {sessionCount != null && sessionCount >= 2 && (
        <span className="shrink-0 rounded-full bg-surface-hover px-1.5 text-center text-[9px] font-medium leading-[14px] tabular-nums text-content-subtle">
          {sessionCount}
        </span>
      )}
      {/* Bot pending approval badge + unread badge: isolated so non-Bot tabs
          never subscribe to Bot session/worker/approval slices. */}
      {hasBotContact && session?.botId ? (
        <BotTabTrailing
          botName={botContactName ?? "Bot"}
          botPendingCount={botPendingCount}
          botNeedsYouCount={botNeedsYou.count}
          botNeedsYouTitle={botNeedsYou.firstTitle}
          isActive={isActive}
          unreadCount={unreadCount}
        />
      ) : (
        !isActive &&
        unreadCount > 0 && (
          <span
            className={cn(
              "shrink-0 rounded-full bg-accent px-1 text-center text-[9px] font-medium leading-[14px] text-white",
              "min-w-[14px] group-hover:hidden",
            )}
          >
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )
      )}
      {/* Close button:
          - Active floating tab & attached tab: inline in flow (always visible).
          - Inactive floating tab: overlaid on the right edge with a soft
            background gradient on hover — zero layout cost when idle (+22px
            for the title) and zero hover jump when revealed. */}
      {isFloating && !isActive ? (
        <span
          className={cn(
            "pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 flex h-[22px] items-center rounded-r-md pl-3 pr-0.5 opacity-0 transition-opacity",
            "bg-gradient-to-r from-transparent via-surface-hover/90 to-surface-hover",
            "group-hover:pointer-events-auto group-hover:opacity-100",
          )}
        >
          <button
            type="button"
            aria-label={t("layout.closeTab")}
            onClick={handleClose}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.stopPropagation()}
            className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-black/10 dark:hover:bg-white/15 hover:text-content"
          >
            <IconX size={11} />
          </button>
        </span>
      ) : (
        <button
          type="button"
          aria-label={t("layout.closeTab")}
          onClick={handleClose}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.stopPropagation()}
          className={cn(
            "ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-all hover:bg-black/10 dark:hover:bg-white/15 hover:text-content",
            isActive
              ? "opacity-100"
              : "opacity-0 pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100",
          )}
        >
          <IconX size={11} />
        </button>
      )}
    </div>
  );
}

/** Find a session across the per-project cache by id, falling back to the
 *  global pinned bucket (pinned rows leave their project's list) and the
 *  stream sidebar's cross-project aggregate (a `session.listAll` page-2+
 *  row exists ONLY there — without the fallback its tab renders
 *  "(unknown)"). The optional workersById map (orch-worker sub-sessions,
 *  fetched on demand by the orchestration panel's "open worker" action) is
 *  the final fallback — worker rows live in no list cache by design.
 *  Returns undefined if none has it (init race / unknown id).
 *  Exported for the unified tab bar, which resolves session rows the same
 *  way. */
export function findSession(
  sessionsByProject: Record<string, Session[]>,
  pinnedSessions: Session[],
  streamSessions: Session[],
  id: string,
  workersById?: Record<string, Session>,
): Session | undefined {
  for (const list of Object.values(sessionsByProject)) {
    if (!list) continue;
    const hit = list.find((s) => s.id === id);
    if (hit) return hit;
  }
  const pinnedHit = pinnedSessions.find((s) => s.id === id);
  if (pinnedHit) return pinnedHit;
  const streamHit = streamSessions.find((s) => s.id === id);
  if (streamHit) return streamHit;
  return workersById?.[id];
}
