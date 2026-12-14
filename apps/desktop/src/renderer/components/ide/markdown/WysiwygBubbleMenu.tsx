import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  IconBold,
  IconCheck,
  IconCode,
  IconColumnInsertLeft,
  IconColumnInsertRight,
  IconColumnRemove,
  IconExternalLink,
  IconH1,
  IconH2,
  IconH3,
  IconHighlight,
  IconItalic,
  IconLink,
  IconMathFunction,
  IconMessage,
  IconRowInsertBottom,
  IconRowInsertTop,
  IconRowRemove,
  IconStrikethrough,
  IconTableOff,
  IconUnlink,
  IconX,
} from "@renderer/lib/icons.js";

/** Floating Feishu/Typora-style selection bubble menu + contextual table bar.
 *  Positioned via ProseMirror `coordsAtPos` and rendered into `document.body`
 *  so overflow containers never clip it. */
export function WysiwygBubbleMenu({
  editor,
  linkTriggerNonce,
  onStartAnnotate,
}: {
  editor: Editor;
  /** Bumped by Ctrl+K or toolbar Link button to open the link editor inline. */
  linkTriggerNonce: number;
  /** When provided, adds a Feishu-style "Annotate" CTA to the selection bubble bar. */
  onStartAnnotate?: (rect: { top: number; bottom: number; left: number; right: number }) => void;
}) {
  const { t } = useI18n();
  const [selectionRect, setSelectionRect] = useState<{
    top: number;
    bottom: number;
    left: number;
    right: number;
  } | null>(null);
  const [tableRect, setTableRect] = useState<{ top: number; left: number } | null>(null);
  const [linkMode, setLinkMode] = useState(false);
  const [linkDraft, setLinkDraft] = useState("");
  const linkInputRef = useRef<HTMLInputElement>(null);
  const [, setTick] = useState(0);

  // Track editor selection & active marks/nodes
  useEffect(() => {
    const sync = () => {
      setTick((n) => n + 1);
      if (editor.isDestroyed) {
        setSelectionRect(null);
        setTableRect(null);
        return;
      }

      // Contextual table bar when caret is inside any table cell (editable only)
      if (editor.isEditable && editor.isActive("table")) {
        const { from } = editor.state.selection;
        try {
          const dom = editor.view.domAtPos(from).node;
          const el = dom instanceof HTMLElement ? dom : dom.parentElement;
          const tableEl = el?.closest("table");
          if (tableEl) {
            const tr = tableEl.getBoundingClientRect();
            setTableRect({
              top: Math.max(8, tr.top - 36),
              left: Math.min(Math.max(tr.left, 12), window.innerWidth - 260),
            });
          } else {
            setTableRect(null);
          }
        } catch {
          setTableRect(null);
        }
      } else {
        setTableRect(null);
      }

      const { selection } = editor.state;
      // Don't show bubble on empty selections. In read-only mode, still show
      // if annotations are enabled so external .md files can be annotated.
      if (selection.empty || (!editor.isEditable && !onStartAnnotate)) {
        if (!linkMode) setSelectionRect(null);
        return;
      }
      if (editor.isEditable && editor.isActive("codeBlock") && !onStartAnnotate) {
        if (!linkMode) setSelectionRect(null);
        return;
      }
      if (!editor.isFocused && editor.isEditable) {
        if (!linkMode) setSelectionRect(null);
        return;
      }

      try {
        const start = editor.view.coordsAtPos(selection.from);
        const end = editor.view.coordsAtPos(selection.to);
        setSelectionRect({
          top: Math.min(start.top, end.top),
          bottom: Math.max(start.bottom, end.bottom),
          left: Math.min(start.left, end.left),
          right: Math.max(start.right, end.right),
        });
      } catch {
        setSelectionRect(null);
      }
    };

    const onBlur = () => {
      // Delay slightly so clicking bubble buttons doesn't dismiss before click fires
      setTimeout(() => {
        if (!linkMode && !editor.isFocused) {
          setSelectionRect(null);
        }
      }, 150);
    };

    editor.on("selectionUpdate", sync);
    editor.on("transaction", sync);
    editor.on("blur", onBlur);
    return () => {
      editor.off("selectionUpdate", sync);
      editor.off("transaction", sync);
      editor.off("blur", onBlur);
    };
  }, [editor, linkMode, onStartAnnotate]);

  // Open link input when user presses Ctrl+K or clicks Link in toolbar
  useEffect(() => {
    if (linkTriggerNonce === 0) return;
    const { selection } = editor.state;
    const existingHref = String(editor.getAttributes("link").href ?? "");
    setLinkDraft(existingHref);
    setLinkMode(true);
    try {
      const start = editor.view.coordsAtPos(selection.from);
      const end = editor.view.coordsAtPos(selection.to);
      setSelectionRect({
        top: Math.min(start.top, end.top),
        bottom: Math.max(start.bottom, end.bottom),
        left: Math.min(start.left, end.left),
        right: Math.max(start.right, end.right),
      });
    } catch {
      // keep existing rect
    }
    requestAnimationFrame(() => linkInputRef.current?.focus());
  }, [linkTriggerNonce, editor]);

  const openLinkInput = () => {
    setLinkDraft(String(editor.getAttributes("link").href ?? ""));
    setLinkMode(true);
    requestAnimationFrame(() => linkInputRef.current?.focus());
  };

  const applyLink = () => {
    const url = linkDraft.trim();
    if (!url) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    } else {
      editor.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
    }
    setLinkMode(false);
    setSelectionRect(null);
  };

  const removeLink = () => {
    editor.chain().focus().extendMarkRange("link").unsetLink().run();
    setLinkMode(false);
    setSelectionRect(null);
  };

  const bubble = selectionRect ? (
    <div
      style={{
        position: "fixed",
        left: Math.min(
          Math.max((selectionRect.left + selectionRect.right) / 2, 160),
          window.innerWidth - 160,
        ),
        top:
          selectionRect.top > 56
            ? selectionRect.top - 44
            : selectionRect.bottom + 8,
        transform: "translateX(-50%)",
      }}
      onMouseDown={(e) => {
        // Keep ProseMirror selection intact when clicking formatting buttons
        if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
      }}
      className="z-50 flex items-center gap-0.5 rounded-lg border border-edge bg-surface/95 p-1 shadow-xl backdrop-blur-md"
    >
      {linkMode ? (
        <div className="flex items-center gap-1 px-1">
          <input
            ref={linkInputRef}
            type="text"
            value={linkDraft}
            onChange={(e) => setLinkDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyLink();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setLinkMode(false);
                editor.commands.focus();
              }
            }}
            placeholder={t("ide.mdWysiwyg.linkPlaceholder")}
            className="h-6 w-56 rounded border border-edge bg-surface-input px-2 text-xs text-content focus:border-accent focus:outline-none"
          />
          <button
            type="button"
            onClick={applyLink}
            title={t("ide.mdWysiwyg.linkApply")}
            className="flex h-6 w-6 items-center justify-center rounded bg-accent text-white hover:bg-accent/90"
          >
            <IconCheck size={13} />
          </button>
          {editor.isActive("link") && (
            <>
              <a
                href={linkDraft}
                target="_blank"
                rel="noreferrer"
                title={t("ide.mdWysiwyg.linkOpen")}
                className="flex h-6 w-6 items-center justify-center rounded text-content-muted hover:bg-surface-hover hover:text-content"
              >
                <IconExternalLink size={13} />
              </a>
              <button
                type="button"
                onClick={removeLink}
                title={t("ide.mdWysiwyg.linkRemove")}
                className="flex h-6 w-6 items-center justify-center rounded text-danger/80 hover:bg-danger/10 hover:text-danger"
              >
                <IconUnlink size={13} />
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => {
              setLinkMode(false);
              editor.commands.focus();
            }}
            className="flex h-6 w-6 items-center justify-center rounded text-content-subtle hover:bg-surface-hover hover:text-content"
          >
            <IconX size={13} />
          </button>
        </div>
      ) : (
        <>
          {editor.isEditable && !editor.isActive("codeBlock") && (
            <>
              <BubbleBtn
                active={editor.isActive("heading", { level: 1 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}
                title={t("ide.mdWysiwyg.heading1")}
              >
                <IconH1 size={14} />
              </BubbleBtn>
              <BubbleBtn
                active={editor.isActive("heading", { level: 2 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
                title={t("ide.mdWysiwyg.heading2")}
              >
                <IconH2 size={14} />
              </BubbleBtn>
              <BubbleBtn
                active={editor.isActive("heading", { level: 3 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}
                title={t("ide.mdWysiwyg.heading3")}
              >
                <IconH3 size={14} />
              </BubbleBtn>
              <span className="mx-0.5 h-4 w-px bg-edge/70" />
              <BubbleBtn
                active={editor.isActive("bold")}
                onClick={() => editor.chain().focus().toggleBold().run()}
                title={t("ide.mdWysiwyg.bold")}
              >
                <IconBold size={14} />
              </BubbleBtn>
              <BubbleBtn
                active={editor.isActive("italic")}
                onClick={() => editor.chain().focus().toggleItalic().run()}
                title={t("ide.mdWysiwyg.italic")}
              >
                <IconItalic size={14} />
              </BubbleBtn>
              <BubbleBtn
                active={editor.isActive("strike")}
                onClick={() => editor.chain().focus().toggleStrike().run()}
                title={t("ide.mdWysiwyg.strike")}
              >
                <IconStrikethrough size={14} />
              </BubbleBtn>
              <BubbleBtn
                active={editor.isActive("code")}
                onClick={() => editor.chain().focus().toggleCode().run()}
                title={t("ide.mdWysiwyg.inlineCode")}
              >
                <IconCode size={14} />
              </BubbleBtn>
              <BubbleBtn
                active={editor.isActive("highlight")}
                onClick={() => editor.chain().focus().toggleHighlight().run()}
                title={t("ide.mdWysiwyg.highlight")}
              >
                <IconHighlight size={14} />
              </BubbleBtn>
              <span className="mx-0.5 h-4 w-px bg-edge/70" />
              <BubbleBtn
                active={editor.isActive("link")}
                onClick={openLinkInput}
                title={t("ide.mdWysiwyg.link")}
              >
                <IconLink size={14} />
              </BubbleBtn>
              <BubbleBtn
                active={false}
                onClick={() => {
                  const { from, to } = editor.state.selection;
                  const selectedText = editor.state.doc.textBetween(from, to, " ");
                  editor.chain().focus().deleteSelection().insertInlineMath(selectedText).run();
                }}
                title={t("ide.mdWysiwyg.inlineMath")}
              >
                <IconMathFunction size={14} />
              </BubbleBtn>
            </>
          )}
          {onStartAnnotate && (
            <>
              {editor.isEditable && !editor.isActive("codeBlock") && (
                <span className="mx-0.5 h-4 w-px bg-edge/70" />
              )}
              <button
                type="button"
                onClick={() => {
                  const rect = selectionRect;
                  setSelectionRect(null);
                  onStartAnnotate(rect);
                }}
                title={t("ide.mdAnnotate.addTitle")}
                className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] font-semibold text-amber-500 transition-colors hover:bg-amber-500/10"
              >
                <IconMessage size={12} />
                <span>{t("ide.mdAnnotate.add")}</span>
              </button>
            </>
          )}
        </>
      )}
    </div>
  ) : null;

  const tableBar =
    tableRect && !selectionRect ? (
      <div
        style={{ position: "fixed", top: tableRect.top, left: tableRect.left }}
        onMouseDown={(e) => e.preventDefault()}
        className="z-40 flex items-center gap-0.5 rounded-lg border border-edge bg-surface/95 p-0.5 shadow-lg backdrop-blur-md"
      >
        <BubbleBtn
          active={false}
          onClick={() => editor.chain().focus().addRowBefore().run()}
          title={t("ide.mdWysiwyg.tableAddRowAbove")}
        >
          <IconRowInsertTop size={13} />
        </BubbleBtn>
        <BubbleBtn
          active={false}
          onClick={() => editor.chain().focus().addRowAfter().run()}
          title={t("ide.mdWysiwyg.tableAddRowBelow")}
        >
          <IconRowInsertBottom size={13} />
        </BubbleBtn>
        <BubbleBtn
          active={false}
          onClick={() => editor.chain().focus().deleteRow().run()}
          title={t("ide.mdWysiwyg.tableDeleteRow")}
        >
          <IconRowRemove size={13} />
        </BubbleBtn>
        <span className="mx-0.5 h-3.5 w-px bg-edge/70" />
        <BubbleBtn
          active={false}
          onClick={() => editor.chain().focus().addColumnBefore().run()}
          title={t("ide.mdWysiwyg.tableAddColLeft")}
        >
          <IconColumnInsertLeft size={13} />
        </BubbleBtn>
        <BubbleBtn
          active={false}
          onClick={() => editor.chain().focus().addColumnAfter().run()}
          title={t("ide.mdWysiwyg.tableAddColRight")}
        >
          <IconColumnInsertRight size={13} />
        </BubbleBtn>
        <BubbleBtn
          active={false}
          onClick={() => editor.chain().focus().deleteColumn().run()}
          title={t("ide.mdWysiwyg.tableDeleteCol")}
        >
          <IconColumnRemove size={13} />
        </BubbleBtn>
        <span className="mx-0.5 h-3.5 w-px bg-edge/70" />
        <BubbleBtn
          active={false}
          danger
          onClick={() => editor.chain().focus().deleteTable().run()}
          title={t("ide.mdWysiwyg.tableDelete")}
        >
          <IconTableOff size={13} />
        </BubbleBtn>
      </div>
    ) : null;

  return (
    <>
      {bubble && createPortal(bubble, document.body)}
      {tableBar && createPortal(tableBar, document.body)}
    </>
  );
}

function BubbleBtn({
  active,
  danger,
  onClick,
  title,
  children,
}: {
  active: boolean;
  danger?: boolean;
  onClick: () => void;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={cn(
        "flex h-6 w-6 items-center justify-center rounded transition-colors",
        active
          ? "bg-accent/15 text-accent"
          : danger
            ? "text-content-muted hover:bg-danger/10 hover:text-danger"
            : "text-content-muted hover:bg-surface-hover hover:text-content",
      )}
    >
      {children}
    </button>
  );
}
