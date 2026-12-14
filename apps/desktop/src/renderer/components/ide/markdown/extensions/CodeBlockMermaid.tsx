import { useState } from "react";
import CodeBlock from "@tiptap/extension-code-block";
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from "@tiptap/react";
import { cn } from "@renderer/lib/cn.js";
import { copyText } from "@renderer/lib/clipboard.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconCheck, IconCopy } from "@renderer/lib/icons.js";
import { MermaidBlock } from "@renderer/components/chat/MermaidBlock.js";

const COMMON_LANGUAGES = [
  "",
  "typescript",
  "javascript",
  "tsx",
  "jsx",
  "python",
  "bash",
  "shell",
  "json",
  "yaml",
  "markdown",
  "mermaid",
  "html",
  "css",
  "sql",
  "rust",
  "go",
  "java",
  "cpp",
  "c",
  "csharp",
  "php",
  "ruby",
  "swift",
  "kotlin",
  "dockerfile",
  "xml",
  "diff",
  "text",
] as const;

type MermaidDisplayMode = "chart" | "split" | "code";

function CodeBlockMermaidView({ node, updateAttributes, editor }: NodeViewProps) {
  const { t } = useI18n();
  const language = String(node.attrs.language ?? "");
  const isMermaid = language.toLowerCase() === "mermaid";
  const [copied, setCopied] = useState(false);
  // Default Mermaid blocks to live diagram view (or split when empty so the
  // user can immediately type diagram syntax).
  const [mermaidMode, setMermaidMode] = useState<MermaidDisplayMode>(() =>
    node.textContent.trim().length === 0 ? "split" : "chart",
  );

  const handleCopy = () => {
    void copyText(node.textContent).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  const editable = editor.isEditable;

  return (
    <NodeViewWrapper
      className={cn(
        "md-wysiwyg-code-block my-3 overflow-hidden rounded-lg border border-edge bg-surface-muted/45",
      )}
    >
      {/* Header bar — non-editable chrome */}
      <div
        contentEditable={false}
        className="flex items-center justify-between gap-2 border-b border-edge/70 bg-surface-muted/60 px-3 py-1.5 text-[11px] text-content-subtle select-none"
      >
        <div className="flex items-center gap-2">
          {editable ? (
            <select
              value={language}
              onChange={(e) => updateAttributes({ language: e.target.value || null })}
              aria-label={t("ide.mdWysiwyg.codeLangPlaceholder")}
              className="rounded bg-transparent px-1 py-0.5 font-mono text-[11px] text-content-muted outline-none hover:bg-surface-hover focus:bg-surface"
            >
              <option value="">plain</option>
              {COMMON_LANGUAGES.filter(Boolean).map((lang) => (
                <option key={lang} value={lang}>
                  {lang}
                </option>
              ))}
              {language && !COMMON_LANGUAGES.includes(language as (typeof COMMON_LANGUAGES)[number]) && (
                <option value={language}>{language}</option>
              )}
            </select>
          ) : (
            <span className="font-mono text-[11px] text-content-muted">
              {language || "plain"}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          {isMermaid && (
            <div className="mr-1 inline-flex items-center rounded-md border border-edge/80 bg-surface/70 p-0.5 text-[10.5px]">
              {(["chart", "split", "code"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMermaidMode(m)}
                  className={cn(
                    "rounded px-1.5 py-0.5 transition-colors",
                    mermaidMode === m
                      ? "bg-accent/15 font-medium text-accent"
                      : "text-content-subtle hover:text-content",
                  )}
                >
                  {m === "chart"
                    ? t("ide.mdWysiwyg.mermaidChart")
                    : m === "split"
                      ? t("ide.mdWysiwyg.mermaidSplit")
                      : t("ide.mdWysiwyg.mermaidCode")}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
            title={t("chatStream.copyCode")}
          >
            {copied ? (
              <>
                <IconCheck size={11} className="text-accent" />
                <span>{t("common.copied")}</span>
              </>
            ) : (
              <>
                <IconCopy size={11} />
                <span>{t("common.copy")}</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Body: always keep NodeViewContent mounted so ProseMirror keeps text/selection intact */}
      <div className={cn(isMermaid && mermaidMode === "split" && "grid grid-cols-1 md:grid-cols-2 md:divide-x md:divide-edge/70")}>
        <pre
          className={cn(
            "m-0 overflow-x-auto bg-transparent px-3.5 py-3 font-mono text-[12.5px] leading-[1.6] text-content",
            isMermaid && mermaidMode === "chart" && "hidden",
          )}
        >
          <NodeViewContent<"div"> as="div" className="outline-none" />
        </pre>

        {isMermaid && mermaidMode !== "code" && (
          <div
            contentEditable={false}
            onDoubleClick={() => {
              if (editable && mermaidMode === "chart") setMermaidMode("split");
            }}
            className="min-w-0 bg-surface/60 p-2"
          >
            <MermaidBlock rawCode={node.textContent} />
          </div>
        )}
      </div>
    </NodeViewWrapper>
  );
}

/** CodeBlock extension with interactive language selector, copy button,
 *  Tab indentation, and live Mermaid diagram preview/split editing. */
export const CodeBlockMermaid = CodeBlock.extend({
  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockMermaidView);
  },

  addKeyboardShortcuts() {
    return {
      ...this.parent?.(),
      Tab: () => {
        if (!this.editor.isActive("codeBlock")) return false;
        return this.editor.commands.insertContent("  ");
      },
      "Mod-Enter": () => {
        if (!this.editor.isActive("codeBlock")) return false;
        return this.editor.commands.exitCode();
      },
    };
  },
});
