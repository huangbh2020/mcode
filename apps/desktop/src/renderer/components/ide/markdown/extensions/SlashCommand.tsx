import { forwardRef, useEffect, useImperativeHandle, useState } from "react";
import { createPortal } from "react-dom";
import { Extension, type Editor, type Range } from "@tiptap/core";
import { ReactRenderer } from "@tiptap/react";
import Suggestion, { type SuggestionOptions, type SuggestionProps } from "@tiptap/suggestion";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";
import {
  IconBlockquote,
  IconCode,
  IconH1,
  IconH2,
  IconH3,
  IconList,
  IconListCheck,
  IconListNumbers,
  IconMathFunction,
  IconPhoto,
  IconSeparatorHorizontal,
  IconSitemap,
  IconTable,
} from "@renderer/lib/icons.js";

export interface SlashCommandItem {
  id: string;
  labelKey: MessageId;
  descKey: MessageId;
  keywords: string[];
  icon: typeof IconH1;
  run: (ctx: { editor: Editor; range: Range; onPickImage?: () => void }) => void;
}

const STARTER_MERMAID = `flowchart LR
  A[开始] --> B[处理]
  B --> C[完成]`;

const SLASH_ITEMS: readonly SlashCommandItem[] = [
  {
    id: "h1",
    labelKey: "ide.mdWysiwyg.heading1",
    descKey: "ide.mdWysiwyg.slashH1Desc",
    keywords: ["h1", "heading", "title", "biaoti", "标题", "一级"],
    icon: IconH1,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode("heading", { level: 1 }).run();
    },
  },
  {
    id: "h2",
    labelKey: "ide.mdWysiwyg.heading2",
    descKey: "ide.mdWysiwyg.slashH2Desc",
    keywords: ["h2", "heading", "biaoti", "标题", "二级"],
    icon: IconH2,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode("heading", { level: 2 }).run();
    },
  },
  {
    id: "h3",
    labelKey: "ide.mdWysiwyg.heading3",
    descKey: "ide.mdWysiwyg.slashH3Desc",
    keywords: ["h3", "heading", "biaoti", "标题", "三级"],
    icon: IconH3,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode("heading", { level: 3 }).run();
    },
  },
  {
    id: "bullet",
    labelKey: "ide.mdWysiwyg.bulletList",
    descKey: "ide.mdWysiwyg.slashBulletDesc",
    keywords: ["ul", "bullet", "list", "liebiao", "无序", "列表"],
    icon: IconList,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleBulletList().run();
    },
  },
  {
    id: "ordered",
    labelKey: "ide.mdWysiwyg.orderedList",
    descKey: "ide.mdWysiwyg.slashOrderedDesc",
    keywords: ["ol", "ordered", "number", "list", "liebiao", "有序", "编号"],
    icon: IconListNumbers,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleOrderedList().run();
    },
  },
  {
    id: "task",
    labelKey: "ide.mdWysiwyg.taskList",
    descKey: "ide.mdWysiwyg.slashTaskDesc",
    keywords: ["todo", "task", "check", "checkbox", "renwu", "daiban", "任务", "待办"],
    icon: IconListCheck,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleTaskList().run();
    },
  },
  {
    id: "quote",
    labelKey: "ide.mdWysiwyg.blockquote",
    descKey: "ide.mdWysiwyg.slashQuoteDesc",
    keywords: ["quote", "blockquote", "yinyong", "引用"],
    icon: IconBlockquote,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleBlockquote().run();
    },
  },
  {
    id: "code",
    labelKey: "ide.mdWysiwyg.codeBlock",
    descKey: "ide.mdWysiwyg.slashCodeDesc",
    keywords: ["code", "fence", "daima", "代码"],
    icon: IconCode,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleCodeBlock().run();
    },
  },
  {
    id: "mermaid",
    labelKey: "ide.mdWysiwyg.mermaid",
    descKey: "ide.mdWysiwyg.slashMermaidDesc",
    keywords: ["mermaid", "diagram", "chart", "flow", "liucheng", "流程图", "图表"],
    icon: IconSitemap,
    run: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertContent({
          type: "codeBlock",
          attrs: { language: "mermaid" },
          content: [{ type: "text", text: STARTER_MERMAID }],
        })
        .run();
    },
  },
  {
    id: "math",
    labelKey: "ide.mdWysiwyg.mathBlock",
    descKey: "ide.mdWysiwyg.slashMathDesc",
    keywords: ["math", "latex", "katex", "formula", "gongshi", "公式", "数学"],
    icon: IconMathFunction,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertMathBlock("").run();
    },
  },
  {
    id: "table",
    labelKey: "ide.mdWysiwyg.table",
    descKey: "ide.mdWysiwyg.slashTableDesc",
    keywords: ["table", "grid", "biaoge", "表格"],
    icon: IconTable,
    run: ({ editor, range }) => {
      editor
        .chain()
        .focus()
        .deleteRange(range)
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .run();
    },
  },
  {
    id: "divider",
    labelKey: "ide.mdWysiwyg.divider",
    descKey: "ide.mdWysiwyg.slashDividerDesc",
    keywords: ["hr", "divider", "line", "fengexian", "分割线"],
    icon: IconSeparatorHorizontal,
    run: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHorizontalRule().run();
    },
  },
  {
    id: "image",
    labelKey: "ide.mdWysiwyg.image",
    descKey: "ide.mdWysiwyg.slashImageDesc",
    keywords: ["image", "img", "photo", "pic", "tupian", "图片"],
    icon: IconPhoto,
    run: ({ editor, range, onPickImage }) => {
      editor.chain().focus().deleteRange(range).run();
      onPickImage?.();
    },
  },
];

interface SlashMenuHandle {
  onKeyDown: (e: KeyboardEvent) => boolean;
}

