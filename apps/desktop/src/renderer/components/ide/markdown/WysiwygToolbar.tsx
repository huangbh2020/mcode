import { useEffect, useState } from "react";
import type { Editor } from "@tiptap/react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  IconArrowBackUp,
  IconArrowForwardUp,
  IconBlockquote,
  IconBold,
  IconCode,
  IconCodeDots,
  IconH1,
  IconH2,
  IconH3,
  IconHighlight,
  IconItalic,
  IconLink,
  IconList,
  IconListCheck,
  IconListNumbers,
  IconMathFunction,
  IconPhoto,
  IconPilcrow,
  IconSeparatorHorizontal,
  IconSitemap,
  IconStrikethrough,
  IconTable,
} from "@renderer/lib/icons.js";

const STARTER_MERMAID = `flowchart LR
  A[开始] --> B[处理]
  B --> C[完成]`;

/** Compact, collapsible top formatting ribbon for the WYSIWYG Markdown editor. */
export function WysiwygToolbar({
  editor,
  onOpenLink,
  onPickImage,
}: {
  editor: Editor;
  onOpenLink: () => void;
  onPickImage?: () => void;
}) {
  const { t } = useI18n();
  const [, setTick] = useState(0);

  useEffect(() => {
    const rerender = () => setTick((n) => n + 1);
    editor.on("selectionUpdate", rerender);
    editor.on("transaction", rerender);
    return () => {
      editor.off("selectionUpdate", rerender);
      editor.off("transaction", rerender);
    };
  }, [editor]);

  return (
    <div
      onMouseDown={(e) => e.preventDefault()}
      className="flex shrink-0 flex-wrap items-center gap-0.5 border-b border-edge-panel bg-surface-muted/30 px-2.5 py-1 select-none"
    >
      <ToolBtn
        onClick={() => editor.chain().focus().undo().run()}
        disabled={!editor.can().undo()}
        title={t("ide.mdWysiwyg.undo")}
      >
        <IconArrowBackUp size={14} />
      </ToolBtn>
      <ToolBtn
        onClick={() => editor.chain().focus().redo().run()}
        disabled={!editor.can().redo()}
        title={t("ide.mdWysiwyg.redo")}
      >
        <IconArrowForwardUp size={14} />
      </ToolBtn>

      <Divider />

      <ToolBtn
        active={editor.isActive("paragraph") && !editor.isActive("heading")}
        onClick={() => editor.chain().focus().setParagraph().run()}
        title={t("ide.mdWysiwyg.paragraph")}
      >
        <IconPilcrow size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("heading", { level: 1 })}
        onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
        title={t("ide.mdWysiwyg.heading1")}
      >
        <IconH1 size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("heading", { level: 2 })}
        onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
        title={t("ide.mdWysiwyg.heading2")}
      >
        <IconH2 size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("heading", { level: 3 })}
        onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
        title={t("ide.mdWysiwyg.heading3")}
      >
        <IconH3 size={14} />
      </ToolBtn>

      <Divider />

      <ToolBtn
        active={editor.isActive("bold")}
        onClick={() => editor.chain().focus().toggleBold().run()}
        title={t("ide.mdWysiwyg.bold")}
      >
        <IconBold size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("italic")}
        onClick={() => editor.chain().focus().toggleItalic().run()}
        title={t("ide.mdWysiwyg.italic")}
      >
        <IconItalic size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("strike")}
        onClick={() => editor.chain().focus().toggleStrike().run()}
        title={t("ide.mdWysiwyg.strike")}
      >
        <IconStrikethrough size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("code")}
        onClick={() => editor.chain().focus().toggleCode().run()}
        title={t("ide.mdWysiwyg.inlineCode")}
      >
        <IconCode size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("highlight")}
        onClick={() => editor.chain().focus().toggleHighlight().run()}
        title={t("ide.mdWysiwyg.highlight")}
      >
        <IconHighlight size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("link")}
        onClick={onOpenLink}
        title={t("ide.mdWysiwyg.link")}
      >
        <IconLink size={14} />
      </ToolBtn>

      <Divider />

      <ToolBtn
        active={editor.isActive("bulletList")}
        onClick={() => editor.chain().focus().toggleBulletList().run()}
        title={t("ide.mdWysiwyg.bulletList")}
      >
        <IconList size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("orderedList")}
        onClick={() => editor.chain().focus().toggleOrderedList().run()}
        title={t("ide.mdWysiwyg.orderedList")}
      >
        <IconListNumbers size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("taskList")}
        onClick={() => editor.chain().focus().toggleTaskList().run()}
        title={t("ide.mdWysiwyg.taskList")}
      >
        <IconListCheck size={14} />
      </ToolBtn>

      <Divider />

      <ToolBtn
        active={editor.isActive("blockquote")}
        onClick={() => editor.chain().focus().toggleBlockquote().run()}
        title={t("ide.mdWysiwyg.blockquote")}
      >
        <IconBlockquote size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("codeBlock")}
        onClick={() => editor.chain().focus().toggleCodeBlock().run()}
        title={t("ide.mdWysiwyg.codeBlock")}
      >
        <IconCodeDots size={14} />
      </ToolBtn>
      <ToolBtn
        onClick={() =>
          editor
            .chain()
            .focus()
            .insertContent({
              type: "codeBlock",
              attrs: { language: "mermaid" },
              content: [{ type: "text", text: STARTER_MERMAID }],
            })
            .run()
        }
        title={t("ide.mdWysiwyg.mermaid")}
      >
        <IconSitemap size={14} />
      </ToolBtn>
      <ToolBtn
        onClick={() => editor.chain().focus().insertMathBlock("").run()}
        title={t("ide.mdWysiwyg.mathBlock")}
      >
        <IconMathFunction size={14} />
      </ToolBtn>
      <ToolBtn
        active={editor.isActive("table")}
        onClick={() =>
          editor.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
        }
        title={t("ide.mdWysiwyg.table")}
      >
        <IconTable size={14} />
      </ToolBtn>
      <ToolBtn
        onClick={() => editor.chain().focus().setHorizontalRule().run()}
        title={t("ide.mdWysiwyg.divider")}
      >
        <IconSeparatorHorizontal size={14} />
      </ToolBtn>
      {onPickImage && (
        <ToolBtn onClick={onPickImage} title={t("ide.mdWysiwyg.image")}>
          <IconPhoto size={14} />
        </ToolBtn>
      )}
    </div>
  );
}

function Divider() {
  return <span className="mx-1 h-3.5 w-px bg-edge/70" />;
}

function ToolBtn({
  active = false,
  disabled = false,
  onClick,
  title,
  children,
}: {
  active?: boolean;
  disabled?: boolean;
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className={cn(
        "flex h-6 w-6 items-center justify-center rounded transition-colors",
        active
          ? "bg-accent/15 text-accent"
          : "text-content-muted hover:bg-surface-hover hover:text-content",
        disabled && "cursor-default opacity-35 hover:bg-transparent hover:text-content-muted",
      )}
    >
      {children}
    </button>
  );
}
