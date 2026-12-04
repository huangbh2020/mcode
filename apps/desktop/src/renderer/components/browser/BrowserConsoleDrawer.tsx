import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertCircle,
  IconAlertTriangle,
  IconSend2,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";
import type { BrowserConsoleLogEntry } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

export interface BrowserConsoleDrawerProps {
  entries: BrowserConsoleLogEntry[];
  onClear: () => void;
  onSendToAi: () => void;
  onClose: () => void;
}

/** Docked bottom console-errors drawer rendered as a layout sibling below
 *  stageRef so the native WebContentsView shrinks cleanly above it. Allows
 *  developers to inspect page errors/warnings and send them straight to the
 *  AI chat composer for debugging. */
export function BrowserConsoleDrawer({
  entries,
  onClear,
  onSendToAi,
  onClose,
}: BrowserConsoleDrawerProps) {
  const { t } = useI18n();
  return (
    <div className="flex h-44 shrink-0 flex-col border-t border-edge bg-surface">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-edge bg-surface-muted/60 px-2.5">
        <span className="text-[11px] font-medium text-content">
          {t("browser.consoleErrors")}
        </span>
        <span className="rounded-full bg-surface-muted px-1.5 text-[10px] tabular-nums text-content-subtle">
          {entries.length}
        </span>
        <div className="flex-1" />
        {entries.length > 0 && (
          <>
            <button
              type="button"
              onClick={onSendToAi}
              className="flex items-center gap-1 rounded bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent/25"
            >
              <IconSend2 size={12} />
              <span>{t("browser.consoleSendToAi")}</span>
            </button>
            <button
              type="button"
              onClick={onClear}
              title={t("browser.consoleClear")}
              className="flex h-6 w-6 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            >
              <IconTrash size={12} />
            </button>
          </>
        )}
        <button
          type="button"
          onClick={onClose}
          title={t("common.close")}
          className="flex h-6 w-6 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
        >
          <IconX size={13} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto divide-y divide-edge/50 font-mono text-[11px]">
        {entries.length === 0 ? (
          <div className="flex h-full items-center justify-center font-sans text-xs text-content-subtle">
            {t("browser.consoleEmpty")}
          </div>
        ) : (
          entries.map((entry) => (
            <div
              key={entry.id}
              className={cn(
                "flex items-start gap-2 px-2.5 py-1.5",
                entry.level === "error"
                  ? "bg-red-500/5 text-red-500 dark:text-red-400"
                  : "bg-amber-500/5 text-amber-600 dark:text-amber-400",
              )}
            >
              {entry.level === "error" ? (
                <IconAlertCircle size={13} className="mt-0.5 shrink-0" />
              ) : (
                <IconAlertTriangle size={13} className="mt-0.5 shrink-0" />
              )}
              <div className="min-w-0 flex-1 break-all">
                <div className="leading-snug">{entry.message}</div>
                {entry.sourceId && (
                  <div className="mt-0.5 truncate text-[10px] opacity-70">
                    {entry.sourceId}
                    {entry.line ? `:${entry.line}` : ""}
                  </div>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
