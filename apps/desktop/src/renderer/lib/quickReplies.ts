import {
  QuickRepliesConfigSchema,
  type Locale,
  type QuickRepliesConfig,
  type QuickReplyDisplayMode,
  type QuickReplyItem,
} from "@contracts/ipc";

/** Default persisted preference: enabled, collapsed composer top-right pill,
 *  using locale-aware built-in items. */
export const DEFAULT_QUICK_REPLIES_CONFIG: QuickRepliesConfig = {
  enabled: true,
  items: null,
  displayMode: "collapsed",
};

/** Resolve effective display mode; legacy rows missing `displayMode` default
 *  to "collapsed" (Scheme B1 composer top-right pill). */
export function resolveQuickReplyDisplayMode(
  config: QuickRepliesConfig,
): QuickReplyDisplayMode {
  return config.displayMode ?? "collapsed";
}

/** Maximum number of pinned items shown directly on the stream-tail bar. */
export const MAX_INLINE_QUICK_REPLIES = 6;

/** Maximum number of Alt+1..N keyboard shortcuts bound to the bar. */
export const MAX_SHORTCUT_QUICK_REPLIES = 5;

const DEFAULT_ITEMS_ZH: QuickReplyItem[] = [
  {
    id: "preset-agree",
    text: "同意，开始吧",
    action: "send",
    pinned: true,
  },
  {
    id: "preset-continue",
    text: "继续",
    action: "send",
    pinned: true,
  },
  {
    id: "preset-discuss",
    text: "先别改代码，再讨论下",
    action: "send",
    pinned: true,
  },
  {
    id: "preset-partial",
    text: "基本同意，不过：",
    action: "insert",
    pinned: true,
  },
  {
    id: "preset-disagree",
    text: "不对，我的意思是：",
    action: "insert",
    pinned: true,
  },
  {
    id: "preset-commit",
    text: "可以，帮我提交代码",
    action: "send",
    pinned: false,
  },
  {
    id: "preset-test",
    text: "跑一下测试验证看看",
    action: "send",
    pinned: false,
  },
  {
    id: "preset-summary",
    text: "总结一下刚才的改动",
    action: "send",
    pinned: false,
  },
];

const DEFAULT_ITEMS_EN: QuickReplyItem[] = [
  {
    id: "preset-agree",
    text: "Looks good, go ahead",
    action: "send",
    pinned: true,
  },
  {
    id: "preset-continue",
    text: "Continue",
    action: "send",
    pinned: true,
  },
  {
    id: "preset-discuss",
    text: "Hold off on editing code, let's discuss first",
    action: "send",
    pinned: true,
  },
  {
    id: "preset-partial",
    text: "Mostly agree, except: ",
    action: "insert",
    pinned: true,
  },
  {
    id: "preset-disagree",
    text: "Not quite, what I mean is: ",
    action: "insert",
    pinned: true,
  },
  {
    id: "preset-commit",
    text: "Looks good, please commit the changes",
    action: "send",
    pinned: false,
  },
  {
    id: "preset-test",
    text: "Run tests to verify",
    action: "send",
    pinned: false,
  },
  {
    id: "preset-summary",
    text: "Summarize the changes so far",
    action: "send",
    pinned: false,
  },
];

/** Built-in quick replies for the active UI locale. Returned array is a
 *  module-level constant so memoized consumers keep reference stability. */
export function getDefaultQuickReplies(locale: Locale): QuickReplyItem[] {
  return locale === "en" ? DEFAULT_ITEMS_EN : DEFAULT_ITEMS_ZH;
}

/** Resolve the effective quick-reply list: user-customized items if present,
 *  otherwise the locale's built-in defaults. */
export function resolveQuickReplies(
  config: QuickRepliesConfig,
  locale: Locale,
): QuickReplyItem[] {
  return config.items ?? getDefaultQuickReplies(locale);
}

/** Safely parse a persisted `ui.quickReplies` JSON blob. Malformed or absent
 *  rows silently fall back to `DEFAULT_QUICK_REPLIES_CONFIG`. */
export function parseQuickRepliesConfig(
  raw: string | null | undefined,
): QuickRepliesConfig {
  if (!raw) return DEFAULT_QUICK_REPLIES_CONFIG;
  try {
    const parsed = QuickRepliesConfigSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return {
        ...parsed.data,
        displayMode: parsed.data.displayMode ?? "collapsed",
      };
    }
  } catch {
    // Ignore corrupted JSON and fall back to defaults.
  }
  return DEFAULT_QUICK_REPLIES_CONFIG;
}

/** Display text shown on a quick-reply pill. */
export function quickReplyDisplayLabel(item: QuickReplyItem): string {
  const lbl = item.label?.trim();
  if (lbl) return lbl;
  return item.text.replace(/\{cursor\}/g, "").trim() || item.text;
}

/** Strip an optional `{cursor}` placeholder and report its character offset in
 *  the resulting plain text (null if no placeholder is present). */
export function splitCursorPlaceholder(text: string): {
  cleanText: string;
  cursorOffset: number | null;
} {
  const marker = "{cursor}";
  const idx = text.indexOf(marker);
  if (idx === -1) return { cleanText: text, cursorOffset: null };
  return {
    cleanText: text.slice(0, idx) + text.slice(idx + marker.length).replace(/\{cursor\}/g, ""),
    cursorOffset: idx,
  };
}

/** Generate a compact unique ID for a newly created quick-reply item. */
export function createQuickReplyId(): string {
  return `qr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
