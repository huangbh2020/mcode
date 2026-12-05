/**
 * Left-edge timeline in the chat stream: one small dash per USER message,
 * plus a gold dash PER BOOKMARK (assistant replies included — that is where
 * the key conclusions live).
 *
 * Two-stage progressive layout (Plan 4 — adaptive by container height):
 *   1. Comfortable dash mode (fits inside the chat stream's available height):
 *      Individual dashes stacked vertically at 26px pitch, with a per-dash
 *      hover preview card and one-click jump.
 *   2. Compact overview rail + hover outline mode (when dashes would overflow):
 *      The left edge collapses into a fixed-height proportional ruler that
 *      never overflows — regular user ticks are sampled when dense, gold
 *      bookmarks are always preserved, and the accent "you are here" marker
 *      glides with scroll. Hovering the rail opens a scrollable outline
 *      popover (auto-centered on the active entry, optional All/Bookmarks
 *      filter when bookmarks exist, hover-linked indicator on the rail).
 *      Clicking an entry jumps to the message and closes the outline.
 *
 * Virtual-list contract:
 *   - `userItemIndices` and `onJumpItem` are provided by ChatPane (owner of
 *     the LegendList ref).
 *   - `activeId` is computed by ChatPane from LegendList's real per-item
 *     positions (`getState().positionAtIndex`) on scroll.
 */
import { memo, useState, useMemo, useRef, useEffect, useCallback } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import { IconBookmark } from "@renderer/lib/icons.js";
import type { Block, ChatMessage } from "@renderer/stores/sessionStore.js";

/** Translator signature matching the `t` returned by {@link useI18n}, so
 *  module-level helpers can localize without hook access. */
type Translate = (key: MessageId, params?: Record<string, string | number>) => string;

/** Map of messageId → render-item index (from the virtual list's data array). */
export type UserItemIndexMap = Map<string, number>;

/** A live bookmark resolved against the current stream: the message it
 *  anchors to plus its LegendList item index and display excerpt. One entry
 *  PER BOOKMARK — several bookmarks on the same message each get their own
 *  gold dot. Stale bookmarks (message truncated away) are filtered out by
 *  the caller. */
export interface TimelineBookmarkItem {
  bookmarkId: string;
  message: ChatMessage;
  index: number;
  excerpt: string;
  /** User-defined display name (rename); null = not renamed. */
  title?: string | null;
}

/** Comfortable dash geometry (must match the classes in ComfortableTimeline). */
const DASH_HEIGHT_PX = 20; // h-5
const DASH_GAP_PX = 6; // gap-1.5
const STACK_PAD_Y_PX = 12; // py-1.5 (6px top + 6px bottom)
/** Fallback switch threshold before ResizeObserver delivers the first box. */
const FALLBACK_COMPACT_COUNT = 20;
/** Max regular (non-bookmarked) gray ticks painted on the compact ruler so
 *  hundreds of messages stay legible instead of merging into a solid bar. */
const MAX_REGULAR_TICKS = 48;
/** Hover intent timings for the compact outline popover (ms). */
const OUTLINE_OPEN_DELAY_MS = 80;
const OUTLINE_CLOSE_DELAY_MS = 180;
/** Max character budget for each outline row's preview snippet. */
const OUTLINE_SNIPPET_MAX = 200;

/** Format a wall-clock ms timestamp as HH:MM:SS (local time). */
function fmtClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Format a wall-clock ms timestamp as HH:MM (compact form for outline rows). */
function fmtShortClock(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Flatten a message's blocks into plain text for the tooltip body. Takes the
 *  locale-bound translator so the attachment line localizes. */
function blocksToText(blocks: Block[], t: Translate): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.kind === "text") {
      out.push(b.text);
    } else if (b.kind === "thinking") {
      const thinking = b.text.trim();
      if (thinking) out.push(`> ${thinking.replace(/\n/g, "\n> ")}`);
    } else if (b.kind === "attachment") {
      out.push(t("chatStream.timeline.attachmentLine", { text: b.preview }));
    }
  }
  return out.join("\n\n").trim();
}

/** Collapse whitespace and cap length for compact outline row summaries. */
function toOutlineSnippet(raw: string): string {
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= OUTLINE_SNIPPET_MAX) return compact;
  return `${compact.slice(0, OUTLINE_SNIPPET_MAX)}…`;
}

