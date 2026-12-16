import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { ConfirmDialog } from "@renderer/components/ui/index.js";
import {
  IconArrowLeft,
  IconArrowBackUp,
  IconChevronLeft,
  IconChevronRight,
  IconChevronDown,
  IconRefresh,
  IconX,
  IconTarget,
  IconBolt,
  IconPencil,
  IconLoader2,
  IconDeviceMobile,
  IconArrowsMaximize,
  IconArrowsMinimize,
  IconClock,
  IconTrash,
  IconDots,
  IconStar,
  IconDownload,
  IconExternalLink,
  IconFolderOpen,
  IconShieldLock,
  IconCopy,
  IconCheck,
  IconSearch,
  IconCode,
  IconFileCode,
  IconZoomIn,
  IconZoomOut,
  IconAlertCircle,
} from "@renderer/lib/icons.js";
import type {
  BrowserBookmarkEntry,
  BrowserHistoryEntry,
  BrowserPickBehavior,
} from "@contracts/ipc";
import type { BrowserMode } from "./BrowserPanel.js";
import { formatBytes, type DownloadBarItem } from "./DownloadBar.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

export interface BrowserToolbarProps {
  mode: BrowserMode;
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  pickMode: boolean;
  pickBehavior: BrowserPickBehavior;
  deviceToolbarOpen: boolean;
  zoomFactor: number;
  consoleErrorCount: number;
  consoleOpen: boolean;
  canReopenClosedTab: boolean;
  addressInputRef?: React.RefObject<HTMLInputElement | null>;
  onNavigate: (url: string) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onStop: () => void;
  onTogglePickMode: () => void;
  onSelectPickBehavior: (behavior: BrowserPickBehavior) => void;
  onPickMenuOpenChange: (open: boolean) => void;
  onToggleDeviceToolbar: () => void;
  onToggleConsole: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomReset: () => void;
  onOpenDevTools: () => void;
  onOpenFind: () => void;
  onOpenExternal: () => void;
  onOpenSource?: () => void;
  onReopenClosedTab: () => void;
  onClose: () => void;
  onSwitchMode: () => void;
  history: BrowserHistoryEntry[];
  onRemoveHistoryEntry: (url: string) => void;
  onClearHistory: () => void;
  onHistoryMenuOpenChange: (open: boolean) => void;
  bookmarks: BrowserBookmarkEntry[];
  currentBookmarked: boolean;
  onToggleBookmark: () => void;
  onRemoveBookmark: (url: string) => void;
  onOpenUrl: (url: string) => void;
  onOpenUrlNewTab: (url: string) => void;
  downloads: DownloadBarItem[];
  onDownloadOpen: (downloadId: string) => void;
  onDownloadReveal: (downloadId: string) => void;
  onClearCache: () => void;
  onClearCookies: () => void;
  onMoreMenuOpenChange: (open: boolean) => void;
}

function ToolButton({
  onClick,
  disabled,
  active,
  title,
  className,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  title: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className={cn(
        "flex h-7 w-7 shrink-0 items-center justify-center rounded transition-colors",
        active
          ? "bg-accent/20 text-accent"
          : "text-content-muted hover:bg-surface-hover hover:text-content",
        "disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-content-muted",
        className,
      )}
    >
      {children}
    </button>
  );
}

function EntryFavicon({ url }: { url: string }) {
  const host = hostOf(url);
  const letter = (host.match(/[a-z0-9]/i)?.[0] ?? "?").toUpperCase();
  let hash = 0;
  for (let i = 0; i < host.length; i++) hash = (hash * 31 + host.charCodeAt(i)) | 0;
  return (
    <span
      aria-hidden
      className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[9px] font-bold text-white"
      style={{ background: `hsl(${Math.abs(hash) % 360} 42% 42%)` }}
    >
      {letter}
    </span>
  );
}

function DownloadExtBadge({ filename }: { filename: string }) {
  const ext = filename.match(/\.([a-z0-9]{1,4})$/i)?.[1]?.toUpperCase() ?? "?";
  return (
    <span
      aria-hidden
      className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-surface-muted text-[7px] font-bold text-content-muted"
    >
      {ext}
    </span>
  );
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.replace(/^www\./, "") || url;
  } catch {
    return url;
  }
}

function RowOpButton({
  onClick,
  title,
  danger,
  children,
}: {
  onClick: () => void;
  title: string;
  danger?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      title={title}
      aria-label={title}
      className={cn(
        "rounded p-1 text-content-subtle transition-colors hover:bg-surface hover:text-content",
        danger && "hover:text-danger",
      )}
    >
      {children}
    </button>
  );
}

