import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type {
  RightPanelRailConfig,
  RightPanelRailLabelMode,
  RightPanelRailVerticalWidth,
} from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAdjustmentsHorizontal,
  IconArrowLeft,
  IconCheck,
  IconExternalLink,
  IconEyeOff,
  IconGripVertical,
  IconLayoutGrid,
  IconLayoutNavbar,
  IconLayoutSidebarRight,
  IconMaximize,
  IconMinimize,
  IconPin,
  IconPinFilled,
  IconSearch,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useIsDarkTheme } from "@renderer/lib/theme.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";

export type RailItemGroup = "core" | "plugin" | "session";

export interface RailItem {
  id: string;
  group: RailItemGroup;
  title: string;
  /** Short 2–4 char label shown inside expanded pill tabs. */
  shortLabel: string;
  /** Secondary text shown in the Panel Hub (e.g. plugin displayName or shortcut). */
  subtitle?: string;
  /** Extra search terms (e.g. pluginKey, panelId, English/Chinese aliases). */
  searchText?: string;
  /** Semantic default tint hex (used when colorTint is enabled and no custom override exists). */
  defaultColor: string;
  /** Optional shortcut hint string (e.g. "Ctrl+Shift+B"). */
  shortcutHint?: string;
  badgeCount?: number;
  attention?: boolean;
  /** True when this session-scoped tab is currently open in the active session. */
  isOpenSessionTab?: boolean;
  /** True when an open session-scoped tab should render in the very first slot
   *  of the rail (before pinned core tabs), e.g. the active Bot's Overview tab. */
  leading?: boolean;
  allowMainTab?: boolean;
  icon: ReactNode;
  onSelect: () => void;
  /** Close callback for ephemeral / session tabs. */
  onCloseEphemeral?: () => void;
  onOpenInMainTab?: () => void;
}

export const RAIL_COLOR_SWATCHES: readonly string[] = [
  "#38bdf8", // sky
  "#60a5fa", // blue
  "#818cf8", // indigo
  "#2dd4bf", // teal
  "#34d399", // emerald
  "#fbbf24", // amber
  "#fb923c", // orange
  "#f472b6", // pink
];

/** Deterministic tint color for a plugin panel when no custom override is set. */
export function defaultPluginTintColor(tabKey: string): string {
  let hash = 0;
  for (let i = 0; i < tabKey.length; i++) {
    hash = (hash * 31 + tabKey.charCodeAt(i)) | 0;
  }
  const idx = Math.abs(hash) % RAIL_COLOR_SWATCHES.length;
  return RAIL_COLOR_SWATCHES[idx]!;
}

