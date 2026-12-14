import { browserUuid } from "@renderer/lib/uuid.js";

export type MdAnnotationStatus = "draft" | "submitted" | "changed";

export interface MdAnnotation {
  id: string;
  filePath: string;
  selectedText: string;
  prefix: string;
  suffix: string;
  sourceLineStart?: number;
  sourceLineEnd?: number;
  headingPath?: string;
  comment: string;
  status: MdAnnotationStatus;
  createdAt: number;
}

export interface SelectionAnchor {
  selectedText: string;
  prefix: string;
  suffix: string;
  sourceLineStart?: number;
  sourceLineEnd?: number;
  headingPath?: string;
}

const CONTEXT_WINDOW_CHARS = 32;
const MARK_ATTR = "data-md-annotation-id";
const STATUS_ATTR = "data-md-annotation-status";
const SUP_ATTR = "data-md-ann-sup";

/** Parse persisted mdAnnotations map (`Record<projectId, MdAnnotation[]>`).
 *  Drops malformed entries defensively so corrupt settings never break hydration. */
export function parseMdAnnotationsMap(
  raw: string | null | undefined,
): Record<string, MdAnnotation[]> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, MdAnnotation[]> = {};
    for (const [pid, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const valid: MdAnnotation[] = [];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const r = item as Record<string, unknown>;
        if (
          typeof r.id !== "string" ||
          typeof r.filePath !== "string" ||
          typeof r.selectedText !== "string" ||
          typeof r.comment !== "string"
        ) {
          continue;
        }
        const status: MdAnnotationStatus =
          r.status === "submitted" || r.status === "changed" ? r.status : "draft";
        valid.push({
          id: r.id,
          filePath: r.filePath,
          selectedText: r.selectedText,
          prefix: typeof r.prefix === "string" ? r.prefix : "",
          suffix: typeof r.suffix === "string" ? r.suffix : "",
          sourceLineStart: typeof r.sourceLineStart === "number" ? r.sourceLineStart : undefined,
          sourceLineEnd: typeof r.sourceLineEnd === "number" ? r.sourceLineEnd : undefined,
          headingPath: typeof r.headingPath === "string" ? r.headingPath : undefined,
          comment: r.comment,
          status,
          createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
        });
      }
      if (valid.length > 0) out[pid] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

export function createMdAnnotation(
  filePath: string,
  anchor: SelectionAnchor,
  comment: string,
): MdAnnotation {
  return {
    id: browserUuid(),
    filePath,
    selectedText: anchor.selectedText,
    prefix: anchor.prefix,
    suffix: anchor.suffix,
    sourceLineStart: anchor.sourceLineStart,
    sourceLineEnd: anchor.sourceLineEnd,
    headingPath: anchor.headingPath,
    comment: comment.trim(),
    status: "draft",
    createdAt: Date.now(),
  };
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

/** Collect all rendered Text nodes under `container`, skipping non-content
 *  UI controls (copy buttons, etc.) if marked with `data-no-annotate`. */
function collectTextSegments(container: HTMLElement): {
  segments: TextSegment[];
  fullText: string;
} {
  const segments: TextSegment[] = [];
  const chunks: string[] = [];
  let offset = 0;

  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("[data-no-annotate='true']")) {
        return NodeFilter.FILTER_REJECT;
      }
      if (!node.nodeValue) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  let cur = walker.nextNode();
  while (cur) {
    const textNode = cur as Text;
    const len = textNode.nodeValue?.length ?? 0;
    if (len > 0) {
      segments.push({ node: textNode, start: offset, end: offset + len });
      chunks.push(textNode.nodeValue ?? "");
      offset += len;
    }
    cur = walker.nextNode();
  }

  return { segments, fullText: chunks.join("") };
}

/** Resolve the character offset of a (node, offset) DOM boundary within the
 *  collected text segments. */
function resolveDomOffset(
  segments: TextSegment[],
  targetNode: Node,
  targetOffset: number,
  isEnd: boolean,
): number | null {
  for (const seg of segments) {
    if (seg.node === targetNode) {
      return seg.start + Math.min(targetOffset, seg.end - seg.start);
    }
  }
  // Boundary rests on an Element node (common when triple-clicking or selecting
  // across blocks): fall back to comparing document position against segments.
  if (targetNode.nodeType === Node.ELEMENT_NODE) {
    const el = targetNode as Element;
    const child = el.childNodes[targetOffset] ?? null;
    const refNode: Node = child ?? el;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const pos = refNode.compareDocumentPosition(seg.node);
      if (child) {
        if (pos === 0 || (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 || (pos & Node.DOCUMENT_POSITION_CONTAINS) !== 0) {
          return seg.start;
        }
      } else if (!isEnd && (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
        return seg.start;
      }
    }
    if (isEnd && segments.length > 0) {
      // Find the last text segment inside or preceding `targetNode`.
      let lastEnd: number | null = null;
      for (const seg of segments) {
        if (targetNode.contains(seg.node)) {
          lastEnd = seg.end;
        }
      }
      if (lastEnd !== null) return lastEnd;
    }
  }
  return null;
}

/** Find the enclosing source-line attributes from the DOM ancestry of a node. */
function findSourceLines(node: Node): { start?: number; end?: number } {
  let el: HTMLElement | null =
    node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
  while (el) {
    const s = el.getAttribute("data-source-start");
    if (s) {
      const e = el.getAttribute("data-source-end");
      const start = Number.parseInt(s, 10);
      const end = e ? Number.parseInt(e, 10) : start;
      if (Number.isFinite(start)) {
        return { start, end: Number.isFinite(end) ? end : start };
      }
    }
    el = el.parentElement;
  }
  return {};
}

/** Build the heading breadcrumb path (e.g. `## Design > ### Cache`) active
 *  right before `anchorNode` inside `container`. */
function findHeadingPath(container: HTMLElement, anchorNode: Node): string | undefined {
  const headings = Array.from(container.querySelectorAll("h1, h2, h3, h4, h5, h6"));
  if (headings.length === 0) return undefined;

  const stack: Array<{ level: number; text: string }> = [];
  for (const h of headings) {
    const pos = h.compareDocumentPosition(anchorNode);
    const isBeforeOrContains =
      h === anchorNode ||
      h.contains(anchorNode) ||
      (pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    if (!isBeforeOrContains) break;

    const level = Number.parseInt(h.tagName.slice(1), 10);
    const text = (h.textContent ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }
    stack.push({ level, text });
  }

  if (stack.length === 0) return undefined;
  return stack.map((item) => `${"#".repeat(item.level)} ${item.text}`).join(" > ");
}

/** Capture anchor metadata (quote + prefix/suffix + source line + heading path)
 *  from an active selection inside `MarkdownPreviewPane`. */
export function captureSelectionAnchor(
  container: HTMLElement,
  range: Range,
): SelectionAnchor | null {
  if (range.collapsed) return null;
  if (!container.contains(range.commonAncestorContainer)) return null;

  const rawText = range.toString();
  if (!rawText.trim()) return null;

  const { segments, fullText } = collectTextSegments(container);
  let startOff = resolveDomOffset(segments, range.startContainer, range.startOffset, false);
  let endOff = resolveDomOffset(segments, range.endContainer, range.endOffset, true);

  let prefix = "";
  let suffix = "";
  if (startOff !== null && endOff !== null && endOff >= startOff) {
    prefix = fullText.slice(Math.max(0, startOff - CONTEXT_WINDOW_CHARS), startOff);
    suffix = fullText.slice(endOff, Math.min(fullText.length, endOff + CONTEXT_WINDOW_CHARS));
  } else {
    // Fallback if cross-element boundary offset couldn't be resolved cleanly.
    const idx = fullText.indexOf(rawText);
    if (idx >= 0) {
      startOff = idx;
      endOff = idx + rawText.length;
      prefix = fullText.slice(Math.max(0, startOff - CONTEXT_WINDOW_CHARS), startOff);
      suffix = fullText.slice(endOff, Math.min(fullText.length, endOff + CONTEXT_WINDOW_CHARS));
    }
  }

  const startLines = findSourceLines(range.startContainer);
  const endLines = findSourceLines(range.endContainer);
  const sourceLineStart = startLines.start;
  const sourceLineEnd = endLines.end ?? startLines.end;
  const headingPath = findHeadingPath(container, range.startContainer);

  return {
    selectedText: rawText,
    prefix,
    suffix,
    sourceLineStart,
    sourceLineEnd,
    headingPath,
  };
}

/** Selector for rendered Markdown blocks eligible for hover "+" quick-annotate. */
export const ANNOTATABLE_BLOCK_SELECTOR =
  "p[data-source-start], h1[data-source-start], h2[data-source-start], h3[data-source-start], h4[data-source-start], h5[data-source-start], h6[data-source-start], li[data-source-start], blockquote[data-source-start], pre[data-source-start], div[data-source-start]";

const MAX_BLOCK_ANCHOR_CHARS = 240;

/** Capture a block-level anchor when the user clicks the hover "+" button
 *  next to a paragraph, heading, list item, blockquote, code block, or table. */
export function captureBlockAnchor(
  container: HTMLElement,
  blockEl: HTMLElement,
): SelectionAnchor | null {
  if (!container.contains(blockEl)) return null;

  const { segments, fullText } = collectTextSegments(container);
  let firstStart: number | null = null;
  let lastEnd: number | null = null;
  for (const seg of segments) {
    if (blockEl.contains(seg.node)) {
      if (firstStart === null) firstStart = seg.start;
      lastEnd = seg.end;
    }
  }
  if (firstStart === null || lastEnd === null || lastEnd <= firstStart) {
    return null;
  }

  // Cap very long blocks (e.g. large code blocks / tables) to a clean leading
  // slice so DOM highlight matching & prompt quotes stay crisp.
  const clippedEnd = Math.min(lastEnd, firstStart + MAX_BLOCK_ANCHOR_CHARS);
  const rawText = fullText.slice(firstStart, clippedEnd);
  if (!rawText.trim()) return null;

  const prefix = fullText.slice(Math.max(0, firstStart - CONTEXT_WINDOW_CHARS), firstStart);
  const suffix = fullText.slice(clippedEnd, Math.min(fullText.length, clippedEnd + CONTEXT_WINDOW_CHARS));
  const lines = findSourceLines(blockEl);
  const headingPath = findHeadingPath(container, blockEl);

  return {
    selectedText: rawText,
    prefix,
    suffix,
    sourceLineStart: lines.start,
    sourceLineEnd: lines.end,
    headingPath,
  };
}

/** Sort annotations within one file consistently by source line then creation time. */
export function sortFileAnnotations(annotations: readonly MdAnnotation[]): MdAnnotation[] {
  return [...annotations].sort((a, b) => {
    const la = a.sourceLineStart ?? Number.MAX_SAFE_INTEGER;
    const lb = b.sourceLineStart ?? Number.MAX_SAFE_INTEGER;
    return la !== lb ? la - lb : a.createdAt - b.createdAt;
  });
}

/** Map each annotation ID in a file to its 1-based ordinal index. */
export function getAnnotationOrderMap(annotations: readonly MdAnnotation[]): Map<string, number> {
  const map = new Map<string, number>();
  sortFileAnnotations(annotations).forEach((ann, idx) => {
    map.set(ann.id, idx + 1);
  });
  return map;
}

/** Remove all `<mark data-md-annotation-id>` wrappers and superscript badges
 *  inside `container`, then merge split sibling text nodes. Safe & idempotent. */
export function clearDomHighlights(container: HTMLElement): void {
  const sups = container.querySelectorAll(`span[${SUP_ATTR}]`);
  for (const sup of sups) {
    sup.remove();
  }
  const marks = container.querySelectorAll(`mark[${MARK_ATTR}]`);
  if (marks.length === 0) return;
  const parents = new Set<Node>();
  for (const mark of marks) {
    const parent = mark.parentNode;
    if (!parent) continue;
    parents.add(parent);
    while (mark.firstChild) {
      parent.insertBefore(mark.firstChild, mark);
    }
    parent.removeChild(mark);
  }
  for (const parent of parents) {
    parent.normalize();
  }
}

function scoreContextMatch(
  fullText: string,
  matchStart: number,
  matchEnd: number,
  prefix: string,
  suffix: string,
): number {
  let score = 0;
  if (prefix) {
    const actualBefore = fullText.slice(Math.max(0, matchStart - prefix.length), matchStart);
    const len = Math.min(actualBefore.length, prefix.length);
    for (let i = 1; i <= len; i++) {
      if (actualBefore[actualBefore.length - i] === prefix[prefix.length - i]) {
        score += 1;
      } else {
        break;
      }
    }
  }
  if (suffix) {
    const actualAfter = fullText.slice(matchEnd, matchEnd + suffix.length);
    const len = Math.min(actualAfter.length, suffix.length);
    for (let i = 0; i < len; i++) {
      if (actualAfter[i] === suffix[i]) {
        score += 1;
      } else {
        break;
      }
    }
  }
  return score;
}

export function findBestMatchRange(
  fullText: string,
  ann: Pick<MdAnnotation, "selectedText" | "prefix" | "suffix">,
): { start: number; end: number } | null {
  const query = ann.selectedText;
  if (!query.trim()) return null;

  const candidates: Array<{ start: number; end: number; score: number }> = [];
  let pos = 0;
  while (pos <= fullText.length) {
    const idx = fullText.indexOf(query, pos);
    if (idx < 0) break;
    const end = idx + query.length;
    candidates.push({
      start: idx,
      end,
      score: scoreContextMatch(fullText, idx, end, ann.prefix, ann.suffix),
    });
    pos = idx + Math.max(1, query.length);
  }

  // Fallback: tolerate collapsed newlines / whitespace differences between
  // selection text and rendered text nodes.
  if (candidates.length === 0) {
    const tokens = query.trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0 && tokens.length <= 80) {
      const pattern = tokens
        .map((tk) => tk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join("\\s+");
      try {
        const re = new RegExp(pattern, "g");
        let m: RegExpExecArray | null;
        let guard = 0;
        while ((m = re.exec(fullText)) !== null && guard++ < 50) {
          const end = m.index + m[0].length;
          candidates.push({
            start: m.index,
            end,
            score: scoreContextMatch(fullText, m.index, end, ann.prefix, ann.suffix),
          });
          if (m[0].length === 0) break;
        }
      } catch {
        // Ignore invalid regex fallback
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.score - a.score);
  // If multiple occurrences exist and context matched zero chars on a very
  // short token, still highlight the best/first candidate; if the file was
  // edited and context completely mismatched while selectedText was replaced,
  // indexOf wouldn't match anyway.
  return { start: candidates[0].start, end: candidates[0].end };
}

export function markClassForStatus(status: MdAnnotationStatus): string {
  const base =
    "cursor-pointer rounded-xs px-0.5 transition-colors underline decoration-2 underline-offset-2";
  if (status === "submitted") {
    return `${base} bg-sky-500/15 text-inherit decoration-sky-500/70 hover:bg-sky-500/25`;
  }
  if (status === "changed") {
    return `${base} bg-emerald-500/15 text-inherit decoration-emerald-500/70 hover:bg-emerald-500/25`;
  }
  return `${base} bg-amber-400/25 text-inherit decoration-amber-500/80 hover:bg-amber-400/40`;
}

export function supClassForStatus(status: MdAnnotationStatus): string {
  const base =
    "ml-0.5 inline-flex h-[15px] min-w-[15px] select-none items-center justify-center rounded-full px-1 align-super text-[9.5px] font-bold leading-none";
  if (status === "submitted") {
    return `${base} bg-sky-500 text-white`;
  }
  if (status === "changed") {
    return `${base} bg-emerald-500 text-white`;
  }
  return `${base} bg-amber-500 text-white`;
}

/** Apply `<mark>` highlights with inline ordinal superscript badges for
 *  `annotations` inside `container`. Returns unmatched annotation IDs. */
export function applyDomHighlights(
  container: HTMLElement,
  annotations: readonly MdAnnotation[],
): { unmatchedIds: string[] } {
  clearDomHighlights(container);
  if (annotations.length === 0) return { unmatchedIds: [] };

  const orderMap = getAnnotationOrderMap(annotations);
  const { segments, fullText } = collectTextSegments(container);
  if (segments.length === 0) {
    return { unmatchedIds: annotations.map((a) => a.id) };
  }

  const matched: Array<{ ann: MdAnnotation; start: number; end: number }> = [];
  const unmatchedIds: string[] = [];

  for (const ann of annotations) {
    const hit = findBestMatchRange(fullText, ann);
    if (!hit) {
      unmatchedIds.push(ann.id);
    } else {
      matched.push({ ann, start: hit.start, end: hit.end });
    }
  }

  // Sort ascending, drop overlapping spans so DOM wrapping stays valid, then
  // process in reverse offset order so earlier text-node offsets stay stable.
  matched.sort((a, b) => a.start - b.start || a.end - b.end);
  const nonOverlapping: typeof matched = [];
  let lastEnd = -1;
  for (const item of matched) {
    if (item.start >= lastEnd) {
      nonOverlapping.push(item);
      lastEnd = item.end;
    }
  }

  for (let i = nonOverlapping.length - 1; i >= 0; i--) {
    const { ann, start, end } = nonOverlapping[i];
    let supAttached = false;
    // Walk segments intersecting [start, end) in reverse order; the first
    // wrapped segment is the trailing end of the quote, ideal for the badge.
    for (let sIdx = segments.length - 1; sIdx >= 0; sIdx--) {
      const seg = segments[sIdx];
      if (seg.end <= start || seg.start >= end) continue;
      const localStart = Math.max(0, start - seg.start);
      const localEnd = Math.min(seg.end - seg.start, end - seg.start);
      if (localEnd <= localStart) continue;

      const textNode = seg.node;
      if (!textNode.parentNode) continue;

      const range = document.createRange();
      range.setStart(textNode, localStart);
      range.setEnd(textNode, localEnd);

      const mark = document.createElement("mark");
      mark.setAttribute(MARK_ATTR, ann.id);
      mark.setAttribute(STATUS_ATTR, ann.status);
      mark.className = markClassForStatus(ann.status);
      mark.title = ann.comment;

      try {
        range.surroundContents(mark);
        if (!supAttached) {
          const ordinal = orderMap.get(ann.id);
          if (ordinal != null) {
            const sup = document.createElement("span");
            sup.setAttribute(SUP_ATTR, "true");
            sup.setAttribute("data-no-annotate", "true");
            sup.className = supClassForStatus(ann.status);
            sup.textContent = String(ordinal);
            mark.appendChild(sup);
          }
          supAttached = true;
        }
      } catch {
        // Fallback if textNode cannot be wrapped cleanly
      }
    }
  }

  return { unmatchedIds };
}

/** Update hover/active visual emphasis on rendered `<mark>` elements without
 *  rebuilding the DOM. */
export function setDomAnnotationHighlightState(
  container: HTMLElement,
  hoveredId: string | null,
  activeId: string | null,
): void {
  const marks = container.querySelectorAll<HTMLElement>(`mark[${MARK_ATTR}]`);
  for (const mark of marks) {
    const id = mark.getAttribute(MARK_ATTR);
    const active = Boolean(id && (id === hoveredId || id === activeId));
    mark.classList.toggle("ring-2", active);
    mark.classList.toggle("ring-amber-500/50", active && mark.getAttribute(STATUS_ATTR) === "draft");
    mark.classList.toggle("ring-sky-500/50", active && mark.getAttribute(STATUS_ATTR) === "submitted");
    mark.classList.toggle("ring-emerald-500/50", active && mark.getAttribute(STATUS_ATTR) === "changed");
  }
}

/** Scroll to and briefly pulse-highlight the annotation highlight element
 *  (either a `<mark>` or a ProseMirror decoration `<span>`) for `annotationId`. */
export function scrollToAnnotationMark(container: HTMLElement, annotationId: string): boolean {
  const mark = container.querySelector<HTMLElement>(`[${MARK_ATTR}="${CSS.escape(annotationId)}"]`);
  if (!mark) return false;
  mark.scrollIntoView({ behavior: "smooth", block: "center" });
  mark.classList.add("ring-2", "ring-accent", "ring-offset-1");
  setTimeout(() => {
    mark.classList.remove("ring-2", "ring-accent", "ring-offset-1");
  }, 1500);
  return true;
}

/** Locate the 1-based source line range in raw Markdown for a rendered text
 *  selection. First tries exact/whitespace-tolerant matching via
 *  `findBestMatchRange`, then falls back to matching tokens across inline
 *  Markdown punctuation (`*`, `_`, `` ` ``, `~`, `[`, `]`, `(...)`). */
export function findSourceLineRangeInMarkdown(
  markdown: string,
  selectedText: string,
  prefix: string,
  suffix: string,
): { start?: number; end?: number } {
  if (!markdown || !selectedText.trim()) return {};

  const offsetToLine = (offset: number): number => {
    let line = 1;
    const clamped = Math.min(Math.max(0, offset), markdown.length);
    for (let i = 0; i < clamped; i++) {
      if (markdown.charCodeAt(i) === 10) line++;
    }
    return line;
  };

  let hit = findBestMatchRange(markdown, { selectedText, prefix, suffix });
  if (!hit) {
    // Strip markdown formatting delimiters between tokens so a selection
    // spanning `**bold**` or `[link](url)` still maps to its source lines.
    const tokens = selectedText
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 16);
    if (tokens.length > 0) {
      const escaped = tokens.map((tk) => tk.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      // Allow up to 40 chars of markdown syntax / whitespace between adjacent words.
      const pattern = escaped.join("[\\s*_~`\\[\\]()#>\\-:|]{1,40}");
      try {
        const re = new RegExp(pattern, "g");
        let best: { start: number; end: number; score: number } | null = null;
        let m: RegExpExecArray | null;
        let guard = 0;
        while ((m = re.exec(markdown)) !== null && guard++ < 30) {
          const start = m.index;
          const end = m.index + m[0].length;
          const score = scoreContextMatch(markdown, start, end, prefix, suffix);
          if (!best || score > best.score) best = { start, end, score };
          if (m[0].length === 0) break;
        }
        if (best) hit = { start: best.start, end: best.end };
      } catch {
        // Ignore regex failure
      }
    }
  }

  if (!hit) return {};
  const start = offsetToLine(hit.start);
  const end = offsetToLine(Math.max(hit.start, hit.end - 1));
  return { start, end };
}

/** Format one or more files' annotations into a structured, unambiguous prompt
 *  block so Claude edits only the annotated spots in-place. */
export function formatAnnotationsPrompt(
  annotations: readonly MdAnnotation[],
): string {
  if (annotations.length === 0) return "";

  const byFile = new Map<string, MdAnnotation[]>();
  for (const ann of annotations) {
    const list = byFile.get(ann.filePath);
    if (list) list.push(ann);
    else byFile.set(ann.filePath, [ann]);
  }

  const sections: string[] = [
    "请根据以下文档批注，使用文件编辑工具就地修改对应的 Markdown 文件（仅调整批注涉及的位置，保持其余内容不变）：",
  ];

  for (const [filePath, items] of byFile.entries()) {
    const sorted = sortFileAnnotations(items);
    const fileLines: string[] = [`文件: @${filePath}`];
    sorted.forEach((ann, idx) => {
      const locParts: string[] = [];
      if (ann.headingPath) locParts.push(ann.headingPath);
      if (ann.sourceLineStart != null) {
        locParts.push(
          ann.sourceLineEnd != null && ann.sourceLineEnd !== ann.sourceLineStart
            ? `L${ann.sourceLineStart}-L${ann.sourceLineEnd}`
            : `L${ann.sourceLineStart}`,
        );
      }
      const locStr = locParts.length > 0 ? ` (${locParts.join(" · ")})` : "";
      const prefixClean = ann.prefix.replace(/\s+/g, " ").trimStart();
      const suffixClean = ann.suffix.replace(/\s+/g, " ").trimEnd();
      const selectedClean = ann.selectedText.trim();
      const quoteStr = `${prefixClean ? `...${prefixClean}` : ""}【${selectedClean}】${suffixClean ? `${suffixClean}...` : ""}`;
      fileLines.push(
        `[批注 ${idx + 1}]${locStr}\n原文定位: ${quoteStr}\n修改意见: ${ann.comment}`,
      );
    });
    sections.push(fileLines.join("\n\n"));
  }

  return sections.join("\n\n---\n\n");
}
