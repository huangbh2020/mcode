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
} from "@dnd-kit/sortable";
import { Menu } from "@base-ui/react/menu";
import { Popover } from "@base-ui/react/popover";
import { cn } from "@renderer/lib/cn.js";
import {
  IconArrowBackUp,
  IconChevronDown,
  IconChevronRight,
  IconClipboard,
  IconLayoutColumns,
  IconLayoutGrid,
  IconPlus,
  IconSearch,
  IconStack2,
  IconX,
  SpinnerIcon,
} from "@renderer/lib/icons.js";
import { EditorPlacementMenu } from "./EditorPlacementMenu.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { projectDisplayColor } from "@renderer/lib/projectAvatar.js";
import { useCursorAnchor } from "@renderer/hooks/useCursorAnchor.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import {
  useSessionStore,
  orchRunningAnchors,
  backgroundActivityKey,
} from "@renderer/stores/sessionStore.js";
import { NewSessionMenu } from "./NewSessionMenu.js";
import { ProjectAvatar } from "./ProjectAvatar.js";
import { TabBarChevronButton } from "./TabBarChrome.js";
import { SortableSessionTab, findSession } from "./SessionTabs.js";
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
 *  Layout:
 *   [‹] [floating session tabs (112~186px flex)] [›] [+ ⌄] [N ⌄] [min 44px drag zone] */
