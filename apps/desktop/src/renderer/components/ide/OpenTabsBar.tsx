import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Menu } from "@base-ui/react/menu";
import { basename } from "@renderer/lib/path.js";
import { cn } from "@renderer/lib/cn.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import {
  IconClipboard,
  IconX,
  IconMessage,
  IconCopy,
  IconStack2,
  IconLock,
} from "@renderer/lib/icons.js";
import { parsePluginPanelTabKey } from "@contracts/ipc";
import { PluginIcon } from "@renderer/components/plugins/PluginIcon.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { isUnderKnownProject } from "@renderer/lib/fileLink.js";
import { TabBarChevronButton, TabBarOverflowMenu, TabInverseCorners } from "../layout/TabBarChrome.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useCursorAnchor } from "@renderer/hooks/useCursorAnchor.js";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { useFilesScope } from "./FilesWorkspaceContext.js";

/** Stable empty array so the selector never returns a fresh [] (Zustand
 *  Object.is rule — a new [] every render causes an infinite loop). */
const EMPTY_OPEN_FILES: string[] = [];

/** Synthetic key for the plan tab in the tabNodes registry. Used so the
 *  scroll-into-view logic can target the plan tab the same way it targets
 *  file tabs (which are keyed by their file path). Exported for the
 *  unified tab bar, which registers its plan tab the same way. */
export const PLAN_TAB_KEY = "__plan__";

/** Shared menu styling constants - match FileTree's context menu for visual
 *  consistency across all right-click menus in the app. Exported for the
 *  session-tab context menu (UnifiedTabsBar), which shares the look. */
export const MENU_POPUP_CLASS = cn(
  "z-50 min-w-[180px] rounded-md border border-edge bg-surface py-1 shadow-2xl",
  "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
  "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
  "transition-[transform,opacity] duration-100",
);
export const MENU_ITEM_CLASS =
  "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-content-muted outline-none select-none data-[highlighted]:bg-surface-muted data-[disabled]:pointer-events-none data-[disabled]:opacity-40";

/**
 * Open-tabs bar — the horizontal strip of open files above the Monaco editor,
 * analogous to an editor's tab bar. Each tab shows the file's base name;
 * clicking activates it, the × closes it.
 *
 * Interaction model mirrors the session tabs (SessionTabs) — VS Code /
 * browser-style tab bar:
 *   - Drag a tab to reorder it (via @dnd-kit; a 6px activation distance
 *     distinguishes a drag from a click).
 *   - When tabs overflow, left/right chevron buttons scroll the strip; the
 *     mouse wheel is also translated to horizontal scroll. The native
 *     scrollbar is hidden (`no-scrollbar`); edge fades hint at more content.
 *   - A `⋯` menu on the right lists every tab for quick jumping when the
 *     strip overflows.
 *   - Middle-click on a tab closes it (browser tab-bar convention). Closing
 *     a file with unsaved edits — via ×, middle-click, or the context menu —
 *     opens a save/discard/cancel confirm instead of proceeding (see
 *     `useIdeCloseGuard`).
 *
 * Dirty state (unsaved edits) is tracked inside FileEditor and surfaced here
 * via a per-file dirty map kept in a module-level store subscription. To keep
 * this simple and avoid plumbing dirty state through the global store, the
 * FileEditor reports dirty changes through a lightweight event the bar
 * subscribes to — see `ideDirtyTracker`.
 */