/** Trim a panel title into a concise label for rail pills. */
export function deriveShortRailLabel(title: string): string {
  const clean = title.trim();
  if (!clean) return title;
  // Prefer the leading segment before separators like " - ", " / ", " · ", " ("
  const first = clean.split(/\s*(?:[-/·—|]|[(（])\s*/)[0]?.trim() || clean;
  // Cap length gently for CJK vs Latin strings (ellipsis in CSS handles fine trim)
  return first.length > 10 ? first.slice(0, 10) : first;
}

function estimateRailItemWidth(
  item: RailItem,
  isActive: boolean,
  isEphemeral: boolean,
  labelMode: RightPanelRailLabelMode,
): number {
  const showLabel = labelMode === "all" || (labelMode === "active" && isActive);
  if (!showLabel) return 28;
  let textPx = 0;
  for (const ch of item.shortLabel) {
    textPx += /[\x00-\x7f]/.test(ch) ? 6.8 : 11.6;
  }
  const clampedText = Math.min(72, textPx);
  return Math.ceil(28 + 5 + clampedText + (isEphemeral ? 18 : 6));
}

interface RightPanelRailProps {
  items: RailItem[];
  activeId: string | null;
  config: RightPanelRailConfig;
  onUpdateConfig: (
    patch:
      | Partial<RightPanelRailConfig>
      | ((prev: RightPanelRailConfig) => RightPanelRailConfig),
  ) => void;
  onResetConfig: () => void;
  maximized: boolean;
  onToggleMaximized: () => void;
}

interface TooltipState {
  item: RailItem;
  isEphemeral: boolean;
  rect: DOMRect;
}

interface ContextMenuState {
  x: number;
  y: number;
  item: RailItem;
}

export function RightPanelRail({
  items,
  activeId,
  config,
  onUpdateConfig,
  onResetConfig,
  maximized,
  onToggleMaximized,
}: RightPanelRailProps) {
  const { t } = useI18n();
  const isDark = useIsDarkTheme();
  const isVertical = config.orientation === "vertical";
  const isStandaloneVertical = isVertical && config.verticalPlacement === "standalone";
  const vWidth = config.verticalWidth;
  const vBtnSizeClass =
    vWidth === 36
      ? "h-[26px] w-[26px] min-w-[26px]"
      : vWidth === 44
        ? "h-[32px] w-[32px] min-w-[32px]"
        : "h-[30px] w-[30px] min-w-[30px]";
  const vActiveBarOffsetClass = isStandaloneVertical
    ? vWidth === 44
      ? "-right-[5px]"
      : "-right-[4px]"
    : vWidth === 44
      ? "-left-[5px]"
      : "-left-[4px]";

  // Rail width measurement for responsive horizontal overflow
  const railRef = useRef<HTMLDivElement>(null);
  const [railWidth, setRailWidth] = useState<number>(420);

  useEffect(() => {
    if (isVertical) return;
    const el = railRef.current;
    if (!el) return;
    const update = () => {
      const w = el.clientWidth;
      if (w > 0) setRailWidth(w);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isVertical]);

  // Vertical scroll fade masks
  const vScrollRef = useRef<HTMLDivElement>(null);
  const [vFadeTop, setVFadeTop] = useState(false);
  const [vFadeBot, setVFadeBot] = useState(false);

  const updateVScrollFades = useCallback(() => {
    const el = vScrollRef.current;
    if (!el) {
      setVFadeTop(false);
      setVFadeBot(false);
      return;
    }
    setVFadeTop(el.scrollTop > 4);
    setVFadeBot(el.scrollTop + el.clientHeight < el.scrollHeight - 4);
  }, []);

  // Panel Hub popover state
  const [hubOpen, setHubOpen] = useState(false);
  const [hubMode, setHubMode] = useState<"quick" | "manage">("quick");
  const [hubQuery, setHubQuery] = useState("");
  const [kbIndex, setKbIndex] = useState(0);
  const [hubAnchorRect, setHubAnchorRect] = useState<DOMRect | null>(null);
  const hubRef = useRef<HTMLDivElement>(null);
  const hubTriggerRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const syncHubAnchorRect = useCallback(() => {
    const el = hubTriggerRef.current;
    if (!el) return;
    setHubAnchorRect(el.getBoundingClientRect());
  }, []);

  useEffect(() => {
    if (!hubOpen) return;
    syncHubAnchorRect();
    const onResize = () => syncHubAnchorRect();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [hubOpen, isVertical, config.verticalPlacement, vWidth, syncHubAnchorRect]);

  // Right-click context menu state
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const ctxRef = useRef<HTMLDivElement>(null);

  // Suppress native BrowserView whenever Hub or ContextMenu overlaps it
  useSuppressBrowserView(hubOpen, hubRef);
  useSuppressBrowserView(ctxMenu !== null, ctxRef);

  // Instant follow tooltip state (90ms initial delay, 0ms while gliding)
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);
  const ttWarmRef = useRef(false);
  const ttShowTimerRef = useRef<number | null>(null);
  const ttHideTimerRef = useRef<number | null>(null);

  const clearTooltipNow = useCallback(() => {
    if (ttShowTimerRef.current !== null) window.clearTimeout(ttShowTimerRef.current);
    if (ttHideTimerRef.current !== null) window.clearTimeout(ttHideTimerRef.current);
    ttShowTimerRef.current = null;
    ttHideTimerRef.current = null;
    ttWarmRef.current = false;
    setTooltip(null);
  }, []);

  const showTooltipFor = useCallback((el: HTMLElement, item: RailItem, isEphemeral: boolean) => {
    if (ttHideTimerRef.current !== null) {
      window.clearTimeout(ttHideTimerRef.current);
      ttHideTimerRef.current = null;
    }
    const paint = () => {
      const rect = el.getBoundingClientRect();
      ttWarmRef.current = true;
      setTooltip({ item, isEphemeral, rect });
    };
    if (ttShowTimerRef.current !== null) {
      window.clearTimeout(ttShowTimerRef.current);
      ttShowTimerRef.current = null;
    }
    if (ttWarmRef.current) {
      paint();
    } else {
      ttShowTimerRef.current = window.setTimeout(paint, 90);
    }
  }, []);

  const scheduleHideTooltip = useCallback(() => {
    if (ttShowTimerRef.current !== null) {
      window.clearTimeout(ttShowTimerRef.current);
      ttShowTimerRef.current = null;
    }
    ttHideTimerRef.current = window.setTimeout(() => {
      ttWarmRef.current = false;
      setTooltip(null);
    }, 150);
  }, []);

  useEffect(() => {
    return () => {
      if (ttShowTimerRef.current !== null) window.clearTimeout(ttShowTimerRef.current);
      if (ttHideTimerRef.current !== null) window.clearTimeout(ttHideTimerRef.current);
    };
  }, []);

  // Drag-and-drop state for rail & manage view
  const [dragSrcId, setDragSrcId] = useState<string | null>(null);
  const [dragOverInfo, setDragOverInfo] = useState<{
    id: string;
    side: "left" | "right" | "top" | "bottom";
  } | null>(null);
  const [dragOverHub, setDragOverHub] = useState(false);
  const [manageDragSrcId, setManageDragSrcId] = useState<string | null>(null);
  const [manageDragOverId, setManageDragOverId] = useState<string | null>(null);

  // Close popovers on outside click / Escape
  useEffect(() => {
    if (!hubOpen && !ctxMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (ctxMenu && ctxRef.current && target && !ctxRef.current.contains(target)) {
        setCtxMenu(null);
      }
      if (
        hubOpen &&
        hubRef.current &&
        target &&
        !hubRef.current.contains(target) &&
        (!hubTriggerRef.current || !hubTriggerRef.current.contains(target))
      ) {
        setHubOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (ctxMenu) setCtxMenu(null);
        else if (hubOpen) setHubOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [hubOpen, ctxMenu]);

  // Auto-focus search box when Hub opens in quick mode
  useEffect(() => {
    if (hubOpen && hubMode === "quick") {
      const timer = window.setTimeout(() => searchInputRef.current?.focus(), 16);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [hubOpen, hubMode]);

  const itemMap = useMemo(() => {
    const map = new Map<string, RailItem>();
    for (const item of items) map.set(item.id, item);
    return map;
  }, [items]);

  const hiddenSet = useMemo(() => new Set(config.hiddenIds), [config.hiddenIds]);

  /** Reconcile persisted `pinnedOrder` + `hiddenIds` against currently available items. */
  const { pinnedItems, hiddenNonSessionItems, unpinnedSessionItems, ephemeralItems } = useMemo(() => {
    const pinned: RailItem[] = [];
    const seen = new Set<string>();

    // 1. User-ordered items still available & not hidden
    for (const id of config.pinnedOrder) {
      if (hiddenSet.has(id) || seen.has(id)) continue;
      const found = itemMap.get(id);
      if (found) {
        pinned.push(found);
        seen.add(id);
      }
    }

    // 2. Append any core or enabled plugin panel that isn't explicitly ordered or hidden
    for (const item of items) {
      if (seen.has(item.id) || hiddenSet.has(item.id)) continue;
      if (item.group === "core" || item.group === "plugin") {
        pinned.push(item);
        seen.add(item.id);
      }
    }

    // Safety guard: never leave the rail with 0 pinned items if any core/plugin exists
    if (pinned.length === 0 && items.length > 0) {
      const firstCore = items.find((i) => i.group === "core") ?? items[0]!;
      pinned.push(firstCore);
      seen.add(firstCore.id);
    }

    const pinnedIdSet = new Set(pinned.map((i) => i.id));

    const hiddenNonSession = items.filter(
      (i) => !pinnedIdSet.has(i.id) && i.group !== "session",
    );
    const unpinnedSession = items.filter(
      (i) => !pinnedIdSet.has(i.id) && i.group === "session",
    );

    // Ephemeral visitors: open session tabs (not pinned) + active hidden core/plugin tab
    const ephemeral: RailItem[] = [];
    const epSeen = new Set<string>();
    for (const item of items) {
      if (pinnedIdSet.has(item.id)) continue;
      if (item.group === "session" && item.isOpenSessionTab) {
        ephemeral.push(item);
        epSeen.add(item.id);
      }
    }
    if (activeId && !pinnedIdSet.has(activeId) && !epSeen.has(activeId)) {
      const activeHidden = itemMap.get(activeId);
      if (activeHidden) {
        ephemeral.push(activeHidden);
      }
    }

    return {
      pinnedItems: pinned,
      hiddenNonSessionItems: hiddenNonSession,
      unpinnedSessionItems: unpinnedSession,
      ephemeralItems: ephemeral,
    };
  }, [items, itemMap, config.pinnedOrder, hiddenSet, activeId]);

  const pinnedIdSet = useMemo(() => new Set(pinnedItems.map((i) => i.id)), [pinnedItems]);

  /** Compute which pinned items fit in the available horizontal width vs overflow into the Hub.
   *  In vertical mode all pinned items remain directly reachable via scrolling. */
  const { visiblePinned, overflowPinned } = useMemo(() => {
    if (isVertical) {
      return { visiblePinned: pinnedItems, overflowPinned: [] as RailItem[] };
    }
    // Reserve space for right-end Hub trigger + maximize button + rail horizontal padding
    const availWidth = Math.max(120, railWidth - 96);
    let reserved = 0;
    for (const ep of ephemeralItems) {
      reserved += estimateRailItemWidth(ep, ep.id === activeId, true, config.labelMode) + 3;
    }
    if (ephemeralItems.length > 0 && config.groupDivider) {
      reserved += 9;
    }

    const visible: RailItem[] = [];
    const overflow: RailItem[] = [];
    let used = reserved;
    let prevGroup: RailItemGroup | null = null;

    for (const item of pinnedItems) {
      const sepW = config.groupDivider && prevGroup && prevGroup !== item.group ? 9 : 0;
      const w =
        estimateRailItemWidth(item, item.id === activeId, false, config.labelMode) + 3 + sepW;
      if (used + w <= availWidth || visible.length < 2) {
        visible.push(item);
        used += w;
        prevGroup = item.group;
      } else {
        overflow.push(item);
      }
    }

    // Keep the currently active pinned item visible even on narrow widths
    if (activeId) {
      const activeIdx = overflow.findIndex((i) => i.id === activeId);
      if (activeIdx !== -1 && visible.length > 0) {
        const [activeItem] = overflow.splice(activeIdx, 1);
        const displaced = visible.pop()!;
        visible.push(activeItem!);
        overflow.unshift(displaced);
      }
    }

    return { visiblePinned: visible, overflowPinned: overflow };
  }, [isVertical, railWidth, pinnedItems, ephemeralItems, activeId, config.labelMode, config.groupDivider]);

  useEffect(() => {
    if (!isVertical) return;
    const el = vScrollRef.current;
    if (!el) return;
    updateVScrollFades();
    const ro = new ResizeObserver(updateVScrollFades);
    ro.observe(el);
    return () => ro.disconnect();
  }, [
    isVertical,
    pinnedItems.length,
    ephemeralItems.length,
    config.groupDivider,
    vWidth,
    updateVScrollFades,
  ]);

  const overflowIdSet = useMemo(() => new Set(overflowPinned.map((i) => i.id)), [overflowPinned]);

  const resolveColor = useCallback(
    (item: RailItem) => config.customColors[item.id] ?? item.defaultColor,
    [config.customColors],
  );

  // ── Mutation helpers ──
  const buildCanonicalPinnedIds = useCallback(
    () => pinnedItems.map((i) => i.id),
    [pinnedItems],
  );

  // Preserve IDs that are currently absent from `items` (e.g. a plugin opened
  // in the main editor tab or temporarily disabled) at their previous index so
  // reordering/hiding other items doesn't drop their saved rail position.
  const mergePreservedOrder = useCallback(
    (nextOrder: string[], prevOrder: string[], hiddenIds: string[]) => {
      const nextSet = new Set(nextOrder);
      const hidden = new Set(hiddenIds);
      const merged = [...nextOrder];
      for (let i = 0; i < prevOrder.length; i++) {
        const id = prevOrder[i]!;
        if (nextSet.has(id) || hidden.has(id) || itemMap.has(id)) continue;
        merged.splice(Math.min(i, merged.length), 0, id);
      }
      return merged;
    },
    [itemMap],
  );

  const togglePin = useCallback(
    (id: string, forcePin?: boolean) => {
      const currentlyPinned = pinnedIdSet.has(id);
      const nextPin = forcePin ?? !currentlyPinned;
      const currentOrder = buildCanonicalPinnedIds();

      if (nextPin && !currentlyPinned) {
        onUpdateConfig((prev) => {
          const nextHidden = prev.hiddenIds.filter((x) => x !== id);
          return {
            ...prev,
            pinnedOrder: mergePreservedOrder(
              [...currentOrder.filter((x) => x !== id), id],
              prev.pinnedOrder,
              nextHidden,
            ),
            hiddenIds: nextHidden,
          };
        });
      } else if (!nextPin && currentlyPinned) {
        if (currentOrder.length <= 1) return; // keep at least 1 pinned tab
        onUpdateConfig((prev) => {
          const nextHidden = prev.hiddenIds.includes(id)
            ? prev.hiddenIds
            : [...prev.hiddenIds, id];
          return {
            ...prev,
            pinnedOrder: mergePreservedOrder(
              currentOrder.filter((x) => x !== id),
              prev.pinnedOrder,
              nextHidden,
            ),
            hiddenIds: nextHidden,
          };
        });
      }
    },
    [pinnedIdSet, buildCanonicalPinnedIds, mergePreservedOrder, onUpdateConfig],
  );

  const reorderPinned = useCallback(
    (srcId: string, targetId: string, insertBefore: boolean) => {
      if (srcId === targetId) return;
      const currentOrder = buildCanonicalPinnedIds().filter((id) => id !== srcId);
      const targetIdx = currentOrder.indexOf(targetId);
      if (targetIdx === -1) return;
      currentOrder.splice(insertBefore ? targetIdx : targetIdx + 1, 0, srcId);
      onUpdateConfig((prev) => {
        const nextHidden = prev.hiddenIds.filter((id) => id !== srcId);
        return {
          ...prev,
          pinnedOrder: mergePreservedOrder(currentOrder, prev.pinnedOrder, nextHidden),
          hiddenIds: nextHidden,
        };
      });
    },
    [buildCanonicalPinnedIds, mergePreservedOrder, onUpdateConfig],
  );

  const movePinnedToFront = useCallback(
    (id: string) => {
      const currentOrder = buildCanonicalPinnedIds();
      const next = [id, ...currentOrder.filter((x) => x !== id)];
      onUpdateConfig((prev) => {
        const nextHidden = prev.hiddenIds.filter((x) => x !== id);
        return {
          ...prev,
          pinnedOrder: mergePreservedOrder(next, prev.pinnedOrder, nextHidden),
          hiddenIds: nextHidden,
        };
      });
    },
    [buildCanonicalPinnedIds, mergePreservedOrder, onUpdateConfig],
  );

  const setCustomColor = useCallback(
    (id: string, color: string | null) => {
      onUpdateConfig((prev) => {
        const nextColors = { ...prev.customColors };
        if (color === null) delete nextColors[id];
        else nextColors[id] = color;
        return {
          ...prev,
          colorTint: color !== null ? true : prev.colorTint,
          customColors: nextColors,
        };
      });
    },
    [onUpdateConfig],
  );

  // ── Quick-open search list (flat order for keyboard ↑↓/Enter) ──
  const quickSections = useMemo(() => {
    const q = hubQuery.trim().toLowerCase();
    if (q) {
      const matched = items.filter((item) => {
        const hay = `${item.title} ${item.shortLabel} ${item.subtitle ?? ""} ${item.searchText ?? ""} ${item.id}`.toLowerCase();
        return hay.includes(q);
      });
      return matched.length > 0
        ? [{ key: "search", heading: t("layout.palette.resultCount", { n: matched.length }), hint: undefined as string | undefined, list: matched }]
        : [];
    }

    const sections: Array<{ key: string; heading: string; hint?: string; list: RailItem[] }> = [];
    if (overflowPinned.length > 0) {
      sections.push({
        key: "overflow",
        heading: t("layout.rightRail.sectionOverflow"),
        hint: t("layout.rightRail.sectionOverflowHint"),
        list: overflowPinned,
      });
    }
    if (hiddenNonSessionItems.length > 0) {
      sections.push({
        key: "hidden",
        heading: t("layout.rightRail.sectionHidden"),
        hint: t("layout.rightRail.sectionHiddenHint"),
        list: hiddenNonSessionItems,
      });
    }
    if (unpinnedSessionItems.length > 0) {
      sections.push({
        key: "session",
        heading: t("layout.rightRail.sectionSession"),
        hint: t("layout.rightPanelSessionHint"),
        list: unpinnedSessionItems,
      });
    }
    if (visiblePinned.length > 0) {
      sections.push({
        key: "pinned",
        heading: t("layout.rightRail.sectionPinned"),
        hint: t("layout.rightRail.countItems", { n: visiblePinned.length }),
        list: visiblePinned,
      });
    }
    return sections;
  }, [hubQuery, items, overflowPinned, hiddenNonSessionItems, unpinnedSessionItems, visiblePinned, t]);

  const flatQuickItems = useMemo(
    () => quickSections.flatMap((s) => s.list),
    [quickSections],
  );

  // Keep kbIndex in bounds when list shrinks
  const safeKbIndex = flatQuickItems.length > 0 ? Math.min(kbIndex, flatQuickItems.length - 1) : 0;

  const totalCollapsedCount = overflowPinned.length + hiddenNonSessionItems.length;

  const groupLabel = (group: RailItemGroup) =>
    group === "core"
      ? t("layout.rightRail.groupCore")
      : group === "plugin"
        ? t("layout.rightRail.groupPlugin")
        : t("layout.rightRail.groupSession");

  const microGroupLabel = (group: RailItemGroup) =>
    group === "core"
      ? t("layout.rightRail.microCore")
      : group === "plugin"
        ? t("layout.rightRail.microPlugin")
        : t("layout.rightRail.microSession");

  // Render a single rail button (pinned or ephemeral, horizontal or vertical)
  const renderRailButton = (item: RailItem, isEphemeral: boolean) => {
    const active = item.id === activeId;
    const showLabel =
      !isVertical &&
      (config.labelMode === "all" || (config.labelMode === "active" && active));
    const tint = resolveColor(item);
    const isDragging = dragSrcId === item.id;
    const dragSide = dragOverInfo?.id === item.id ? dragOverInfo.side : null;

    // Subtle tinted style when colorTint is enabled (deepen slightly on light
    // surface so small active pill text stays crisp and accessible).
    const readableTint = isDark ? tint : `color-mix(in srgb, ${tint} 76%, #09090b)`;
    const activeBarColor = config.colorTint ? readableTint : "rgb(var(--accent))";
    const activeStyle =
      active && config.colorTint
        ? {
            backgroundColor: `color-mix(in srgb, ${tint} ${isDark ? "16%" : "13%"}, transparent)`,
            color: readableTint,
            borderColor: isEphemeral ? `color-mix(in srgb, ${tint} 45%, transparent)` : "transparent",
          }
        : undefined;

    const iconStyle =
      config.colorTint && !active
        ? { color: `color-mix(in srgb, ${readableTint} 74%, rgb(var(--content-muted)))` }
        : undefined;

    return (
      <button
        key={item.id}
        type="button"
        draggable={!isEphemeral}
        onClick={(e) => {
          clearTooltipNow();
          if ((e.target as HTMLElement).closest("[data-rail-close='true']")) {
            e.stopPropagation();
            item.onCloseEphemeral?.();
            return;
          }
          if (isEphemeral && active && !showLabel && item.onCloseEphemeral) {
            item.onCloseEphemeral();
            return;
          }
          item.onSelect();
        }}
        onMouseEnter={(e) => showTooltipFor(e.currentTarget, item, isEphemeral)}
        onMouseLeave={scheduleHideTooltip}
        onContextMenu={(e) => {
          e.preventDefault();
          clearTooltipNow();
          setHubOpen(false);
          setCtxMenu({ x: e.clientX, y: e.clientY, item });
        }}
        onDragStart={(e) => {
          if (isEphemeral) return;
          clearTooltipNow();
          setDragSrcId(item.id);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", item.id);
        }}
        onDragEnd={() => {
          setDragSrcId(null);
          setDragOverInfo(null);
          setDragOverHub(false);
        }}
        onDragOver={(e) => {
          if (!dragSrcId || dragSrcId === item.id || isEphemeral) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          const side = isVertical
            ? e.clientY < rect.top + rect.height / 2
              ? "top"
              : "bottom"
            : e.clientX < rect.left + rect.width / 2
              ? "left"
              : "right";
          setDragOverInfo((prev) =>
            prev && prev.id === item.id && prev.side === side ? prev : { id: item.id, side },
          );
        }}
        onDragLeave={() => {
          setDragOverInfo((prev) => (prev?.id === item.id ? null : prev));
        }}
        onDrop={(e) => {
          if (!dragSrcId || dragSrcId === item.id || isEphemeral) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          const insertBefore = isVertical
            ? e.clientY < rect.top + rect.height / 2
            : e.clientX < rect.left + rect.width / 2;
          reorderPinned(dragSrcId, item.id, insertBefore);
          setDragSrcId(null);
          setDragOverInfo(null);
        }}
        aria-label={item.title}
        aria-pressed={active}
        style={activeStyle}
        className={cn(
          "group relative flex shrink-0 items-center justify-center border border-transparent transition-[background-color,color,border-color,opacity,transform] duration-150 outline-none select-none",
          isVertical
            ? cn("rounded-[7px]", vBtnSizeClass)
            : cn("h-7 rounded-md", showLabel ? "gap-1.5 px-2" : "w-7"),
          isEphemeral && "border-dashed border-edge/80",
          active
            ? !config.colorTint && "bg-accent/15 text-accent"
            : "text-content-muted hover:bg-surface-hover hover:text-content",
          isDragging && "scale-95 opacity-35",
        )}
      >
        {/* Vertical active edge indicator (2.5px flush to rail edge) */}
        {isVertical && active && (
          <span
            aria-hidden
            style={{ backgroundColor: activeBarColor }}
            className={cn(
              "pointer-events-none absolute bottom-[6px] top-[6px] w-[2.5px] rounded-[2px]",
              vActiveBarOffsetClass,
            )}
          />
        )}

        {/* Drag insertion indicator */}
        {dragSide === "left" && (
          <span
            aria-hidden
            className="pointer-events-none absolute -left-0.5 bottom-1 top-1 w-0.5 rounded-full bg-accent shadow-[0_0_6px_rgb(var(--accent))]"
          />
        )}
        {dragSide === "right" && (
          <span
            aria-hidden
            className="pointer-events-none absolute -right-0.5 bottom-1 top-1 w-0.5 rounded-full bg-accent shadow-[0_0_6px_rgb(var(--accent))]"
          />
        )}
        {dragSide === "top" && (
          <span
            aria-hidden
            className="pointer-events-none absolute -top-0.5 left-1 right-1 h-0.5 rounded-full bg-accent shadow-[0_0_6px_rgb(var(--accent))]"
          />
        )}
        {dragSide === "bottom" && (
          <span
            aria-hidden
            className="pointer-events-none absolute -bottom-0.5 left-1 right-1 h-0.5 rounded-full bg-accent shadow-[0_0_6px_rgb(var(--accent))]"
          />
        )}

        {/* Icon (for icon-only active ephemeral tab, hover swaps to × close cue) */}
        {isEphemeral && active && !showLabel && item.onCloseEphemeral ? (
          <>
            <span style={iconStyle} className="inline-flex shrink-0 group-hover:hidden">
              {item.icon}
            </span>
            <IconX size={15} className="hidden shrink-0 group-hover:block" />
          </>
        ) : (
          <span style={iconStyle} className="inline-flex shrink-0">
            {item.icon}
          </span>
        )}

        {showLabel && (
          <span className="max-w-[74px] truncate text-[11.5px] font-medium leading-none tracking-[-0.01em]">
            {item.shortLabel}
          </span>
        )}

        {isEphemeral && showLabel && item.onCloseEphemeral && (
          <span
            data-rail-close="true"
            role="button"
            tabIndex={-1}
            title={t("layout.rightPanelCloseTab")}
            className="-mr-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded opacity-65 transition-opacity hover:bg-surface-hover/80 hover:opacity-100"
          >
            <IconX size={11} />
          </span>
        )}

        {item.attention && (
          <span
            className={cn(
              "pointer-events-none absolute animate-pulse rounded-full bg-accent ring-2 ring-surface",
              isVertical ? "-bottom-px -right-px size-[7px]" : "-bottom-0.5 -right-0.5 size-2",
            )}
          />
        )}
        {item.badgeCount !== undefined && item.badgeCount > 0 && (
          <span
            className={cn(
              "pointer-events-none absolute flex items-center justify-center rounded-full bg-accent font-bold leading-none text-white",
              isVertical
                ? "-right-px -top-px h-[13px] min-w-[13px] px-[3px] text-[8.5px] ring-[1.5px] ring-surface"
                : "-right-0.5 -top-0.5 h-3.5 min-w-3.5 px-1 text-[9px] ring-1 ring-surface",
            )}
          >
            {item.badgeCount}
          </span>
        )}
      </button>
    );
  };

  // Compute clamped tooltip coordinates (below in horizontal, left-offset in vertical)
  const tooltipPos = useMemo(() => {
    if (!tooltip) return null;
    if (isVertical) {
      const left = Math.max(8, tooltip.rect.left - 8);
      const top = Math.max(
        20,
        Math.min(window.innerHeight - 20, tooltip.rect.top + tooltip.rect.height / 2),
      );
      return {
        left,
        top,
        transform: "translate(-100%, -50%)",
      };
    }
    const estWidth = 220;
    const left = Math.max(
      8,
      Math.min(window.innerWidth - estWidth - 8, tooltip.rect.left + tooltip.rect.width / 2),
    );
    const top = tooltip.rect.bottom + 7;
    return {
      left,
      top,
      transform: "translateX(-50%)",
    };
  }, [tooltip, isVertical]);

  // Compute clamped Hub popover coordinates (fixed portal to avoid overflow clipping)
  const hubPos = useMemo(() => {
    if (!hubOpen || !hubAnchorRect) return null;
    const hw = 316;
    if (isVertical) {
      const left = Math.max(8, Math.min(window.innerWidth - hw - 8, hubAnchorRect.left - hw - 8));
      const bottom = Math.max(
        8,
        Math.min(window.innerHeight - 160, window.innerHeight - hubAnchorRect.bottom),
      );
      return { left, bottom } as const;
    }
    const left = Math.max(8, Math.min(window.innerWidth - hw - 8, hubAnchorRect.right - hw));
    const top = Math.max(8, Math.min(window.innerHeight - 220, hubAnchorRect.bottom + 8));
    return { left, top } as const;
  }, [hubOpen, hubAnchorRect, isVertical]);

  // Compute clamped context-menu coordinates
  const ctxPos = useMemo(() => {
    if (!ctxMenu) return null;
    const menuW = 228;
    const menuH = 300;
    return {
      left: Math.max(8, Math.min(window.innerWidth - menuW - 8, ctxMenu.x)),
      top: Math.max(8, Math.min(window.innerHeight - menuH - 8, ctxMenu.y)),
    };
  }, [ctxMenu]);

  const leadingEphemeral = ephemeralItems.filter((i) => i.leading);
  const trailingEphemeral = ephemeralItems.filter((i) => !i.leading);

  const hubTriggerButton = (
    <button
      ref={hubTriggerRef}
      type="button"
      onClick={() => {
        clearTooltipNow();
        setCtxMenu(null);
        setHubOpen((prev) => {
          const next = !prev;
          if (next) {
            syncHubAnchorRect();
            setHubMode("quick");
            setHubQuery("");
            setKbIndex(0);
          }
          return next;
        });
      }}
      onDragOver={(e) => {
        if (!dragSrcId) return;
        e.preventDefault();
        setDragOverHub(true);
      }}
      onDragLeave={() => setDragOverHub(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragOverHub(false);
        if (!dragSrcId) return;
        togglePin(dragSrcId, false);
        setDragSrcId(null);
        setDragOverInfo(null);
      }}
      title={dragSrcId ? t("layout.rightRail.dragToHideHint") : t("layout.rightRail.hubTitle")}
      aria-label={t("layout.rightRail.hubTitle")}
      aria-expanded={hubOpen}
      className={cn(
        "relative flex items-center justify-center border border-transparent text-[11px] font-semibold outline-none transition-colors shrink-0",
        isVertical
          ? cn("rounded-[7px] p-0", vBtnSizeClass)
          : "h-7 gap-1 rounded-md px-1.5",
        hubOpen
          ? "bg-surface-hover text-content"
          : "text-content-muted hover:bg-surface-hover hover:text-content",
        dragOverHub && "border-accent bg-accent/15 text-accent",
      )}
    >
      <IconLayoutGrid size={15} className="shrink-0" />
      {totalCollapsedCount > 0 && (
        <span
          className={cn(
            "flex items-center justify-center rounded-full leading-none",
            isVertical
              ? "absolute -right-[3px] -top-0.5 h-[14px] min-w-[15px] bg-warning px-[3px] text-[8.5px] font-bold text-white ring-[1.5px] ring-surface"
              : cn(
                  "h-4 min-w-[18px] px-1 text-[10px]",
                  hubOpen || dragOverHub
                    ? "bg-accent/20 text-accent"
                    : "bg-surface-hover text-content-muted",
                ),
          )}
        >
          +{totalCollapsedCount}
        </span>
      )}
    </button>
  );

  const maximizeButton = (
    <button
      type="button"
      onClick={onToggleMaximized}
      className={cn(
        "flex shrink-0 items-center justify-center outline-none transition-colors",
        isVertical
          ? cn("rounded-[7px]", vBtnSizeClass)
          : "h-7 w-7 rounded-md",
        "text-content-muted hover:bg-surface-hover hover:text-content",
        maximized && "bg-surface-hover text-accent",
      )}
      title={maximized ? t("layout.rightPanelRestore") : t("layout.rightPanelMaximize")}
      aria-label={maximized ? t("layout.rightPanelRestore") : t("layout.rightPanelMaximize")}
    >
      {maximized ? (
        <IconMinimize size={16} className="shrink-0" />
      ) : (
        <IconMaximize size={16} className="shrink-0" />
      )}
    </button>
  );

  return (
    <nav
      ref={railRef}
      aria-label={t("layout.rightRail.hubTitle")}
      style={isVertical ? { width: vWidth } : undefined}
      className={cn(
        "relative flex shrink-0 bg-surface",
        isVertical
          ? cn(
              "h-full min-h-0 flex-col items-center overflow-hidden py-1.5",
              isStandaloneVertical
                ? "rounded-xl border border-edge"
                : "border-l border-edge",
            )
          : "h-10 flex-row items-center gap-1 border-b border-edge px-1.5",
      )}
    >
      {isVertical ? (
        <>
          {/* Vertical fixed top: leading session tabs (e.g. Bot Overview) */}
          {leadingEphemeral.length > 0 && (
            <div className="flex w-full shrink-0 flex-col items-center gap-[3px]">
              {leadingEphemeral.map((item) => renderRailButton(item, true))}
              {(visiblePinned.length > 0 || trailingEphemeral.length > 0) && (
                <span aria-hidden className="my-[3px] h-px w-[18px] shrink-0 bg-edge/85" />
              )}
            </div>
          )}

          {/* Vertical scrollable middle with top/bottom fade masks */}
          <div className="relative flex min-h-0 w-full flex-1 flex-col">
            <div
              aria-hidden
              className={cn(
                "pointer-events-none absolute inset-x-px top-0 z-[4] h-[22px] bg-gradient-to-b from-surface via-surface/70 to-transparent transition-opacity duration-150",
                vFadeTop ? "opacity-100" : "opacity-0",
              )}
            />
            <div
              ref={vScrollRef}
              onScroll={updateVScrollFades}
              className="no-scrollbar flex min-h-0 w-full flex-1 flex-col items-center gap-[3px] overflow-x-hidden overflow-y-auto overscroll-contain py-0.5"
            >
              {visiblePinned.map((item, idx) => {
                const prev = idx > 0 ? visiblePinned[idx - 1] : null;
                const showSep = config.groupDivider && prev !== null && prev.group !== item.group;
                return (
                  <div key={item.id} className="flex w-full shrink-0 flex-col items-center gap-[3px]">
                    {showSep && (
                      <>
                        <span aria-hidden className="my-[3px] h-px w-[18px] shrink-0 bg-edge/85" />
                        {vWidth >= 40 && (
                          <span className="my-px max-w-full shrink-0 truncate px-0.5 text-[9px] leading-none tracking-[0.04em] text-content-subtle/75">
                            {microGroupLabel(item.group)}
                          </span>
                        )}
                      </>
                    )}
                    {renderRailButton(item, false)}
                  </div>
                );
              })}

              {trailingEphemeral.length > 0 && (
                <>
                  {visiblePinned.length > 0 && (
                    <span aria-hidden className="my-[3px] h-px w-[18px] shrink-0 bg-edge/85" />
                  )}
                  {trailingEphemeral.map((item) => renderRailButton(item, true))}
                </>
              )}
            </div>
            <div
              aria-hidden
              className={cn(
                "pointer-events-none absolute inset-x-px bottom-0 z-[4] h-[22px] bg-gradient-to-t from-surface via-surface/70 to-transparent transition-opacity duration-150",
                vFadeBot ? "opacity-100" : "opacity-0",
              )}
            />
          </div>

          {/* Vertical fixed bottom: Panel Hub + maximize */}
          <div className="mt-0.5 flex w-full shrink-0 flex-col items-center gap-[3px] border-t border-edge/85 pt-1.5">
            {hubTriggerButton}
            {maximizeButton}
          </div>
        </>
      ) : (
        <>
          {/* Horizontal track: leading contextual tabs + visible pinned items + optional group dividers + trailing ephemeral visitor pills */}
          <div className="flex min-w-0 flex-1 items-center gap-[3px] overflow-hidden">
            {leadingEphemeral.length > 0 && (
              <>
                {leadingEphemeral.map((item) => renderRailButton(item, true))}
                {(visiblePinned.length > 0 || trailingEphemeral.length > 0) && (
                  <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-edge/80" />
                )}
              </>
            )}

            {visiblePinned.map((item, idx) => {
              const prev = idx > 0 ? visiblePinned[idx - 1] : null;
              const showSep = config.groupDivider && prev !== null && prev.group !== item.group;
              return (
                <div key={item.id} className="flex shrink-0 items-center gap-[3px]">
                  {showSep && <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-edge/80" />}
                  {renderRailButton(item, false)}
                </div>
              );
            })}

            {trailingEphemeral.length > 0 && (
              <>
                {visiblePinned.length > 0 && (
                  <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-edge/80" />
                )}
                {trailingEphemeral.map((item) => renderRailButton(item, true))}
              </>
            )}
          </div>

          {/* Right end: Panel Hub trigger (also acts as drop-to-hide target) + maximize */}
          <div
            className={cn(
              "flex shrink-0 items-center gap-0.5 pl-1",
              overflowPinned.length > 0 && "border-l border-edge/80",
            )}
          >
            {hubTriggerButton}
            {maximizeButton}
          </div>
        </>
      )}

      {/* ── Unified Panel Hub Popover (Portal to body so narrow vertical rails never clip it) ── */}
      {hubOpen &&
        hubPos &&
        createPortal(
          <div
            ref={hubRef}
            role="dialog"
            aria-label={t("layout.rightRail.hubTitle")}
            style={hubPos}
            className="fixed z-[9999] flex max-h-[min(72vh,460px)] w-[316px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl"
          >
          {/* Header: search bar + organize toggle */}
          <div className="flex shrink-0 items-center gap-1.5 border-b border-edge bg-surface-card px-2.5 py-2">
            <div
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-input-edge bg-surface-muted px-2 py-1 focus-within:border-accent",
                hubMode === "manage" && "invisible",
              )}
            >
              <IconSearch size={13} className="shrink-0 text-content-subtle" />
              <input
                ref={searchInputRef}
                type="text"
                value={hubQuery}
                onChange={(e) => {
                  setHubQuery(e.target.value);
                  setKbIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setKbIndex((prev) =>
                      flatQuickItems.length > 0 ? (prev + 1) % flatQuickItems.length : 0,
                    );
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setKbIndex((prev) =>
                      flatQuickItems.length > 0
                        ? (prev - 1 + flatQuickItems.length) % flatQuickItems.length
                        : 0,
                    );
                  } else if (e.key === "Enter") {
                    const target = flatQuickItems[safeKbIndex];
                    if (target) {
                      e.preventDefault();
                      target.onSelect();
                      setHubOpen(false);
                    }
                  }
                }}
                placeholder={t("layout.rightRail.searchPlaceholder")}
                className="w-full bg-transparent text-xs text-content outline-none placeholder:text-content-subtle"
              />
              {hubQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setHubQuery("");
                    setKbIndex(0);
                    searchInputRef.current?.focus();
                  }}
                  className="text-content-subtle hover:text-content"
                >
                  <IconX size={12} />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => setHubMode((m) => (m === "manage" ? "quick" : "manage"))}
              className={cn(
                "flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 text-[11.5px] font-medium transition-colors",
                hubMode === "manage"
                  ? "border-accent/40 bg-accent/15 text-accent"
                  : "border-edge bg-surface text-content-muted hover:bg-surface-hover hover:text-content",
              )}
            >
              <IconAdjustmentsHorizontal size={13} className="shrink-0" />
              <span>
                {hubMode === "manage" ? t("layout.rightRail.done") : t("layout.rightRail.manage")}
              </span>
            </button>
          </div>

          {/* Body */}
          {hubMode === "quick" ? (
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {quickSections.length === 0 ? (
                <div className="py-7 text-center text-xs text-content-subtle">
                  {t("layout.rightRail.noMatches")}
                </div>
              ) : (
                (() => {
                  let flatCursor = 0;
                  return quickSections.map((section) => (
                    <div key={section.key} className="mb-1 last:mb-0">
                      <div className="flex items-center justify-between px-2 pb-1 pt-1.5 text-[10px] font-semibold tracking-wide text-content-subtle">
                        <span>{section.heading}</span>
                        {section.hint && <span className="font-normal opacity-80">{section.hint}</span>}
                      </div>
                      {section.list.map((item) => {
                        const rowIdx = flatCursor++;
                        const isActive = item.id === activeId;
                        const isPinned = pinnedIdSet.has(item.id);
                        const isOverflowed = overflowIdSet.has(item.id);
                        const tint = resolveColor(item);
                        return (
                          <div
                            key={item.id}
                            role="button"
                            tabIndex={-1}
                            onClick={() => {
                              item.onSelect();
                              setHubOpen(false);
                            }}
                            onMouseEnter={() => setKbIndex(rowIdx)}
                            className={cn(
                              "group flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors select-none",
                              isActive
                                ? "bg-accent/15 text-accent"
                                : rowIdx === safeKbIndex
                                  ? "bg-surface-hover text-content"
                                  : "text-content-muted hover:bg-surface-hover hover:text-content",
                            )}
                          >
                            <span
                              style={config.colorTint ? { color: tint } : undefined}
                              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-edge/60 bg-surface-card"
                            >
                              {item.icon}
                            </span>

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={cn(
                                    "truncate text-xs font-medium",
                                    isActive ? "text-accent" : "text-content",
                                  )}
                                >
                                  {item.title}
                                </span>
                                {isOverflowed && (
                                  <span className="shrink-0 rounded border border-warning/35 bg-warning/10 px-1 py-px text-[9.5px] leading-tight text-warning">
                                    {t("layout.rightRail.overflowBadge")}
                                  </span>
                                )}
                                {item.badgeCount !== undefined && item.badgeCount > 0 && (
                                  <span className="shrink-0 rounded-full bg-accent px-1.5 text-[9.5px] font-bold leading-4 text-white">
                                    {item.badgeCount}
                                  </span>
                                )}
                              </div>
                              {(item.subtitle || item.shortcutHint) && (
                                <div className="truncate text-[10.5px] text-content-subtle">
                                  {item.subtitle}
                                  {item.subtitle && item.shortcutHint ? " · " : ""}
                                  {item.shortcutHint}
                                </div>
                              )}
                            </div>

                            {/* Close affordance for opened session tabs */}
                            {item.group === "session" && item.isOpenSessionTab && item.onCloseEphemeral && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  item.onCloseEphemeral?.();
                                }}
                                title={t("layout.rightPanelCloseTab")}
                                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-content-subtle opacity-60 transition-opacity hover:bg-surface-card hover:text-content group-hover:opacity-100"
                              >
                                <IconX size={12} />
                              </button>
                            )}

                            {/* Inline pin / unpin button */}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                togglePin(item.id);
                              }}
                              title={
                                isPinned
                                  ? t("layout.rightRail.hideFromRail")
                                  : t("layout.rightRail.pinToRail")
                              }
                              className={cn(
                                "flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-all",
                                isPinned
                                  ? "text-accent opacity-90 hover:bg-surface-card"
                                  : "text-content-subtle opacity-35 hover:bg-surface-card hover:text-content group-hover:opacity-100",
                              )}
                            >
                              {isPinned ? <IconPinFilled size={13} /> : <IconPin size={13} />}
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  ));
                })()
              )}
            </div>
          ) : (
            /* ── Organize & Display Preferences Mode ── */
            <div className="min-h-0 flex-1 overflow-y-auto p-2">
              {/* Compact display controls */}
              <div className="mb-2.5 flex flex-col gap-2 rounded-lg border border-edge/70 bg-surface-card p-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-content-subtle">
                    {t("layout.rightRail.orientation")}
                  </span>
                  <div className="flex items-center rounded-md border border-edge bg-surface-muted p-0.5">
                    {(
                      [
                        ["horizontal", "layout.rightRail.orientationHorizontal"],
                        ["vertical", "layout.rightRail.orientationVertical"],
                      ] as const
                    ).map(([mode, labelKey]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => onUpdateConfig({ orientation: mode })}
                        className={cn(
                          "rounded px-1.5 py-0.5 text-[10.5px] transition-colors",
                          config.orientation === mode
                            ? "bg-surface-hover font-semibold text-content"
                            : "text-content-subtle hover:text-content",
                        )}
                      >
                        {t(labelKey)}
                      </button>
                    ))}
                  </div>
                </div>

                {isVertical ? (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-content-subtle">
                        {t("layout.rightRail.verticalPlacement")}
                      </span>
                      <div className="flex items-center rounded-md border border-edge bg-surface-muted p-0.5">
                        {(
                          [
                            ["standalone", "layout.rightRail.placementStandalone"],
                            ["embedded", "layout.rightRail.placementEmbedded"],
                          ] as const
                        ).map(([placement, labelKey]) => (
                          <button
                            key={placement}
                            type="button"
                            onClick={() => onUpdateConfig({ verticalPlacement: placement })}
                            className={cn(
                              "rounded px-1.5 py-0.5 text-[10.5px] transition-colors",
                              config.verticalPlacement === placement
                                ? "bg-surface-hover font-semibold text-content"
                                : "text-content-subtle hover:text-content",
                            )}
                          >
                            {t(labelKey)}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-content-subtle">
                        {t("layout.rightRail.verticalWidth")}
                      </span>
                      <div className="flex items-center rounded-md border border-edge bg-surface-muted p-0.5">
                        {([36, 40, 44] as const satisfies readonly RightPanelRailVerticalWidth[]).map(
                          (w) => (
                            <button
                              key={w}
                              type="button"
                              onClick={() => onUpdateConfig({ verticalWidth: w })}
                              className={cn(
                                "rounded px-1.5 py-0.5 font-mono text-[10.5px] transition-colors",
                                config.verticalWidth === w
                                  ? "bg-surface-hover font-semibold text-content"
                                  : "text-content-subtle hover:text-content",
                              )}
                            >
                              {w}px
                            </button>
                          ),
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-content-subtle">
                      {t("layout.rightRail.labelStyle")}
                    </span>
                    <div className="flex items-center rounded-md border border-edge bg-surface-muted p-0.5">
                      {(
                        [
                          ["active", "layout.rightRail.styleActive"],
                          ["all", "layout.rightRail.styleAll"],
                          ["icon", "layout.rightRail.styleIcon"],
                        ] as const
                      ).map(([mode, labelKey]) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => onUpdateConfig({ labelMode: mode })}
                          className={cn(
                            "rounded px-1.5 py-0.5 text-[10.5px] transition-colors",
                            config.labelMode === mode
                              ? "bg-surface-hover font-semibold text-content"
                              : "text-content-subtle hover:text-content",
                          )}
                        >
                          {t(labelKey)}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onUpdateConfig({ colorTint: !config.colorTint })}
                    className={cn(
                      "flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors",
                      config.colorTint
                        ? "border-accent/40 bg-accent/15 text-accent"
                        : "border-edge bg-surface text-content-muted hover:bg-surface-hover",
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        config.colorTint ? "bg-accent" : "bg-content-subtle",
                      )}
                    />
                    {t("layout.rightRail.colorTint")}
                  </button>

                  <button
                    type="button"
                    onClick={() => onUpdateConfig({ groupDivider: !config.groupDivider })}
                    className={cn(
                      "flex flex-1 items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors",
                      config.groupDivider
                        ? "border-accent/40 bg-accent/15 text-accent"
                        : "border-edge bg-surface text-content-muted hover:bg-surface-hover",
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        config.groupDivider ? "bg-accent" : "bg-content-subtle",
                      )}
                    />
                    {t("layout.rightRail.groupDivider")}
                  </button>
                </div>
              </div>

              {/* Pinned items (drag to reorder) */}
              <div className="flex items-center justify-between px-1.5 pb-1 text-[10px] font-semibold text-content-subtle">
                <span>{t("layout.rightRail.sectionPinnedDrag")}</span>
                <span>{t("layout.rightRail.countItems", { n: pinnedItems.length })}</span>
              </div>
              <div className="flex flex-col gap-0.5">
                {pinnedItems.map((item) => {
                  const tint = resolveColor(item);
                  const isOver = manageDragOverId === item.id;
                  return (
                    <div
                      key={item.id}
                      draggable
                      onDragStart={(e) => {
                        setManageDragSrcId(item.id);
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", item.id);
                      }}
                      onDragEnd={() => {
                        setManageDragSrcId(null);
                        setManageDragOverId(null);
                      }}
                      onDragOver={(e) => {
                        if (!manageDragSrcId || manageDragSrcId === item.id) return;
                        e.preventDefault();
                        setManageDragOverId(item.id);
                      }}
                      onDragLeave={() => {
                        setManageDragOverId((cur) => (cur === item.id ? null : cur));
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (manageDragSrcId && manageDragSrcId !== item.id) {
                          reorderPinned(manageDragSrcId, item.id, true);
                        }
                        setManageDragSrcId(null);
                        setManageDragOverId(null);
                      }}
                      className={cn(
                        "flex items-center gap-2 rounded-lg px-1.5 py-1.5 transition-colors select-none",
                        isOver
                          ? "bg-accent/15 ring-1 ring-accent"
                          : "hover:bg-surface-hover/70",
                      )}
                    >
                      <span
                        title={t("layout.rightRail.dragGrip")}
                        className="cursor-grab text-content-subtle opacity-65 hover:opacity-100 active:cursor-grabbing"
                      >
                        <IconGripVertical size={13} />
                      </span>
                      <span
                        style={config.colorTint ? { color: tint } : undefined}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-edge/60 bg-surface-card"
                      >
                        {item.icon}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-content">
                          {item.title}
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={true}
                        disabled={pinnedItems.length <= 1}
                        onClick={() => togglePin(item.id, false)}
                        title={t("layout.rightRail.hideFromRail")}
                        className="relative h-[17px] w-[30px] shrink-0 rounded-full bg-accent transition-colors disabled:opacity-40"
                      >
                        <span className="absolute left-[15px] top-[2px] h-[13px] w-[13px] rounded-full bg-white transition-transform" />
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* Hidden & unpinned items */}
              {hiddenNonSessionItems.length + unpinnedSessionItems.length > 0 && (
                <>
                  <div className="mt-2.5 flex items-center justify-between px-1.5 pb-1 text-[10px] font-semibold text-content-subtle">
                    <span>{t("layout.rightRail.sectionHiddenManage")}</span>
                    <span>
                      {t("layout.rightRail.countItems", {
                        n: hiddenNonSessionItems.length + unpinnedSessionItems.length,
                      })}
                    </span>
                  </div>
                  <div className="flex flex-col gap-0.5">
                    {[...hiddenNonSessionItems, ...unpinnedSessionItems].map((item) => {
                      const tint = resolveColor(item);
                      return (
                        <div
                          key={item.id}
                          className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 transition-colors hover:bg-surface-hover/70 select-none"
                        >
                          <span className="w-[13px] shrink-0" />
                          <span
                            style={config.colorTint ? { color: tint } : undefined}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-edge/60 bg-surface-card opacity-70"
                          >
                            {item.icon}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs text-content-muted">{item.title}</div>
                          </div>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={false}
                            onClick={() => togglePin(item.id, true)}
                            title={t("layout.rightRail.pinToRail")}
                            className="relative h-[17px] w-[30px] shrink-0 rounded-full border border-edge bg-surface-muted transition-colors hover:border-content-subtle"
                          >
                            <span className="absolute left-[2px] top-[1px] h-[13px] w-[13px] rounded-full bg-content-subtle transition-transform" />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Footer */}
          <div className="flex shrink-0 items-center justify-between border-t border-edge bg-surface-card px-2.5 py-1.5 text-[10.5px] text-content-subtle">
            <span className="truncate">
              {hubMode === "manage"
                ? t("layout.rightRail.manageFooter")
                : t("layout.rightRail.quickFooter")}
            </span>
            <button
              type="button"
              onClick={onResetConfig}
              className="ml-2 shrink-0 rounded px-1.5 py-0.5 text-accent hover:bg-accent/15"
            >
              {t("layout.rightRail.reset")}
            </button>
          </div>
        </div>,
          document.body,
        )}

      {/* ── Instant Follow Tooltip (Portal to body) ── */}
      {tooltip &&
        tooltipPos &&
        !hubOpen &&
        !ctxMenu &&
        createPortal(
          <div
            role="tooltip"
            style={{
              left: tooltipPos.left,
              top: tooltipPos.top,
              transform: tooltipPos.transform,
            }}
            className="pointer-events-none fixed z-[9999] flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-edge bg-surface-card px-2.5 py-1 text-[11.5px] text-content shadow-xl"
          >
            <span className="font-medium">
              {tooltip.item.title}
              {tooltip.isEphemeral ? t("layout.rightRail.ephemeralSuffix") : ""}
            </span>
            <span className="rounded bg-surface-muted px-1.5 py-px text-[10px] text-content-subtle">
              {groupLabel(tooltip.item.group)}
            </span>
            {tooltip.item.shortcutHint && (
              <span className="rounded border border-edge px-1 py-px font-mono text-[10px] text-content-muted">
                {tooltip.item.shortcutHint}
              </span>
            )}
          </div>,
          document.body,
        )}

      {/* ── Right-Click Context Menu (Portal to body) ── */}
      {ctxMenu &&
        ctxPos &&
        createPortal(
          <div
            ref={ctxRef}
            role="menu"
            style={{ left: ctxPos.left, top: ctxPos.top }}
            className="fixed z-[10000] flex w-[224px] flex-col gap-0.5 rounded-lg border border-edge bg-surface p-1 shadow-2xl select-none"
          >
            <div className="mb-0.5 flex items-center gap-1.5 border-b border-edge px-2 py-1.5 text-[11px] font-semibold text-content-subtle">
              <span
                style={config.colorTint ? { color: resolveColor(ctxMenu.item) } : undefined}
                className="inline-flex shrink-0"
              >
                {ctxMenu.item.icon}
              </span>
              <span className="truncate">{ctxMenu.item.title}</span>
            </div>

            {(() => {
              const isPinned = pinnedIdSet.has(ctxMenu.item.id);
              const activeColor = resolveColor(ctxMenu.item);
              const hasCustomColor = Boolean(config.customColors[ctxMenu.item.id]);
              return (
                <>
                  <button
                    type="button"
                    disabled={isPinned && pinnedItems.length <= 1}
                    onClick={() => {
                      togglePin(ctxMenu.item.id);
                      setCtxMenu(null);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-40"
                  >
                    {isPinned ? <IconEyeOff size={14} /> : <IconPin size={14} />}
                    <span>
                      {isPinned
                        ? t("layout.rightRail.hideFromRail")
                        : t("layout.rightRail.pinToRail")}
                    </span>
                  </button>

                  {isPinned && (
                    <button
                      type="button"
                      onClick={() => {
                        movePinnedToFront(ctxMenu.item.id);
                        setCtxMenu(null);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                    >
                      <IconArrowLeft size={14} />
                      <span>{t("layout.rightRail.moveToFront")}</span>
                    </button>
                  )}

                  {ctxMenu.item.allowMainTab && ctxMenu.item.onOpenInMainTab && (
                    <button
                      type="button"
                      onClick={() => {
                        ctxMenu.item.onOpenInMainTab?.();
                        setCtxMenu(null);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                    >
                      <IconExternalLink size={14} />
                      <span>{t("layout.pluginPanel.openInMainTab")}</span>
                    </button>
                  )}

                  <div className="my-1 h-px bg-edge" />

                  <div className="px-2 py-1">
                    <div className="mb-1.5 flex items-center justify-between text-[10.5px] text-content-subtle">
                      <span>{t("layout.rightRail.colorLabel")}</span>
                      {hasCustomColor && (
                        <button
                          type="button"
                          onClick={() => {
                            setCustomColor(ctxMenu.item.id, null);
                            setCtxMenu(null);
                          }}
                          className="text-[10px] text-accent hover:underline"
                        >
                          {t("layout.rightRail.colorReset")}
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {RAIL_COLOR_SWATCHES.map((swatch) => {
                        const selected = activeColor.toLowerCase() === swatch.toLowerCase();
                        return (
                          <button
                            key={swatch}
                            type="button"
                            onClick={() => {
                              setCustomColor(ctxMenu.item.id, swatch);
                              setCtxMenu(null);
                            }}
                            style={{ backgroundColor: swatch }}
                            className={cn(
                              "flex h-4 w-4 items-center justify-center rounded-full transition-transform hover:scale-110",
                              selected && "ring-2 ring-content ring-offset-1 ring-offset-surface",
                            )}
                            title={swatch}
                          >
                            {selected && <IconCheck size={10} className="text-white drop-shadow" />}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="my-1 h-px bg-edge" />

                  <button
                    type="button"
                    onClick={() => {
                      onUpdateConfig({
                        orientation: isVertical ? "horizontal" : "vertical",
                      });
                      setCtxMenu(null);
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                  >
                    {isVertical ? (
                      <IconLayoutNavbar size={14} />
                    ) : (
                      <IconLayoutSidebarRight size={14} />
                    )}
                    <span>
                      {t(
                        isVertical
                          ? "layout.rightRail.switchToHorizontal"
                          : "layout.rightRail.switchToVertical",
                      )}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setCtxMenu(null);
                      setHubOpen(true);
                      setHubMode("manage");
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
                  >
                    <IconAdjustmentsHorizontal size={14} />
                    <span>{t("layout.rightRail.customizeRail")}</span>
                  </button>
                </>
              );
            })()}
          </div>,
          document.body,
        )}
    </nav>
  );
}
