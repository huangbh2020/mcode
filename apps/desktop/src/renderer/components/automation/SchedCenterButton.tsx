/**
 * SchedCenterButton — compact footer icon trigger for the left sidebar's
 * bottom rail (next to 设置 / 归档 / 主题 / 连接手机). Opens the global
 * 「定时任务中心」overlay and shows a pulsing accent dot when any task is
 * currently running or waiting for approval.
 */
import { useMemo } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconClock } from "@renderer/lib/icons.js";
import { isInFlightAutomation } from "./automationFormat.js";

export function SchedCenterButton() {
  const { t } = useI18n();
  const automations = useSessionStore((s) => s.automations);
  const schedPageOpen = useSessionStore((s) => s.schedPageOpen);
  const setSchedPageOpen = useSessionStore((s) => s.setSchedPageOpen);

  const runningCount = useMemo(
    () => automations.filter(isInFlightAutomation).length,
    [automations],
  );

  const title =
    runningCount > 0
      ? `${t("automation.centerTitle")} (${t("automation.inFlightBadge", { n: runningCount })})`
      : t("automation.centerTitle");

  return (
    <button
      type="button"
      onClick={() => setSchedPageOpen(true)}
      className={cn(
        "relative flex h-7 w-7 shrink-0 items-center justify-center rounded transition-colors",
        schedPageOpen
          ? "bg-accent/15 text-accent"
          : "text-content-muted hover:bg-surface-hover hover:text-content",
      )}
      title={title}
      aria-label={title}
    >
      <IconClock size={14} />
      {runningCount > 0 && (
        <span className="absolute right-1 top-1 h-1.5 w-1.5 animate-pulse rounded-full bg-accent ring-2 ring-surface" />
      )}
    </button>
  );
}
