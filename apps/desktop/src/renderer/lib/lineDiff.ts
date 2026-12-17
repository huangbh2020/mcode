/**
 * Line-level diff using the LCS (longest common subsequence) table.
 *
 * Why LCS and not Myers: file-level Edit snippets from Claude are small
 * (typically < 200 lines) so the O(n*m) memory cost is trivial. LCS is
 * ~40 lines, dead-obvious to audit, and gives the standard "diff" output
 * users expect from a code-review tool: kept lines, removed lines
 * (red), added lines (green).
 *
 * Output: a flat list of `{op, text}` in old-then-new order, suitable
 * for rendering as a single column. `equal` lines have no prefix; the
 * caller decides the visual prefix (+/-/space).
 */

export type DiffOp = "equal" | "delete" | "insert";
export interface DiffLine {
  op: DiffOp;
  text: string;
}

/** Maximum LCS DP table cells (~1 MB of Int32Array). Beyond this ceiling we
 *  fall back to delete-all + insert-all on the differing middle slice so a
 *  huge full-file diff (e.g. a 7,000-line file edited across top and bottom)
 *  never allocates hundreds of MB or freezes the renderer main thread. */
const LCS_CELL_BUDGET = 250_000;

/** Compute a line-level diff from `oldText` to `newText`. Empty lines
 *  are preserved (a blank line in the source is a real unit).
 *
 *  Trims identical prefix/suffix lines first (they belong to every LCS, so
 *  output is 100% equivalent while typical edits on large files shrink from
 *  thousands of lines to a handful) and bounds the remaining DP table by
 *  {@link LCS_CELL_BUDGET}. */
export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const totalOld = oldLines.length;
  const totalNew = newLines.length;
  if (totalOld === 0 && totalNew === 0) return [];

  let prefix = 0;
  const minLen = Math.min(totalOld, totalNew);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[totalOld - 1 - suffix] === newLines[totalNew - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, totalOld - suffix);
  const midNew = newLines.slice(prefix, totalNew - suffix);
  const m = midOld.length;
  const n = midNew.length;

  const midOut: DiffLine[] = [];
  if (m === 0) {
    for (let j = 0; j < n; j++) midOut.push({ op: "insert", text: midNew[j] });
  } else if (n === 0) {
    for (let i = 0; i < m; i++) midOut.push({ op: "delete", text: midOld[i] });
  } else if (m * (n + 1) > LCS_CELL_BUDGET) {
    for (let i = 0; i < m; i++) midOut.push({ op: "delete", text: midOld[i] });
    for (let j = 0; j < n; j++) midOut.push({ op: "insert", text: midNew[j] });
  } else {
    // Build the LCS length table on the differing middle slice only.
    const cols = n + 1;
    const lcs = new Int32Array((m + 1) * cols);
    for (let i = 1; i <= m; i++) {
      for (let j = 1; j <= n; j++) {
        if (midOld[i - 1] === midNew[j - 1]) {
          lcs[i * cols + j] = lcs[(i - 1) * cols + (j - 1)] + 1;
        } else {
          const up = lcs[(i - 1) * cols + j];
          const left = lcs[i * cols + (j - 1)];
          lcs[i * cols + j] = up > left ? up : left;
        }
      }
    }

    // Backtrace from (m, n) to (0, 0), pushing ops in reverse.
    let i = m;
    let j = n;
    while (i > 0 && j > 0) {
      if (midOld[i - 1] === midNew[j - 1]) {
        midOut.push({ op: "equal", text: midOld[i - 1] });
        i--;
        j--;
      } else if (lcs[(i - 1) * cols + j] > lcs[i * cols + (j - 1)]) {
        midOut.push({ op: "delete", text: midOld[i - 1] });
        i--;
      } else {
        midOut.push({ op: "insert", text: midNew[j - 1] });
        j--;
      }
    }
    while (i > 0) {
      midOut.push({ op: "delete", text: midOld[i - 1] });
      i--;
    }
    while (j > 0) {
      midOut.push({ op: "insert", text: midNew[j - 1] });
      j--;
    }
    midOut.reverse();
  }

  if (prefix === 0 && suffix === 0) return midOut;

  const out: DiffLine[] = new Array(prefix + midOut.length + suffix);
  let k = 0;
  for (let i = 0; i < prefix; i++) out[k++] = { op: "equal", text: oldLines[i] };
  for (let i = 0; i < midOut.length; i++) out[k++] = midOut[i];
  for (let i = totalOld - suffix; i < totalOld; i++) out[k++] = { op: "equal", text: oldLines[i] };
  return out;
}