/** Relative vertical position [0, 100] along the compact ruler. */
function tickPercent(idx: number, total: number): number {
  if (total <= 1) return 50;
  return (idx / (total - 1)) * 100;
}

interface MessageTimelineProps {
  messages: ChatMessage[];
  /** The user message currently at/above the viewport top (computed by the
   *  parent from the virtual list's real positions). Rendered as the accent
   *  "you are here" dash. Null when no user messages exist. */
  activeId?: string | null;
  /** Map of user-message id → its index in the LegendList data array. */
  userItemIndices?: UserItemIndexMap;
  /** Live bookmarks for gold dashes (user + assistant messages alike). */
  bookmarkedItems?: TimelineBookmarkItem[];
  /** Called when a dash is clicked, with the dash's message id (the exact
   *  row to center on — NOT just the item index, which is too coarse for
   *  turnGroups), its render index, and the bookmark excerpt when the dash
   *  carries one (keyword fallback for the jump). Provided by ChatPane. */
  onJumpItem?: (messageId: string, index: number, excerpt?: string) => void;
}

/** One rendered dash in the merged, index-ordered stack. */
interface DashEntry {
  key: string;
  message: ChatMessage;
  index: number;
  /** 1-based user turn number for user messages; null for assistant bookmarks. */
  turnNumber: number | null;
  /** Carries a bookmark → gold, slightly thicker dash. */
  bookmarked: boolean;
  /** Bookmark excerpt for the hover card / outline row (bookmark dashes only). */
  excerpt?: string;
  /** Renamed bookmark's display title (hover card / outline headline). */
  title?: string | null;
}

