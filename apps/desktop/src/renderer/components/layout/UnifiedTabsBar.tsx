import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  DndContext,
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  horizontalListSortingStrategy,
  rectSortingStrategy,
} from "@dnd-kit/sortable";
import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconClipboard,
  IconLayoutColumns,
  IconLayoutGrid,
  IconList,
  IconPlus,
  IconSearch,
  IconStack2,
  IconX,
  SpinnerIcon,
} from "@renderer/lib/icons.js";
import { parsePluginPanelTabKey } from "@contracts/ipc";
import { PluginIcon } from "@renderer/components/plugins/PluginIcon.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { basename, dirname, relativePath } from "@renderer/lib/path.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { useCursorAnchor } from "@renderer/hooks/useCursorAnchor.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { useActiveFileWorkspace } from "@renderer/lib/activeWorkspace.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import {
  useSessionStore,
  orchRunningAnchors,
  selectBackgroundActiveSig,
  activeTabsModeSplitRoot,
  isCenterEditorFocused,
} from "@renderer/stores/sessionStore.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import {
  getBotAttentionSummary,
  hasAnyPendingAttention,
} from "@renderer/components/bots/botPendingAttention.js";
import { resolveBotIdForSession } from "@renderer/components/bots/botWorkerTabsLayout.js";
import { NewSessionMenu } from "./NewSessionMenu.js";
import { ProjectAvatar } from "./ProjectAvatar.js";
import { TabBarChevronButton, TabInverseCorners } from "./TabBarChrome.js";
import { BotTabAvatar, SortableSessionTab, findSession } from "./SessionTabs.js";
import {
  MENU_ITEM_CLASS,
  MENU_POPUP_CLASS,
  PLAN_TAB_KEY,
  SortableFileTab,
  FileTabContextMenu,
  useDirtyFiles,
  useIdeCloseGuard,
} from "../ide/OpenTabsBar.js";
import { resolveShortcut, acceleratorToDisplayString } from "@renderer/lib/shortcuts.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

/** Stable empty array so selectors never return a fresh [] (Zustand Object.is rule). */
const EMPTY_OPEN_FILES: string[] = [];

/** Retained for compatibility — always false under floating pill tabs. */
export function useIsFirstTabActive(): boolean {
  return false;
}

/* ───────────────────────── 顶部通栏：会话 Tab 栏 ───────────────────────── */

/** Top titlebar session tab strip (Plan A: floating rounded pills on the muted
 *  titlebar frame). Dedicated solely to session tabs so wide titlebar space is
 *  never crowded by editor file tabs (file/plan tabs live in CenterFileSubbar
 *  inside the center pane and only appear on demand).
 *
 *  Each tab has a fixed width (180px) and only shrinks equally (down to 104px,
 *  then horizontal scroll with ‹/› chevrons) when space is insufficient.
 *
 *  Layout:
 *   [‹] [floating session tabs (fixed 180px, shrink to 104px)] [›] [+ ⌄] [N ⌄] [min 44px drag zone] */
