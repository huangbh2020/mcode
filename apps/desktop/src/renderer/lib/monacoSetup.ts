/**
 * Monaco editor bootstrap — runs once at module load, before any <Editor>
 * component mounts.
 *
 * Two concerns handled here, both forced by our packaging constraints:
 *
 * 1. **No CDN.** `@monaco-editor/react`'s default loader fetches the monaco
 *    AMD bundle from jsdelivr. Our production CSP is `script-src 'self'`
 *    (main/index.ts), so that would be blocked. We instead hand the loader
 *    the locally-bundled ESM monaco instance via `loader.config({ monaco })`.
 *    Vite then bundles monaco-editor into the renderer chunk.
 *
 * 2. **Web workers.** Monaco offloads background work (tokenization, diffing,
 *    linkify) to Web Workers. In a bundler context the worker entry must be
 *    produced by the bundler, not fetched at runtime. Vite's `?worker` suffix
 *    instantiates a worker from a module. We map each language id to the
 *    matching worker entry via `self.MonacoEnvironment.getWorker`.
 *
 *    The worker import paths (`monaco-editor/esm/vs/...`) are the form
 *    `@monaco-editor/react`'s README documents for Vite. monaco-editor
 *    0.52+ ships a package.json `exports` field whose `./*.js` wildcard
 *    would mis-map these paths; the `resolve.alias` entries in
 *    electron.vite.config.ts neutralize that by pointing the paths straight
 *    at the on-disk files.
 *
 * Importing this module (anywhere) is enough to apply both settings — the
 * side effects run at import time. `FileEditor.tsx` imports it; nothing else
 * needs to.
 */
import * as monaco from "monaco-editor";
import { loader } from "@monaco-editor/react";
import {
  EDITOR_THEME_PRESETS,
  getPluginEditorThemePresets,
  registerPluginMonacoSyncHook,
} from "./editorThemes.js";
import type { LoadedPluginEditorTheme, LoadedPluginSyntax } from "@contracts/pluginApp";

// Worker entries — Vite compiles each into a dedicated worker file.
// The `editorWorker` is mandatory (base services); the language workers are
// optional but enable richer highlighting/diagnostics per language.
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import cssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import tsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

// Configure the worker factory BEFORE telling the loader about our instance.
// Monaco reads `self.MonacoEnvironment.getWorker` lazily, but setting it up
// first avoids a race on the first model creation.
self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string) {
    switch (label) {
      case "json":
        return new jsonWorker();
      case "css":
      case "scss":
      case "less":
        return new cssWorker();
      case "html":
      case "handlebars":
      case "razor":
        return new htmlWorker();
      case "typescript":
      case "javascript":
        return new tsWorker();
      default:
        return new editorWorker();
    }
  },
};

// Hand the loader our bundled instance so it never hits the CDN.
loader.config({ monaco });

/**
 * Editor color schemes ("mcode-dark", "mcode-one-dark", …) — defined in
 * lib/editorThemes.ts as pickable presets and registered here at module load
 * (side effect), before any Editor mounts. The two "Mcode" schemes inherit
 * the stock vs-dark / vs token colors and only re-paint the chrome
 * (background, gutters, line numbers, selection, widgets, scrollbars, diff
 * gutters) so the editor melts into the surrounding panes; the rest carry
 * their own well-known palettes. FileEditor/PlanViewer select the active
 * scheme via useMonacoTheme() (app light/dark mode + the user's persisted
 * choice under the `ui.editorTheme` settings key). */
for (const preset of EDITOR_THEME_PRESETS) {
  monaco.editor.defineTheme(preset.id, preset.data);
}
// Also register any plugin themes already loaded before Monaco mounted.
for (const preset of getPluginEditorThemePresets()) {
  monaco.editor.defineTheme(preset.id, preset.data);
}

/** Tracked Monarch provider disposables so disabling/uninstalling a syntax
 *  plugin cleanly releases its tokenizer without leaking memory (§12 #4). */
const activeSyntaxDisposables: monaco.IDisposable[] = [];
const pluginExtToLang = new Map<string, string>();

export function syncPluginMonacoContributions(
  themes: LoadedPluginEditorTheme[],
  syntaxes: LoadedPluginSyntax[],
): void {
  for (const t of themes) {
    try {
      monaco.editor.defineTheme(t.id, t.data);
    } catch {
      // Ignore malformed theme definitions cleanly.
    }
  }

  for (const d of activeSyntaxDisposables.splice(0)) {
    try {
      d.dispose();
    } catch {
      // ignore
    }
  }
  pluginExtToLang.clear();

  const existingLangs = new Set(monaco.languages.getLanguages().map((l) => l.id));
  for (const s of syntaxes) {
    try {
      if (!existingLangs.has(s.id)) {
        monaco.languages.register({
          id: s.id,
          extensions: s.extensions,
          aliases: s.aliases,
        });
        existingLangs.add(s.id);
      }
      const disp = monaco.languages.setMonarchTokensProvider(
        s.id,
        s.monarch as unknown as monaco.languages.IMonarchLanguage,
      );
      activeSyntaxDisposables.push(disp);
      for (const ext of s.extensions) {
        pluginExtToLang.set(ext.toLowerCase(), s.id);
      }
    } catch {
      // Ignore malformed Monarch grammar cleanly.
    }
  }
}

export function getPluginLanguageForExt(ext: string): string | undefined {
  return pluginExtToLang.get(ext.toLowerCase());
}

// Subscribe to future (and already-hydrated) plugin themes & Monarch syntaxes.
registerPluginMonacoSyncHook(syncPluginMonacoContributions);

export { monaco };

/** Toggle Monaco's built-in TS/JS worker diagnostics. When an external TS
 *  language server is enabled, we suppress the worker's own diagnostics to
 *  avoid duplicate squiggles. Called from `reloadLspLanguages` after the LSP
 *  state is hydrated. Safe to call before any editor mounts (the defaults
 *  object is always available); idempotent. */
let tsDiagnosticsEnabled = true;
export function setTsWorkerDiagnosticsEnabled(enabled: boolean): void {
  tsDiagnosticsEnabled = enabled;
  try {
    // monaco-editor 0.52+ moved the TS language service defaults to the
    // top-level `typescript` namespace (the old `languages.typescript` is
    // marked deprecated).
    const ts = (monaco as unknown as {
      typescript?: {
        typescriptDefaults: { setDiagnosticsOptions(o: { noSemanticValidation: boolean; noSyntaxValidation: boolean }): void };
        javascriptDefaults: { setDiagnosticsOptions(o: { noSemanticValidation: boolean; noSyntaxValidation: boolean }): void };
      };
    }).typescript;
    if (!ts) return;
    ts.typescriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: !enabled,
      noSyntaxValidation: !enabled,
    });
    ts.javascriptDefaults.setDiagnosticsOptions({
      noSemanticValidation: !enabled,
      noSyntaxValidation: !enabled,
    });
  } catch {
    // monaco not fully initialized yet - the flag is still recorded so a
    // later editor mount picks it up via the defaults.
  }
}

/** Read the current TS-Worker diagnostics flag (used by EditPane to decide
 *  whether to expect duplicate markers). */
export function isTsWorkerDiagnosticsEnabled(): boolean {
  return tsDiagnosticsEnabled;
}
