import { useEffect, useMemo, useState, type ReactNode } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useIsDarkTheme } from "@renderer/lib/theme.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { IconExternalLink } from "@renderer/lib/icons.js";
import {
  computeInlineHighlights,
  dedentDiffLines,
  type CharRange,
  type DiffLine,
} from "@renderer/lib/lineDiff.js";
import {
  highlightCodeLines,
  highlightCodeLinesSync,
  shikiLangForFilePath,
  type HighlightedCodeToken,
} from "./Markdown.js";

const FOLD_CONTEXT_LINES = 3;
const FOLD_MIN_HIDDEN_LINES = 4;
const HIGHLIGHT_CHAR_LIMIT = 80_000;

export type AnnotatedDiffRow = DiffLine & {
  index: number;
  oldNo: number | null;
  newNo: number | null;
};

type DisplaySegment =
  | { kind: "row"; row: AnnotatedDiffRow }
  | { kind: "gap"; id: number; rows: AnnotatedDiffRow[] };

/** Build a per-line record with old/new line numbers. A single pass keeps
 *  the numbering correct regardless of which side contributes to each
 *  line. The accumulator is local so the function is safe to call from
 *  any render without stateful side effects. */
export function annotateDiffWithLineNumbers(
  diff: ReadonlyArray<DiffLine>,
  startLine = 1,
): AnnotatedDiffRow[] {
  let oldNo = startLine - 1;
  let newNo = startLine - 1;
  return diff.map((d, index) => {
    const oldN = d.op === "insert" ? null : ++oldNo;
    const newN = d.op === "delete" ? null : ++newNo;
    return { ...d, index, oldNo: oldN, newNo: newN };
  });
}

/** Collapse long runs of unchanged lines into clickable gap segments while
 *  keeping `FOLD_CONTEXT_LINES` around every edit. */
function foldEqualSegments(rows: ReadonlyArray<AnnotatedDiffRow>): DisplaySegment[] {
  const out: DisplaySegment[] = [];
  let i = 0;
  const total = rows.length;

  while (i < total) {
    if (rows[i].op !== "equal") {
      out.push({ kind: "row", row: rows[i] });
      i++;
      continue;
    }

    const start = i;
    while (i < total && rows[i].op === "equal") i++;
    const end = i;
    const runLen = end - start;
    const isLeading = start === 0;
    const isTrailing = end === total;

    const keepBefore = isLeading ? 0 : FOLD_CONTEXT_LINES;
    const keepAfter = isTrailing ? 0 : FOLD_CONTEXT_LINES;
    const hiddenCount = runLen - keepBefore - keepAfter;

    if (hiddenCount >= FOLD_MIN_HIDDEN_LINES && !(isLeading && isTrailing)) {
      for (let k = start; k < start + keepBefore; k++) {
        out.push({ kind: "row", row: rows[k] });
      }
      const gapStart = start + keepBefore;
      const gapEnd = end - keepAfter;
      out.push({ kind: "gap", id: gapStart, rows: rows.slice(gapStart, gapEnd) });
      for (let k = gapEnd; k < end; k++) {
        out.push({ kind: "row", row: rows[k] });
      }
    } else {
      for (let k = start; k < end; k++) {
        out.push({ kind: "row", row: rows[k] });
      }
    }
  }
  return out;
}

/** Render a single diff line, combining optional Shiki syntax tokens with
 *  optional intra-line word-diff highlight ranges. */
