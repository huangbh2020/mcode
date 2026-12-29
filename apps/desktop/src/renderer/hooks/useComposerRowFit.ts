import { useLayoutEffect, useRef, useState } from "react";

/**
 * Composer action-row compactness tier. The mini pill is the ONLY inline
 * presentation of the session-config controls — attach "+", model(+effort),
 * permission and the context ring all live in it at every width. Instead of
 * collapsing every label at once, the row degrades progressively by
 * ACTUAL measured width so the model name stays readable whenever space allows:
 *
 *   0 — full expanded (model + effort, permission, ring %, provider labels)
 *   1 — model-first compact (model name stays visible, truncating smoothly;
 *       effort folds first if needed so the model name isn't squeezed;
 *       permission, ring % and provider collapse to icons)
 *   2 — full compact (all labels collapse to icons; only when there isn't
 *       enough room left for a readable model name)
 *
 * `forceCollapsed` (the side-chat panel / phone shell) skips measuring and
 * pins tier 1 — mobile pairs it with `keepModelLabel`, while the side-chat
 * panel renders the single-icon toggle instead of the pill.
 */
export type ComposerRowTier = 0 | 1 | 2;

/** Matches `max-w-[160px]` on the model label span in ModelDropdown. */
const MODEL_LABEL_MAX_PX = 160;

/** Minimum horizontal space (px) for the model name in tier 1 before
 *  collapsing completely to icons-only tier 2. */
const MIN_MODEL_LABEL_PX = 60;

/** Minimum room (px) reserved for the model name before also displaying the
 *  `· effort` suffix alongside it in tier 1. */
const MIN_MODEL_WITH_EFFORT_PX = 72;

/** Hysteresis slack (px) required before expanding back up to a roomier tier
 *  or re-showing the effort suffix, preventing oscillation near boundaries. */
const RESHOW_SLACK_PX = 16;

/** Measure the outer `.composer-lblwrap > span` shells inside `row` and compute
 *  exact baseline (all labels collapsed) and full-expanded widths, immune to
 *  mid-transition `0fr <-> 1fr` animations. */
