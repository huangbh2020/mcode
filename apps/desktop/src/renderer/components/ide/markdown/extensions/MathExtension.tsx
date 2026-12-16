import { useEffect, useMemo, useRef, useState } from "react";
import katex from "katex";
import { InputRule, Node, mergeAttributes, type MarkdownToken } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";

function renderKatexHtml(latex: string, displayMode: boolean): { html: string; error: boolean } {
  const trimmed = latex.trim();
  if (!trimmed) return { html: "", error: false };
  try {
    const html = katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: false,
    });
    return { html, error: false };
  } catch {
    return { html: "", error: true };
  }
}

/* ───────────────────────── Block Math ($$...$$) ───────────────────────── */

function MathBlockView({ node, updateAttributes, editor, selected, getPos }: NodeViewProps) {
  const { t } = useI18n();
  const latex = String(node.attrs.latex ?? "");
  const [editing, setEditing] = useState(() => latex.trim().length === 0 && editor.isEditable);
  const [draft, setDraft] = useState(latex);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!editing) setDraft(latex);
  }, [latex, editing]);

  useEffect(() => {
    if (editing) {
      requestAnimationFrame(() => textareaRef.current?.focus({ preventScroll: true }));
    }
  }, [editing]);

  const rendered = useMemo(
    () => renderKatexHtml(editing ? draft : latex, true),
    [editing, draft, latex],
  );

  const commit = (refocusEditor: boolean) => {
    const next = draft.trim();
    if (next !== latex) {
      updateAttributes({ latex: next });
    }
    setEditing(false);
    if (refocusEditor) {
      const pos = typeof getPos === "function" ? getPos() : undefined;
      if (typeof pos === "number") {
        editor.commands.focus(pos + node.nodeSize);
      }
    }
  };

  return (
    <NodeViewWrapper
      className={cn(
        "my-3 rounded-lg border transition-colors select-none",
        selected || editing
          ? "border-accent/60 bg-surface-muted/40"
          : "border-edge/70 bg-surface-muted/25 hover:border-edge",
      )}
    >
      {editing && editor.isEditable ? (
        <div contentEditable={false} className="p-3">
          <div className="mb-1.5 flex items-center justify-between text-[11px] text-content-subtle">
            <span className="font-mono font-medium">$$ LaTeX</span>
            <button
              type="button"
              onClick={() => commit(true)}
              className="rounded bg-accent/15 px-2 py-0.5 text-[11px] font-medium text-accent transition-colors hover:bg-accent/25"
            >
              {t("ide.mdWysiwyg.mathDone")}
            </button>
          </div>
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => commit(false)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                commit(true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setDraft(latex);
                setEditing(false);
              }
            }}
            rows={Math.max(2, Math.min(8, draft.split("\n").length + 1))}
            placeholder={t("ide.mdWysiwyg.mathPlaceholder")}
            className="w-full resize-y rounded-md border border-edge bg-surface px-2.5 py-2 font-mono text-xs text-content placeholder:text-content-subtle focus:border-accent focus:outline-none"
          />
          {rendered.html && (
            <div
              className="mt-2.5 overflow-x-auto border-t border-edge/60 pt-2.5 text-center text-content"
              dangerouslySetInnerHTML={{ __html: rendered.html }}
            />
          )}
        </div>
      ) : (
        <div
          contentEditable={false}
          onClick={() => {
            if (editor.isEditable) setEditing(true);
          }}
          className={cn(
            "overflow-x-auto px-4 py-3 text-center",
            editor.isEditable && "cursor-pointer",
          )}
        >
          {rendered.html ? (
            <div
              className="text-content"
              dangerouslySetInnerHTML={{ __html: rendered.html }}
            />
          ) : (
            <span className="text-xs italic text-content-subtle">
              {t("ide.mdWysiwyg.mathEmpty")}
            </span>
          )}
        </div>
      )}
    </NodeViewWrapper>
  );
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    mathBlock: {
      insertMathBlock: (latex?: string) => ReturnType;
    };
    inlineMath: {
      insertInlineMath: (latex?: string) => ReturnType;
    };
  }
}

