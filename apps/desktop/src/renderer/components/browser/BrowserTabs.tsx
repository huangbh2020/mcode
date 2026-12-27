import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCheck,
  IconChevronDown,
  IconLoader2,
  IconPlus,
  IconSearch,
  IconWorld,
  IconX,
} from "@renderer/lib/icons.js";
import { TabBarChevronButton } from "@renderer/components/layout/TabBarChrome.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

/** A single browser tab's display state (mirrors the BrowserTab in BrowserPanel
 *  minus browserId, which the tab strip doesn't need). */
export interface BrowserTabDisplay {
  id: string;
  title: string;
  url: string;
  loading: boolean;
  favicon?: string;
  errorCount?: number;
}

function resolveTabMeta(tab: BrowserTabDisplay, newTabLabel: string) {
  const host = (() => {
    try {
      if (tab.url && tab.url !== "about:blank") return new URL(tab.url).hostname;
    } catch {
      /* not a valid URL */
    }
    return null;
  })();
  const label = tab.title || host || (tab.url && tab.url !== "about:blank" ? tab.url : newTabLabel);
  const tooltip = tab.url && tab.url !== "about:blank" && tab.title ? `${tab.title}\n${tab.url}` : label;
  return { label, host, tooltip };
}

function TabFavicon({ favicon, loading }: { favicon?: string; loading: boolean }) {
  const [brokenUrl, setBrokenUrl] = useState<string | null>(null);
  if (loading) {
    return <IconLoader2 size={12} className="shrink-0 animate-spin text-accent" />;
  }
  if (favicon && brokenUrl !== favicon) {
    return (
      <img
        src={favicon}
        alt=""
        aria-hidden
        draggable={false}
        onError={() => setBrokenUrl(favicon)}
        className="h-3.5 w-3.5 shrink-0 rounded-sm object-contain"
      />
    );
  }
  return <IconWorld size={12} className="shrink-0 text-content-subtle" />;
}

/**
 * Tab strip for the embedded browser panel. Tabs shrink dynamically down to
 * compact minimum widths so several stay visible in a narrow sidebar before
 * horizontal scrolling kicks in, with automatic scroll-into-view for the
 * active tab (including when the panel transitions from hidden to visible),
 * mouse-wheel horizontal scrolling, paging chevrons, an all-tabs quick-jump
 * popover, and slightly wider title space on the active tab.
 *
 * Middle-click on a tab closes it (browser convention).
 */
export interface BrowserTabsProps {
  tabs: BrowserTabDisplay[];
  activeTabId: string | null;
  /** Layout mode of the parent BrowserPanel. Sidebar uses tighter tab widths
   *  so more tabs fit cleanly without overflowing into the dropdown. */
  mode?: "overlay" | "sidebar";
  /** Whether the parent BrowserPanel is currently visible (sidebar active or
   *  overlay open). Needed because the sidebar BrowserPanel stays mounted
   *  with `display: none` when another right-panel tab is selected. */
  isActive?: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNew: () => void;
}