/** Tally inserts and deletes for a quick "+N -M" summary badge. */
export function diffSummary(diff: ReadonlyArray<DiffLine>): { adds: number; dels: number } {
  let adds = 0;
  let dels = 0;
  for (const d of diff) {
    if (d.op === "insert") adds++;
    else if (d.op === "delete") dels++;
  }
  return { adds, dels };
}

/** Parse a unified diff / patch string (e.g. Codex `fileChange.changes[].diff`)
 *  into the flat `DiffLine[]` consumed by `DiffView`. File headers (`---`/`+++`/
 *  `diff --git`/`index`) and hunk markers (`@@ ... @@`) are stripped so the
 *  output matches `lineDiff()`. */
export function parseUnifiedDiff(patch: string): DiffLine[] {
  const lines = splitLines(patch);
  const out: DiffLine[] = [];
  for (const line of lines) {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("@@ ") ||
      line === "\\ No newline at end of file"
    ) {
      continue;
    }
    if (line.startsWith("+")) {
      out.push({ op: "insert", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      out.push({ op: "delete", text: line.slice(1) });
    } else if (line.startsWith(" ")) {
      out.push({ op: "equal", text: line.slice(1) });
    } else {
      out.push({ op: "equal", text: line });
    }
  }
  return out;
}

/** Split text on `\n` while preserving empty trailing lines (so a file
 *  ending with `\n` doesn't get a phantom empty last line, but a blank
 *  line in the middle of the file does show up as an empty string).
 *  Matches what most diff tools do: drop a single trailing empty that
 *  comes from the final newline. */
function splitLines(s: string): string[] {
  if (s === "") return [];
  const parts = s.split("\n");
  // If the text ends with `\n`, split produces a trailing "" — drop it
  // so an "old == new" file of just "\n" diffs to empty.
  if (parts.length > 0 && parts[parts.length - 1] === "" && s.endsWith("\n")) {
    parts.pop();
  }
  return parts;
}

/** Fast prefix/suffix-trimmed diff summary for large files: strips identical
 *  head/tail lines before running LCS, keeping only `contextLines` of context
 *  around changes. Also estimates visible collapsed line count. */
export function analyzeCompactDiff(
  original: string,
  modified: string,
  contextLines = 3,
): {
  diff: DiffLine[];
  adds: number;
  dels: number;
  visibleLines: number;
  hasCollapsibleContext: boolean;
  startLine: number;
} {
  const oldLines = splitLines(original);
  const newLines = splitLines(modified);
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const midDiff: DiffLine[] =
    midOld.length * midNew.length <= 250_000
      ? lineDiff(midOld.join("\n"), midNew.join("\n"))
      : [
          ...midOld.map((text): DiffLine => ({ op: "delete", text })),
          ...midNew.map((text): DiffLine => ({ op: "insert", text })),
        ];

  const { adds, dels } = diffSummary(midDiff);

  const leadCtx = oldLines
    .slice(Math.max(0, prefix - contextLines), prefix)
    .map((text): DiffLine => ({ op: "equal", text }));
  const tailCtx = oldLines
    .slice(oldLines.length - suffix, Math.min(oldLines.length, oldLines.length - suffix + contextLines))
    .map((text): DiffLine => ({ op: "equal", text }));
  const diff = [...leadCtx, ...midDiff, ...tailCtx];

  let visibleLines = 0;
  let equalRun = 0;
  let hasInnerCollapse = false;
  for (const d of midDiff) {
    if (d.op === "equal") {
      equalRun++;
    } else {
      if (equalRun > 0) {
        if (equalRun > contextLines * 2 + 3) hasInnerCollapse = true;
        visibleLines += equalRun > contextLines * 2 + 1 ? contextLines * 2 + 1 : equalRun;
        equalRun = 0;
      }
      visibleLines++;
    }
  }
  if (equalRun > 0) {
    if (equalRun > contextLines * 2 + 3) hasInnerCollapse = true;
    visibleLines += equalRun > contextLines * 2 + 1 ? contextLines * 2 + 1 : equalRun;
  }
  visibleLines += leadCtx.length + tailCtx.length;
  const hasCollapsibleContext =
    prefix > contextLines + 3 || suffix > contextLines + 3 || hasInnerCollapse;
  const startLine = Math.max(0, prefix - contextLines) + 1;

  return { diff, adds, dels, visibleLines, hasCollapsibleContext, startLine };
}

/** Half-open character range `[start, end)` within a single diff line. */
export type CharRange = readonly [start: number, end: number];

interface LineToken {
  text: string;
  start: number;
  end: number;
}

const WORD_TOKEN_RE = /[\p{L}\p{N}_$]+|\s+|[^\s\p{L}\p{N}_$]/gu;
const INLINE_DIFF_MAX_LINE_LEN = 2000;
const INLINE_DIFF_CELL_BUDGET = 40_000;

function tokenizeForInlineDiff(line: string): LineToken[] {
  const tokens: LineToken[] = [];
  WORD_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = WORD_TOKEN_RE.exec(line)) !== null) {
    tokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

function mergeRanges(tokens: ReadonlyArray<LineToken>, changedFlags: Uint8Array): CharRange[] {
  const ranges: CharRange[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!changedFlags[i]) continue;
    const tok = tokens[i];
    const last = ranges[ranges.length - 1];
    if (last && last[1] === tok.start) {
      ranges[ranges.length - 1] = [last[0], tok.end];
    } else {
      ranges.push([tok.start, tok.end]);
    }
  }
  return ranges;
}

