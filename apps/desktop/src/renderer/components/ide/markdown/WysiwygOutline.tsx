import { useEffect, useState } from "react";
import type { Editor } from "@tiptap/react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconListTree, IconX } from "@renderer/lib/icons.js";

export interface OutlineHeading {
  id: string;
  level: number;
  text: string;
  pos: number;
}

/** Extract heading nodes from the ProseMirror document in order. */
export function extractHeadings(editor: Editor): OutlineHeading[] {
  const result: OutlineHeading[] = [];
  let idx = 0;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      const text = node.textContent.trim();
      if (text) {
        result.push({
          id: `h-${idx++}-${pos}`,
          level: Number(node.attrs.level ?? 1),
          text,
          pos,
        });
      }
    }
  });
  return result;
}

/** Adaptive document outline (TOC):
 *  - Wide pane (`overlay = false`): docked clean right sidebar
 *  - Narrow pane (`overlay = true`): floating frosted drawer over right edge */
export function WysiwygOutline({
  editor,
  scrollContainer,
  open,
  overlay,
  onClose,
}: {
  editor: Editor;
  scrollContainer: HTMLDivElement | null;
  open: boolean;
  overlay: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [headings, setHeadings] = useState<OutlineHeading[]>(() => extractHeadings(editor));
  const [activePos, setActivePos] = useState<number | null>(null);

  // Re-extract headings whenever document changes
  useEffect(() => {
    const sync = () => setHeadings(extractHeadings(editor));
    sync();
    editor.on("update", sync);
    return () => {
      editor.off("update", sync);
    };
  }, [editor]);

  // Track which heading sits at/above the top third of the scroll viewport
  useEffect(() => {
    if (!open || !scrollContainer || headings.length === 0) return;
    let raf = 0;
    const computeActive = () => {
      raf = 0;
      const containerTop = scrollContainer.getBoundingClientRect().top;
      const threshold = containerTop + 96;
      let current: number | null = headings[0]?.pos ?? null;
      for (const h of headings) {
        try {
          const dom = editor.view.nodeDOM(h.pos);
          if (dom instanceof HTMLElement) {
            const top = dom.getBoundingClientRect().top;
            if (top <= threshold) current = h.pos;
          }
        } catch {
          // ignore stale pos mid-update
        }
      }
      setActivePos(current);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(computeActive);
    };
    computeActive();
    scrollContainer.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scrollContainer.removeEventListener("scroll", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [open, scrollContainer, headings, editor]);

  if (!open) return null;

  const minLevel = headings.reduce((m, h) => Math.min(m, h.level), 6);

  const jumpTo = (pos: number) => {
    try {
      const dom = editor.view.nodeDOM(pos);
      if (dom instanceof HTMLElement) {
        dom.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      editor.chain().focus().setTextSelection(pos + 1).run();
      setActivePos(pos);
      if (overlay) onClose();
    } catch {
      // ignore
    }
  };

  return (
    <aside
      className={cn(
        "flex flex-col overflow-hidden",
        overlay
          ? "absolute bottom-2.5 right-2.5 top-2.5 z-30 w-[min(240px,calc(100%-20px))] rounded-xl border border-edge bg-surface/95 shadow-2xl backdrop-blur-md"
          : "w-[220px] shrink-0 border-l border-edge bg-surface-muted/25",
      )}
    >
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-edge/60 px-3">
        <div className="flex items-center gap-1.5 text-[11px] font-semibold text-content-muted">
          <IconListTree size={13} className="text-content-subtle" />
          <span>{t("ide.mdWysiwyg.outlineTitle")}</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
          aria-label={t("common.close")}
        >
          <IconX size={12} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {headings.length === 0 ? (
          <p className="px-2 py-4 text-center text-[11px] leading-relaxed text-content-subtle">
            {t("ide.mdWysiwyg.outlineEmpty")}
          </p>
        ) : (
          <nav className="space-y-0.5">
            {headings.map((h) => {
              const indent = Math.max(0, h.level - minLevel) * 12;
              const isActive = activePos === h.pos;
              return (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => jumpTo(h.pos)}
                  style={{ paddingLeft: 8 + indent }}
                  title={h.text}
                  className={cn(
                    "block w-full truncate rounded-md py-1 pr-2 text-left text-[11.5px] transition-colors",
                    isActive
                      ? "bg-accent/12 font-medium text-accent"
                      : "text-content-muted hover:bg-surface-hover hover:text-content",
                    h.level === 1 && "font-medium",
                  )}
                >
                  {h.text}
                </button>
              );
            })}
          </nav>
        )}
      </div>
    </aside>
  );
}