function renderLineContent(
  text: string,
  tokens: ReadonlyArray<HighlightedCodeToken> | undefined,
  ranges: ReadonlyArray<CharRange> | undefined,
  highlightClass: string,
): ReactNode {
  if (text.length === 0) return "\u00A0";

  if (!tokens || tokens.length === 0) {
    if (!ranges || ranges.length === 0) return text;
    const parts: ReactNode[] = [];
    let cursor = 0;
    for (let r = 0; r < ranges.length; r++) {
      const [start, end] = ranges[r];
      if (start > cursor) {
        parts.push(text.slice(cursor, start));
      }
      if (end > start) {
        parts.push(
          <span key={r} className={highlightClass}>
            {text.slice(start, end)}
          </span>,
        );
      }
      cursor = end;
    }
    if (cursor < text.length) {
      parts.push(text.slice(cursor));
    }
    return parts;
  }

  if (!ranges || ranges.length === 0) {
    return tokens.map((tok, idx) => (
      <span key={idx} style={tok.color ? { color: tok.color } : undefined}>
        {tok.content}
      </span>
    ));
  }

  const parts: ReactNode[] = [];
  let pos = 0;
  let rIdx = 0;
  let segKey = 0;

  for (const tok of tokens) {
    const tokStart = pos;
    const tokEnd = pos + tok.content.length;
    pos = tokEnd;
    if (tok.content.length === 0) continue;

    while (rIdx < ranges.length && ranges[rIdx][1] <= tokStart) rIdx++;

    let cur = tokStart;
    let localR = rIdx;
    const colorStyle = tok.color ? { color: tok.color } : undefined;

    while (cur < tokEnd) {
      const range = localR < ranges.length ? ranges[localR] : undefined;
      if (!range || range[0] >= tokEnd) {
        parts.push(
          <span key={segKey++} style={colorStyle}>
            {tok.content.slice(cur - tokStart)}
          </span>,
        );
        cur = tokEnd;
      } else if (cur < range[0]) {
        parts.push(
          <span key={segKey++} style={colorStyle}>
            {tok.content.slice(cur - tokStart, range[0] - tokStart)}
          </span>,
        );
        cur = range[0];
      } else {
        const end = Math.min(tokEnd, range[1]);
        parts.push(
          <span key={segKey++} style={colorStyle} className={highlightClass}>
            {tok.content.slice(cur - tokStart, end - tokStart)}
          </span>,
        );
        cur = end;
        if (cur >= range[1]) localR++;
      }
    }
  }
  return parts;
}

interface HighlightBundle {
  key: string;
  oldTokens: HighlightedCodeToken[][];
  newTokens: HighlightedCodeToken[][];
}

/**
 * Lightweight unified diff renderer for chat Edit/Write cards and mobile
 * viewers:
 *  - Pure DOM (no Monaco editor instances or nested resize observers)
 *  - Word/token-level intra-line diff highlights on paired delete/insert rows
 *  - Optional Shiki syntax coloring reusing the shared highlighter singleton
 *  - Common leading indent stripping (dedent) for narrow chat drawers
 *  - Click-to-expand folding on long unchanged runs
 *  - Minimal chrome with hover-revealed "open full diff in editor" action
 */
