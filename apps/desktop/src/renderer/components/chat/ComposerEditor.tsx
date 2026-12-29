/**
 * Tiptap-based rich-text composer replacing the plain `<textarea>`.
 *
 * ## Why
 *
 * The composer needs inline, atomic "skill pills" — a `/skill` selected from
 * the slash picker becomes an undeletable-in-parts chip that lives inline with
 * the typed text (like a Slack @mention). A plain textarea can't embed rich
 * nodes, so we switch to a contenteditable powered by Tiptap. Tiptap gives us a
 * real document model (ProseMirror), proper IME/selection handling, and a
 * clean serialization path — all of which are painful to hand-roll.
 *
 * ## Design
 *
 * The skill pill is a custom Mention-style node (`name: "skill"`), `atom: true`
 * so a single backspace removes it whole. We do NOT use Tiptap's Suggestion
 * popup: the parent still owns the `SlashCommandPicker` and trigger detection
 * (reading the editor's text + caret). On pick the parent calls
 * `editorRef.insertSkill(skill)`, which replaces the `/query` token with the
 * pill node + a trailing space.
 *
 * `@file` references with the inline-mention setting on (issue #22 follow-up)
 * become the same kind of atomic node (`name: "fileMention"`, rendered as
 * `@<basename>`): the pill lives inline where the user typed the reference,
 * serializes back to the same `@basename` marker text, and a single Backspace
 * removes the whole reference (the parent mirrors the removal into its
 * file-tag state, so the attachment disappears with the pill). Long pastes
 * stay as chip-above-editor tags in the parent — this component only owns the
 * text + the two pill node types.
 *
 * ## Serialization
 *
 * On send the parent reads `editorRef.serialize()` → `{ text, skillNames }`:
 *   - `text` has skill nodes inlined as `/name` (via the node's `renderText`),
 *     preserving their position in the sentence.
 *   - `skillNames` is the list of embedded skill names (for stream rendering).
 */
import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useRef,
} from "react";
import { useEditor, EditorContent, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Mention, type MentionNodeAttrs } from "@tiptap/extension-mention";
import { Selection, TextSelection } from "@tiptap/pm/state";
import { cn } from "@renderer/lib/cn.js";
import type { SkillInfo } from "@contracts/ipc";

/** Sync the `is-empty` class the placeholder CSS rule keys on (styles.css).
 *  Tiptap v3 adds no such class on its own (and no Placeholder extension is
 *  installed), so without this the rule never matches and the placeholder
 *  text stays invisible. */
function syncEmptyClass(ed: Editor): void {
  ed.view.dom.classList.toggle("is-empty", ed.isEmpty);
}

/** Result of serializing the editor's document for sending. */
export interface ComposerSerialization {
  /** Plain text with skill pills inlined as `/name` and file pills as
   *  `@<basename>` at their positions. */
  text: string;
  /** Names of the skills embedded in the document, in document order. */
  skillNames: string[];
}

/** One inline file reference for the file-mention pill. `path` is the
 *  absolute file path (stored as the node id and shown on hover), `label`
 *  is the display basename (what the serialized `@<basename>` marker
 *  carries — must be the FULL basename, matching the stream-side
 *  marker-matching rule). */
export interface FilePillEntry {
  path: string;
  label: string;
}

