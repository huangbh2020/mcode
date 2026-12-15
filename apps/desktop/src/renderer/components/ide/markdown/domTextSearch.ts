import { MAX_SEARCH_MATCHES } from "./extensions/SearchDecorations.js";

interface DomTextRun {
  node: Text;
  charStart: number;
  charEnd: number;
}

const BLOCK_SELECTOR = "p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, td, th";
const SKIP_SELECTOR = "svg, style, script, noscript, .katex-mathml, [aria-hidden='true']";

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectDomTextRuns(container: HTMLElement): {
  fullText: string;
  runs: DomTextRun[];
} {
  const runs: DomTextRun[] = [];
  const chunks: string[] = [];
  let charOffset = 0;
  let lastBlock: Element | null = null;

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest(SKIP_SELECTOR)) return NodeFilter.FILTER_REJECT;
      if (parent.offsetParent === null && getComputedStyle(parent).display === "none") {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let cur = walker.nextNode();
  while (cur) {
    const textNode = cur as Text;
    const text = textNode.nodeValue ?? "";
    if (text.length > 0) {
      const block = textNode.parentElement?.closest(BLOCK_SELECTOR) ?? textNode.parentElement;
      if (lastBlock && block !== lastBlock && charOffset > 0) {
        chunks.push("\n");
        charOffset += 1;
      }
      lastBlock = block;
      runs.push({
        node: textNode,
        charStart: charOffset,
        charEnd: charOffset + text.length,
      });
      chunks.push(text);
      charOffset += text.length;
    }
    cur = walker.nextNode();
  }

  return { fullText: chunks.join(""), runs };
}

function charRangeToDomRange(
  runs: readonly DomTextRun[],
  charStart: number,
  charEnd: number,
): Range | null {
  let startNode: Text | null = null;
  let startOff = 0;
  let endNode: Text | null = null;
  let endOff = 0;

  for (const run of runs) {
    if (run.charEnd <= charStart) continue;
    if (run.charStart >= charEnd) break;
    if (!startNode) {
      startNode = run.node;
      startOff = Math.max(0, charStart - run.charStart);
    }
    endNode = run.node;
    endOff = Math.min(run.charEnd - run.charStart, charEnd - run.charStart);
  }

  if (!startNode || !endNode) return null;
  const range = document.createRange();
  range.setStart(startNode, startOff);
  range.setEnd(endNode, endOff);
  return range;
}

export function findDomTextRanges(
  container: HTMLElement,
  query: string,
  matchCase: boolean,
): { ranges: Range[]; capped: boolean } {
  if (!query) return { ranges: [], capped: false };
  const { fullText, runs } = collectDomTextRuns(container);
  if (runs.length === 0 || !fullText) return { ranges: [], capped: false };

  const re = new RegExp(escapeRegExp(query), matchCase ? "g" : "gi");
  const ranges: Range[] = [];
  let capped = false;
  let m: RegExpExecArray | null;

  while ((m = re.exec(fullText)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const r = charRangeToDomRange(runs, m.index, m.index + m[0].length);
    if (r) {
      if (ranges.length >= MAX_SEARCH_MATCHES) {
        capped = true;
        break;
      }
      ranges.push(r);
    }
  }

  return { ranges, capped };
}

const HIGHLIGHT_ALL = "md-read-search";
const HIGHLIGHT_CURRENT = "md-read-search-current";

export function applyDomHighlights(ranges: readonly Range[], activeIndex: number): void {
  if (typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return;
  CSS.highlights.delete(HIGHLIGHT_ALL);
  CSS.highlights.delete(HIGHLIGHT_CURRENT);
  if (ranges.length === 0) return;

  const others: Range[] = [];
  let current: Range | null = null;
  for (let i = 0; i < ranges.length; i++) {
    if (i === activeIndex) current = ranges[i];
    else others.push(ranges[i]);
  }
  if (others.length > 0) {
    CSS.highlights.set(HIGHLIGHT_ALL, new Highlight(...others));
  }
  if (current) {
    CSS.highlights.set(HIGHLIGHT_CURRENT, new Highlight(current));
  }
}

export function clearDomHighlights(): void {
  if (typeof CSS === "undefined" || !CSS.highlights) return;
  CSS.highlights.delete(HIGHLIGHT_ALL);
  CSS.highlights.delete(HIGHLIGHT_CURRENT);
}

export function scrollToDomRange(range: Range, scrollContainer: HTMLElement | null): void {
  const rect = range.getBoundingClientRect();
  if (!rect || (rect.width === 0 && rect.height === 0)) return;
  if (!scrollContainer) return;

  const scRect = scrollContainer.getBoundingClientRect();
  const pad = 40;
  if (rect.top >= scRect.top + pad && rect.bottom <= scRect.bottom - pad) {
    return;
  }
  const targetTop =
    scrollContainer.scrollTop + (rect.top - scRect.top) - scrollContainer.clientHeight * 0.35;
  scrollContainer.scrollTo({ top: Math.max(0, targetTop) });
}
