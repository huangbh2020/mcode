/**
 * Global keyboard-shortcut listener — the runtime counterpart to the static
 * command registry in `lib/commands.ts`.
 *
 * Mount once at the App root (`useGlobalShortcuts()`). It subscribes to the
 * store's `shortcutOverrides`, merges them with `DEFAULT_SHORTCUTS` into an
 * effective binding map, and registers a single `window` keydown listener
 * (capture phase, so it runs before the chat components' `document` capture
 * listeners and wins races on shared chords).
 *
 * Dispatch rules:
 *  - The first command whose effective chord matches the event wins (conflicts
 *    are prevented at record time, so there's at most one).
 *  - When the focus is in an editable element (input / textarea / contenteditable
 *    / Monaco / xterm), only chords that carry at least one modifier are
 *    dispatched — bare keys pass through so typing still works. This mirrors
 *    VS Code: Cmd+B works inside the editor, but plain "b" inserts a "b".
 *  - Available commands are filtered via `collectCommands(state)` so a chord
 *    bound to an unavailable action (e.g. "close tab" with no tabs open) is
 *    ignored rather than firing a no-op.
 *
 * The effect re-subscribes whenever `shortcutOverrides` changes, so rebinding
 * a chord in settings takes effect on the very next keydown.
 */
import { useEffect } from "react";
import { getActiveFilesWorkspaceSnapshot } from "@renderer/lib/activeFilesWorkspace.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { collectCommands } from "@renderer/lib/commands.js";
import {
  resolveAllShortcuts,
  findMatchingCommands,
  getCommandShortcutScope,
  isEditableTarget,
  shouldDispatchInEditable,
  type ShortcutScope,
} from "@renderer/lib/shortcuts.js";

/**
 * Determine which scoped shortcut context currently owns shared chords such as
 * `Alt+←/→`:
 *  - `"editor"`: focus/event sits in an editor pane (including a FileEditor or
 *    Monaco editor docked inside the visible right panel) or the center pane is
 *    displaying an editor → navigate editor history.
 *  - `"right-panel"`: focus/event sits inside the visible right sidebar outside
 *    an editor (or the right panel is maximized over the workspace) → switch
 *    right-panel tabs.
 *  - `"session"`: default fallback → switch center session tabs.
 */
function getShortcutContext(
  e: KeyboardEvent,
  state: ReturnType<typeof useSessionStore.getState>,
): Exclude<ShortcutScope, "global"> {
  const targetEl = e.target instanceof Element ? e.target : null;
  const activeEl = document.activeElement instanceof Element ? document.activeElement : null;

  const inRightPanelDom = (el: Element | null) =>
    !!el?.closest('[data-right-panel="true"]');
  const inEditorDom = (el: Element | null) =>
    !!el?.closest('.monaco-editor, [data-file-editor="true"]');

  const rightVisible =
    (state.rightOpen || state.rightPeekOpen) &&
    !state.settingsOpen &&
    !state.schedPageOpen &&
    !state.browserPanelOpen;
  if (rightVisible) {
    // An editor docked inside the right panel (e.g. sidebar file preview,
    // hidden file tree, or Git diff preview) owns editor chords like Alt+←/→
    // ahead of the enclosing right-panel shell.
    if (
      (inRightPanelDom(targetEl) && inEditorDom(targetEl)) ||
      (inRightPanelDom(activeEl) && inEditorDom(activeEl))
    ) {
      return "editor";
    }
    if (inRightPanelDom(targetEl) || inRightPanelDom(activeEl)) {
      return "right-panel";
    }
    if (state.rightOpen && state.rightPanelMaximized) {
      return "right-panel";
    }
  }

  if (inEditorDom(targetEl) || inEditorDom(activeEl)) return "editor";

  if (
    !state.widePanelOpen &&
    state.tabsFilePreviewPlacement !== "center-split" &&
    state.centerTabFocus === "editor"
  ) {
    const pid = getActiveFilesWorkspaceSnapshot().bucketKey ?? state.activeProjectId;
    const activeFile = pid ? state.ideActiveFileByProject[pid] ?? null : null;
    const sid = state.activeSessionId;
    const planActive = sid ? state.planTabActiveBySession[sid] ?? false : false;
    if ((!!activeFile && state.tabsFilePreviewPlacement !== "sidebar") || planActive) {
      return "editor";
    }
  }
  return "session";
}

