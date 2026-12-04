import { useEffect, useRef } from "react";
import { cn } from "@renderer/lib/cn.js";
import { IconArrowUp, IconArrowDown, IconX } from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

export interface BrowserFindBarProps {
  query: string;
  matchCase: boolean;
  activeMatch: number;
  totalMatches: number;
  onQueryChange: (q: string) => void;
  onToggleMatchCase: () => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

/** Compact in-page search strip docked between the toolbar and stageRef so
 *  the OS-level WebContentsView shrinks cleanly below it and never covers it. */
export function BrowserFindBar({
  query,
  matchCase,
  activeMatch,
  totalMatches,
  onQueryChange,
  onToggleMatchCase,
  onPrev,
  onNext,
  onClose,
}: BrowserFindBarProps) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const hasQuery = query.length > 0;
  const countLabel = !hasQuery
    ? ""
    : totalMatches > 0
      ? `${activeMatch}/${totalMatches}`
      : t("browser.findNoMatches");

  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-edge bg-surface-muted/70 px-2">
      <input
        ref={inputRef}
        type="text"
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) onPrev();
            else onNext();
          }
        }}
        placeholder={t("browser.findPlaceholder")}
        spellCheck={false}
        className="h-6 min-w-0 flex-1 rounded border border-edge bg-surface px-2 text-xs text-content placeholder:text-content-subtle focus:border-accent focus:outline-none"
      />
      {countLabel && (
        <span
          className={cn(
            "shrink-0 text-[11px] tabular-nums",
            totalMatches === 0 ? "text-danger" : "text-content-muted",
          )}
        >
          {countLabel}
        </span>
      )}
      <button
        type="button"
        onClick={onToggleMatchCase}
        title={t("browser.findMatchCase")}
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
        disabled={!hasQuery}
        title={t("browser.findPrev")}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-40"
      >
        <IconArrowUp size={13} />
      </button>
      <button
        type="button"
        onClick={onNext}
        disabled={!hasQuery}
        title={t("browser.findNext")}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-40"
      >
        <IconArrowDown size={13} />
      </button>
      <button
        type="button"
        onClick={onClose}
        title={t("common.close")}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
      >
        <IconX size={13} />
      </button>
    </div>
  );
}