/** Imperative handle the parent uses to drive the editor. */
export interface ComposerEditorHandle {
  focus: () => void;
  /** Blur the editor. */
  blur: () => void;
  /** Clear all content. */
  clear: () => void;
  /** Replace all content with plain text (no skill pills), focus the editor,
   *  and place the caret at the end. Used by suggestion prompts. */
  setText: (text: string) => void;
  /** Insert plain text at the current caret position without clearing
   *  existing content. Focuses the editor first so the selection is valid.
   *  Used by the "expand tag to editor" action. */
  insertText: (text: string) => void;
  /** Serialize the current document as HTML (skill pills included as
   *  `<span data-type="skill">`). Used to persist the composer draft. */
  getHTML: () => string;
  /** Replace all content with HTML (e.g. a restored composer draft), focus
   *  the editor, and place the caret at the end. Skill pills round-trip via
   *  the node's parseHTML. */
  setHTML: (html: string) => void;
  /** Get the bounding rect of the editor element (for picker anchoring). */
  getRect: () => DOMRect | null;
  /**
   * Replace the text range [start, end) with a skill pill + trailing space,
   * then place the caret right after the space. `start`/`end` are offsets
   * into the editor's plain-text representation (as produced by
   * `getTextWithSkills`).
   */
  insertSkill: (skill: SkillInfo, start: number, end: number) => void;
  /** Insert a command pill (e.g. `/init`, `/schedule`) at the plain-text
   *  range [start, end), replacing the trigger token. Uses the dedicated
   *  `command` node so built-in commands render visually distinct from skills. */
  insertCommandPill: (name: string, start: number, end: number) => void;
  /** Insert atomic file-mention pills (`@<basename>`, hover shows the full
   *  path) replacing the plain-text range [start, end) — typically the
   *  `@query` trigger token — then park the caret after the last pill. */
  insertFilePills: (files: FilePillEntry[], start: number, end: number) => void;
  /** Append atomic file-mention pills at the end of the document WITHOUT
   *  stealing focus or moving the caret — used by drop / attach flows where
   *  the user may be typing elsewhere (or nowhere) in the editor. */
  appendFilePills: (files: FilePillEntry[]) => void;
  /** Convert plain `@<basename>` markers in the text into file pills IN PLACE
   *  (first whole-name match per file, same boundary rule as the stream-side
   *  matcher); files with no marker are appended at the end. Used when a
   *  draft / queued prompt is restored: the persisted text carries markers,
   *  and the live composer shows them as atomic references again. */
  convertFileMarkersToPills: (files: FilePillEntry[]) => void;
  /** Absolute paths (node ids) of the file-mention pills currently in the
   *  document, in document order. The parent diffs this against its file-tag
   *  state to mirror pill deletions (Backspace removes the whole reference). */
  getFilePillPaths: () => string[];
  /** Insert an atomic plugin-mention pill (`@todos` or `@db:orders`) replacing
   *  the plain-text range [start, end) + a trailing space. */
  insertPluginPill: (id: string, label: string, start: number, end: number) => void;
  /** Append an atomic plugin-mention pill at the end without stealing focus. */
  appendPluginPill: (id: string, label: string) => void;
  /** Node ids of the plugin-mention pills currently in the document, in order. */
  getPluginPillIds: () => string[];
  /** Skill names currently embedded as atomic skill pills in the document. */
  getSkillPillNames: () => string[];
  /** Remove every atomic pill of `nodeType` matching `id` from the document. */
  removePillById: (nodeType: "fileMention" | "pluginMention" | "skill", id: string) => void;
  /** Convert plain `@<label>` markers in the text into plugin pills in place;
   *  entries without an in-text marker are left untouched unless `appendMissing`
   *  is true. Used when hydrating an edited scheduled task's prompt. */
  convertPluginMarkersToPills: (
    entries: Array<{ id: string; label: string }>,
    appendMissing?: boolean,
  ) => void;
  /** Convert plain `/<name>` markers in the text into skill pills in place. */
  convertSkillMarkersToPills: (skillNames: string[]) => void;
  /** Delete the text in the plain-text range [start, end), then place the
   *  caret at `start`. Used to remove a `/query` or `@query` trigger token. */
  deleteTextRange: (start: number, end: number) => void;
  /** Replace the plain-text range [start, end) with plain text in a single
   *  chained transaction, leaving the caret after the inserted text. Used by
   *  live voice dictation to update the composer's tail in place as the
   *  transcript streams in (partial results revise themselves, so the tail is
   *  rewritten rather than appended). */
  replaceTextRange: (start: number, end: number, text: string) => void;
  /** Serialize the current document for sending. */
  serialize: () => ComposerSerialization;
  /** Current plain text (skills inlined as `/name`), for trigger detection. */
  getTextWithSkills: () => string;
  /** Current caret offset in the plain-text representation. -1 if unknown. */
  getCaretOffset: () => number;
  /** Focus the editor and collapse the caret to the given plain-text offset. */
  setCaretOffset: (offset: number) => void;
  /** Returns the [start, end) plain-text intervals occupied by skill/command
   *  and file-mention pills. The caller uses this to skip pill text (which
   *  serializes as `/name` / `@name`) when scanning for a trigger `/` or `@`,
   *  so a pill's leading trigger char is never mistaken for a freshly-typed
   *  trigger. */
  getPillRanges: () => Array<[number, number]>;
}

