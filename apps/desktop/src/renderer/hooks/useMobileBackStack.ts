/**
 * useMobileBackStack — bridges mobile overlays (drawers, bottom sheets,
 * fullscreen viewers) with the browser's History back gesture / Android
 * hardware back button.
 *
 * Pressing Back on a phone should dismiss the topmost sheet or viewer instead
 * of navigating away from Mcode entirely. Each active overlay pushes one
 * lightweight history entry; `popstate` pops the topmost registered handler
 * and closes that overlay cleanly. Programmatic close unwinds its own history
 * entry without triggering another dismissal.
 */
import { useEffect, useRef } from "react";

interface BackEntry {
  id: number;
  onBack: () => void;
}

let nextEntryId = 1;
const stack: BackEntry[] = [];
let listenerAttached = false;
let ignoringPopCount = 0;

function onPopState(): void {
  if (ignoringPopCount > 0) {
    ignoringPopCount--;
    return;
  }
  const top = stack.pop();
  if (!top) return;
  try {
    top.onBack();
  } catch {
    // ignore callback errors
  }
}

function ensureListener(): void {
  if (listenerAttached || typeof window === "undefined") return;
  window.addEventListener("popstate", onPopState);
  listenerAttached = true;
}

/** Register an overlay with the mobile back-button stack while `active` is true. */
export function useMobileBackHandler(active: boolean, onBack: () => void): void {
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;

  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    ensureListener();
    const id = nextEntryId++;
    const entry: BackEntry = {
      id,
      onBack: () => onBackRef.current(),
    };
    stack.push(entry);
    try {
      window.history.pushState({ mcodeOverlayId: id }, "");
    } catch {
      // restricted history context — best effort
    }

    return () => {
      const idx = stack.findIndex((e) => e.id === id);
      if (idx === -1) {
        // Already popped by the user pressing Back (popstate).
        return;
      }
      const isTop = idx === stack.length - 1;
      stack.splice(idx, 1);
      // If this entry is still at the top of the browser history stack, unwind
      // the synthetic state so the next Back press reaches the underlying view.
      if (isTop) {
        ignoringPopCount++;
        try {
          window.history.back();
        } catch {
          ignoringPopCount = Math.max(0, ignoringPopCount - 1);
        }
      }
    };
  }, [active]);
}
