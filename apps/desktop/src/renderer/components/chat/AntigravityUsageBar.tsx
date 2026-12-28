/**
 * Compact Antigravity quota bar rendered directly below the composer card when
 * the active session uses `antigravity-acp`.
 *
 * Shows the active model group's 5-hour and weekly remaining quota inline with
 * mini progress bars, and opens an upward portal popover on click to inspect
 * every model group (Gemini Models / Claude and GPT models) and reset timers.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AntigravityUsageBucket, AntigravityUsageGroup, AntigravityUsageResult } from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconChevronDown, IconChevronUp, IconRefresh } from "@renderer/lib/icons.js";
import { useAntigravityUsageStore } from "@renderer/stores/antigravityUsageStore.js";
import {
  resolveSessionAntigravityAccountId,
  useSessionStore,
} from "@renderer/stores/sessionStore.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";

function quotaBarColor(remainingPct: number): string {
  if (remainingPct < 10) return "bg-danger";
  if (remainingPct <= 30) return "bg-warning";
  return "bg-emerald-500";
}

function quotaTextColor(remainingPct: number): string {
  if (remainingPct < 10) return "text-danger";
  if (remainingPct <= 30) return "text-warning";
  return "text-content-muted";
}

function pickPrimaryGroup(
  groups: AntigravityUsageGroup[],
  activeModel: string | undefined,
): AntigravityUsageGroup | null {
  if (groups.length === 0) return null;
  const model = (activeModel ?? "").toLowerCase();
  if (model.includes("claude") || model.includes("gpt")) {
    const thirdParty = groups.find((g) => /claude|gpt/i.test(g.name));
    if (thirdParty) return thirdParty;
  }
  const gemini = groups.find((g) => /gemini/i.test(g.name));
  return gemini ?? groups[0] ?? null;
}

function formatResetCountdown(resetsAt: number | null, locale: string): string | null {
  if (resetsAt == null) return null;
  const diffMs = resetsAt - Date.now();
  if (diffMs <= 60_000) return "";
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;
  if (locale === "zh") {
    if (days > 0) return hours > 0 ? `${days}天${hours}小时` : `${days}天`;
    if (hours > 0) return mins > 0 ? `${hours}小时${mins}分` : `${hours}小时`;
    return `${mins}分钟`;
  }
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${mins}m`;
}

function windowShortLabel(
  bucket: AntigravityUsageBucket,
  t: ReturnType<typeof useI18n>["t"],
): string {
  if (bucket.window === "5h") return t("chat.agyUsage.window5h");
  if (bucket.window === "weekly") return t("chat.agyUsage.windowWeekly");
  return bucket.window;
}

function UsagePopover({
  usage,
  accountLabel,
  anchorRect,
  onClose,
}: {
  usage: AntigravityUsageResult;
  accountLabel?: string;
  anchorRect: DOMRect;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
  } | null>(null);
  useSuppressBrowserView(true);

  useLayoutEffect(() => {
    const recompute = () => {
      const el = panelRef.current;
      if (!el) return;
      const vv = window.visualViewport;
      const vvTop = vv?.offsetTop ?? 0;
      const vvLeft = vv?.offsetLeft ?? 0;
      const vvWidth = vv?.width ?? window.innerWidth;
      const vvHeight = vv?.height ?? window.innerHeight;
      const rect = el.getBoundingClientRect();
      const margin = 8;
      const left = Math.max(
        vvLeft + margin,
        Math.min(anchorRect.left, vvLeft + vvWidth - rect.width - margin),
      );
      const availAbove = Math.max(0, anchorRect.top - 6 - (vvTop + margin));
      const availBelow = Math.max(0, vvTop + vvHeight - margin - (anchorRect.bottom + 6));
      const placeAbove = rect.height <= availAbove || availAbove >= availBelow;
      const maxHeight = Math.max(96, placeAbove ? availAbove : availBelow);
      setPos(
        placeAbove
          ? {
              left,
              bottom: Math.max(margin, window.innerHeight - anchorRect.top + 6),
              maxHeight,
            }
          : {
              left,
              top: Math.max(vvTop + margin, anchorRect.bottom + 6),
              maxHeight,
            },
      );
    };
    recompute();
    window.addEventListener("resize", recompute);
    window.visualViewport?.addEventListener("resize", recompute);
    return () => {
      window.removeEventListener("resize", recompute);
      window.visualViewport?.removeEventListener("resize", recompute);
    };
  }, [anchorRect]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <>
      <div className="fixed inset-0 z-40" onMouseDown={onClose} />
      <div
        ref={panelRef}
        style={
          pos
            ? {
                left: `${pos.left}px`,
                ...(pos.top !== undefined ? { top: `${pos.top}px` } : {}),
                ...(pos.bottom !== undefined ? { bottom: `${pos.bottom}px` } : {}),
                maxHeight: `${pos.maxHeight}px`,
              }
            : { left: `${anchorRect.left}px`, top: `${anchorRect.top}px`, visibility: "hidden" }
        }
        className="fixed z-50 flex w-[320px] max-w-[calc(100vw-16px)] flex-col overflow-hidden rounded-xl border border-edge bg-surface p-3 shadow-2xl"
      >
        <div className="mb-2 flex shrink-0 items-center justify-between gap-2">
          <span className="truncate text-xs font-medium text-content">
            {t("chat.agyUsage.title")}
            {accountLabel ? (
              <span className="ml-1.5 font-normal text-content-subtle">· {accountLabel}</span>
            ) : null}
          </span>
          <span className="shrink-0 text-[11px] text-content-subtle">
            {new Date(usage.fetchedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
          </span>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain">
          {usage.groups.map((group) => (
            <div key={group.name} className="space-y-1.5">
              <div className="text-[11px] font-medium text-content-muted">{group.name}</div>
              {group.buckets.map((bucket) => {
                const countdown = formatResetCountdown(bucket.resetsAt, locale);
                return (
                  <div key={bucket.id} className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-content-subtle">
                        {windowShortLabel(bucket, t)} · {t("chat.agyUsage.remaining", { pct: bucket.remainingPercent })}
                      </span>
                      {countdown !== null && (
                        <span className="text-[10px] text-content-subtle">
                          {countdown === ""
                            ? t("chat.agyUsage.resetSoon")
                            : t("chat.agyUsage.resetsIn", { time: countdown })}
                        </span>
                      )}
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-muted">
                      <div
                        className={cn("h-full rounded-full transition-all", quotaBarColor(bucket.remainingPercent))}
                        style={{ width: `${bucket.remainingPercent}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </>,
    document.body,
  );
}

export function AntigravityUsageBar({
  sessionId,
  sessionModel,
  isActive = true,
  accountIdOverride,
  modelOverride,
}: {
  sessionId?: string;
  sessionModel?: string;
  /** Whether the hosting pane is currently foregrounded. Warm-cached hidden
   *  tabs pass `false` so they don't keep background usage polling alive. */
  isActive?: boolean;
  /** Optional controlled override (e.g. scheduled task workbench) to inspect
   *  quota for a draft account without relying on a chat session row. */
  accountIdOverride?: string | null;
  /** Optional controlled model override for selecting the primary quota group. */
  modelOverride?: string;
}) {
  const { t } = useI18n();
  // Use the live composer model when this pane is the focused session, and
  // preserve each unfocused/split session's own model so split panes using
  // different model families (Gemini vs Claude/GPT) don't jump together.
  const activeModel = useSessionStore((s) =>
    modelOverride !== undefined
      ? modelOverride
      : sessionId && s.activeSessionId === sessionId && s.model && s.model !== "default"
        ? s.model
        : sessionModel,
  );
  const resolvedSessionAccountId = useSessionStore((s) =>
    resolveSessionAntigravityAccountId(s, sessionId),
  );
  const accountId =
    accountIdOverride !== undefined
      ? (accountIdOverride || resolvedSessionAccountId)
      : resolvedSessionAccountId;
  const accountsLoaded = useSessionStore((s) => s.antigravityAccountsLoaded);
  const antigravityAccounts = useSessionStore((s) => s.antigravityAccounts);
  const accountVersion = useSessionStore((s) => s.antigravityAccountVersion);
  const entry = useAntigravityUsageStore((s) => s.byAccount[accountId]);
  const refresh = useAntigravityUsageStore((s) => s.refresh);
  const [popoverRect, setPopoverRect] = useState<DOMRect | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const prevAccountKeyRef = useRef(`${accountId}:${accountVersion}`);

  const accountProfile = antigravityAccounts.find((a) => a.id === accountId);
  const accountLabel = accountProfile
    ? accountProfile.method === "default"
      ? t("chat.agyAccount.defaultName")
      : accountProfile.name
    : accountId === "default"
      ? t("chat.agyAccount.defaultName")
      : accountId;
  // Strict account check: never render a snapshot belonging to another account.
  const usage =
    entry?.usage && (!entry.usage.accountId || entry.usage.accountId === accountId)
      ? entry.usage
      : null;
  const loading = entry?.loading ?? false;

  // Subscribe to this session's resolved account bucket once account list has
  // hydrated and this pane is actually visible.
  useEffect(() => {
    if (!accountsLoaded || !isActive) return undefined;
    return useAntigravityUsageStore.getState().registerBar(accountId);
  }, [accountId, accountsLoaded, isActive]);

  // Dismiss any open popover when this session's Antigravity account switches.
  useEffect(() => {
    const key = `${accountId}:${accountVersion}`;
    if (prevAccountKeyRef.current !== key) {
      prevAccountKeyRef.current = key;
      setPopoverRect(null);
    }
  }, [accountId, accountVersion]);

  const primaryGroup = usage?.ok ? pickPrimaryGroup(usage.groups, activeModel) : null;
  const fiveHour = primaryGroup?.buckets.find((b) => b.window === "5h");
  const weekly = primaryGroup?.buckets.find((b) => b.window === "weekly");
  const inlineBuckets = [fiveHour, weekly].filter((b): b is AntigravityUsageBucket => Boolean(b));

  const togglePopover = () => {
    if (popoverRect) {
      setPopoverRect(null);
      return;
    }
    if (usage?.ok && usage.groups.length > 0 && triggerRef.current) {
      setPopoverRect(triggerRef.current.getBoundingClientRect());
    }
  };

  return (
    <div className="mt-1.5 flex items-center justify-between gap-2 px-1 text-[11px] text-content-subtle select-none">
      <button
        ref={triggerRef}
        type="button"
        onClick={togglePopover}
        disabled={!usage?.ok || usage.groups.length === 0}
        title={usage?.ok ? t("chat.agyUsage.detailsHint") : usage?.error}
        className={cn(
          "flex min-w-0 items-center gap-2.5 rounded-md px-1.5 py-0.5 text-left transition-colors",
          usage?.ok && usage.groups.length > 0 && "hover:bg-surface-hover hover:text-content",
          (!usage?.ok || usage.groups.length === 0) && "cursor-default",
        )}
      >
        {!usage && loading ? (
          <span>{t("chat.agyUsage.loading")}</span>
        ) : usage?.unmetered ? (
          <span className="truncate text-content-subtle">{t("chat.agyUsage.unmetered")}</span>
        ) : usage && !usage.ok ? (
          <span className="truncate text-content-subtle" title={usage.error}>
            {t("chat.agyUsage.unavailable")}
          </span>
        ) : primaryGroup && inlineBuckets.length > 0 ? (
          <>
            <span className="truncate font-medium text-content-muted">{accountLabel}</span>
            {inlineBuckets.map((b) => (
              <span key={b.id} className="inline-flex shrink-0 items-center gap-1.5">
                <span className="text-content-subtle">{windowShortLabel(b, t)}</span>
                <span className="h-1.5 w-10 overflow-hidden rounded-full bg-surface-muted">
                  <span
                    className={cn("block h-full rounded-full", quotaBarColor(b.remainingPercent))}
                    style={{ width: `${b.remainingPercent}%` }}
                  />
                </span>
                <span className={cn("tabular-nums font-medium", quotaTextColor(b.remainingPercent))}>
                  {b.remainingPercent}%
                </span>
              </span>
            ))}
            {popoverRect ? (
              <IconChevronUp size={12} className="shrink-0 opacity-70" />
            ) : (
              <IconChevronDown size={12} className="shrink-0 opacity-70" />
            )}
          </>
        ) : null}
      </button>

      <button
        type="button"
        onClick={() => void refresh(accountId, { force: true })}
        disabled={loading}
        title={t("chat.agyUsage.refresh")}
        aria-label={t("chat.agyUsage.refresh")}
        className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-content-subtle transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-50"
      >
        <IconRefresh size={12} className={cn(loading && "animate-spin")} />
      </button>

      {popoverRect && usage?.ok && (
        <UsagePopover
          usage={usage}
          accountLabel={accountLabel}
          anchorRect={popoverRect}
          onClose={() => setPopoverRect(null)}
        />
      )}
    </div>
  );
}
