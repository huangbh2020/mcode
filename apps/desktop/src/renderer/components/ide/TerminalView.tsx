import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import type { ILinkProvider } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebglAddon } from "@xterm/addon-webgl";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { api } from "@renderer/lib/api.js";
import { cn } from "@renderer/lib/cn.js";
import { isWindows } from "@renderer/lib/platform.js";
import { extractDropPayload, terminalDropInsertText } from "@renderer/lib/terminalDrop.js";
import { createFileLinkProvider } from "@renderer/lib/terminalFileLinks.js";
import { createBusyDetector, screenIndicatesActivity, type BusyDetector } from "@renderer/lib/terminalBusy.js";
import { TerminalPathPick, type TerminalPathPickState } from "./TerminalPathPick.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { resolveTerminalTheme } from "@renderer/lib/terminalThemes.js";
import type { TerminalResolvePathResult } from "@contracts/ipc";
import type { ITheme } from "@xterm/xterm";

export type TerminalSessionStatus = "starting" | "running" | "exited" | "error";

export interface TerminalViewHandle {
  clear: () => void;
  focus: () => void;
  fit: () => void;
  scrollToBottom: () => void;
  restart: () => void;
  kill: () => void;
  getTerminalId: () => string | null;
  getStatus: () => TerminalSessionStatus;
  /** Serialize the current buffer INCLUDING scrollback (escape-preserving).
   *  Terminal sessions persist this via terminal.saveHistory so a restart
   *  can restore the view — see initialContent for the restore side. */
  serialize: () => string;
  /** Live terminal geometry (cols/rows) for snapshot callers — persisted
   *  alongside the content so a restart can replay size-faithfully. */
  getDimensions: () => { cols: number; rows: number } | null;
}

interface Props {
  /** Opaque UI session id (stable across PTY restarts). */
  sessionKey: string;
  projectPath: string;
  /** Optional working directory for the PTY (defaults to projectPath). */
  cwd?: string;
  /** Optional command injected into the shell after its first output chunk
   *  (main-side timing). Terminal sessions use it to auto-launch claude. */
  initCommand?: string;
  /** Pre-restored buffer content (a previous serialize() snapshot) written
   *  into the fresh terminal ONCE at creation, before any PTY output. The
   *  restored text is frozen history — a new PTY appends below it. */
  initialContent?: string;
  /** Capture geometry of `initialContent` — the serialize output carries
   *  wrap points + absolute cursor rows, so the replay MUST happen at the
   *  size it was captured at (the addon's documented contract); the deferred
   *  fit() afterwards reflows to the pane's real size. Absent (legacy
   *  snapshots) → the Terminal's default geometry, best-effort. */
  initialCols?: number;
  initialRows?: number;
  /** Dim separator line written after the restored block (localized by the
   *  terminal-session host) — marks the frozen-history / live-session
   *  boundary so the new shell/CLI UI always reads as starting BELOW it. */
  restoreSeparator?: string;
  /** File-tree drops insert as `@path` references (terminal sessions match
   *  the GUI composer's file-tag form; claude's input resolves absolute
   *  @-mentions). Default (bottom IDE terminal) inserts the bare path —
   *  there `@` would be a shell literal. Plain-text drops insert verbatim
   *  in both modes. */
  mentionFilesOnDrop?: boolean;
  /** Click-to-open file paths: when set (project root), paths printed in
   *  the output become links that open in the IDE editor (line/column
   *  suffixes honored). Also enables http(s) link clicking. */
  projectPathForLinks?: string;
  /** "Model processing" signal — true after the user submits (Enter) until
   *  the CLI's output stream goes quiet (see lib/terminalBusy.ts). The
   *  terminal-session host maps it onto the shared running-spinner state;
   *  absent = nobody listens. */
  onBusyChange?: (busy: boolean) => void;
  /** Shift+Enter / Ctrl+Enter insert a newline instead of submitting.
   *  Terminals cannot distinguish these chords from plain Enter at the byte
   *  level (both arrive as CR), so the CLI's TUI never sees the user's
   *  intent. When set, we intercept the chords in the custom key handler and
   *  write a bare LF instead — claude's TUI parses LF as "enter" = insert
   *  newline (empirically verified against claude 2.1.220; plain CR submits,
   *  LF/ESC+CR both insert). Terminal sessions only: a plain shell treats LF
   *  as a line ending, so the IDE terminal leaves this off. Enter presses
   *  during IME composition pass through untouched (they commit the IME). */
  newlineOnEnterChord?: boolean;
  /** When false the host is hidden (right-tab keep-alive) — skip fit spam. */
  active: boolean;
  /** `shell` is the executable the live PTY actually spawned (from the create
   *  result) — the terminal panel shows it and uses it to spot a tab that is
   *  still running the shell from before a settings change. */
  onStatusChange?: (status: TerminalSessionStatus, detail?: string, shell?: string) => void;
  onReady?: (handle: TerminalViewHandle) => void;
  className?: string;
}

