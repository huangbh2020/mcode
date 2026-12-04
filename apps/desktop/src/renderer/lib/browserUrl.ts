import type { BrowserSearchEngine } from "@contracts/ipc";

/** Convert a local filesystem path into a `file://` URL that Electron's
 *  `webContents.loadURL` can open natively. Handles Windows drive paths
 *  (`C:\\…` / `C:/…`) and Unix absolute paths (`/…`). Backslashes are
 *  normalised to forward slashes and non-URL-safe characters (spaces, CJK,
 *  etc.) are percent-encoded so paths with spaces or Chinese characters load
 *  correctly.
 *
 *  Caller is expected to have already determined the input is a local path
 *  (e.g. starts with a drive letter or `/`); this helper does the encoding. */
export function localPathToFileUrl(p: string): string {
  const norm = p.trim().replace(/\\/g, "/");
  // Windows drive path → file:///C:/…
  if (/^[a-z]:\//i.test(norm)) return `file:///${encodeURI(norm)}`;
  // Unix absolute path → file:///foo (file:// + /foo)
  return `file://${encodeURI(norm)}`;
}

/** Build a search URL for the chosen search engine. */
export function buildSearchUrl(query: string, engine: BrowserSearchEngine = "bing"): string {
  const q = encodeURIComponent(query);
  switch (engine) {
    case "baidu":
      return `https://www.baidu.com/s?wd=${q}`;
    case "google":
      return `https://www.google.com/search?q=${q}`;
    case "duckduckgo":
      return `https://duckduckgo.com/?q=${q}`;
    case "bing":
    default:
      return `https://www.bing.com/search?q=${q}`;
  }
}

/** Normalize user input from the address bar into a navigable URL.
 *  Recognizes:
 *  - empty / about:blank
 *  - explicit schemes (http://, https://, file://, about:)
 *  - local file paths (Windows C:\… or Unix /…)
 *  - localhost, IPv4, IPv6 loopback (with optional :port and /path) -> http://
 *  - bare host:port (e.g. my-dev-host:8080) -> http://
 *  - bare domains (e.g. github.com, docs.rs/foo) -> https://
 *  - anything else -> search engine query */
export function normalizeBrowserUrl(
  input: string,
  searchEngine: BrowserSearchEngine = "bing",
): string {
  const s = input.trim();
  if (!s) return "about:blank";
  if (/^about:/i.test(s)) return s;
  // Explicit scheme (http/https/file/ws/…)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  // Local filesystem path
  if (/^[a-z]:[\\/]/i.test(s) || s.startsWith("/")) {
    return localPathToFileUrl(s);
  }
  if (!/\s/.test(s)) {
    // localhost(:port)(/path)
    if (/^localhost(?::\d{1,5})?(?:[/?#].*)?$/i.test(s)) {
      return `http://${s}`;
    }
    // IPv4(:port)(/path) e.g. 127.0.0.1:5173, 192.168.1.10/admin
    if (/^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?:[/?#].*)?$/.test(s)) {
      return `http://${s}`;
    }
    // IPv6 bracketed host e.g. [::1]:3000
    if (/^\[[0-9a-f:]+\](?::\d{1,5})?(?:[/?#].*)?$/i.test(s)) {
      return `http://${s}`;
    }
    // Bare hostname with explicit port e.g. dev.local:8080 or intranet:3000
    if (/^[a-z0-9.-]+:\d{1,5}(?:[/?#].*)?$/i.test(s)) {
      return `http://${s}`;
    }
    // Bare domain with TLD (e.g. github.com, vite.dev/guide)
    if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?(?:[/?#].*)?$/i.test(s) && /\.[a-z]{2,}(?:[/:?#]|$)/i.test(s)) {
      return `https://${s}`;
    }
  }
  return buildSearchUrl(s, searchEngine);
}

/** True when a tab URL represents the empty Start Page (no live page loaded). */
export function isBlankBrowserUrl(url: string | undefined | null): boolean {
  const u = (url ?? "").trim();
  return u === "" || u === "about:blank";
}
