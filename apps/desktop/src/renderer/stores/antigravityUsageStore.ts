/**
 * Per-account Antigravity (`agy`) quota/usage store shared by every mounted
 * `AntigravityUsageBar` across keep-alive tabs, split panes, side chats, and
 * Settings.
 *
 * Keying state by `accountId` ensures that different sessions bound to
 * different Antigravity accounts never overwrite each other's displayed quota,
 * and every committed response is verified against `res.accountId === accountId`.
 */
import { create } from "zustand";
import type { AntigravityUsageResult } from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";

/** Matches the main-process cache TTL (`CACHE_MS` in `antigravityUsage.ts`). */
const STALE_MS = 10 * 60_000;
/** Minimum gap between automatic post-turn forced refreshes so rapid chat
 *  turns don't keep serializing `agy.exe -p /usage` behind the WinCred lock. */
const AUTO_FORCE_MIN_INTERVAL_MS = 2 * 60_000;
/** Default post-turn debounce so rapid/parallel completions collapse to one query. */
const TURN_REFRESH_DEBOUNCE_MS = 10_000;
/** Defer initial stale fetch on bar mount so startup and rapid tab switches
 *  don't spawn overlapping `agy -p /usage` processes during the boot burst. */
const BAR_MOUNT_DEFER_MS = 2_000;
/** Cooldown between window focus/visibility resume sweeps. */
const RESUME_COOLDOWN_MS = 2 * 60_000;
/** Only schedule an automatic reset timer when the next window reset is within 6h. */
const MAX_RESET_TIMER_MS = 6 * 60 * 60_000;
/** Small grace buffer past `resetsAt` so upstream has rolled the window over. */
const RESET_GRACE_MS = 2_000;

export interface AntigravityUsageEntry {
  usage: AntigravityUsageResult | null;
  loading: boolean;
}

interface RefreshOptions {
  force?: boolean;
  clearFirst?: boolean;
}

interface AntigravityUsageState {
  byAccount: Record<string, AntigravityUsageEntry>;
  /** Fetch quota for `accountId` (deduplicated + monotonic + account-verified). */
  refresh: (accountId: string, opts?: RefreshOptions) => Promise<void>;
  /** Debounced forced refresh triggered after an Antigravity turn finishes. */
  scheduleRefresh: (accountId: string, delayMs?: number) => void;
  /** Reset/refresh quota when an Antigravity account profile changes or is deleted. */
  onAccountChanged: (accountId?: string) => void;
  /**
   * Register a mounted UI consumer for `accountId`. Returns its cleanup callback.
   * Coordinates initial fetch, single window-focus/visibility refresh listener,
   * and per-account reset-boundary auto-refresh across all mounted bars.
   */
  registerBar: (accountId: string) => () => void;
}

const reqSeqByAccount = new Map<string, number>();
const epochByAccount = new Map<string, number>();
const subscribersByAccount = new Map<string, number>();
const inFlightByAccount = new Map<
  string,
  {
    promise: Promise<void>;
    forced: boolean;
    epoch: number;
    seq: number;
  }
>();
const debounceTimerByAccount = new Map<string, ReturnType<typeof setTimeout>>();
const resetTimerByAccount = new Map<string, ReturnType<typeof setTimeout>>();
let listenersBound = false;
let lastResumeSweepAt = 0;

function totalSubscribers(): number {
  let sum = 0;
  for (const n of subscribersByAccount.values()) sum += n;
  return sum;
}

function hasExpiredReset(usage: AntigravityUsageResult | null, now = Date.now()): boolean {
  if (!usage?.ok) return false;
  for (const group of usage.groups) {
    for (const bucket of group.buckets) {
      if (bucket.resetsAt != null && bucket.resetsAt <= now && usage.fetchedAt < bucket.resetsAt) {
        return true;
      }
    }
  }
  return false;
}

function findNextResetDelayMs(usage: AntigravityUsageResult | null, now = Date.now()): number | null {
  if (!usage?.ok) return null;
  let earliest: number | null = null;
  for (const group of usage.groups) {
    for (const bucket of group.buckets) {
      if (bucket.resetsAt == null) continue;
      if (bucket.resetsAt > now && (earliest === null || bucket.resetsAt < earliest)) {
        earliest = bucket.resetsAt;
      }
    }
  }
  if (earliest === null) return null;
  const delay = earliest - now + RESET_GRACE_MS;
  return delay <= MAX_RESET_TIMER_MS ? Math.max(RESET_GRACE_MS, delay) : null;
}

