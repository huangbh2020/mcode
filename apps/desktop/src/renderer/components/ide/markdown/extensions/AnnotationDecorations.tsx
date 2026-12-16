import { Extension, type Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  findBestMatchRange,
  findSourceLineRangeInMarkdown,
  getAnnotationOrderMap,
  markClassForStatus,
  supClassForStatus,
  type MdAnnotation,
  type SelectionAnchor,
} from "@renderer/lib/mdAnnotations.js";

const CONTEXT_WINDOW_CHARS = 32;
const MAX_BLOCK_ANCHOR_CHARS = 240;

export const ANNOTATION_PLUGIN_KEY = new PluginKey<AnnotationPluginState>("mdAnnotationDecorations");

interface AnnotationPluginState {
  annotations: readonly MdAnnotation[];
  hoveredId: string | null;
  activeId: string | null;
  decorations: DecorationSet;
  unmatchedIds: string[];
}

interface AnnotationMeta {
  annotations?: readonly MdAnnotation[];
  hoveredId?: string | null;
  activeId?: string | null;
}

interface TextRun {
  /** Character offset in the flattened document text. */
  charStart: number;
  charEnd: number;
  /** Corresponding ProseMirror document positions. */
  pmStart: number;
  pmEnd: number;
}

/** Flatten all text leaf nodes in `doc` into a single string with a reversible
 *  character-offset ↔ ProseMirror-position map. Block boundaries emit `\n`
 *  so quotes don't accidentally glue adjacent paragraphs together. */
function collectDocText(doc: PmNode): { fullText: string; runs: TextRun[] } {
  const runs: TextRun[] = [];
  const chunks: string[] = [];
  let charOffset = 0;
  let lastBlockStart = -1;

  doc.descendants((node, pos) => {
    if (node.isTextblock) {
      if (lastBlockStart !== -1 && charOffset > 0) {
        chunks.push("\n");
        charOffset += 1;
      }
      lastBlockStart = pos;
    }
    if (node.isText && node.text) {
      const len = node.text.length;
      runs.push({
        charStart: charOffset,
        charEnd: charOffset + len,
        pmStart: pos,
        pmEnd: pos + len,
      });
      chunks.push(node.text);
      charOffset += len;
    }
  });

  return { fullText: chunks.join(""), runs };
}

/** Map a [charStart, charEnd) range in `fullText` back to ProseMirror [from, to]. */
function charRangeToPmRange(
  runs: readonly TextRun[],
  charStart: number,
  charEnd: number,
): { from: number; to: number } | null {
  let from: number | null = null;
  let to: number | null = null;
  for (const run of runs) {
    if (run.charEnd <= charStart) continue;
    if (run.charStart >= charEnd) break;
    if (from === null) {
      const localStart = Math.max(0, charStart - run.charStart);
      from = run.pmStart + localStart;
    }
    const localEnd = Math.min(run.charEnd - run.charStart, charEnd - run.charStart);
    to = run.pmStart + localEnd;
  }
  if (from === null || to === null || to <= from) return null;
  return { from, to };
}

/** Map a ProseMirror position to its character offset in `fullText`. */
function pmPosToCharOffset(runs: readonly TextRun[], pmPos: number, isEnd: boolean): number | null {
  for (const run of runs) {
    if (pmPos >= run.pmStart && pmPos <= run.pmEnd) {
      return run.charStart + (pmPos - run.pmStart);
    }
  }
  if (!isEnd) {
    for (const run of runs) {
      if (run.pmStart >= pmPos) return run.charStart;
    }
  } else {
    for (let i = runs.length - 1; i >= 0; i--) {
      if (runs[i].pmEnd <= pmPos) return runs[i].charEnd;
    }
  }
  return null;
}

/** Build the heading breadcrumb path (e.g. `## Design > ### Cache`) active at `targetPos`. */
function findHeadingPathInDoc(doc: PmNode, targetPos: number): string | undefined {
  const stack: Array<{ level: number; text: string }> = [];
  doc.descendants((node, pos) => {
    if (pos > targetPos) return false;
    if (node.type.name === "heading") {
      const level = Number(node.attrs.level ?? 1);
      const text = node.textContent.replace(/\s+/g, " ").trim();
      if (text) {
        while (stack.length > 0 && stack[stack.length - 1].level >= level) {
          stack.pop();
        }
        stack.push({ level, text });
      }
    }
    return undefined;
  });
  if (stack.length === 0) return undefined;
  return stack.map((h) => `${"#".repeat(h.level)} ${h.text}`).join(" > ");
}

