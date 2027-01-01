import { useState, type ReactNode } from "react";
import { cn } from "@renderer/lib/cn.js";
import { Divider } from "./Divider.js";


interface Props {
  left: ReactNode;
  center: ReactNode;
  right: ReactNode;
  leftOpen: boolean;
  rightOpen: boolean;
  /** Bottom-bar terminal node (keep-alive: always mounted). */
  bottomTerminal?: ReactNode;
  /** Whether the bottom terminal bar is expanded. When false the bar collapses
   *  to height 0 but stays mounted so PTYs survive — see App.tsx. */
  bottomTerminalOpen?: boolean;
  /** Draggable pane sizes (px) + incremental resize callbacks. Widths come
   *  from the store so they persist; the Divider reports a signed px delta on
   *  each mousemove and the store action clamps + debounces the DB write.
   *  Optional — SettingsPage reuses this shell without drag handles. */
  leftWidth?: number;
  rightWidth?: number;
  /** Right panel is maximized to fill the workspace below titlebar. */
  rightMaximized?: boolean;
  /** Wide-panel mode: the right panel's share as a percentage of the layout
   *  row. When set it overrides rightWidth — wide mode keeps the SAME
   *  RightPanel instance in this aside (no unmount/remount) and only
   *  re-shapes it; the onResize/onReset callbacks switch to the wide split's
   *  percentage-based handlers. */
  rightWidthPct?: number;
  /** Right-panel hover-peek drawer mode (mirror of the left aside's in
   *  App.tsx): when true and rightOpen=false, the aside renders as a fixed
   *  overlay parked at translate-x-full instead of display:none — still
   *  mounted (TerminalPanel keep-alive), summoned from the window's right
   *  edge. Left unset/false (settings page) keeps the classic hidden behavior. */
  rightPeekDrawer?: boolean;
  /** Whether the drawer's transform transition is armed (two frames after
   *  entering drawer mode — see the leftDrawerArmed effect in App.tsx; the
   *  same park-then-arm dance). */
  rightPeekArmed?: boolean;
  /** Whether the drawer is currently slid in over the workspace. */
  rightPeekOpen?: boolean;
  /** Grace-close wiring for the peeked drawer: re-entering cancels the
   *  pending dismissal, leaving schedules it (usePeekAutoClose in App.tsx). */
  onRightPeekMouseEnter?: () => void;
  onRightPeekMouseLeave?: () => void;
  /** Pull the main pane and docked right sidebar up by 1px so their top
   *  borders sit directly under the z-20 titlebar's bottom edge; the active
   *  attached tab then masks the 1px seam seamlessly without a separate
   *  titlebar hairline cutting across the top-left arc. */
  attachToTitlebar?: boolean;
  /** True when the leftmost tab is active and flush with the main pane's left
   *  edge — square off top-left so the tab's left border continues straight
   *  down into the pane. */
  flushTopLeft?: boolean;
  /** True when the left sidebar is collapsed so the main pane runs flush
   *  against the window's left edge (drops left border and left-edge arcs). */
  flushLeftEdge?: boolean;
  /** When true, the center slot renders its own rounded card(s) (e.g.
   *  side-by-side chat + editor cards separated by the 3px frame gap) instead
   *  of wrapping the whole center area in a single bordered card. */
  centerChromeless?: boolean;
  /** When true, the right slot renders its own rounded card(s) (e.g. panel
   *  content card + standalone vertical rail card separated by the 3px frame
   *  gap) instead of wrapping the whole right aside in a single bordered card. */
  rightChromeless?: boolean;
  bottomTerminalHeight?: number;
  /** Disable width CSS transition on the right panel (e.g. while the native
   *  browser WebContentsView is active so bounds never lag-jitter behind an
   *  animated DOM width). */
  disableRightTransition?: boolean;
  /** Called when the right-panel divider starts/ends dragging. */
  onRightDragChange?: (dragging: boolean) => void;
  onResizeLeft?: (deltaPx: number) => void;
  onResizeRight?: (deltaPx: number) => void;
  onResizeBottomTerminal?: (deltaPx: number) => void;
  onResetLeft?: () => void;
  onResetRight?: () => void;
  onResetBottomTerminal?: () => void;
}

/** Resizable three-pane shell: left | center | right, with a collapsible
 * bottom terminal bar inside the center pane.
 *
 * Each side pane and the bottom bar have a draggable Divider handle. The
 * widths/height are driven by store state (persisted); the Divider reports
 * an incremental px delta that the store action applies + clamps.
 *
 * Side panes unmount when closed (conditional render), so their dividers
 * render only when the pane is open. The bottom terminal uses keep-alive
 * (always mounted, height collapses to 0) — its divider renders only while
 * expanded.
 *
 * overflow-hidden is preserved on xterm ancestors (FitAddon breaks under a
 * scrolling ancestor) — do not change those to overflow-y-auto. */
