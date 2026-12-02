/**
 * Per-turn token lookup for the running-ledger receipt.
 *
 * The receipt shows what ONE turn consumed, but the persisted usage history is
 * not uniformly per-turn: Pi sessions store session-CUMULATIVE counters in
 * each record, so the per-turn figure is the DELTA against the previous record
 * of the same session. That normalization lives in the main process
 * (main/lib/usageStats.ts rotates it out for the usage panel); the renderer
 * needs the same rule to label an individual turn, so it is implemented here as
 * a pure function and covered by the smoke script.
 *
 * IMPORTANT: keep the `cumulative` rule in sync with usageStats.ts — if a
 * provider starts/​stops reporting cumulative counters there, this must follow.
 */

/** Minimal shape needed from a TurnUsageRecord (kept structural so this module
 *  stays free of contracts imports and is trivially testable). */
export interface TurnUsageLike {
  endedAt: number;
  totalProcessedTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  subagentTokens?: number;
}

/** Normalized per-turn token breakdown (delta-adjusted for cumulative
 *  providers such as Pi). */
export interface TurnUsageDetail {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  subagentTokens: number;
}

function finiteNonNeg(n: number | undefined): number {
  return typeof n === "number" && Number.isFinite(n) ? Math.max(0, n) : 0;
}

function resolveDelta(cur: number | undefined, prev: number | undefined, cumulative: boolean): number {
  const c = finiteNonNeg(cur);
  if (!cumulative || prev === undefined || !Number.isFinite(prev)) return c;
  // Counter reset (e.g. process/session restart) falls back to `c` rather than 0.
  return c >= prev ? c - prev : c;
}

function findPrevRecord(
  history: readonly TurnUsageLike[],
  endedAt: number,
): TurnUsageLike | undefined {
  let prevEnded = Number.NEGATIVE_INFINITY;
  let prev: TurnUsageLike | undefined;
  for (const r of history) {
    if (r.endedAt >= endedAt || r.endedAt <= prevEnded) continue;
    prevEnded = r.endedAt;
    prev = r;
  }
  return prev;
}

/** Normalized token breakdown for the turn that ended at `endedAt`, or null
 *  when the session's history has no record for that turn yet. */
export function turnUsageDetail(
  history: readonly TurnUsageLike[] | undefined,
  endedAt: number | undefined,
  cumulative: boolean,
): TurnUsageDetail | null {
  if (!history || history.length === 0 || endedAt === undefined) return null;
  const target = history.find((r) => r.endedAt === endedAt);
  if (!target) return null;
  if (typeof target.totalProcessedTokens !== "number" || !Number.isFinite(target.totalProcessedTokens)) {
    return null;
  }
  const prev = cumulative ? findPrevRecord(history, endedAt) : undefined;
  const totalTokens = resolveDelta(target.totalProcessedTokens, prev?.totalProcessedTokens, cumulative);
  const outputTokens = resolveDelta(target.outputTokens, prev?.outputTokens, cumulative);
  const cacheReadTokens = resolveDelta(target.cacheReadTokens, prev?.cacheReadTokens, cumulative);
  const cacheCreationTokens = resolveDelta(
    target.cacheCreationTokens,
    prev?.cacheCreationTokens,
    cumulative,
  );
  const subagentTokens = resolveDelta(target.subagentTokens, prev?.subagentTokens, cumulative);
  const inputTokens = Math.max(0, totalTokens - outputTokens - cacheReadTokens - cacheCreationTokens);
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    subagentTokens,
  };
}

/** Token count for the turn that ended at `endedAt`, or null when the session's
 *  history has no record for that turn yet (the turn-end snapshot lands a beat
 *  after turn.done — the receipt simply renders without tokens until then).
 *
 *  `cumulative` must be true for providers whose records carry session-running
 *  counters (Pi); the previous record is found by endedAt order, so a
 *  non-monotonic history can't produce a negative number. */
export function turnTokenUsage(
  history: readonly TurnUsageLike[] | undefined,
  endedAt: number | undefined,
  cumulative: boolean,
): number | null {
  return turnUsageDetail(history, endedAt, cumulative)?.totalTokens ?? null;
}

/** Providers whose usage records carry session-cumulative counters (mirrors
 *  `PI_PROVIDER_ID` in main/lib/usageStats.ts). */
export const CUMULATIVE_USAGE_PROVIDER_IDS: ReadonlySet<string> = new Set(["pi-sdk"]);
