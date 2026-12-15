import { useEffect, useRef } from "react";
import { cn } from "@renderer/lib/cn.js";
import { IconArrowDown, IconArrowUp, IconSearch, IconX } from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

export interface MarkdownFindBarProps {
  query: string;
  matchCase: boolean;
  /** 1-based index of the active match (0 when no matches). */
  activeMatch: number;
  totalMatches: number;
  capped?: boolean;
  /** Bumped whenever Ctrl+F / button requests focus on the search input. */
  focusNonce: number;
  onQueryChange: (q: string) => void;
  onToggleMatchCase: () => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

/** Compact docked search strip for Markdown documents (WYSIWYG & Plan read mode). */
export function MarkdownFindBar({
  query,
  matchCase,
  activeMatch,
  totalMatches,
  capped = false,
  focusNonce,
  onQueryChange,
  onToggleMatchCase,
  onPrev,
  onNext,
  onClose,
}: MarkdownFindBarProps) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [focusNonce]);

  const hasQuery = query.length > 0;
  const totalLabel = capped ? `${totalMatches}+` : String(totalMatches);
  const countLabel = !hasQuery
    ? ""
    : totalMatches > 0
      ? `${activeMatch}/${totalLabel}`
      : t("ide.mdWysiwyg.searchNoMatches");

  return (
    <div
      data-md-find-bar="true"
      className="flex h-9 shrink-0 items-center justify-end gap-1.5 border-b border-edge-panel bg-surface-muted/45 px-3"
    >
      <div className="flex w-full max-w-[440px] items-center gap-1">
        <div className="flex h-6 min-w-0 flex-1 items-center gap-1.5 rounded border border-edge bg-surface px-2 focus-within:border-accent">
          <IconSearch size={12} className="shrink-0 text-content-subtle" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                onClose();
              } else if (e.key === "Enter" || e.key === "F3") {
                e.preventDefault();
                e.stopPropagation();
                if (e.shiftKey) onPrev();
                else onNext();
              }
            }}
            placeholder={t("ide.mdWysiwyg.searchPlaceholder")}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-xs text-content placeholder:text-content-subtle focus:outline-none"
          />
          {countLabel && (
            <span
              className={cn(
                "shrink-0 text-[11px] tabular-nums select-none",
                totalMatches === 0 ? "text-danger" : "text-content-muted",
              )}
            >
              {countLabel}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onToggleMatchCase}
          aria-pressed={matchCase}
          title={t("ide.mdWysiwyg.searchMatchCase")}
          className={cn(
            "flex h-6 shrink-0 items-center justify-center rounded px-1.5 font-mono text-[11px] font-medium transition-colors",
            matchCase
              ? "bg-accent/20 text-accent"
              : "text-content-muted hover:bg-surface-hover hover:text-content",
          )}
        >
          Aa
        </button>
        <button
          type="button"
          onClick={onPrev}
          disabled={!hasQuery || totalMatches === 0}
          title={t("ide.mdWysiwyg.searchPrev")}
          aria-label={t("ide.mdWysiwyg.searchPrev")}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-40"
        >
          <IconArrowUp size={13} />
        </button>
        <button
          type="button"
          onClick={onNext}
          disabled={!hasQuery || totalMatches === 0}
          title={t("ide.mdWysiwyg.searchNext")}
          aria-label={t("ide.mdWysiwyg.searchNext")}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-40"
        >
          <IconArrowDown size={13} />
        </button>
        <button
          type="button"
          onClick={onClose}
          title={t("common.close")}
          aria-label={t("common.close")}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconX size={13} />
        </button>
      </div>
    </div>
  );
}