export function useGlobalShortcuts(): void {
  const overrides = useSessionStore((s) => s.shortcutOverrides);

  useEffect(() => {
    // Build the effective map fresh on every (re)subscribe. Cheap: a dozen
    // entries, rebuilt only when the user rebinds something.
    const effective = resolveAllShortcuts(overrides);

    const onKey = (e: KeyboardEvent) => {
      // While the shortcut recorder is capturing a chord, yield completely —
      // its own capture listener consumes the event. Without this, pressing a
      // bound chord mid-recording would both record it AND fire its command.
      if (useSessionStore.getState().shortcutRecording) return;

      // Never intercept keys while an IME composition is active (e.g. Shift /
      // Enter / Backspace inside CJK input methods).
      if (e.isComposing || e.keyCode === 229) return;

      // Auto-repeat (holding the key down) must not re-fire toggle commands —
      // especially voice.dictation, whose second press stops the listen.
      if (e.repeat) return;

      // Let xterm handle its own clipboard chords (Ctrl+Shift+C / Ctrl+Shift+V
      // on Win/Linux, Cmd+C / Cmd+V on macOS) instead of letting a colliding
      // global shortcut (e.g. default Ctrl+Shift+V = voice.dictation) hijack it.
      const targetEl = e.target instanceof Element ? e.target : null;
      if (targetEl?.closest(".xterm")) {
        const lowerKey = e.key.toLowerCase();
        const isTerminalClipboardChord =
          (e.ctrlKey && e.shiftKey && !e.altKey && !e.metaKey && (lowerKey === "c" || lowerKey === "v")) ||
          (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (lowerKey === "c" || lowerKey === "v"));
        if (isTerminalClipboardChord) return;
      }

      // Let the WYSIWYG Markdown editor own standard rich-text formatting
      // shortcuts (Cmd/Ctrl+B bold, Cmd/Ctrl+F find, Cmd/Ctrl+K link,
      // Cmd/Ctrl+1..6 headings, Cmd/Ctrl+Shift+V paste plain text) instead of
      // global layout/palette chords hijacking them while writing prose.
      if (targetEl?.closest('[data-md-wysiwyg="true"]')) {
        const lowerKey = e.key.toLowerCase();
        const modOnly = (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
        const modShift = (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey;
        if (
          (modOnly &&
            (lowerKey === "b" || lowerKey === "f" || lowerKey === "k" || /^[0-6]$/.test(lowerKey))) ||
          (modShift && lowerKey === "v")
        ) {
          return;
        }
      }

      const matchedIds = findMatchingCommands(e, effective);
      if (matchedIds.length === 0) return;

      // Input-source guard: if the user is typing, only intercept chords that
      // include a modifier. Bare keys always pass through to the field.
      if (isEditableTarget(e.target)) {
        const hasAllowedAccel = matchedIds.some((id) => {
          const accel = effective[id];
          return accel ? shouldDispatchInEditable(accel) : false;
        });
        if (!hasAllowedAccel) return;
      }

      const state = useSessionStore.getState();
      const availableCmds = collectCommands(state);
      const candidates = matchedIds
        .map((id) => availableCmds.find((c) => c.id === id))
        .filter((c): c is NonNullable<typeof c> => Boolean(c));
      if (candidates.length === 0) return; // bound to command(s) currently filtered out

      const preferredScope = getShortcutContext(e, state);
      // When multiple disjoint-scope commands share a chord (e.g. Alt+←/→
      // across session / editor / right-panel), restrict dispatch to the active
      // scope (plus global commands) so an unavailable command in one scope
      // (e.g. only 1 session tab open) never leaks into another scope.
      const scopedCandidates =
        matchedIds.length > 1
          ? candidates.filter((c) => {
              const scope = getCommandShortcutScope(c.id);
              return scope === "global" || scope === preferredScope;
            })
          : candidates;
      if (scopedCandidates.length === 0) return;

      const sorted =
        scopedCandidates.length === 1
          ? scopedCandidates
          : [...scopedCandidates].sort((a, b) => {
              const aScopeMatch = getCommandShortcutScope(a.id) === preferredScope ? 1 : 0;
              const bScopeMatch = getCommandShortcutScope(b.id) === preferredScope ? 1 : 0;
              if (aScopeMatch !== bScopeMatch) return bScopeMatch - aScopeMatch;
              const aOverride = overrides[a.id] ? 1 : 0;
              const bOverride = overrides[b.id] ? 1 : 0;
              return bOverride - aOverride;
            });
      const cmd = sorted[0];

      // Check editable guard on the specifically winning command as well.
      if (isEditableTarget(e.target)) {
        const accel = effective[cmd.id];
        if (accel && !shouldDispatchInEditable(accel)) return;
      }

      // Consume the event so it doesn't also reach a capture listener below
      // (e.g. ApprovalPrompt's Esc handler) or trigger browser defaults.
      e.preventDefault();
      e.stopPropagation();
      void cmd.perform(state);
    };

    // capture phase: runs before document-level capture listeners registered
    // by chat pickers, so our modifier chords always win.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [overrides]);
}