function measureRowBudgets(row: HTMLElement): {
  available: number;
  baseWidth: number;
  fullWidth: number;
  modelNameWidth: number;
  effortWidth: number;
  modelIconGap: number;
  hasModelSeg: boolean;
} {
  const rowStyle = getComputedStyle(row);
  const padX =
    (Number.parseFloat(rowStyle.paddingLeft) || 0) +
    (Number.parseFloat(rowStyle.paddingRight) || 0);
  const borderX =
    (Number.parseFloat(rowStyle.borderLeftWidth) || 0) +
    (Number.parseFloat(rowStyle.borderRightWidth) || 0);
  const colGap = Number.parseFloat(rowStyle.columnGap) || 0;
  // Exact sub-pixel inner width (avoids `clientWidth` integer rounding up).
  const available = row.getBoundingClientRect().width - borderX;

  const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const containerEl = row.closest<HTMLElement>("[data-chat-root]");
  const isNarrowContainer = containerEl
    ? containerEl.getBoundingClientRect().width < 30 * rootFontSize
    : false;
  const modelIconGap = 0.3125 * rootFontSize; // 0.3125rem icon↔label gap

  const visibleChildren = Array.from(row.children).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && el.offsetWidth > 0,
  );
  let naturalRowWidth = padX;
  for (let i = 0; i < visibleChildren.length; i++) {
    naturalRowWidth += visibleChildren[i]!.getBoundingClientRect().width;
    if (i > 0) naturalRowWidth += colGap;
  }

  const modelNameSpan = row.querySelector<HTMLElement>(".composer-model-name");
  const effortInner = row.querySelector<HTMLElement>(".composer-effort-wrap > span");
  const modelNameRectW = modelNameSpan ? modelNameSpan.getBoundingClientRect().width : 0;
  const effortRectW = effortInner ? effortInner.getBoundingClientRect().width : 0;
  // `scrollWidth` is rounded to an integer and can under-report by up to 0.5px;
  // prefer exact float rect width when visible, and pad collapsed `scrollWidth`
  // so `fullWidth` never underestimates and triggers overflow.
  const modelNameWidth = modelNameSpan
    ? Math.max(modelNameRectW, modelNameSpan.scrollWidth + (modelNameRectW < 1 ? 0.5 : 0))
    : 0;
  const effortWidth = effortInner
    ? Math.max(effortRectW, effortInner.scrollWidth + (effortRectW < 1 ? 0.5 : 0))
    : 0;
  const hasModelSeg = modelNameSpan !== null;

  let currentLabelsAndGaps = 0;
  let fullLabelsAndGaps = 0;

  const labels = row.querySelectorAll<HTMLElement>(".composer-lblwrap > span");
  for (const span of labels) {
    const current = span.getBoundingClientRect().width;
    const isModel = span.closest(".composer-minipill-model-seg") !== null;
    const cs = getComputedStyle(span);
    const maxW = Number.parseFloat(cs.maxWidth);
    const rawNatural = Math.max(current, span.scrollWidth + (current < 1 ? 0.5 : 0));
    const natural = isModel
      ? Math.min(modelNameWidth + effortWidth, MODEL_LABEL_MAX_PX)
      : Number.isFinite(maxW)
        ? Math.min(rawNatural, maxW)
        : rawNatural;

    let gapCurrent = 0;
    let gapExpanded = 0;
    const seg = span.closest<HTMLElement>(".composer-minipill-seg");
    if (seg) {
      gapCurrent = Number.parseFloat(getComputedStyle(seg).columnGap) || 0;
      gapExpanded = modelIconGap;
    } else if (span.closest(".composer-minipill-ringseg")) {
      const btn = span.closest("button");
      gapCurrent = btn ? Number.parseFloat(getComputedStyle(btn).columnGap) || 0 : 0;
      gapExpanded = 0.25 * rootFontSize; // gap-1
    } else {
      const providerChip = span.closest<HTMLElement>(".composer-provider-chip");
      if (providerChip) {
        const chipStyle = getComputedStyle(providerChip);
        const lblWrap = span.parentElement;
        // Include SVG icon children (SVGElement is not an HTMLElement!) so
        // flex gap counts and trailing lock-icon margins are measured accurately.
        const children = Array.from(providerChip.children);
        const gapCount = Math.max(0, children.length - 1);
        const lastChild = children[children.length - 1];
        const hasTrailingIcon = lastChild !== undefined && lastChild !== lblWrap;
        const lastMarginCurrent = hasTrailingIcon
          ? Number.parseFloat(getComputedStyle(lastChild).marginLeft) || 0
          : 0;
        const curPadX =
          (Number.parseFloat(chipStyle.paddingLeft) || 0) +
          (Number.parseFloat(chipStyle.paddingRight) || 0);
        const curColGap = Number.parseFloat(chipStyle.columnGap) || 0;
        const curExtra = curPadX + curColGap * gapCount + lastMarginCurrent;

        // Compact baseline matches `.composer-provider-chip[data-compact="1"]`:
        // 0.375rem × 2 padding, gap 0, and 0.25rem margin before trailing lock icon.
        const compactExtra = 0.75 * rootFontSize + (hasTrailingIcon ? 0.25 * rootFontSize : 0);
        // Expanded matches `px-2.5 gap-1.5`, with `@container (width < 30rem)`
        // tightening `.composer-chip` horizontal padding to 0.375rem × 2.
        const expandedPadX = (isNarrowContainer ? 0.75 : 1.25) * rootFontSize;
        const expandedExtra = expandedPadX + 0.375 * rootFontSize * gapCount;

        gapCurrent = curExtra - compactExtra;
        gapExpanded = expandedExtra - compactExtra;
      }
    }

    currentLabelsAndGaps += current + gapCurrent;
    fullLabelsAndGaps += natural + gapExpanded;
  }

  const baseWidth = naturalRowWidth - currentLabelsAndGaps;
  const fullWidth = baseWidth + fullLabelsAndGaps;
  return { available, baseWidth, fullWidth, modelNameWidth, effortWidth, modelIconGap, hasModelSeg };
}