export function OpenTabsBar({
  trailing,
  tall = false,
  reserveWindowControls = false,
}: {
  trailing?: React.ReactNode;
  /** Match the 40px (`h-10`) top toolbar height of LeftBar / RightPanel when
   *  mounted as a top-level column header (center-split mode). */
  tall?: boolean;
  /** True when this tab bar occupies the window's top-right edge on Windows/Linux
   *  (center-split with right panel collapsed), reserving 138px for native controls. */
  reserveWindowControls?: boolean;
} = {}) {

  const { t, locale } = useI18n();
  const { bucketKey: pid, forceSidebar } = useFilesScope();
  const openPluginPanelTabs = useSessionStore((s) => s.openPluginPanelTabs);
  const activePluginPanelTab = useSessionStore((s) => s.activePluginPanelTab);
  const setActivePluginPanelTab = useSessionStore((s) => s.setActivePluginPanelTab);
  const closePluginPanelTab = useSessionStore((s) => s.closePluginPanelTab);
  const pluginApps = useSessionStore((s) => s.pluginApps);
  const openFiles = useSessionStore((s) =>
    pid ? s.ideOpenFilesByProject[pid] ?? EMPTY_OPEN_FILES : EMPTY_OPEN_FILES,
  );
  const activeFile = useSessionStore((s) =>
    pid ? s.ideActiveFileByProject[pid] ?? null : null,
  );
  const setActiveStore = useSessionStore((s) => s.setIdeActiveFile);
  const reorderFileStore = useSessionStore((s) => s.reorderIdeFile);
  const clearIdeActiveFileStore = useSessionStore((s) => s.clearIdeActiveFile);
  const setActive = useCallback(
    (path: string) =>
      setActiveStore(path, {
        bucketKey: pid ?? undefined,
        forceSidebar: forceSidebar || undefined,
      }),
    [setActiveStore, pid, forceSidebar],
  );
  const reorderFile = useCallback(
    (from: number, to: number) => reorderFileStore(from, to, pid ?? undefined),
    [reorderFileStore, pid],
  );
  const clearIdeActiveFile = useCallback(
    () =>
      clearIdeActiveFileStore({
        bucketKey: pid ?? undefined,
        forceSidebar: forceSidebar || undefined,
      }),
    [clearIdeActiveFileStore, pid, forceSidebar],
  );
  const enqueueChatFile = useSessionStore((s) => s.enqueueChatFile);
  const dirtySet = useDirtyFiles();
  // Every close entry (×, middle-click, context menu) funnels through the
  // guard so dirty files get the save/discard confirm instead of closing raw.
  const closeGuard = useIdeCloseGuard();
  // Multi-row wrapping (toggled from the ⋯ overflow menu) vs the classic
  // single horizontally-scrolling row.
  const multiRow = useSessionStore((s) => s.tabBarMultiRow);
  const setTabBarMultiRow = useSessionStore((s) => s.setTabBarMultiRow);

  // Right-click context menu state: which file + cursor position. null =
  // menu closed. Lifted to the bar level (single Menu) rather than per-tab
  // to avoid conflicts with dnd-kit listeners on each tab.
  const [ctxMenu, setCtxMenu] = useState<{ path: string; x: number; y: number } | null>(null);

  // Plan tab: shown alongside file tabs when a plan has been opened for
  // viewing. The plan state is per-session (keyed by activeSessionId), while
  // file tabs are per-project - they coexist in the same tab bar.
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const planText = useSessionStore(
    (s) => (activeSessionId ? s.planDrawerPlanBySession[activeSessionId] ?? null : null),
  );
  const planTabActive = useSessionStore(
    (s) => (activeSessionId ? s.planTabActiveBySession[activeSessionId] ?? false : false),
  );
  const setPlanTabActive = useSessionStore((s) => s.setPlanTabActive);
  const closePlanDrawer = useSessionStore((s) => s.closePlanDrawer);
  const hasPlanTab = !!planText;

  const scrollRef = useRef<HTMLDivElement>(null);
  // Maps a tab path → its DOM node, used to scrollIntoView the active tab.
  const tabNodes = useRef<Map<string, HTMLDivElement>>(new Map());
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const recomputeScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // 1px tolerance to avoid float-rounding flakiness at the right edge.
    setCanScrollLeft(el.scrollLeft > 0);
    setCanScrollRight(el.scrollLeft < el.scrollWidth - el.clientWidth - 1);
  }, []);

  // Keep scroll-boundary state fresh on mount, on tab add/remove, and on
  // container resize. (Scroll position itself is tracked by onScroll.)
  useEffect(() => {
    recomputeScrollState();
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => recomputeScrollState());
    ro.observe(el);
    return () => ro.disconnect();
  }, [openFiles.length, recomputeScrollState]);

  // Scroll the active tab FULLY into view whenever it changes - so selecting
  // a background tab or opening a new one never leaves its close button
  // clipped. Works for BOTH file tabs (keyed by path) and the plan tab (keyed
  // by PLAN_TAB_KEY). We use a double-rAF (two frames) to ensure the DOM has
  // fully settled: the first frame lets React commit the new active-state
  // classes (which change the tab width via min-w), the second frame lets the
  // browser lay out at the new width before we measure. getBoundingClientRect
  // gives viewport-accurate positions regardless of offsetParent nesting. A
  // small right-edge buffer keeps the close button clear of the fade gradient.
  const activeTabKey = activePluginPanelTab ?? (planTabActive ? PLAN_TAB_KEY : activeFile);
  const isPlanTabActive = planTabActive && !activePluginPanelTab;
  useEffect(() => {
    if (!activeTabKey) return;
    let raf1 = 0;
    let raf2 = 0;
    let t = 0;
    const scrollTabFullyIntoView = () => {
      const node = tabNodes.current.get(activeTabKey);
      const el = scrollRef.current;
      if (!node || !el) return;
      // Multi-row layout has no horizontal overflow — just reveal the tab's
      // row vertically (the track scrolls vertically past the ~3-row cap).
      if (multiRow) {
        node.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
        return;
      }
      const nodeRect = node.getBoundingClientRect();
      const viewRect = el.getBoundingClientRect();
      const BUFFER = 10; // px - keep the close button clear of the edge fade
      if (nodeRect.left < viewRect.left + 1) {
        // Left edge clipped - scroll left to reveal the whole tab.
        el.scrollBy({ left: nodeRect.left - viewRect.left - 2, behavior: "smooth" });
      } else if (nodeRect.right > viewRect.right - BUFFER) {
        // Right edge (close button) clipped or under the fade - scroll right.
        el.scrollBy({ left: nodeRect.right - viewRect.right + BUFFER, behavior: "smooth" });
      }
    };
    const doScroll = () => {
      scrollTabFullyIntoView();
      // Re-check after the smooth scroll settles (~280ms) in case the layout
      // shifted during the animation (e.g. a sibling tab width changed).
      t = window.setTimeout(() => {
        scrollTabFullyIntoView();
        recomputeScrollState();
      }, 280);
    };
    // Double rAF: frame 1 = React commit + class application, frame 2 = layout.
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(doScroll);
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      if (t) clearTimeout(t);
    };
  }, [activeTabKey, openFiles.length, hasPlanTab, multiRow, recomputeScrollState]);

  const scrollByPage = useCallback((dir: 1 | -1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * el.clientWidth * 0.8, behavior: "smooth" });
  }, []);

  const onWheel = useCallback(
    (e: React.WheelEvent) => {
      // Translate vertical wheel into horizontal scroll so a plain mouse
      // wheel can navigate the strip. Trackpad horizontal is already deltaX.
      // In multi-row mode the wheel scrolls rows natively instead.
      if (multiRow) return;
      const el = scrollRef.current;
      if (!el) return;
      if (e.deltaY !== 0 && e.deltaX === 0) {
        el.scrollLeft += e.deltaY;
      }
    },
    [multiRow],
  );

  // ── Drag-and-drop (reorder) ──────────────────────────────────────────
  // A 6px movement activates a drag; anything less is treated as a click
  // (so tapping a tab to select it still works). Touch gets a slightly
  // longer delay so a scroll gesture isn't hijacked.
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 120, tolerance: 8 },
    }),
  );

  const onDragEnd = useCallback(
    (e: DragEndEvent) => {
      const { active, over } = e;
      if (!over || active.id === over.id) return;
      const from = openFiles.indexOf(String(active.id));
      const to = openFiles.indexOf(String(over.id));
      if (from === -1 || to === -1) return;
      reorderFile(from, to);
    },
    [openFiles, reorderFile],
  );

  if (openFiles.length === 0 && !hasPlanTab) return null;
  // The ⋯ overflow menu doubles as the multi-row toggle's home, so it stays
  // mounted in multi-row mode even though nothing scrolls horizontally.
  const showOverflowMenu = multiRow || canScrollLeft || canScrollRight;
  // rectSortingStrategy understands wrapped 2-D layouts; the horizontal
  // strategy would drag tabs along a single axis only.
  const sortStrategy = multiRow ? rectSortingStrategy : horizontalListSortingStrategy;

  return (
    <div
      role="tablist"
      aria-label="Open file tabs"
      style={
        reserveWindowControls
          ? ({ WebkitAppRegion: "drag" } as React.CSSProperties)
          : undefined
      }
      className={cn(
        "flex shrink-0 items-center shadow-[inset_0_-1px_0_0_rgb(var(--edge))]",
        reserveWindowControls
          ? "bg-surface pr-[138px]"
          : "bg-surface-muted/40 dark:bg-surface/40",
        tall
          ? multiRow
            ? "min-h-10"
            : "h-10"
          : multiRow
            ? "min-h-[38px]"
            : "h-[38px]",
      )}
    >
      {/* Left chevron — only when there's content scrolled off the left edge. */}
      {canScrollLeft && (
        <div className="flex shrink-0 items-center pl-1">
          <TabBarChevronButton
            dir="left"
            onClick={() => scrollByPage(-1)}
            title={t("ide.editor.scrollTabsLeft")}
          />
        </div>
      )}

      {/* Scrollable tab track. The native scrollbar is hidden; navigation
          is via chevrons + wheel + drag. Edge fades on either side hint at
          overflow. */}
      <div
        className="relative min-w-0 flex-1 self-stretch"
        style={
          reserveWindowControls
            ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
            : undefined
        }
      >
        <div
          ref={scrollRef}
          onScroll={recomputeScrollState}
          onWheel={onWheel}
          className={cn(
            "no-scrollbar flex h-full items-end gap-1.5 px-2.5 pt-1",
            multiRow
              ? // Wrapped rows, capped at ~3 rows — beyond that the track
                // scrolls vertically.
                "max-h-[114px] flex-wrap content-start gap-y-1 overflow-y-auto"
              : "overflow-x-auto",
          )}
        >
          {/* Plugin panel main-editor synthetic tabs (`allowMainTab`, §5.6) — pinned on the left; files open to their right */}
          {openPluginPanelTabs.map((tabKey) => {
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
            const isActive = activePluginPanelTab === tabKey;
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

          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={onDragEnd}
          >
            <SortableContext
              items={openFiles}
              strategy={sortStrategy}
            >
              {openFiles.map((path) => (
                <SortableFileTab
                  key={path}
                  path={path}
                  variant="attached"
                  isActive={path === activeFile && !planTabActive && !activePluginPanelTab}
                  dirty={dirtySet.has(path)}
                  multiRow={multiRow}
                  registerNode={(node) => {
                    if (node) tabNodes.current.set(path, node);
                    else tabNodes.current.delete(path);
                  }}
                  onActivate={() => {
                    setActive(path);
                    // Deactivate the plan tab so the file tab takes focus.
                    if (activeSessionId && planTabActive) {
                      setPlanTabActive(activeSessionId, false);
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

          {/* Plan tab - not draggable, sits after the file tabs. Clicking
              activates the plan view (clears activeFile, sets planTabActive);
              the × closes the plan tab entirely. */}
          {hasPlanTab && (
            <div
              ref={(node) => {
                if (node) tabNodes.current.set(PLAN_TAB_KEY, node);
                else tabNodes.current.delete(PLAN_TAB_KEY);
              }}
              role="tab"
              aria-selected={isPlanTabActive}
              title={t("ide.editor.viewPlan")}
              onClick={() => {
                if (activeSessionId) {
                  clearIdeActiveFile();
                  setPlanTabActive(activeSessionId, true);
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
              {/* Close button keeps a fixed slot so hovering never shifts the label. */}
              <button
                type="button"
                aria-label={t("ide.editor.closePlanTabAria")}
                onClick={(e) => {
                  e.stopPropagation();
                  if (activeSessionId) closePlanDrawer(activeSessionId);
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

        {/* Edge fades — overlay only, pointer-events disabled so they never
            intercept tab clicks. Shown per-direction based on scroll state. */}
        {canScrollLeft && (
          <div className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-surface to-transparent" />
        )}
        {canScrollRight && (
          <div className="pointer-events-none absolute inset-y-0 right-0 w-6 bg-gradient-to-l from-surface to-transparent" />
        )}
      </div>

      {(canScrollRight || showOverflowMenu || trailing) && (
        <div
          style={
            reserveWindowControls
              ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
              : undefined
          }
          className={cn("flex shrink-0 self-start items-center gap-0.5 px-1", tall ? "h-10" : "h-[38px]")}
        >
          {/* Right chevron — only when there's content scrolled off the right edge. */}
          {canScrollRight && (
            <TabBarChevronButton
              dir="right"
              onClick={() => scrollByPage(1)}
              title={t("ide.editor.scrollTabsRight")}
            />
          )}

          {/* Overflow menu — lists every open file for quick jumping. Shown when
              the strip overflows, and always in multi-row mode (it hosts the
              layout toggle). */}
          {showOverflowMenu && (
            <TabBarOverflowMenu
              heading={t("ide.editor.openFiles")}
              multiRow={multiRow}
              onToggleMultiRow={setTabBarMultiRow}
              items={[
                ...openFiles.map((path) => ({
                  key: path,
                  label: basename(path),
                  title: path,
                  active: path === activeFile && !planTabActive && !activePluginPanelTab,
                  dotClass: dirtySet.has(path) ? "bg-accent animate-pulse" : undefined,
                })),
                ...(hasPlanTab ? [{
                  key: "__plan__",
                  label: t("ide.editor.planTab"),
                  title: t("ide.editor.viewPlan"),
                  active: isPlanTabActive,
                  dotClass: undefined as string | undefined,
                }] : []),
              ]}
              onSelect={(key) => {
                if (key === "__plan__") {
                  if (activeSessionId) {
                    clearIdeActiveFile();
                    setPlanTabActive(activeSessionId, true);
                  }
                } else {
                  setActive(key);
                  if (activeSessionId && planTabActive) {
                    setPlanTabActive(activeSessionId, false);
                  }
                }
              }}
            />
          )}

          {trailing}
        </div>
      )}

      {/* Right-click context menu for file tabs. Controlled + cursor-anchored

          (Pattern B from LeftBar) so it opens exactly at the cursor position,
          and doesn't conflict with dnd-kit listeners on the tab. */}
      <FileTabContextMenu
        ctxMenu={ctxMenu}
        onClose={() => setCtxMenu(null)}
        actions={{
          close: (p) => closeGuard.requestClose({ kind: "one", path: p }),
          closeOthers: (p) => closeGuard.requestClose({ kind: "others", keep: p }),
          closeAll: () => closeGuard.requestClose({ kind: "all" }),
          activate: (p) => setActive(p),
          addToChat: (p) => enqueueChatFile(p),
        }}
      />

      {/* Unsaved-changes confirm for close requests that touch dirty files. */}
      {closeGuard.dialog}
    </div>
  );
}

interface SortableFileTabProps {
  path: string;
  isActive: boolean;
  dirty: boolean;
  /** Multi-row wrapping layout: tabs keep their natural content width
   *  (capped at max-w, never stretched with flex-1) and wrap onto additional
   *  rows with a bottom divider in vscode variant. Omit for the single-row
   *  horizontally-scrolling strip. */
  multiRow?: boolean;
  /** Visual style: "vscode" (default, flat edge-to-edge editor tabs with top
   *  accent bar) or "attached" (titlebar browser-style tab merging into the
   *  surface below). */
  variant?: "vscode" | "attached";
  /** True when this is the leftmost tab in the unified strip. */
  isFirst?: boolean;
  registerNode: (node: HTMLDivElement | null) => void;
  onActivate: () => void;
  onClose: () => void;
  /** Right-click handler: opens the context menu at the cursor. */
  onContextMenu: (e: React.MouseEvent) => void;
}

/** A single file tab. Exported so the unified tab bar (tabs displayMode)
 *  can render file tabs inside its own DndContext — `useSortable` binds
 *  per-item, so the same component works under any shared context. */
export function SortableFileTab({
  path,
  isActive,
  dirty,
  multiRow,
  variant = "vscode",
  isFirst = false,
  registerNode,
  onActivate,
  onClose,
  onContextMenu,
}: SortableFileTabProps) {
  const { t } = useI18n();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: path });

  // Merge the dnd-kit node ref with our registry ref.
  const setRefs = useCallback(
    (node: HTMLDivElement | null) => {
      setNodeRef(node);
      registerNode(node);
    },
    [setNodeRef, registerNode],
  );

  // The sortable transform reorders visually during a drag; while dragging
  // the source tab is dimmed and lifted slightly. no-drag: when hosted in
  // the titlebar's unified strip (UnifiedTabsBar) the chip must opt out of
  // the window-drag region so dnd reorder wins; harmless in the standalone
  // OpenTabsBar (right panel), which isn't inside a drag region.
  const style: React.CSSProperties = {
    WebkitAppRegion: "no-drag",
    transform: CSS.Transform.toString(transform),
    transition,
    ...(isDragging ? { zIndex: 10, opacity: 0.6 } : undefined),
  } as React.CSSProperties;

  const handleClose = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      onClose();
    },
    [onClose],
  );

  // Middle-click closes (browser tab-bar convention); primary mouse-down
  // activates immediately when in attached mode.
  const onMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button === 1) {
        e.preventDefault();
        onClose();
      } else if (e.button === 0 && !isActive) {
        onActivate();
      }
    },
    [onClose, onActivate, isActive],
  );

  const isExternal = !isUnderKnownProject(path);

  return (
    <div
      ref={setRefs}
      style={style}
      {...attributes}
      {...listeners}
      onClick={() => {
        if (!isActive) onActivate();
      }}
      onMouseDown={onMouseDown}
      onContextMenu={onContextMenu}
      role="tab"
      aria-selected={isActive}
      title={isExternal ? `${t("ide.editor.externalReadOnly")} · ${path}` : path}
      className={cn(
        "group relative flex cursor-pointer select-none items-center gap-1.5",
        variant !== "attached" && "transition-colors duration-100",
        variant === "attached"
          ? cn(
              "h-[34px] px-2.5 text-[11px] rounded-t-xl rounded-b-none",
              "min-w-0 max-w-[180px] shrink-0",
              isActive
                ? "z-10 pb-px bg-surface text-content font-medium border-t border-x border-edge"
                : "text-content-muted hover:text-content hover:bg-surface-hover/50 border-t border-x border-transparent",
            )
          : cn(
              "h-8 pl-2.5 pr-1.5 text-[12px] border-r border-edge/60",
              "min-w-0 max-w-[180px] shrink-0",
              multiRow && "border-b border-edge/60",
              isActive
                ? "bg-surface text-content font-medium"
                : "bg-transparent text-content-muted hover:bg-surface/60 hover:text-content",
            ),
        isDragging && "shadow-lg opacity-80 z-20 bg-surface",
      )}
    >
      {variant === "attached" && isActive && <TabInverseCorners showLeft={!isFirst} />}
      {variant === "vscode" && isActive && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-accent"
        />
      )}
      {/* File-type icon + file name. The icon is shrink-0 so it survives
          truncation; the name flex-1 + min-w-0 truncates with ellipsis when
          space is tight. The tab's own max-w governs the overall cap. */}
      <FileTypeIcon path={path} size={15} className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        {basename(path)}
      </span>
      {isExternal && (
        <IconLock
          size={11}
          className="shrink-0 text-content-subtle/80"
          aria-label={t("ide.editor.externalReadOnly")}
        />
      )}
      {/* Dirty (unsaved) marker OR close button — same layout slot. The
          marker is the "edited" icon: it holds the slot on both active and
          inactive tabs; hovering the tab swaps it for the × (VS Code-style).
          Closing a dirty file goes through the parent's save/discard confirm
          (useIdeCloseGuard), so the button can stay reachable. On clean tabs
          the × occupies the slot only when visible: always on the active tab,
          on hover otherwise (`hidden` keeps the flex-1 name filling the chip). */}
      {dirty ? (
        <span className="relative ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center">
          <span
            className="absolute h-1.5 w-1.5 rounded-full bg-accent animate-pulse group-hover:hidden"
            title={t("ide.editor.unsaved")}
          />
          <button
            type="button"
            aria-label={t("ide.editor.closeTabAria")}
            onClick={handleClose}
            onPointerDown={(e) => e.stopPropagation()}
            onMouseDown={(e) => e.stopPropagation()}
            className="absolute inset-0 hidden items-center justify-center rounded text-content-subtle transition-colors hover:bg-black/10 dark:hover:bg-white/15 hover:text-content group-hover:flex"
            title={t("common.close")}
          >
            <IconX size={10} />
          </button>
        </span>
      ) : (
        <button
          type="button"
          aria-label={t("ide.editor.closeTabAria")}
          onClick={handleClose}
          onPointerDown={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          className={cn(
            // Always in flow — opacity swap, never display swap. A hover-
            // appearing button shifts the title on every hover ("hover
            // jump"); the slot is reserved and the glyph fades in instead.
            // Invisible state also opts out of clicks so it can't swallow a
            // tap meant for the tab body.
            "ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-all hover:bg-black/10 dark:hover:bg-white/15 hover:text-content",
            isActive
              ? "opacity-100"
              : "opacity-0 pointer-events-none group-hover:pointer-events-auto group-hover:opacity-100",
          )}
          title={t("common.close")}
        >
          <IconX size={10} />
        </button>
      )}
    </div>
  );
}

/* ───────────────────────── context menu ───────────────────────── */

/** Actions available from the file-tab context menu. Passed in from
 *  OpenTabsBar (or the unified tab bar) so the menu component stays
 *  presentational. */
export interface FileTabContextMenuActions {
  close: (path: string) => void;
  closeOthers: (keepPath: string) => void;
  closeAll: () => void;
  activate: (path: string) => void;
  addToChat: (path: string) => void;
}

/** Cursor-anchored right-click menu for editor file tabs. Renders a single
 *  controlled `Menu.Root` (open iff ctxMenu is non-null) with a virtual anchor
 *  positioned at the cursor coordinates. Items: close, close others, close
 *  all, copy path, add to chat. Closes after any action. Exported for the
 *  unified tab bar. */
export function FileTabContextMenu({
  ctxMenu,
  onClose,
  actions,
}: {
  ctxMenu: { path: string; x: number; y: number } | null;
  onClose: () => void;
  actions: FileTabContextMenuActions;
}) {
  const { t } = useI18n();
  // Virtual anchor at the cursor position so the menu opens exactly where the
  // user right-clicked (base-ui's ContextMenu.Trigger anchors to the element
  // edge, not the cursor); frozen at the last coords during the exit
  // transition so the closing popup doesn't flash at the top-left corner.
  const anchor = useCursorAnchor(ctxMenu);

  const path = ctxMenu?.path;

  const handleCopyPath = () => {
    if (path) navigator.clipboard.writeText(path).catch(() => {});
  };

  return (
    <Menu.Root open={!!ctxMenu} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Menu.Portal>
        <Menu.Positioner anchor={anchor} side="bottom" align="start" sideOffset={4}>
          <Menu.Popup className={MENU_POPUP_CLASS}>
            <Menu.Item
              onClick={() => { if (path) actions.close(path); }}
              className={MENU_ITEM_CLASS}
            >
              <IconX size={14} className="shrink-0" />
              <span>{t("common.close")}</span>
            </Menu.Item>
            <Menu.Item
              onClick={() => { if (path) actions.closeOthers(path); }}
              className={MENU_ITEM_CLASS}
            >
              <IconX size={14} className="shrink-0 opacity-50" />
              <span>{t("ide.editor.closeOthers")}</span>
            </Menu.Item>
            <Menu.Item
              onClick={() => actions.closeAll()}
              className={MENU_ITEM_CLASS}
            >
              <IconStack2 size={14} className="shrink-0" />
              <span>{t("ide.editor.closeAll")}</span>
            </Menu.Item>
            <Menu.Separator className="my-1 h-px bg-edge" />
            <Menu.Item
              onClick={() => { if (path) actions.addToChat(path); }}
              className={MENU_ITEM_CLASS}
            >
              <IconMessage size={14} className="shrink-0" />
              <span>{t("ide.editor.addToChat")}</span>
            </Menu.Item>
            <Menu.Item
              onClick={handleCopyPath}
              className={MENU_ITEM_CLASS}
            >
              <IconCopy size={14} className="shrink-0" />
              <span>{t("ide.editor.copyPath")}</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

/* ───────────────────────── dirty tracking ─────────────────────────
 *
 * FileEditor instances report their dirty state (content diverges from the
 * last-saved content) through this tiny pub/sub. It avoids putting transient
 * per-file dirty flags into the global store (which would churn selectors on
 * every keystroke). The bar subscribes and re-renders only when the set of
 * dirty files changes.
 *
 * The tracker is module-scoped and resets on full app reload — acceptable
 * since dirty state is inherently ephemeral (unsaved edits don't survive a
 * restart anyway). */

const dirtyFiles = new Set<string>();
const listeners = new Set<() => void>();

export const ideDirtyTracker = {
  set(filePath: string, dirty: boolean) {
    const had = dirtyFiles.has(filePath);
    if (dirty && !had) dirtyFiles.add(filePath);
    else if (!dirty && had) dirtyFiles.delete(filePath);
    else return; // no change
    listeners.forEach((fn) => fn());
  },
  has(filePath: string) {
    return dirtyFiles.has(filePath);
  },
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

/** Hook returning the current set of dirty file paths. Re-renders the caller
 *  when the set changes. Exported for the unified tab bar, which shows the
 *  same dirty dots on its file tabs. */
export function useDirtyFiles(): Set<string> {
  // We use useSyncExternalStore for correctness (tears-free under concurrent
  // React). The snapshot is the Set itself; since we never mutate it in place
  // without notifying, identity is stable between notifications.
  return useSyncExternalStore(
    ideDirtyTracker.subscribe,
    () => dirtyFiles,
    () => dirtyFiles,
  );
}

/* ───────────────────── unsaved-changes close guard ─────────────────────
 *
 * Every tab-bar close entry funnels through this guard. A close that touches
 * dirty (unsaved) files opens a three-way confirm (save & close / discard /
 * cancel) instead of proceeding raw — the old behavior refused to close dirty
 * files at all (× hidden, middle-click blocked), which stranded unsaved work
 * behind a full save first. */

/** A close request: one path, every file except `keep`, or all files. */
export type IdeCloseTarget =
  | { kind: "one"; path: string }
  | { kind: "others"; keep: string }
  | { kind: "all" };

export function useIdeCloseGuard() {
  const { t } = useI18n();
  const { bucketKey: scopePid, forceSidebar } = useFilesScope();
  const [pending, setPending] = useState<IdeCloseTarget | null>(null);

  const resolvePaths = useCallback(
    (target: IdeCloseTarget): string[] => {
      const s = useSessionStore.getState();
      const pid = scopePid ?? s.activeProjectId;
      const open = (pid ? s.ideOpenFilesByProject[pid] : null) ?? [];
      if (target.kind === "one") return [target.path];
      if (target.kind === "others") return open.filter((p) => p !== target.keep);
      return [...open];
    },
    [scopePid],
  );

  const runClose = useCallback(
    (target: IdeCloseTarget) => {
      const s = useSessionStore.getState();
      const opts = {
        bucketKey: scopePid ?? undefined,
        forceSidebar: forceSidebar || undefined,
      };
      if (target.kind === "one") s.closeFileInIde(target.path, opts);
      else if (target.kind === "others") s.closeOtherFilesInIde(target.keep, opts.bucketKey);
      else s.closeAllFilesInIde(opts);
    },
    [scopePid, forceSidebar],
  );

  const requestClose = useCallback(
    (target: IdeCloseTarget) => {
      const dirty = resolvePaths(target).filter((p) => ideDirtyTracker.has(p));
      if (dirty.length === 0) {
        runClose(target);
        return;
      }
      setPending(target);
    },
    [resolvePaths, runClose],
  );

  // Save & close: persist every dirty file from its cached Monaco model (the
  // same content the editor would Ctrl+S), then close. Any failure aborts the
  // whole close — files stay open and dirty, a toast explains why.
  const saveAndClose = useCallback(async () => {
    const target = pending;
    if (!target) return;
    const dirty = resolvePaths(target).filter((p) => ideDirtyTracker.has(p));
    const saved = await useSessionStore.getState().saveIdeFilesFromModels(dirty);
    if (saved.length < dirty.length) {
      useToastStore.getState().push({
        kind: "error",
        title: t("ide.editor.saveFailed"),
        body: t("ide.editor.closeSaveFailedBody"),
      });
      return;
    }
    dirty.forEach((p) => ideDirtyTracker.set(p, false));
    runClose(target);
    setPending(null);
  }, [pending, resolvePaths, runClose, t]);

  // Discard & close: drop the in-memory edits (the close actions dispose the
  // models) and clear the dirty flags — background tabs get no editor unmount
  // event, so without this the dot would ghost onto a reopened tab.
  const discardAndClose = useCallback(() => {
    const target = pending;
    if (!target) return;
    resolvePaths(target).forEach((p) => ideDirtyTracker.set(p, false));
    runClose(target);
    setPending(null);
  }, [pending, resolvePaths, runClose]);

  const dialog = pending ? (
    <ConfirmDialog
      open
      title={t("ide.editor.closeDirtyTitle")}
      description={
        pending.kind === "one"
          ? t("ide.editor.closeDirtyDescOne", { name: basename(pending.path) })
          : t("ide.editor.closeDirtyDescMany", {
              n: resolvePaths(pending).filter((p) => ideDirtyTracker.has(p)).length,
            })
      }
      confirmText={
        pending.kind === "one"
          ? t("ide.editor.saveAndClose")
          : t("ide.editor.saveAllAndClose")
      }
      altText={t("ide.editor.discardAndClose")}
      altDanger
      onAlt={discardAndClose}
      onOpenChange={(open) => {
        if (!open) setPending(null);
      }}
      onConfirm={() => {
        void saveAndClose();
      }}
    />
  ) : null;

  return { requestClose, dialog };
}
