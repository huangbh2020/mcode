import { Extension, type Editor } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export const MAX_SEARCH_MATCHES = 5000;

export const SEARCH_PLUGIN_KEY = new PluginKey<SearchPluginState>("mdSearchDecorations");

export interface SearchMatch {
  from: number;
  to: number;
}

export interface SearchPluginState {
  query: string;
  matchCase: boolean;
  matches: SearchMatch[];
  activeIndex: number;
  capped: boolean;
  decorations: DecorationSet;
}

export interface SearchMeta {
  query?: string;
  matchCase?: boolean;
  activeIndex?: number;
  preferFromPos?: number;
}

interface TextRun {
  charStart: number;
  charEnd: number;
  pmStart: number;
  pmEnd: number;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function collectSearchableDocText(doc: PmNode): { fullText: string; runs: TextRun[] } {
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
    } else if (node.type.name === "hardBreak") {
      chunks.push("\n");
      charOffset += 1;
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

function charRangeToPmRange(
  runs: readonly TextRun[],
  charStart: number,
  charEnd: number,
): SearchMatch | null {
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

function findMatchesInDoc(
  doc: PmNode,
  query: string,
  matchCase: boolean,
): { matches: SearchMatch[]; capped: boolean } {
  if (!query) return { matches: [], capped: false };
  const { fullText, runs } = collectSearchableDocText(doc);
  if (runs.length === 0 || !fullText) return { matches: [], capped: false };

  const re = new RegExp(escapeRegExp(query), matchCase ? "g" : "gi");
  const matches: SearchMatch[] = [];
  let capped = false;
  let m: RegExpExecArray | null;

  while ((m = re.exec(fullText)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const range = charRangeToPmRange(runs, m.index, m.index + m[0].length);
    if (range) {
      if (matches.length >= MAX_SEARCH_MATCHES) {
        capped = true;
        break;
      }
      matches.push(range);
    }
  }

  return { matches, capped };
}

function buildSearchDecorations(
  doc: PmNode,
  matches: readonly SearchMatch[],
  activeIndex: number,
): DecorationSet {
  if (matches.length === 0) return DecorationSet.empty;
  const decos: Decoration[] = matches.map((m, i) =>
    i === activeIndex
      ? Decoration.inline(m.from, m.to, {
          class: "md-wysiwyg-search-match md-wysiwyg-search-match-current",
          "data-md-search-current": "true",
        })
      : Decoration.inline(m.from, m.to, {
          class: "md-wysiwyg-search-match",
        }),
  );
  return DecorationSet.create(doc, decos);
}

const EMPTY_STATE: SearchPluginState = {
  query: "",
  matchCase: false,
  matches: [],
  activeIndex: -1,
  capped: false,
  decorations: DecorationSet.empty,
};

/** ProseMirror Decoration plugin that highlights in-document search matches
 *  without mutating document content, Markdown serialization, or undo history. */
export const SearchDecorations = Extension.create({
  name: "mdSearchDecorations",

  addProseMirrorPlugins() {
    return [
      new Plugin<SearchPluginState>({
        key: SEARCH_PLUGIN_KEY,
        state: {
          init: () => EMPTY_STATE,
          apply(tr, prev, _oldState, newState) {
            const meta = tr.getMeta(SEARCH_PLUGIN_KEY) as SearchMeta | undefined;
            if (!meta && !tr.docChanged) return prev;

            const nextQuery = meta?.query !== undefined ? meta.query : prev.query;
            const nextMatchCase = meta?.matchCase !== undefined ? meta.matchCase : prev.matchCase;

            if (!nextQuery) {
              if (!prev.query && prev.matches.length === 0 && prev.matchCase === nextMatchCase) {
                return prev;
              }
              return {
                query: "",
                matchCase: nextMatchCase,
                matches: [],
                activeIndex: -1,
                capped: false,
                decorations: DecorationSet.empty,
              };
            }

            const needsRecompute =
              tr.docChanged || nextQuery !== prev.query || nextMatchCase !== prev.matchCase;

            if (needsRecompute) {
              const { matches, capped } = findMatchesInDoc(newState.doc, nextQuery, nextMatchCase);
              let nextActive = -1;
              if (matches.length > 0) {
                if (typeof meta?.activeIndex === "number") {
                  nextActive = ((meta.activeIndex % matches.length) + matches.length) % matches.length;
                } else if (typeof meta?.preferFromPos === "number") {
                  const foundIdx = matches.findIndex((m) => m.from >= meta.preferFromPos!);
                  nextActive = foundIdx >= 0 ? foundIdx : 0;
                } else {
                  nextActive = prev.activeIndex >= 0 ? Math.min(prev.activeIndex, matches.length - 1) : 0;
                }
              }
              return {
                query: nextQuery,
                matchCase: nextMatchCase,
                matches,
                activeIndex: nextActive,
                capped,
                decorations: buildSearchDecorations(newState.doc, matches, nextActive),
              };
            }

            if (typeof meta?.activeIndex === "number") {
              const len = prev.matches.length;
              const nextActive = len === 0 ? -1 : ((meta.activeIndex % len) + len) % len;
              if (nextActive === prev.activeIndex) return prev;
              return {
                ...prev,
                activeIndex: nextActive,
                decorations: buildSearchDecorations(newState.doc, prev.matches, nextActive),
              };
            }

            return prev;
          },
        },
        props: {
          decorations(state) {
            return SEARCH_PLUGIN_KEY.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});

export function updateEditorSearch(editor: Editor, meta: SearchMeta): SearchPluginState | null {
  if (editor.isDestroyed) return null;
  const tr = editor.state.tr
    .setMeta("addToHistory", false)
    .setMeta("preventUpdate", true)
    .setMeta(SEARCH_PLUGIN_KEY, meta);
  editor.view.dispatch(tr);
  return SEARCH_PLUGIN_KEY.getState(editor.state) ?? null;
}

export function getEditorSearchState(editor: Editor): SearchPluginState {
  if (editor.isDestroyed) return EMPTY_STATE;
  return SEARCH_PLUGIN_KEY.getState(editor.state) ?? EMPTY_STATE;
}

/** Scroll the active search decoration into view within `scrollContainer`. */
export function scrollToCurrentSearchMatch(
  editor: Editor,
  scrollContainer: HTMLElement | null,
): void {
  if (editor.isDestroyed) return;
  const el = editor.view.dom.querySelector<HTMLElement>('[data-md-search-current="true"]');
  if (!el) return;
  const target =
    el.offsetParent !== null ? el : el.closest<HTMLElement>(".md-wysiwyg-code-block");
  if (!target) return;

  if (!scrollContainer) {
    target.scrollIntoView({ block: "center", inline: "nearest" });
    return;
  }

  const elRect = target.getBoundingClientRect();
  const scRect = scrollContainer.getBoundingClientRect();
  const pad = 40;
  if (elRect.top < scRect.top + pad || elRect.bottom > scRect.bottom - pad) {
    const targetTop =
      scrollContainer.scrollTop +
      (elRect.top - scRect.top) -
      scrollContainer.clientHeight * 0.35;
    scrollContainer.scrollTo({ top: Math.max(0, targetTop) });
  }
  if (elRect.left < scRect.left || elRect.right > scRect.right) {
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}