export function UnifiedTabsBar() {
  const { t } = useI18n();
  const tabs = useSessionStore((s) => s.openTabs);
  const activeId = useSessionStore((s) => s.activeSessionId);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const streamSessions = useSessionStore((s) => s.streamSessions);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const backgroundSig = useSessionStore(selectBackgroundActiveSig);
  const backgroundActiveSet = useMemo(() => {
    const out = new Set<string>();
    if (!backgroundSig) return out;
    for (const part of backgroundSig.split("|")) {
      if (!part) continue;
      const idx = part.lastIndexOf(":");
      if (idx > 0 && part.slice(idx + 1) !== "00") out.add(part.slice(0, idx));
    }
    return out;
  }, [backgroundSig]);
  const orchRunsBySession = useSessionStore((s) => s.orchRunsBySession);
  const orchAnchors = useMemo(() => orchRunningAnchors(orchRunsBySession), [orchRunsBySession]);
  const unreadBySession = useSessionStore((s) => s.unreadBySession);
  const closeTab = useSessionStore((s) => s.closeTab);
  const reorderTab = useSessionStore((s) => s.reorderTab);
  const groupTabsByProject = useSessionStore((s) => s.groupTabsByProject);
  const splitGroupsBySession = useSessionStore((s) => s.splitGroupsBySession);
  const activeSplitRootId = useSessionStore((s) => s.activeSplitRootId);

  const activeRootId = useMemo(
    () =>
      activeTabsModeSplitRoot({
        activeSessionId: activeId,
        activeSplitRootId,
        openTabs: tabs,
        splitGroupsBySession,
      }),
    [activeId, activeSplitRootId, tabs, splitGroupsBySession],
  );

  const editorFocused = useSessionStore(isCenterEditorFocused);

  const displayedIdFor = useCallback(
    (id: string) => {
      if (id === activeRootId && activeId && splitGroupsBySession[id]?.includes(activeId)) {
        return activeId;
      }
      return id;
    },
    [activeRootId, activeId, splitGroupsBySession],
  );

  const activateSessionTab = useCallback((id: string) => {
    const st = useSessionStore.getState();
    if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
    if (st.leftPeekOpen) st.setLeftPeekOpen(false);
    if (st.rightPeekOpen) st.setRightPeekOpen(false);
    if (st.planTabActiveBySession[id]) st.setPlanTabActive(id, false);
    if (st.centerTabFocus !== "chat") st.setCenterTabFocus("chat");
    const currentRoot = activeTabsModeSplitRoot(st);
    if (currentRoot !== id) {
      void st.selectSession(id, { splitRootId: st.splitGroupsBySession[id] ? id : null });
    }
  }, []);

  const [sessionCtx, setSessionCtx] = useState<{ id: string; x: number; y: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const tabNodes = useRef<Map<string, HTMLDivElement>>(new Map());
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  // Instant hover preview card controller:
  // - First hover waits 150ms so casual pointer crossings don't flash.
  // - While already open, moving to a sibling tab swaps immediately (0ms).
  // - Leaving waits 120ms so crossing the 3px gap between tabs stays seamless.
  const [hoverPreview, setHoverPreview] = useState<{
    id: string;
    left: number;
    top: number;
  } | null>(null);
  const hoverOpenRef = useRef(false);
  const hoverShowTimer = useRef<number | null>(null);
  const hoverHideTimer = useRef<number | null>(null);

  const clearHoverTimers = useCallback(() => {
    if (hoverShowTimer.current != null) {
      window.clearTimeout(hoverShowTimer.current);
      hoverShowTimer.current = null;
    }
    if (hoverHideTimer.current != null) {
      window.clearTimeout(hoverHideTimer.current);
      hoverHideTimer.current = null;
    }
  }, []);

  const hideHoverImmediate = useCallback(() => {
    clearHoverTimers();
    hoverOpenRef.current = false;
    setHoverPreview(null);
  }, [clearHoverTimers]);

  const handleTabHoverEnter = useCallback(
    (id: string, node: HTMLDivElement) => {
      if (hoverHideTimer.current != null) {
        window.clearTimeout(hoverHideTimer.current);
        hoverHideTimer.current = null;
      }
      const openNow = () => {
        const rect = node.getBoundingClientRect();
        const cardWidth = 304;
        const left = Math.min(window.innerWidth - cardWidth - 12, Math.max(12, rect.left));
        hoverOpenRef.current = true;
        setHoverPreview({ id, left, top: rect.bottom + 8 });
      };
      if (hoverShowTimer.current != null) {
        window.clearTimeout(hoverShowTimer.current);
        hoverShowTimer.current = null;
      }
      if (hoverOpenRef.current) {
        openNow();
      } else {
        hoverShowTimer.current = window.setTimeout(openNow, 150);
      }
    },
    [],
  );

  const handleTabHoverLeave = useCallback(() => {
    if (hoverShowTimer.current != null) {
      window.clearTimeout(hoverShowTimer.current);
      hoverShowTimer.current = null;
    }
    hoverHideTimer.current = window.setTimeout(() => {
      hoverOpenRef.current = false;
      setHoverPreview(null);
    }, 120);
  }, []);

  useEffect(() => () => clearHoverTimers(), [clearHoverTimers]);
  useEffect(() => {
    if (sessionCtx) hideHoverImmediate();
  }, [sessionCtx, hideHoverImmediate]);

  const recomputeScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 1);
  }, []);

  useEffect(() => {
    recomputeScrollState();
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => recomputeScrollState());
    ro.observe(el);
    return () => ro.disconnect();
  }, [tabs.length, recomputeScrollState]);

  useLayoutEffect(() => {
    recomputeScrollState();
  }, [tabs, recomputeScrollState]);

  useEffect(() => {
    if (!activeRootId) return;
    let raf1 = 0;
    let raf2 = 0;
    let timer = 0;
    const scrollTabIntoView = () => {
      const node = tabNodes.current.get(activeRootId);
      const el = scrollRef.current;
      if (!node || !el) return;
      const nodeRect = node.getBoundingClientRect();
      const viewRect = el.getBoundingClientRect();
      const BUFFER = 10;
      if (nodeRect.left < viewRect.left + 1) {
        el.scrollBy({ left: nodeRect.left - viewRect.left - 4, behavior: "smooth" });
      } else if (nodeRect.right > viewRect.right - BUFFER) {
        el.scrollBy({ left: nodeRect.right - viewRect.right + BUFFER, behavior: "smooth" });
      }
    };
    const run = () => {
      scrollTabIntoView();
      timer = window.setTimeout(() => {
        scrollTabIntoView();
        recomputeScrollState();
      }, 260);
    };
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(run);
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (timer) clearTimeout(timer);
    };
  }, [activeRootId, tabs.length, recomputeScrollState]);

  const scrollByPage = useCallback((dir: 1 | -1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(200, el.clientWidth * 0.75), behavior: "smooth" });
  }, []);

  const onWheel = useCallback((e: React.WheelEvent) => {
    const el = scrollRef.current;
    if (!el) return;
    if (e.deltaY !== 0 && e.deltaX === 0) {
      el.scrollLeft += e.deltaY;
    }
  }, []);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 120, tolerance: 8 } }),
  );

  const onDragEnd = useCallback(
    (e: DragEndEvent) => {
      const { active, over } = e;
      if (!over || active.id === over.id) return;
      const from = tabs.indexOf(String(active.id));
      const to = tabs.indexOf(String(over.id));
      if (from !== -1 && to !== -1) reorderTab(from, to);
    },
    [tabs, reorderTab],
  );

  const resolvedTabs = useMemo(
    () =>
      tabs.map((id) => {
        const displayId = displayedIdFor(id);
        const sess = findSession(
          sessionsByProject,
          pinnedSessions,
          streamSessions,
          displayId,
          orchWorkersById,
        );
        const rootSess =
          displayId === id
            ? sess
            : findSession(
                sessionsByProject,
                pinnedSessions,
                streamSessions,
                id,
                orchWorkersById,
              );
        return {
          id,
          displayId,
          sess,
          projectId: rootSess?.projectId ?? sess?.projectId,
        };
      }),
    [tabs, displayedIdFor, sessionsByProject, pinnedSessions, streamSessions, orchWorkersById],
  );

  // True when tabs belonging to the same project are split across non-adjacent
  // positions (e.g. after manual drag-reordering), so the user can re-group
  // them in one click.
  const isScattered = useMemo(() => {
    const seen = new Set<string>();
    let prevKey: string | null = null;
    for (const entry of resolvedTabs) {
      const key = entry.projectId ?? `__unknown__:${entry.id}`;
      if (key !== prevKey) {
        if (seen.has(key)) return true;
        seen.add(key);
        prevKey = key;
      }
    }
    return false;
  }, [resolvedTabs]);

  const closeSessionTabs = useCallback(
    (ids: readonly string[]) => {
      for (const id of ids) void closeTab(id);
    },
    [closeTab],
  );
  const sessionCtxActions = useMemo<SessionTabContextMenuActions>(
    () => ({
      close: (id) => void closeTab(id),
      closeOthers: (id) => closeSessionTabs(tabs.filter((x) => x !== id)),
      closeRight: (id) => closeSessionTabs(tabs.slice(tabs.indexOf(id) + 1)),
      closeAll: () => closeSessionTabs([...tabs]),
      closeProject: (id) => {
        const targetProj = resolvedTabs.find((r) => r.id === id)?.projectId;
        if (!targetProj) return;
        closeSessionTabs(resolvedTabs.filter((r) => r.projectId === targetProj).map((r) => r.id));
      },
      closeOtherProjects: (id) => {
        const targetProj = resolvedTabs.find((r) => r.id === id)?.projectId;
        if (!targetProj) return;
        closeSessionTabs(resolvedTabs.filter((r) => r.projectId !== targetProj).map((r) => r.id));
      },
      groupByProject: () => groupTabsByProject(),
      openInSplit: (id) => void useSessionStore.getState().addToSplit(id),
    }),
    [tabs, resolvedTabs, closeTab, closeSessionTabs, groupTabsByProject],
  );

  const ctxMeta = useMemo(() => {
    if (!sessionCtx) {
      return { sameProjectCount: 0, hasOtherProjects: false };
    }
    const targetProj = resolvedTabs.find((r) => r.id === sessionCtx.id)?.projectId;
    if (!targetProj) return { sameProjectCount: 0, hasOtherProjects: false };
    let sameProjectCount = 0;
    let hasOtherProjects = false;
    for (const r of resolvedTabs) {
      if (r.projectId === targetProj) sameProjectCount += 1;
      else hasOtherProjects = true;
    }
    return { sameProjectCount, hasOtherProjects };
  }, [sessionCtx, resolvedTabs]);

  // When every open tab belongs to the same project, ActiveProjectChip on the
  // left already identifies that project — omit the redundant per-tab badge to
  // reclaim ~20px for the session title. Multi-project strips restore it.
  const isSingleProjectStrip = useMemo(() => {
    const projectIds = new Set<string>();
    for (const r of resolvedTabs) {
      if (r.projectId) projectIds.add(r.projectId);
    }
    return projectIds.size <= 1;
  }, [resolvedTabs]);

  const hoveredEntry = useMemo(
    () => (hoverPreview ? resolvedTabs.find((r) => r.id === hoverPreview.id) ?? null : null),
    [hoverPreview, resolvedTabs],
  );

  // Aggregate background Bot attention across OTHER sessions so collapsed
  // sidebars never hide pending approvals or needs-you reminders.
  const activeDisplayId = activeRootId ? displayedIdFor(activeRootId) : activeId;
  const activeSession = useMemo(() => {
    if (!activeDisplayId) return undefined;
    return findSession(
      sessionsByProject,
      pinnedSessions,
      streamSessions,
      activeDisplayId,
      orchWorkersById,
    );
  }, [activeDisplayId, sessionsByProject, pinnedSessions, streamSessions, orchWorkersById]);
  const bots = useBotStore((s) => s.bots);
  const botSessionsByBot = useBotStore((s) => s.sessionsByBot);
  const needsYouCounts = useBotStore((s) => s.needsYouCounts);
  const workerOriginsById = useBotStore((s) => s.workerOriginsById);
  const lastActiveChatByBot = useBotStore((s) => s.lastActiveChatByBot);
  const activeBotId = useMemo(() => {
    if (!activeSession) return null;
    return resolveBotIdForSession(activeSession, bots, (id) => {
      const direct = orchWorkersById[id];
      if (direct) return direct;
      for (const list of Object.values(botSessionsByBot)) {
        const hit = list.find((x) => x.id === id);
        if (hit) return hit;
      }
      return null;
    });
  }, [activeSession, bots, orchWorkersById, botSessionsByBot]);

  // Keep the owning Bot's tab highlighted in the top Titlebar while inspecting
  // one of its `bot-worker` sessions (which intentionally stay outside `openTabs`).
  const effectiveActiveRootId = useMemo(() => {
    if (activeRootId && tabs.includes(activeRootId)) return activeRootId;
    if (activeBotId && activeId) {
      const origin = workerOriginsById[activeId];
      if (origin && tabs.includes(origin)) return origin;
      const lastChat = lastActiveChatByBot[activeBotId];
      if (lastChat && tabs.includes(lastChat)) return lastChat;
      const matchingTab = resolvedTabs.find(
        (r) => r.sess?.kind === "bot" && r.sess.botId === activeBotId,
      );
      if (matchingTab) return matchingTab.id;
    }
    return activeRootId;
  }, [activeRootId, tabs, activeBotId, activeId, workerOriginsById, lastActiveChatByBot, resolvedTabs]);

  const isTabActive = useCallback(
    (id: string) => id === effectiveActiveRootId,
    [effectiveActiveRootId],
  );

  const activeIndex = useMemo(
    () => tabs.findIndex((id) => isTabActive(id)),
    [tabs, isTabActive],
  );
  const botHasAnyPending = useSessionStore((s) =>
    hasAnyPendingAttention(
      s.pendingApprovals,
      s.pendingPlanApprovalBySession,
      s.pendingQuestionBySession,
    ),
  );
  const pendingApprovals = useSessionStore((s) => s.pendingApprovals);
  const pendingPlanApprovalBySession = useSessionStore((s) => s.pendingPlanApprovalBySession);
  const pendingQuestionBySession = useSessionStore((s) => s.pendingQuestionBySession);

  const otherAttentionCount = useMemo(() => {
    let total = 0;
    for (const bot of bots) {
      if (bot.id === activeBotId) continue;
      if (botHasAnyPending) {
        total += getBotAttentionSummary(
          bot.id,
          bot.homeSessionId,
          botSessionsByBot,
          orchWorkersById,
          runningBySession,
          pendingApprovals,
          pendingPlanApprovalBySession,
          pendingQuestionBySession,
        ).totalPending;
      }
      total += needsYouCounts[bot.id] ?? 0;
    }
    return total;
  }, [
    bots,
    activeBotId,
    botHasAnyPending,
    botSessionsByBot,
    orchWorkersById,
    runningBySession,
    pendingApprovals,
    pendingPlanApprovalBySession,
    pendingQuestionBySession,
    needsYouCounts,
  ]);

  return (
    <div
      role="tablist"
      aria-label={t("layout.tabStripAria")}
      className="relative z-10 flex min-w-0 flex-1 items-center gap-1 self-stretch overflow-hidden"
    >
      {canScrollLeft && (
        <TabBarChevronButton
          dir="left"
          onClick={() => scrollByPage(-1)}
          title={t("ide.editor.scrollTabsLeft")}
        />
      )}

      {/* 弹性 Tab 轨道：有空余时每个 Tab 保持固定宽度，空间不足时等比收缩，触底后横向滚动 */}
      <div className="relative flex h-full min-w-0 flex-[0_1_auto] items-center">
        <div
          ref={scrollRef}
          onScroll={recomputeScrollState}
          onWheel={onWheel}
          className="no-scrollbar flex h-full min-w-0 items-center gap-[3px] overflow-x-auto px-0.5"
        >
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragStart={hideHoverImmediate}
            onDragEnd={onDragEnd}
          >
            <SortableContext items={tabs} strategy={horizontalListSortingStrategy}>
              {resolvedTabs.map(({ id, displayId, sess, projectId }, idx) => {
                const active = isTabActive(id);
                const prevProjectId = idx > 0 ? resolvedTabs[idx - 1].projectId : undefined;
                const nextProjectId =
                  idx < resolvedTabs.length - 1 ? resolvedTabs[idx + 1].projectId : undefined;
                const sameAsPrev = projectId != null && projectId === prevProjectId;
                const groupDividerAfter =
                  idx < resolvedTabs.length - 1 &&
                  projectId !== nextProjectId &&
                  (projectId != null || nextProjectId != null);
                const showDivider =
                  !groupDividerAfter &&
                  !active &&
                  idx < resolvedTabs.length - 1 &&
                  idx !== activeIndex - 1;
                return (
                  <SortableSessionTab
                    key={id}
                    variant="floating"
                    showDivider={showDivider}
                    groupDividerAfter={groupDividerAfter}
                    projectBadgeMode={
                      isSingleProjectStrip ? "none" : sameAsPrev ? "dot" : "avatar"
                    }
                    onHoverEnter={(node) => handleTabHoverEnter(id, node)}
                    onHoverLeave={handleTabHoverLeave}
                    session={sess}
                    sessionId={id}
                    isActive={active}
                    returnToChat={active && editorFocused}
                    running={!!runningBySession[displayId] || orchAnchors[displayId] != null}
                    backgroundActive={
                      !runningBySession[displayId] &&
                      orchAnchors[displayId] == null &&
                      backgroundActiveSet.has(displayId)
                    }
                    unreadCount={unreadBySession[displayId] ?? 0}
                    sessionCount={splitGroupsBySession[id]?.length}
                    registerNode={(node) => {
                      if (node) tabNodes.current.set(id, node);
                      else tabNodes.current.delete(id);
                    }}
                    onActivate={() => activateSessionTab(id)}
                    onClose={() => {
                      hideHoverImmediate();
                      void closeTab(id);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      hideHoverImmediate();
                      setSessionCtx({ id, x: e.clientX, y: e.clientY });
                    }}
                  />
                );
              })}
            </SortableContext>
          </DndContext>
        </div>

        {canScrollLeft && (
          <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-5 bg-gradient-to-r from-surface-muted to-transparent" />
        )}
        {canScrollRight && (
          <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-5 bg-gradient-to-l from-surface-muted to-transparent" />
        )}
      </div>

      {canScrollRight && (
        <TabBarChevronButton
          dir="right"
          onClick={() => scrollByPage(1)}
          title={t("ide.editor.scrollTabsRight")}
        />
      )}

      {/* 紧随 Tab 后的新建会话分割按钮 (+ / ⌄) */}
      <NewSessionTabButton hasLeadingTabs={tabs.length > 0} />

      {/* 已打开会话 / 后台提醒速查弹窗 (N ⌄) */}
      {(tabs.length >= 2 || otherAttentionCount > 0) && (
        <AllSessionTabsPopover
          tabs={tabs}
          activeRootId={effectiveActiveRootId}
          otherAttentionCount={otherAttentionCount}
          displayedIdFor={displayedIdFor}
          runningBySession={runningBySession}
          orchAnchors={orchAnchors}
          backgroundActiveSet={backgroundActiveSet}
          unreadBySession={unreadBySession}
          isScattered={isScattered}
          onGroupByProject={groupTabsByProject}
          onSelect={activateSessionTab}
          onCloseTab={(id) => void closeTab(id)}
          onCloseTabs={closeSessionTabs}
        />
      )}

      {/* 强制保留的窗口拖拽留白区（继承 Titlebar 的 -webkit-app-region: drag） */}
      <div className="h-full min-w-[44px] flex-[1_0_44px]" aria-hidden />

      <SessionTabContextMenu
        ctxMenu={sessionCtx}
        onClose={() => setSessionCtx(null)}
        actions={sessionCtxActions}
        total={tabs.length}
        isLast={sessionCtx != null && tabs.indexOf(sessionCtx.id) === tabs.length - 1}
        isScattered={isScattered}
        sameProjectCount={ctxMeta.sameProjectCount}
        hasOtherProjects={ctxMeta.hasOtherProjects}
      />

      {hoverPreview && hoveredEntry && (
        <TabHoverPreviewCard
          left={hoverPreview.left}
          top={hoverPreview.top}
          title={hoveredEntry.sess?.title?.trim() || t("layout.tabUnknownSession")}
          projectId={hoveredEntry.projectId}
          providerId={hoveredEntry.sess?.providerId}
          running={
            !!runningBySession[hoveredEntry.displayId] ||
            orchAnchors[hoveredEntry.displayId] != null
          }
          backgroundActive={
            !runningBySession[hoveredEntry.displayId] &&
            orchAnchors[hoveredEntry.displayId] == null &&
            backgroundActiveSet.has(hoveredEntry.displayId)
          }
        />
      )}
    </div>
  );
}

