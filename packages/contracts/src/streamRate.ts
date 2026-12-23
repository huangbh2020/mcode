/**
 * Live streaming generation-rate estimator (estimated tokens/second).
 *
 * Shared between the main process (which estimates tokens for non-rendered
 * tool-argument deltas such as `input_json_delta` / `toolcall_delta` before
 * emitting lightweight `stream.activity` heartbeats) and the renderer store
 * (which feeds `text.delta`, `thinking`, and `stream.activity` into a
 * sliding-window tracker).
 *
 * Pure TypeScript with zero Node/DOM dependencies.
 */

export interface StreamRateSnapshot {
  /** Estimated tokens/second over the active sliding window. */
  tokensPerSec: number;
  /** Wall-clock ms of the last delta — drives the UI freshness check. */
  lastDeltaAt: number;
}

/** Pause longer than this resets the burst so tool-execution idle time never
 *  dilutes the active generation rate. */
export const STREAM_GAP_RESET_MS = 2000;

/** Sliding-window length over which the live rate is computed. Long enough to
 *  smooth transport coalescing and micro-jitter, short enough to reflect
 *  mid-turn throttling or speedups within a few seconds. */
export const STREAM_RATE_WINDOW_MS = 4000;

/** Minimum elapsed span before publishing a rate (prevents wild early jitter). */
export const STREAM_RATE_MIN_WINDOW_MS = 800;

/** Minimum post-anchor tokens in the window before publishing a rate. */
export const STREAM_RATE_MIN_TOKENS = 12;

/** Cadence cap for publishing updated snapshots into reactive UI state (~4 Hz). */
export const STREAM_RATE_PUBLISH_INTERVAL_MS = 250;

/** Freshness threshold exported for UI consumers: a snapshot older than this
 *  is hidden (matching the accumulator's own burst-gap reset). */
export const STREAM_RATE_STALE_MS = STREAM_GAP_RESET_MS;

/** Code / JSON / Markdown structural symbols and newlines tend to split BPE
 *  tokens tightly (~2 chars/token) compared with English prose (~4 chars/token). */
function isDenseSyntaxChar(code: number): boolean {
  // '\n' (10)
  if (code === 10) return true;
  // ASCII punctuation / operators:
  // 33-47: ! " # $ % & ' ( ) * + , - . /
  // 58-64: : ; < = > ? @
  // 91-96: [ \ ] ^ _ `
  // 123-126: { | } ~
  return (
    (code >= 33 && code <= 47) ||
    (code >= 58 && code <= 64) ||
    (code >= 91 && code <= 96) ||
    (code >= 123 && code <= 126)
  );
}

/** Wide ideographic / syllabic scripts where each character maps roughly to
 *  ~1 token across Claude / GPT / Gemini / DeepSeek / Qwen tokenizers. */
function isWideScriptChar(code: number): boolean {
  return (
    (code >= 0x2600 && code <= 0x27bf) || // BMP Misc Symbols & Dingbats (✨✅⚠️…)
    (code >= 0x2e80 && code <= 0x9fff) || // CJK radicals, Kana, CJK Unified
    (code >= 0xac00 && code <= 0xd7af) || // Hangul syllables
    (code >= 0x1100 && code <= 0x11ff) || // Hangul Jamo
    (code >= 0x3130 && code <= 0x318f) || // Hangul Compatibility Jamo
    (code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
    (code >= 0xff00 && code <= 0xffef)    // Fullwidth forms
  );
}

/**
 * Rough token count estimate for a streamed text / thinking / JSON fragment.
 *
 * Heuristics tuned for mixed prose + code + JSON + CJK/Hangul/Emoji:
 * - CJK / Kana / Hangul / fullwidth: ~1.0 token/char
 * - Non-BMP surrogate pairs (Emoji, CJK Ext-B+): ~1.5 tokens/code point
 * - Code / JSON syntax punctuation & newlines: ~0.5 token/char
 * - Runs of spaces/tabs (indentation): ~0.18 token/char (merged by BPE)
 * - Latin letters, digits, other BMP chars: ~0.26 token/char (~3.85 chars/tok)
 *
 * Display-only approximation — the turn-end `TurnUsageRecord` remains the
 * authoritative token count.
 */
export function estimateStreamTokens(text: string): number {
  let tokens = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    // Surrogate pair (high surrogate 0xD800–0xDBFF followed by low 0xDC00–0xDFFF)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        tokens += 1.5;
        i++;
        continue;
      }
    }
    if (isWideScriptChar(c)) {
      tokens += 1;
    } else if (isDenseSyntaxChar(c)) {
      tokens += 0.5;
    } else if (c === 32 || c === 9 || c === 13) {
      tokens += 0.18;
    } else {
      tokens += 0.26;
    }
  }
  return tokens;
}