export const MessageTimeline = memo(function MessageTimeline({
  messages,
  activeId = null,
  userItemIndices,
  bookmarkedItems,
  onJumpItem,
}: MessageTimelineProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [availableHeight, setAvailableHeight] = useState(0);

  const userMessages = useMemo(
    () => messages.filter((m) => m.role === "user"),
    [messages],
  );

  // Bookmarks grouped by their anchor message — one entry PER BOOKMARK, so
  // several bookmarks on the same message each survive (the capsule counts
  // them individually and the timeline shows one dot each).
  const bookmarkGroups = useMemo(() => {
    const m = new Map<string, TimelineBookmarkItem[]>();
    for (const item of bookmarkedItems ?? []) {
      const list = m.get(item.message.id);
      if (list) list.push(item);
      else m.set(item.message.id, [item]);
    }
    return m;
  }, [bookmarkedItems]);

  // Merged dash stack: every user message (gold when bookmarked) plus one
  // gold dash PER non-user bookmark, sorted by render index so the stack
  // mirrors the stream's vertical order. Bookmarks on the same message sit
  // adjacent; each hover card shows that bookmark's own excerpt.
  const dashes = useMemo<DashEntry[]>(() => {
    const out: DashEntry[] = [];
    userMessages.forEach((m, idx) => {
      const group = bookmarkGroups.get(m.id);
      out.push({
        key: m.id,
        message: m,
        index: userItemIndices?.get(m.id) ?? group?.[0]?.index ?? -1,
        turnNumber: idx + 1,
        bookmarked: !!group,
        // A single bookmark's excerpt is a useful hover summary; with
        // several, the full message text reads better than an arbitrary one.
        excerpt: group?.length === 1 ? group[0].excerpt : undefined,
        title: group?.length === 1 ? group[0].title : undefined,
      });
    });
    for (const items of bookmarkGroups.values()) {
      if (items[0].message.role === "user") continue; // already a dash above
      for (const item of items) {
        out.push({
          key: `bm-${item.bookmarkId}`,
          message: item.message,
          index: item.index,
          turnNumber: null,
          bookmarked: true,
          excerpt: item.excerpt,
          title: item.title,
        });
      }
    }
    out.sort((a, b) => a.index - b.index);
    return out;
  }, [userMessages, bookmarkGroups, userItemIndices]);

  const hasDashes = dashes.length > 0;

  // Measure the stream container's real available height (inset-y-4 gives
  // 16px breathing room at top and bottom so the rail never touches the
  // header or composer). Re-attach when `hasDashes` transitions false → true.
  useEffect(() => {
    if (!hasDashes) return;
    const el = containerRef.current;
    if (!el) return;
    const sync = () => {
      const h = el.clientHeight;
      setAvailableHeight((prev) => (prev === h ? prev : h));
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasDashes]);

  const handleJump = useCallback(
    (d: DashEntry) => {
      if (d.index >= 0 && onJumpItem) {
        onJumpItem(d.message.id, d.index, d.excerpt);
      }
    },
    [onJumpItem],
  );

  if (!hasDashes) return null;

  const comfortableNeededHeight =
    dashes.length * DASH_HEIGHT_PX +
    Math.max(0, dashes.length - 1) * DASH_GAP_PX +
    STACK_PAD_Y_PX;

  const isCompact =
    availableHeight > 0
      ? comfortableNeededHeight > availableHeight
      : dashes.length > FALLBACK_COMPACT_COUNT;

  return (
    <div
      ref={containerRef}
      className="pointer-events-none absolute inset-y-4 left-0.5 z-10 flex items-center"
    >
      {isCompact ? (
        <CompactTimeline
          dashes={dashes}
          activeId={activeId}
          availableHeight={availableHeight}
          onJump={handleJump}
        />
      ) : (
        <ComfortableTimeline
          dashes={dashes}
          activeId={activeId}
          onJump={handleJump}
        />
      )}
    </div>
  );
});

/** Stage 1: sparse dash stack with individual hover preview cards. */
function ComfortableTimeline({
  dashes,
  activeId,
  onJump,
}: {
  dashes: DashEntry[];
  activeId: string | null;
  onJump: (entry: DashEntry) => void;
}) {
  return (
    <div
      className="pointer-events-auto flex flex-col items-center justify-center gap-1.5 rounded-r-md px-0.5 py-1.5 opacity-40 transition-opacity duration-200 hover:opacity-100"
      aria-hidden
    >
      {dashes.map((d, idx) => (
        <TimelineDash
          key={d.key}
          message={d.message}
          active={d.message.id === activeId}
          bookmarked={d.bookmarked}
          excerpt={d.excerpt}
          title={d.title}
          cardAlign={
            dashes.length >= 6 && idx <= 1
              ? "top"
              : dashes.length >= 6 && idx >= dashes.length - 2
                ? "bottom"
                : "center"
          }
          onJump={() => onJump(d)}
        />
      ))}
    </div>
  );
}

/** A single timeline dash with its hover-revealed detail card. */
function TimelineDash({
  message,
  active,
  bookmarked,
  excerpt,
  title,
  cardAlign,
  onJump,
}: {
  message: ChatMessage;
  active: boolean;
  /** Carries a bookmark → gold, slightly thicker dash. */
  bookmarked: boolean;
  /** Bookmark excerpt shown in the hover card instead of the full text. */
  excerpt?: string;
  /** Renamed bookmark's display title (hover card headline). */
  title?: string | null;
  /** Edge alignment so cards near the top/bottom of a full stack stay in view. */
  cardAlign: "top" | "center" | "bottom";
  onJump: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const { t } = useI18n();
  const text = excerpt ?? blocksToText(message.blocks, t);

  return (
    <div
      className="relative flex h-5 w-5 cursor-pointer items-center justify-center"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={onJump}
    >
      {bookmarked ? (
        // Bookmark: gold, a touch thicker than the gray user dashes so the
        // color-only rule ("gold = bookmark") also reads by weight.
        <span
          className={cn(
            "block h-[3px] rounded-full bg-warning transition-all",
            hovered ? "w-4" : "w-3.5",
          )}
        />
      ) : (
        <span
          className={cn(
            "block h-0.5 rounded-full transition-all",
            active ? "w-4 bg-accent" : hovered ? "w-4 bg-info" : "w-3 bg-content-subtle/60",
          )}
        />
      )}
      {hovered && (
        <div
          className={cn(
            "absolute left-full z-40 ml-2 w-72",
            cardAlign === "top"
              ? "top-0"
              : cardAlign === "bottom"
                ? "bottom-0"
                : "top-1/2 -translate-y-1/2",
            "rounded-lg border border-edge bg-surface p-3 shadow-2xl",
          )}
        >
          <div className="mb-1.5 flex items-center gap-1.5 border-b border-edge pb-1.5">
            <span
              className={cn(
                "h-1.5 w-1.5 rounded-full",
                bookmarked ? "bg-warning" : active ? "bg-accent" : "bg-info",
              )}
            />
            <span className="text-[11px] tabular-nums text-content-muted">
              {fmtClock(message.createdAt)}
            </span>
            {active && !bookmarked && (
              <span className="ml-auto rounded bg-accent/15 px-1 text-[9px] text-accent">
                {t("chatStream.timeline.current")}
              </span>
            )}
          </div>
          {title && (
            <div className="mb-1 flex items-center gap-1">
              <IconBookmark size={10} className="shrink-0 text-warning" />
              <span className="truncate text-[11px] font-medium text-warning">{title}</span>
            </div>
          )}
          <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[13px] leading-relaxed text-content">
            {text || (
              <span className="text-content-subtle">{t("chatStream.timeline.noText")}</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

type OutlineFilter = "all" | "bookmarks";

/** Stage 2: fixed-height proportional overview ruler + hover outline popover. */
function CompactTimeline({
  dashes,
  activeId,
  availableHeight,
  onJump,
}: {
  dashes: DashEntry[];
  activeId: string | null;
  availableHeight: number;
  onJump: (entry: DashEntry) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<OutlineFilter>("all");
  const [hoveredDashIndex, setHoveredDashIndex] = useState<number | null>(null);

  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);
  const trackInnerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const activeRowRef = useRef<HTMLButtonElement>(null);

  const clearTimers = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const handleMouseEnter = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (open) return;
    if (openTimerRef.current === null) {
      openTimerRef.current = window.setTimeout(() => {
        openTimerRef.current = null;
        setOpen(true);
      }, OUTLINE_OPEN_DELAY_MS);
    }
  }, [open]);

  const handleMouseLeave = useCallback(() => {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    setHoveredDashIndex(null);
    if (!open) return;
    if (closeTimerRef.current === null) {
      closeTimerRef.current = window.setTimeout(() => {
        closeTimerRef.current = null;
        setOpen(false);
        setFilter("all");
      }, OUTLINE_CLOSE_DELAY_MS);
    }
  }, [open]);

  const closeImmediately = useCallback(() => {
    clearTimers();
    setHoveredDashIndex(null);
    setOpen(false);
    setFilter("all");
  }, [clearTimers]);

  // Partition dashes for the proportional ruler:
  // - Regular gray ticks are uniformly sampled when dense so the ruler stays
  //   crisp at 100+ turns.
  // - Bookmarks are NEVER sampled away.
  const { regularTickIndices, bookmarkTickIndices, activeDashIndex } = useMemo(() => {
    const regulars: number[] = [];
    const bookmarks: number[] = [];
    let activeIdx = -1;

    dashes.forEach((d, idx) => {
      if (activeIdx === -1 && activeId !== null && d.message.id === activeId) {
        activeIdx = idx;
      }
      if (d.bookmarked) bookmarks.push(idx);
      else regulars.push(idx);
    });

    let sampledRegulars = regulars;
    if (regulars.length > MAX_REGULAR_TICKS) {
      sampledRegulars = [];
      const denom = MAX_REGULAR_TICKS - 1;
      for (let i = 0; i < MAX_REGULAR_TICKS; i++) {
        const pick = Math.round((i * (regulars.length - 1)) / denom);
        sampledRegulars.push(regulars[pick]);
      }
    }

    return {
      regularTickIndices: sampledRegulars,
      bookmarkTickIndices: bookmarks,
      activeDashIndex: activeIdx,
    };
  }, [dashes, activeId]);

  const bookmarkCount = bookmarkTickIndices.length;
  const effectiveFilter: OutlineFilter =
    filter === "bookmarks" && bookmarkCount > 0 ? "bookmarks" : "all";

  // Keep each visible row paired with its original index in `dashes` so
  // hovering a filtered bookmark row still lights the exact spot on the ruler.
  const visibleRows = useMemo(() => {
    const out: { entry: DashEntry; dashIdx: number }[] = [];
    dashes.forEach((entry, dashIdx) => {
      if (effectiveFilter === "bookmarks" && !entry.bookmarked) return;
      out.push({ entry, dashIdx });
    });
    return out;
  }, [dashes, effectiveFilter]);

  // Auto-center the active entry inside the outline list whenever the popover
  // opens or switches filter. Setting scrollTop directly avoids scrolling any
  // ancestor container (unlike scrollIntoView).
  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => {
      const list = listRef.current;
      const row = activeRowRef.current;
      if (!list || !row) return;
      const targetTop = row.offsetTop - list.clientHeight / 2 + row.clientHeight / 2;
      list.scrollTop = Math.max(0, targetTop);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open, effectiveFilter]);

  // Direct click on the compact ruler jumps to the clicked position (snapping
  // to a nearby bookmark tick within ±6px so clicking a gold dash hits it).
  const handleRailClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const el = trackInnerRef.current;
      if (!el || dashes.length === 0) return;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 0) return;

      const clickY = e.clientY - rect.top;
      let nearestBookmarkIdx = -1;
      let nearestBookmarkDist = 6;
      for (const bIdx of bookmarkTickIndices) {
        const y = (tickPercent(bIdx, dashes.length) / 100) * rect.height;
        const dist = Math.abs(y - clickY);
        if (dist <= nearestBookmarkDist) {
          nearestBookmarkDist = dist;
          nearestBookmarkIdx = bIdx;
        }
      }

      if (nearestBookmarkIdx >= 0) {
        onJump(dashes[nearestBookmarkIdx]);
        closeImmediately();
        return;
      }

      const ratio = Math.max(0, Math.min(1, clickY / rect.height));
      const targetIdx = Math.round(ratio * (dashes.length - 1));
      onJump(dashes[targetIdx]);
      closeImmediately();
    },
    [dashes, bookmarkTickIndices, onJump, closeImmediately],
  );

  // Ruler height: 85% of the stream's available height, capped cleanly inside.
  const railHeight =
    availableHeight > 0
      ? Math.min(availableHeight, Math.max(120, Math.round(availableHeight * 0.85)))
      : 360;

  // Outline popover height: never taller than the stream area itself.
  const popoverMaxHeight =
    availableHeight > 0 ? Math.min(availableHeight, 520) : 440;

  const total = dashes.length;
  const activeIsBookmarked =
    activeDashIndex >= 0 && dashes[activeDashIndex].bookmarked;

  return (
    <div
      className="pointer-events-auto relative flex items-center"
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      {/* Left compact proportional ruler */}
      <div
        role="button"
        tabIndex={-1}
        aria-label={t("chatStream.timeline.outlineTitle")}
        onClick={handleRailClick}
        style={{ height: railHeight }}
        className={cn(
          "relative w-5 cursor-pointer rounded-r-md px-0.5 py-2 transition-opacity duration-200",
          open ? "opacity-100" : "opacity-50 hover:opacity-100",
        )}
      >
        <div ref={trackInnerRef} className="relative h-full w-full">
          {/* Spine reference line */}
          <span
            aria-hidden
            className="pointer-events-none absolute inset-y-0 left-1/2 w-[1.5px] -translate-x-1/2 rounded-full bg-content-subtle/20"
          />

          {/* Layer 1: sampled regular user ticks */}
          {regularTickIndices.map((idx) => (
            <span
              key={`r-${dashes[idx].key}`}
              aria-hidden
              style={{ top: `${tickPercent(idx, total)}%` }}
              className="pointer-events-none absolute left-1/2 h-[1.5px] w-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-content-subtle/50"
            />
          ))}

          {/* Layer 2: all bookmarks (never sampled away) */}
          {bookmarkTickIndices.map((idx) => (
            <span
              key={`b-${dashes[idx].key}`}
              aria-hidden
              style={{ top: `${tickPercent(idx, total)}%` }}
              className="pointer-events-none absolute left-1/2 z-10 h-[3px] w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-warning"
            />
          ))}

          {/* Layer 3: hover-linked indicator from outline rows */}
          {hoveredDashIndex !== null && hoveredDashIndex !== activeDashIndex && (
            <span
              aria-hidden
              style={{ top: `${tickPercent(hoveredDashIndex, total)}%` }}
              className="pointer-events-none absolute left-1/2 z-20 h-[2.5px] w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-info transition-[top] duration-75"
            />
          )}

          {/* Layer 4: active "you are here" indicator */}
          {activeDashIndex >= 0 && (
            <span
              aria-hidden
              style={{ top: `${tickPercent(activeDashIndex, total)}%` }}
              className={cn(
                "pointer-events-none absolute left-1/2 z-30 h-[3px] w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent transition-[top] duration-150",
                activeIsBookmarked && "ring-1 ring-warning",
              )}
            />
          )}
        </div>
      </div>

      {/* Right hover-expanded scrollable outline popover.
          Uses left padding (`pl-2`) instead of margin so the cursor crosses
          a continuous hit area from the rail into the card without flicker. */}
      {open && (
        <div className="absolute left-full top-1/2 z-40 -translate-y-1/2 pl-2">
          <div
            style={{ maxHeight: popoverMaxHeight }}
            className="flex w-72 flex-col overflow-hidden rounded-lg border border-edge bg-surface shadow-2xl"
          >
            {/* Header */}
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-surface-card-header px-3 py-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate text-[12px] font-medium text-content">
                  {t("chatStream.timeline.outlineTitle")}
                </span>
                <span className="rounded bg-surface-hover px-1.5 py-0.5 text-[10px] tabular-nums text-content-muted">
                  {total}
                </span>
              </div>

              {bookmarkCount > 0 && (
                <div className="flex shrink-0 items-center rounded-md bg-surface-muted p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setFilter("all")}
                    className={cn(
                      "rounded px-1.5 py-0.5 transition-colors",
                      effectiveFilter === "all"
                        ? "bg-surface text-content shadow-sm"
                        : "text-content-muted hover:text-content",
                    )}
                  >
                    {t("chatStream.timeline.filterAll")}
                  </button>
                  <button
                    type="button"
                    title={t("chatStream.timeline.filterBookmarks")}
                    aria-label={t("chatStream.timeline.filterBookmarks")}
                    onClick={() => setFilter("bookmarks")}
                    className={cn(
                      "flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
                      effectiveFilter === "bookmarks"
                        ? "bg-surface text-warning shadow-sm"
                        : "text-content-muted hover:text-warning",
                    )}
                  >
                    <IconBookmark size={10} className="shrink-0" />
                    <span className="tabular-nums">{bookmarkCount}</span>
                  </button>
                </div>
              )}
            </div>

            {/* Scrollable entries (`relative` anchors row.offsetTop to this container) */}
            <div
              ref={listRef}
              className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
            >
              {visibleRows.map(({ entry, dashIdx }) => {
                const isActive = dashIdx === activeDashIndex;
                const snippet = toOutlineSnippet(
                  entry.excerpt ?? blocksToText(entry.message.blocks, t),
                );
                return (
                  <button
                    key={entry.key}
                    ref={isActive ? activeRowRef : undefined}
                    type="button"
                    onMouseEnter={() => setHoveredDashIndex(dashIdx)}
                    onMouseLeave={() =>
                      setHoveredDashIndex((prev) => (prev === dashIdx ? null : prev))
                    }
                    onClick={() => {
                      onJump(entry);
                      closeImmediately();
                    }}
                    className={cn(
                      "group flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                      isActive
                        ? "bg-accent/10 text-content"
                        : "text-content hover:bg-surface-hover/70",
                    )}
                  >
                    {/* Leading status indicator */}
                    <span className="mt-[5px] flex w-3 shrink-0 items-center justify-center">
                      {entry.bookmarked ? (
                        <IconBookmark
                          size={11}
                          className={cn(
                            "text-warning",
                            isActive && "drop-shadow-[0_0_4px_rgb(var(--accent))]",
                          )}
                        />
                      ) : (
                        <span
                          className={cn(
                            "h-1.5 w-1.5 rounded-full transition-colors",
                            isActive
                              ? "bg-accent"
                              : "bg-content-subtle/50 group-hover:bg-info",
                          )}
                        />
                      )}
                    </span>

                    {/* Body */}
                    <span className="min-w-0 flex-1">
                      <span className="mb-0.5 flex items-center gap-1.5">
                        {entry.turnNumber !== null && (
                          <span className="text-[10px] tabular-nums text-content-subtle">
                            #{entry.turnNumber}
                          </span>
                        )}
                        <span className="text-[10px] tabular-nums text-content-muted">
                          {fmtShortClock(entry.message.createdAt)}
                        </span>
                        {isActive && (
                          <span className="ml-auto rounded bg-accent/15 px-1 text-[9px] text-accent">
                            {t("chatStream.timeline.current")}
                          </span>
                        )}
                      </span>
                      {entry.title && (
                        <span className="mb-0.5 block truncate text-[11px] font-medium text-warning">
                          {entry.title}
                        </span>
                      )}
                      <span className="line-clamp-2 break-words text-[12px] leading-snug text-content-muted group-hover:text-content">
                        {snippet || (
                          <span className="text-content-subtle">
                            {t("chatStream.timeline.noText")}
                          </span>
                        )}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
