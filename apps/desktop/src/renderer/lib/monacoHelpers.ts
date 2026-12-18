import { useEffect, useState } from "react";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { getPluginSyntaxes } from "@renderer/lib/editorThemes.js";

/** Tracks the effective Monaco theme by watching the `.dark` class on <html>
 *  and layering the user's editor color-scheme choice (Settings → 外观) on
 *  top: dark mode renders the user's dark scheme, light mode their light one
 *  (defaults "mcode-dark" / "mcode-light"). Monaco can't react to CSS, so we
 *  explicitly switch its theme when the app theme flips.
 *
 *  The switch is deferred ~150ms after the class change so it lands as the
 *  CSS theme transition (styles.css .theme-transition, 180ms) finishes —
 *  flipping instantly would flash the old palette's editor while the chrome
 *  is still fading. The MutationObserver fires on every class change (the
 *  transition flag class too), so the timeout is re-armed each time; the
 *  final arm lands after the flip settles, which is exactly what we want. */
export function useMonacoTheme(): string {
  const [dark, setDark] = useState(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : true,
  );
  useEffect(() => {
    const el = document.documentElement;
    let timer: number | undefined;
    const observer = new MutationObserver(() => {
      const isDark = el.classList.contains("dark");
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setDark(isDark), 150);
    });
    observer.observe(el, { attributes: true, attributeFilter: ["class"] });
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, []);
  const darkScheme = useSessionStore((s) => s.editorTheme.dark);
  const lightScheme = useSessionStore((s) => s.editorTheme.light);
  return dark ? darkScheme : lightScheme;
}

/** Map a file extension to a Monaco language id. Covers the common cases;
 *  unknown extensions fall back to plaintext (Monaco's default). */
export function languageForExt(ext: string): string {
  switch (ext) {
    case ".ts":
    case ".mts":
    case ".cts":
      return "typescript";
    case ".tsx":
      return "typescript";
    case ".js":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".jsx":
      return "javascript";
    case ".json":
      return "json";
    case ".md":
    case ".markdown":
      return "markdown";
    case ".css":
      return "css";
    case ".scss":
      return "scss";
    case ".less":
      return "less";
    case ".html":
    case ".htm":
      return "html";
    case ".xml":
    case ".svg":
      return "xml";
    case ".py":
      return "python";
    case ".rb":
      return "ruby";
    case ".go":
      return "go";
    case ".rs":
      return "rust";
    case ".java":
      return "java";
    case ".kt":
      return "kotlin";
    case ".swift":
      return "swift";
    case ".c":
    case ".h":
      return "c";
    case ".cpp":
    case ".cc":
    case ".cxx":
    case ".hpp":
      return "cpp";
    case ".cs":
      return "csharp";
    case ".php":
      return "php";
    case ".sh":
    case ".bash":
    case ".zsh":
      return "shell";
    case ".yml":
    case ".yaml":
      return "yaml";
    case ".toml":
      return "ini";
    case ".ini":
    case ".cfg":
    case ".conf":
      return "ini";
    case ".sql":
      return "sql";
    case ".dockerfile":
      return "dockerfile";
    case ".vue":
      return "html";
    default: {
      const lower = ext.toLowerCase();
      for (const s of getPluginSyntaxes()) {
        if (s.extensions.some((e) => e.toLowerCase() === lower)) {
          return s.id;
        }
      }
      return "plaintext";
    }
  }
}
