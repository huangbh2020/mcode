/**
 * useMobileViewport — keeps the mobile shell locked to the live visual
 * viewport across iOS Safari and Android Chrome.
 *
 * Why this exists:
 *  - `interactive-widget=resizes-content` works on Android Chrome, but iOS
 *    Safari ignores it: opening the soft keyboard leaves `100%` / `100dvh`
 *    unchanged and pans the visual viewport instead, shoving the top bar off
 *    screen or hiding the composer / QuestionPrompt underneath the keyboard.
 *  - Tracking `window.visualViewport` writes `--mobile-vh` (exact visible
 *    height in px) onto `:root` and exposes `keyboardOpen` so the shell can
 *    hide the bottom nav bar and shrink sheets smoothly while typing.
 */
import { useEffect, useState } from "react";

export interface MobileViewportState {
  /** True when an on-screen software keyboard appears to be open. */
  keyboardOpen: boolean;
  /** Current visual viewport height in CSS pixels (or null before mount). */
  viewportHeight: number | null;
}

const KEYBOARD_SHRINK_THRESHOLD_PX = 140;

function isEditableFocused(): boolean {
  const el = document.activeElement;
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || el.isContentEditable;
}

export function useMobileViewport(): MobileViewportState {
  const [state, setState] = useState<MobileViewportState>({
    keyboardOpen: false,
    viewportHeight: typeof window !== "undefined" ? window.innerHeight : null,
  });

  useEffect(() => {
    const root = document.documentElement;
    const vv = window.visualViewport;
    let maxHeight = window.innerHeight;

    const sync = () => {
      const layoutH = window.innerHeight;
      if (layoutH > maxHeight) maxHeight = layoutH;
      const visibleH = vv ? Math.round(vv.height) : layoutH;
      const offsetTop = vv ? Math.max(0, Math.round(vv.offsetTop)) : 0;

      // Shrink vs layoutH catches iOS Safari (where layoutH stays fixed while
      // vv.height shrinks); shrink vs maxHeight catches Android Chrome with
      // `interactive-widget=resizes-content` (where both shrink together).
      const deltaFromLayout = layoutH - visibleH;
      const deltaFromMax = maxHeight - visibleH;
      const kbOpen =
        isEditableFocused() &&
        (deltaFromLayout > KEYBOARD_SHRINK_THRESHOLD_PX ||
          deltaFromMax > KEYBOARD_SHRINK_THRESHOLD_PX);

      root.style.setProperty("--mobile-vh", `${visibleH}px`);
      root.style.setProperty("--mobile-offset-top", `${offsetTop}px`);
      if (kbOpen) {
        root.dataset.keyboardOpen = "true";
        // Counter Safari's rubber-band pan when focusing a bottom input.
        if (window.scrollY !== 0) window.scrollTo(0, 0);
      } else {
        delete root.dataset.keyboardOpen;
      }

      setState((prev) =>
        prev.keyboardOpen === kbOpen && prev.viewportHeight === visibleH
          ? prev
          : { keyboardOpen: kbOpen, viewportHeight: visibleH },
      );
    };

    const onOrientation = () => {
      maxHeight = window.innerHeight;
      sync();
    };

    sync();
    vv?.addEventListener("resize", sync);
    vv?.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);
    window.addEventListener("orientationchange", onOrientation);
    document.addEventListener("focusin", sync);
    document.addEventListener("focusout", sync);

    return () => {
      vv?.removeEventListener("resize", sync);
      vv?.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
      window.removeEventListener("orientationchange", onOrientation);
      document.removeEventListener("focusin", sync);
      document.removeEventListener("focusout", sync);
      root.style.removeProperty("--mobile-vh");
      root.style.removeProperty("--mobile-offset-top");
      delete root.dataset.keyboardOpen;
    };
  }, []);

  return state;
}