interface ComposerEditorProps {
  /** Placeholder shown when empty. */
  placeholder: string;
  /** Whether the editor accepts input (false = read-only / locked). */
  editable: boolean;
  /** Initial HTML or plain-text content used when the editor is first created. */
  initialContent?: string;
  /** Called on every content change with the current plain-text-with-skills.
   *  `textDelta` is the document size change of the transaction that produced
   *  it: negative = net deletion, >= 0 = neutral/insertion. The parent uses
   *  this to keep deletion keystrokes (Backspace shrinking the text toward an
   *  existing `@`/`/` token) from re-opening the inline pickers. */
  onChange: (text: string, textDelta: number) => void;
  /** Called when the user presses Enter without Shift (the parent decides
   *  send vs enqueue based on session state). Shift+Enter inserts a newline
   *  and is NOT reported. When `enterInsertsNewline` is true, bare Enter
   *  inserts a newline and Ctrl/Cmd+Enter triggers `onEnter`. */
  onEnter: () => void;
  /** When true (e.g. form-hosted composer with send button hidden), bare Enter
   *  inserts a newline instead of submitting; Ctrl/Cmd+Enter still invokes
   *  `onEnter`. Default false (ChatPane desktop behavior). */
  enterInsertsNewline?: boolean;
  /** Called when the user presses the bare Up arrow while `historyNavEnabled`
   *  is true — the parent recalls an OLDER sent message into the editor. */
  onHistoryUp?: () => void;
  /** Called when the user presses the bare Down arrow while `historyNavEnabled`
   *  is true — the parent recalls a NEWER sent message (or exits recall). */
  onHistoryDown?: () => void;
  /** Whether the Up/Down arrows should be intercepted for history recall
   *  instead of normal caret navigation. True only when the composer is empty
   *  (or the parent is mid-recall and the user hasn't edited the text). */
  historyNavEnabled?: boolean;
  /** Called with a paste that should be promoted to a tag (long / multi-line).
   *  Short pastes are inserted inline as plain text by default. */
  onPromotePaste?: (text: string) => void;
  /** Threshold check — if true, the paste is forwarded to onPromotePaste
   *  instead of inserted inline. */
  shouldPromotePaste?: (text: string) => boolean;
  /** Called when the paste carries external file items (an image copied from
   *  a browser, a file copied in Finder, a screenshot). The parent turns them
   *  into file tags; any text in the same paste is ignored (a real file
   *  copy's text/plain is just the file name). */
  onPasteFiles?: (files: File[]) => void;
  /** CSS class on the editor host. */
  className?: string;
}

const PILL_NODE_NAMES = new Set(["skill", "command", "fileMention", "pluginMention"]);

/**
 * Factory for atomic inline pill nodes (`skill`, `command`, `fileMention`).
 * Extending `Mention` gives `atom: true` (a single Backspace removes the whole
 * pill cleanly via `deleteTriggerWithBackspace`) while keeping each node type
 * distinct in ProseMirror/HTML (`data-type="skill" | "command" | "fileMention"`)
 * so skills, built-in commands, and `@file` references render with distinct
 * visual styles and serialize accurately.
 *
 * We suppress the built-in Tiptap suggestion popup via a no-op render because
 * the parent owns `SlashCommandPicker` / `FileMentionPicker` and trigger
 * detection.
 */
function createComposerPill(opts: {
  name: "skill" | "command" | "fileMention" | "pluginMention";
  char: "/" | "@";
  className: string;
  includeTitle?: boolean;
}) {
  return Mention.extend({
    name: opts.name,
    renderHTML({ node, HTMLAttributes }) {
      const label = node.attrs.label ?? node.attrs.id ?? "";
      // CRITICAL: the `class` lives in `this.options.HTMLAttributes`. The
      // `HTMLAttributes` argument only carries per-instance attributes
      // (data-id, data-label, etc.), so concatenate explicitly.
      const baseClass = (this.options.HTMLAttributes as { class?: string }).class ?? "";
      const extraClass = (HTMLAttributes as { class?: string }).class ?? "";
      const className = [baseClass, extraClass].filter(Boolean).join(" ");
      return [
        "span",
        {
          "data-type": opts.name,
          ...HTMLAttributes,
          ...(className ? { class: className } : {}),
          ...(opts.includeTitle && node.attrs.id ? { title: node.attrs.id } : {}),
        },
        `${opts.char}${label}`,
      ];
    },
  }).configure({
    suggestion: {
      char: opts.char,
      render: () => ({
        onStart: () => {},
        onUpdate: () => {},
        onExit: () => {},
      }),
    },
    deleteTriggerWithBackspace: true,
    renderText: ({ node }) => `${opts.char}${node.attrs.label ?? node.attrs.id ?? ""}`,
    HTMLAttributes: {
      class: opts.className,
    },
  });
}

/** Inline pill for discovered skills (`/skill-name`): accent sky-blue capsule
 *  with a leading sparkles glyph (`✦`, via `.skill-pill::before`). */
const SkillPill = createComposerPill({
  name: "skill",
  char: "/",
  className: "skill-pill",
});

/** Inline pill for built-in commands (`/init`, `/schedule`): violet monospace
 *  keycap badge with a leading command glyph (`⌘`, via `.command-pill::before`). */
const CommandPill = createComposerPill({
  name: "command",
  char: "/",
  className: "command-pill",
});

/** Inline pill for `@file` references: emerald rounded tag; hover carries the
 *  full file path via `title`. */
const FilePill = createComposerPill({
  name: "fileMention",
  char: "@",
  className: "file-pill",
  includeTitle: true,
});

/** Inline pill for `@plugin` and `@plugin:item` references: violet rounded tag. */
const PluginPill = createComposerPill({
  name: "pluginMention",
  char: "@",
  className: "plugin-pill",
  includeTitle: true,
});