export function useComposerRowFit(forceCollapsed = false) {
  // Callback-ref state so DOM swaps (e.g. switching into/out of split-view's
  // ComposerPortal) automatically re-attach the ResizeObserver to the new nodes.
  const [rowEl, setRowEl] = useState<HTMLDivElement | null>(null);
  /** The composer card (the rounded input box). */
  const [cardEl, setCardEl] = useState<HTMLDivElement | null>(null);
  const [tier, setTier] = useState<ComposerRowTier>(forceCollapsed ? 1 : 0);
  const [hideEffort, setHideEffort] = useState(false);

  // Refs keep current hysteresis state readable inside the observer callback
  // without putting `[tier, hideEffort]` in `useLayoutEffect` deps (which tore
  // down and re-attached ResizeObserver + MutationObserver on every tier flip).
  const tierRef = useRef<ComposerRowTier>(tier);
  tierRef.current = tier;
  const hideEffortRef = useRef<boolean>(hideEffort);
  hideEffortRef.current = hideEffort;

  useLayoutEffect(() => {
    // Forced-compact hosts (side-chat / mobile): no measuring, no observer.
    if (forceCollapsed) {
      if (tierRef.current !== 1) {
        tierRef.current = 1;
        setTier(1);
      }
      if (hideEffortRef.current) {
        hideEffortRef.current = false;
        setHideEffort(false);
      }
      return;
    }

    if (!rowEl || !cardEl) return;

    let measuring = false;
    const measure = () => {
      if (measuring) return;
      // Hidden composer (background tab / pending approval prompt with display:none):
      // skip so zero dimensions don't clobber the active tier.
      if (cardEl.clientWidth <= 0 || rowEl.clientWidth <= 0) return;

      const chips = rowEl.querySelector<HTMLElement>(".composer-chips");
      const pill = rowEl.querySelector<HTMLElement>(".composer-minipill");
      if (!pill || pill.offsetWidth <= 0) return;
      const modelSeg = rowEl.querySelector<HTMLElement>(".composer-minipill-model-seg");

      measuring = true;
      let budgets: ReturnType<typeof measureRowBudgets>;
      try {
        const prevWrap = rowEl.style.flexWrap;
        const prevChipsFlex = chips?.style.flex ?? "";
        const prevChipsMinWidth = chips?.style.minWidth ?? "";
        const prevPillFlex = pill.style.flex;
        const prevPillMinWidth = pill.style.minWidth;
        const prevModelFlex = modelSeg?.style.flex ?? "";
        const prevModelMaxWidth = modelSeg?.style.maxWidth ?? "";

        rowEl.style.flexWrap = "nowrap";
        if (chips) {
          chips.style.flex = "0 0 auto";
          chips.style.minWidth = "max-content";
        }
        pill.style.flex = "0 0 auto";
        pill.style.minWidth = "max-content";
        if (modelSeg) {
          modelSeg.style.flex = "0 0 auto";
          modelSeg.style.maxWidth = "none";
        }

        budgets = measureRowBudgets(rowEl);

        rowEl.style.flexWrap = prevWrap;
        if (chips) {
          chips.style.flex = prevChipsFlex;
          chips.style.minWidth = prevChipsMinWidth;
        }
        pill.style.flex = prevPillFlex;
        pill.style.minWidth = prevPillMinWidth;
        if (modelSeg) {
          modelSeg.style.flex = prevModelFlex;
          modelSeg.style.maxWidth = prevModelMaxWidth;
        }
      } finally {
        measuring = false;
      }

      const {
        available,
        baseWidth,
        fullWidth,
        modelNameWidth,
        effortWidth,
        modelIconGap,
        hasModelSeg,
      } = budgets;

      // Space remaining for the model label text (minus icon↔label gap)
      // when all secondary labels (permission / ring % / provider) are folded.
      const modelRoom = available - baseWidth - modelIconGap;

      const curTier = tierRef.current;
      const curHideEffort = hideEffortRef.current;
      let next: ComposerRowTier;
      const tier0Threshold = curTier > 0 ? fullWidth + RESHOW_SLACK_PX : fullWidth + 1;
      const tier1Threshold = curTier === 2 ? MIN_MODEL_LABEL_PX + RESHOW_SLACK_PX : MIN_MODEL_LABEL_PX;
      if (available >= tier0Threshold) {
        next = 0;
      } else if (hasModelSeg && modelRoom >= tier1Threshold) {
        next = 1;
      } else {
        next = 2;
      }

      // In tier 1, fold the `· effort` suffix if showing it would squeeze
      // the model name below a readable width.
      let nextHideEffort = false;
      if (next === 1 && effortWidth > 0) {
        const needed = Math.min(modelNameWidth, MIN_MODEL_WITH_EFFORT_PX) + effortWidth;
        const showEffortThreshold = curHideEffort ? needed + 12 : needed;
        nextHideEffort = modelRoom < showEffortThreshold;
      }

      if (next !== curTier) {
        tierRef.current = next;
        setTier(next);
      }
      if (nextHideEffort !== curHideEffort) {
        hideEffortRef.current = nextHideEffort;
        setHideEffort(nextHideEffort);
      }
    };

    let rafId: number | null = null;
    const scheduleMeasure = () => {
      if (measuring || rafId !== null) return;
      if (cardEl.clientWidth <= 0 || rowEl.clientWidth <= 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        measure();
      });
    };

    // Measure once synchronously before attaching observers so initial visible
    // paint lands on the right tier without triggering an immediate RO loop.
    measure();

    // Route ResizeObserver through rAF (`scheduleMeasure`) instead of mutating
    // inline styles + reading layout synchronously inside the RO callback
    // (which caused `ResizeObserver loop completed` warnings and longtasks).
    const ro = new ResizeObserver(scheduleMeasure);
    const observed = new Set<Element>();
    const observeOnce = (el: Element | null) => {
      if (el && !observed.has(el)) {
        observed.add(el);
        ro.observe(el);
      }
    };
    const syncObserved = () => {
      observeOnce(rowEl);
      observeOnce(cardEl);
      for (const child of Array.from(rowEl.children)) {
        if (child instanceof HTMLElement) observeOnce(child);
      }
      observeOnce(rowEl.querySelector(".composer-minipill"));
      observeOnce(rowEl.querySelector(".composer-minipill-model-seg"));
    };
    syncObserved();

    const mo = new MutationObserver((records) => {
      if (records.some((r) => r.type === "childList")) {
        syncObserved();
      }
      scheduleMeasure();
    });
    mo.observe(rowEl, { childList: true, subtree: true, characterData: true });

    let cancelled = false;
    void document.fonts?.ready?.then(() => {
      if (!cancelled) scheduleMeasure();
    });

    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro.disconnect();
      mo.disconnect();
    };
  }, [forceCollapsed, rowEl, cardEl]);

  return { rowRef: setRowEl, cardRef: setCardEl, tier, hideEffort };
}
