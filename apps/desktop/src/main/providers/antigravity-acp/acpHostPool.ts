/**
 * Bounded idle-reaping pool for persistent `agy acp` host sessions.
 *
 * Pure Node (no Electron or `@main/*` imports) so smoke tests can exercise
 * idle expiration, LRU eviction, active-turn protection, and full teardown.
 */

export const DEFAULT_ACP_HOST_IDLE_TTL_MS = 10 * 60_000;
export const DEFAULT_MAX_LIVE_ACP_HOSTS = 3;

export type AcpHostDisposeReason = "idle" | "lru" | "manual" | "dispose-all";

export interface AcpHostPoolOptions<T> {
  /** Close an idle host after this many ms with no active turn. <= 0 disables. */
  idleTtlMs?: number;
  /** Maximum live hosts to retain; oldest idle hosts beyond this cap are evicted. <= 0 disables. */
  maxLiveHosts?: number;
  now?: () => number;
  /** Called AFTER the entry is removed from the pool and its idle timer cleared. */
  onDispose: (sessionId: string, host: T, reason: AcpHostDisposeReason) => void;
}

interface PoolEntry<T> {
  host: T;
  active: boolean;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export class AcpHostPool<T> {
  private readonly entries = new Map<string, PoolEntry<T>>();
  private readonly idleTtlMs: number;
  private readonly maxLiveHosts: number;
  private readonly now: () => number;
  private readonly onDispose: (sessionId: string, host: T, reason: AcpHostDisposeReason) => void;

  constructor(options: AcpHostPoolOptions<T>) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_ACP_HOST_IDLE_TTL_MS;
    this.maxLiveHosts = options.maxLiveHosts ?? DEFAULT_MAX_LIVE_ACP_HOSTS;
    this.now = options.now ?? Date.now;
    this.onDispose = options.onDispose;
  }

  get size(): number {
    return this.entries.size;
  }

  get(sessionId: string): T | undefined {
    return this.entries.get(sessionId)?.host;
  }

  has(sessionId: string, host: T): boolean {
    return this.entries.get(sessionId)?.host === host;
  }

  /**
   * Mark an existing host active and cancel its idle timer before awaiting any
   * async turn setup so neither the idle timer nor LRU eviction can reap it.
   */
  acquire(sessionId: string): T | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry) return undefined;
    this.clearTimer(entry);
    entry.active = true;
    entry.lastUsedAt = this.now();
    return entry.host;
  }

  /**
   * Register a newly opened host as active, then evict excess idle hosts
   * (oldest `lastUsedAt` first) without touching any active turn.
   */
  insertActive(sessionId: string, host: T): void {
    const prev = this.entries.get(sessionId);
    if (prev && prev.host !== host) {
      this.dispose(sessionId, "manual");
    }
    this.entries.set(sessionId, {
      host,
      active: true,
      lastUsedAt: this.now(),
      idleTimer: null,
    });
    this.evictExcessIdle(sessionId);
  }

  /**
   * Mark a host idle when its turn finishes (or fails during setup). No-op if
   * the host was already removed/replaced while the turn was running.
   */
  release(sessionId: string, host: T): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.host !== host) return;
    entry.active = false;
    entry.lastUsedAt = this.now();
    this.evictExcessIdle();
    if (this.entries.get(sessionId) === entry) {
      this.scheduleIdleReap(sessionId, entry);
    }
  }

  /**
   * Remove a specific host after it closed on its own (no `onDispose` callback).
   */
  removeIfMatch(sessionId: string, host: T): boolean {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.host !== host) return false;
    this.clearTimer(entry);
    this.entries.delete(sessionId);
    return true;
  }

  /** Remove a session host and invoke `onDispose`. Returns true if one existed. */
  dispose(sessionId: string, reason: AcpHostDisposeReason = "manual"): boolean {
    const entry = this.entries.get(sessionId);
    if (!entry) return false;
    this.clearTimer(entry);
    this.entries.delete(sessionId);
    this.onDispose(sessionId, entry.host, reason);
    return true;
  }

  /** Remove and dispose every tracked host. */
  disposeAll(): void {
    const ids = [...this.entries.keys()];
    for (const id of ids) {
      this.dispose(id, "dispose-all");
    }
  }

  private clearTimer(entry: PoolEntry<T>): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private scheduleIdleReap(sessionId: string, entry: PoolEntry<T>): void {
    this.clearTimer(entry);
    if (this.idleTtlMs <= 0 || entry.active) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      const current = this.entries.get(sessionId);
      if (current !== entry || current.active) return;
      this.dispose(sessionId, "idle");
    }, this.idleTtlMs);
    entry.idleTimer.unref();
  }

  private evictExcessIdle(keepSessionId?: string): void {
    if (this.maxLiveHosts <= 0 || this.entries.size <= this.maxLiveHosts) return;
    const idleCandidates: Array<[string, PoolEntry<T>]> = [];
    for (const [id, entry] of this.entries) {
      if (!entry.active && id !== keepSessionId) {
        idleCandidates.push([id, entry]);
      }
    }
    idleCandidates.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    for (const [id] of idleCandidates) {
      if (this.entries.size <= this.maxLiveHosts) break;
      this.dispose(id, "lru");
    }
  }
}