interface RateSample {
  /** Wall-clock ms when the delta arrived. */
  at: number;
  /** Estimated tokens accumulated at this timestamp. */
  tokens: number;
}

interface StreamRateAcc {
  /** Arrival timestamp of the burst's anchor (first delta). Its tokens are
   *  deliberately excluded from the numerator so buffered initial chunks can't
   *  inflate early readings over a short denominator. */
  burstStartAt: number;
  /** Arrival timestamp of the most recent delta in this burst. */
  lastDeltaAt: number;
  /** Left boundary of the active denominator window. Starts at `burstStartAt`
   *  and advances to the timestamp of the most recently evicted sample once
   *  the burst exceeds `STREAM_RATE_WINDOW_MS`, keeping numerator and
   *  denominator strictly aligned over `(windowStartAt, lastDeltaAt]`. */
  windowStartAt: number;
  /** Time-ordered samples inside the active sliding window. */
  samples: RateSample[];
  /** Running sum of `tokens` across `samples`. */
  windowTokens: number;
}

/**
 * Per-session sliding-window generation-rate tracker.
 *
 * Key design properties:
 * 1. **Anchor exclusion**: the first delta of a burst (and any chunks arriving
 *    in that exact same millisecond) only establishes `burstStartAt`; its
 *    tokens are not divided by subsequent short spans.
 * 2. **Sliding window**: samples older than `STREAM_RATE_WINDOW_MS` are
 *    evicted as new deltas arrive, advancing `windowStartAt` to the evicted
 *    sample's timestamp so rate changes (throttling / speedups) surface within
 *    seconds instead of being buried in a whole-burst cumulative average.
 * 3. **Clock-rollback safe**: if `now < lastDeltaAt` (NTP step), the burst
 *    resets cleanly instead of producing negative or infinite rates.
 */
export class StreamRateTracker {
  private readonly acc = new Map<string, StreamRateAcc>();

  /** Record a streamed text/thinking delta for `sessionId`. */
  noteText(sessionId: string, text: string, now = Date.now()): void {
    if (!text) return;
    this.noteTokens(sessionId, estimateStreamTokens(text), now);
  }

  /** Record pre-estimated tokens (e.g. from `stream.activity`) for `sessionId`. */
  noteTokens(sessionId: string, tokens: number, now = Date.now()): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;

    const cur = this.acc.get(sessionId);
    if (!cur || now < cur.lastDeltaAt || now - cur.lastDeltaAt > STREAM_GAP_RESET_MS) {
      // Start a fresh burst anchored at `now`. Anchor tokens are intentionally
      // omitted from `samples` so buffered first chunks don't skew early rates.
      this.acc.set(sessionId, {
        burstStartAt: now,
        lastDeltaAt: now,
        windowStartAt: now,
        samples: [],
        windowTokens: 0,
      });
      return;
    }

    cur.lastDeltaAt = now;

    // Additional chunks landing in the exact anchor millisecond belong to the
    // same initial arrival batch — keep them out of the numerator too.
    if (now === cur.burstStartAt && cur.samples.length === 0) {
      return;
    }

    const tail = cur.samples[cur.samples.length - 1];
    if (tail && tail.at === now) {
      tail.tokens += tokens;
    } else {
      cur.samples.push({ at: now, tokens });
    }
    cur.windowTokens += tokens;

    // Evict samples that have aged past the sliding window, advancing
    // `windowStartAt` to the last evicted sample's timestamp so the remaining
    // samples cover the exact half-open interval `(windowStartAt, lastDeltaAt]`.
    const cutoff = now - STREAM_RATE_WINDOW_MS;
    let evictCount = 0;
    while (evictCount < cur.samples.length && cur.samples[evictCount]!.at <= cutoff) {
      const evicted = cur.samples[evictCount]!;
      cur.windowTokens -= evicted.tokens;
      cur.windowStartAt = evicted.at;
      evictCount++;
    }
    if (evictCount > 0) {
      cur.samples.splice(0, evictCount);
      if (cur.windowTokens < 0) cur.windowTokens = 0;
    }
  }

  /** Compute the displayable rate snapshot for `sessionId`, or `null` if the
   *  active window is too short or too sparse to be meaningful. */
  snapshot(sessionId: string): StreamRateSnapshot | null {
    const a = this.acc.get(sessionId);
    if (!a) return null;
    const windowMs = a.lastDeltaAt - a.windowStartAt;
    if (windowMs < STREAM_RATE_MIN_WINDOW_MS || a.windowTokens < STREAM_RATE_MIN_TOKENS) {
      return null;
    }
    return {
      tokensPerSec: a.windowTokens / (windowMs / 1000),
      lastDeltaAt: a.lastDeltaAt,
    };
  }

  /** Drop the accumulator for `sessionId` (turn end / error / interrupt / replay / delete). */
  clear(sessionId: string): void {
    this.acc.delete(sessionId);
  }
}
