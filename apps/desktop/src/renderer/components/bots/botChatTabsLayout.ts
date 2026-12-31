/**
 * Pure width-budget calculation for BotChatTabs (Scheme A).
 *
 * Keeps the Home tab pinned first, guarantees the active non-home tab remains
 * visible whenever space allows, preserves stable creation order among visible
 * tabs, and folds overflowing tabs into the searchable `⌄ N` dropdown.
 */
export interface BotTabLayoutItem {
  id: string;
  isHome: boolean;
  width: number;
  running: boolean;
  pending: boolean;
}

export interface BotTabLayoutInput {
  items: ReadonlyArray<BotTabLayoutItem>;
  activeId: string;
  maxTrackWidth: number;
  /** Whether the `⌄ N` overflow trigger button is rendered. */
  showOverflowTrigger: boolean;
  /** Total chat count shown inside `⌄ N` (open + archived). */
  totalCount: number;
}

export interface BotTabLayoutResult {
  visibleIds: string[];
  hiddenIds: string[];
  hiddenCount: number;
  hiddenRunning: boolean;
  hiddenPending: boolean;
}

const TRACK_CHROME_PX = 8; // p-[2px] * 2 + 1px borders + 2px safety margin
const ITEM_GAP_PX = 2; // gap-0.5
const PLUS_BUTTON_PX = 22;
const SEP_PX = 5; // mx-0.5 + 1px divider
const MIN_ACTIVE_TAB_PX = 64;

/** Conservative pill width estimate for CJK/ASCII mixed labels without DOM churn. */
export function estimateBotTabWidth(label: string, opts: { isHome: boolean; isCloseable: boolean }): number {
  let textPx = 0;
  for (const ch of label) {
    // Full-width / CJK glyphs roughly 11.5px; ASCII / narrow roughly 6.6px.
    textPx += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6]/.test(ch)
      ? 11.5
      : 6.6;
  }
  const iconAndPadding = 18 + 16; // px-2.5/2 + icon + gap
  const closeSlot = opts.isCloseable ? 18 : 0;
  const raw = Math.ceil(iconAndPadding + textPx + closeSlot);
  if (opts.isHome) return Math.max(66, Math.min(118, raw));
  return Math.max(78, Math.min(152, raw));
}

export function computeBotTabTrackBudget(headerWidth: number, leftWidth: number, rightWidth: number): number {
  if (headerWidth <= 0) return 380;
  if (headerWidth <= 780) {
    // Mirrors `@container bot-hdr (max-width: 780px)` grid: `auto minmax(0, 1fr) auto` with gap 8px & px-3.
    const free = headerWidth - leftWidth - rightWidth - 40;
    return Math.max(150, Math.floor(free));
  }
  // Mirrors `minmax(0, 1fr) auto minmax(0, 1fr)` with comfortable side margins.
  return Math.max(220, Math.min(540, Math.floor(headerWidth * 0.5)));
}

/** Width budget for flat regular-style Bot tabs mounted in the desktop Titlebar. */
export function computeBotTitlebarTabBudget(
  centerWidth: number,
  rightActionsWidth: number,
  leadingWidth = 0,
  workersWidth = 0,
): number {
  if (centerWidth <= 0) return 420;
  // Reserve min 44px drag spacer + gaps (8px * 2) + optional leading delegated chip
  // + optional right-side Worker inspection chip strip.
  const workersReserve = workersWidth > 0 ? workersWidth + 10 : 0;
  const free = centerWidth - rightActionsWidth - leadingWidth - workersReserve - 60;
  return Math.max(104, Math.floor(free));
}

/** Width budget for Bot conversation tabs mounted inside the center pane's
 *  `BotContactHeader` editor bar (no 44px window-drag spacer needed). */
export function computeBotEditorBarTabBudget(
  barWidth: number,
  leftWidth: number,
  rightActionsWidth: number,
  workersWidth = 0,
): number {
  if (barWidth <= 0) return 420;
  const workersReserve = workersWidth > 0 ? workersWidth + 8 : 0;
  // Reserve horizontal padding (px-2.5 = 20px), divider/gaps (~20px), and breathing room (8px).
  const free = barWidth - leftWidth - rightActionsWidth - workersReserve - 48;
  return Math.max(96, Math.floor(free));
}

export function computeVisibleBotTabs(input: BotTabLayoutInput): BotTabLayoutResult {
  const { items, activeId, maxTrackWidth, showOverflowTrigger, totalCount } = input;
  if (items.length === 0) {
    return {
      visibleIds: [],
      hiddenIds: [],
      hiddenCount: 0,
      hiddenRunning: false,
      hiddenPending: false,
    };
  }

  const home = items.find((it) => it.isHome) ?? null;
  const others = items.filter((it) => !it.isHome);
  const overflowBtnPx = showOverflowTrigger ? (totalCount >= 10 ? 48 : 42) + ITEM_GAP_PX : 0;
  const fixedChrome =
    TRACK_CHROME_PX +
    (home ? home.width + ITEM_GAP_PX : 0) +
    SEP_PX +
    PLUS_BUTTON_PX +
    overflowBtnPx;

  let budget = maxTrackWidth - fixedChrome;
  const selected = new Set<string>();
  const activeOther = others.find((it) => it.id === activeId) ?? null;

  // Always reserve room for the active non-home tab when possible (CSS truncates if tight).
  if (activeOther && budget >= MIN_ACTIVE_TAB_PX) {
    selected.add(activeOther.id);
    budget -= Math.min(activeOther.width, Math.max(MIN_ACTIVE_TAB_PX, budget)) + ITEM_GAP_PX;
  }

  for (const it of others) {
    if (selected.has(it.id)) continue;
    const need = it.width + ITEM_GAP_PX;
    if (budget >= need) {
      selected.add(it.id);
      budget -= need;
    }
  }

  const visibleIds: string[] = [];
  if (home) visibleIds.push(home.id);
  const hiddenIds: string[] = [];
  let hiddenRunning = false;
  let hiddenPending = false;
  for (const it of others) {
    if (selected.has(it.id)) {
      visibleIds.push(it.id);
    } else {
      hiddenIds.push(it.id);
      if (it.running) hiddenRunning = true;
      if (it.pending) hiddenPending = true;
    }
  }

  return {
    visibleIds,
    hiddenIds,
    hiddenCount: hiddenIds.length,
    hiddenRunning,
    hiddenPending,
  };
}
