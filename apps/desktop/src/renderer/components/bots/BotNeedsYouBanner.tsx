/**
 * BotNeedsYouBanner — compact sticky action bar mounted immediately BELOW
 * the 40px `BotContactHeader` (outside the scrollable message list) so
 * pending `needs-you` work items never scroll away and never bloat the header.
 */
import { memo, useMemo, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import {
  IconAlertCircle,
  IconChevronLeft,
  IconChevronRight,
  IconX,
} from "@renderer/lib/icons.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { EMPTY_NEEDS_YOU_SUMMARIES, useBotStore } from "@renderer/stores/botStore.js";

export const BotNeedsYouBanner = memo(function BotNeedsYouBanner({
  botId,
}: {
  botId: string;
}) {
  const { t } = useI18n();
  const summaries = useBotStore((s) => s.needsYouSummariesByBot[botId] ?? EMPTY_NEEDS_YOU_SUMMARIES);
  const dismissed = useBotStore((s) => s.dismissedNeedsYouBannerIds);
  const openBotNeedsYou = useBotStore((s) => s.openBotNeedsYou);
  const dismissNeedsYouBanner = useBotStore((s) => s.dismissNeedsYouBanner);

  const visible = useMemo(
    () => summaries.filter((item) => !dismissed[`${botId}:${item.id}`]),
    [summaries, dismissed, botId],
  );
  const [cursor, setCursor] = useState(0);

  if (visible.length === 0) return null;

  const safeIndex = cursor < visible.length ? cursor : 0;
  const current = visible[safeIndex]!;

  return (
    <div
      role="status"
      className="flex h-[34px] shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/[0.07] px-3 text-[11.5px]"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <IconAlertCircle size={13.5} className="shrink-0 text-amber-500" />
        <span className="shrink-0 font-semibold text-amber-500">
          {t("bots.needsYou.bannerLabel")}
        </span>
        {visible.length > 1 && (
          <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-amber-500/15 px-1 py-0.5 text-[10px] font-semibold tabular-nums leading-none text-amber-500">
            <button
              type="button"
              onClick={() => setCursor((safeIndex - 1 + visible.length) % visible.length)}
              className="flex h-3.5 w-3.5 items-center justify-center rounded-full hover:bg-amber-500/25"
              title={t("bots.needsYou.bannerPrev")}
              aria-label={t("bots.needsYou.bannerPrev")}
            >
              <IconChevronLeft size={10} />
            </button>
            <span className="px-0.5">
              {safeIndex + 1}/{visible.length}
            </span>
            <button
              type="button"
              onClick={() => setCursor((safeIndex + 1) % visible.length)}
              className="flex h-3.5 w-3.5 items-center justify-center rounded-full hover:bg-amber-500/25"
              title={t("bots.needsYou.bannerNext")}
              aria-label={t("bots.needsYou.bannerNext")}
            >
              <IconChevronRight size={10} />
            </button>
          </span>
        )}
        <span className="shrink-0 font-mono text-[10.5px] text-amber-500/90">
          #{current.number}
        </span>
        <span
          className={cn(
            "min-w-0 truncate font-medium text-content",
            current.firstQuestion ? "max-w-[42%]" : "flex-1",
          )}
          title={current.title}
        >
          {current.title}
        </span>
        {current.firstQuestion && (
          <span
            className="min-w-0 flex-1 truncate text-content-muted"
            title={current.firstQuestion}
          >
            · {current.firstQuestion}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => void openBotNeedsYou(botId, current.id)}
          className="inline-flex h-[22px] items-center rounded-md bg-amber-500 px-2.5 text-[11px] font-semibold text-white transition-colors hover:bg-amber-600 dark:text-zinc-950"
        >
          {t("bots.needsYou.bannerAction")}
        </button>
        <button
          type="button"
          onClick={() => dismissNeedsYouBanner(botId, current.id)}
          className="flex h-[22px] w-[22px] items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-amber-500/15 hover:text-content"
          title={t("bots.needsYou.bannerDismiss")}
          aria-label={t("bots.needsYou.bannerDismiss")}
        >
          <IconX size={12.5} />
        </button>
      </div>
    </div>
  );
});