/** Zinc/emerald mirrors of styles.css tokens — xterm needs explicit hex. */
function buildTheme(dark: boolean): ITheme {
  if (dark) {
    return {
      background: "#18181b", // surface zinc-900 (matches --surface)
      foreground: "#e7e8ec", // content (--content)
      cursor: "#10b981", // accent emerald-500
      cursorAccent: "#18181b",
      selectionBackground: "#2c2d33", // surface-hover
      selectionForeground: "#e7e8ec",
      black: "#18181b",
      red: "#f87171",
      green: "#34d399",
      yellow: "#fbbf24",
      blue: "#60a5fa",
      magenta: "#a78bfa",
      cyan: "#22d3ee",
      white: "#e4e4e7",
      brightBlack: "#52525b",
      brightRed: "#fca5a5",
      brightGreen: "#6ee7b7",
      brightYellow: "#fcd34d",
      brightBlue: "#93c5fd",
      brightMagenta: "#c4b5fd",
      brightCyan: "#67e8f9",
      brightWhite: "#fafafa",
    };
  }
  return {
    background: "#ffffff", // surface white
    foreground: "#18181b", // content zinc-900
    cursor: "#059669", // accent emerald-600
    cursorAccent: "#ffffff",
    selectionBackground: "#d4d4d8",
    selectionForeground: "#18181b",
    black: "#18181b",
    red: "#dc2626",
    green: "#059669",
    yellow: "#d97706",
    blue: "#2563eb",
    magenta: "#7c3aed",
    cyan: "#0891b2",
    // `white` / `brightWhite` are ANSI 37 / 97. On a white background they must
    // be *dark* desaturated greys, not the zinc-200/near-white they used to be:
    // at #e4e4e7 / #fafafa they sat at 1.27:1 / 1.04:1 against #ffffff — white
    // on white. That is not cosmetic. PSReadLine paints the argument text of the
    // command you are typing with 37, and its history prediction (the greyed-out
    // completion ghost) with 97 + dim, which xterm renders as
    // `multiplyOpacity(fg, .5)` — i.e. rgba(250,250,250,.5) on white, ~1.02:1,
    // completely invisible. That is why predictive history completion looked
    // "missing" in the light theme: the shell was emitting it the whole time.
    white: "#52525b", // zinc-600
    brightBlack: "#71717a",
    brightRed: "#ef4444",
    brightGreen: "#10b981",
    brightYellow: "#f59e0b",
    brightBlue: "#3b82f6",
    brightMagenta: "#8b5cf6",
    brightCyan: "#06b6d4",
    brightWhite: "#3f3f46", // zinc-700
  };
}

function useIsDark(): boolean {
  const [dark, setDark] = useState(() =>
    typeof document !== "undefined"
      ? document.documentElement.classList.contains("dark")
      : true,
  );
  useEffect(() => {
    const el = document.documentElement;
    let timer: number | undefined;
    const observer = new MutationObserver(() => {
      const isDark = el.classList.contains("dark");
      // Defer ~150ms so the swap lands as the CSS theme transition finishes
      // (xterm's canvas can't fade, but it shouldn't hard-cut mid-fade either).
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setDark(isDark), 150);
    });
    observer.observe(el, { attributes: true, attributeFilter: ["class"] });
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, []);
  return dark;
}

/**
 * One xterm instance bound to one main-side PTY.
 *
 * Lifecycle:
 *  - Mount → create Terminal + FitAddon, spawn PTY via api.terminal.create
 *  - Stay mounted across right-tab switches (parent keep-alive); `active`
 *    only controls fit/focus
 *  - Unmount or explicit kill → api.terminal.kill + xterm.dispose
 *  - Shell exit → status "exited"; restart() spawns a fresh PTY into the
 *    same xterm (buffer cleared)
 */
