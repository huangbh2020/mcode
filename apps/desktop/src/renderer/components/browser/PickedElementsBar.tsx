import { useEffect, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import {
  IconX,
  IconTrash,
  IconCode,
  IconArrowRight,
  IconChevronDown,
  IconMessage,
  IconPencil,
  IconCheck,
} from "@renderer/lib/icons.js";
import type { BrowserElementAnnotation } from "@renderer/lib/browserAnnotations.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

/**
 * Staged browser-element annotation bar — rendered at the bottom of the
 * browser panel (outside `stageRef`, so the native WebContentsView shrinks
 * cleanly above it) in both sidebar and overlay modes.
 *
 * Works hand-in-hand with the in-page floating popover & `#1/#2` pin markers:
 * - Compact summary strip by default with clickable `#1`, `#2` chips (clicking
 *   a chip scrolls to & opens that element's in-page popover when in pick mode).
 * - Expandable via the chevron to review or edit all staged annotations inline.
 * - "添加到聊天框" sends the entire batch as one structured tag.
 */
export interface PickedElementsBarProps {
  items: BrowserElementAnnotation[];
  activeId: string | null;
  isOverlay?: boolean;
  pickMode?: boolean;
  onSelect: (id: string | null) => void;
  onFocusOnPage: (id: string) => void;
  onUpdateComment: (id: string, comment: string) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  /** Flush all staged element annotations to the composer. */
  onAdd: () => void;
}

export function PickedElementsBar({
  items,
  activeId,
  isOverlay,
  pickMode,
  onSelect,
  onFocusOnPage,
  onUpdateComment,
  onRemove,
  onClear,
  onAdd,
}: PickedElementsBarProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const activeTextareaRef = useRef<HTMLTextAreaElement>(null);

  // If an item is opened for inline editing inside the bar, ensure expanded.
  useEffect(() => {
    if (activeId) {
      setExpanded(true);
    }
  }, [activeId]);

  // Focus the active item's textarea when activeId changes and list is expanded.
  useEffect(() => {
    if (!activeId || !expanded) return;
    const raf = requestAnimationFrame(() => {
      const el = activeTextareaRef.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [activeId, expanded]);

  if (items.length === 0) return null;

  const annotatedCount = items.filter((item) => item.comment.trim().length > 0).length;

  return (
    <div className="flex shrink-0 flex-col border-t border-edge bg-surface-muted/95">
      {/* Compact header + quick-jump #1/#2 chips */}
      <div className="flex h-10 shrink-0 items-center gap-2 px-2.5">
        <button
          type="button"
          onClick={() => setExpanded((e) => !e)}
          title={expanded ? t("browser.collapsePickedList") : t("browser.expandPickedList")}
          className="flex shrink-0 items-center gap-1.5 text-left text-[11px] font-medium text-content transition-colors hover:text-accent"
        >
          <IconChevronDown
            size={12}
            className={cn(
              "shrink-0 text-content-muted transition-transform",
              !expanded && "-rotate-90",
            )}
          />
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500" />
          <span>{t("browser.pickedCount", { n: items.length })}</span>
          {annotatedCount > 0 && (
            <span className="rounded-full bg-amber-500/15 px-1.5 py-0.2 text-[10px] font-medium text-amber-600 dark:text-amber-400">
              {t("browser.annotatedCount", { n: annotatedCount })}
            </span>
          )}
        </button>

        {/* Horizontal scrollable #1/#2 chips when collapsed */}
        <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
          {!expanded &&
            items.map((item, idx) => {
              const trimmed = item.comment.trim();
              const label = item.element.preview || item.element.selector;
              return (
                <span
                  key={item.id}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-content"
                  title={`${item.element.selector}${trimmed ? `\n${trimmed}` : ""}`}
                >
                  <button
                    type="button"
                    onClick={() => onFocusOnPage(item.id)}
                    className="flex items-center gap-1 hover:text-accent"
                  >
                    <span className="font-mono text-[10px] font-bold text-amber-600 dark:text-amber-400">
                      #{idx + 1}
                    </span>
                    <span className="max-w-[120px] truncate">
                      {trimmed || label}
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={t("common.remove")}
                    onClick={() => onRemove(item.id)}
                    className="ml-0.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded text-content-subtle transition-colors hover:bg-danger/15 hover:text-danger"
                  >
                    <IconX size={10} />
                  </button>
                </span>
              );
            })}
        </div>

        <button
          type="button"
          onClick={onClear}
          title={t("browser.clearPickedHint")}
          className="flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-[11px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconTrash size={12} />
          <span>{t("browser.clear")}</span>
        </button>
        <button
          type="button"
          onClick={onAdd}
          title={isOverlay ? t("browser.addAndReturn") : t("browser.addToChat")}
          className={cn(
            "flex shrink-0 items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
            "bg-accent text-white hover:bg-accent/90",
          )}
        >
          <span>{t("browser.addToChat")}</span>
          <IconArrowRight size={12} />
        </button>
      </div>

      {/* Expandable full list for reviewing/editing inline */}
      {expanded && (
        <div className="max-h-52 space-y-1.5 overflow-y-auto border-t border-edge/70 bg-surface/70 p-2">
          {items.map((item, idx) => {
            const isActive = item.id === activeId;
            const hasComment = item.comment.trim().length > 0;
            const label = item.element.preview || item.element.selector;
            const fullTitle = `${item.element.selector}\n${item.element.url}`;

            return (
              <div
                key={item.id}
                className={cn(
                  "rounded-lg border px-2.5 py-1.5 transition-colors",
                  isActive
                    ? "border-amber-500/50 bg-amber-500/5 shadow-2xs"
                    : "border-edge/70 bg-surface hover:border-edge",
                )}
              >
                <div className="flex items-center gap-1.5">
                  <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.2 font-mono text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                    #{idx + 1}
                  </span>
                  <IconCode size={11} className="shrink-0 text-amber-500 opacity-85" />
                  <button
                    type="button"
                    onClick={() =>
                      pickMode ? onFocusOnPage(item.id) : onSelect(isActive ? null : item.id)
                    }
                    title={fullTitle}
                    className="min-w-0 flex-1 truncate text-left font-mono text-[11px] font-medium text-content hover:text-accent"
                  >
                    {label}
                  </button>
                  {!isActive && (
                    <button
                      type="button"
                      onClick={() => onSelect(item.id)}
                      title={t("browser.editAnnotation")}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
                    >
                      <IconPencil size={11} />
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label={t("common.remove")}
                    onClick={() => onRemove(item.id)}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-danger/10 hover:text-danger"
                  >
                    <IconX size={11} />
                  </button>
                </div>

                {isActive ? (
                  <div className="mt-1.5">
                    <textarea
                      ref={activeTextareaRef}
                      rows={2}
                      value={item.comment}
                      onChange={(e) => onUpdateComment(item.id, e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                          e.preventDefault();
                          onSelect(null);
                        } else if (e.key === "Escape") {
                          e.preventDefault();
                          e.stopPropagation();
                          onSelect(null);
                        }
                      }}
                      placeholder={t("browser.annotationPlaceholder")}
                      className="w-full resize-none rounded-md border border-edge bg-surface-input px-2 py-1.5 text-[11px] leading-snug text-content placeholder:text-content-subtle focus:border-accent focus:outline-none"
                    />
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="truncate text-[10px] text-content-subtle">
                        {t("browser.annotationEditHint")}
                      </span>
                      <button
                        type="button"
                        onClick={() => onSelect(null)}
                        className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 text-[10px] font-medium text-accent transition-colors hover:bg-accent/10"
                      >
                        <IconCheck size={11} />
                        <span>{t("browser.annotationDone")}</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => (pickMode ? onFocusOnPage(item.id) : onSelect(item.id))}
                    className="mt-1 flex w-full items-start gap-1.5 text-left"
                  >
                    <IconMessage
                      size={11}
                      className={cn(
                        "mt-0.5 shrink-0",
                        hasComment ? "text-amber-500" : "text-content-subtle opacity-70",
                      )}
                    />
                    {hasComment ? (
                      <span className="line-clamp-2 flex-1 break-words text-[11px] leading-snug text-content-muted">
                        {item.comment}
                      </span>
                    ) : (
                      <span className="text-[11px] text-content-subtle hover:text-accent">
                        {t("browser.addAnnotationPrompt")}
                      </span>
                    )}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