export function UnifiedTabsBar() {
  const { t } = useI18n();
  const tabs = useSessionStore((s) => s.openTabs);
  const activeId = useSessionStore((s) => s.activeSessionId);
  const sessionsByProject = useSessionStore((s) => s.sessionsByProject);
  const pinnedSessions = useSessionStore((s) => s.pinnedSessions);
  const streamSessions = useSessionStore((s) => s.streamSessions);
  const orchWorkersById = useSessionStore((s) => s.orchWorkersById);
  const runningBySession = useSessionStore((s) => s.runningBySession);
  const backgroundSig = useSessionStore((s) =>
    Object.keys({ ...s.bashTasksBySession, ...s.subagentsBySession })
      .map((id) => `${id}:${backgroundActivityKey(s, id)}`)
      .join("|"),
  );
  const backgroundActiveSet = useMemo(() => {
    const out = new Set<string>();
    for (const part of backgroundSig.split("|")) {
      if (!part) continue;
      const idx = part.lastIndexOf(":");
      if (part.slice(idx + 1) !== "00") out.add(part.slice(0, idx));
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

  const isTabActive = useCallback(
    (id: string) => {
      if (id === activeId) return true;
      const members = splitGroupsBySession[id];
      return !!activeId && !!members?.includes(activeId);
    },
    [activeId, splitGroupsBySession],
  );

  const displayedIdFor = useCallback(
    (id: string) => {
      if (activeId && splitGroupsBySession[id]?.includes(activeId)) return activeId;
      return id;
    },
    [activeId, splitGroupsBySession],
  );

  const activateSessionTab = useCallback((id: string) => {
    const st = useSessionStore.getState();
    if (st.rightPanelMaximized) st.setRightPanelMaximized(false);
    if (st.leftPeekOpen) st.setLeftPeekOpen(false);
    if (st.rightPeekOpen) st.setRightPeekOpen(false);
    if (st.planTabActiveBySession[id]) st.setPlanTabActive(id, false);
    if (st.centerTabFocus !== "chat") st.setCenterTabFocus("chat");
    const alreadyActive =
      st.activeSessionId === id ||
      (!!st.activeSessionId && !!st.splitGroupsBySession[id]?.includes(st.activeSessionId));
    if (!alreadyActive) {
      void st.selectSession(id);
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

  const activeRootId = useMemo(() => {
    if (!activeId) return null;
    if (tabs.includes(activeId)) return activeId;
    for (const id of tabs) {
      if (splitGroupsBySession[id]?.includes(activeId)) return id;
    }
    return null;
  }, [activeId, tabs, splitGroupsBySession]);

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

  const activeIndex = useMemo(
    () => tabs.findIndex((id) => isTabActive(id)),
    [tabs, isTabActive],
  );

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

  const fewTabs = tabs.length <= 2;

  const hoveredEntry = useMemo(
    () => (hoverPreview ? resolvedTabs.find((r) => r.id === hoverPreview.id) ?? null : null),
    [hoverPreview, resolvedTabs],
  );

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

      {/* 弹性 Tab 轨道：最多占满除去固定按钮与最小拖拽留白外的空间 */}
      <div className="relative flex h-full min-w-0 flex-[0_1_auto] max-w-[calc(100%-108px)] items-center">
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
                    fewTabs={fewTabs}
                    onHoverEnter={(node) => handleTabHoverEnter(id, node)}
                    onHoverLeave={handleTabHoverLeave}
                    session={sess}
                    sessionId={id}
                    isActive={active}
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

      {/* 全部已开会话计数速查弹窗 (N ⌄) */}
      {tabs.length >= 2 && (
        <AllSessionTabsPopover
          tabs={tabs}
          activeRootId={activeRootId}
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
      <div className="h-full min-w-[44px] flex-1" aria-hidden />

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
              <span className="apple-live-dot !h-1.5 !w-1.5 shrink-0 bg-warning" />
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
          "inline-flex h-[26px] shrink-0 items-center gap-0.5 rounded-md border px-1.5 text-[11px] font-medium tabular-nums transition-colors focus:outline-none",
          open
            ? "border-edge bg-surface text-content shadow-sm"
            : "border-edge/70 bg-surface-hover/55 text-content-muted hover:bg-surface-hover hover:text-content",
        )}
      >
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
                          <ProviderIcon size={12} className={cn("shrink-0", providerColor)} />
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

interface CenterFileSubbarSnapshot {
  openFiles: string[];
  activeFile: string | null;
  showPlanTab: boolean;
  planTabActive: boolean;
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
  const { t } = useI18n();
  const widePanelOpen = useSessionStore((s) => s.widePanelOpen);
  const tabsFilePreviewPlacement = useSessionStore((s) => s.tabsFilePreviewPlacement);
  const pid = useSessionStore((s) => s.activeProjectId);
  const activeId = useSessionStore((s) => s.activeSessionId);
  const openFiles = useSessionStore((s) => {
    if (s.tabsFilePreviewPlacement !== "center" || s.widePanelOpen) return EMPTY_OPEN_FILES;
    const p = s.activeProjectId;
    return p ? s.ideOpenFilesByProject[p] ?? EMPTY_OPEN_FILES : EMPTY_OPEN_FILES;
  });
  const activeFile = useSessionStore((s) =>
    pid ? s.ideActiveFileByProject[pid] ?? null : null,
  );
  const setActiveFile = useSessionStore((s) => s.setIdeActiveFile);
  const reorderIdeFile = useSessionStore((s) => s.reorderIdeFile);
  const clearIdeActiveFile = useSessionStore((s) => s.clearIdeActiveFile);
  const enqueueChatFile = useSessionStore((s) => s.enqueueChatFile);
  const centerTabFocus = useSessionStore((s) => s.centerTabFocus);
  const setCenterTabFocus = useSessionStore((s) => s.setCenterTabFocus);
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

  // In `center-split`, both file tabs and the plan tab live inside the split
  // right column's own OpenTabsBar so the left chat pane stays zero-chrome.
  const showPlanTab = !!planText && !widePanelOpen && tabsFilePreviewPlacement !== "center-split";
  const visible =
    !widePanelOpen &&
    tabsFilePreviewPlacement !== "center-split" &&
    (openFiles.length > 0 || showPlanTab);

  const editorFocused =
    !widePanelOpen &&
    tabsFilePreviewPlacement !== "center-split" &&
    centerTabFocus === "editor" &&
    ((!!activeFile && tabsFilePreviewPlacement !== "sidebar") || planTabActive);

  // Keep the inner bar mounted across the 180ms height collapse with a frozen
  // snapshot of the outgoing project/session's tabs so chips don't vanish on
  // frame 0 before the bar finishes folding away.
  const [exitRendered, setExitRendered] = useState(visible);
  const [snapshot, setSnapshot] = useState<CenterFileSubbarSnapshot>(() => ({
    openFiles,
    activeFile,
    showPlanTab,
    planTabActive,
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
      prev.editorFocused === editorFocused
        ? prev
        : { openFiles, activeFile, showPlanTab, planTabActive, editorFocused },
    );
  }, [visible, openFiles, activeFile, showPlanTab, planTabActive, editorFocused]);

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
  const displayEditorFocused = visible ? editorFocused : snapshot.editorFocused;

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

  const onWheel = useCallback((e: React.WheelEvent) => {
    const el = scrollRef.current;
    if (!el) return;
    if (e.deltaY !== 0 && e.deltaX === 0) {
      el.scrollLeft += e.deltaY;
    }
  }, []);

  const onShellTransitionEnd = useCallback(
    (e: React.TransitionEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget || e.propertyName !== "height") return;
      if (!visible) setExitRendered(false);
    },
    [visible],
  );

  return (
    <>
      <div
        className="center-file-subbar-shell"
        data-open={visible ? "true" : "false"}
        aria-hidden={!visible || undefined}
        onTransitionEnd={onShellTransitionEnd}
      >
        {shouldMountInner && (
          <div
            inert={!visible || undefined}
            className="center-file-subbar-inner flex h-8 shrink-0 items-center gap-1.5 border-b border-edge/80 bg-surface-card px-2 text-[11.5px]"
          >
            {displayEditorFocused && (
              <>
                {/* 返回当前对话胶囊 */}
                <button
                  type="button"
                  onClick={() => {
                    if (activeId && planTabActive) setPlanTabActive(activeId, false);
                    setCenterTabFocus("chat");
                  }}
                  className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md border border-transparent px-2 font-medium text-content-muted transition-colors hover:bg-surface-hover/65 hover:text-content"
                >
                  <IconArrowBackUp size={12} stroke={2} className="shrink-0 text-accent" />
                  <span>{t("layout.backToChat")}</span>
                </button>

                <span className="h-3.5 w-px shrink-0 bg-edge/80" aria-hidden />
              </>
            )}

            {/* 可滚动的文件 + Plan 标签轨 */}
            <div
              ref={scrollRef}
              onWheel={onWheel}
              className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
            >
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                <SortableContext items={displayOpenFiles} strategy={horizontalListSortingStrategy}>
                  {displayOpenFiles.map((path) => (
                    <SortableFileTab
                      key={path}
                      path={path}
                      variant="vscode"
                      isActive={path === displayActiveFile && displayEditorFocused && !displayPlanTabActive}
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
                  aria-selected={displayPlanTabActive && displayEditorFocused}
                  title={t("ide.editor.viewPlan")}
                  onClick={() => {
                    if (activeId) {
                      clearIdeActiveFile();
                      setPlanTabActive(activeId, true);
                    }
                  }}
                  className={cn(
                    "group flex h-6 max-w-[150px] shrink-0 cursor-pointer select-none items-center gap-1.5 rounded-md border px-2 text-[11.5px] transition-colors",
                    displayPlanTabActive && displayEditorFocused
                      ? "border-edge bg-surface font-medium text-content shadow-sm"
                      : "border-transparent text-content-muted hover:bg-surface-hover/65 hover:text-content",
                  )}
                >
                  <IconClipboard size={12} className="shrink-0 text-emerald-500" />
                  <span className="min-w-0 flex-1 truncate">{t("ide.editor.planTab")}</span>
                  <button
                    type="button"
                    aria-label={t("ide.editor.closePlanTabAria")}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (activeId) closePlanDrawer(activeId);
                    }}
                    className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle hover:bg-black/10 hover:text-content dark:hover:bg-white/15"
                    title={t("common.close")}
                  >
                    <IconX size={10} />
                  </button>
                </div>
              )}
            </div>

            {/* 编辑器显示位置快速切换（中栏独占 / 中栏分屏 / 右侧边栏） */}
            {(displayOpenFiles.length > 0 || displayShowPlanTab) && (
              <EditorPlacementMenu variant="subbar" />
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
