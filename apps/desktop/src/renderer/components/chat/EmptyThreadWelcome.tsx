/**
 * Empty-thread welcome — shown in the upper stage above the bottom-docked
 * composer on a fresh thread.
 *
 * Layout:
 *  - Header: project greeting + today's cross-session usage summary.
 *
 * Desktop-only IPCs (`usage.stats`) are guarded by `isElectron` so the
 * web/mobile shell degrades cleanly without throwing.
 */
import { useEffect, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { fmtTokens } from "@renderer/lib/contextWindow.js";
import type { UsageSummaryStat } from "@contracts/ipc";

export interface EmptyThreadWelcomeProps {
  /** Project display name; empty string degrades the title to the plain
   *  "start a new chat" wording. */
  projectName: string;
}

export function EmptyThreadWelcome({ projectName }: EmptyThreadWelcomeProps) {
  const { t } = useI18n();
  // Today's cross-session usage summary; null until the RPC resolves (or
  // forever when it failed — the hint line simply stays hidden).
  const [today, setToday] = useState<UsageSummaryStat | null>(null);

  useEffect(() => {
    if (!isElectron) return;
    let alive = true;
    api.usage
      .stats({ preset: "today" })
      .then((res) => {
        if (alive) setToday(res.summary);
      })
      .catch(() => {
        // Optional chrome — ignore stats failures silently.
      });
    return () => {
      alive = false;
    };
  }, []);

  return (
    <div className="flex w-full max-w-md animate-[home-fade-up_160ms_ease-out] flex-col items-center">
      {/* Title & today's usage */}
      <div className="flex flex-col items-center gap-1.5 text-center">
        <h2 className="text-2xl font-semibold tracking-tight text-content">
          {projectName
            ? t("chatStream.welcome.withProject", { name: projectName })
            : t("chatStream.welcome.title")}
        </h2>
        {today && today.turns > 0 && (
          <p className="text-xs text-content-subtle">
            {t("chatStream.welcome.todayUsage", {
              turns: today.turns,
              tokens: fmtTokens(today.totalTokens),
            })}
          </p>
        )}
      </div>
    </div>
  );
}