/** Compute word/token-level changed character ranges between a paired deleted
 *  line and inserted line. Returns empty ranges when the two lines share too
 *  little structure (< 25% of non-whitespace length) so completely rewritten
 *  lines stay visually calm instead of highlighting the entire row. */
export function inlineWordDiff(
  oldLine: string,
  newLine: string,
): { oldRanges: CharRange[]; newRanges: CharRange[] } {
  if (
    oldLine === newLine ||
    oldLine.length === 0 ||
    newLine.length === 0 ||
    oldLine.length > INLINE_DIFF_MAX_LINE_LEN ||
    newLine.length > INLINE_DIFF_MAX_LINE_LEN
  ) {
    return { oldRanges: [], newRanges: [] };
  }

  const oldToks = tokenizeForInlineDiff(oldLine);
  const newToks = tokenizeForInlineDiff(newLine);
  const totalOld = oldToks.length;
  const totalNew = newToks.length;

  let prefix = 0;
  const minLen = Math.min(totalOld, totalNew);
  while (prefix < minLen && oldToks[prefix].text === newToks[prefix].text) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldToks[totalOld - 1 - suffix].text === newToks[totalNew - 1 - suffix].text
  ) {
    suffix++;
  }

  const oldChanged = new Uint8Array(totalOld);
  const newChanged = new Uint8Array(totalNew);
  let equalNonWsChars = 0;

  for (let i = 0; i < prefix; i++) {
    if (oldToks[i].text.trim().length > 0) equalNonWsChars += oldToks[i].text.length;
  }
  for (let i = 0; i < suffix; i++) {
    const t = oldToks[totalOld - 1 - i].text;
    if (t.trim().length > 0) equalNonWsChars += t.length;
  }

  const m = totalOld - prefix - suffix;
  const n = totalNew - prefix - suffix;

  if (m === 0) {
    for (let j = 0; j < n; j++) newChanged[prefix + j] = 1;
  } else if (n === 0) {
    for (let i = 0; i < m; i++) oldChanged[prefix + i] = 1;
  } else if (m * (n + 1) > INLINE_DIFF_CELL_BUDGET) {
    for (let i = 0; i < m; i++) oldChanged[prefix + i] = 1;
    for (let j = 0; j < n; j++) newChanged[prefix + j] = 1;
  } else {
    const cols = n + 1;
    const lcs = new Int32Array((m + 1) * cols);
    for (let i = 1; i <= m; i++) {
      const oText = oldToks[prefix + i - 1].text;
      for (let j = 1; j <= n; j++) {
        if (oText === newToks[prefix + j - 1].text) {
          // Weight matches by character length so real identifiers win over
          // coincidental single-character punctuation (`.`, `(`, `)`).
          lcs[i * cols + j] = lcs[(i - 1) * cols + (j - 1)] + oText.length;
        } else {
          const up = lcs[(i - 1) * cols + j];
          const left = lcs[i * cols + (j - 1)];
          lcs[i * cols + j] = up > left ? up : left;
        }
      }
    }

    let i = m;
    let j = n;
    while (i > 0 && j > 0) {
      const oTok = oldToks[prefix + i - 1];
      const nTok = newToks[prefix + j - 1];
      if (oTok.text === nTok.text) {
        if (oTok.text.trim().length > 0) equalNonWsChars += oTok.text.length;
        i--;
        j--;
      } else if (lcs[(i - 1) * cols + j] >= lcs[i * cols + (j - 1)]) {
        oldChanged[prefix + i - 1] = 1;
        i--;
      } else {
        newChanged[prefix + j - 1] = 1;
        j--;
      }
    }
    while (i > 0) {
      oldChanged[prefix + i - 1] = 1;
      i--;
    }
    while (j > 0) {
      newChanged[prefix + j - 1] = 1;
      j--;
    }
  }

  const maxNonWs = Math.max(oldLine.trim().length, newLine.trim().length);
  if (maxNonWs === 0 || equalNonWsChars / maxNonWs < 0.25) {
    return { oldRanges: [], newRanges: [] };
  }

  return {
    oldRanges: mergeRanges(oldToks, oldChanged),
    newRanges: mergeRanges(newToks, newChanged),
  };
}