function clearDebounceTimer(accountId: string): void {
  const timer = debounceTimerByAccount.get(accountId);
  if (timer !== undefined) {
    clearTimeout(timer);
    debounceTimerByAccount.delete(accountId);
  }
}

function clearResetTimer(accountId: string): void {
  const timer = resetTimerByAccount.get(accountId);
  if (timer !== undefined) {
    clearTimeout(timer);
    resetTimerByAccount.delete(accountId);
  }
}

function isPageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function armResetTimer(accountId: string, usage: AntigravityUsageResult | null): void {
  clearResetTimer(accountId);
  if ((subscribersByAccount.get(accountId) ?? 0) === 0) return;
  const delay = findNextResetDelayMs(usage);
  if (delay === null) return;
  const timer = setTimeout(() => {
    resetTimerByAccount.delete(accountId);
    if ((subscribersByAccount.get(accountId) ?? 0) > 0 && isPageVisible()) {
      void useAntigravityUsageStore.getState().refresh(accountId, { force: true });
    }
  }, delay);
  resetTimerByAccount.set(accountId, timer);
}

function handleWindowResume(): void {
  if (totalSubscribers() === 0 || !isPageVisible()) return;
  const now = Date.now();
  if (now - lastResumeSweepAt < RESUME_COOLDOWN_MS) return;
  lastResumeSweepAt = now;
  const store = useAntigravityUsageStore.getState();
  for (const [accountId, count] of subscribersByAccount) {
    if (count <= 0) continue;
    const usage = store.byAccount[accountId]?.usage ?? null;
    const expiredReset = hasExpiredReset(usage, now);
    if (!usage || expiredReset || now - usage.fetchedAt >= STALE_MS) {
      void store.refresh(accountId, { force: expiredReset });
    }
  }
}

function bindGlobalListeners(): void {
  if (listenersBound || typeof window === "undefined") return;
  listenersBound = true;
  window.addEventListener("focus", handleWindowResume);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleWindowResume);
  }
}

function unbindGlobalListeners(): void {
  if (!listenersBound || typeof window === "undefined") return;
  listenersBound = false;
  window.removeEventListener("focus", handleWindowResume);
  if (typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", handleWindowResume);
  }
}

function patchEntry(
  set: (fn: (s: AntigravityUsageState) => Partial<AntigravityUsageState>) => void,
  accountId: string,
  patch: Partial<AntigravityUsageEntry>,
): void {
  set((s) => {
    const prev = s.byAccount[accountId] ?? { usage: null, loading: false };
    return {
      byAccount: {
        ...s.byAccount,
        [accountId]: { ...prev, ...patch },
      },
    };
  });
}

