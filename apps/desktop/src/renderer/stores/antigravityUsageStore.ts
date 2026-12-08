/**
 * Global Antigravity (`agy`) quota/usage store shared by every mounted
 * `AntigravityUsageBar` across keep-alive tabs, split panes, and side chats.
 *
 * Quota belongs to the active Antigravity account rather than an individual
 * conversation. Keeping a single source of truth here guarantees every open
 * session renders the exact same remaining percentages as turns consume quota,
 * while coalescing concurrent refreshes and avoiding per-pane polling storms.
 */
import { create } from "zustand";
import type { AntigravityUsageResult } from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";

/** Matches the main-process cache TTL (`CACHE_MS` in `antigravityUsage.ts`). */
const STALE_MS = 2 * 60_000;
/** Default post-turn debounce so rapid/parallel completions collapse to one query. */
const TURN_REFRESH_DEBOUNCE_MS = 1_200;
/** Only schedule an automatic reset timer when the next window reset is within 6h. */
const MAX_RESET_TIMER_MS = 6 * 60 * 60_000;
/** Small grace buffer past `resetsAt` so upstream has rolled the window over. */
const RESET_GRACE_MS = 2_000;

interface RefreshOptions {
  force?: boolean;
  clearFirst?: boolean;
}

interface AntigravityUsageState {
  usage: AntigravityUsageResult | null;
  loading: boolean;
  /** Fetch quota (deduplicated + monotonic). */
  refresh: (opts?: RefreshOptions) => Promise<void>;
  /** Debounced forced refresh triggered after any Antigravity turn finishes. */
  scheduleRefresh: (delayMs?: number) => void;
  /** Reset/refresh quota when the active Antigravity account changes. */
  onAccountChanged: () => void;
  /**
   * Register a mounted `AntigravityUsageBar`. Returns its cleanup callback.
   * Manages initial fetch, single window-focus/visibility refresh listener, and
   * reset-boundary auto-refresh across all mounted bars.
   */
  registerBar: () => () => void;
}

let reqSeq = 0;
let accountEpoch = 0;
let subscriberCount = 0;
let inFlight: {
  promise: Promise<void>;
  forced: boolean;
  epoch: number;
  seq: number;
} | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let resetTimer: ReturnType<typeof setTimeout> | null = null;
let listenersBound = false;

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

function clearDebounceTimer(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function clearResetTimer(): void {
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
}

function isPageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function armResetTimer(usage: AntigravityUsageResult | null): void {
  clearResetTimer();
  if (subscriberCount === 0) return;
  const delay = findNextResetDelayMs(usage);
  if (delay === null) return;
  resetTimer = setTimeout(() => {
    resetTimer = null;
    if (subscriberCount > 0 && isPageVisible()) {
      void useAntigravityUsageStore.getState().refresh({ force: true });
    }
  }, delay);
}

function handleWindowResume(): void {
  if (subscriberCount === 0 || !isPageVisible()) return;
  const { usage } = useAntigravityUsageStore.getState();
  const now = Date.now();
  const expiredReset = hasExpiredReset(usage, now);
  if (!usage || expiredReset || now - usage.fetchedAt >= STALE_MS) {
    void useAntigravityUsageStore.getState().refresh({ force: expiredReset });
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

export const useAntigravityUsageStore = create<AntigravityUsageState>((set, get) => ({
  usage: null,
  loading: false,

  refresh: async (opts) => {
    const force = opts?.force === true;
    const clearFirst = opts?.clearFirst === true;

    if (clearFirst) {
      clearDebounceTimer();
      clearResetTimer();
      inFlight = null;
      set({ usage: null });
    } else if (
      inFlight &&
      inFlight.epoch === accountEpoch &&
      (!force || inFlight.forced)
    ) {
      return inFlight.promise;
    }

    if (force) {
      clearDebounceTimer();
    }

    const seq = ++reqSeq;
    const epoch = accountEpoch;
    set({ loading: true });

    const promise = (async () => {
      try {
        const res = await api.antigravity.usage({ force });
        if (seq === reqSeq && epoch === accountEpoch) {
          set({ usage: res, loading: false });
          armResetTimer(res);
        }
      } catch {
        // Ignore transient/unsupported web transport errors.
        if (seq === reqSeq) {
          set({ loading: false });
        }
      } finally {
        if (inFlight?.seq === seq) {
          inFlight = null;
        }
      }
    })();
    inFlight = { forced: force, epoch, seq, promise };
    return promise;
  },

  scheduleRefresh: (delayMs = TURN_REFRESH_DEBOUNCE_MS) => {
    clearDebounceTimer();
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void get().refresh({ force: true });
    }, delayMs);
  },

  onAccountChanged: () => {
    accountEpoch += 1;
    clearDebounceTimer();
    clearResetTimer();
    if (subscriberCount > 0) {
      void get().refresh({ force: true, clearFirst: true });
    } else {
      reqSeq += 1;
      inFlight = null;
      set({ usage: null, loading: false });
    }
  },

  registerBar: () => {
    subscriberCount += 1;
    if (subscriberCount === 1) {
      bindGlobalListeners();
      armResetTimer(get().usage);
    }

    const current = get().usage;
    const now = Date.now();
    const expiredReset = hasExpiredReset(current, now);
    if (!current || expiredReset || now - current.fetchedAt >= STALE_MS) {
      void get().refresh({ force: expiredReset });
    }

    let cleanedUp = false;
    return () => {
      if (cleanedUp) return;
      cleanedUp = true;
      subscriberCount = Math.max(0, subscriberCount - 1);
      if (subscriberCount === 0) {
        unbindGlobalListeners();
        clearResetTimer();
      }
    };
  },
}));
