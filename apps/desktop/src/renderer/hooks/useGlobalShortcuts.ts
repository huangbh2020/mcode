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
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { collectCommands } from "@renderer/lib/commands.js";
import {
  resolveAllShortcuts,
  findMatchingCommands,
  getCommandShortcutScope,
  isEditableTarget,
  shouldDispatchInEditable,
} from "@renderer/lib/shortcuts.js";

/**
 * True when the user is actively interacting with or viewing an editor pane
 * (Monaco, Markdown/PDF/Image file preview, or the plan tab). Used to route
 * chords shared between `"editor"` and `"session"` scopes (e.g. Alt+←/→).
 */
function isEditorShortcutContext(
  e: KeyboardEvent,
  state: ReturnType<typeof useSessionStore.getState>,
): boolean {
  const targetEl = e.target instanceof Element ? e.target : null;
  const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
  const inEditorDom = (el: Element | null) =>
    !!el?.closest('.monaco-editor, [data-file-editor="true"]');
  if (inEditorDom(targetEl) || inEditorDom(activeEl)) return true;

  if (!state.widePanelOpen && state.centerTabFocus === "editor") {
    const pid = state.activeProjectId;
    const activeFile = pid ? state.ideActiveFileByProject[pid] ?? null : null;
    const sid = state.activeSessionId;
    const planActive = sid ? state.planTabActiveBySession[sid] ?? false : false;
    if ((!!activeFile && state.tabsFilePreviewPlacement !== "sidebar") || planActive) {
      return true;
    }
  }
  return false;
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

      const preferredScope = isEditorShortcutContext(e, state) ? "editor" : "session";
      const sorted =
        candidates.length === 1
          ? candidates
          : [...candidates].sort((a, b) => {
              const aOverride = overrides[a.id] ? 1 : 0;
              const bOverride = overrides[b.id] ? 1 : 0;
              if (aOverride !== bOverride) return bOverride - aOverride;
              const aScopeMatch = getCommandShortcutScope(a.id) === preferredScope ? 1 : 0;
              const bScopeMatch = getCommandShortcutScope(b.id) === preferredScope ? 1 : 0;
              return bScopeMatch - aScopeMatch;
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
