import { useLayoutEffect, useRef, useState } from "react";

/**
 * Composer action-row compactness tier (prototypes/composer-redesign.html
 * 方案 B · 迷你药丸, single-pill revision). The mini pill is the ONLY inline
 * presentation of the session-config controls — attach "+", model, effort,
 * permission and the context ring all live in it at EVERY width. The tier
 * only decides how compact it renders; the pill itself never folds away
 * ("随着卡片变窄仍保持显示" — the + and the ring stay visible throughout).
 *
 *   0 — pill expanded (segment labels + ring percentage visible)
 *   1 — pill compact (labels collapse to icons + level bars + color dot; the
 *       + and the ring persist, the ring's % number collapses)
 *
 * `forceCollapsed` (the side-chat panel / phone shell) skips measuring and
 * pins tier 1 — but the caller renders the single-icon toggle instead of the
 * pill there, so "collapsed hosts" keep the vertical-settings popup entry.
 */
export type ComposerRowTier = 0 | 1;

/** Card-width threshold under which the pill renders compact. Above it the
 *  pill stays expanded, but measured overflow can still promote (long labels
 *  — locale switches, long model ids — overflow the row before the
 *  threshold does). */
const COMPACT_BELOW_PX = 560;

/** After a promotion, the card must widen by at least this many px before
 *  the pill expands back — without hysteresis the decision flaps on every
 *  pixel around the boundary. */
const RESHOW_SLACK_PX = 24;

/**
 * Estimate how many additional horizontal pixels the row will need once all
 * collapsed or mid-transition `.composer-lblwrap` shells finish expanding to
 * their natural (clamped by `max-width`) width.
 *
 * Returns 0 when the row is already fully expanded. When `tier === 1` (compact)
 * or midway through the 360ms `0fr -> 1fr` grid transition, this lets us know
 * whether expanding WOULD overflow BEFORE committing `tier = 0`, preventing
 * expand-then-snap-back flicker and catching mid-transition overflow.
 */
function estimateCollapsedLabelsWidth(row: HTMLElement): number {
  let extra = 0;
  const labels = row.querySelectorAll<HTMLElement>(".composer-lblwrap > span");
  for (const span of labels) {
    const current = span.getBoundingClientRect().width;
    const cs = getComputedStyle(span);
    const maxW = Number.parseFloat(cs.maxWidth);
    const natural = Number.isFinite(maxW) ? Math.min(span.scrollWidth, maxW) : span.scrollWidth;
    if (natural > current + 0.5) {
      extra += natural - current;
      const seg = span.closest<HTMLElement>(".composer-minipill-seg");
      if (seg && Number.parseFloat(getComputedStyle(seg).columnGap || "0") < 1) {
        extra += 5; // 0.3125rem icon↔label gap restored on expand
      }
      if (span.closest(".composer-minipill-ringseg")) {
        const btn = span.closest("button");
        if (btn && Number.parseFloat(getComputedStyle(btn).columnGap || "0") < 1) {
          extra += 4; // gap-1 restored on expand
        }
      }
      const providerChip = span.closest<HTMLElement>(".composer-provider-chip");
      if (providerChip && providerChip.dataset.compact === "1") {
        extra += 16; // compact px-1.5 + gap-0 -> expanded px-2.5 + gap-1.5
      }
    }
  }
  return extra;
}