function TabHoverPreviewCard({
  left,
  top,
  title,
  projectId,
  providerId,
  running,
  backgroundActive,
}: {
  left: number;
  top: number;
  title: string;
  projectId: string | undefined;
  providerId: string | undefined;
  running: boolean;
  backgroundActive: boolean;
}) {
  const { t } = useI18n();
  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const project = projectId ? projects.find((p) => p.id === projectId) : undefined;
  const { Icon: ProviderIcon, color: providerColor, label: providerLabel } =
    getProviderIcon(providerId);

  return createPortal(
    <div
      role="tooltip"
      style={{ left, top }}
      className="pointer-events-none fixed z-[70] w-[304px] rounded-xl border border-edge bg-surface px-3 py-2.5 shadow-2xl"
    >
      <div className="break-words text-xs font-medium leading-snug text-content">{title}</div>
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-edge/60 pt-1.5 text-[11px] text-content-subtle">
        <div className="flex min-w-0 items-center gap-1.5">
          {project && (
            <>
              <ProjectAvatar
                name={project.name}
                color={projectDisplayColor(project, projectColors)}
              />
              <span className="truncate">{project.name}</span>
            </>
          )}
          {project && providerLabel && <span aria-hidden>·</span>}
          {providerLabel && (
            <span className="inline-flex shrink-0 items-center gap-1">
              <ProviderIcon size={11} className={cn("shrink-0", providerColor)} />
              <span>{providerLabel}</span>
            </span>
          )}
        </div>
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium",
            running
              ? "bg-accent/15 text-accent"
              : backgroundActive
                ? "bg-warning/15 text-warning"
                : "bg-surface-hover/70 text-content-subtle",
          )}
        >
          {running ? (
            <>
              <SpinnerIcon size={10} className="shrink-0 animate-spin" />
              {t("layout.tabStatusRunning")}
            </>
          ) : backgroundActive ? (
            <>
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-warning/80" />
              {t("layout.tabStatusBackground")}
            </>
          ) : (
            t("layout.tabStatusIdle")
          )}
        </span>
      </div>
    </div>,
    document.body,
  );
}