export const useAntigravityUsageStore = create<AntigravityUsageState>((set, get) => ({
  byAccount: {},

  refresh: async (accountId, opts) => {
    const targetId = accountId || "default";
    const force = opts?.force === true;
    const clearFirst = opts?.clearFirst === true;
    const currentEpoch = epochByAccount.get(targetId) ?? 0;

    if (clearFirst) {
      clearDebounceTimer(targetId);
      clearResetTimer(targetId);
      inFlightByAccount.delete(targetId);
      patchEntry(set, targetId, { usage: null });
    } else {
      const existing = inFlightByAccount.get(targetId);
      if (existing && existing.epoch === currentEpoch && (!force || existing.forced)) {
        return existing.promise;
      }
    }

    if (force) {
      clearDebounceTimer(targetId);
    }

    const seq = (reqSeqByAccount.get(targetId) ?? 0) + 1;
    reqSeqByAccount.set(targetId, seq);
    patchEntry(set, targetId, { loading: true });

    const promise = (async () => {
      try {
        const res = await api.antigravity.usage({ force, accountId: targetId });
        const latestSeq = reqSeqByAccount.get(targetId) ?? 0;
        const latestEpoch = epochByAccount.get(targetId) ?? 0;
        if (seq === latestSeq && currentEpoch === latestEpoch) {
          // Strict guard: never store a response under a mismatched accountId.
          if (!res.accountId || res.accountId === targetId) {
            patchEntry(set, targetId, { usage: res, loading: false });
            armResetTimer(targetId, res);
          } else {
            patchEntry(set, targetId, { loading: false });
          }
        }
      } catch {
        // Ignore transient/unsupported web transport errors.
        if (seq === (reqSeqByAccount.get(targetId) ?? 0)) {
          patchEntry(set, targetId, { loading: false });
        }
      } finally {
        if (inFlightByAccount.get(targetId)?.seq === seq) {
          inFlightByAccount.delete(targetId);
        }
      }
    })();

    inFlightByAccount.set(targetId, {
      forced: force,
      epoch: currentEpoch,
      seq,
      promise,
    });
    return promise;
  },

  scheduleRefresh: (accountId, delayMs = TURN_REFRESH_DEBOUNCE_MS) => {
    const targetId = accountId || "default";
    clearDebounceTimer(targetId);
    const timer = setTimeout(() => {
      debounceTimerByAccount.delete(targetId);
      const usage = get().byAccount[targetId]?.usage ?? null;
      const elapsed = usage ? Date.now() - usage.fetchedAt : Number.POSITIVE_INFINITY;
      // Only force-bypass cache if enough time has elapsed since the last read;
      // unconditional `force: true` is reserved for user clicks / account switches / reset boundaries.
      const shouldForce = elapsed >= AUTO_FORCE_MIN_INTERVAL_MS;
      if (!shouldForce && usage) return;
      void get().refresh(targetId, { force: true });
    }, delayMs);
    debounceTimerByAccount.set(targetId, timer);
  },

  onAccountChanged: (accountId) => {
    const targets = accountId
      ? [accountId]
      : Array.from(new Set([...Object.keys(get().byAccount), ...subscribersByAccount.keys()]));

    for (const id of targets) {
      epochByAccount.set(id, (epochByAccount.get(id) ?? 0) + 1);
      clearDebounceTimer(id);
      clearResetTimer(id);
      inFlightByAccount.delete(id);
      if ((subscribersByAccount.get(id) ?? 0) > 0) {
        void get().refresh(id, { force: true, clearFirst: true });
      } else {
        reqSeqByAccount.set(id, (reqSeqByAccount.get(id) ?? 0) + 1);
        patchEntry(set, id, { usage: null, loading: false });
      }
    }
  },

  registerBar: (accountId) => {
    const targetId = accountId || "default";
    const prevTotal = totalSubscribers();
    subscribersByAccount.set(targetId, (subscribersByAccount.get(targetId) ?? 0) + 1);
    if (prevTotal === 0) {
      bindGlobalListeners();
    }

    const current = get().byAccount[targetId]?.usage ?? null;
    armResetTimer(targetId, current);
    const now = Date.now();
    const expiredReset = hasExpiredReset(current, now);
    let mountTimer: ReturnType<typeof setTimeout> | null = null;
    if (!current || expiredReset || now - current.fetchedAt >= STALE_MS) {
      mountTimer = setTimeout(() => {
        mountTimer = null;
        if ((subscribersByAccount.get(targetId) ?? 0) <= 0 || !isPageVisible()) return;
        const latest = get().byAccount[targetId]?.usage ?? null;
        const tNow = Date.now();
        const latestExpired = hasExpiredReset(latest, tNow);
        if (!latest || latestExpired || tNow - latest.fetchedAt >= STALE_MS) {
          void get().refresh(targetId, { force: latestExpired });
        }
      }, BAR_MOUNT_DEFER_MS);
    }

    let cleanedUp = false;
    return () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (mountTimer !== null) {
        clearTimeout(mountTimer);
        mountTimer = null;
      }
      const nextCount = Math.max(0, (subscribersByAccount.get(targetId) ?? 0) - 1);
      if (nextCount === 0) {
        subscribersByAccount.delete(targetId);
        clearResetTimer(targetId);
      } else {
        subscribersByAccount.set(targetId, nextCount);
      }
      if (totalSubscribers() === 0) {
        unbindGlobalListeners();
      }
    };
  },
}));