/** Pair contiguous delete/insert runs in a flat diff and compute per-row
 *  intra-line changed character ranges. */
export function computeInlineHighlights(
  diff: ReadonlyArray<DiffLine>,
): ReadonlyArray<ReadonlyArray<CharRange> | undefined> {
  const out: Array<ReadonlyArray<CharRange> | undefined> = new Array(diff.length);
  let i = 0;
  while (i < diff.length) {
    if (diff[i].op === "equal") {
      i++;
      continue;
    }
    const delIndices: number[] = [];
    const insIndices: number[] = [];
    while (i < diff.length && diff[i].op !== "equal") {
      if (diff[i].op === "delete") delIndices.push(i);
      else insIndices.push(i);
      i++;
    }

    const pairs = Math.min(delIndices.length, insIndices.length);
    for (let k = 0; k < pairs; k++) {
      const dIdx = delIndices[k];
      const iIdx = insIndices[k];
      const { oldRanges, newRanges } = inlineWordDiff(diff[dIdx].text, diff[iIdx].text);
      if (oldRanges.length > 0) out[dIdx] = oldRanges;
      if (newRanges.length > 0) out[iIdx] = newRanges;
    }
  }
  return out;
}

/** Strip shared leading whitespace across all non-empty lines of a diff so
 *  deeply indented snippets (Java/TS method bodies, nested JSX) don't waste
 *  horizontal space in narrow chat drawers. Only strips when the shared prefix
 *  is at least 4 spaces or contains a tab so small top-level indents stay as-is. */
export function dedentDiffLines(diff: ReadonlyArray<DiffLine>): {
  lines: DiffLine[];
  stripped: number;
} {
  let commonPrefix: string | null = null;
  for (const d of diff) {
    if (d.text.trim().length === 0) continue;
    const match = d.text.match(/^[ \t]+/);
    if (!match) {
      commonPrefix = "";
      break;
    }
    const ws = match[0];
    if (commonPrefix === null) {
      commonPrefix = ws;
    } else {
      let k = 0;
      const limit = Math.min(commonPrefix.length, ws.length);
      while (k < limit && commonPrefix[k] === ws[k]) k++;
      commonPrefix = commonPrefix.slice(0, k);
      if (commonPrefix.length === 0) break;
    }
  }

  if (!commonPrefix || (commonPrefix.length < 4 && !commonPrefix.includes("\t"))) {
    return { lines: diff as DiffLine[], stripped: 0 };
  }

  const stripLen = commonPrefix.length;
  const lines = diff.map((d) => ({
    op: d.op,
    text: d.text.length === 0 ? "" : d.text.startsWith(commonPrefix) ? d.text.slice(stripLen) : d.text.trimStart(),
  }));
  return { lines, stripped: stripLen };
}