interface SlashMenuProps {
  items: SlashCommandItem[];
  command: (item: SlashCommandItem) => void;
  clientRect: (() => DOMRect | null) | null;
}

const SlashMenuList = forwardRef<SlashMenuHandle, SlashMenuProps>(function SlashMenuList(
  { items, command, clientRect },
  ref,
) {
  const { t } = useI18n();
  const [selectedIndex, setSelectedIndex] = useState(0);

  useEffect(() => {
    setSelectedIndex(0);
  }, [items]);

  useImperativeHandle(
    ref,
    () => ({
      onKeyDown(event: KeyboardEvent) {
        if (event.key === "ArrowUp") {
          setSelectedIndex((prev) => (prev + items.length - 1) % Math.max(items.length, 1));
          return true;
        }
        if (event.key === "ArrowDown") {
          setSelectedIndex((prev) => (prev + 1) % Math.max(items.length, 1));
          return true;
        }
        if (event.key === "Enter") {
          const item = items[selectedIndex];
          if (item) {
            command(item);
            return true;
          }
        }
        return false;
      },
    }),
    [items, selectedIndex, command],
  );

  const rect = clientRect?.();
  if (!rect) return null;

  const menuWidth = 256;
  const maxHeight = 320;
  const pad = 10;
  const left = Math.min(Math.max(rect.left, pad), window.innerWidth - menuWidth - pad);
  const fitsBelow = rect.bottom + 6 + maxHeight <= window.innerHeight - pad;
  const top = fitsBelow
    ? rect.bottom + 6
    : Math.max(pad, rect.top - 6 - Math.min(maxHeight, items.length * 42 + 36));

  return createPortal(
    <div
      style={{ position: "fixed", top, left, width: menuWidth }}
      onMouseDown={(e) => e.preventDefault()}
      className="z-50 overflow-hidden rounded-xl border border-edge bg-surface/95 shadow-2xl backdrop-blur-md"
    >
      <div className="max-h-[280px] overflow-y-auto p-1">
        {items.length === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-content-subtle">
            {t("ide.mdWysiwyg.slashEmpty")}
          </div>
        ) : (
          items.map((item, idx) => {
            const Icon = item.icon;
            const active = idx === selectedIndex;
            return (
              <button
                key={item.id}
                type="button"
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => command(item)}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left transition-colors",
                  active ? "bg-surface-muted text-content" : "text-content-muted hover:bg-surface-hover",
                )}
              >
                <span
                  className={cn(
                    "flex h-7 w-7 shrink-0 items-center justify-center rounded-md border",
                    active
                      ? "border-accent/40 bg-accent/10 text-accent"
                      : "border-edge/70 bg-surface text-content-subtle",
                  )}
                >
                  <Icon size={15} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-content">
                    {t(item.labelKey)}
                  </span>
                  <span className="block truncate text-[10.5px] text-content-subtle">
                    {t(item.descKey)}
                  </span>
                </span>
              </button>
            );
          })
        )}
      </div>
      <div className="border-t border-edge/60 bg-surface-muted/40 px-2.5 py-1 text-[10px] text-content-subtle">
        {t("ide.mdWysiwyg.slashHint")}
      </div>
    </div>,
    document.body,
  );
});

export interface SlashCommandOptions {
  onPickImage?: () => void;
}

/** Feishu/Notion-style `/` slash command menu powered by `@tiptap/suggestion`. */
export const SlashCommand = Extension.create<SlashCommandOptions>({
  name: "mdSlashCommand",

  addOptions() {
    return {
      onPickImage: undefined,
    };
  },

  addProseMirrorPlugins() {
    const onPickImage = this.options.onPickImage;
    const suggestionConfig: Omit<SuggestionOptions<SlashCommandItem>, "editor"> = {
      char: "/",
      startOfLine: false,
      allow: ({ state, range }) => {
        // Don't trigger inside code blocks or when preceded by a non-space char
        // (avoids popping up while typing URLs like `https://` or paths `src/foo`).
        const $from = state.doc.resolve(range.from);
        if ($from.parent.type.name === "codeBlock") return false;
        const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
        // Allow at start of block or after whitespace
        const beforeSlash = textBefore.slice(0, Math.max(0, textBefore.lastIndexOf("/")));
        if (beforeSlash.length > 0 && !/\s$/.test(beforeSlash)) return false;
        return true;
      },
      items: ({ query }) => {
        const q = query.trim().toLowerCase();
        if (!q) return [...SLASH_ITEMS];
        return SLASH_ITEMS.filter(
          (item) =>
            item.id.includes(q) ||
            item.keywords.some((kw) => kw.toLowerCase().includes(q)),
        );
      },
      command: ({ editor, range, props }) => {
        props.run({ editor, range, onPickImage });
      },
      render: () => {
        let component: ReactRenderer<SlashMenuHandle, SlashMenuProps> | null = null;
        return {
          onStart: (props: SuggestionProps<SlashCommandItem>) => {
            component = new ReactRenderer(SlashMenuList, {
              props: {
                items: props.items,
                command: props.command,
                clientRect: props.clientRect ?? null,
              },
              editor: props.editor,
            });
          },
          onUpdate: (props: SuggestionProps<SlashCommandItem>) => {
            component?.updateProps({
              items: props.items,
              command: props.command,
              clientRect: props.clientRect ?? null,
            });
          },
          onKeyDown: ({ event }) => {
            if (event.key === "Escape") {
              component?.destroy();
              component = null;
              return true;
            }
            return component?.ref?.onKeyDown(event) ?? false;
          },
          onExit: () => {
            component?.destroy();
            component = null;
          },
        };
      },
    };

    return [
      Suggestion({
        editor: this.editor,
        ...suggestionConfig,
      }),
    ];
  },
});