/* ───────────────────────── 全部会话可搜索速查弹窗 (N ⌄) ───────────────────────── */

function AllSessionTabsPopover({
  tabs,
  activeRootId,
  otherAttentionCount = 0,
  displayedIdFor,
  runningBySession,
  orchAnchors,
  backgroundActiveSet,
  unreadBySession,
  isScattered,
  onGroupByProject,
  onSelect,
  onCloseTab,
  onCloseTabs,
}: {
  tabs: string[];
  activeRootId: string | null;
  otherAttentionCount?: number;
  displayedIdFor: (id: string) => string;
  runningBySession: Record<string, boolean>;
  orchAnchors: Record<string, number>;
  backgroundActiveSet: Set<string>;
  unreadBySession: Record<string, number>;
  isScattered: boolean;
  onGroupByProject: () => void;
  onSelect: (id: string) => void;
  onCloseTab: (id: string) => void;
  onCloseTabs: (ids: readonly string[]) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const popupRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useSuppressBrowserView(open, popupRef);

  const projects = useSessionStore((s) => s.projects);
  const projectColors = useSessionStore((s) => s.projectColors);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const streamSessions = useSessionStore((s) => s.streamSessions);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tabs
      .map((id) => {
        const displayId = displayedIdFor(id);
        const sess = findSession(
          sessionsByProject,
          pinnedSessions,
          streamSessions,
          displayId,
          orchWorkersById,
        );
        const project = sess ? projects.find((p) => p.id === sess.projectId) : undefined;
        const title = sess?.title?.trim() || t("layout.tabUnknownSession");
        return { id, displayId, sess, project, title };
      })
      .filter((item) => {
        if (!q) return true;
        return (
          item.title.toLowerCase().includes(q) ||
          (item.project?.name.toLowerCase().includes(q) ?? false)
        );
      });
  }, [
    tabs,
    query,
    displayedIdFor,
    sessionsByProject,
    pinnedSessions,
    streamSessions,
    orchWorkersById,
    projects,
    t,
  ]);

  const groupedItems = useMemo(() => {
    const buckets = new Map<
      string,
      { key: string; project: (typeof projects)[number] | undefined; items: typeof items }
    >();
    const order: string[] = [];
    for (const item of items) {
      const key = item.project?.id ?? "__other__";
      let group = buckets.get(key);
      if (!group) {
        group = { key, project: item.project, items: [] };
        buckets.set(key, group);
        order.push(key);
      }
      group.items.push(item);
    }
    return order.map((k) => buckets.get(k)!);
  }, [items]);

  const showGroupHeaders = groupedItems.length >= 2;

  useEffect(() => {
    if (open) {
      setQuery("");
      const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [open]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
        title={t("layout.showAllTabs")}
        aria-label={t("layout.showAllTabs")}
        className={cn(
          "relative inline-flex h-[26px] shrink-0 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium tabular-nums transition-colors focus:outline-none",
          otherAttentionCount > 0
            ? "border-amber-500/45 bg-amber-500/15 text-amber-600 hover:bg-amber-500/20 dark:text-amber-400"
            : open
              ? "border-edge bg-surface text-content shadow-sm"
              : "border-edge/70 bg-surface-hover/55 text-content-muted hover:bg-surface-hover hover:text-content",
        )}
      >
        {otherAttentionCount > 0 && (
          <span
            aria-hidden
            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-amber-500"
          />
        )}
        <span>{tabs.length}</span>
        <IconChevronDown size={11} className="shrink-0 opacity-75" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-[60]">
          <Popover.Popup
            ref={popupRef}
            className="flex w-[308px] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl outline-none"
          >
            <div className="flex items-center gap-1.5 border-b border-edge px-2.5 py-2">
              <IconSearch size={13} className="shrink-0 text-content-subtle" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  const first = groupedItems[0]?.items[0];
                  if (e.key === "Enter" && first) {
                    e.preventDefault();
                    onSelect(first.id);
                    setOpen(false);
                  } else if (e.key === "Escape") {
                    setOpen(false);
                  }
                }}
                placeholder={t("layout.searchOpenSessions")}
                className="min-w-0 flex-1 bg-transparent text-xs text-content placeholder:text-content-subtle focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="rounded p-0.5 text-content-subtle hover:bg-surface-hover hover:text-content"
                >
                  <IconX size={11} />
                </button>
              )}
              {isScattered && (
                <button
                  type="button"
                  onClick={onGroupByProject}
                  title={t("layout.groupTabsByProject")}
                  aria-label={t("layout.groupTabsByProject")}
                  className="inline-flex h-5 shrink-0 items-center gap-1 rounded px-1.5 text-[10px] font-medium text-accent hover:bg-accent/10 transition-colors"
                >
                  <IconLayoutGrid size={12} className="shrink-0" />
                </button>
              )}
            </div>
            <div className="max-h-[min(60vh,340px)] overflow-y-auto p-1">
              {items.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs text-content-subtle">
                  {t("layout.noMatchingSessions")}
                </div>
              ) : (
                groupedItems.map((group, groupIdx) => (
                  <div key={group.key} className={cn(groupIdx > 0 && showGroupHeaders && "mt-1.5 border-t border-edge/60 pt-1.5")}>
                    {showGroupHeaders && (
                      <div className="group/hdr flex items-center gap-1.5 px-2 py-1 text-[10.5px] font-medium text-content-subtle">
                        {group.project && (
                          <ProjectAvatar
                            name={group.project.name}
                            color={projectDisplayColor(group.project, projectColors)}
                          />
                        )}
                        <span className="min-w-0 flex-1 truncate text-content-muted">
                          {group.project?.name ?? t("layout.otherProjectGroup")}
                        </span>
                        <span className="shrink-0 tabular-nums text-[10px] text-content-subtle/80">
                          {group.items.length}
                        </span>
                        <button
                          type="button"
                          title={t("layout.closeProjectTabs")}
                          aria-label={t("layout.closeProjectTabs")}
                          onClick={(e) => {
                            e.stopPropagation();
                            onCloseTabs(group.items.map((x) => x.id));
                          }}
                          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle opacity-0 transition-opacity hover:bg-black/10 hover:text-content group-hover/hdr:opacity-100 dark:hover:bg-white/15"
                        >
                          <IconX size={10} />
                        </button>
                      </div>
                    )}
                    {group.items.map(({ id, displayId, sess, project, title }) => {
                      const isActive = id === activeRootId;
                      const running = !!runningBySession[displayId] || orchAnchors[displayId] != null;
                      const bgActive = !running && backgroundActiveSet.has(displayId);
                      const unread = unreadBySession[displayId] ?? 0;
                      const { Icon: ProviderIcon, color: providerColor } = getProviderIcon(
                        sess?.providerId,
                      );
                      return (
                        <div
                          key={id}
                          role="button"
                          tabIndex={0}
                          onClick={() => {
                            onSelect(id);
                            setOpen(false);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onSelect(id);
                              setOpen(false);
                            }
                          }}
                          className={cn(
                            "group flex w-full cursor-pointer items-center gap-2 rounded-lg py-1.5 pr-2 text-left text-xs transition-colors",
                            showGroupHeaders ? "pl-3" : "pl-2",
                            isActive
                              ? "bg-accent/12 font-medium text-accent-strong dark:text-accent"
                              : "text-content-muted hover:bg-surface-muted hover:text-content",
                          )}
                        >
                          {!showGroupHeaders && project && (
                            <ProjectAvatar
                              name={project.name}
                              color={projectDisplayColor(project, projectColors)}
                            />
                          )}
                          {sess?.kind === "bot" && sess.botId ? (
                            <BotTabAvatar
                              botId={sess.botId}
                              running={running}
                              botPendingCount={0}
                              botNeedsYouCount={0}
                            />
                          ) : (
                            <ProviderIcon size={12} className={cn("shrink-0", providerColor)} />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="truncate">{title}</div>
                            {!showGroupHeaders && project && (
                              <div className="truncate text-[10px] font-normal text-content-subtle">
                                {project.name}
                              </div>
                            )}
                          </div>
                          {running ? (
                            <SpinnerIcon size={12} className="shrink-0 animate-spin text-accent" />
                          ) : bgActive ? (
                            <span className="apple-live-dot shrink-0 bg-warning" />
                          ) : null}
                          {!isActive && unread > 0 && (
                            <span className="min-w-[15px] shrink-0 rounded-full bg-accent px-1 text-center text-[9px] font-medium leading-[15px] text-white group-hover:hidden">
                              {unread > 9 ? "9+" : unread}
                            </span>
                          )}
                          <button
                            type="button"
                            aria-label={t("layout.closeTab")}
                            onClick={(e) => {
                              e.stopPropagation();
                              onCloseTab(id);
                            }}
                            className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle opacity-0 transition-opacity hover:bg-black/10 hover:text-content group-hover:opacity-100 dark:hover:bg-white/15"
                          >
                            <IconX size={11} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))
              )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/* ───────────────────────── 中栏按需浮现：轻量文件 / Plan 上下文条 ───────────────────────── */

interface AllFileTabsPopoverProps {
  openFiles: string[];
  activeFile: string | null;
  editorFocused: boolean;
  showPlanTab: boolean;
  planTabActive: boolean;
  hasActivePluginTab: boolean;
  dirtySet: Set<string>;
  projectRoot: string | null;
  multiRow: boolean;
  onToggleMultiRow: (on: boolean) => void;
  onSelectFile: (path: string) => void;
  onSelectPlan: () => void;
  onCloseFile: (path: string) => void;
}

/** Quick-jump + search + multi-row popover for CenterFileSubbar when multiple
 *  files are open or overflowing horizontally. */
function AllFileTabsPopover({
  openFiles,
  activeFile,
  editorFocused,
  showPlanTab,
  planTabActive,
  hasActivePluginTab,
  dirtySet,
  projectRoot,
  multiRow,
  onToggleMultiRow,
  onSelectFile,
  onSelectPlan,
  onCloseFile,
}: AllFileTabsPopoverProps) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open, popupRef);

  const totalCount = openFiles.length + (showPlanTab ? 1 : 0);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = openFiles.map((path) => {
      const name = basename(path);
      const rawDir = dirname(path);
      const dir = projectRoot ? relativePath(rawDir, projectRoot) : rawDir;
      return {
        key: path,
        kind: "file" as const,
        name,
        dir: dir === "." ? "" : dir,
        title: path,
        active: editorFocused && path === activeFile && !planTabActive && !hasActivePluginTab,
        dirty: dirtySet.has(path),
      };
    });
    if (showPlanTab) {
      list.push({
        key: PLAN_TAB_KEY,
        kind: "file" as const,
        name: t("ide.editor.planTab"),
        dir: "",
        title: t("ide.editor.viewPlan"),
        active: editorFocused && planTabActive && !hasActivePluginTab,
        dirty: false,
      });
    }
    if (!q) return list;
    return list.filter(
      (item) => item.name.toLowerCase().includes(q) || item.dir.toLowerCase().includes(q),
    );
  }, [openFiles, activeFile, editorFocused, showPlanTab, planTabActive, hasActivePluginTab, dirtySet, projectRoot, query, t]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => clearTimeout(timer);
  }, [open]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        title={t("layout.showAllTabs")}
        aria-label={t("layout.showAllTabs")}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[11px] font-medium tabular-nums transition-colors outline-none",
          open
            ? "border-accent/45 bg-surface text-content shadow-sm"
            : "border-edge/70 bg-surface/65 text-content-muted hover:bg-surface-hover hover:text-content",
        )}
      >
        <IconList size={12} className="shrink-0" />
        <span className="text-accent-strong dark:text-accent">{totalCount}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={6} className="z-[60]">
          <Popover.Popup
            ref={popupRef}
            className="flex w-[296px] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl outline-none"
          >
            <div className="flex items-center gap-1.5 border-b border-edge px-2.5 py-2">
              <IconSearch size={13} className="shrink-0 text-content-subtle" />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  const first = items[0];
                  if (e.key === "Enter" && first) {
                    e.preventDefault();
                    if (first.key === PLAN_TAB_KEY) onSelectPlan();
                    else onSelectFile(first.key);
                    setOpen(false);
                  } else if (e.key === "Escape") {
                    setOpen(false);
                  }
                }}
                placeholder={t("ide.editor.searchOpenFiles")}
                className="min-w-0 flex-1 bg-transparent text-xs text-content placeholder:text-content-subtle focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="rounded p-0.5 text-content-subtle hover:bg-surface-hover hover:text-content"
                >
                  <IconX size={11} />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => onToggleMultiRow(!multiRow)}
              className={cn(
                "flex w-full items-center justify-between border-b border-edge/70 px-3 py-1.5 text-left text-[11.5px] transition-colors hover:bg-surface-muted",
                multiRow ? "font-medium text-accent-strong dark:text-accent" : "text-content-muted",
              )}
            >
              <span>{t("ide.editor.multiRowTabs")}</span>
              <span
                className={cn(
                  "inline-flex h-4 w-4 items-center justify-center rounded border",
                  multiRow
                    ? "border-accent bg-accent text-white"
                    : "border-edge bg-surface-muted text-transparent",
                )}
              >
                <IconCheck size={11} stroke={2.5} />
              </span>
            </button>

            <div className="max-h-[min(55vh,300px)] overflow-y-auto p-1">
              {items.length === 0 ? (
                <div className="px-3 py-5 text-center text-xs text-content-subtle">
                  {t("ide.editor.noMatchingFiles")}
                </div>
              ) : (
                items.map((item) => {
                  const isPlan = item.key === PLAN_TAB_KEY;
                  return (
                    <div
                      key={item.key}
                      role="button"
                      tabIndex={0}
                      title={item.title}
                      onClick={() => {
                        if (isPlan) onSelectPlan();
                        else onSelectFile(item.key);
                        setOpen(false);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          if (isPlan) onSelectPlan();
                          else onSelectFile(item.key);
                          setOpen(false);
                        }
                      }}
                      className={cn(
                        "group flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
                        item.active
                          ? "bg-accent/12 font-medium text-accent-strong dark:text-accent"
                          : "text-content-muted hover:bg-surface-muted hover:text-content",
                      )}
                    >
                      {isPlan ? (
                        <IconClipboard size={14} className="shrink-0 text-emerald-500" />
                      ) : (
                        <FileTypeIcon path={item.key} size={14} className="shrink-0" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="truncate">{item.name}</div>
                        {item.dir && (
                          <div className="truncate text-[10px] font-normal text-content-subtle">
                            {item.dir}
                          </div>
                        )}
                      </div>
                      {item.dirty && (
                        <span
                          className="h-1.5 w-1.5 shrink-0 rounded-full bg-accent animate-pulse"
                          title={t("ide.editor.unsaved")}
                        />
                      )}
                      {!isPlan && (
                        <button
                          type="button"
                          aria-label={t("ide.editor.closeTabAria")}
                          onClick={(e) => {
                            e.stopPropagation();
                            onCloseFile(item.key);
                          }}
                          className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle opacity-0 transition-opacity hover:bg-black/10 hover:text-content group-hover:opacity-100 dark:hover:bg-white/15"
                        >
                          <IconX size={11} />
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

interface CenterFileSubbarSnapshot {
  openFiles: string[];
  activeFile: string | null;
  showPlanTab: boolean;
  planTabActive: boolean;
  openPluginPanelTabs: string[];
  activePluginPanelTab: string | null;
  editorFocused: boolean;
}

/** Smooth collapse/expand duration fallback (ms) — slightly above the 180ms
 *  CSS height transition so unmount never cuts the animation short if
 *  transitionend is missed (e.g. background window or reduced motion). */
const SUBBAR_EXIT_FALLBACK_MS = 220;

/** On-demand lightweight file & plan context strip inside the center pane (32px).
 *  Collapses smoothly to 0px while purely chatting so the center pane gains full
 *  vertical reading height without a jarring 32px jump. Freezes the outgoing tab
 *  snapshot during the exit transition so file chips glide away intact instead of
 *  flashing an empty bar first. */
export function CenterFileSubbar() {
  const { t, locale } = useI18n();
  const widePanelOpen = useSessionStore((s) => s.widePanelOpen);
  const tabsFilePreviewPlacement = useSessionStore((s) => s.tabsFilePreviewPlacement);
  const { bucketKey: pid, path: projectRoot } = useActiveFilesWorkspace();
  const activeId = useSessionStore((s) => s.activeSessionId);
  const openPluginPanelTabs = useSessionStore((s) => s.openPluginPanelTabs);
  const activePluginPanelTab = useSessionStore((s) => s.activePluginPanelTab);
  const setActivePluginPanelTab = useSessionStore((s) => s.setActivePluginPanelTab);
  const closePluginPanelTab = useSessionStore((s) => s.closePluginPanelTab);
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const openFiles = useSessionStore((s) => {
    if (s.tabsFilePreviewPlacement !== "center" || s.widePanelOpen) return EMPTY_OPEN_FILES;
    return pid ? s.ideOpenFilesByProject[pid] ?? EMPTY_OPEN_FILES : EMPTY_OPEN_FILES;
  });
  const activeFile = useSessionStore((s) =>
    pid ? s.ideActiveFileByProject[pid] ?? null : null,
  );
  const setActiveFileStore = useSessionStore((s) => s.setIdeActiveFile);
  const reorderIdeFileStore = useSessionStore((s) => s.reorderIdeFile);
  const clearIdeActiveFileStore = useSessionStore((s) => s.clearIdeActiveFile);
  const setActiveFile = useCallback(
    (path: string) => setActiveFileStore(path, { bucketKey: pid ?? undefined }),
    [setActiveFileStore, pid],
  );
  const reorderIdeFile = useCallback(
    (from: number, to: number) => reorderIdeFileStore(from, to, pid ?? undefined),
    [reorderIdeFileStore, pid],
  );
  const clearIdeActiveFile = useCallback(
    () => clearIdeActiveFileStore({ bucketKey: pid ?? undefined }),
    [clearIdeActiveFileStore, pid],
  );
  const enqueueChatFile = useSessionStore((s) => s.enqueueChatFile);
  const multiRow = useSessionStore((s) => s.tabBarMultiRow);
  const setTabBarMultiRow = useSessionStore((s) => s.setTabBarMultiRow);
  const planText = useSessionStore((s) =>
    activeId ? s.planDrawerPlanBySession[activeId] ?? null : null,
  );
  const planTabActive = useSessionStore((s) =>
    activeId ? s.planTabActiveBySession[activeId] ?? false : false,
  );
  const setPlanTabActive = useSessionStore((s) => s.setPlanTabActive);
  const closePlanDrawer = useSessionStore((s) => s.closePlanDrawer);

  const dirtySet = useDirtyFiles();
  const closeGuard = useIdeCloseGuard();
  const [ctxMenu, setCtxMenu] = useState<{ path: string; x: number; y: number } | null>(null);
  const tabNodes = useRef<Map<string, HTMLDivElement>>(new Map());
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const [scrollThumb, setScrollThumb] = useState<{ leftPct: number; widthPct: number } | null>(null);

  // In `center-split`, both file tabs and the plan tab live inside the split
  // right column's own OpenTabsBar so the left chat pane stays zero-chrome.
  const showPlanTab = !!planText && !widePanelOpen && tabsFilePreviewPlacement !== "center-split";
  const visible =
    !widePanelOpen &&
    tabsFilePreviewPlacement !== "center-split" &&
    (openFiles.length > 0 || showPlanTab || openPluginPanelTabs.length > 0);

  const editorFocused = useSessionStore((s) => isCenterEditorFocused(s, pid));

  // Keep the inner bar mounted across the 180ms height collapse with a frozen
  // snapshot of the outgoing project/session's tabs so chips don't vanish on
  // frame 0 before the bar finishes folding away.
  const [exitRendered, setExitRendered] = useState(visible);
  const [snapshot, setSnapshot] = useState<CenterFileSubbarSnapshot>(() => ({
    openFiles,
    activeFile,
    showPlanTab,
    planTabActive,
    openPluginPanelTabs,
    activePluginPanelTab,
    editorFocused,
  }));

  useEffect(() => {
    if (!visible) return;
    setExitRendered(true);
    setSnapshot((prev) =>
      prev.openFiles === openFiles &&
      prev.activeFile === activeFile &&
      prev.showPlanTab === showPlanTab &&
      prev.planTabActive === planTabActive &&
      prev.openPluginPanelTabs === openPluginPanelTabs &&
      prev.activePluginPanelTab === activePluginPanelTab &&
      prev.editorFocused === editorFocused
        ? prev
        : {
            openFiles,
            activeFile,
            showPlanTab,
            planTabActive,
            openPluginPanelTabs,
            activePluginPanelTab,
            editorFocused,
          },
    );
  }, [
    visible,
    openFiles,
    activeFile,
    showPlanTab,
    planTabActive,
    openPluginPanelTabs,
    activePluginPanelTab,
    editorFocused,
  ]);

  useEffect(() => {
    if (visible) return;
    setCtxMenu(null);
    if (!exitRendered) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setExitRendered(false);
      return;
    }
    const timer = window.setTimeout(() => setExitRendered(false), SUBBAR_EXIT_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [visible, exitRendered]);

  const shouldMountInner = visible || exitRendered;
  const displayOpenFiles = visible ? openFiles : snapshot.openFiles;
  const displayActiveFile = visible ? activeFile : snapshot.activeFile;
  const displayShowPlanTab = visible ? showPlanTab : snapshot.showPlanTab;
  const displayPlanTabActive = visible ? planTabActive : snapshot.planTabActive;
  const displayOpenPluginPanelTabs = visible ? openPluginPanelTabs : snapshot.openPluginPanelTabs;
  const displayActivePluginPanelTab = visible ? activePluginPanelTab : snapshot.activePluginPanelTab;
  const displayEditorFocused = visible ? editorFocused : snapshot.editorFocused;

  const recomputeScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el || multiRow) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      setScrollThumb(null);
      return;
    }
    const maxScroll = el.scrollWidth - el.clientWidth;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft < maxScroll - 1);
    if (maxScroll > 4 && el.scrollWidth > 0) {
      const widthPct = Math.max(12, (el.clientWidth / el.scrollWidth) * 100);
      const leftPct = (el.scrollLeft / el.scrollWidth) * 100;
      setScrollThumb({ leftPct, widthPct });
    } else {
      setScrollThumb(null);
    }
  }, [multiRow]);

  useEffect(() => {
    recomputeScrollState();
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => recomputeScrollState());
    ro.observe(el);
    return () => ro.disconnect();
  }, [displayOpenFiles.length, displayShowPlanTab, displayEditorFocused, multiRow, recomputeScrollState]);

  const activeTabKey = displayEditorFocused
    ? displayActivePluginPanelTab ?? (displayPlanTabActive ? PLAN_TAB_KEY : displayActiveFile)
    : null;
  const isPlanTabActive =
    displayPlanTabActive && displayEditorFocused && !displayActivePluginPanelTab;
  useEffect(() => {
    if (!activeTabKey) return;
    let raf1 = 0;
    let raf2 = 0;
    let timer = 0;
    const scrollTabFullyIntoView = () => {
      const node = tabNodes.current.get(activeTabKey);
      const el = scrollRef.current;
      if (!node || !el) return;
      if (multiRow) {
        node.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
        return;
      }
      const nodeRect = node.getBoundingClientRect();
      const viewRect = el.getBoundingClientRect();
      const BUFFER = 12;
      if (nodeRect.left < viewRect.left + 1) {
        el.scrollBy({ left: nodeRect.left - viewRect.left - 2, behavior: "smooth" });
      } else if (nodeRect.right > viewRect.right - BUFFER) {
        el.scrollBy({ left: nodeRect.right - viewRect.right + BUFFER, behavior: "smooth" });
      }
    };
    const doScroll = () => {
      scrollTabFullyIntoView();
      timer = window.setTimeout(() => {
        scrollTabFullyIntoView();
        recomputeScrollState();
      }, 280);
    };
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(doScroll);
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (timer) clearTimeout(timer);
    };
  }, [activeTabKey, displayOpenFiles.length, displayShowPlanTab, multiRow, recomputeScrollState]);

  const scrollByPage = useCallback((dir: 1 | -1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(160, el.clientWidth * 0.75), behavior: "smooth" });
  }, []);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 120, tolerance: 8 } }),
  );

  const onDragEnd = useCallback(
    (e: DragEndEvent) => {
      const { active, over } = e;
      if (!over || active.id === over.id) return;
      const from = openFiles.indexOf(String(active.id));
      const to = openFiles.indexOf(String(over.id));
      if (from !== -1 && to !== -1) reorderIdeFile(from, to);
    },
    [openFiles, reorderIdeFile],
  );

  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      if (multiRow) return;
      const el = scrollRef.current;
      if (!el) return;
      if (e.deltaY !== 0 && e.deltaX === 0) {
        el.scrollLeft += e.deltaY;
      }
    },
    [multiRow],
  );

  const onShellTransitionEnd = useCallback(
    (e: React.TransitionEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget || e.propertyName !== "height") return;
      if (!visible) setExitRendered(false);
    },
    [visible],
  );

  const totalTabCount = displayOpenFiles.length + (displayShowPlanTab ? 1 : 0);
  const showAllTabsBtn = totalTabCount >= 2 || canScrollLeft || canScrollRight || multiRow;
  const sortStrategy = multiRow ? rectSortingStrategy : horizontalListSortingStrategy;

  return (
    <>
      <div
        className="center-file-subbar-shell"
        data-open={visible ? "true" : "false"}
        data-multirow={multiRow ? "true" : undefined}
        aria-hidden={!visible || undefined}
        onTransitionEnd={onShellTransitionEnd}
      >
        {shouldMountInner && (
          <div
            inert={!visible || undefined}
            className={cn(
              "center-file-subbar-inner flex shrink-0 items-center bg-surface-muted/40 shadow-[inset_0_-1px_0_0_rgb(var(--edge))] dark:bg-surface/40",
              multiRow ? "min-h-[38px]" : "h-[38px]",
            )}
          >
            {/* 中间可滚动的文件 + Plan 标签轨（与 OpenTabsBar 统一的曲线附着标签形态） */}
            <div className="group/tabs relative flex min-w-0 flex-1 items-stretch self-stretch">
              {!multiRow && canScrollLeft && (
                <div className="flex shrink-0 items-center pl-1">
                  <TabBarChevronButton
                    dir="left"
                    onClick={() => scrollByPage(-1)}
                    title={t("ide.editor.scrollTabsLeft")}
                  />
                </div>
              )}

              <div className="relative min-w-0 flex-1 self-stretch">
                <div
                  ref={scrollRef}
                  onScroll={recomputeScrollState}
                  onWheel={onWheel}
                  className={cn(
                    "no-scrollbar flex h-full items-end gap-1.5 px-2.5 pt-1",
                    multiRow
                      ? "max-h-[114px] flex-wrap content-start gap-y-1 overflow-y-auto"
                      : "overflow-x-auto",
                  )}
                >
                  {/* Plugin panel synthetic tabs (`allowMainTab`, §5.6) — pinned on the left; files open to their right */}
                  {displayOpenPluginPanelTabs.map((tabKey) => {
                    const parsed = parsePluginPanelTabKey(tabKey);
                    if (!parsed) return null;
                    const plugin = pluginApps.find((p) => p.key === parsed.pluginKey && p.enabled);
                    const panel = plugin?.panels.find((p) => p.id === parsed.panelId);
                    if (!plugin || !panel) return null;
                    const label =
                      typeof panel.title === "string"
                        ? panel.title
                        : locale === "en"
                          ? panel.title.en
                          : panel.title.zh;
                    const isActive =
                      displayActivePluginPanelTab === tabKey && displayEditorFocused;
                    return (
                      <div
                        key={tabKey}
                        ref={(node) => {
                          if (node) tabNodes.current.set(tabKey, node);
                          else tabNodes.current.delete(tabKey);
                        }}
                        role="tab"
                        aria-selected={isActive}
                        title={label}
                        onClick={() => setActivePluginPanelTab(tabKey)}
                        onMouseDown={(e) => {
                          if (e.button === 1) {
                            e.preventDefault();
                            closePluginPanelTab(tabKey);
                          }
                        }}
                        className={cn(
                          "group relative flex h-[34px] cursor-pointer select-none items-center gap-1.5 rounded-t-xl rounded-b-none px-2.5 text-[11px]",
                          "min-w-0 max-w-[180px] shrink-0",
                          isActive
                            ? "z-10 pb-px bg-surface text-content font-medium border-t border-x border-edge"
                            : "text-content-muted hover:text-content hover:bg-surface-hover/50 border-t border-x border-transparent",
                        )}
                      >
                        {isActive && <TabInverseCorners />}
                        <PluginIcon
                          icon={plugin.resolvedPanelIcons?.[panel.id] ?? plugin.resolvedIcon}
                          size={12}
                          className="text-accent"
                        />
                        <span className="min-w-0 flex-1 truncate">{label}</span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            closePluginPanelTab(tabKey);
                          }}
                          onPointerDown={(e) => e.stopPropagation()}
                          className={cn(
                            "ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-all hover:bg-black/10 dark:hover:bg-white/15 hover:text-content",
                            isActive
                              ? "opacity-100"
                              : "opacity-0 pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100",
                          )}
                          title={t("common.close")}
                        >
                          <IconX size={10} />
                        </button>
                      </div>
                    );
                  })}

                  <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                    <SortableContext items={displayOpenFiles} strategy={sortStrategy}>
                      {displayOpenFiles.map((path) => (
                        <SortableFileTab
                          key={path}
                          path={path}
                          variant="attached"
                          multiRow={multiRow}
                          isActive={
                            path === displayActiveFile &&
                            displayEditorFocused &&
                            !displayPlanTabActive &&
                            !displayActivePluginPanelTab
                          }
                          dirty={dirtySet.has(path)}
                          registerNode={(node) => {
                            if (node) tabNodes.current.set(path, node);
                            else tabNodes.current.delete(path);
                          }}
                          onActivate={() => {
                            setActiveFile(path);
                            if (activeId && planTabActive) {
                              setPlanTabActive(activeId, false);
                            }
                          }}
                          onClose={() => closeGuard.requestClose({ kind: "one", path })}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            setCtxMenu({ path, x: e.clientX, y: e.clientY });
                          }}
                        />
                      ))}
                    </SortableContext>
                  </DndContext>

                  {displayShowPlanTab && (
                    <div
                      ref={(node) => {
                        if (node) tabNodes.current.set(PLAN_TAB_KEY, node);
                        else tabNodes.current.delete(PLAN_TAB_KEY);
                      }}
                      role="tab"
                      aria-selected={isPlanTabActive}
                      title={t("ide.editor.viewPlan")}
                      onClick={() => {
                        if (activeId) {
                          clearIdeActiveFile();
                          setPlanTabActive(activeId, true);
                        }
                      }}
                      className={cn(
                        "group relative flex h-[34px] cursor-pointer select-none items-center gap-1.5 rounded-t-xl rounded-b-none px-2.5 text-[11px]",
                        "min-w-0 max-w-[180px] shrink-0",
                        isPlanTabActive
                          ? "z-10 pb-px bg-surface text-content font-medium border-t border-x border-edge"
                          : "text-content-muted hover:text-content hover:bg-surface-hover/50 border-t border-x border-transparent",
                      )}
                    >
                      {isPlanTabActive && <TabInverseCorners />}
                      <IconClipboard size={12} className="shrink-0 text-accent" />
                      <span className="min-w-0 flex-1 truncate">{t("ide.editor.planTab")}</span>
                      <button
                        type="button"
                        aria-label={t("ide.editor.closePlanTabAria")}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (activeId) closePlanDrawer(activeId);
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                        className={cn(
                          "ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-all hover:bg-black/10 dark:hover:bg-white/15 hover:text-content",
                          isPlanTabActive
                            ? "opacity-100"
                            : "opacity-0 pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100",
                        )}
                        title={t("common.close")}
                      >
                        <IconX size={10} />
                      </button>
                    </div>
                  )}
                </div>

                {!multiRow && canScrollLeft && (
                  <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-r from-surface-muted/80 to-transparent dark:from-surface/80" />
                )}
                {!multiRow && canScrollRight && (
                  <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-gradient-to-l from-surface-muted/80 to-transparent dark:from-surface/80" />
                )}

                {!multiRow && scrollThumb && (
                  <div
                    aria-hidden
                    className="pointer-events-none absolute inset-x-0 bottom-0 z-10 h-[2px] opacity-60 transition-opacity group-hover/tabs:opacity-100"
                  >
                    <div
                      className="h-full rounded-full bg-accent/70"
                      style={{ marginLeft: `${scrollThumb.leftPct}%`, width: `${scrollThumb.widthPct}%` }}
                    />
                  </div>
                )}
              </div>

              {!multiRow && canScrollRight && (
                <div className="flex shrink-0 items-center pr-0.5">
                  <TabBarChevronButton
                    dir="right"
                    onClick={() => scrollByPage(1)}
                    title={t("ide.editor.scrollTabsRight")}
                  />
                </div>
              )}
            </div>

            {/* 右侧固定操作区：全部文件快速跳转（+ 多行开关） */}
            {showAllTabsBtn && (
              <div className="flex h-[38px] shrink-0 self-start items-center px-1.5">
                <AllFileTabsPopover
                  openFiles={displayOpenFiles}
                  activeFile={displayActiveFile}
                  editorFocused={displayEditorFocused}
                  showPlanTab={displayShowPlanTab}
                  planTabActive={displayPlanTabActive}
                  hasActivePluginTab={!!displayActivePluginPanelTab}
                  dirtySet={dirtySet}
                  projectRoot={projectRoot}
                  multiRow={multiRow}
                  onToggleMultiRow={setTabBarMultiRow}
                  onSelectFile={(path) => {
                    setActiveFile(path);
                    if (activeId && planTabActive) {
                      setPlanTabActive(activeId, false);
                    }
                  }}
                  onSelectPlan={() => {
                    if (activeId) {
                      clearIdeActiveFile();
                      setPlanTabActive(activeId, true);
                    }
                  }}
                  onCloseFile={(path) => closeGuard.requestClose({ kind: "one", path })}
                />
              </div>
            )}
          </div>
        )}
      </div>

      <FileTabContextMenu
        ctxMenu={ctxMenu}
        onClose={() => setCtxMenu(null)}
        actions={{
          close: (p) => closeGuard.requestClose({ kind: "one", path: p }),
          closeOthers: (p) => closeGuard.requestClose({ kind: "others", keep: p }),
          closeAll: () => closeGuard.requestClose({ kind: "all" }),
          activate: (p) => setActiveFile(p),
          addToChat: (p) => enqueueChatFile(p),
        }}
      />
      {closeGuard.dialog}
    </>
  );
}

