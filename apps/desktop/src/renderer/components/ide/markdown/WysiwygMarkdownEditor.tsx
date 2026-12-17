import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Extension } from "@tiptap/core";
import type { Node as PmNode } from "@tiptap/pm/model";
import type { EditorProps } from "@tiptap/pm/view";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Highlight from "@tiptap/extension-highlight";
import { Placeholder } from "@tiptap/extensions";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { fileHrefToPath, isAbsolutePath, isLocalFileHref, splitLocalHrefFragment } from "@renderer/lib/fileLink.js";
import {
  scrollToAnnotationMark,
  type MdAnnotation,
  type SelectionAnchor,
} from "@renderer/lib/mdAnnotations.js";
import { resolveRelativePath } from "@renderer/lib/path.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useScrollMemory } from "@renderer/lib/scrollMemory.js";
import { isEditableTarget } from "@renderer/lib/shortcuts.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import {
  IconAlertTriangle,
  IconCheck,
  IconDeviceFloppy,
  IconListTree,
  IconLoader2,
  IconSearch,
  IconTypography,
} from "@renderer/lib/icons.js";
import {
  MarkdownAnnotationPopover,
  type ActiveAnnotationPopoverState,
} from "../MarkdownAnnotationOverlay.js";
import {
  MarkdownBlockAddButton,
  MarkdownGutterDots,
  MarkdownMarginaliaRail,
} from "../MarkdownMarginaliaRail.js";
import {
  AnnotationDecorations,
  WYSIWYG_ANNOTATABLE_BLOCK_SELECTOR,
  captureProseMirrorBlockAnchor,
  captureProseMirrorSelectionAnchor,
  syncAnnotationDecorations,
} from "./extensions/AnnotationDecorations.js";
import { CodeBlockMermaid } from "./extensions/CodeBlockMermaid.js";
import { FrontmatterExtension } from "./extensions/FrontmatterExtension.js";
import { LocalImageExtension } from "./extensions/LocalImageExtension.js";
import { InlineMath, MathBlock } from "./extensions/MathExtension.js";
import {
  SearchDecorations,
  getEditorSearchState,
  scrollToCurrentSearchMatch,
  updateEditorSearch,
} from "./extensions/SearchDecorations.js";
import { SlashCommand } from "./extensions/SlashCommand.js";
import { MarkdownFindBar } from "./MarkdownFindBar.js";
import { WysiwygBubbleMenu } from "./WysiwygBubbleMenu.js";
import { WysiwygOutline } from "./WysiwygOutline.js";
import { WysiwygToolbar } from "./WysiwygToolbar.js";

const FORMAT_BAR_STORAGE_KEY = "mcode.mdWysiwyg.formatBarOpen";
const OUTLINE_STORAGE_KEY = "mcode.mdWysiwyg.outlineOpen";
const NARROW_THRESHOLD_PX = 840;
const EMPTY_MD_ANNOTATIONS: MdAnnotation[] = [];
const BLOCK_ADD_BTN_SIZE = 26;
/** Place the 26px quick-annotate button cleanly in the left gutter (-36..-10px),
 *  leaving a 10px breathing gap before the prose column & list markers (0px+). */
const BLOCK_ADD_BTN_LEFT = -36;
const BLOCK_GUTTER_HIT_LEFT = 48;

interface HoveredBlockMetrics {
  el: HTMLElement;
  top: number;
  left: number;
  blockTop: number;
  blockHeight: number;
}

function computeBlockGutterMetrics(
  blockEl: HTMLElement,
  wrapper: HTMLElement,
): HoveredBlockMetrics {
  const bRect = blockEl.getBoundingClientRect();
  const wRect = wrapper.getBoundingClientRect();
  const blockTop = Math.max(0, Math.round(bRect.top - wRect.top));
  const blockHeight = Math.round(bRect.height);

  // Code blocks & tables anchor neatly near their top header bar
  if (
    blockEl.classList.contains("md-wysiwyg-code-block") ||
    blockEl.classList.contains("tableWrapper")
  ) {
    return {
      el: blockEl,
      top: Math.max(0, Math.round(bRect.top - wRect.top + 6)),
      left: BLOCK_ADD_BTN_LEFT,
      blockTop,
      blockHeight,
    };
  }

  // For list items and blockquotes, align against the first text paragraph so
  // multi-line items & nested lists center on line 1.
  const firstLineEl = blockEl.matches("li, blockquote")
    ? (blockEl.querySelector<HTMLElement>(":scope > p, :scope > div > p") ?? blockEl)
    : blockEl;
  const lineRect = firstLineEl.getBoundingClientRect();
  const cs = window.getComputedStyle(firstLineEl);
  const parsedLh = Number.parseFloat(cs.lineHeight);
  const parsedFs = Number.parseFloat(cs.fontSize) || 14;
  const firstLineHeight = Number.isFinite(parsedLh) ? parsedLh : parsedFs * 1.5;
  const padTop = Number.parseFloat(cs.paddingTop) || 0;
  const visibleFirstLine = Math.min(
    firstLineHeight,
    Math.max(BLOCK_ADD_BTN_SIZE, lineRect.height - padTop),
  );
  const top = Math.max(
    0,
    Math.round(lineRect.top + padTop - wRect.top + (visibleFirstLine - BLOCK_ADD_BTN_SIZE) / 2),
  );

  return {
    el: blockEl,
    top,
    left: BLOCK_ADD_BTN_LEFT,
    blockTop,
    blockHeight,
  };
}

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // ignore
  }
  return fallback;
}

function writeBoolPref(key: string, val: boolean): void {
  try {
    localStorage.setItem(key, val ? "true" : "false");
  } catch {
    // ignore
  }
}

/** CJK-aware word & character counter for mixed Chinese/English documents. */
function computeDocStats(text: string): { words: number; chars: number; mins: number } {
  const trimmed = text.trim();
  if (!trimmed) return { words: 0, chars: 0, mins: 1 };
  const chars = trimmed.replace(/\s+/g, "").length;
  const cjkCount = (trimmed.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g) ?? []).length;
  const nonCjk = trimmed.replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, " ");
  const latinWords = nonCjk.trim() ? nonCjk.trim().split(/\s+/).length : 0;
  const words = cjkCount + latinWords;
  const mins = Math.max(1, Math.round(words / 300));
  return { words, chars, mins };
}

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i;

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || IMAGE_FILE_EXT_RE.test(file.name);
}