function TreeEntryRow({
  title,
  subtitle,
  extra,
  favicon,
  ops,
  openTitle,
  onOpen,
}: {
  title: string;
  subtitle?: string;
  extra?: React.ReactNode;
  favicon: React.ReactNode;
  ops?: React.ReactNode;
  openTitle?: string;
  onOpen: () => void;
}) {
  return (
    <div
      onClick={onOpen}
      title={openTitle}
      className="group flex cursor-pointer items-center gap-2 py-1 pl-[26px] pr-2.5 transition-colors hover:bg-surface-hover"
    >
      {favicon}
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs text-content">{title}</div>
        {subtitle && <div className="truncate text-[11px] text-content-subtle">{subtitle}</div>}
        {extra}
      </div>
      {ops && <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">{ops}</div>}
    </div>
  );
}

function MenuTreeNode({
  icon,
  label,
  trailing,
  open,
  onToggle,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  trailing?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="border-b border-edge last:border-b-0">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-surface-hover"
      >
        <IconChevronRight
          size={12}
          className={cn(
            "shrink-0 text-content-subtle transition-transform",
            open && "rotate-90",
          )}
        />
        <span className="shrink-0 text-content-muted">{icon}</span>
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-content">{label}</span>
        {trailing}
      </button>
      {open && <div className="pb-1">{children}</div>}
    </div>
  );
}

function MenuActionRow({
  icon,
  label,
  onClick,
  accent,
  disabled,
}: {
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
  accent?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs transition-colors hover:bg-surface-hover disabled:opacity-40",
        accent ? "text-accent" : "text-content",
      )}
    >
      <span className={cn("shrink-0", accent ? "text-accent" : "text-content-muted")}>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </button>
  );
}

function CountPill({ n }: { n: number }) {
  return (
    <span className="shrink-0 rounded-full bg-surface-muted px-1.5 text-[10px] leading-4 text-content-subtle">
      {n}
    </span>
  );
}

