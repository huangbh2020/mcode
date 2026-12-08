import { useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { formatRelativeTime, formatFullTime } from "@renderer/lib/time.js";
import {
  IconChevronDown,
  IconChevronRight,
  IconCircleCheck,
  IconCircleXFilled,
  IconList,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { OP_LABEL_KEYS, type GitOpLogEntry } from "./types.js";

/**
 * Collapsible operation log shown at the bottom of a repo card. Lists the most
 * recent pull/push/commit/checkout/etc. operations (newest first), each as one
 * line with a status icon, op label, and relative time. Failed entries expand
 * on click to reveal the full error message.
 */
export function OperationLog({
  logs,
  onClear,
}: {
  logs: GitOpLogEntry[];
  onClear: () => void;
}) {
  const { t } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  return (
    <div className="border-t border-edge">
      <div className="flex items-center gap-1 px-2.5 py-1">
        <button
          type="button"
          onClick={() => setCollapsed((v) => !v)}
          className="flex items-center gap-1 [font-size:var(--rp-fs-xxs)] font-medium uppercase tracking-wide text-content-subtle transition-colors hover:text-content-muted"
        >
          {collapsed ? <IconChevronRight size={10} /> : <IconChevronDown size={10} />}
          <IconList size={11} />
          {t("ide.git.opLog", { n: logs.length })}
        </button>
        <button
          type="button"
          onClick={onClear}
          title={t("ide.git.clearLog")}
          className="ml-auto flex h-5 w-5 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content-muted"
        >
          <IconX size={12} />
        </button>
      </div>
      {!collapsed && (
        <div className="max-h-[160px] overflow-y-auto px-2.5 pb-1.5">
          {logs.map((entry) => {
            const isFailure = entry.status === "failure";
            const expanded = expandedId === entry.id;
            const hasMessage = isFailure && !!entry.message;
            return (
              <div key={entry.id} className="border-b border-edge/50 last:border-b-0">
                <button
                  type="button"
                  disabled={!hasMessage}
                  onClick={() => setExpandedId(expanded ? null : entry.id)}
                  className={cn(
                    "flex w-full items-center gap-1.5 py-1 text-left [font-size:var(--right-panel-font-size)]",
                    hasMessage ? "cursor-pointer" : "cursor-default",
                  )}
                >
                  {isFailure ? (
                    <IconCircleXFilled size={11} className="shrink-0 text-danger" />
                  ) : (
                    <IconCircleCheck size={11} className="shrink-0 text-accent" />
                  )}
                  <span className={cn("shrink-0", isFailure ? "text-danger" : "text-content-muted")}>
                    {t(OP_LABEL_KEYS[entry.op])}
                  </span>
                  <span
                    className="ml-auto shrink-0 [font-size:var(--rp-fs-xxs)] text-content-subtle"
                    title={formatFullTime(entry.timestamp)}
                  >
                    {formatRelativeTime(entry.timestamp)}
                  </span>
                </button>
                {expanded && hasMessage && (
                  <div className="break-words whitespace-pre-wrap pb-1.5 pl-5 [font-size:var(--rp-fs-xxs)] leading-relaxed text-danger">
                    {entry.message}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
