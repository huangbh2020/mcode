import { StrictMode, lazy, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { initFoucGuard } from "./lib/theme.js";
import { isElectron, isMobileDevice } from "./lib/platform.js";
import "./styles.css";
// KaTeX typography (fonts + layout) for math rendered by rehype-katex in
// Markdown.tsx. Without this, KaTeX emits correct HTML but no styling, so
// fractions/roots/superscripts collapse to unstyled text. Vite resolves the
// `url(fonts/*.woff2)` references inside this CSS automatically.
import "katex/dist/katex.min.css";
// JetBrains Mono Variable - bundled monospace face (woff2 with unicode-range
// subsetting + font-display:swap). Used as the default for all `font-mono`
// surfaces (code blocks, terminals, file trees, diffs) so they render with a
// modern, consistent face across platforms instead of falling back to the OS
// default (SF Mono / Consolas / Menlo). Bundling one variable woff2 per subset
// keeps the cost small (~200KB total). See tailwind.config.js + TerminalView.
import "@fontsource-variable/jetbrains-mono";
// LXGW WenKai — bundled handwriting face for the sketch theme (纸面手绘,
// styles.css `html.sketch` → --sk-font). Two weights only (400 body + 700 for
// the chrome weight ladder's 600-800 titles — real bold, no faux synthesis):
// the mono variant and the light weight stay out (code/terminal keep JetBrains
// Mono per the design red line; 30MB → 8.8MB). 97 unicode-range slices per
// weight, so the browser only fetches the woff2 shards the visible text
// actually touches; font-display:swap falls back to system kaiti while they
// stream in. Sketch is opt-in — in classic mode none of these files load.
import "lxgw-wenkai-webfont/lxgwwenkai-regular.css";
import "lxgw-wenkai-webfont/lxgwwenkai-bold.css";

// Shell selection: Electron gets the desktop three-pane shell; a plain
// browser (the phone served over LAN) gets the mobile shell. Both are lazy so
// each environment only pulls the chunk it renders — the desktop never loads
// the mobile shell (and vice versa), and the phone never loads the Electron
// panels (terminal / browser view / Monaco editor) that App statically pulls.
const App = lazy(() => import("./App.js").then((m) => ({ default: m.App })));
const AppMobile = lazy(() => import("./AppMobile.js").then((m) => ({ default: m.AppMobile })));

// Apply the initial theme class BEFORE React mounts so the first painted
// frame matches the OS theme (FOUC guard). Must run synchronously here, ahead
// of createRoot, and lives in this external module so it passes prod CSP.
initFoucGuard();

// Mobile focus-zoom guard marker: on real phones/tablets stamp the shell so
// styles.css can force ≥16px on every focusable control. iOS Safari zooms the
// page to ~2x when an input/contenteditable with font-size < 16px gains focus,
// which shoves part of the field off-screen — the font bump is the accessible
// fix (maximum-scale=1 would break WCAG 1.4.4 and iOS ignores it anyway).
if (isMobileDevice) document.documentElement.dataset.shell = "mobile";

// Register lightweight PWA service worker for static asset caching on mobile
// web (requires HTTPS or localhost; silently ignored over plain LAN HTTP).
if (!isElectron && typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

const Root = isElectron ? App : AppMobile;

createRoot(document.getElementById("root")!, {
  // React 19's DEFAULT onUncaughtError logs only "An error occurred in the
  // <X> component" — no error object, no stack — which left main.log with a
  // single useless line after a tree-unmounting crash (the 2026-09-08 black
  // screens). The renderer console is the only forensic sink (main/window.ts
  // persists it as [renderer:ERROR]), so re-log the full error + component
  // stack as one pre-formatted string (object args would lose the stack in
  // Electron's console-message serialization).
  onUncaughtError: (error, errorInfo) => {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    console.error(
      `[react-uncaught] ${detail}${errorInfo.componentStack ? `\n${errorInfo.componentStack}` : ""}`,
    );
  },
}).render(
  <StrictMode>
    <Suspense
      fallback={
        <div className="flex h-full w-full items-center justify-center bg-surface text-content-subtle">
          <div className="h-5 w-5 animate-spin rounded-full border-2 border-edge border-t-accent" />
        </div>
      }
    >
      <Root />
    </Suspense>
  </StrictMode>,
);
