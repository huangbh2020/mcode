import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";

const ELLIPSIS = "\u2026";

/** Shared grapheme segmenter so multi-codepoint glyphs (emoji, combining marks)
 *  are never split across the ellipsis boundary. */
const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function segmentGraphemes(text: string): string[] {
  if (!graphemeSegmenter) return Array.from(text);
  const out: string[] = [];
  for (const seg of graphemeSegmenter.segment(text)) {
    out.push(seg.segment);
  }
  return out;
}

/**
 * Truncate `text` in the middle so its measured width fits within `maxWidth`,
 * preserving both the start and the end (e.g. `ClaudeAg…ovider.ts`).
 *
 * Balances left and right by actual pixel width (so mixed CJK/ASCII names stay
 * visually centered) and falls back gracefully on ultra-narrow slots.
 */
export function truncateMiddleToWidth(
  text: string,
  maxWidth: number,
  measure: (s: string) => number,
): string {
  if (!text || maxWidth <= 0) return text;
  // Small epsilon guards against subpixel rounding differences between
  // Canvas 2D measurement and Blink's inline text layout.
  if (measure(text) <= maxWidth - 0.5) return text;

  const chars = segmentGraphemes(text);
  const n = chars.length;
  if (n <= 2) return text;

  const targetWidth = Math.max(0, maxWidth - 1);
  const ellipsisWidth = measure(ELLIPSIS);
  if (ellipsisWidth >= targetWidth) return text;

  const prefix = (k: number) => chars.slice(0, k).join("");
  const suffix = (k: number) => chars.slice(n - k).join("");
  const combined = (l: number, r: number) => `${prefix(l)}${ELLIPSIS}${suffix(r)}`;

  // If even 1 grapheme on each side does not fit, fall back to prefix+ellipsis
  // (or raw text so CSS `truncate` handles ultra-narrow slots).
  if (measure(combined(1, 1)) > targetWidth) {
    let lo = 1;
    let hi = n - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (measure(`${prefix(mid)}${ELLIPSIS}`) <= targetWidth) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best > 0 ? `${prefix(best)}${ELLIPSIS}` : text;
  }

  const halfBudget = (targetWidth - ellipsisWidth) / 2;

  // Binary search balanced left half (>= 1 grapheme).
  let l = 1;
  {
    let lo = 1;
    let hi = n - 2;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (measure(prefix(mid)) <= halfBudget) {
        l = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }

  // Binary search balanced right half (>= 1 grapheme).
  let r = 1;
  {
    let lo = 1;
    let hi = n - 1 - l;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (measure(suffix(mid)) <= halfBudget) {
        r = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  }

  // Guard against kerning or a single wide grapheme slightly exceeding targetWidth.
  while (measure(combined(l, r)) > targetWidth && (l > 1 || r > 1)) {
    const lw = l > 1 ? measure(prefix(l)) : -1;
    const rw = r > 1 ? measure(suffix(r)) : -1;
    if (lw >= rw) l--;
    else r--;
  }

  // Greedily fill any leftover space while keeping both sides balanced.
  while (l + r < n - 1) {
    const lw = measure(prefix(l));
    const rw = measure(suffix(r));
    if (lw <= rw) {
      if (measure(combined(l + 1, r)) <= targetWidth) {
        l++;
        continue;
      }
      if (measure(combined(l, r + 1)) <= targetWidth) {
        r++;
        continue;
      }
      break;
    } else {
      if (measure(combined(l, r + 1)) <= targetWidth) {
        r++;
        continue;
      }
      if (measure(combined(l + 1, r)) <= targetWidth) {
        l++;
        continue;
      }
      break;
    }
  }

  return combined(l, r);
}

/* ───────────────────────── canvas measurement ───────────────────────── */

interface FontSpec {
  font: string;
  letterSpacing: string;
}

type Canvas2DWithLetterSpacing = CanvasRenderingContext2D & {
  letterSpacing?: string;
};

let measureCtx: Canvas2DWithLetterSpacing | null = null;
let lastCanvasFont = "";
let lastCanvasLetterSpacing = "";

function getMeasureCtx(): Canvas2DWithLetterSpacing | null {
  if (measureCtx) return measureCtx;
  if (typeof document === "undefined") return null;
  measureCtx = document.createElement("canvas").getContext("2d") as Canvas2DWithLetterSpacing | null;
  return measureCtx;
}

function readElementFont(el: HTMLElement): FontSpec {
  const style = getComputedStyle(el);
  const fontStyle = style.fontStyle || "normal";
  const fontVariant = style.fontVariant && style.fontVariant !== "normal" ? style.fontVariant : "";
  const fontWeight = style.fontWeight || "400";
  const fontSize = style.fontSize || "14px";
  const fontFamily = style.fontFamily || "sans-serif";
  const font = fontVariant
    ? `${fontStyle} ${fontVariant} ${fontWeight} ${fontSize} ${fontFamily}`
    : `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
  return {
    font,
    letterSpacing: style.letterSpacing || "normal",
  };
}

function truncateMiddleWithFont(text: string, maxWidth: number, spec: FontSpec): string {
  const ctx = getMeasureCtx();
  if (!ctx) return text;
  if (lastCanvasFont !== spec.font) {
    ctx.font = spec.font;
    lastCanvasFont = spec.font;
  }
  const normalizedSpacing = spec.letterSpacing === "normal" ? "0px" : spec.letterSpacing;
  if ("letterSpacing" in ctx && lastCanvasLetterSpacing !== normalizedSpacing) {
    ctx.letterSpacing = normalizedSpacing;
    lastCanvasLetterSpacing = normalizedSpacing;
  }
  return truncateMiddleToWidth(text, maxWidth, (s) => ctx.measureText(s).width);
}

/* ───────────────────────── shared observers ───────────────────────── */

type ResizeCallback = (width: number) => void;
const resizeCallbacks = new WeakMap<Element, ResizeCallback>();
let sharedResizeObserver: ResizeObserver | null = null;

function observeElementWidth(el: Element, cb: ResizeCallback): () => void {
  resizeCallbacks.set(el, cb);
  if (!sharedResizeObserver && typeof ResizeObserver !== "undefined") {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const fn = resizeCallbacks.get(entry.target);
        if (fn) fn(entry.contentRect.width);
      }
    });
  }
  sharedResizeObserver?.observe(el);
  return () => {
    resizeCallbacks.delete(el);
    sharedResizeObserver?.unobserve(el);
  };
}

type FontChangeCallback = () => void;
const fontChangeListeners = new Set<FontChangeCallback>();
let fontWatcherCleanup: (() => void) | null = null;
let fontNotifyScheduled = false;

function scheduleFontNotify(): void {
  if (fontNotifyScheduled) return;
  fontNotifyScheduled = true;
  requestAnimationFrame(() => {
    fontNotifyScheduled = false;
    for (const fn of fontChangeListeners) fn();
  });
}

function subscribeFontChanges(cb: FontChangeCallback): () => void {
  fontChangeListeners.add(cb);
  if (!fontWatcherCleanup && typeof document !== "undefined") {
    const mo = new MutationObserver(scheduleFontNotify);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme", "data-theme-style"],
    });
    const fonts = document.fonts;
    const onFontsDone = () => scheduleFontNotify();
    fonts?.addEventListener?.("loadingdone", onFontsDone);
    fontWatcherCleanup = () => {
      mo.disconnect();
      fonts?.removeEventListener?.("loadingdone", onFontsDone);
    };
  }
  return () => {
    fontChangeListeners.delete(cb);
    if (fontChangeListeners.size === 0 && fontWatcherCleanup) {
      fontWatcherCleanup();
      fontWatcherCleanup = null;
    }
  };
}

/* ───────────────────────── component ───────────────────────── */

export interface MiddleEllipsisProps {
  text: string;
  className?: string;
  title?: string;
}

/**
 * Single-line text label that truncates from the middle (`start…end`) when
 * horizontal space is insufficient, preserving both leading characters and
 * trailing characters (such as file extensions).
 *
 * Uses an invisible full-text sizer overlaid in the same CSS grid cell so:
 *  - native Blink overflow (`scrollWidth > clientWidth`) guards against false
 *    truncation from subpixel Canvas/DOM differences;
 *  - both `flex-1` (default) and shrink-wrap (`flex-initial`) layouts measure
 *    their true available width without shrink-oscillation loops.
 */
export function MiddleEllipsis({ text, className, title }: MiddleEllipsisProps) {
  const containerRef = useRef<HTMLSpanElement>(null);
  const sizerRef = useRef<HTMLSpanElement>(null);
  const [displayText, setDisplayText] = useState(text);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const sizer = sizerRef.current;
    if (!container || !sizer) return;

    let fontSpec = readElementFont(sizer);
    let width = container.getBoundingClientRect().width;

    const recompute = () => {
      if (width <= 0 || sizer.scrollWidth <= sizer.clientWidth) {
        setDisplayText((prev) => (prev === text ? prev : text));
        return;
      }
      const next = truncateMiddleWithFont(text, width, fontSpec);
      setDisplayText((prev) => (prev === next ? prev : next));
    };

    recompute();

    const unobserveResize = observeElementWidth(container, (nextWidth) => {
      if (Math.abs(nextWidth - width) < 0.25) return;
      if (width === 0 && nextWidth > 0) {
        fontSpec = readElementFont(sizer);
      }
      width = nextWidth;
      recompute();
    });

    const unobserveFont = subscribeFontChanges(() => {
      fontSpec = readElementFont(sizer);
      width = container.getBoundingClientRect().width;
      recompute();
    });

    return () => {
      unobserveResize();
      unobserveFont();
    };
  }, [text]);

  return (
    <span
      ref={containerRef}
      title={title}
      className={cn("grid min-w-0 max-w-full flex-1", className)}
    >
      <span
        ref={sizerRef}
        aria-hidden="true"
        className="pointer-events-none invisible col-start-1 row-start-1 min-w-0 overflow-hidden whitespace-nowrap select-none"
      >
        {text}
      </span>
      <span className="col-start-1 row-start-1 min-w-0 truncate">
        {displayText}
      </span>
    </span>
  );
}
