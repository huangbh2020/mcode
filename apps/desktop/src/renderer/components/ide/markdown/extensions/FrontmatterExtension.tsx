import { useState } from "react";
import { Node, mergeAttributes, type MarkdownToken } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconChevronDown, IconChevronRight } from "@renderer/lib/icons.js";

function FrontmatterView({ node, updateAttributes, editor }: NodeViewProps) {
  const { t } = useI18n();
  const raw = String(node.attrs.raw ?? "");
  const [expanded, setExpanded] = useState(false);

  return (
    <NodeViewWrapper className="mb-4 select-none">
      <div
        contentEditable={false}
        className="overflow-hidden rounded-lg border border-edge/70 bg-surface-muted/35"
      >
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11px] font-medium text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
        >
          {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          <span className="font-mono">{t("ide.mdWysiwyg.frontmatterLabel")}</span>
        </button>
        {expanded && (
          <div className="border-t border-edge/60 p-2.5">
            <textarea
              value={raw}
              readOnly={!editor.isEditable}
              onChange={(e) => updateAttributes({ raw: e.target.value })}
              rows={Math.max(2, Math.min(12, raw.split("\n").length + 1))}
              className={cn(
                "w-full resize-y rounded bg-surface px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-content outline-none",
                editor.isEditable && "border border-edge/70 focus:border-accent",
              )}
            />
          </div>
        )}
      </div>
    </NodeViewWrapper>
  );
}

/** Preserves YAML frontmatter (`---\n...\n---`) at the top of Markdown files
 *  (common in docs / Obsidian / SKILL.md) instead of letting marked turn it
 *  into an `<hr>` + heading. */
export const FrontmatterExtension = Node.create({
  name: "frontmatter",
  group: "block",
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      raw: {
        default: "",
        parseHTML: (el) => el.getAttribute("data-raw") ?? "",
        renderHTML: (attrs) => ({ "data-raw": String(attrs.raw ?? "") }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="frontmatter"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes({ "data-type": "frontmatter" }, HTMLAttributes)];
  },

  addNodeView() {
    return ReactNodeViewRenderer(FrontmatterView);
  },

  markdownTokenName: "frontmatter",

  markdownTokenizer: {
    name: "frontmatter",
    level: "block",
    start: "---",
    tokenize(src: string, tokens: MarkdownToken[]): MarkdownToken | undefined {
      // Only treat `---...---` as YAML frontmatter at the very top of the doc.
      if (tokens.length > 0) return undefined;
      const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(src);
      if (!m) return undefined;
      return {
        type: "frontmatter",
        raw: m[0],
        text: m[1],
      };
    },
  },

  parseMarkdown(token) {
    return {
      type: "frontmatter",
      attrs: { raw: String(token.text ?? "") },
    };
  },

  renderMarkdown(node) {
    const raw = String(node.attrs?.raw ?? "");
    return `---\n${raw}\n---`;
  },
});