export function DiffView({
  diff,
  filePath,
  label,
  onOpenInEditor,
  scrollClassName = "max-h-80",
  showLineNumbers: showLineNumbersProp,
  startLine = 1,
  dedent = true,
  foldContext = true,
}: {
  diff: ReadonlyArray<DiffLine>;
  /** Optional file path used to infer Shiki syntax highlighting language. */
  filePath?: string;
  /** Optional subtle caption shown above the diff (e.g. "Change #1", "New file"). */
  label?: string;
  /** Optional action to open the full side-by-side diff in the IDE editor. */
  onOpenInEditor?: () => void;
  /** Class controlling the scroll container's height. Overridable so
   *  full-screen consumers (the mobile viewer overlay) can fill the screen;
   *  defaults to the inline card height. */
  scrollClassName?: string;
  /** Explicit override for showing line numbers. Defaults to `sessionStore.diffShowLineNumbers`. */
  showLineNumbers?: boolean;
  /** 1-based starting line number for the first row of `diff`. Defaults to 1. */
  startLine?: number;
  /** Strip shared leading indentation across non-empty lines so deeply nested
   *  snippets fit comfortably in narrow chat columns. Defaults to `true`. */
  dedent?: boolean;
  /** Collapse long unchanged runs into clickable separator rows. Defaults to `true`. */
  foldContext?: boolean;
}) {
  const { t } = useI18n();
  const isDark = useIsDarkTheme();
  const storeShowLineNumbers = useSessionStore((s) => s.diffShowLineNumbers);
  const showLineNumbers = showLineNumbersProp ?? storeShowLineNumbers;

  const [expandedGaps, setExpandedGaps] = useState<ReadonlySet<number>>(() => new Set());
  useEffect(() => {
    setExpandedGaps(new Set());
  }, [diff]);

  const displayLines = useMemo(
    () => (dedent ? dedentDiffLines(diff).lines : diff),
    [diff, dedent],
  );

  const rows = useMemo(
    () => annotateDiffWithLineNumbers(displayLines, startLine),
    [displayLines, startLine],
  );

  const inlineHighlights = useMemo(
    () => computeInlineHighlights(displayLines),
    [displayLines],
  );

  const segments = useMemo(
    () =>
      foldContext
        ? foldEqualSegments(rows)
        : rows.map((row): DisplaySegment => ({ kind: "row", row })),
    [rows, foldContext],
  );

  // Build separate old / new source texts so multiline comments, strings, and
  // JSX stay syntactically intact when Shiki tokenizes them.
  const { oldCode, newCode, rowTokenSource } = useMemo(() => {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    const mapping: Array<{ side: "old" | "new"; lineIndex: number }> = new Array(
      displayLines.length,
    );
    for (let i = 0; i < displayLines.length; i++) {
      const line = displayLines[i];
      if (line.op === "insert") {
        mapping[i] = { side: "new", lineIndex: newLines.length };
        newLines.push(line.text);
      } else if (line.op === "delete") {
        mapping[i] = { side: "old", lineIndex: oldLines.length };
        oldLines.push(line.text);
      } else {
        mapping[i] = { side: "old", lineIndex: oldLines.length };
        oldLines.push(line.text);
        newLines.push(line.text);
      }
    }
    return {
      oldCode: oldLines.join("\n"),
      newCode: newLines.join("\n"),
      rowTokenSource: mapping,
    };
  }, [displayLines]);

  const lang = useMemo(() => shikiLangForFilePath(filePath), [filePath]);
  const canHighlight =
    lang !== "text" &&
    displayLines.length > 0 &&
    oldCode.length + newCode.length <= HIGHLIGHT_CHAR_LIMIT;
  const highlightKey = `${lang}:${isDark ? "d" : "l"}:${oldCode.length}:${newCode.length}:${oldCode.slice(0, 64)}:${newCode.slice(-64)}`;

  const syncBundle = useMemo<HighlightBundle | null>(() => {
    if (!canHighlight) return null;
    const oldTokens = oldCode.length > 0 ? highlightCodeLinesSync(oldCode, lang, isDark) : [];
    const newTokens = newCode.length > 0 ? highlightCodeLinesSync(newCode, lang, isDark) : [];
    if (oldTokens === null || newTokens === null) return null;
    return { key: highlightKey, oldTokens, newTokens };
  }, [canHighlight, oldCode, newCode, lang, isDark, highlightKey]);

  const [asyncBundle, setAsyncBundle] = useState<HighlightBundle | null>(null);

  useEffect(() => {
    if (!canHighlight || syncBundle) return;
    let cancelled = false;
    void Promise.all([
      oldCode.length > 0 ? highlightCodeLines(oldCode, lang, isDark) : Promise.resolve([]),
      newCode.length > 0 ? highlightCodeLines(newCode, lang, isDark) : Promise.resolve([]),
    ])
      .then(([oldTokens, newTokens]) => {
        if (!cancelled) {
          setAsyncBundle({ key: highlightKey, oldTokens, newTokens });
        }
      })
      .catch(() => {
        // Keep crisp plain monospace on highlighter failure.
      });
    return () => {
      cancelled = true;
    };
  }, [canHighlight, syncBundle, oldCode, newCode, lang, isDark, highlightKey]);

  const activeTokens =
    syncBundle ?? (asyncBundle && asyncBundle.key === highlightKey ? asyncBundle : null);

  if (diff.length === 0) {
    return (
      <div className="rounded-md border border-edge/50 bg-surface-card p-2 text-content-subtle [font-size:var(--chat-fs-xs)]">
        {t("chatStream.diff.noChanges")}
      </div>
    );
  }

  const renderRow = (row: AnnotatedDiffRow) => {
    const src = rowTokenSource[row.index];
    const lineTokens = activeTokens
      ? src.side === "old"
        ? activeTokens.oldTokens[src.lineIndex]
        : activeTokens.newTokens[src.lineIndex]
      : undefined;
    const ranges = inlineHighlights[row.index];

    const isDel = row.op === "delete";
    const isIns = row.op === "insert";
    const hasSyntax = Boolean(lineTokens && lineTokens.length > 0);

    const rowBg = isDel
      ? hasSyntax
        ? "bg-red-500/[0.11] dark:bg-red-500/[0.14]"
        : "bg-red-500/[0.11] text-red-700 dark:bg-red-500/[0.14] dark:text-red-300"
      : isIns
        ? hasSyntax
          ? "bg-emerald-500/[0.11] dark:bg-emerald-500/[0.14]"
          : "bg-emerald-500/[0.11] text-emerald-700 dark:bg-emerald-500/[0.14] dark:text-emerald-300"
        : hasSyntax
          ? "opacity-80"
          : "text-content-muted";

    const accentBorder = isDel
      ? "border-l-2 border-red-500/55"
      : isIns
        ? "border-l-2 border-emerald-500/55"
        : "border-l-2 border-transparent";

    const signColor = isDel
      ? "text-red-600/85 dark:text-red-400/90"
      : isIns
        ? "text-emerald-600/85 dark:text-emerald-400/90"
        : "text-transparent";

    const wordHighlightClass = isDel
      ? "rounded-[2px] bg-red-500/25 dark:bg-red-500/35"
      : "rounded-[2px] bg-emerald-500/25 dark:bg-emerald-500/35";

    return (
      <div
        key={row.index}
        className={cn("flex items-baseline whitespace-pre px-0.5", accentBorder, rowBg)}
      >
        {showLineNumbers && (
          <>
            <span className="w-8 shrink-0 select-none pr-1.5 text-right text-[10px] tabular-nums text-content-subtle/60">
              {row.oldNo ?? ""}
            </span>
            <span className="w-8 shrink-0 select-none border-r border-edge/35 pr-1.5 text-right text-[10px] tabular-nums text-content-subtle/60">
              {row.newNo ?? ""}
            </span>
          </>
        )}
        <span className={cn("w-5 shrink-0 select-none text-center", signColor)}>
          {isDel ? "−" : isIns ? "+" : " "}
        </span>
        <span className="flex-1 pr-3">
          {renderLineContent(row.text, lineTokens, ranges, wordHighlightClass)}
        </span>
      </div>
    );
  };

  return (
    <div className="group/diff relative overflow-hidden rounded-md border border-edge/50 bg-surface-card">
      {label && (
        <div className="flex items-center justify-between gap-2 border-b border-edge/40 bg-surface-muted/30 px-2.5 py-0.5 text-content-subtle [font-size:var(--chat-fs-xxs)]">
          <span className="truncate">{label}</span>
          {onOpenInEditor && (
            <button
              type="button"
              onClick={onOpenInEditor}
              title={t("chatStream.turnFiles.reviewDiff")}
              aria-label={t("chatStream.turnFiles.reviewDiff")}
              className="flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-content-subtle transition-colors hover:bg-surface-hover hover:text-accent"
            >
              <IconExternalLink size={11} />
            </button>
          )}
        </div>
      )}

      {!label && onOpenInEditor && (
        <button
          type="button"
          onClick={onOpenInEditor}
          title={t("chatStream.turnFiles.reviewDiff")}
          aria-label={t("chatStream.turnFiles.reviewDiff")}
          className="absolute right-1.5 top-1.5 z-10 flex items-center rounded border border-edge/60 bg-surface/90 p-1 text-content-muted opacity-0 shadow-xs backdrop-blur-xs transition-opacity hover:border-accent/40 hover:text-accent focus-visible:opacity-100 group-hover/diff:opacity-100"
        >
          <IconExternalLink size={12} />
        </button>
      )}

      <div
        className={cn(
          "overflow-auto font-mono leading-[1.55] [font-size:var(--chat-fs-xs)]",
          scrollClassName,
        )}
      >
        <div className="min-w-max py-1">
          {segments.map((seg) => {
            if (seg.kind === "row") return renderRow(seg.row);
            if (expandedGaps.has(seg.id)) {
              return seg.rows.map(renderRow);
            }
            return (
              <button
                key={`gap-${seg.id}`}
                type="button"
                onClick={() =>
                  setExpandedGaps((prev) => {
                    const next = new Set(prev);
                    next.add(seg.id);
                    return next;
                  })
                }
                className="flex w-full items-center gap-2 border-y border-edge/30 bg-surface-muted/25 px-3 py-0.5 text-left font-sans text-content-subtle transition-colors hover:bg-surface-muted/55 hover:text-content [font-size:var(--chat-fs-xxs)]"
              >
                <span className="select-none font-mono opacity-60">···</span>
                <span>{t("chatStream.diff.hiddenLines", { n: seg.rows.length })}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