function buildDecorations(
  doc: PmNode,
  annotations: readonly MdAnnotation[],
  hoveredId: string | null,
  activeId: string | null,
): { decorations: DecorationSet; unmatchedIds: string[] } {
  if (annotations.length === 0) {
    return { decorations: DecorationSet.empty, unmatchedIds: [] };
  }
  const orderMap = getAnnotationOrderMap(annotations);
  const { fullText, runs } = collectDocText(doc);
  if (runs.length === 0) {
    return {
      decorations: DecorationSet.empty,
      unmatchedIds: annotations.map((a) => a.id),
    };
  }

  const decos: Decoration[] = [];
  const unmatchedIds: string[] = [];

  for (const ann of annotations) {
    const hit = findBestMatchRange(fullText, ann);
    if (!hit) {
      unmatchedIds.push(ann.id);
      continue;
    }
    const pmRange = charRangeToPmRange(runs, hit.start, hit.end);
    if (!pmRange) {
      unmatchedIds.push(ann.id);
      continue;
    }

    const isFocused = ann.id === hoveredId || ann.id === activeId;
    const focusRing = isFocused
      ? ann.status === "submitted"
        ? " ring-2 ring-sky-500/50"
        : ann.status === "changed"
          ? " ring-2 ring-emerald-500/50"
          : " ring-2 ring-amber-500/50"
      : "";

    decos.push(
      Decoration.inline(pmRange.from, pmRange.to, {
        class: `${markClassForStatus(ann.status)}${focusRing}`,
        "data-md-annotation-id": ann.id,
        "data-md-annotation-status": ann.status,
        title: ann.comment,
      }),
    );

    const ordinal = orderMap.get(ann.id);
    if (ordinal != null) {
      decos.push(
        Decoration.widget(
          pmRange.to,
          () => {
            const sup = document.createElement("span");
            sup.setAttribute("data-md-ann-sup", "true");
            sup.setAttribute("data-md-annotation-id", ann.id);
            sup.setAttribute("data-md-annotation-status", ann.status);
            sup.setAttribute("data-no-annotate", "true");
            sup.className = `${supClassForStatus(ann.status)} cursor-pointer`;
            sup.textContent = String(ordinal);
            sup.title = ann.comment;
            return sup;
          },
          { side: 1, key: `ann-sup-${ann.id}-${ordinal}-${ann.status}` },
        ),
      );
    }
  }

  return {
    decorations: DecorationSet.create(doc, decos),
    unmatchedIds,
  };
}

/** Non-destructive ProseMirror Decoration plugin that renders Markdown review
 *  annotations directly inside the WYSIWYG editor without touching document
 *  content, Markdown serialization, or undo history. */