export function useComposerRowFit(forceCollapsed = false) {
  // Callback-ref state so DOM swaps (e.g. switching into/out of split-view's
  // ComposerPortal) automatically re-attach the ResizeObserver to the new nodes.
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  /** The composer card (the rounded input box) — the element whose width the
   *  COMPACT_BELOW_PX threshold is measured against. Attached by the caller
   *  to the card container so the decision tracks the box the user sees. */
  const [cardEl, setCardEl] = useState<HTMLDivElement | null>(null);
  const [tier, setTier] = useState<ComposerRowTier>(forceCollapsed ? 1 : 0);
  /** Card width at which the LAST overflow promotion happened; re-expanding
   *  requires clearing this + RESHOW_SLACK_PX. */
  const collapseAtRef = useRef(0);
  const overflowCollapsedRef = useRef(false);

  useLayoutEffect(() => {
    // Forced-compact hosts: no measuring, no observer.
    if (forceCollapsed) {
      if (tier !== 1) setTier(1);
      return;
    }

    if (!rowEl || !cardEl) return;

    const measure = () => {
      // Hidden composer (background tab / pending approval prompt with display:none):
      // skip so zero dimensions don't clobber the active tier or hysteresis state.
      if (cardEl.clientWidth <= 0 || rowEl.clientWidth <= 0) return;

      let next: ComposerRowTier = cardEl.clientWidth < COMPACT_BELOW_PX ? 1 : 0;
      // The overflow gate only holds the expansion back to the FULL pill:
      // an overflow promotion proves the expanded labels don't fit below
      // collapseAt, so re-expanding needs the slack; the compact pill bounds
      // its own width and is never gated.
      if (
        next === 0 &&
        tier === 1 &&
        overflowCollapsedRef.current &&
        cardEl.clientWidth <= collapseAtRef.current + RESHOW_SLACK_PX
      ) {
        next = 1;
      } else if (next === 0) {
        overflowCollapsedRef.current = false;
      }

      // Measured fit at tier 0: freeze the row and pill at their single-row
      // natural widths and check whether the left + right clusters overflow —
      // labels differ by locale, model name, and presence of ContextRing /
      // MicButton / Provider lock, so only content can tell.
      if (next === 0) {
        const chips = rowEl.querySelector<HTMLElement>(".composer-chips");
        const pill = rowEl.querySelector<HTMLElement>(".composer-minipill");
        if (pill && pill.offsetWidth > 0) {
          const prevWrap = rowEl.style.flexWrap;
          const prevChipsShrink = chips?.style.flexShrink ?? "";
          const prevChipsMinWidth = chips?.style.minWidth ?? "";
          const prevPillMinWidth = pill.style.minWidth;

          rowEl.style.flexWrap = "nowrap";
          if (chips) {
            chips.style.flexShrink = "0";
            chips.style.minWidth = "max-content";
          }
          pill.style.minWidth = "max-content";

          const rowStyle = getComputedStyle(rowEl);
          const padX =
            (Number.parseFloat(rowStyle.paddingLeft) || 0) +
            (Number.parseFloat(rowStyle.paddingRight) || 0);
          const colGap = Number.parseFloat(rowStyle.columnGap) || 0;
          const visibleChildren = Array.from(rowEl.children).filter(
            (el): el is HTMLElement => el instanceof HTMLElement && el.offsetWidth > 0,
          );
          let naturalContentWidth = padX;
          for (let i = 0; i < visibleChildren.length; i++) {
            naturalContentWidth += visibleChildren[i]!.getBoundingClientRect().width;
            if (i > 0) naturalContentWidth += colGap;
          }
          const pendingLabelGrowth = estimateCollapsedLabelsWidth(rowEl);

          const overflows =
            rowEl.scrollWidth > rowEl.clientWidth + 1 ||
            (chips !== null && chips.scrollWidth > chips.clientWidth + 1) ||
            naturalContentWidth + pendingLabelGrowth > rowEl.clientWidth + 1;

          rowEl.style.flexWrap = prevWrap;
          if (chips) {
            chips.style.flexShrink = prevChipsShrink;
            chips.style.minWidth = prevChipsMinWidth;
          }
          pill.style.minWidth = prevPillMinWidth;

          if (overflows) {
            overflowCollapsedRef.current = true;
            collapseAtRef.current = cardEl.clientWidth;
            next = 1;
          }
        }
      }
      if (next !== tier) setTier(next);
    };

    // Observe the row, the card, the pill (ContextRing / model / locale changes),
    // and every direct child of the row (so right-cluster changes like MicButton
    // or ProviderDropdown lock/width also re-trigger fit measurement).
    const ro = new ResizeObserver(measure);
    ro.observe(rowEl);
    ro.observe(cardEl);
    for (const child of Array.from(rowEl.children)) {
      if (child instanceof HTMLElement) ro.observe(child);
    }
    const pill = rowEl.querySelector<HTMLElement>(".composer-minipill");
    if (pill) ro.observe(pill);
    measure();
    return () => ro.disconnect();
  }, [tier, forceCollapsed, rowEl, cardEl]);

  return { rowRef: setRowEl, cardRef: setCardEl, tier };
}