export function BrowserToolbar({
  mode,
  url,
  loading,
  canGoBack,
  canGoForward,
  pickMode,
  pickBehavior,
  deviceToolbarOpen,
  zoomFactor,
  consoleErrorCount,
  consoleOpen,
  canReopenClosedTab,
  addressInputRef,
  onNavigate,
  onBack,
  onForward,
  onReload,
  onStop,
  onTogglePickMode,
  onSelectPickBehavior,
  onPickMenuOpenChange,
  onToggleDeviceToolbar,
  onToggleConsole,
  onZoomIn,
  onZoomOut,
  onZoomReset,
  onOpenDevTools,
  onOpenFind,
  onOpenExternal,
  onOpenSource,
  onReopenClosedTab,
  onClose,
  onSwitchMode,
  history,
  bookmarks,
  currentBookmarked,
  onToggleBookmark,
  onRemoveBookmark,
  onOpenUrl,
  onOpenUrlNewTab,
  downloads,
  onDownloadOpen,
  onDownloadReveal,
  onClearCache,
  onClearCookies,
  onRemoveHistoryEntry,
  onClearHistory,
  onHistoryMenuOpenChange,
  onMoreMenuOpenChange,
}: BrowserToolbarProps) {
  const { t } = useI18n();
  const barRef = useRef<HTMLDivElement>(null);
  const localInputRef = useRef<HTMLInputElement>(null);
  const inputRef = addressInputRef ?? localInputRef;
  const [barWidth, setBarWidth] = useState(560);

  // Measure toolbar width so narrow sidebars automatically collapse secondary
  // controls into the More menu and keep the address bar spacious & usable.
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === "number" && w > 0) setBarWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const narrow = barWidth < 430;
  const veryNarrow = barWidth < 310;

  // Local draft + editing guard: incoming navigation events never clobber text
  // while the user is typing in the address bar.
  const displayUrl = url === "about:blank" ? "" : url;
  const [isEditing, setIsEditing] = useState(false);
  const [draft, setDraft] = useState(displayUrl);
  useEffect(() => {
    if (!isEditing) setDraft(displayUrl);
  }, [displayUrl, isEditing]);

  // History dropdown: NOT opened on bare focus (prevents unnecessary
  // capturePage freeze-frame lag when just clicking the address bar). Opens
  // once the user types or presses ArrowDown. Highlight defaults to -1 so
  // pressing Enter always navigates to the user's typed input unless they
  // explicitly selected a history item.
  const [historyOpen, setHistoryOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [moreOpen, setMoreOpen] = useState(false);
  const [pickMenuOpen, setPickMenuOpen] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [clearCookiesConfirmOpen, setClearCookiesConfirmOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);
  const pickRef = useRef<HTMLDivElement | null>(null);

  const filteredHistory = useMemo(() => {
    const q = draft.trim().toLowerCase();
    if (!q) return history.slice(0, 10);
    return history
      .filter(
        (e) =>
          e.url.toLowerCase().includes(q) ||
          (e.title && e.title.toLowerCase().includes(q)),
      )
      .slice(0, 10);
  }, [history, draft]);

  const setDropdownOpen = useCallback(
    (open: boolean) => {
      setHistoryOpen((prev) => {
        if (prev === open) return prev;
        onHistoryMenuOpenChange(open);
        return open;
      });
      if (!open) setHighlight(-1);
    },
    [onHistoryMenuOpenChange],
  );

  const setMoreMenuOpen = useCallback(
    (open: boolean) => {
      setMoreOpen((prev) => {
        if (prev === open) return prev;
        onMoreMenuOpenChange(open);
        return open;
      });
    },
    [onMoreMenuOpenChange],
  );

  const setPickModeMenuOpen = useCallback(
    (open: boolean) => {
      setPickMenuOpen((prev) => {
        if (prev === open) return prev;
        onPickMenuOpenChange(open);
        return open;
      });
    },
    [onPickMenuOpenChange],
  );

  useEffect(() => {
    if (!pickMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (pickRef.current && !pickRef.current.contains(e.target as Node)) {
        setPickModeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPickModeMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [pickMenuOpen, setPickModeMenuOpen]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen, setMoreMenuOpen]);

  const pickHistoryEntry = (entry: BrowserHistoryEntry) => {
    setDropdownOpen(false);
    setIsEditing(false);
    setDraft(entry.url);
    onNavigate(entry.url);
    inputRef.current?.blur();
  };
  const pickMenuUrl = (entryUrl: string) => {
    setMoreMenuOpen(false);
    onOpenUrl(entryUrl);
  };
  const pickMenuUrlNewTab = (entryUrl: string) => {
    setMoreMenuOpen(false);
    onOpenUrlNewTab(entryUrl);
  };

  const handleCopyUrl = useCallback(() => {
    if (!displayUrl) return;
    void navigator.clipboard?.writeText(displayUrl).then(() => {
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1500);
    });
  }, [displayUrl]);

  const [openNodes, setOpenNodes] = useState<ReadonlySet<string>>(
    () => new Set(["bookmarks", "history"]),
  );
  const toggleNode = useCallback((id: string) => {
    setOpenNodes((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const historyGroups = useMemo(() => {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();
    const buckets: {
      key: "browser.today" | "browser.yesterday" | "browser.earlier";
      entries: BrowserHistoryEntry[];
    }[] = [
      { key: "browser.today", entries: [] },
      { key: "browser.yesterday", entries: [] },
      { key: "browser.earlier", entries: [] },
    ];
    for (const entry of history) {
      if (entry.at >= todayMs) buckets[0].entries.push(entry);
      else if (entry.at >= todayMs - 86_400_000) buckets[1].entries.push(entry);
      else buckets[2].entries.push(entry);
    }
    return buckets.filter((b) => b.entries.length > 0);
  }, [history]);

  const historyTimeLabel = (at: number): string => {
    const d = new Date(at);
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    if (at >= startOfToday.getTime()) {
      return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    }
    if (at >= startOfToday.getTime() - 86_400_000) return t("browser.yesterday");
    return d.toLocaleDateString([], { month: "numeric", day: "numeric" });
  };

  const activeDownloadCount = downloads.filter((d) => d.state === "progressing").length;
  const downloadStateLabels: Record<DownloadBarItem["state"], string> = {
    progressing: t("browser.downloadStateProgressing"),
    completed: t("browser.downloadStateCompleted"),
    cancelled: t("browser.downloadStateCancelled"),
    interrupted: t("browser.downloadStateInterrupted"),
  };

  const zoomPct = Math.round(zoomFactor * 100);
  const hasRealUrl = displayUrl.length > 0;

  return (
    <div
      ref={barRef}
      className="flex h-11 shrink-0 items-center gap-1 border-b border-edge bg-surface px-2"
    >
      {mode === "overlay" && (
        <>
          <ToolButton onClick={onClose} title={t("browser.backToWorkspace")}>
            <IconArrowLeft size={16} />
          </ToolButton>
          <ToolButton onClick={onSwitchMode} title={t("browser.switchToSidebar")}>
            <IconArrowsMinimize size={16} />
          </ToolButton>
          <div className="mx-0.5 h-5 w-px bg-edge" />
        </>
      )}

      <ToolButton onClick={onBack} disabled={!canGoBack} title={t("browser.back")}>
        <IconChevronLeft size={18} />
      </ToolButton>
      {!narrow && (
        <ToolButton onClick={onForward} disabled={!canGoForward} title={t("browser.forward")}>
          <IconChevronRight size={18} />
        </ToolButton>
      )}
      <ToolButton
        onClick={loading ? onStop : onReload}
        title={loading ? t("browser.stop") : t("common.refresh")}
      >
        {loading ? <IconX size={15} /> : <IconRefresh size={16} />}
      </ToolButton>

      {/* Address bar */}
      <div className="relative mx-0.5 min-w-0 flex-1">
        <input
          ref={inputRef}
          type="text"
          value={draft}
          onChange={(e) => {
            const val = e.target.value;
            setDraft(val);
            setHighlight(-1);
            if (val.trim().length > 0 && history.length > 0) {
              setDropdownOpen(true);
            } else if (val.trim().length === 0) {
              setDropdownOpen(false);
            }
          }}
          onFocus={(e) => {
            setIsEditing(true);
            // Select all on focus for one-keystroke URL replacement.
            e.currentTarget.select();
          }}
          onBlur={() => {
            setTimeout(() => {
              setIsEditing(false);
              setDropdownOpen(false);
            }, 150);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              if (filteredHistory.length > 0) {
                e.preventDefault();
                if (!historyOpen) {
                  setDropdownOpen(true);
                  setHighlight(0);
                } else {
                  setHighlight((h) => Math.min(h + 1, filteredHistory.length - 1));
                }
              }
              return;
            }
            if (e.key === "ArrowUp" && historyOpen && filteredHistory.length > 0) {
              e.preventDefault();
              setHighlight((h) => Math.max(h - 1, -1));
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setDropdownOpen(false);
              setDraft(displayUrl);
              setIsEditing(false);
              e.currentTarget.blur();
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              if (historyOpen && highlight >= 0 && filteredHistory[highlight]) {
                pickHistoryEntry(filteredHistory[highlight]);
              } else {
                setDropdownOpen(false);
                setIsEditing(false);
                onNavigate(draft);
                e.currentTarget.blur();
              }
            }
          }}
          placeholder={t("browser.addressPlaceholder")}
          spellCheck={false}
          className={cn(
            "h-7 w-full rounded-md border border-edge bg-surface-muted pl-2.5",
            !veryNarrow && hasRealUrl ? "pr-14" : "pr-2.5",
            "text-[13px] text-content placeholder:text-content-subtle",
            "focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent/40",
          )}
        />
        {/* Inline copy & bookmark buttons at the right edge of the address bar */}
        {!veryNarrow && hasRealUrl && (
          <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
            <button
              type="button"
              onClick={handleCopyUrl}
              title={copiedUrl ? t("browser.urlCopied") : t("browser.copyUrl")}
              className="flex h-5 w-5 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
            >
              {copiedUrl ? <IconCheck size={12} className="text-emerald-500" /> : <IconCopy size={12} />}
            </button>
            <button
              type="button"
              onClick={onToggleBookmark}
              title={currentBookmarked ? t("browser.unbookmarkPage") : t("browser.bookmarkPage")}
              className={cn(
                "flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-surface-hover",
                currentBookmarked ? "text-amber-500" : "text-content-subtle hover:text-content",
              )}
            >
              <IconStar size={12} fill={currentBookmarked ? "currentColor" : "none"} />
            </button>
          </div>
        )}

        {historyOpen && filteredHistory.length > 0 && (
          <div
            className={cn(
              "absolute left-0 right-0 top-full z-30 mt-1",
              "max-h-72 overflow-y-auto rounded-md border border-edge bg-surface shadow-xl",
            )}
          >
            <div className="flex items-center gap-1.5 px-2.5 py-1.5 text-[10px] font-medium uppercase tracking-wide text-content-subtle">
              <IconClock size={11} />
              {t("browser.history")}
            </div>
            {filteredHistory.map((entry, i) => (
              <div
                key={entry.url}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => pickHistoryEntry(entry)}
                onMouseEnter={() => setHighlight(i)}
                className={cn(
                  "flex cursor-pointer items-center gap-2 px-2.5 py-1.5",
                  i === highlight ? "bg-surface-hover" : "bg-transparent",
                )}
              >
                <div className="min-w-0 flex-1">
                  {entry.title && (
                    <div className="truncate text-xs text-content">{entry.title}</div>
                  )}
                  <div className="truncate text-[11px] text-content-muted">{entry.url}</div>
                </div>
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={(e) => {
                    e.stopPropagation();
                    onRemoveHistoryEntry(entry.url);
                  }}
                  title={t("browser.removeHistoryEntry")}
                  className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-danger"
                >
                  <IconTrash size={12} />
                </button>
              </div>
            ))}
            {history.length > 0 && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  onClearHistory();
                  setDropdownOpen(false);
                }}
                className="w-full border-t border-edge px-2.5 py-1.5 text-left text-[11px] text-content-muted hover:bg-surface-hover hover:text-content"
              >
                {t("browser.clearHistory")}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Console errors pill — visible whenever the page logged errors/warnings */}
      {consoleErrorCount > 0 && (
        <button
          type="button"
          onClick={onToggleConsole}
          title={t("browser.consoleErrorCount", { n: consoleErrorCount })}
          className={cn(
            "flex h-6 shrink-0 items-center gap-1 rounded-full px-1.5 text-[10px] font-semibold tabular-nums transition-colors",
            consoleOpen
              ? "bg-red-500 text-white"
              : "bg-red-500/15 text-red-500 hover:bg-red-500/25",
          )}
        >
          <IconAlertCircle size={12} />
          <span>{consoleErrorCount > 99 ? "99+" : consoleErrorCount}</span>
        </button>
      )}

      {/* Element picker split button (toggle + mode selector) */}
      <div className="relative flex shrink-0 items-center" ref={pickRef}>
        <button
          type="button"
          onClick={onTogglePickMode}
          title={`${pickMode ? t("browser.exitPick") : t("browser.pickElement")} (${
            pickBehavior === "instant"
              ? t("browser.pickModeInstant")
              : t("browser.pickModeAnnotate")
          })`}
          aria-label={pickMode ? t("browser.exitPick") : t("browser.pickElement")}
          className={cn(
            "relative flex h-7 w-7 items-center justify-center rounded-l transition-colors",
            pickMode
              ? pickBehavior === "instant"
                ? "bg-emerald-500/20 text-emerald-500"
                : "bg-accent/20 text-accent"
              : "text-content-muted hover:bg-surface-hover hover:text-content",
          )}
        >
          <IconTarget size={16} />
          {pickBehavior === "instant" && (
            <span
              className="pointer-events-none absolute bottom-1 right-1 h-1.5 w-1.5 rounded-full bg-emerald-500 ring-1 ring-surface"
              aria-hidden="true"
            />
          )}
        </button>
        <button
          type="button"
          onClick={() => setPickModeMenuOpen(!pickMenuOpen)}
          title={t("browser.pickModeTitle")}
          aria-label={t("browser.pickModeTitle")}
          aria-expanded={pickMenuOpen}
          className={cn(
            "flex h-7 w-4 items-center justify-center rounded-r border-l border-edge/50 transition-colors",
            pickMenuOpen || pickMode
              ? pickMode && pickBehavior === "instant"
                ? "bg-emerald-500/20 text-emerald-500"
                : "bg-accent/15 text-accent"
              : "text-content-muted hover:bg-surface-hover hover:text-content",
          )}
        >
          <IconChevronDown size={11} />
        </button>

        {pickMenuOpen && (
          <div
            className={cn(
              "absolute right-0 top-full z-30 mt-1 flex w-60 flex-col gap-0.5",
              "rounded-md border border-edge bg-surface p-1 shadow-xl",
            )}
          >
            <div className="px-2 py-1 text-[10px] font-medium text-content-muted">
              {t("browser.pickModeTitle")}
            </div>
            <button
              type="button"
              onClick={() => {
                setPickModeMenuOpen(false);
                onSelectPickBehavior("annotate");
              }}
              className={cn(
                "flex w-full items-start gap-2 rounded px-2 py-1.5 text-left transition-colors",
                pickBehavior === "annotate"
                  ? "bg-accent/10 text-content"
                  : "text-content-muted hover:bg-surface-hover hover:text-content",
              )}
            >
              <IconPencil size={14} className="mt-0.5 shrink-0 text-accent" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-1 text-xs font-medium text-content">
                  <span>{t("browser.pickModeAnnotate")}</span>
                  {pickBehavior === "annotate" && <IconCheck size={13} className="shrink-0 text-accent" />}
                </div>
                <div className="mt-0.5 text-[10px] leading-snug text-content-muted">
                  {t("browser.pickModeAnnotateDesc")}
                </div>
              </div>
            </button>
            <button
              type="button"
              onClick={() => {
                setPickModeMenuOpen(false);
                onSelectPickBehavior("instant");
              }}
              className={cn(
                "flex w-full items-start gap-2 rounded px-2 py-1.5 text-left transition-colors",
                pickBehavior === "instant"
                  ? "bg-emerald-500/10 text-content"
                  : "text-content-muted hover:bg-surface-hover hover:text-content",
              )}
            >
              <IconBolt size={14} className="mt-0.5 shrink-0 text-emerald-500" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-1 text-xs font-medium text-content">
                  <span>{t("browser.pickModeInstant")}</span>
                  {pickBehavior === "instant" && (
                    <IconCheck size={13} className="shrink-0 text-emerald-500" />
                  )}
                </div>
                <div className="mt-0.5 text-[10px] leading-snug text-content-muted">
                  {t("browser.pickModeInstantDesc")}
                </div>
              </div>
            </button>
          </div>
        )}
      </div>

      {/* Device toolbar + DevTools — shown directly when toolbar has room,
          tucked into More menu when sidebar is narrow. */}
      {!narrow && (
        <>
          <ToolButton
            onClick={onToggleDeviceToolbar}
            active={deviceToolbarOpen}
            title={
              deviceToolbarOpen ? t("browser.collapseDeviceToolbar") : t("browser.deviceToolbar")
            }
          >
            <IconDeviceMobile size={16} />
          </ToolButton>
          <ToolButton onClick={onOpenDevTools} title={t("browser.devTools")}>
            <IconCode size={16} />
          </ToolButton>
        </>
      )}

      {/* Zoom indicator pill when not 100% */}
      {zoomPct !== 100 && !veryNarrow && (
        <button
          type="button"
          onClick={onZoomReset}
          title={t("browser.zoomReset")}
          className="flex h-6 shrink-0 items-center rounded bg-surface-muted px-1.5 text-[10px] font-medium tabular-nums text-content-muted hover:bg-surface-hover hover:text-content"
        >
          {zoomPct}%
        </button>
      )}

      {/* More menu */}
      <div className="relative" ref={moreRef}>
        <ToolButton
          onClick={() => setMoreMenuOpen(!moreOpen)}
          active={moreOpen}
          title={t("browser.moreMenu")}
        >
          <IconDots size={16} />
        </ToolButton>
        {moreOpen && (
          <div
            className={cn(
              "absolute right-0 top-full z-30 mt-1 flex max-h-[520px] flex-col overflow-hidden",
              "rounded-md border border-edge bg-surface shadow-xl",
            )}
            style={{ width: Math.min(302, Math.max(220, barWidth - 12)) }}
          >
            {/* Zoom strip */}
            <div className="flex shrink-0 items-center justify-between border-b border-edge px-2.5 py-1.5">
              <span className="text-xs text-content-muted">{t("browser.zoom")}</span>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={onZoomOut}
                  title={t("browser.zoomOut")}
                  className="flex h-6 w-6 items-center justify-center rounded text-content-muted hover:bg-surface-hover hover:text-content"
                >
                  <IconZoomOut size={14} />
                </button>
                <button
                  type="button"
                  onClick={onZoomReset}
                  title={t("browser.zoomReset")}
                  className="min-w-[44px] rounded px-1.5 py-0.5 text-center text-[11px] font-medium tabular-nums text-content hover:bg-surface-hover"
                >
                  {zoomPct}%
                </button>
                <button
                  type="button"
                  onClick={onZoomIn}
                  title={t("browser.zoomIn")}
                  className="flex h-6 w-6 items-center justify-center rounded text-content-muted hover:bg-surface-hover hover:text-content"
                >
                  <IconZoomIn size={14} />
                </button>
              </div>
            </div>

            {/* Quick actions */}
            <div className="shrink-0 border-b border-edge py-1">
              {narrow && (
                <MenuActionRow
                  accent={deviceToolbarOpen}
                  icon={<IconDeviceMobile size={14} />}
                  label={
                    deviceToolbarOpen
                      ? t("browser.collapseDeviceToolbar")
                      : t("browser.deviceToolbar")
                  }
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onToggleDeviceToolbar();
                  }}
                />
              )}
              <MenuActionRow
                icon={<IconSearch size={14} />}
                label={t("browser.findInPage")}
                disabled={!hasRealUrl}
                onClick={() => {
                  setMoreMenuOpen(false);
                  onOpenFind();
                }}
              />
              <MenuActionRow
                icon={<IconCode size={14} />}
                label={t("browser.devTools")}
                onClick={() => {
                  setMoreMenuOpen(false);
                  onOpenDevTools();
                }}
              />
              {onOpenSource && (
                <MenuActionRow
                  icon={<IconFileCode size={14} />}
                  label={t("browser.viewSource")}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onOpenSource();
                  }}
                />
              )}
              <MenuActionRow
                icon={<IconExternalLink size={14} />}
                label={t("browser.openInSystemBrowser")}
                disabled={!hasRealUrl}
                onClick={() => {
                  setMoreMenuOpen(false);
                  onOpenExternal();
                }}
              />
              {veryNarrow && (
                <MenuActionRow
                  icon={<IconCopy size={14} />}
                  label={t("browser.copyUrl")}
                  disabled={!hasRealUrl}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    handleCopyUrl();
                  }}
                />
              )}
              {canReopenClosedTab && (
                <MenuActionRow
                  icon={<IconArrowBackUp size={14} />}
                  label={t("browser.reopenClosedTab")}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onReopenClosedTab();
                  }}
                />
              )}
              <MenuActionRow
                accent={currentBookmarked}
                icon={<IconStar size={14} fill={currentBookmarked ? "currentColor" : "none"} />}
                label={
                  currentBookmarked ? t("browser.unbookmarkPage") : t("browser.bookmarkPage")
                }
                disabled={!hasRealUrl}
                onClick={onToggleBookmark}
              />
              {mode === "sidebar" && (
                <MenuActionRow
                  icon={<IconArrowsMaximize size={14} />}
                  label={t("browser.expandFullscreen")}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    onSwitchMode();
                  }}
                />
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              {/* Bookmarks */}
              <MenuTreeNode
                open={openNodes.has("bookmarks")}
                onToggle={() => toggleNode("bookmarks")}
                icon={<IconStar size={14} />}
                label={t("browser.bookmarks")}
                trailing={<CountPill n={bookmarks.length} />}
              >
                {bookmarks.length === 0 ? (
                  <div className="py-1.5 pl-[26px] pr-2.5 text-[11px] text-content-subtle">
                    {t("browser.bookmarkEmpty")}
                  </div>
                ) : (
                  bookmarks.map((b) => (
                    <TreeEntryRow
                      key={b.url}
                      favicon={<EntryFavicon url={b.url} />}
                      title={b.title || hostOf(b.url)}
                      subtitle={hostOf(b.url)}
                      openTitle={b.url}
                      onOpen={() => pickMenuUrl(b.url)}
                      ops={
                        <>
                          <RowOpButton
                            title={t("browser.openInNewTab")}
                            onClick={() => pickMenuUrlNewTab(b.url)}
                          >
                            <IconExternalLink size={12} />
                          </RowOpButton>
                          <RowOpButton
                            danger
                            title={t("browser.removeBookmark")}
                            onClick={() => onRemoveBookmark(b.url)}
                          >
                            <IconTrash size={12} />
                          </RowOpButton>
                        </>
                      }
                    />
                  ))
                )}
              </MenuTreeNode>

              {/* History */}
              <MenuTreeNode
                open={openNodes.has("history")}
                onToggle={() => toggleNode("history")}
                icon={<IconClock size={14} />}
                label={t("browser.history")}
                trailing={<CountPill n={history.length} />}
              >
                {history.length === 0 ? (
                  <div className="py-1.5 pl-[26px] pr-2.5 text-[11px] text-content-subtle">
                    {t("browser.historyEmpty")}
                  </div>
                ) : (
                  <>
                    {historyGroups.map((group) => (
                      <div key={group.key}>
                        <div className="pb-0.5 pl-[26px] pr-2.5 pt-1 text-[10px] uppercase tracking-wide text-content-subtle">
                          {t(group.key)}
                        </div>
                        {group.entries.map((entry) => (
                          <TreeEntryRow
                            key={entry.url}
                            favicon={<EntryFavicon url={entry.url} />}
                            title={entry.title || hostOf(entry.url)}
                            subtitle={`${hostOf(entry.url)} · ${historyTimeLabel(entry.at)}`}
                            openTitle={entry.url}
                            onOpen={() => pickMenuUrl(entry.url)}
                            ops={
                              <RowOpButton
                                danger
                                title={t("browser.removeHistoryEntry")}
                                onClick={() => onRemoveHistoryEntry(entry.url)}
                              >
                                <IconTrash size={12} />
                              </RowOpButton>
                            }
                          />
                        ))}
                      </div>
                    ))}
                    <div className="pl-[26px] pr-2.5 pt-0.5">
                      <button
                        type="button"
                        onClick={onClearHistory}
                        className="rounded px-1.5 py-0.5 text-[11px] text-content-muted transition-colors hover:bg-surface-hover hover:text-danger"
                      >
                        {t("browser.clearHistory")}
                      </button>
                    </div>
                  </>
                )}
              </MenuTreeNode>

              {/* Downloads */}
              {downloads.length > 0 && (
                <MenuTreeNode
                  open={openNodes.has("downloads")}
                  onToggle={() => toggleNode("downloads")}
                  icon={<IconDownload size={14} />}
                  label={t("browser.downloads")}
                  trailing={
                    activeDownloadCount > 0 ? (
                      <span className="flex shrink-0 items-center gap-1 text-[10px] text-amber-500">
                        <IconLoader2 size={10} className="animate-spin" />
                        {t("browser.downloadActive", { n: activeDownloadCount })}
                      </span>
                    ) : (
                      <CountPill n={downloads.length} />
                    )
                  }
                >
                  {downloads.map((d) => {
                    const hasTotal = d.totalBytes > 0;
                    const pct = hasTotal
                      ? Math.min(100, Math.round((d.receivedBytes / d.totalBytes) * 100))
                      : 100;
                    const subtitle =
                      d.state === "progressing"
                        ? `${downloadStateLabels[d.state]} · ${formatBytes(d.receivedBytes)}${
                            hasTotal ? ` / ${formatBytes(d.totalBytes)}` : ""
                          }`
                        : `${downloadStateLabels[d.state]}${
                            d.receivedBytes > 0 ? ` · ${formatBytes(d.receivedBytes)}` : ""
                          }`;
                    return (
                      <TreeEntryRow
                        key={d.downloadId}
                        favicon={<DownloadExtBadge filename={d.filename} />}
                        title={d.filename}
                        subtitle={subtitle}
                        openTitle={d.path}
                        onOpen={() => {
                          if (d.state !== "completed") return;
                          setMoreMenuOpen(false);
                          onDownloadOpen(d.downloadId);
                        }}
                        extra={
                          d.state === "progressing" ? (
                            <div className="mt-1 h-0.5 overflow-hidden rounded-full bg-surface-muted">
                              <div
                                className={cn(
                                  "h-full rounded-full bg-amber-500",
                                  !hasTotal && "animate-pulse",
                                )}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          ) : undefined
                        }
                        ops={
                          d.state === "completed" ? (
                            <RowOpButton
                              title={t("browser.downloadRevealFolder")}
                              onClick={() => onDownloadReveal(d.downloadId)}
                            >
                              <IconFolderOpen size={12} />
                            </RowOpButton>
                          ) : undefined
                        }
                      />
                    );
                  })}
                </MenuTreeNode>
              )}

              {/* Privacy & cache */}
              <MenuTreeNode
                open={openNodes.has("privacy")}
                onToggle={() => toggleNode("privacy")}
                icon={<IconShieldLock size={14} />}
                label={t("browser.privacy")}
              >
                <div className="pl-[14px]">
                  <MenuActionRow
                    icon={<IconTrash size={13} />}
                    label={t("browser.clearCache")}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onClearCache();
                    }}
                  />
                  <MenuActionRow
                    icon={<IconShieldLock size={13} />}
                    label={t("browser.clearCookies")}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setClearCookiesConfirmOpen(true);
                    }}
                  />
                </div>
              </MenuTreeNode>
            </div>
          </div>
        )}
      </div>

      {/* Proper themed ConfirmDialog replacing native window.confirm() */}
      <ConfirmDialog
        open={clearCookiesConfirmOpen}
        title={t("browser.clearCookiesTitle")}
        description={t("browser.clearCookiesConfirm")}
        confirmText={t("browser.clearCookiesConfirmBtn")}
        danger
        onOpenChange={(open) => {
          if (!open) setClearCookiesConfirmOpen(false);
        }}
        onConfirm={() => {
          setClearCookiesConfirmOpen(false);
          onClearCookies();
        }}
      />
    </div>
  );
}