export const AnnotationDecorations = Extension.create({
  name: "mdAnnotationDecorations",

  addProseMirrorPlugins() {
    return [
      new Plugin<AnnotationPluginState>({
        key: ANNOTATION_PLUGIN_KEY,
        state: {
          init() {
            return {
              annotations: [],
              hoveredId: null,
              activeId: null,
              decorations: DecorationSet.empty,
              unmatchedIds: [],
            };
          },
          apply(tr, prev) {
            const meta = tr.getMeta(ANNOTATION_PLUGIN_KEY) as AnnotationMeta | undefined;
            const annotations = meta?.annotations !== undefined ? meta.annotations : prev.annotations;
            const hoveredId = meta?.hoveredId !== undefined ? meta.hoveredId : prev.hoveredId;
            const activeId = meta?.activeId !== undefined ? meta.activeId : prev.activeId;

            if (!meta && !tr.docChanged) {
              return prev;
            }
            const { decorations, unmatchedIds } = buildDecorations(
              tr.doc,
              annotations,
              hoveredId,
              activeId,
            );
            return {
              annotations,
              hoveredId,
              activeId,
              decorations,
              unmatchedIds,
            };
          },
        },
        props: {
          decorations(state) {
            return ANNOTATION_PLUGIN_KEY.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});

/** Push updated annotations / hover / active state into the ProseMirror plugin
 *  and return any unmatched annotation IDs against the current document. */
export function syncAnnotationDecorations(
  editor: Editor,
  annotations: readonly MdAnnotation[],
  hoveredId: string | null,
  activeId: string | null,
): string[] {
  if (editor.isDestroyed) return [];
  const prev = ANNOTATION_PLUGIN_KEY.getState(editor.state);
  if (
    prev &&
    prev.hoveredId === hoveredId &&
    prev.activeId === activeId &&
    (prev.annotations === annotations ||
      (prev.annotations.length === 0 && annotations.length === 0))
  ) {
    return prev.unmatchedIds;
  }
  const tr = editor.state.tr
    .setMeta("addToHistory", false)
    .setMeta("preventUpdate", true)
    .setMeta(ANNOTATION_PLUGIN_KEY, {
      annotations,
      hoveredId,
      activeId,
    } satisfies AnnotationMeta);
  editor.view.dispatch(tr);
  return ANNOTATION_PLUGIN_KEY.getState(editor.state)?.unmatchedIds ?? [];
}

/** Capture a `SelectionAnchor` from the active ProseMirror text selection. */
export function captureProseMirrorSelectionAnchor(editor: Editor): SelectionAnchor | null {
  const { from, to, empty } = editor.state.selection;
  if (empty || to <= from) return null;

  const { fullText, runs } = collectDocText(editor.state.doc);
  const startOff = pmPosToCharOffset(runs, from, false);
  const endOff = pmPosToCharOffset(runs, to, true);

  let selectedText = "";
  let prefix = "";
  let suffix = "";
  if (startOff !== null && endOff !== null && endOff > startOff) {
    selectedText = fullText.slice(startOff, endOff);
    prefix = fullText.slice(Math.max(0, startOff - CONTEXT_WINDOW_CHARS), startOff);
    suffix = fullText.slice(endOff, Math.min(fullText.length, endOff + CONTEXT_WINDOW_CHARS));
  } else {
    selectedText = editor.state.doc.textBetween(from, to, "\n");
  }
  if (!selectedText.trim()) return null;

  const headingPath = findHeadingPathInDoc(editor.state.doc, from);
  let lines: { start?: number; end?: number } = {};
  try {
    lines = findSourceLineRangeInMarkdown(
      editor.getMarkdown(),
      selectedText,
      prefix,
      suffix,
    );
  } catch {
    // Line mapping is best-effort; never block creating an annotation.
  }

  return {
    selectedText,
    prefix,
    suffix,
    sourceLineStart: lines.start,
    sourceLineEnd: lines.end,
    headingPath,
  };
}

/** Selector for ProseMirror blocks eligible for hover "+" quick-annotate. */
export const WYSIWYG_ANNOTATABLE_BLOCK_SELECTOR =
  ".md-wysiwyg-prose > p, .md-wysiwyg-prose > h1, .md-wysiwyg-prose > h2, .md-wysiwyg-prose > h3, .md-wysiwyg-prose > h4, .md-wysiwyg-prose > h5, .md-wysiwyg-prose > h6, .md-wysiwyg-prose > blockquote, .md-wysiwyg-prose li, .md-wysiwyg-prose .md-wysiwyg-code-block, .md-wysiwyg-prose .tableWrapper";

/** Capture a block-level `SelectionAnchor` when the user clicks the hover `+`
 *  button next to a block inside the WYSIWYG editor. */
export function captureProseMirrorBlockAnchor(
  editor: Editor,
  blockEl: HTMLElement,
): SelectionAnchor | null {
  let pos: number;
  try {
    pos = editor.view.posAtDOM(blockEl, 0);
  } catch {
    return null;
  }
  const clampedPos = Math.max(0, Math.min(pos, editor.state.doc.content.size));
  const $pos = editor.state.doc.resolve(clampedPos);
  let blockFrom: number;
  let blockTo: number;
  if ($pos.depth >= 1) {
    blockFrom = $pos.start($pos.depth);
    blockTo = $pos.end($pos.depth);
  } else if ($pos.nodeAfter) {
    blockFrom = clampedPos;
    blockTo = clampedPos + $pos.nodeAfter.nodeSize;
  } else {
    blockFrom = 0;
    blockTo = editor.state.doc.content.size;
  }

  const { fullText, runs } = collectDocText(editor.state.doc);
  const startOff = pmPosToCharOffset(runs, blockFrom, false);
  const endOff = pmPosToCharOffset(runs, blockTo, true);

  let selectedText = "";
  let prefix = "";
  let suffix = "";
  if (startOff !== null && endOff !== null && endOff > startOff) {
    const clippedEnd = Math.min(endOff, startOff + MAX_BLOCK_ANCHOR_CHARS);
    selectedText = fullText.slice(startOff, clippedEnd);
    prefix = fullText.slice(Math.max(0, startOff - CONTEXT_WINDOW_CHARS), startOff);
    suffix = fullText.slice(clippedEnd, Math.min(fullText.length, clippedEnd + CONTEXT_WINDOW_CHARS));
  } else {
    selectedText = (blockEl.textContent ?? "").trim().slice(0, MAX_BLOCK_ANCHOR_CHARS);
  }
  if (!selectedText.trim()) return null;

  const headingPath = findHeadingPathInDoc(editor.state.doc, blockFrom);
  let lines: { start?: number; end?: number } = {};
  try {
    lines = findSourceLineRangeInMarkdown(
      editor.getMarkdown(),
      selectedText,
      prefix,
      suffix,
    );
  } catch {
    // Best-effort line mapping
  }

  return {
    selectedText,
    prefix,
    suffix,
    sourceLineStart: lines.start,
    sourceLineEnd: lines.end,
    headingPath,
  };
}