export const MathBlock = Node.create({
  name: "mathBlock",
  group: "block",
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-latex") ?? el.textContent ?? "",
        renderHTML: (attrs) => ({ "data-latex": String(attrs.latex ?? "") }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="math-block"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes({ "data-type": "math-block" }, HTMLAttributes)];
  },

  addCommands() {
    return {
      insertMathBlock:
        (latex = "") =>
        ({ commands }) =>
          commands.insertContent({ type: this.name, attrs: { latex } }),
    };
  },

  addInputRules() {
    return [
      new InputRule({
        find: /^\$\$\s$/,
        handler: ({ range, chain }) => {
          chain().deleteRange(range).insertContent({ type: this.name, attrs: { latex: "" } }).run();
        },
      }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(MathBlockView);
  },

  markdownTokenName: "mathBlock",

  markdownTokenizer: {
    name: "mathBlock",
    level: "block",
    start: "$$",
    tokenize(src: string): MarkdownToken | undefined {
      // Multi-line: $$\n...\n$$
      const multi = /^\$\$[ \t]*\r?\n([\s\S]*?)\r?\n\$\$[ \t]*(?:\r?\n|$)/.exec(src);
      if (multi) {
        return {
          type: "mathBlock",
          raw: multi[0],
          text: multi[1].trim(),
        };
      }
      // Single-line display block: $$ ... $$
      const single = /^\$\$[ \t]*([^\n$]+?)[ \t]*\$\$[ \t]*(?:\r?\n|$)/.exec(src);
      if (single) {
        return {
          type: "mathBlock",
          raw: single[0],
          text: single[1].trim(),
        };
      }
      return undefined;
    },
  },

  parseMarkdown(token) {
    return {
      type: "mathBlock",
      attrs: { latex: String(token.text ?? "").trim() },
    };
  },

  renderMarkdown(node) {
    const latex = String(node.attrs?.latex ?? "").trim();
    return `$$\n${latex}\n$$`;
  },
});

/* ───────────────────────── Inline Math ($...$) ───────────────────────── */

function InlineMathView({ node, updateAttributes, editor, selected, getPos }: NodeViewProps) {
  const { t } = useI18n();
  const latex = String(node.attrs.latex ?? "");
  const [editing, setEditing] = useState(() => latex.trim().length === 0 && editor.isEditable);
  const [draft, setDraft] = useState(latex);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) setDraft(latex);
  }, [latex, editing]);

  useEffect(() => {
    if (editing) {
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
    }
  }, [editing]);

  const rendered = useMemo(() => renderKatexHtml(latex, false), [latex]);

  const commit = (refocusEditor: boolean) => {
    const next = draft.trim();
    if (next !== latex) {
      updateAttributes({ latex: next });
    }
    setEditing(false);
    if (refocusEditor) {
      const pos = typeof getPos === "function" ? getPos() : undefined;
      if (typeof pos === "number") {
        editor.commands.focus(pos + node.nodeSize);
      }
    }
  };

  if (editing && editor.isEditable) {
    return (
      <NodeViewWrapper as="span" className="inline-flex items-center align-baseline">
        <span
          contentEditable={false}
          className="inline-flex items-center gap-1 rounded border border-accent bg-surface px-1.5 py-0.5 shadow-sm"
        >
          <span className="font-mono text-[11px] text-content-subtle">$</span>
          <input
            ref={inputRef}
            type="text"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => commit(false)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commit(true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                setDraft(latex);
                setEditing(false);
              }
            }}
            placeholder="x^2"
            size={Math.max(6, Math.min(40, draft.length + 2))}
            className="bg-transparent font-mono text-xs text-content outline-none"
          />
          <span className="font-mono text-[11px] text-content-subtle">$</span>
        </span>
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper as="span" className="inline align-baseline">
      <span
        contentEditable={false}
        onClick={() => {
          if (editor.isEditable) setEditing(true);
        }}
        className={cn(
          "inline-block rounded px-1 py-0.5 align-baseline transition-colors",
          editor.isEditable && "cursor-pointer hover:bg-surface-muted/80",
          selected && "bg-accent/15 ring-1 ring-accent/50",
        )}
        title={latex || t("ide.mdWysiwyg.mathEmpty")}
      >
        {rendered.html ? (
          <span dangerouslySetInnerHTML={{ __html: rendered.html }} />
        ) : (
          <span className="font-mono text-xs italic text-content-subtle">
            ${latex || t("ide.mdWysiwyg.mathEmpty")}$
          </span>
        )}
      </span>
    </NodeViewWrapper>
  );
}

export const InlineMath = Node.create({
  name: "inlineMath",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-latex") ?? el.textContent ?? "",
        renderHTML: (attrs) => ({ "data-latex": String(attrs.latex ?? "") }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="inline-math"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes({ "data-type": "inline-math" }, HTMLAttributes)];
  },

  addCommands() {
    return {
      insertInlineMath:
        (latex = "") =>
        ({ commands }) =>
          commands.insertContent({ type: this.name, attrs: { latex } }),
    };
  },

  addInputRules() {
    return [
      new InputRule({
        find: /(?:^|\s)\$([^$\n]+?)\$$/,
        handler: ({ range, match, chain }) => {
          const full = match[0];
          const latex = match[1]?.trim() ?? "";
          if (!latex) return;
          const leadingSpace = full.startsWith(" ") || full.startsWith("\t") ? 1 : 0;
          chain()
            .deleteRange({ from: range.from + leadingSpace, to: range.to })
            .insertContent({ type: this.name, attrs: { latex } })
            .run();
        },
      }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(InlineMathView);
  },

  markdownTokenName: "inlineMath",

  markdownTokenizer: {
    name: "inlineMath",
    level: "inline",
    start: "$",
    tokenize(src: string): MarkdownToken | undefined {
      if (src.startsWith("$$")) return undefined;
      // Avoid matching currency like `$100` or `$5 and $10`
      const m = /^\$(?!\s)([^$\n`]+?)(?<!\s)\$(?!\d)/.exec(src);
      if (!m) return undefined;
      const body = m[1];
      // Reject obvious currency ranges such as `$5 - $10` or `$10 to $20`
      if (/^\d[\d,.]*\s+(?:to|and|or|-)\s*$/i.test(body)) return undefined;
      return {
        type: "inlineMath",
        raw: m[0],
        text: body,
      };
    },
  },

  parseMarkdown(token) {
    return {
      type: "inlineMath",
      attrs: { latex: String(token.text ?? "") },
    };
  },

  renderMarkdown(node) {
    const latex = String(node.attrs?.latex ?? "");
    return `$${latex}$`;
  },
});