export function TerminalView({
  sessionKey,
  projectPath,
  cwd,
  initCommand,
  initialContent,
  initialCols,
  initialRows,
  restoreSeparator,
  mentionFilesOnDrop,
  projectPathForLinks,
  onBusyChange,
  newlineOnEnterChord,
  active,
  onStatusChange,
  onReady,
  className,
}: Props) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const serializeRef = useRef<SerializeAddon | null>(null);
  const busyRef = useRef<BusyDetector | null>(null);
  const terminalIdRef = useRef<string | null>(null);
  const statusRef = useRef<TerminalSessionStatus>("starting");
  const disposedRef = useRef(false);
  // Serialized FIFO write queue: never drop concurrent onData chunks (e.g. IME
  // commit bursts, rapid keystrokes, or terminal DSR responses racing input)
  // while an IPC write is in flight.
  const writeQueueRef = useRef<string[]>([]);
  const writingRef = useRef(false);
  // Last geometry actually pushed to the PTY — avoids redundant ConPTY resizes
  // (which trigger PSReadLine redraws and can scramble the active cursor line).
  const lastPtySizeRef = useRef<{ cols: number; rows: number } | null>(null);
  // Tracks whether the terminal is in an initial restore / restart state
  // and needs its viewport positioned at the bottom. Cleared once the viewport
  // settles at the bottom or if the user actively scrolls up to inspect history.
  const pendingScrollBottomRef = useRef(Boolean(initialContent));
  // Locale-fresh translator: the kill handler below is bound once per
  // sessionKey, so a locale switch mid-session must still translate its
  // status detail. Updated every render, read inside long-lived callbacks.
  const { t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  // Same freshness trick for the newline-chord flag: handleKeyEvent is bound
  // once per sessionKey (attachCustomKeyEventHandler in the create effect),
  // so the prop is mirrored into a ref the callback can read live.
  const newlineChordRef = useRef(newlineOnEnterChord === true);
  newlineChordRef.current = newlineOnEnterChord === true;
  // Bumps to force a fresh PTY spawn while keeping the same xterm instance.
  const [spawnGen, setSpawnGen] = useState(0);
  const dark = useIsDark();
  // Right-panel base font size drives the xterm fontSize (kept in sync with
  // the --right-panel-font-size CSS var used by the files/git tabs). Read
  // here so the Terminal constructor picks up the user's preference and the
  // effect below keeps a live instance in sync on change.
  const rightPanelFontSize = useSessionStore((s) => s.rightPanelFontSize);
  const openFileInIde = useSessionStore((s) => s.openFileInIde);

  const setStatus = (s: TerminalSessionStatus, detail?: string, shell?: string) => {
    statusRef.current = s;
    onStatusChange?.(s, detail, shell);
  };

  // Tracks whether the user has an active text selection in the terminal, so
  // we can decide whether a right-click (or Cmd/Ctrl+C) copies the selection
  // or falls through to the shell (SIGINT).
  const [hasSelection, setHasSelection] = useState(false);

  // Ambiguous bare filename clicked → the resolver refused to guess and
  // returned the same-name match list; this state opens the pick panel at
  // the click point (see TerminalPathPick). Lives at component level because
  // the link provider below is bound once per sessionKey.
  const [pathPick, setPathPick] = useState<TerminalPathPickState | null>(null);

  // Copy the current xterm selection to the clipboard. No-ops when nothing is
  // selected — the menu item is disabled in that case, but the keyboard path
  // (Ctrl+Shift+C) shares this handler and may be hit with no selection.
  const copySelection = useCallback(async () => {
    const term = termRef.current;
    if (!term) return;
    const text = term.getSelection();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      // Match VS Code: copying clears the selection so the user sees feedback.
      term.clearSelection();
    } catch {
      // clipboard may be unavailable (sandbox); silently no-op so the
      // terminal keeps working. Matches the rest of the app's clipboard usage.
    }
  }, []);

  const flushWriteQueue = useCallback(() => {
    if (writingRef.current) return;
    const id = terminalIdRef.current;
    if (!id || statusRef.current !== "running") {
      writeQueueRef.current.length = 0;
      return;
    }
    if (writeQueueRef.current.length === 0) return;
    const data = writeQueueRef.current.join("");
    writeQueueRef.current.length = 0;
    writingRef.current = true;
    void api.terminal
      .write({ terminalId: id, data })
      .catch(() => {
        /* ignore — exited races */
      })
      .finally(() => {
        writingRef.current = false;
        if (writeQueueRef.current.length > 0 && !disposedRef.current) {
          flushWriteQueue();
        }
      });
  }, []);

  const enqueueWrite = useCallback(
    (data: string) => {
      if (!data) return;
      const id = terminalIdRef.current;
      if (!id || statusRef.current !== "running") return;
      writeQueueRef.current.push(data);
      flushWriteQueue();
    },
    [flushWriteQueue],
  );

  const syncPtyResize = useCallback((term: Terminal) => {
    const id = terminalIdRef.current;
    if (!id || term.cols <= 1 || term.rows <= 1) return;
    const prev = lastPtySizeRef.current;
    if (prev && prev.cols === term.cols && prev.rows === term.rows) return;
    lastPtySizeRef.current = { cols: term.cols, rows: term.rows };
    void api.terminal.resize({
      terminalId: id,
      cols: term.cols,
      rows: term.rows,
    });
  }, []);

  // Read the clipboard and write it into the active PTY. Mirrors the
  // `runCommand` line-ending normalization in TerminalPanel: shells commit on
  // "\r" (not "\n"), so bare "\n" from a pasted multi-line block would confuse
  // PSReadLine/readline and run lines out of order. We normalize every
  // newline to "\r" first. Silently no-ops when no PTY is running.
  const pasteFromClipboard = useCallback(async () => {
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      // clipboard read may be blocked; nothing we can do.
      return;
    }
    if (!text) return;
    enqueueWrite(text.replace(/\r\n|\n|\r/g, "\r"));
  }, [enqueueWrite]);

  // Intercept copy/paste chords; everything else passes through to xterm so
  // the shell still receives Ctrl+C (SIGINT), Ctrl+D (EOF), Ctrl+L (clear),
  // etc. Return false to signal "handled, don't send to PTY".
  const handleKeyEvent = useCallback(
    (event: KeyboardEvent): boolean => {
      const term = termRef.current;
      if (!term) return true;

      // Newline chords (terminal sessions): Shift+Enter / Ctrl+Enter would
      // otherwise send the same CR as plain Enter (submit). Write LF — the
      // TUI's "insert newline" key — directly to the PTY instead. IME
      // composition Enter (isComposing / keyCode 229) must pass through: it
      // commits the IME, and hijacking keys mid-composition breaks input.
      // Cmd/Cmd-like (meta) Enter chords are left alone — macOS apps
      // conventionally reserve those, never for newline.
      // NOTE: xterm invokes this handler for keydown AND keyup AND keypress —
      // write only on keydown, but block all three (a pass-through keypress
      // would emit the CR we are trying to suppress).
      if (
        newlineChordRef.current &&
        event.key === "Enter" &&
        (event.shiftKey || event.ctrlKey) &&
        !event.metaKey &&
        !event.altKey &&
        !event.isComposing &&
        event.keyCode !== 229
      ) {
        if (event.type === "keydown") {
          enqueueWrite("\n");
        }
        return false;
      }

      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return true;

      // macOS: Cmd+C copies when there's a selection (otherwise it should
      // type "c" into the shell). Win/Linux use Ctrl+Shift+C to avoid
      // clobbering Ctrl+C (SIGINT).
      const isCopy =
        (event.metaKey && !event.ctrlKey && event.key.toLowerCase() === "c" && term.hasSelection()) ||
        (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "c");
      if (isCopy) {
        if (event.type === "keydown") {
          void copySelection();
        }
        return false;
      }

      // Paste: Cmd+V (macOS) / Ctrl+Shift+V (Win/Linux).
      const isPaste =
        (event.metaKey && !event.ctrlKey && event.key.toLowerCase() === "v") ||
        (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "v");
      if (isPaste) {
        if (event.type === "keydown") {
          void pasteFromClipboard();
        }
        return false;
      }

      return true;
    },
    [copySelection, enqueueWrite, pasteFromClipboard],
  );

  // Right-click = copy if there's a selection, otherwise paste. Mirrors
  // Windows Terminal / iTerm2: one right-click gesture does the obvious thing,
  // no menu needed. We intercept 'contextmenu' in the CAPTURE phase on the
  // wrapper so we run BEFORE xterm's own bubble-phase 'contextmenu' listener
  // (which would otherwise move its hidden textarea under the cursor and let
  // the browser show the native menu). preventDefault + stopImmediatePropagation
  // keep xterm's rightClickHandler from running at all.
  //
  // hasSelectionRef mirrors the hasSelection state so this native listener
  // (registered once) always reads the current selection without re-binding.
  const hasSelectionRef = useRef(false);
  useEffect(() => {
    hasSelectionRef.current = hasSelection;
  }, [hasSelection]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (hasSelectionRef.current) {
        void copySelection();
      } else {
        void pasteFromClipboard();
      }
    };
    wrapper.addEventListener("contextmenu", onContextMenu, true);
    return () => wrapper.removeEventListener("contextmenu", onContextMenu, true);
  }, [copySelection, pasteFromClipboard]);

  // Create xterm once per sessionKey.
  useEffect(() => {
    disposedRef.current = false;
    const host = hostRef.current;
    if (!host) return;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: "bar",
      fontSize: rightPanelFontSize,
      // Bundled JetBrains Mono Variable heads the stack (same face as the
      // rest of the app's `font-mono` surfaces - see tailwind.config.js) so
      // the terminal matches code blocks/diffs. Cascadia Mono follows it:
      // JetBrains Mono lacks the Block Elements / decorative glyphs TUIs
      // draw their banners with (▐▛██▀ ✽ ✻ …), and browser font-fallback
      // advances at a different width than the terminal's strict cell grid,
      // which showed as misaligned banner art. Cascadia (ships with
      // Windows/Windows Terminal) carries the full set and only receives
      // the glyphs JetBrains Mono is missing.
      fontFamily:
        '"JetBrains Mono Variable", "Cascadia Mono", "Cascadia Code", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      lineHeight: 1.2,
      scrollback: 5000,
      rescaleOverlappingGlyphs: true,
      theme: resolveTerminalTheme(
        useSessionStore.getState().terminalTheme,
        document.documentElement.classList.contains("dark"),
        buildTheme,
      ),
      allowProposedApi: false,
      // TerminalManager spawns Windows PTYs via node-pty's bundled conpty.dll
      // (1.23+, equivalent to Win11 >= 21376). Without `windowsPty`, xterm
      // assumes Unix PTY semantics and pulls scrollback lines back into the
      // viewport whenever `rows` grows — shifting the prompt down while ConPTY
      // keeps its cursor at the old row and appends blank rows at the bottom,
      // leaving PowerShell/PSReadLine typing rows ABOVE the rendered prompt.
      ...(isWindows
        ? { windowsPty: { backend: "conpty" as const, buildNumber: 22621 } }
        : {}),
      // Restore geometry — see the props doc: replaying a snapshot at the
      // wrong width wraps lines differently than capture, which shifts the
      // snapshot's absolute cursor rows into earlier content (the restored
      // input line then overlaps the transcript). Size-faithful first, fit
      // (reflow) after.
      ...(initialCols && initialRows
        ? { cols: initialCols, rows: initialRows }
        : {}),
    });
    const fit = new FitAddon();
    const serialize = new SerializeAddon();
    term.loadAddon(fit);
    term.loadAddon(serialize);
    term.open(host);
    // WebGL renderer: crisper glyphs and much better throughput for
    // spinner-heavy TUI redraws than the DOM renderer, with more robust
    // fallback-glyph handling. Strictly best-effort — headless/GPU-less
    // contexts throw here, and a mid-session GPU context loss falls back to
    // the DOM renderer by disposing the addon (xterm's documented degrade
    // path), so both failures are silent by design.
    let webgl: WebglAddon | null = null;
    try {
      webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        webgl?.dispose();
        webgl = null;
      });
      term.loadAddon(webgl);
    } catch {
      webgl = null;
    }

    // Clickable output: http(s) links (WebLinksAddon), plus file paths —
    // resolved against the project root via the main-side RPC (the renderer
    // cannot stat), opened in the IDE editor honoring :line:column
    // suffixes. The path provider's contract is sync but existence is async:
    // a module-level cache is pre-warmed on each scan (fire-and-forget), so
    // the first hover may miss and the NEXT pointer move sees the link —
    // xterm re-queries the line on every pointer move, making this
    // imperceptible. Actuation always re-resolves, so a click never no-ops.
    term.loadAddon(new WebLinksAddon());
    if (projectPathForLinks) {
      const root = projectPathForLinks;
      const pathCache = new Map<string, { path: string; line?: number; column?: number }>();
      const candCache = new Map<string, string[]>();
      const inflight = new Map<string, Promise<TerminalResolvePathResult>>();
      const resolvePath = async (path: string): Promise<TerminalResolvePathResult> => {
        // Dedupe concurrent lookups of the same candidate (a compiler error
        // block repeats the same path dozens of times).
        let p = inflight.get(path);
        if (!p) {
          p = api.terminal.resolvePath({ projectPath: root, path });
          inflight.set(path, p);
          if (inflight.size > 200) {
            const first = inflight.keys().next().value;
            if (first) inflight.delete(first);
          }
        }
        return p;
      };
      const provider: ILinkProvider = createFileLinkProvider(
        term,
        (target) => {
          void resolvePath(target.path).then((r) => {
            if (r.path) {
              pathCache.set(target.path, { path: r.path, line: target.line, column: target.column });
            } else if (r.candidates.length > 0) {
              candCache.set(target.path, r.candidates);
            }
          });
          return pathCache.has(target.path) || candCache.has(target.path);
        },
        (target, evt) => {
          void resolvePath(target.path).then((r) => {
            if (r.path) {
              openFileInIde(r.path, { line: target.line, column: target.column });
              return;
            }
            // Ambiguous bare name: the main side refuses to guess — ask the
            // user which match to open instead of dead-clicking.
            if (r.candidates.length > 0) {
              setPathPick({
                x: evt.clientX,
                y: evt.clientY,
                printed: target.path,
                candidates: r.candidates,
              });
            }
          });
        },
      );
      term.registerLinkProvider(provider);
    }
    // Restored history (terminal sessions): replay the previous snapshot
    // into the fresh buffer BEFORE any PTY output lands, at the capture
    // geometry (constructor cols/rows above), then seal the block with a
    // dim separator + fresh line — the new shell/CLI UI always starts
    // BELOW the frozen history instead of overlapping it.
    if (initialContent) {
      try {
        term.write(initialContent);
        if (restoreSeparator) {
          term.write(`\r\n\x1b[90m──── ${restoreSeparator} ────\x1b[0m`);
        }
        term.write("\r\n", () => {
          if (pendingScrollBottomRef.current) {
            try {
              term.scrollToBottom();
            } catch {
              /* ignore */
            }
          }
        });
      } catch {
        /* a malformed snapshot must not break the terminal */
      }
    }
    // Defer first fit until layout has real size.
    requestAnimationFrame(() => {
      if (disposedRef.current || host.offsetWidth < 24 || host.offsetHeight < 24) return;
      try {
        fit.fit();
        syncPtyResize(term);
        if (pendingScrollBottomRef.current) {
          term.scrollToBottom();
        }
      } catch {
        /* host may be display:none */
      }
    });

    termRef.current = term;
    fitRef.current = fit;
    serializeRef.current = serialize;

    // "Model processing" detector: arms on Enter, sustains on output, ends
    // on quiet (see lib/terminalBusy.ts). Lives per sessionKey; the spawn
    // effect's data subscription feeds it via the ref. Each tick also scans
    // the bottom viewport rows for the CLI's live-work chrome ("esc to
    // interrupt" while a turn runs, "Running command…" on foreground
    // commands, "N task(s)" in the footer) — a quiet output stream must not
    // drop the spinner while the chrome still shows work in flight.
    busyRef.current = onBusyChange ? createBusyDetector(onBusyChange) : null;
    const scanViewportForActivity = (): boolean => {
      try {
        const buf = term.buffer.active;
        const lines: string[] = [];
        // The live chrome (spinner hint / footer) sits at the bottom of the
        // viewport; `length` counts viewport rows, and the cursor typically
        // rests on the last one — six rows cover the hint block.
        for (let i = Math.max(0, buf.length - 6); i < buf.length; i++) {
          if (i < buf.viewportY) continue; // scrolled-back history: stale
          const line = buf.getLine(i);
          if (line) lines.push(line.translateToString(true));
        }
        return screenIndicatesActivity(lines);
      } catch {
        return false;
      }
    };
    let busyTimer = 0;
    if (busyRef.current) {
      busyTimer = window.setInterval(() => {
        const b = busyRef.current;
        if (!b) return;
        const now = Date.now();
        b.sustain(scanViewportForActivity(), now);
        b.tick(now);
      }, 500);
    }

    let onDataSeq = 0;
    const dataDisp = term.onData((data) => {
      onDataSeq++;
      // User submission arms the busy detector (Enter only).
      busyRef.current?.userInput(data, Date.now());
      enqueueWrite(data);
    });

    // Windows Chinese IME Shift-commit recovery:
    // When composing Pinyin in Windows IMEs (MS Pinyin / Sogou / WeChat IME)
    // and pressing Shift to commit the raw ASCII Pinyin while toggling to
    // English mode, Chromium fires keydown(Shift) -> compositionend ->
    // input(inputType="insertText", composed=true) before keyup. xterm.js 6's
    // _inputEvent drops it because `(!e.composed || !this._keyDownSeen)` is
    // false, and CompositionHelper._finalizeComposition can also yield "" if
    // the textarea value shifted. Watch the composition lifecycle on xterm's
    // helper textarea and emit the committed text ONLY when xterm itself
    // emitted nothing (onDataSeq unchanged) after its setTimeout(0) turn.
    const ta = term.textarea;
    let imeComposing = false;
    let imeEndedAt = 0;
    let imeSeqAtEnd = 0;
    let imeValAtStart = "";
    let imeFallbackTimer = 0;
    const clearImeFallback = () => {
      if (imeFallbackTimer) {
        window.clearTimeout(imeFallbackTimer);
        imeFallbackTimer = 0;
      }
    };
    const scheduleImeRecovery = (candidate: string, seqBaseline: number) => {
      clearImeFallback();
      imeFallbackTimer = window.setTimeout(() => {
        imeFallbackTimer = 0;
        if (disposedRef.current || imeComposing) return;
        if (onDataSeq !== seqBaseline) return;
        let text = candidate;
        if (!text && ta && ta.value.startsWith(imeValAtStart) && ta.value.length > imeValAtStart.length) {
          text = ta.value.slice(imeValAtStart.length);
        }
        if (!text) return;
        onDataSeq++;
        busyRef.current?.userInput(text, Date.now());
        enqueueWrite(text);
        if (ta) ta.value = "";
      }, 20);
    };
    const onCompStart = () => {
      clearImeFallback();
      imeComposing = true;
      imeEndedAt = 0;
      imeValAtStart = ta?.value ?? "";
    };
    const onCompEnd = (e: CompositionEvent) => {
      imeComposing = false;
      imeEndedAt = performance.now();
      imeSeqAtEnd = onDataSeq;
      scheduleImeRecovery(e.data ?? "", imeSeqAtEnd);
    };
    const onTaInput = (ev: Event) => {
      const ie = ev as InputEvent;
      if (
        ie.inputType === "insertText" &&
        typeof ie.data === "string" &&
        ie.data.length > 0 &&
        !imeComposing &&
        imeEndedAt > 0 &&
        performance.now() - imeEndedAt < 120
      ) {
        imeEndedAt = 0;
        scheduleImeRecovery(ie.data, imeSeqAtEnd);
      }
    };
    if (ta) {
      ta.addEventListener("compositionstart", onCompStart);
      ta.addEventListener("compositionend", onCompEnd);
      ta.addEventListener("input", onTaInput);
    }

    // Keep `hasSelection` in sync so the right-click menu can toggle the
    // "复制" item's disabled state. Cleared on copy (clearSelection) and on
    // buffer resets (clear/restart) — xterm fires the change in both cases.
    const selDisp = term.onSelectionChange(() => {
      setHasSelection(term.hasSelection());
    });

    // If the user scrolls up to inspect history, cancel any pending auto-scroll
    // so we never fight manual scroll actions.
    const scrollDisp = term.onScroll(() => {
      if (term.buffer.active.viewportY < term.buffer.active.baseY) {
        pendingScrollBottomRef.current = false;
      }
    });

    // Route copy/paste chords through our handlers (see handleKeyEvent) and
    // pass everything else through to the PTY so Ctrl+C etc. still work.
    term.attachCustomKeyEventHandler(handleKeyEvent);

    const handle: TerminalViewHandle = {
      clear: () => term.clear(),
      focus: () => term.focus(),
      fit: () => {
        const host = hostRef.current;
        if (!host || host.offsetWidth < 24 || host.offsetHeight < 24) return;
        try {
          fit.fit();
          syncPtyResize(term);
        } catch {
          /* ignore */
        }
      },
      scrollToBottom: () => {
        try {
          term.scrollToBottom();
        } catch {
          /* ignore */
        }
      },
      restart: () => {
        pendingScrollBottomRef.current = true;
        writeQueueRef.current.length = 0;
        lastPtySizeRef.current = null;
        try {
          term.scrollToBottom();
        } catch {
          /* ignore */
        }
        setSpawnGen((g) => g + 1);
      },
      kill: () => {
        writeQueueRef.current.length = 0;
        lastPtySizeRef.current = null;
        const id = terminalIdRef.current;
        if (id) {
          terminalIdRef.current = null;
          void api.terminal.kill({ terminalId: id });
        }
        setStatus("exited", tRef.current("ide.term.killed"));
      },
      getTerminalId: () => terminalIdRef.current,
      getStatus: () => statusRef.current,
      serialize: () => {
        try {
          // No options = full scrollback + cursor (the addon's default).
          return serializeRef.current?.serialize() ?? "";
        } catch {
          return "";
        }
      },
      getDimensions: () => {
        const term = termRef.current;
        return term && term.cols > 1 && term.rows > 1
          ? { cols: term.cols, rows: term.rows }
          : null;
      },
    };
    onReady?.(handle);

    return () => {
      disposedRef.current = true;
      clearImeFallback();
      if (ta) {
        ta.removeEventListener("compositionstart", onCompStart);
        ta.removeEventListener("compositionend", onCompEnd);
        ta.removeEventListener("input", onTaInput);
      }
      writeQueueRef.current.length = 0;
      lastPtySizeRef.current = null;
      dataDisp.dispose();
      selDisp.dispose();
      scrollDisp.dispose();
      if (busyTimer) window.clearInterval(busyTimer);
      busyRef.current?.reset();
      busyRef.current = null;
      const id = terminalIdRef.current;
      terminalIdRef.current = null;
      if (id) {
        void api.terminal.kill({ terminalId: id });
      }
      try {
        fit.dispose();
      } catch {
        /* ignore */
      }
      try {
        term.dispose();
      } catch {
        /* ignore */
      }
      termRef.current = null;
      fitRef.current = null;
      serializeRef.current = null;
    };
    // sessionKey identity — remount only when the UI session is new.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  // Keep the live xterm fontSize in sync with the right-panel setting
  // (the constructor above only applies it at creation time). xterm supports
  // updating fontSize at runtime + a refit to recompute cols/rows, so we
  // avoid tearing down the instance on every slider drag.
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    const host = hostRef.current;
    if (!term || !fit) return;
    term.options.fontSize = rightPanelFontSize;
    if (!host || host.offsetWidth < 24 || host.offsetHeight < 24) return;
    try {
      fit.fit();
      syncPtyResize(term);
    } catch {
      /* host may be display:none while the tab is hidden */
    }
  }, [rightPanelFontSize, syncPtyResize]);

  // Spawn / re-spawn PTY whenever spawnGen changes (initial + restart).
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;

    let cancelled = false;
    setStatus("starting");

    // Kill previous PTY if any (restart path).
    const prevId = terminalIdRef.current;
    terminalIdRef.current = null;
    lastPtySizeRef.current = null;
    writeQueueRef.current.length = 0;
    if (prevId) {
      void api.terminal.kill({ terminalId: prevId });
    }

    const unsubData = api.on.terminalData((msg) => {
      if (cancelled || disposedRef.current) return;
      if (msg.terminalId !== terminalIdRef.current) return;
      busyRef.current?.output(msg.data, Date.now());
      term.write(msg.data, () => {
        if (pendingScrollBottomRef.current) {
          try {
            term.scrollToBottom();
          } catch {
            /* ignore */
          }
          pendingScrollBottomRef.current = false;
        }
      });
    });
    const unsubExit = api.on.terminalExit((msg) => {
      if (cancelled || disposedRef.current) return;
      if (msg.terminalId !== terminalIdRef.current) return;
      busyRef.current?.reset();
      terminalIdRef.current = null;
      lastPtySizeRef.current = null;
      writeQueueRef.current.length = 0;
      const code = msg.exitCode;
      setStatus(
        "exited",
        code === null
          ? tRef.current("ide.term.processEnded")
          : tRef.current("ide.term.processExited", { code }),
      );
      term.writeln("");
      term.writeln(
        `\r\n\x1b[90m[${tRef.current("ide.term.processExitedLabel", {
          code: code === null ? "" : ` code=${code}`,
        })}] ${tRef.current("ide.term.restartHint")}\x1b[0m`,
      );
    });

    const boot = async () => {
      try {
        // Ensure we have dimensions before spawn so the shell starts at the
        // right size (avoids a garbled first prompt).
        const host = hostRef.current;
        if (host && host.offsetWidth >= 24 && host.offsetHeight >= 24) {
          try {
            fit.fit();
          } catch {
            /* host may be hidden */
          }
        }
        const cols = Math.max(term.cols || 80, 2);
        const rows = Math.max(term.rows || 24, 2);
        const result = await api.terminal.create({
          projectPath,
          ...(cwd ? { cwd } : {}),
          ...(initCommand ? { initCommand } : {}),
          cols,
          rows,
        });
        if (cancelled || disposedRef.current) {
          if (result.ok) void api.terminal.kill({ terminalId: result.terminalId });
          return;
        }
        if (!result.ok) {
          setStatus("error", result.error);
          term.writeln(`\r\n\x1b[31m[${tRef.current("ide.term.startFailed")}] ${result.error}\x1b[0m`);
          return;
        }
        terminalIdRef.current = result.terminalId;
        lastPtySizeRef.current = { cols, rows };
        setStatus("running", undefined, result.shell);
        // Sync size once more after create (layout may have settled).
        if (host && host.offsetWidth >= 24 && host.offsetHeight >= 24) {
          try {
            fit.fit();
            syncPtyResize(term);
          } catch {
            /* ignore */
          }
        }
        if (pendingScrollBottomRef.current) {
          try {
            term.scrollToBottom();
          } catch {
            /* ignore */
          }
        }
        if (active) term.focus();
      } catch (err) {
        if (cancelled || disposedRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setStatus("error", msg);
        term.writeln(`\r\n\x1b[31m[${tRef.current("ide.term.startFailed")}] ${msg}\x1b[0m`);
      }
    };
    void boot();

    return () => {
      cancelled = true;
      unsubData();
      unsubExit();
    };
    // projectPath + spawnGen drive re-spawn; active only affects focus above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, projectPath, spawnGen]);

  // Theme updates (app light/dark + plugin terminal theme selection).
  const terminalThemeId = useSessionStore((s) => s.terminalTheme);
  const pluginAppsRevision = useSessionStore((s) => s.pluginAppsRevision);
  useEffect(() => {
    if (termRef.current?.options) {
      termRef.current.options.theme = resolveTerminalTheme(terminalThemeId, dark, buildTheme);
    }
  }, [dark, terminalThemeId, pluginAppsRevision]);

  // ResizeObserver + active visibility → atomic fit + pty.resize.
  //
  // CRITICAL INVARIANT (especially on Windows ConPTY): `fit.fit()` and
  // `syncPtyResize(term)` MUST stay paired 1-to-1. Running `fit.fit()` eagerly
  // on intermediate CSS-transition frames while debouncing `pty.resize()`
  // separately lets xterm experience shrink→grow (pushing lines to scrollback
  // and shifting `cursorY`) while ConPTY never saw the shrink — permanently
  // desyncing PowerShell/PSReadLine's cursor row from the rendered prompt.
  // Debouncing BOTH together (80ms) bridges 60fps CSS width/height transitions
  // and commits the final geometry once.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let focusRaf = 0;
    let resizeTimer = 0;

    const commitFit = () => {
      resizeTimer = 0;
      // Hidden hosts (display:none keep-alive) or collapsed-transition frames
      // measure <24px — fitting then would collapse the PTY to 1 row and
      // scramble ConPTY cursor/prompt layout, so skip. Visible but INACTIVE
      // hosts (a split-view pane that lost focus) are measurable and DO need
      // the fit: `active` alone can't distinguish the two, so the box decides.
      if (disposedRef.current || host.offsetWidth < 24 || host.offsetHeight < 24) return;
      const term = termRef.current;
      const fit = fitRef.current;
      if (!term || !fit) return;
      try {
        const proposed = fit.proposeDimensions();
        if (!proposed || proposed.cols <= 1 || proposed.rows <= 1) return;
        if (proposed.cols === term.cols && proposed.rows === term.rows) {
          syncPtyResize(term);
          return;
        }
        // Check if user was already at the bottom before resize reflow.
        const wasAtBottom =
          term.buffer.active.viewportY >= term.buffer.active.baseY;
        fit.fit();
        syncPtyResize(term);
        if (wasAtBottom || pendingScrollBottomRef.current) {
          term.scrollToBottom();
        }
      } catch {
        /* ignore */
      }
    };

    const scheduleFit = () => {
      if (resizeTimer) {
        window.clearTimeout(resizeTimer);
      }
      resizeTimer = window.setTimeout(commitFit, 80);
    };

    const ro = new ResizeObserver(() => {
      if (host.offsetWidth < 24 || host.offsetHeight < 24) return;
      scheduleFit();
    });
    ro.observe(host);

    // When becoming active again, keep focus immediate without forcing a
    // mid-transition resize: if geometry is unchanged, only repaint + sync;
    // if it changed while hidden (or an ancestor is mid-transition), let the
    // debounced commitFit settle it cleanly.
    if (active) {
      focusRaf = requestAnimationFrame(() => {
        focusRaf = 0;
        const term = termRef.current;
        const fit = fitRef.current;
        if (!term || !fit || disposedRef.current) return;
        if (host.offsetWidth >= 24 && host.offsetHeight >= 24) {
          try {
            const proposed = fit.proposeDimensions();
            if (
              proposed &&
              proposed.cols === term.cols &&
              proposed.rows === term.rows
            ) {
              syncPtyResize(term);
              if (term.rows > 0) {
                term.refresh(0, term.rows - 1);
              }
            } else {
              scheduleFit();
            }
          } catch {
            /* ignore */
          }
        }
        if (pendingScrollBottomRef.current) {
          try {
            term.scrollToBottom();
          } catch {
            /* ignore */
          }
        }
        term.focus();
      });
    }

    return () => {
      if (focusRaf) cancelAnimationFrame(focusRaf);
      if (resizeTimer) window.clearTimeout(resizeTimer);
      ro.disconnect();
    };
  }, [active, sessionKey, syncPtyResize]);

  return (
    <>
      {/* Outer wrapper owns padding, sketch border (`data-terminal-session`),
      drag-and-drop, and capture-phase right-click copy/paste. The inner
      `hostRef` stays a pure borderless/paddingless content box so xterm's
      FitAddon (`getComputedStyle(parentElement).height`) never over-counts
      rows and clips the bottom cursor line. */}
      <div
        ref={wrapperRef}
        className={cn("flex h-full min-h-0 w-full flex-col overflow-hidden", className)}
        data-terminal-session={sessionKey}
        // Exempt from mouse gestures: the terminal's right-click IS its
        // copy/paste interaction and must never be swallowed by a stroke.
        data-gesture-exclude=""
        // Drop target: file-tree drags (and plain text) type straight into the
        // PTY — claude's input box in terminal sessions, the shell prompt in
        // the IDE terminal. preventDefault on dragover is what makes the drop
        // legal at all.
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(e) => {
          e.preventDefault();
          const payload = extractDropPayload(e.dataTransfer);
          if (!payload) return;
          const insert =
            payload.kind === "file"
              ? terminalDropInsertText([payload.value], mentionFilesOnDrop === true)
              : `${payload.value} `;
          if (!insert) return;
          enqueueWrite(insert);
          termRef.current?.focus();
        }}
        // xterm needs a non-zero box; parent supplies flex-1 min-h-0.
        style={{ padding: "4px 6px 6px" }}
      >
        <div ref={hostRef} className="min-h-0 flex-1 overflow-hidden" />
      </div>
      {pathPick && projectPathForLinks && (
        <TerminalPathPick
          pick={pathPick}
          root={projectPathForLinks}
          onPick={(abs) => {
            setPathPick(null);
            openFileInIde(abs);
          }}
          onClose={() => setPathPick(null)}
        />
      )}
    </>
  );
}