export function BrowserTabs({
  tabs,
  activeTabId,
  mode = "sidebar",
  isActive = true,
  onSelect,
  onClose,
  onNew,
}: BrowserTabsProps) {
  const isSidebar = mode === "sidebar";
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const tabNodes = useRef<Map<string, HTMLDivElement>>(new Map());
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const recomputeScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientWidth === 0) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }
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
  }, [tabs.length, activeTabId, isActive, mode, recomputeScrollState]);

  // Keep the active tab scrolled fully into view whenever it changes, tabs
  // are added/removed, or the panel becomes visible again. Double-rAF waits
  // for React commit + layout at the active tab's wider width before measuring.
  useEffect(() => {
    if (!activeTabId || !isActive) return;
    let raf1 = 0;
    let raf2 = 0;
    let timer = 0;
    const scrollTabFullyIntoView = () => {
      const node = tabNodes.current.get(activeTabId);
      const el = scrollRef.current;
      if (!node || !el || el.clientWidth === 0) return;
      const nodeRect = node.getBoundingClientRect();
      const viewRect = el.getBoundingClientRect();
      if (viewRect.width === 0) return;
      const BUFFER = 12;
      if (nodeRect.left < viewRect.left + 1) {
        el.scrollBy({ left: nodeRect.left - viewRect.left - 4, behavior: "smooth" });
      } else if (nodeRect.right > viewRect.right - BUFFER) {
        // Clamp right-scroll so an ultra-narrow sidebar never pushes the
        // tab's own left edge (favicon + title start) off-screen.
        const maxLeftShift = Math.max(0, nodeRect.left - viewRect.left - 4);
        const neededRightShift = nodeRect.right - viewRect.right + BUFFER;
        el.scrollBy({ left: Math.min(neededRightShift, maxLeftShift), behavior: "smooth" });
      }
    };
    const run = () => {
      scrollTabFullyIntoView();
      timer = window.setTimeout(() => {
        scrollTabFullyIntoView();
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
  }, [activeTabId, tabs.length, isActive, recomputeScrollState]);

  const scrollByPage = useCallback((dir: 1 | -1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(140, el.clientWidth * 0.75), behavior: "smooth" });
  }, []);

  const onWheel = useCallback((e: React.WheelEvent) => {
    const el = scrollRef.current;
    if (!el) return;
    if (e.deltaY !== 0 && e.deltaX === 0) {
      el.scrollLeft += e.deltaY;
    }
  }, []);

  const newTabLabel = t("browser.newTab");

  return (
    <div
      role="tablist"
      aria-label={t("browser.allTabs")}
      className="flex h-9 shrink-0 items-end gap-0.5 border-b border-edge bg-surface/40 px-1.5 pt-1.5"
    >
      {canScrollLeft && (
        <div className="mb-0.5 flex shrink-0 items-center">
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
          className="no-scrollbar flex h-full items-end gap-0.5 overflow-x-auto"
        >
          {tabs.map((tab) => {
            const isTabActive = tab.id === activeTabId;
            const { label, tooltip } = resolveTabMeta(tab, newTabLabel);
            return (
              <div
                key={tab.id}
                ref={(node) => {
                  if (node) tabNodes.current.set(tab.id, node);
                  else tabNodes.current.delete(tab.id);
                }}
                role="tab"
                aria-selected={isTabActive}
                onClick={() => onSelect(tab.id)}
                onMouseDown={(e) => {
                  // Middle-click closes the tab (browser convention).
                  if (e.button === 1) {
                    e.preventDefault();
                    onClose(tab.id);
                  }
                }}
                className={cn(
                  "group relative flex flex-[0_1_auto] cursor-pointer select-none items-center rounded-t-md border-b-2 py-1.5 text-[11px] transition-colors",
                  isTabActive
                    ? cn(
                        "gap-1.5 border-accent bg-surface pl-2 pr-1.5 font-medium text-content shadow-[0_1px_2px_rgb(15_23_42/0.06)] dark:shadow-[0_1px_2px_rgb(0_0_0/0.25)]",
                        isSidebar
                          ? "min-w-[92px] max-w-[152px]"
                          : "min-w-[96px] max-w-[220px]",
                      )
                    : cn(
                        "gap-1 border-transparent px-2 text-content-muted hover:bg-surface-muted/70 hover:text-content",
                        isSidebar
                          ? "min-w-[60px] max-w-[112px]"
                          : "min-w-[64px] max-w-[160px]",
                      ),
                )}
                title={tooltip}
              >
                <TabFavicon favicon={tab.favicon} loading={tab.loading} />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {(tab.errorCount ?? 0) > 0 && (
                  <span
                    aria-hidden
                    className={cn(
                      "h-1.5 w-1.5 shrink-0 rounded-full bg-red-500",
                      !isTabActive && "transition-opacity group-hover:opacity-0",
                    )}
                  />
                )}
                {isTabActive ? (
                  <button
                    type="button"
                    aria-label={t("browser.closeTabAria")}
                    onClick={(e) => {
                      e.stopPropagation();
                      onClose(tab.id);
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onMouseDown={(e) => e.stopPropagation()}
                    className="ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                  >
                    <IconX size={11} />
                  </button>
                ) : (
                  // Overlay close button on hover so inactive tabs reclaim the
                  // button's 22px width for title text when idle.
                  <span
                    className={cn(
                      "pointer-events-none absolute right-1 top-1/2 flex h-5 -translate-y-1/2 items-center rounded-r pl-3 pr-0.5 opacity-0 transition-opacity",
                      "bg-gradient-to-r from-transparent via-surface-muted/95 to-surface-muted",
                      "group-hover:pointer-events-auto group-hover:opacity-100",
                    )}
                  >
                    <button
                      type="button"
                      aria-label={t("browser.closeTabAria")}
                      onClick={(e) => {
                        e.stopPropagation();
                        onClose(tab.id);
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                      className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                    >
                      <IconX size={11} />
                    </button>
                  </span>
                )}
              </div>
            );
          })}
        </div>

        {canScrollLeft && (
          <div className="pointer-events-none absolute inset-y-0 left-0 w-4 bg-gradient-to-r from-surface/90 to-transparent" />
        )}
        {canScrollRight && (
          <div className="pointer-events-none absolute inset-y-0 right-0 w-4 bg-gradient-to-l from-surface/90 to-transparent" />
        )}
      </div>

      {canScrollRight && (
        <div className="mb-0.5 flex shrink-0 items-center">
          <TabBarChevronButton
            dir="right"
            onClick={() => scrollByPage(1)}
            title={t("ide.editor.scrollTabsRight")}
          />
        </div>
      )}

      {tabs.length >= 2 && (
        <AllBrowserTabsPopover
          tabs={tabs}
          activeTabId={activeTabId}
          onSelect={onSelect}
          onClose={onClose}
        />
      )}

      {/* New-tab button. */}
      <button
        type="button"
        onClick={onNew}
        title={t("browser.createTab")}
        aria-label={t("browser.createTab")}
        className="mb-0.5 ml-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-muted hover:text-content"
      >
        <IconPlus size={14} />
      </button>
    </div>
  );
}

function AllBrowserTabsPopover({
  tabs,
  activeTabId,
  onSelect,
  onClose,
}: {
  tabs: BrowserTabDisplay[];
  activeTabId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const popupRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useSuppressBrowserView(open, popupRef);

  const newTabLabel = t("browser.newTab");
  const showSearch = tabs.length >= 6;

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tabs
      .map((tab) => {
        const meta = resolveTabMeta(tab, newTabLabel);
        return { tab, ...meta };
      })
      .filter(({ label, tab }) => {
        if (!q) return true;
        return label.toLowerCase().includes(q) || tab.url.toLowerCase().includes(q);
      });
  }, [tabs, query, newTabLabel]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    if (showSearch) {
      const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [open, showSearch]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        type="button"
        title={t("browser.allTabs")}
        aria-label={t("browser.allTabs")}
        className={cn(
          "mb-0.5 ml-0.5 inline-flex h-6 shrink-0 items-center gap-0.5 rounded border px-1.5 text-[10.5px] font-medium tabular-nums transition-colors focus:outline-none",
          open
            ? "border-edge bg-surface text-content shadow-xs"
            : "border-edge/60 bg-surface-muted/40 text-content-muted hover:bg-surface-muted hover:text-content",
        )}
      >
        <span>{tabs.length}</span>
        <IconChevronDown size={11} className="shrink-0 opacity-75" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="bottom" align="end" sideOffset={4} className="z-[60]">
          <Popover.Popup
            ref={popupRef}
            className="flex w-[300px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-2xl outline-none"
          >
            {showSearch ? (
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
                      onSelect(first.tab.id);
                      setOpen(false);
                    } else if (e.key === "Escape") {
                      setOpen(false);
                    }
                  }}
                  placeholder={t("browser.searchTabsPlaceholder")}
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
            ) : (
              <div className="border-b border-edge px-3 py-1.5 text-[10.5px] font-medium uppercase tracking-wide text-content-subtle">
                {t("browser.allTabs")} ({tabs.length})
              </div>
            )}

            <div className="max-h-[min(60vh,340px)] overflow-y-auto py-1">
              {items.length === 0 ? (
                <div className="px-3 py-4 text-center text-xs text-content-subtle">
                  {t("browser.noMatchingTabs")}
                </div>
              ) : (
                items.map(({ tab, label, host, tooltip }) => {
                  const isItemActive = tab.id === activeTabId;
                  return (
                    <div
                      key={tab.id}
                      onClick={() => {
                        onSelect(tab.id);
                        setOpen(false);
                      }}
                      title={tooltip}
                      className={cn(
                        "group flex cursor-pointer items-start gap-2 px-2.5 py-1.5 text-left transition-colors",
                        isItemActive
                          ? "bg-accent/10 text-content"
                          : "text-content-muted hover:bg-surface-muted hover:text-content",
                      )}
                    >
                      <span className="mt-0.5 shrink-0">
                        <TabFavicon favicon={tab.favicon} loading={tab.loading} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div
                          className={cn(
                            "line-clamp-2 break-words text-[11.5px] leading-snug",
                            isItemActive && "font-medium text-accent",
                          )}
                        >
                          {label}
                        </div>
                        {host && host !== label && (
                          <div className="truncate text-[10px] text-content-subtle">{host}</div>
                        )}
                      </div>
                      {(tab.errorCount ?? 0) > 0 && (
                        <span
                          aria-hidden
                          className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-red-500"
                        />
                      )}
                      {isItemActive && (
                        <IconCheck size={13} className="mt-0.5 shrink-0 text-accent" />
                      )}
                      <button
                        type="button"
                        aria-label={t("browser.closeTabAria")}
                        onClick={(e) => {
                          e.stopPropagation();
                          onClose(tab.id);
                        }}
                        className="mt-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-content-subtle opacity-0 transition-opacity hover:bg-surface-hover hover:text-content group-hover:opacity-100"
                      >
                        <IconX size={11} />
                      </button>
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