/* ───────────────────────── new session tab button ───────────────────────── */

/** Compact ghost split button (`+` / `▾`) living in the top session tab bar. */
function NewSessionTabButton({ hasLeadingTabs }: { hasLeadingTabs: boolean }) {
  const { t } = useI18n();
  const startSession = useSessionStore((s) => s.startSession);
  const activeProjectId = useSessionStore((s) => s.activeProjectId);
  const overrides = useSessionStore((s) => s.shortcutOverrides);
  const canNewSession = activeProjectId !== null;

  const newSessionHint = useMemo(() => {
    const a = resolveShortcut("session.new", overrides);
    return a ? ` (${acceleratorToDisplayString(a)})` : "";
  }, [overrides]);

  return (
    <div
      className={cn(
        "group/new flex h-[26px] shrink-0 items-stretch rounded-md transition-colors",
        hasLeadingTabs ? "ml-0.5" : "ml-1",
        canNewSession
          ? "text-content-subtle hover:bg-surface-hover/70 hover:text-content"
          : "cursor-not-allowed text-content-subtle/45 opacity-55",
      )}
      style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}
    >
      <button
        type="button"
        disabled={!canNewSession}
        onClick={() => {
          if (canNewSession) void startSession();
        }}
        title={
          (canNewSession ? t("layout.newSessionInProject") : t("layout.needProject")) +
          newSessionHint
        }
        aria-label={t("layout.newSession")}
        className={cn(
          "flex items-center justify-center rounded-l-md px-1.5 transition-colors focus:outline-none",
          canNewSession ? "hover:bg-surface-hover hover:text-content" : "cursor-not-allowed",
        )}
      >
        <IconPlus size={14} className="shrink-0" />
      </button>
      <span
        className="my-1.5 w-px shrink-0 bg-transparent transition-colors group-hover/new:bg-edge/80"
        aria-hidden
      />
      <NewSessionMenu
        disabled={!canNewSession}
        align="start"
        triggerTitle={t("layout.newSessionMenu.more")}
        triggerClassName={cn(
          "flex items-center justify-center rounded-r-md px-1 transition-colors focus:outline-none",
          canNewSession
            ? "text-content-subtle/70 hover:bg-surface-hover hover:text-content group-hover/new:text-content-muted"
            : "cursor-not-allowed",
        )}
      >
        <IconChevronDown size={11} className="shrink-0" />
      </NewSessionMenu>
    </div>
  );
}