function mimeToExt(mime: string, fileName: string): string {
  const fromName = /\.([a-zA-Z0-9]+)$/.exec(fileName)?.[1]?.toLowerCase();
  if (fromName && ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico"].includes(fromName)) {
    return fromName === "jpeg" ? "jpg" : fromName;
  }
  switch (mime.toLowerCase()) {
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/svg+xml":
      return "svg";
    case "image/bmp":
      return "bmp";
    case "image/avif":
      return "avif";
    case "image/x-icon":
    case "image/vnd.microsoft.icon":
      return "ico";
    default:
      return "png";
  }
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

export interface WysiwygMarkdownEditorProps {
  /** Initial Markdown source loaded into the editor. Re-mount with a new `key`
   *  when switching files or reloading from disk. */
  initialContent: string;
  /** Absolute file path of the `.md` file — required when `enableAnnotations`
   *  is true so review annotations attach to this file. */
  filePath?: string;
  /** Directory containing the `.md` file — used to resolve relative local images
   *  and save pasted/dropped images into `<baseDir>/assets/`. */
  baseDir?: string | null;
  /** Project root path (for Ctrl+Click local file links and annotation rail). */
  projectPath?: string | null;
  /** When true, renders in read-only mode (e.g. external files outside project). */
  readOnly?: boolean;
  /** Enable integrated AI review annotations (inline highlights, hover +,
   *  selection bubble annotate button, gutter dots, marginalia rail). */
  enableAnnotations?: boolean;
  /** Scroll memory key (e.g. `ide-wysiwyg:<filePath>`). */
  scrollMemoryKey?: string;
  /** Whether the file currently has unsaved edits (drives bottom status bar). */
  dirty?: boolean;
  /** Save feedback state from the host. */
  saveState?: "idle" | "saving" | "saved" | "error";
  /** Incremented by the host after a successful save so the editor updates its
   *  clean-document baseline for undo/dirty detection. */
  savedNonce?: number;
  /** Fires whenever the user edits the document (not on initial hydration). */
  onChange?: (markdown: string) => void;
  /** Fires when user undo/edits return the document to its exact initial or
   *  last-saved clean state, allowing the host to clear dirty state and keep
   *  original disk bytes untouched. */
  onRevertToClean?: () => void;
  /** Fires on Ctrl+S or clicking the footer Save button. */
  onSave?: (markdown: string) => void;
  /** Compact mode (e.g. PlanViewer) — starts with outline closed and slightly
   *  tighter outer padding. */
  compact?: boolean;
}

export function WysiwygMarkdownEditor({
  initialContent,
  filePath,
  baseDir = null,
  projectPath = null,
  readOnly = false,
  enableAnnotations = false,
  scrollMemoryKey,
  dirty = false,
  saveState = "idle",
  savedNonce = 0,
  onChange,
  onRevertToClean,
  onSave,
  compact = false,
}: WysiwygMarkdownEditorProps) {
  const { t } = useI18n();
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollInnerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const scrollMemRef = useScrollMemory(scrollMemoryKey ?? "__wysiwyg_ephemeral__");
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null);
  const combinedScrollRef = useCallback(
    (node: HTMLDivElement | null) => {
      setScrollNode(node);
      if (scrollMemoryKey) scrollMemRef(node);
    },
    [scrollMemoryKey, scrollMemRef],
  );

  const [isNarrow, setIsNarrow] = useState(false);
  const [formatBarOpen, setFormatBarOpen] = useState<boolean>(() =>
    readBoolPref(FORMAT_BAR_STORAGE_KEY, true),
  );
  const [outlineOpen, setOutlineOpen] = useState<boolean>(() =>
    compact ? false : readBoolPref(OUTLINE_STORAGE_KEY, false),
  );
  const [linkTriggerNonce, setLinkTriggerNonce] = useState(0);
  const [stats, setStats] = useState(() => computeDocStats(initialContent));

  // ── In-document search state (Ctrl+F) ──
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchCase, setFindMatchCase] = useState(false);
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  const [searchCounts, setSearchCounts] = useState<{
    activeMatch: number;
    totalMatches: number;
    capped: boolean;
  }>({ activeMatch: 0, totalMatches: 0, capped: false });
  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;
  const findQueryRef = useRef(findQuery);
  findQueryRef.current = findQuery;
  const findMatchCaseRef = useRef(findMatchCase);
  findMatchCaseRef.current = findMatchCase;
  const scrollNodeRef = useRef<HTMLDivElement | null>(null);
  scrollNodeRef.current = scrollNode;

  // ── Integrated AI review annotations state ──
  const annotationsEnabled = enableAnnotations && Boolean(filePath);
  const pid = useSessionStore((s) => s.activeProjectId);
  const allProjectAnnotations = useSessionStore((s) =>
    pid ? s.mdAnnotationsByProject[pid] ?? EMPTY_MD_ANNOTATIONS : EMPTY_MD_ANNOTATIONS,
  );
  const mdAnnotationRailOpen = useSessionStore((s) => s.mdAnnotationRailOpen);
  const pendingAnnotationJump = useSessionStore((s) => s.pendingAnnotationJump);
  const addMdAnnotation = useSessionStore((s) => s.addMdAnnotation);
  const updateMdAnnotation = useSessionStore((s) => s.updateMdAnnotation);
  const removeMdAnnotation = useSessionStore((s) => s.removeMdAnnotation);
  const markMdAnnotationsStatus = useSessionStore((s) => s.markMdAnnotationsStatus);
  const clearPendingAnnotationJump = useSessionStore((s) => s.clearPendingAnnotationJump);
  const setMdAnnotationRailOpen = useSessionStore((s) => s.setMdAnnotationRailOpen);

  const fileAnnotations = useMemo(
    () =>
      annotationsEnabled && filePath
        ? allProjectAnnotations.filter((a) => a.filePath === filePath)
        : EMPTY_MD_ANNOTATIONS,
    [annotationsEnabled, allProjectAnnotations, filePath],
  );

  const [popoverState, setPopoverState] = useState<ActiveAnnotationPopoverState | null>(null);
  const [hoveredAnnotationId, setHoveredAnnotationId] = useState<string | null>(null);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const [hoveredBlock, setHoveredBlock] = useState<HoveredBlockMetrics | null>(null);

  // Mutual exclusion between Outline and Marginalia Rail so the writing canvas
  // is never squeezed by two right-hand panels at once.
  useEffect(() => {
    if (annotationsEnabled && mdAnnotationRailOpen && outlineOpen) {
      setOutlineOpen(false);
    }
  }, [annotationsEnabled, mdAnnotationRailOpen, outlineOpen]);

  // Keep latest callbacks in refs so ProseMirror/TipTap closures never go stale.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onRevertToCleanRef = useRef(onRevertToClean);
  onRevertToCleanRef.current = onRevertToClean;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const baseDirRef = useRef(baseDir);
  baseDirRef.current = baseDir;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const annotationsEnabledRef = useRef(annotationsEnabled);
  annotationsEnabledRef.current = annotationsEnabled;
  const editorInstanceRef = useRef<Editor | null>(null);
  const hydratedRef = useRef(false);
  const dirtyAtMountRef = useRef(dirty);
  const cleanDocRef = useRef<PmNode | null>(null);

  // Measure pane width to switch Outline / Marginalia between docked & floating overlay
  const prevNarrowRef = useRef<boolean | null>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const sync = (w: number) => {
      if (w <= 0) return;
      const narrow = w < NARROW_THRESHOLD_PX;
      setIsNarrow(narrow);
      if (prevNarrowRef.current === false && narrow && annotationsEnabledRef.current) {
        setMdAnnotationRailOpen(false);
      }
      prevNarrowRef.current = narrow;
    };
    sync(el.clientWidth);
    const ro = new ResizeObserver((entries) => {
      sync(entries[0]?.contentRect.width ?? el.clientWidth);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [setMdAnnotationRailOpen]);

  const startSelectionAnnotate = useCallback(
    (rectOverride?: { top: number; bottom: number; left: number; right: number }, edOverride?: Editor) => {
      const ed = edOverride ?? editorInstanceRef.current;
      if (!ed || ed.isDestroyed || !annotationsEnabledRef.current) return;
      const anchor = captureProseMirrorSelectionAnchor(ed);
      if (!anchor) return;
      let rect = rectOverride;
      if (!rect) {
        try {
          const { from, to } = ed.state.selection;
          const start = ed.view.coordsAtPos(from);
          const end = ed.view.coordsAtPos(to);
          rect = {
            top: Math.min(start.top, end.top),
            bottom: Math.max(start.bottom, end.bottom),
            left: Math.min(start.left, end.left),
            right: Math.max(start.right, end.right),
          };
        } catch {
          return;
        }
      }
      setPopoverState({ kind: "new", rect, anchor });
    },
    [],
  );
  const startSelectionAnnotateRef = useRef(startSelectionAnnotate);
  startSelectionAnnotateRef.current = startSelectionAnnotate;

  const insertSavedImages = useCallback(
    (items: Array<{ relPath: string; alt: string }>) => {
      const ed = editorInstanceRef.current;
      if (items.length === 0 || !ed || ed.isDestroyed) return;
      for (const item of items) {
        const ok = ed.chain().focus().setImage({ src: item.relPath, alt: item.alt }).run();
        if (!ok) {
          ed.commands.insertContentAt(ed.state.doc.content.size, {
            type: "image",
            attrs: { src: item.relPath, alt: item.alt },
          });
        }
        useToastStore.getState().push({
          kind: "info",
          title: t("ide.mdWysiwyg.imageSavedToast", { path: item.relPath }),
        });
      }
    },
    [t],
  );

  /** Save one or more image files to `<baseDir>/assets/` and insert into editor. */
  const saveAndInsertImages = useCallback(
    async (files: File[], opts?: { fromPaste?: boolean }) => {
      const ed = editorInstanceRef.current;
      if (!ed || ed.isDestroyed || readOnlyRef.current) return;
      const dir = baseDirRef.current;
      if (!dir) {
        useToastStore.getState().push({
          kind: "info",
          title: t("ide.mdWysiwyg.imageSaveOutsideProject"),
        });
        return;
      }

      const tryOsClipboardCopy = async (): Promise<boolean> => {
        try {
          const assetsDir = resolveRelativePath(dir, "assets");
          const res = await api.file.pasteImagesFromClipboard({ destDir: assetsDir });
          if (res.ok && res.files && res.files.length > 0) {
            insertSavedImages(
              res.files.map((item) => ({
                relPath: `./assets/${item.fileName}`,
                alt: item.alt,
              })),
            );
            return true;
          }
        } catch {
          // Fall through to FileReader + writeBinary path.
        }
        return false;
      };

      // On Windows/macOS/Linux, copied OS files (CF_HDROP) fail FileReader
      // in the sandboxed/context-isolated renderer; copy them directly in main.
      let triedOsClipboard = false;
      if (opts?.fromPaste) {
        const { hasFiles } = await api.clipboardFile.hasFiles().catch(() => ({ hasFiles: false }));
        if (hasFiles) {
          triedOsClipboard = true;
          if (await tryOsClipboardCopy()) return;
        }
      }

      const inserted: Array<{ relPath: string; alt: string }> = [];
      for (const file of files) {
        if (!isImageFile(file)) continue;
        try {
          const base64 = await readFileAsBase64(file);
          const ext = mimeToExt(file.type, file.name);
          const stamp = Date.now();
          const rand = Math.random().toString(36).slice(2, 6);
          const filename = `img-${stamp}-${rand}.${ext}`;
          const relPath = `./assets/${filename}`;
          const absPath = resolveRelativePath(dir, `assets/${filename}`);
          const { ok } = await api.file.writeBinary({ filePath: absPath, base64 });
          if (!ok) {
            useToastStore.getState().push({
              kind: "error",
              title: t("ide.mdWysiwyg.imageSaveFailed"),
            });
            continue;
          }
          const alt =
            file.name && !/^image\.\w+$/i.test(file.name)
              ? file.name.replace(/\.[^.]+$/, "")
              : "";
          inserted.push({ relPath, alt });
        } catch {
          // If FileReader failed on a pasted CF_HDROP file whose fast probe
          // missed FileNameW (e.g. multi-file or .NET SetFileDropList), retry
          // via main's OS clipboard reader before reporting failure.
          if (opts?.fromPaste && !triedOsClipboard) {
            triedOsClipboard = true;
            if (await tryOsClipboardCopy()) return;
          }
          useToastStore.getState().push({
            kind: "error",
            title: t("ide.mdWysiwyg.imageSaveFailed"),
          });
        }
      }
      insertSavedImages(inserted);
    },
    [insertSavedImages, t],
  );
  const saveAndInsertImagesRef = useRef(saveAndInsertImages);
  saveAndInsertImagesRef.current = saveAndInsertImages;

  const triggerPickImage = useCallback(() => {
    fileInputRef.current?.click();
  }, []);
  const triggerPickImageRef = useRef(triggerPickImage);
  triggerPickImageRef.current = triggerPickImage;

  // Custom Markdown keyboard shortcuts (Mod+S save, Mod+F find, Mod+K link, Mod+0..6 headings, Alt+M annotate)
  const openFindRef = useRef<() => void>(() => {});
  const keyboardExtension = useMemo(
    () =>
      Extension.create({
        name: "mdWysiwygShortcuts",
        addKeyboardShortcuts() {
          return {
            "Mod-s": () => {
              if (readOnlyRef.current) return true;
              const md = this.editor.getMarkdown();
              onSaveRef.current?.(md);
              return true;
            },
            "Mod-f": () => {
              openFindRef.current();
              return true;
            },
            "Mod-k": () => {
              if (readOnlyRef.current) return false;
              setLinkTriggerNonce((n) => n + 1);
              return true;
            },
            "Alt-m": () => {
              if (!annotationsEnabledRef.current || this.editor.state.selection.empty) return false;
              startSelectionAnnotateRef.current(undefined, this.editor);
              return true;
            },
            "Mod-0": () => this.editor.chain().focus().setParagraph().run(),
            "Mod-1": () => this.editor.chain().focus().toggleHeading({ level: 1 }).run(),
            "Mod-2": () => this.editor.chain().focus().toggleHeading({ level: 2 }).run(),
            "Mod-3": () => this.editor.chain().focus().toggleHeading({ level: 3 }).run(),
            "Mod-4": () => this.editor.chain().focus().toggleHeading({ level: 4 }).run(),
            "Mod-5": () => this.editor.chain().focus().toggleHeading({ level: 5 }).run(),
            "Mod-6": () => this.editor.chain().focus().toggleHeading({ level: 6 }).run(),
          };
        },
      }),
    [],
  );

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        codeBlock: false,
        // TrailingNode auto-appends an empty paragraph on the very first
        // ProseMirror transaction (even a mount-time decoration sync or a
        // plain click) whenever a .md file ends with a list/code/table/heading,
        // which spuriously mutates the doc and marks view-only files dirty.
        // Users can still append below a trailing non-paragraph block via
        // gapcursor, Mod+Enter in code blocks, or clicking below the prose.
        trailingNode: false,
        link: {
          openOnClick: false,
          autolink: true,
          linkOnPaste: true,
          HTMLAttributes: {
            class: "md-wysiwyg-link",
          },
        },
      }),
      CodeBlockMermaid,
      Table.configure({
        // GFM Markdown tables have no column-width syntax, so columnResizing
        // cannot persist dragged widths; disabling it also prevents the hover
        // resize-handle decoration from triggering tableWrapper scrollbars /
        // layout jumps and spurious dirty state.
        resizable: false,
        renderWrapper: true,
      }),
      TableRow,
      TableHeader,
      TableCell,
      TaskList,
      TaskItem.configure({
        nested: true,
      }),
      Highlight.configure({
        multicolor: false,
      }),
      LocalImageExtension.configure({
        baseDir,
        projectPath,
      }),
      MathBlock,
      InlineMath,
      FrontmatterExtension,
      AnnotationDecorations,
      SearchDecorations,
      Placeholder.configure({
        placeholder: t("ide.mdWysiwyg.placeholder"),
      }),
      SlashCommand.configure({
        onPickImage: () => triggerPickImageRef.current(),
      }),
      Markdown.configure({
        indentation: { style: "space", size: 2 },
      }),
      keyboardExtension,
    ],
    // Extensions stay stable for the lifetime of a mounted editor instance
    // (parent keys WysiwygMarkdownEditor by filePath + reloadNonce).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [baseDir, projectPath, keyboardExtension],
  );

  // Memoize editorProps so @tiptap/react's useEditor (whose effect runs after
  // every render and shallow-compares options) never sees a fresh object and
  // avoids calling editor.setOptions() / view.setProps() on every keystroke or
  // block hover (which disrupts IME composition and selection/scroll stability).
  const editorProps = useMemo<EditorProps>(
    () => ({
      attributes: {
        class: "md-wysiwyg-prose outline-none",
        spellcheck: "false",
      },
      handlePaste: (_view, event) => {
        if (readOnlyRef.current) return false;
        const dt = event.clipboardData;
        if (!dt) return false;
        const imageFiles: File[] = [];
        let hasUnreadableImageItem = false;
        if (dt.items) {
          for (let i = 0; i < dt.items.length; i++) {
            const item = dt.items[i];
            if (item.kind !== "file") continue;
            const f = item.getAsFile();
            if (f) {
              if (isImageFile(f)) imageFiles.push(f);
            } else if (item.type.startsWith("image/")) {
              hasUnreadableImageItem = true;
            }
          }
        }
        if (imageFiles.length === 0 && dt.files && dt.files.length > 0) {
          for (let i = 0; i < dt.files.length; i++) {
            if (isImageFile(dt.files[i])) imageFiles.push(dt.files[i]);
          }
        }
        if (imageFiles.length > 0 || hasUnreadableImageItem) {
          event.preventDefault();
          void saveAndInsertImagesRef.current(imageFiles, { fromPaste: true });
          return true;
        }
        return false;
      },
      handleDrop: (_view, event) => {
        if (readOnlyRef.current) return false;
        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) return false;
        const imageFiles: File[] = [];
        for (let i = 0; i < files.length; i++) {
          if (isImageFile(files[i])) imageFiles.push(files[i]);
        }
        if (imageFiles.length > 0) {
          event.preventDefault();
          void saveAndInsertImagesRef.current(imageFiles);
          return true;
        }
        return false;
      },
      handleClick: (_view, _pos, event) => {
        // Ctrl/Cmd + Click opens links (normal click edits link text inline)
        if (!(event.ctrlKey || event.metaKey)) return false;
        const target = event.target as HTMLElement | null;
        const anchor = target?.closest<HTMLAnchorElement>("a[href]");
        if (!anchor) return false;
        const href = (anchor.getAttribute("href") ?? "").trim();
        if (!href) return false;
        event.preventDefault();
        if (isLocalFileHref(href)) {
          const { path, line, endLine } = splitLocalHrefFragment(fileHrefToPath(href));
          const resolved =
            baseDirRef.current && !isAbsolutePath(path)
              ? resolveRelativePath(baseDirRef.current, path)
              : path;
          useSessionStore.getState().openFileInIde(resolved, {
            ...(line != null ? { line } : {}),
            ...(endLine != null ? { endLine } : {}),
          });
          return true;
        }
        window.open(href, "_blank", "noopener,noreferrer");
        return true;
      },
    }),
    [],
  );

  const editor = useEditor({
    extensions,
    content: initialContent,
    contentType: "markdown",
    editable: !readOnly,
    editorProps,
    onCreate: ({ editor: ed }) => {
      // Do NOT write editorInstanceRef.current here: under React StrictMode,
      // useEditor's useState initializer spawns a discarded EditorInstanceManager
      // whose async onCreate fires after useEffect and would overwrite the ref
      // with a destroyed instance. useEffect([editor]) owns the committed ref.
      if (ed === editorInstanceRef.current) {
        hydratedRef.current = true;
        if (!dirtyAtMountRef.current && cleanDocRef.current === null) {
          cleanDocRef.current = ed.state.doc;
        }
        setStats(computeDocStats(ed.getText()));
      }
    },
    onUpdate: ({ editor: ed, transaction }) => {
      if (!hydratedRef.current) return;
      // Ignore pure plugin normalization transactions (e.g. prosemirror-tables
      // fixTables normalizing a ragged Markdown table on click) where the
      // triggering transaction itself did not change the document.
      if (!transaction.docChanged) {
        if (cleanDocRef.current && transaction.before.eq(cleanDocRef.current)) {
          cleanDocRef.current = ed.state.doc;
        }
        return;
      }
      setHoveredBlock((prev) => (prev ? null : prev));
      setStats(computeDocStats(ed.getText()));
      // If user undo/edits returned the document to the exact clean snapshot,
      // clear dirty state instead of writing re-serialized Markdown over the
      // untouched disk baseline.
      if (cleanDocRef.current && ed.state.doc.eq(cleanDocRef.current)) {
        onRevertToCleanRef.current?.();
        return;
      }
      const md = ed.getMarkdown();
      onChangeRef.current?.(md);
    },
  });

  // Always keep editorInstanceRef synced with the live committed TipTap editor
  // instance (crucial under React StrictMode where discarded instances get destroyed).
  useEffect(() => {
    editorInstanceRef.current = editor;
    if (editor && !editor.isDestroyed) {
      hydratedRef.current = true;
      if (!dirtyAtMountRef.current && cleanDocRef.current === null) {
        cleanDocRef.current = editor.state.doc;
      }
      setStats(computeDocStats(editor.getText()));
    }
  }, [editor]);

  // Snapshot the saved ProseMirror doc whenever the host reports a successful save.
  useEffect(() => {
    if (savedNonce > 0 && editor && !editor.isDestroyed) {
      cleanDocRef.current = editor.state.doc;
    }
  }, [savedNonce, editor]);

  // Sync readOnly prop dynamically if needed (emitUpdate=false so mounting
  // or toggling readOnly never emits a spurious onUpdate / dirty state).
  useEffect(() => {
    if (editor && !editor.isDestroyed && editor.isEditable !== !readOnly) {
      editor.setEditable(!readOnly, false);
    }
  }, [editor, readOnly]);

  // ── In-document search actions & global Ctrl+F ownership ──
  const syncSearchState = useCallback((ed: Editor) => {
    const st = getEditorSearchState(ed);
    setSearchCounts((prev) => {
      const activeMatch = st.matches.length > 0 && st.activeIndex >= 0 ? st.activeIndex + 1 : 0;
      const totalMatches = st.matches.length;
      if (
        prev.activeMatch === activeMatch &&
        prev.totalMatches === totalMatches &&
        prev.capped === st.capped
      ) {
        return prev;
      }
      return { activeMatch, totalMatches, capped: st.capped };
    });
  }, []);

  // Keep match count live while user edits the document with the find bar open.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const onTx = ({ transaction }: { transaction: { docChanged: boolean } }) => {
      if (findOpenRef.current && transaction.docChanged) {
        syncSearchState(editor);
      }
    };
    editor.on("transaction", onTx);
    return () => {
      editor.off("transaction", onTx);
    };
  }, [editor, syncSearchState]);

  const openFind = useCallback(() => {
    const ed = editorInstanceRef.current;
    let nextQuery = findQueryRef.current;
    if (ed && !ed.isDestroyed && !ed.state.selection.empty) {
      const sel = ed.state.doc.textBetween(ed.state.selection.from, ed.state.selection.to, "\n").trim();
      if (sel && !sel.includes("\n") && sel.length <= 200) {
        nextQuery = sel;
      }
    }
    setFindOpen(true);
    setFindQuery(nextQuery);
    setFindFocusNonce((n) => n + 1);
    if (ed && !ed.isDestroyed) {
      if (nextQuery) {
        updateEditorSearch(ed, {
          query: nextQuery,
          matchCase: findMatchCaseRef.current,
          preferFromPos: ed.state.selection.from,
        });
        syncSearchState(ed);
        requestAnimationFrame(() => scrollToCurrentSearchMatch(ed, scrollNodeRef.current));
      } else {
        setSearchCounts({ activeMatch: 0, totalMatches: 0, capped: false });
      }
    }
  }, [syncSearchState]);
  openFindRef.current = openFind;

  const handleFindQueryChange = useCallback(
    (q: string) => {
      setFindQuery(q);
      const ed = editorInstanceRef.current;
      if (!ed || ed.isDestroyed) return;
      updateEditorSearch(ed, {
        query: q,
        matchCase: findMatchCaseRef.current,
        preferFromPos: ed.state.selection.from,
      });
      syncSearchState(ed);
      if (q) {
        requestAnimationFrame(() => scrollToCurrentSearchMatch(ed, scrollNodeRef.current));
      }
    },
    [syncSearchState],
  );

  const handleToggleMatchCase = useCallback(() => {
    const next = !findMatchCaseRef.current;
    setFindMatchCase(next);
    const ed = editorInstanceRef.current;
    if (!ed || ed.isDestroyed) return;
    if (findQueryRef.current) {
      updateEditorSearch(ed, {
        query: findQueryRef.current,
        matchCase: next,
        preferFromPos: ed.state.selection.from,
      });
      syncSearchState(ed);
      requestAnimationFrame(() => scrollToCurrentSearchMatch(ed, scrollNodeRef.current));
    }
  }, [syncSearchState]);

  const stepFind = useCallback(
    (delta: number) => {
      const ed = editorInstanceRef.current;
      if (!ed || ed.isDestroyed) return;
      const st = getEditorSearchState(ed);
      if (st.matches.length === 0) return;
      const base = st.activeIndex >= 0 ? st.activeIndex : 0;
      updateEditorSearch(ed, { activeIndex: base + delta });
      syncSearchState(ed);
      requestAnimationFrame(() => scrollToCurrentSearchMatch(ed, scrollNodeRef.current));
    },
    [syncSearchState],
  );
  const stepFindRef = useRef(stepFind);
  stepFindRef.current = stepFind;

  const closeFind = useCallback(() => {
    const ed = editorInstanceRef.current;
    const st = ed && !ed.isDestroyed ? getEditorSearchState(ed) : null;
    const landing = st && st.activeIndex >= 0 ? st.matches[st.activeIndex] : null;
    setFindOpen(false);
    setSearchCounts({ activeMatch: 0, totalMatches: 0, capped: false });
    if (ed && !ed.isDestroyed) {
      updateEditorSearch(ed, { query: "" });
      if (!readOnlyRef.current) {
        if (landing) {
          ed.chain().focus().setTextSelection({ from: landing.from, to: landing.to }).run();
        } else {
          ed.commands.focus();
        }
      } else {
        scrollNodeRef.current?.focus({ preventScroll: true });
      }
    }
  }, []);
  const closeFindRef = useRef(closeFind);
  closeFindRef.current = closeFind;

  // Claim Ctrl/Cmd+F when focus is anywhere inside this editor (including
  // toolbar, outline, code/math controls, find bar) or on a non-editable surface
  // while this editor is the active visible Markdown view (e.g. right after
  // clicking a .md file in the FileTree).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const root = rootRef.current;
      if (!root || root.offsetParent === null) return;

      const targetEl = e.target instanceof Element ? e.target : null;
      const isModF =
        (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f";

      if (isModF) {
        const openDialog = document.querySelector('[role="dialog"]');
        if (openDialog && !openDialog.contains(root)) return;

        const fileEditorEl = root.closest('[data-file-editor="true"]');
        const directHit = Boolean(
          targetEl && (root.contains(targetEl) || fileEditorEl?.contains(targetEl)),
        );

        let claimsFallback = false;
        if (!directHit) {
          const inOtherInteractiveSurface = Boolean(
            isEditableTarget(e.target) ||
              targetEl?.closest(
                '.monaco-editor, .xterm, [data-browser-panel="true"], [data-file-editor="true"]',
              ),
          );
          if (!inOtherInteractiveSurface) {
            const visible = Array.from(
              document.querySelectorAll<HTMLElement>('[data-md-wysiwyg="true"]'),
            ).filter((el) => el.offsetParent !== null);
            if (visible.length === 1) {
              claimsFallback = visible[0] === root;
            } else if (visible.length > 1) {
              const targetInRight = Boolean(targetEl?.closest('[data-right-panel="true"]'));
              const match = visible.find(
                (el) => Boolean(el.closest('[data-right-panel="true"]')) === targetInRight,
              );
              claimsFallback = match === root;
            }
          }
        }

        if (directHit || claimsFallback) {
          e.preventDefault();
          e.stopPropagation();
          openFindRef.current();
        }
        return;
      }

      if (!findOpenRef.current) return;
      if (!targetEl || !root.contains(targetEl)) return;

      if (e.key === "F3") {
        e.preventDefault();
        e.stopPropagation();
        stepFindRef.current(e.shiftKey ? -1 : 1);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeFindRef.current();
      }
    };

    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Sync annotations + hover/active states into ProseMirror Decorations
  useEffect(() => {
    if (!editor || editor.isDestroyed || !annotationsEnabled) return;
    const unmatchedIds = syncAnnotationDecorations(
      editor,
      fileAnnotations,
      hoveredAnnotationId,
      activeAnnotationId,
    );
    if (unmatchedIds.length > 0) {
      const changedSubmitted = fileAnnotations
        .filter((a) => a.status === "submitted" && unmatchedIds.includes(a.id))
        .map((a) => a.id);
      if (changedSubmitted.length > 0) {
        markMdAnnotationsStatus(changedSubmitted, "changed");
      }
    }
  }, [
    editor,
    annotationsEnabled,
    fileAnnotations,
    hoveredAnnotationId,
    activeAnnotationId,
    markMdAnnotationsStatus,
  ]);

  // Consume cross-file annotation jump requests targeting this file
  useEffect(() => {
    if (
      !annotationsEnabled ||
      !filePath ||
      !editor ||
      editor.isDestroyed ||
      !pendingAnnotationJump ||
      pendingAnnotationJump.filePath !== filePath
    ) {
      return;
    }
    setActiveAnnotationId(pendingAnnotationJump.annotationId);
    if (!isNarrow) {
      setMdAnnotationRailOpen(true);
    }
    requestAnimationFrame(() => {
      if (!editor.isDestroyed) {
        scrollToAnnotationMark(editor.view.dom, pendingAnnotationJump.annotationId);
      }
    });
    clearPendingAnnotationJump(pendingAnnotationJump.nonce);
  }, [
    annotationsEnabled,
    filePath,
    editor,
    pendingAnnotationJump,
    isNarrow,
    clearPendingAnnotationJump,
    setMdAnnotationRailOpen,
  ]);

  // Hover tracking for annotation emphasis + left-gutter quick-annotate button
  const handleCanvasMouseMove = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!annotationsEnabled) return;
      // Don't jump the gutter button while dragging a text selection
      if (e.buttons !== 0) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest("[data-no-annotate='true']")) {
        const badge = target.closest<HTMLElement>("[data-md-annotation-id]");
        const badgeId = badge?.getAttribute("data-md-annotation-id") ?? null;
        if (badgeId) setHoveredAnnotationId((prev) => (prev === badgeId ? prev : badgeId));
        return;
      }

      const mark = target.closest<HTMLElement>("[data-md-annotation-id]");
      const markId = mark?.getAttribute("data-md-annotation-id") ?? null;
      setHoveredAnnotationId((prev) => (prev === markId ? prev : markId));

      const wrapper = scrollInnerRef.current;
      if (!wrapper) return;
      const wRect = wrapper.getBoundingClientRect();

      let blockEl = target.closest<HTMLElement>(WYSIWYG_ANNOTATABLE_BLOCK_SELECTOR);
      if (!blockEl || !wrapper.contains(blockEl)) {
        // When moving into the left gutter or list-marker margin, resolve the
        // block on this row so crossing the gap never dismisses the button.
        const inLeftGutter =
          e.clientX >= wRect.left - BLOCK_GUTTER_HIT_LEFT && e.clientX <= wRect.left + 44;
        if (inLeftGutter && wRect.width > 0) {
          const probeX = wRect.left + Math.min(48, wRect.width * 0.35);
          const hits = document.elementsFromPoint(probeX, e.clientY);
          for (const hit of hits) {
            if (!(hit instanceof HTMLElement)) continue;
            const candidate = hit.closest<HTMLElement>(WYSIWYG_ANNOTATABLE_BLOCK_SELECTOR);
            if (candidate && wrapper.contains(candidate)) {
              blockEl = candidate;
              break;
            }
          }
        }
      }

      if (!blockEl || !wrapper.contains(blockEl)) {
        setHoveredBlock((prev) => {
          if (!prev || !prev.el.isConnected) return null;
          if (e.clientX >= wRect.left - BLOCK_GUTTER_HIT_LEFT && e.clientX <= wRect.left + 4) {
            const curRect = prev.el.getBoundingClientRect();
            if (e.clientY >= curRect.top - 4 && e.clientY <= curRect.bottom + 4) {
              return prev;
            }
          }
          return null;
        });
        return;
      }

      // Skip empty paragraphs since block-annotating whitespace is a no-op
      if (!(blockEl.textContent ?? "").trim()) {
        setHoveredBlock((prev) => (prev ? null : prev));
        return;
      }

      const nextBlock = blockEl;
      const metrics = computeBlockGutterMetrics(nextBlock, wrapper);
      setHoveredBlock((prev) => {
        if (
          prev &&
          prev.el === nextBlock &&
          Math.abs(prev.top - metrics.top) <= 1 &&
          Math.abs(prev.left - metrics.left) <= 1 &&
          Math.abs(prev.blockTop - metrics.blockTop) <= 1 &&
          Math.abs(prev.blockHeight - metrics.blockHeight) <= 1
        ) {
          return prev;
        }
        return metrics;
      });
    },
    [annotationsEnabled],
  );

  const handleCanvasMouseLeave = useCallback(() => {
    if (!annotationsEnabled) return;
    setHoveredAnnotationId(null);
    setHoveredBlock(null);
  }, [annotationsEnabled]);

  const handleBlockQuickAnnotate = useCallback(() => {
    const ed = editor ?? editorInstanceRef.current;
    if (!ed || ed.isDestroyed || !hoveredBlock || !annotationsEnabled) return;
    const anchor = captureProseMirrorBlockAnchor(ed, hoveredBlock.el);
    if (!anchor) return;
    const rect = hoveredBlock.el.getBoundingClientRect();
    setPopoverState({
      kind: "new",
      rect: {
        top: rect.top,
        bottom: Math.min(rect.bottom, rect.top + 36),
        left: rect.left,
        right: rect.right,
      },
      anchor,
    });
  }, [editor, hoveredBlock, annotationsEnabled]);

  const handleProseClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (!annotationsEnabled) return;
      const target = e.target as HTMLElement | null;
      const mark = target?.closest<HTMLElement>("[data-md-annotation-id]");
      if (!mark) return;
      const isBadge = mark.hasAttribute("data-md-ann-sup");
      const sel = window.getSelection();
      if (!isBadge && sel && !sel.isCollapsed) return;
      const annId = mark.getAttribute("data-md-annotation-id");
      if (!annId) return;
      const ann = fileAnnotations.find((a) => a.id === annId);
      if (!ann) return;
      if (isBadge) {
        e.preventDefault();
        e.stopPropagation();
      }
      setActiveAnnotationId(annId);
      if (isNarrow || !useSessionStore.getState().mdAnnotationRailOpen) {
        const rect = mark.getBoundingClientRect();
        setPopoverState({
          kind: "view",
          rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right },
          annotation: ann,
        });
      }
    },
    [annotationsEnabled, fileAnnotations, isNarrow],
  );

  const handleLocateLocal = useCallback((annotationId: string) => {
    setActiveAnnotationId(annotationId);
    const ed = editorInstanceRef.current;
    if (!ed || ed.isDestroyed) return;
    scrollToAnnotationMark(ed.view.dom, annotationId);
  }, []);

  const handleGutterDotClick = useCallback(
    (annotationId: string) => {
      setMdAnnotationRailOpen(true);
      setActiveAnnotationId(annotationId);
      const ed = editorInstanceRef.current;
      if (ed && !ed.isDestroyed) {
        scrollToAnnotationMark(ed.view.dom, annotationId);
      }
    },
    [setMdAnnotationRailOpen],
  );

  const handleSaveNewAnnotation = useCallback(
    (anchor: SelectionAnchor, comment: string) => {
      if (!filePath) return;
      const created = addMdAnnotation(filePath, anchor, comment);
      if (created) {
        setActiveAnnotationId(created.id);
        if (!isNarrow) setMdAnnotationRailOpen(true);
      }
    },
    [addMdAnnotation, filePath, isNarrow, setMdAnnotationRailOpen],
  );

  const handleUpdateAnnotation = useCallback(
    (id: string, comment: string) => {
      updateMdAnnotation(id, { comment });
    },
    [updateMdAnnotation],
  );

  const handleToggleAnnotationStatus = useCallback(
    (id: string, nextStatus: "draft" | "submitted") => {
      markMdAnnotationsStatus([id], nextStatus);
    },
    [markMdAnnotationsStatus],
  );

  const toggleFormatBar = () => {
    setFormatBarOpen((prev) => {
      const next = !prev;
      writeBoolPref(FORMAT_BAR_STORAGE_KEY, next);
      return next;
    });
  };

  const toggleOutline = () => {
    setOutlineOpen((prev) => {
      const next = !prev;
      if (!compact) writeBoolPref(OUTLINE_STORAGE_KEY, next);
      if (next && annotationsEnabled) setMdAnnotationRailOpen(false);
      return next;
    });
  };

  const handleManualSave = () => {
    if (!editor || readOnly) return;
    onSave?.(editor.getMarkdown());
  };

  return (
    <div
      ref={rootRef}
      data-md-wysiwyg="true"
      className="relative flex h-full min-h-0 flex-col overflow-hidden bg-surface"
    >
      {/* Hidden local file picker for inserting images */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        onChange={(e) => {
          const list = e.target.files;
          if (list && list.length > 0) {
            void saveAndInsertImages(Array.from(list));
          }
          e.target.value = "";
        }}
      />

      {/* Collapsible compact top formatting ribbon */}
      {editor && !readOnly && formatBarOpen && (
        <WysiwygToolbar
          editor={editor}
          onOpenLink={() => setLinkTriggerNonce((n) => n + 1)}
          onPickImage={baseDir ? triggerPickImage : undefined}
        />
      )}

      {/* In-document search bar (Ctrl+F) */}
      {findOpen && (
        <MarkdownFindBar
          query={findQuery}
          matchCase={findMatchCase}
          activeMatch={searchCounts.activeMatch}
          totalMatches={searchCounts.totalMatches}
          capped={searchCounts.capped}
          focusNonce={findFocusNonce}
          onQueryChange={handleFindQueryChange}
          onToggleMatchCase={handleToggleMatchCase}
          onPrev={() => stepFind(-1)}
          onNext={() => stepFind(1)}
          onClose={closeFind}
        />
      )}

      {/* Main horizontal body: centered writing canvas + adaptive TOC or Marginalia Rail */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={combinedScrollRef}
          tabIndex={-1}
          onMouseMove={handleCanvasMouseMove}
          onMouseLeave={handleCanvasMouseLeave}
          onClick={(e) => {
            // Only focus at the end when clicking genuinely BELOW the prose
            // column (never when clicking left/right margins, top padding, or
            // finishing a drag-selection outside the 780px column).
            if (e.target !== e.currentTarget || !editor || readOnly) return;
            const domSel = window.getSelection();
            if (domSel && !domSel.isCollapsed) return;
            const inner = scrollInnerRef.current;
            if (!inner || e.clientY <= inner.getBoundingClientRect().bottom) return;
            const lastChild = editor.state.doc.lastChild;
            if (lastChild && lastChild.type.name !== "paragraph") {
              editor
                .chain()
                .insertContentAt(editor.state.doc.content.size, { type: "paragraph" })
                .focus("end", { scrollIntoView: false })
                .run();
            } else {
              editor.commands.focus("end", { scrollIntoView: false });
            }
          }}
          className={cn(
            "relative min-w-0 flex-1 overflow-y-auto [overflow-anchor:none] outline-none",
            compact
              ? annotationsEnabled
                ? "pl-11 pr-6 pt-5 pb-[20vh]"
                : "px-6 pt-5 pb-[20vh]"
              : isNarrow
                ? annotationsEnabled
                  ? "pl-12 pr-5 pt-6 pb-[30vh]"
                  : "pl-9 pr-5 pt-6 pb-[30vh]"
                : "px-12 pt-8 pb-[35vh]",
          )}
        >
          <div ref={scrollInnerRef} className="relative mx-auto max-w-[780px]">
            {annotationsEnabled && hoveredBlock && !popoverState && (
              <MarkdownBlockAddButton
                top={hoveredBlock.top}
                left={hoveredBlock.left}
                blockTop={hoveredBlock.blockTop}
                blockHeight={hoveredBlock.blockHeight}
                onClick={handleBlockQuickAnnotate}
              />
            )}
            <div onClick={handleProseClick}>
              {editor && <EditorContent editor={editor} />}
            </div>
          </div>
        </div>

        {/* Collapsed-mode right-edge annotation dots */}
        {annotationsEnabled && !outlineOpen && (
          <MarkdownGutterDots
            annotations={fileAnnotations}
            onClickDot={handleGutterDotClick}
          />
        )}

        {/* Adaptive Marginalia Rail (Docked on wide, Floating Glass Drawer on narrow) */}
        {annotationsEnabled && filePath && projectPath != null && (
          <MarkdownMarginaliaRail
            filePath={filePath}
            projectPath={projectPath}
            overlay={isNarrow}
            activeId={activeAnnotationId}
            hoveredId={hoveredAnnotationId}
            onHover={setHoveredAnnotationId}
            onSelectLocal={handleLocateLocal}
            onClose={() => setMdAnnotationRailOpen(false)}
          />
        )}

        {/* Adaptive Document Outline (TOC) */}
        {editor && (
          <WysiwygOutline
            editor={editor}
            scrollContainer={scrollNode}
            open={outlineOpen}
            overlay={isNarrow || compact}
            onClose={() => {
              setOutlineOpen(false);
              if (!compact) writeBoolPref(OUTLINE_STORAGE_KEY, false);
            }}
          />
        )}
      </div>

      {/* Floating selection bubble menu (+ Annotate CTA) + contextual table controls */}
      {editor && (!readOnly || annotationsEnabled) && (
        <WysiwygBubbleMenu
          editor={editor}
          linkTriggerNonce={linkTriggerNonce}
          onStartAnnotate={
            annotationsEnabled ? (rect) => startSelectionAnnotate(rect, editor) : undefined
          }
        />
      )}

      {/* Annotation create / view / edit popover */}
      {annotationsEnabled && popoverState && (
        <MarkdownAnnotationPopover
          state={popoverState}
          onSaveNew={handleSaveNewAnnotation}
          onUpdate={handleUpdateAnnotation}
          onDelete={removeMdAnnotation}
          onToggleStatus={handleToggleAnnotationStatus}
          onClose={() => setPopoverState(null)}
        />
      )}

      {/* Subtle Typora-style bottom status bar */}
      <div className="flex h-7 shrink-0 items-center justify-between gap-2 border-t border-edge-panel bg-surface-muted/30 px-3 text-[11px] text-content-subtle select-none">
        <div className="flex items-center gap-2.5">
          <span className="tabular-nums">
            {t("ide.mdWysiwyg.statsWords", { words: stats.words, chars: stats.chars })}
          </span>
          <span className="hidden sm:inline text-edge">·</span>
          <span className="hidden sm:inline tabular-nums">
            {t("ide.mdWysiwyg.statsReadTime", { mins: stats.mins })}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {saveState === "saving" && (
            <span className="inline-flex items-center gap-1 text-content-muted">
              <IconLoader2 size={11} className="animate-spin" />
              {t("ide.editor.saving")}
            </span>
          )}
          {saveState === "saved" && (
            <span className="inline-flex items-center gap-1 text-accent">
              <IconCheck size={11} />
              {t("ide.editor.savedToast")}
            </span>
          )}
          {saveState === "error" && (
            <span className="inline-flex items-center gap-1 text-danger">
              <IconAlertTriangle size={11} />
              {t("ide.editor.saveFailed")}
            </span>
          )}
          {!readOnly && dirty && saveState === "idle" && onSave && (
            <button
              type="button"
              onClick={handleManualSave}
              title={t("ide.mdWysiwyg.saveHint")}
              className="inline-flex items-center gap-1 rounded bg-accent/15 px-1.5 py-0.5 text-[10.5px] font-medium text-accent transition-colors hover:bg-accent/25"
            >
              <IconDeviceFloppy size={11} />
              <span>{t("ide.mdWysiwyg.saveBtn")}</span>
            </button>
          )}
          {!readOnly && (
            <button
              type="button"
              onClick={toggleFormatBar}
              title={t("ide.mdWysiwyg.toggleFormatBarHint")}
              className={cn(
                "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
                formatBarOpen
                  ? "bg-surface-muted text-content"
                  : "text-content-subtle hover:bg-surface-hover hover:text-content",
              )}
            >
              <IconTypography size={11} />
              <span className="hidden sm:inline">{t("ide.mdWysiwyg.toggleFormatBar")}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => (findOpen ? closeFind() : openFind())}
            title={t("ide.mdWysiwyg.searchHint")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
              findOpen
                ? "bg-surface-muted text-content"
                : "text-content-subtle hover:bg-surface-hover hover:text-content",
            )}
          >
            <IconSearch size={11} />
            <span className="hidden sm:inline">{t("ide.mdWysiwyg.search")}</span>
          </button>
          <button
            type="button"
            onClick={toggleOutline}
            title={t("ide.mdWysiwyg.toggleOutlineHint")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
              outlineOpen
                ? "bg-surface-muted text-content"
                : "text-content-subtle hover:bg-surface-hover hover:text-content",
            )}
          >
            <IconListTree size={11} />
            <span className="hidden sm:inline">{t("ide.mdWysiwyg.toggleOutline")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