export function ThreePaneLayout({
  left,
  center,
  right,
  leftOpen,
  rightOpen,
  bottomTerminal,
  bottomTerminalOpen = false,
  leftWidth,
  rightWidth,
  rightMaximized = false,
  rightWidthPct,
  rightPeekDrawer = false,
  rightPeekArmed,
  rightPeekOpen,
  onRightPeekMouseEnter,
  onRightPeekMouseLeave,
  attachToTitlebar = false,
  flushTopLeft = false,
  flushLeftEdge = false,
  centerChromeless = false,
  rightChromeless = false,
  bottomTerminalHeight,
  disableRightTransition = false,
  onRightDragChange,
  onResizeLeft,
  onResizeRight,
  onResizeBottomTerminal,
  onResetLeft,
  onResetRight,
  onResetBottomTerminal,
}: Props) {
  const [isDraggingRight, setIsDraggingRight] = useState(false);
  const [isDraggingBottom, setIsDraggingBottom] = useState(false);

  return (
    <>
      {/* Left sidebar — only used by the settings page since the workspace
         moved its full-height sidebar up to App.tsx. Square corners (no
         arcs). bg-surface-muted matches the settings overlay backdrop so the
         nav reads as one continuous block. Its hover/active states use the
         surface-hover family (see LeftBar.tsx), which is clearly visible on
         this muted base. */}
      {leftOpen && (
        <aside
          className="flex h-full shrink-0 flex-col overflow-hidden rounded-xl border border-edge bg-surface"
          style={{ width: leftWidth }}
        >
          <div className="min-h-0 flex-1 overflow-y-auto">{left}</div>
        </aside>
      )}
      {leftOpen && onResizeLeft && (
        <Divider
          orientation="vertical"
          hideLine
          className="z-20 -mx-[1.5px]"
          onResize={onResizeLeft}
          onDoubleClick={onResetLeft}
        />
      )}

      {/* Center pane — 2xl arcs on the LEFT edge only (top-left at the
         toolbar/sidebar junction, bottom-left at the track below): the muted
         frame shows through both notches against the pane's bg-surface, so
         the arcs read cleanly. overflow-hidden clips the CONTENT to the same
         rounded rect — without it, square children painted into the notches
         (e.g. the session-tabs strip's translucent bg-surface/40 + its
         border-b, or the bottom-terminal bar) read as a faint square corner
         behind the arc. Non-scrolling overflow-hidden is xterm-safe (see the
         note on the right sidebar).
         Stacks the center content above an optional bottom terminal bar. */}
      {/* Center column — stacks the main chat/editor card and (when open) the
          independent bottom-terminal card, separated by the same 3px frame gap
          as the sidebars. Both cards keep their own rounded-xl border so the
          center area never visually merges with the terminal. */}
      <div
        className={cn(
          "relative z-10 flex min-w-[600px] shrink-0 flex-1 flex-col",
          bottomTerminal && bottomTerminalOpen && "gap-[3px]",
          attachToTitlebar && "-mt-px",
          rightMaximized && "hidden",
        )}
      >
        <main
          className={cn(
            "relative flex min-h-0 flex-1 flex-col",
            !centerChromeless && "overflow-hidden rounded-xl border border-edge bg-surface",
          )}
        >
          <div className={cn("min-h-0 flex-1", !centerChromeless && "overflow-hidden")}>{center}</div>
        </main>
        {/* Bottom terminal card — keep-alive: always rendered, height collapses
            to 0 when closed so PTYs/scrollback survive. The outer box owns the
            150ms height clip transition while the inner card stays pinned to
            `bottomTerminalHeight` from frame 0, so opening the bar reveals the
            terminal at its final row count instead of shrinking xterm + ConPTY
            mid-transition and then regrowing (which pushes scrollback and
            desyncs PowerShell's cursor row). overflow-hidden clips the xterm
            host cleanly (xterm FitAddon breaks under a scrolling ancestor, but
            a fixed-height non-scrolling box is fine). */}
        {bottomTerminal && (
          <>
            {bottomTerminalOpen && onResizeBottomTerminal && (
              <Divider
                orientation="horizontal"
                hideLine
                className="z-20 -my-[1.5px]"
                onResize={onResizeBottomTerminal}
                onDoubleClick={onResetBottomTerminal}
                onDragStart={() => setIsDraggingBottom(true)}
                onDragEnd={() => setIsDraggingBottom(false)}
              />
            )}
            <div
              className={cn(
                "shrink-0 overflow-hidden",
                !isDraggingBottom && "transition-[height] duration-150 ease-out",
                !bottomTerminalOpen && "h-0",
              )}
              style={bottomTerminalOpen ? { height: bottomTerminalHeight } : undefined}
            >
              <div
                className="w-full overflow-hidden rounded-xl border border-edge bg-surface"
                style={
                  bottomTerminalHeight !== undefined
                    ? { height: bottomTerminalHeight }
                    : { height: "100%" }
                }
              >
                {bottomTerminal}
              </div>
            </div>
          </>
        )}
      </div>

      {rightOpen && !rightMaximized && onResizeRight && (
        <Divider
          orientation="vertical"
          hideLine
          className="z-20 -mx-[1.5px]"
          onResize={onResizeRight}
          onDoubleClick={onResetRight}
          onDragStart={() => {
            setIsDraggingRight(true);
            onRightDragChange?.(true);
          }}
          onDragEnd={() => {
            setIsDraggingRight(false);
            onRightDragChange?.(false);
          }}
        />
      )}
      {/* Right sidebar — square corners (no arcs; the seam with the center
         pane stays a straight edge). Uses bg-surface (same as center pane) so
         it reads as a continuation of the chat area; the border-l below is
         the divider. overflow-hidden (not overflow-y-auto): Files/Git scroll
         internally, and xterm FitAddon breaks under a scrolling ancestor.
         Kept mounted via CSS `hidden` when closed so stateful children like
         TerminalPanel (PTYs and scrollback) survive toggling the sidebar.

         Drawer mode (rightPeekDrawer, workspace only): the same element
         re-parents to a fixed overlay parked at translate-x-full — the right
         mirror of App.tsx's left drawer. Opening the peek glides it in over
         the workspace with a left-cast shadow while the scrim below dims the
         content. The inner border-l is dropped here: the drawer's own
         border-l replaces it (two stacked hairlines would read 2px). */}
      {right && (
        <aside
          onMouseEnter={rightPeekDrawer && rightPeekOpen ? onRightPeekMouseEnter : undefined}
          // Explicit no-arg call: React passes the MouseEvent as the first
          // argument, and schedule's optional ms-override parameter would
          // swallow it as a grace duration.
          onMouseLeave={
            rightPeekDrawer && rightPeekOpen ? () => onRightPeekMouseLeave?.() : undefined
          }
          className={cn(
            "flex h-full min-w-0 shrink flex-col",
            !rightChromeless && "overflow-hidden bg-surface",
            rightPeekDrawer
              ? cn(
                  // Drawer mode: fixed overlay parked off-canvas; the peek
                  // slides it in over the workspace (z-[45], under the z-50
                  // dialogs). Unlike the left drawer it stops below the
                  // titlebar (its home region): the panel's top rail has
                  // interactive controls at its far right, and on Windows
                  // the native min/max/close overlay that zone — a
                  // full-height drawer would park them under the OS buttons.
                  // h-full (base) → h-auto: top/bottom insets stretch it.
                  // Stops below the merged WorkspaceTopbar (3px outer pad + 40px bar + 3px gap = 46px)
                  // so the drawer never covers the toolbar toggle or native OS window buttons.
                  "fixed right-[3px] top-[46px] bottom-[3px] z-[45] h-auto shrink-0 rounded-xl",
                  !rightChromeless && "border border-edge-panel/70",
                  rightPeekArmed &&
                    "transition-[transform,opacity,box-shadow,filter] duration-300 ease-[cubic-bezier(0.32,0.72,0,1)]",
                  rightPeekOpen
                    ? cn(
                        "pointer-events-auto translate-x-0 opacity-100",
                        rightChromeless
                          ? "drop-shadow-[-12px_0_24px_rgba(0,0,0,0.38)]"
                          : "shadow-[-12px_0_48px_-12px_rgba(0,0,0,0.45)]",
                      )
                    : "pointer-events-none translate-x-full opacity-0",
                )
              : cn(
                  !rightChromeless && "rounded-xl border border-edge",
                  attachToTitlebar && "-mt-px",
                  !rightOpen && "hidden",
                  rightMaximized && "w-full flex-1",
                  !isDraggingRight && !disableRightTransition && "transition-[width] duration-200 ease-out",
                ),
          )}
          style={{
            width: rightMaximized
              ? "100%"
              : rightWidthPct !== undefined
                ? `${rightWidthPct}%`
                : rightWidth,
          }}
        >
          <div className="min-h-0 flex-1 overflow-hidden">
            {right}
          </div>
        </aside>
      )}
    </>
  );
}