/* ───────────────────────── session tab context menu ───────────────────────── */

export interface SessionTabContextMenuActions {
  close: (id: string) => void;
  closeOthers: (id: string) => void;
  closeRight: (id: string) => void;
  closeAll: () => void;
  closeProject: (id: string) => void;
  closeOtherProjects: (id: string) => void;
  groupByProject: () => void;
  openInSplit: (id: string) => void;
}

export function SessionTabContextMenu({
  ctxMenu,
  onClose,
  actions,
  total,
  isLast,
  isScattered,
  sameProjectCount,
  hasOtherProjects,
}: {
  ctxMenu: { id: string; x: number; y: number } | null;
  onClose: () => void;
  actions: SessionTabContextMenuActions;
  total: number;
  isLast: boolean;
  isScattered: boolean;
  sameProjectCount: number;
  hasOtherProjects: boolean;
}) {
  const { t } = useI18n();
  const anchor = useCursorAnchor(ctxMenu);
  const id = ctxMenu?.id;
  const showProjectGroupSection = isScattered || sameProjectCount >= 2 || hasOtherProjects;

  return (
    <Menu.Root open={!!ctxMenu} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Menu.Portal>
        <Menu.Positioner anchor={anchor} side="bottom" align="start" sideOffset={4} className="z-[60]">
          <Menu.Popup className={MENU_POPUP_CLASS}>
            <Menu.Item
              onClick={() => { if (id) actions.close(id); }}
              className={MENU_ITEM_CLASS}
            >
              <IconX size={14} className="shrink-0" />
              <span>{t("common.close")}</span>
            </Menu.Item>
            <Menu.Item
              disabled={total <= 1}
              onClick={() => { if (id) actions.closeOthers(id); }}
              className={MENU_ITEM_CLASS}
            >
              <IconX size={14} className="shrink-0 opacity-50" />
              <span>{t("ide.editor.closeOthers")}</span>
            </Menu.Item>
            <Menu.Item
              disabled={isLast}
              onClick={() => { if (id) actions.closeRight(id); }}
              className={MENU_ITEM_CLASS}
            >
              <IconChevronRight size={14} className="shrink-0 opacity-50" />
              <span>{t("ide.editor.closeRight")}</span>
            </Menu.Item>
            <Menu.Item
              onClick={() => actions.closeAll()}
              className={MENU_ITEM_CLASS}
            >
              <IconStack2 size={14} className="shrink-0" />
              <span>{t("ide.editor.closeAll")}</span>
            </Menu.Item>
            {showProjectGroupSection && (
              <>
                <Menu.Separator className="my-1 h-px bg-edge" />
                {isScattered && (
                  <Menu.Item
                    onClick={() => actions.groupByProject()}
                    className={MENU_ITEM_CLASS}
                  >
                    <IconLayoutGrid size={14} className="shrink-0" />
                    <span>{t("layout.groupTabsByProject")}</span>
                  </Menu.Item>
                )}
                {sameProjectCount >= 2 && (
                  <Menu.Item
                    onClick={() => { if (id) actions.closeProject(id); }}
                    className={MENU_ITEM_CLASS}
                  >
                    <IconX size={14} className="shrink-0 opacity-60" />
                    <span>{t("layout.closeProjectTabs")}</span>
                  </Menu.Item>
                )}
                {hasOtherProjects && (
                  <Menu.Item
                    onClick={() => { if (id) actions.closeOtherProjects(id); }}
                    className={MENU_ITEM_CLASS}
                  >
                    <IconX size={14} className="shrink-0 opacity-60" />
                    <span>{t("layout.closeOtherProjectTabs")}</span>
                  </Menu.Item>
                )}
              </>
            )}
            <Menu.Separator className="my-1 h-px bg-edge" />
            <Menu.Item
              onClick={() => { if (id) actions.openInSplit(id); }}
              className={MENU_ITEM_CLASS}
            >
              <IconLayoutColumns size={14} className="shrink-0" />
              <span>{t("layout.openInSplitView")}</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