export const ComposerEditor = memo(forwardRef<
  ComposerEditorHandle,
  ComposerEditorProps
>(function ComposerEditor(
  {
    placeholder,
    editable,
    initialContent,
    onChange,
    onEnter,
    enterInsertsNewline = false,
    onHistoryUp,
    onHistoryDown,
    historyNavEnabled,
    onPromotePaste,
    shouldPromotePaste,
    onPasteFiles,
    className,
  },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  // Mirror the callbacks in refs so the editor (created once) always calls the
  // latest closures without needing to recreate the editor.
  const onChangeRef = useRef(onChange);
  const onEnterRef = useRef(onEnter);
  const enterInsertsNewlineRef = useRef(enterInsertsNewline);
  const onHistoryUpRef = useRef(onHistoryUp);
  const onHistoryDownRef = useRef(onHistoryDown);
  const historyNavEnabledRef = useRef(historyNavEnabled);
  const onPromotePasteRef = useRef(onPromotePaste);
  const shouldPromotePasteRef = useRef(shouldPromotePaste);
  const onPasteFilesRef = useRef(onPasteFiles);
  onChangeRef.current = onChange;
  onEnterRef.current = onEnter;
  enterInsertsNewlineRef.current = enterInsertsNewline;
  onHistoryUpRef.current = onHistoryUp;
  onHistoryDownRef.current = onHistoryDown;
  historyNavEnabledRef.current = historyNavEnabled;
  onPromotePasteRef.current = onPromotePaste;
  shouldPromotePasteRef.current = shouldPromotePaste;
  onPasteFilesRef.current = onPasteFiles;

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        // The composer is a single-line-ish input that soft-wraps. Shift+Enter
        // inserts a hard break; StarterKit's default is already enabled, so we
        // just accept defaults here.
      }),
      SkillPill,
      CommandPill,
      FilePill,
      PluginPill,
    ],
    content: initialContent || "",
    editable,
    editorProps: {
      attributes: {
        class: cn(
          "composer-prose outline-none",
          "min-h-[3rem] leading-relaxed",
        ),
        "aria-label": placeholder,
        "data-placeholder": placeholder,
      },
      // Force every paste to plain text: contenteditable would otherwise insert
      // rich HTML from external sources (browsers, other apps). If the paste is
      // bulky (per shouldPromotePaste) we hand it to the parent as a tag and
      // suppress insertion entirely. External file items (images / files copied
      // from the OS) take priority over any text in the same paste — the parent
      // turns them into file tags.
      handlePaste: (view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (files.length > 0) {
          event.preventDefault();
          onPasteFilesRef.current?.(files);
          return true;
        }
        const text = event.clipboardData?.getData("text/plain") ?? "";
        const promote = shouldPromotePasteRef.current?.(text);
        if (promote && onPromotePasteRef.current) {
          event.preventDefault();
          onPromotePasteRef.current(text);
          return true;
        }
        if (!text) return false;
        event.preventDefault();
        // Insert as plain text, preserving the current selection.
        view.dispatch(view.state.tr.insertText(text));
        return true;
      },
      // Desktop: Enter sends (Shift+Enter = newline).
      // Mobile/touch keyboards have no Shift+Enter: Enter inserts a newline so
      // users don't accidentally fire half-typed prompts; Ctrl/Cmd+Enter or the
      // explicit Send button sends. Suppress Enter during IME composition.
      handleKeyDown: (_view, event) => {
        if (event.key === "Enter" && !event.isComposing) {
          const isMobileShell = document.documentElement.dataset.shell === "mobile";
          if (isMobileShell || enterInsertsNewlineRef.current) {
            if (event.ctrlKey || event.metaKey) {
              event.preventDefault();
              onEnterRef.current();
              return true;
            }
            return false;
          }
          if (!event.shiftKey) {
            event.preventDefault();
            onEnterRef.current();
            return true;
          }
        }
        // Bare Up/Down arrows (no modifier keys) are history recall when the
        // parent enables it (composer empty, or mid-recall and the text
        // hasn't been manually edited). Intercept and hand off; otherwise
        // let ProseMirror keep them as caret / line navigation.
        if (
          historyNavEnabledRef.current &&
          (event.key === "ArrowUp" || event.key === "ArrowDown") &&
          !event.shiftKey &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.isComposing
        ) {
          event.preventDefault();
          if (event.key === "ArrowUp") onHistoryUpRef.current?.();
          else onHistoryDownRef.current?.();
          return true;
        }
        return false;
      },
    },
    onCreate: ({ editor }) => {
      // Initial empty-doc state: the placeholder must be visible before the
      // first keystroke (and before focus — the home composer starts
      // unfocused).
      syncEmptyClass(editor);
    },
    onUpdate: ({ editor, transaction }) => {
      syncEmptyClass(editor);
      // Net document-size delta of THIS transaction (before = pre-transaction
      // doc). Negative means the edit shrank the text (deletion keystrokes,
      // cut, etc.) — the parent's picker trigger detection treats those as
      // close/maintain-only, never as a fresh `@`/`/` trigger.
      onChangeRef.current(
        textWithSkills(editor),
        transaction.doc.content.size - transaction.before.content.size,
      );
    },
  });

  // Keep editable in sync with the prop without recreating the editor.
  useEffect(() => {
    if (editor) editor.setEditable(editable);
  }, [editor, editable]);

  // data-placeholder / aria-label are captured once at editor creation
  // (editorProps.attributes) — patch the DOM attributes when the prop flips
  // (idle → queued → locked) so the placeholder always matches the state.
  useEffect(() => {
    if (!editor) return;
    editor.view.dom.setAttribute("data-placeholder", placeholder);
    editor.view.dom.setAttribute("aria-label", placeholder);
  }, [editor, placeholder]);

  /** Serialized text of an atomic pill node: `/name` for skills/commands,
   *  `@name` for file mentions. Mirrors each node's `renderText` so every
   *  offset-mapping helper below agrees with `getTextWithSkills`. */
  function pillText(node: { type: { name: string }; attrs: Record<string, unknown> }): string {
    const label = (node.attrs.label as string | null) ?? (node.attrs.id as string | null) ?? "";
    return node.type.name === "fileMention" || node.type.name === "pluginMention"
      ? `@${label}`
      : `/${label}`;
  }

  /** Plain-text representation of the doc: text nodes verbatim, skill nodes as
   *  `/name`, file-mention nodes as `@name`. Walks the doc so node order is
   *  preserved relative to text. */
  function textWithSkills(ed: typeof editor): string {
    if (!ed) return "";
    const { doc } = ed.state;
    let out = "";
    doc.descendants((node) => {
      if (node.isText) {
        out += node.text ?? "";
      } else if (PILL_NODE_NAMES.has(node.type.name)) {
        out += pillText(node);
        return false; // don't descend into the pill
      } else if (node.type.name === "hardBreak") {
        // Shift+Enter (and multi-line pastes — ProseMirror converts the
        // newlines to hardBreak nodes) must survive serialization or the
        // sent message collapses into one line.
        out += "\n";
      }
      return true;
    });
    return out;
  }

  /** Plain-text offset of the current selection. Maps the ProseMirror
   *  position to an offset in the `textWithSkills` string by walking the doc
   *  up to the selection. Returns -1 when the selection is inside a pill (no
   *  meaningful text offset) or the editor isn't focused. */
  function caretOffset(ed: typeof editor): number {
    if (!ed) return -1;
    const { doc, selection } = ed.state;
    const head = selection.from;
    let offset = 0;
    let found = -1;
    doc.nodesBetween(0, head, (node, pos) => {
      if (found !== -1) return false;
      const end = pos + node.nodeSize;
      if (node.isText) {
        if (head <= end) {
          found = offset + (head - pos);
          return false;
        }
        offset += node.text?.length ?? 0;
      } else if (PILL_NODE_NAMES.has(node.type.name)) {
        // A pill contributes its full serialized text (`/name` / `@name`).
        offset += pillText(node).length;
        return false;
      } else if (node.type.name === "hardBreak") {
        // Mirrors textWithSkills: a hard break serializes as "\n".
        offset += 1;
      }
      return true;
    });
    return found === -1 ? offset : found;
  }

  /** Convert a plain-text offset (in the `textWithSkills` space) back to a
   *  ProseMirror document position. Used by insertSkill to map the
   *  trigger-token range into the doc.
   *
   *  Offset 0 is "the start of the text content" — the first INLINE position
   *  (e.g. 1 for `doc(p("…"))`), never the document boundary. Returning 0
   *  made callers insert at block level (ProseMirror then synthesizes a new
   *  paragraph, leaving a stray blank line under a `/skill` or `@file` pill)
   *  and made `replaceTextRange`'s `at + text.length` caret land one short, so
   *  the trailing `:` of a `@plugin:` token was left behind the caret. */
  function textOffsetToPos(ed: typeof editor, offset: number): number {
    if (!ed) return 0;
    const { doc } = ed.state;
    if (offset <= 0) {
      const start = TextSelection.atStart(doc);
      return start instanceof TextSelection ? start.from : 0;
    }
    let pos = 0;
    let acc = 0;
    doc.descendants((node, p) => {
      if (acc >= offset) return false;
      if (node.isText) {
        const len = node.text?.length ?? 0;
        if (acc + len >= offset) {
          pos = p + (offset - acc);
          acc = offset;
          return false;
        }
        acc += len;
      } else if (PILL_NODE_NAMES.has(node.type.name)) {
        const len = pillText(node).length;
        if (acc + len >= offset) {
          // Snap to the pill's end — pills are atomic.
          pos = p + node.nodeSize;
          acc = offset;
          return false;
        }
        acc += len;
      } else if (node.type.name === "hardBreak") {
        // Mirrors textWithSkills: a hard break serializes as "\n".
        if (acc + 1 >= offset) {
          pos = p + 1;
          acc = offset;
          return false;
        }
        acc += 1;
      }
      return true;
    });
    if (acc < offset) pos = doc.content.size; // past the end
    return pos;
  }

  /** Shared pill-insertion logic for both skills and built-in commands.
   *  Replaces the plain-text range [start, end) with an atomic `skill` or
   *  `command` node (both serialize as `/name`) + a trailing space, then parks
   *  the caret after the space so the user can keep typing. */
  function insertPillAt(
    ed: NonNullable<typeof editor>,
    nodeType: "skill" | "command",
    name: string,
    start: number,
    end: number,
  ) {
    const from = textOffsetToPos(ed, start);
    const to = textOffsetToPos(ed, end);
    const attrs: MentionNodeAttrs = { id: name, label: name, mentionSuggestionChar: "/" };
    ed.chain()
      .focus()
      .deleteRange({ from, to })
      .insertContentAt(from, [
        { type: nodeType, attrs },
        { type: "text", text: " " },
      ])
      .run();
    // Park the caret right after the inserted space (pill nodeSize 1 + space 1).
    requestAnimationFrame(() => {
      if (!ed.isDestroyed) {
        ed.commands.focus();
        ed.commands.setTextSelection(from + 2);
      }
    });
  }

  /** ProseMirror content for a run of file pills, each followed by a trailing
   *  space so the user can keep typing after the last one (same shape as
   *  insertPillAt's skill insertion). */
  function filePillContent(files: FilePillEntry[]) {
    return files.flatMap((f) => [
      {
        type: "fileMention",
        attrs: {
          id: f.path,
          label: f.label,
          mentionSuggestionChar: "@",
        } satisfies MentionNodeAttrs,
      },
      { type: "text", text: " " },
    ]);
  }

  /** Insert file pills replacing the plain-text range [start, end) — the
   *  `@query` trigger token. Focuses the editor and parks the caret after the
   *  last pill's trailing space (2 PM positions per pill: node + space). */
  function insertFilePillsAt(
    ed: NonNullable<typeof editor>,
    files: FilePillEntry[],
    start: number,
    end: number,
  ) {
    const from = textOffsetToPos(ed, start);
    const to = textOffsetToPos(ed, end);
    ed.chain()
      .focus()
      .deleteRange({ from, to })
      .insertContentAt(from, filePillContent(files))
      .run();
    requestAnimationFrame(() => {
      if (!ed.isDestroyed) {
        ed.commands.focus();
        ed.commands.setTextSelection(from + files.length * 2);
      }
    });
  }

  /** Append file pills at the end of the document without stealing focus or
   *  moving the caret — used by drop / attach / queue-drain flows where the
   *  user may be typing elsewhere (or nothing at all). `updateSelection:false`
   *  is what keeps the caret put: insertContentAt otherwise jumps the
   *  selection to the end of the inserted content. */
  function appendFilePillsAt(ed: NonNullable<typeof editor>, files: FilePillEntry[]) {
    if (files.length === 0) return;
    // Selection.atEnd resolves to the deepest valid inline position at the
    // end of the document (inside the paragraph rather than after its closing
    // delimiter). Using doc.content.size on an empty doc would place the insert at
    // root level, which forces ProseMirror to synthesize a new paragraph and
    // produces an unwanted leading blank line.
    const at = Selection.atEnd(ed.state.doc).from;
    ed.chain()
      .insertContentAt(at, filePillContent(files), { updateSelection: false })
      .run();
  }

  /** Convert plain `@<basename>` markers into file pills in place. The match
   *  uses the SAME whole-name boundary rule as the stream-side inline renderer
   *  (Markdown.tsx: `@name(?![A-Za-z0-9_-])`) so a converted pill occupies
   *  exactly the text the marker occupied. Replacements run right-to-left —
   *  earlier offsets stay valid because a pill serializes to the same-length
   *  `@name` text, but computing fresh positions per replacement is the
   *  robust way. Files with no marker in the text are appended at the end. */
  function convertFileMarkersToPillsImpl(
    ed: NonNullable<typeof editor>,
    files: FilePillEntry[],
  ) {
    if (files.length === 0) return;
    const text = textWithSkills(ed);
    type Found = { file: FilePillEntry; start: number; end: number };
    const found: Found[] = [];
    const missing: FilePillEntry[] = [];
    for (const file of files) {
      if (!file.label) {
        missing.push(file);
        continue;
      }
      const escaped = file.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const m = new RegExp(`@${escaped}(?![A-Za-z0-9_-])`).exec(text);
      if (m) found.push({ file, start: m.index, end: m.index + m[0].length });
      else missing.push(file);
    }
    found.sort((a, b) => b.start - a.start);
    for (const { file, start, end } of found) {
      const from = textOffsetToPos(ed, start);
      const to = textOffsetToPos(ed, end);
      // updateSelection:false — conversions run during draft/queue restores;
      // each default-true insert would drag the caret to that marker (the
      // LEFTMOST one wins, since replacements run right-to-left), so the
      // restored caret would end up mid-text instead of at the end.
      ed.chain()
        .deleteRange({ from, to })
        .insertContentAt(
          from,
          {
            type: "fileMention",
            attrs: {
              id: file.path,
              label: file.label,
              mentionSuggestionChar: "@",
            } satisfies MentionNodeAttrs,
          },
          { updateSelection: false },
        )
        .run();
    }
    if (missing.length > 0) appendFilePillsAt(ed, missing);
  }

  useImperativeHandle(
    ref,
    (): ComposerEditorHandle => ({
      focus: () => editor?.commands.focus(),
      blur: () => editor?.commands.blur(),
      clear: () => editor?.commands.clearContent(true),
      setText: (text) => {
        if (!editor) return;
        editor.commands.clearContent(true);
        if (text) editor.commands.insertContent(text);
        editor.commands.focus("end");
      },
      insertText: (text) => {
        if (!editor) return;
        editor.chain().focus().insertContent(text).run();
      },
      getHTML: () => editor?.getHTML() ?? "",
      setHTML: (html) => {
        if (!editor) return;
        editor.commands.setContent(html);
        editor.commands.focus("end");
      },
      getRect: () => hostRef.current?.getBoundingClientRect() ?? null,
      insertSkill: (skill, start, end) => {
        if (!editor) return;
        insertPillAt(editor, "skill", skill.name, start, end);
      },
      insertCommandPill: (name, start, end) => {
        if (!editor) return;
        insertPillAt(editor, "command", name, start, end);
      },
      insertFilePills: (files, start, end) => {
        if (!editor || files.length === 0) return;
        insertFilePillsAt(editor, files, start, end);
      },
      appendFilePills: (files) => {
        if (!editor) return;
        appendFilePillsAt(editor, files);
      },
      convertFileMarkersToPills: (files) => {
        if (!editor) return;
        convertFileMarkersToPillsImpl(editor, files);
      },
      insertPluginPill: (id, label, start, end) => {
        if (!editor) return;
        const from = textOffsetToPos(editor, start);
        const to = textOffsetToPos(editor, end);
        const attrs: MentionNodeAttrs = { id, label, mentionSuggestionChar: "@" };
        editor
          .chain()
          .focus()
          .deleteRange({ from, to })
          .insertContentAt(from, [
            { type: "pluginMention", attrs },
            { type: "text", text: " " },
          ])
          .run();
        requestAnimationFrame(() => {
          if (!editor.isDestroyed) {
            editor.commands.focus();
            editor.commands.setTextSelection(from + 2);
          }
        });
      },
      appendPluginPill: (id, label) => {
        if (!editor) return;
        const at = Selection.atEnd(editor.state.doc).from;
        editor
          .chain()
          .insertContentAt(
            at,
            [
              {
                type: "pluginMention",
                attrs: { id, label, mentionSuggestionChar: "@" } satisfies MentionNodeAttrs,
              },
              { type: "text", text: " " },
            ],
            { updateSelection: false },
          )
          .run();
      },
      getFilePillPaths: () => {
        if (!editor) return [];
        const paths: string[] = [];
        editor.state.doc.descendants((node) => {
          if (node.type.name === "fileMention" && node.attrs.id) {
            paths.push(node.attrs.id as string);
          }
        });
        return paths;
      },
      getPluginPillIds: () => {
        if (!editor) return [];
        const ids: string[] = [];
        editor.state.doc.descendants((node) => {
          if (node.type.name === "pluginMention" && node.attrs.id) {
            ids.push(node.attrs.id as string);
          }
        });
        return ids;
      },
      getSkillPillNames: () => {
        if (!editor) return [];
        const names: string[] = [];
        editor.state.doc.descendants((node) => {
          if (node.type.name === "skill") {
            const name = (node.attrs.label as string | null) ?? (node.attrs.id as string | null);
            if (name) names.push(name);
          }
        });
        return names;
      },
      removePillById: (nodeType, id) => {
        if (!editor) return;
        const ranges: Array<{ from: number; to: number }> = [];
        editor.state.doc.descendants((node, pos) => {
          if (node.type.name === nodeType && (node.attrs.id === id || node.attrs.label === id)) {
            ranges.push({ from: pos, to: pos + node.nodeSize });
            return false;
          }
          return true;
        });
        if (ranges.length === 0) return;
        let tr = editor.state.tr;
        for (let i = ranges.length - 1; i >= 0; i--) {
          const r = ranges[i];
          tr = tr.delete(r.from, r.to);
        }
        editor.view.dispatch(tr);
      },
      convertPluginMarkersToPills: (entries, appendMissing = false) => {
        if (!editor || entries.length === 0) return;
        const text = textWithSkills(editor);
        const found: Array<{ entry: { id: string; label: string }; start: number; end: number }> = [];
        const missing: Array<{ id: string; label: string }> = [];
        for (const entry of entries) {
          if (!entry.label) continue;
          const escaped = entry.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const m = new RegExp(`@${escaped}(?![A-Za-z0-9_:-])`).exec(text);
          if (m) found.push({ entry, start: m.index, end: m.index + m[0].length });
          else if (appendMissing) missing.push(entry);
        }
        found.sort((a, b) => b.start - a.start);
        for (const { entry, start, end } of found) {
          const from = textOffsetToPos(editor, start);
          const to = textOffsetToPos(editor, end);
          editor
            .chain()
            .deleteRange({ from, to })
            .insertContentAt(
              from,
              {
                type: "pluginMention",
                attrs: {
                  id: entry.id,
                  label: entry.label,
                  mentionSuggestionChar: "@",
                } satisfies MentionNodeAttrs,
              },
              { updateSelection: false },
            )
            .run();
        }
        for (const entry of missing) {
          const at = Selection.atEnd(editor.state.doc).from;
          editor
            .chain()
            .insertContentAt(
              at,
              [
                {
                  type: "pluginMention",
                  attrs: {
                    id: entry.id,
                    label: entry.label,
                    mentionSuggestionChar: "@",
                  } satisfies MentionNodeAttrs,
                },
                { type: "text", text: " " },
              ],
              { updateSelection: false },
            )
            .run();
        }
      },
      convertSkillMarkersToPills: (skillNames) => {
        if (!editor || skillNames.length === 0) return;
        const text = textWithSkills(editor);
        const found: Array<{ name: string; start: number; end: number }> = [];
        for (const name of skillNames) {
          if (!name) continue;
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const m = new RegExp(`/${escaped}(?![A-Za-z0-9_-])`).exec(text);
          if (m) found.push({ name, start: m.index, end: m.index + m[0].length });
        }
        found.sort((a, b) => b.start - a.start);
        for (const { name, start, end } of found) {
          const from = textOffsetToPos(editor, start);
          const to = textOffsetToPos(editor, end);
          editor
            .chain()
            .deleteRange({ from, to })
            .insertContentAt(
              from,
              {
                type: "skill",
                attrs: {
                  id: name,
                  label: name,
                  mentionSuggestionChar: "/",
                } satisfies MentionNodeAttrs,
              },
              { updateSelection: false },
            )
            .run();
        }
      },
      deleteTextRange: (start, end) => {
        if (!editor) return;
        const from = textOffsetToPos(editor, start);
        const to = textOffsetToPos(editor, end);
        editor
          .chain()
          .focus()
          .deleteRange({ from, to })
          .setTextSelection(from)
          .run();
      },
      replaceTextRange: (start, end, text) => {
        if (!editor) return;
        const from = textOffsetToPos(editor, start);
        const to = textOffsetToPos(editor, end);
        const at = Math.min(from, to);
        editor
          .chain()
          .focus()
          .deleteRange({ from: at, to: Math.max(from, to) })
          // `updateSelection` parks the caret at the END of the inserted text by
          // mapping the actual step — NOT `at + text.length`, which presumes
          // `at` sits inside a text node and is off by one otherwise.
          .insertContentAt(at, text, { updateSelection: true })
          .run();
      },
      setCaretOffset: (offset) => {
        if (!editor) return;
        const pos = textOffsetToPos(editor, offset);
        editor.chain().focus().setTextSelection(pos).run();
      },
      serialize: () => {
        if (!editor) return { text: "", skillNames: [] };
        const skillNames: string[] = [];
        editor.state.doc.descendants((node) => {
          if (node.type.name === "skill") {
            skillNames.push(node.attrs.label ?? node.attrs.id ?? "");
          }
        });
        return { text: textWithSkills(editor), skillNames };
      },
      getTextWithSkills: () => textWithSkills(editor),
      getCaretOffset: () => caretOffset(editor),
      getPillRanges: () => {
        if (!editor) return [];
        const ranges: Array<[number, number]> = [];
        let offset = 0;
        editor.state.doc.descendants((node) => {
          if (node.isText) {
            offset += node.text?.length ?? 0;
          } else if (PILL_NODE_NAMES.has(node.type.name)) {
            const len = pillText(node).length;
            ranges.push([offset, offset + len]);
            offset += len;
            return false; // don't descend into the pill
          } else if (node.type.name === "hardBreak") {
            offset += 1;
          }
          return true;
        });
        return ranges;
      },
    }),
    [editor],
  );

  return (
    <div
      ref={hostRef}
      className={cn("composer-host", className)}
    >
      <EditorContent editor={editor} />
    </div>
  );
}));
