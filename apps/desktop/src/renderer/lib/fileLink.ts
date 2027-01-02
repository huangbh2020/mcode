/**
 * File-path detection & resolution for chat output.
 *
 * The model emits file paths in free-form prose with no guaranteed shape:
 * absolute (`/Users/x/proj/src/a.ts`), project-relative (`src/a.ts`,
 * `./src/a.ts`), partial (`components/chat/Markdown.tsx`), or even a bare
 * filename (`FileEditor.tsx`). This module turns such tokens into clickable
 * links by resolving them to absolute paths on click (NOT at render time -
 * rendering stays synchronous and IPC-free so streaming is unaffected).
 *
 * Resolution strategy (per token, on click):
 *  0. Main-side authoritative resolve (`terminal.resolvePath`, the terminal
 *     panel's pipeline): exact stat / same-basename walk; unique hit opens
 *     directly, ambiguous names return the candidate list for the picker.
 *  1. Absolute path under a known project root -> return as-is.
 *  2. Project-relative path that exists -> resolve against project root.
 *  3. Otherwise -> `file.search` substring query, client-side ranked.
 *
 * Security: we never resolve outside a known project root. `file.search` /
 * `file.readFile` on the main side re-validate containment regardless.
 */
import { api } from "@renderer/lib/api.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { resolveBotHomePath, useBotStore } from "@renderer/stores/botStore.js";
import { basename, joinPath } from "@renderer/lib/path.js";

/** Maximum candidates returned from the ambiguous-path search fallback. */
const MAX_CANDIDATES = 12;
/** `file.search` limit (larger than MAX_CANDIDATES so ranking has room). */
const SEARCH_LIMIT = 50;

/** Common source-file extensions used to recognise bare filenames like
 *  `FileEditor.tsx`. Kept strict (no arbitrary-word wildcard) so dotted code
 *  identifiers like `formData.classId` or `settingService.user.roleType`
 *  aren't misread as file paths. Ambiguous extensions that collide with
 *  ubiquitous JS identifiers (`log`, `map`, `key`, `env`) live in
 *  {@link SLASH_ONLY_EXTENSIONS} so `console.log` / `arr.map` / `process.env`
 *  stay plain text while `logs/app.log` still linkifies. */
const COMMON_EXTENSIONS = new Set([
  // code
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "vue", "svelte", "astro",
  "py", "pyi", "rb", "php", "go", "rs", "java", "kt", "kts", "swift", "c", "h", "cpp",
  "cc", "cxx", "hpp", "hh", "cs", "scala", "clj", "ex", "exs", "erl",
  "elm", "dart", "lua", "r", "jl", "pl", "pm", "tcl", "zig", "nim", "odin", "sol",
  "groovy", "hs", "lhs", "ml", "mli", "fs", "fsx", "purs", "wgsl", "glsl", "hlsl",
  // web / markup / docs
  "html", "htm", "css", "scss", "sass", "less", "styl",
  "json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "cfg", "conf",
  "xml", "svg", "md", "mdx", "markdown", "rst", "tex", "txt", "pdf",
  "hbs", "ejs", "pug", "twig", "erb", "haml", "slim", "xaml",
  // images / fonts / media
  "png", "jpg", "jpeg", "gif", "webp", "ico", "avif", "bmp",
  "woff", "woff2", "ttf", "otf", "mp3", "mp4", "wav", "webm",
  // shell / build / config / project
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "dockerfile", "makefile", "cmake", "gradle", "rake", "ninja", "meson",
  "lock", "wasm", "prisma", "tf", "tfvars", "hcl", "nix", "cue", "bzl", "bazel",
  "plist", "csproj", "fsproj", "vbproj", "sln", "slnx", "props", "targets",
  "podspec", "pbxproj",
  // data / archives
  "sql", "graphql", "gql", "proto", "csv", "tsv", "jsonl", "ndjson", "parquet",
  "sqlite", "db", "zip", "tar", "gz", "tgz",
  // config (special filenames handled separately, but cover dotfile exts)
  "gitignore", "editorconfig", "eslintrc", "prettierrc",
]);

/** Extensions accepted only when preceded by a path separator (`/` or `\`),
 *  avoiding false positives on bare code expressions (`console.log`,
 *  `items.map`, `process.env`, `item.key`). */
const SLASH_ONLY_EXTENSIONS = new Set([
  "log", "map", "key", "env", "bin", "dat", "bak", "tmp", "diff", "patch",
  "pem", "crt", "cer", "pub", "p12", "pfx", "exe", "dll", "so", "dylib",
  "jar", "war", "apk", "out", "err", "raw",
]);

/** Common POSIX root directories — used to recognise extensionless absolute
 *  paths (`/Users/foo/proj/Makefile`) without turning API route literals
 *  (`/api/v1/users`) into file links. */
const POSIX_ROOT_PREFIXES = new Set([
  "Users", "home", "var", "tmp", "etc", "opt", "usr", "mnt",
  "Volumes", "private", "Library", "Applications", "workspace",
  "workspaces", "root", "srv",
]);

/** True when `rawExt` (without the dot) is a recognised file extension. */
function looksLikeExtension(rawExt: string, allowSlashExtensions: boolean): boolean {
  if (!rawExt) return false;
  // Real file extensions are lowercase (`ts`, `json`) or ALL-CAPS (`MD`, `TXT`).
  // Mixed-case suffixes (`roleType`, `classId`, `Json`) are code identifiers.
  if (rawExt !== rawExt.toLowerCase() && rawExt !== rawExt.toUpperCase()) return false;
  const ext = rawExt.toLowerCase();
  if (COMMON_EXTENSIONS.has(ext)) return true;
  return allowSlashExtensions && SLASH_ONLY_EXTENSIONS.has(ext);
}

/** Does `token` look like a filename with a recognised extension,
 *  e.g. `FileEditor.tsx`? */
function isBareFilenameWithExt(token: string, allowSlashExtensions = false): boolean {
  const slash = Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\"));
  const name = slash >= 0 ? token.slice(slash + 1) : token;
  const lowerName = name.toLowerCase();
  if (lowerName.endsWith(".js.map") || lowerName.endsWith(".css.map")) return true;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false; // dot at 0 = dotfile, treat as no ext here
  const rawExt = name.slice(dot + 1);
  return looksLikeExtension(rawExt, allowSlashExtensions);
}

/**
 * Regex matching file-path-like tokens inside prose.
 *
 * Matches one of:
 *  - Absolute POSIX path: `/Users/foo/proj/src/a.ts` (must contain a `.` in
 *    the last segment OR be long enough to look pathy: `/a/b/c`).
 *  - Windows absolute path: `C:\proj\src\a.ts` or `C:/proj/src/a.ts`.
 *  - Relative path with a slash and a trailing extension: `src/a.ts`,
 *    `./components/chat/Markdown.tsx`, `../lib/path.ts`.
 *  - Bare filename with a recognised extension: `FileEditor.tsx`.
 *
 * Deliberately does NOT match:
 *  - Plain words / sentences (no slash, no extension).
 *  - URLs (`http://...`, `https://...`) — left to the `a` override.
 *  - Email addresses (`foo@bar.com`).
 *  - Version numbers / dotted sentences (`v1.2.3`, `end. The`).
 *
 * Boundary: matched as a maximal run of non-whitespace, non-CJK-punct chars,
 * then validated by the helper. We avoid trailing punctuation (`,`, `)`,
 * `。`, `、`) via the character class.
 */
const TOKEN_CHAR = "[^\\s\"'`<>()\\[\\]{}。，、；：!?,；）】》」』)\\]]";
const PATH_TOKEN_RE = new RegExp(
  [
    // 0) file:// URI: file:///C:/a/b.html, file:///Users/a/b.md, file://localhost/a/b.ts
    String.raw`file:\/\/[^\s"'\`<>()[\]{}#。，、；：!?,；）】》」』)\]]+`,
    // 1) Absolute POSIX path, must look pathy (slash + (extension or depth>=2))
    String.raw`/(?:[A-Za-z0-9._\-@]+/){1,}[A-Za-z0-9._\-@]+`,
    // 2) Windows absolute path: drive letter + colon + (back|fwd) slashes
    String.raw`[A-Za-z]:[\\/][^\\/\s][^\s"'\`<>()[\]{}#。，、；：!?,；）】》」』)\]]*`,
    // 3) Relative path with a slash and a trailing extension: ./x/y.z, x/y.z, ~/x/y.z
    String.raw`(?:\.{0,2}/|~/)?[A-Za-z0-9._\-]+(?:[\\/][A-Za-z0-9._\-]+)+\.[A-Za-z0-9._\-]+`,
    // 4) Bare filename with a recognised extension: FileEditor.tsx
    String.raw`[A-Za-z0-9._\-]+\.[A-Za-z0-9._\-]+`,
  ].join("|"),
  "g",
);

/** A candidate produced by resolution — an absolute path plus its
 *  project-relative form (for display in the picker). */
export interface ResolvedCandidate {
  /** Absolute filesystem path (openable by `openFileInIde`). */
  path: string;
  /** Path relative to the project root (forward-slash), for display. */
  relativePath: string;
}

/** Normalize separators to forward slashes and strip a leading `./`. */
function normalizeRel(p: string): string {
  let s = p.replace(/\\/g, "/");
  if (s.startsWith("./")) s = s.slice(2);
  return s;
}

/**
 * All filesystem roots a chat-emitted path may legally open: registered
 * project roots plus every known worktree checkout (session-bound paths and
 * the per-repo git worktree probe). Mirrors the main-side workspace-root
 * guard — without the worktree roots, absolute paths emitted by a worktree
 * session (its cwd IS the worktree) would resolve to "no match".
 */
function knownWorkspaceRoots(): string[] {
  const s = useSessionStore.getState();
  const roots: string[] = [];
  for (const p of s.projects) {
    if (p.path) roots.push(p.path);
  }
  const pushSessionRoots = (sessions: ReadonlyArray<{ worktreePath?: string | null }>) => {
    for (const sess of sessions) {
      if (sess.worktreePath) roots.push(sess.worktreePath);
    }
  };
  for (const list of Object.values(s.sessionsByProject)) pushSessionRoots(list ?? []);
  pushSessionRoots(s.pinnedSessions);
  pushSessionRoots(s.streamSessions);
  pushSessionRoots(Object.values(s.orchWorkersById));
  for (const info of Object.values(s.worktreeInfoByRepo)) {
    for (const wt of info.worktrees) {
      if (wt.path) roots.push(wt.path);
    }
  }
  const botState = useBotStore.getState();
  for (const list of Object.values(botState.sessionsByBot)) pushSessionRoots(list ?? []);
  if (botState.botsRoot) {
    for (const bot of botState.bots) {
      const home = resolveBotHomePath(botState.botsRoot, bot.slug);
      if (home) roots.push(home);
    }
  }
  return roots;
}

/** True if `absPath` is contained by one of the known project/worktree roots
 *  (or an optional caller-supplied `extraRoot`, e.g. the active `projectPath`). */
export function isUnderKnownProject(absPath: string, extraRoot?: string | null): boolean {
  const ci = typeof navigator !== "undefined" && /win|mac/i.test(navigator.platform);
  const normalize = (p: string) => {
    const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
    return ci ? s.toLowerCase() : s;
  };
  const norm = normalize(absPath);
  const roots = extraRoot ? [extraRoot, ...knownWorkspaceRoots()] : knownWorkspaceRoots();
  for (const root of roots) {
    const r = normalize(root);
    if (!r) continue;
    if (norm === r || norm.startsWith(r + "/")) return true;
  }
  return false;
}

/** True if `token` is an absolute path (POSIX or Windows drive). */
export function isAbsolutePath(token: string): boolean {
  return token.startsWith("/") || /^[A-Za-z]:[\\/]/.test(token);
}

/**
 * True when a markdown `href` should be treated as a local file path rather
 * than a web URL: `file://` URIs, scheme-less paths (absolute, relative, or
 * UNC), and single-letter "schemes" (Windows drives: `D:/x`, `D:\x`). Real
 * web schemes (http/https/mailto/…) return false and keep the default
 * external-open flow; `#fragment` and empty hrefs return false.
 */
export function isLocalFileHref(href: string): boolean {
  const h = href.trim();
  if (!h || h.startsWith("#")) return false;
  if (/^file:\/\//i.test(h)) return true;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(h);
  if (!scheme) return true; // no scheme -> path (docs/x.md, ./x.md, /a/b, \\srv\share)
  return scheme[1].length === 1; // single-letter scheme = drive letter
}

/**
 * Percent-decode `s`, tolerating sequences that aren't valid encoding: runs of
 * consecutive `%XX` groups are decoded as one UTF-8 unit (`%E5%B0%8F` -> 小),
 * while malformed runs (a literal `%of` in a filename) are kept verbatim
 * instead of aborting the whole string like `decodeURIComponent` would.
 */
function decodePercentLenient(s: string): string {
  return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/**
 * Convert a markdown href into a filesystem path (pure, no IPC).
 *
 * Two things to undo:
 *  - `file://` URIs: strip the `file://[host]` prefix and the extra leading
 *    slash of drive URIs (`file:///D:/x` -> `D:/x`).
 *  - Percent-encoding: the markdown pipeline encodes non-ASCII in URLs at the
 *    hast layer (mdast-util-to-hast -> normalizeUri), so a Chinese filename
 *    arrives as `Mcode-%E5%B0%8F….md` and no filesystem lookup would match.
 *    Decode before resolving; stray `%` runs that aren't valid encoding keep
 *    the raw form.
 */
export function fileHrefToPath(href: string): string {
  let h = href.trim();
  if (/^file:\/\//i.test(h)) {
    h = h.replace(/^file:\/\/(?:localhost)?/i, "");
    if (/^\/[A-Za-z]:[\\/]/.test(h)) h = h.slice(1);
  }
  if (h.includes("%")) {
    h = decodePercentLenient(h);
  }
  return h;
}

/** A `#` fragment on a local-file href is NEVER part of the filesystem path —
 *  it's a GitHub-style line anchor the model copies verbatim (`File.java`
 *  would otherwise resolve to nothing: the main-side stat, the basename walk
 *  and the file search all miss `File.java#L133-L152`). Split it off and read
 *  the position: `#L133` jumps to the line, `#L133-L152` additionally
 *  highlights the whole range in the editor. Any other fragment (`#readme`)
 *  is stripped too, with no line info — the file still opens. */
const HREF_FRAGMENT_RE = /^L(\d{1,6})(?:-L?(\d{1,6}))?$/i;

export function splitLocalHrefFragment(
  href: string,
): { path: string; line?: number; endLine?: number } {
  const hash = href.indexOf("#");
  if (hash < 0) return { path: href };
  const path = href.slice(0, hash);
  const m = HREF_FRAGMENT_RE.exec(href.slice(hash + 1));
  if (!m) return { path };
  let line = Number(m[1]);
  let endLine = m[2] !== undefined ? Number(m[2]) : undefined;
  if (line === 0) return { path }; // L0 — GitHub treats it as a plain open
  if (endLine !== undefined) {
    if (endLine === 0) endLine = undefined;
    else if (endLine < line) [line, endLine] = [endLine, line];
  }
  return { path, line, endLine };
}

/**
 * Resolve a path token to one or more absolute-path candidates.
 *
 * Resolution order:
 *  1. Absolute path under a known project root -> single candidate.
 *  2. Project-relative path (joined to `projectPath`) whose relative path
 *     matches a `file.search` result -> single candidate.
 *  3. Otherwise, substring-search the project and rank the matches.
 *
 * Returns `[]` when nothing is found or no `projectPath` is available for a
 * relative token. Callers decide how to present 0/1/many candidates.
 */
export async function resolveFilePathToken(
  token: string,
  projectPath: string | null | undefined,
  sessionId?: string | null,
): Promise<ResolvedCandidate[]> {
  const stripped = token.trim().replace(/^["'`]|["'`]$/g, "");
  const clean = /^file:\/\//i.test(stripped) ? fileHrefToPath(stripped) : stripped;
  if (!clean) return [];
  const effectiveSessionId = sessionId ?? useSessionStore.getState().activeSessionId ?? undefined;

  const tryResolveExternal = async (): Promise<ResolvedCandidate[]> => {
    try {
      const ext = await api.file.resolveExternal({
        token: clean,
        sessionId: effectiveSessionId,
      });
      if (ext.path) {
        return [{ path: ext.path, relativePath: ext.path }];
      }
      if (ext.candidates.length > 0) {
        return ext.candidates.map((p) => ({ path: p, relativePath: p }));
      }
    } catch {
      // transport unavailable (web shell / IPC hiccup)
    }
    return [];
  };

  // 0) Authoritative main-side resolution — the same pipeline the terminal
  //    panel uses for printed paths: exact stat for path-shaped tokens plus a
  //    bounded same-basename walk for bare names, so `index.ts` resolves
  //    straight to the only `index.ts` (open immediately) or yields the full
  //    candidate list for the picker, never a substring-ranked guess.
  if (projectPath && !clean.startsWith("~/")) {
    try {
      const r = await api.terminal.resolvePath({ projectPath, path: clean });
      if (r.path) {
        if (isUnderKnownProject(r.path, projectPath)) {
          return [{ path: r.path, relativePath: relativeOrSelf(r.path, projectPath) }];
        }
        // Outside known projects: only accept if main's external read guard admits it.
        const { viewable } = await api.file.isViewable({ filePath: r.path }).catch(() => ({ viewable: false }));
        if (viewable) {
          return [{ path: r.path, relativePath: r.path }];
        }
      }
      if (r.candidates.length > 0) {
        return r.candidates.map((p) => ({ path: p, relativePath: relativeOrSelf(p, projectPath) }));
      }
    } catch {
      // transport unavailable (web shell / IPC hiccup) -> search-based strategies below
    }
  }

  // 1) Absolute path or ~/ home-relative path.
  if (isAbsolutePath(clean) || clean.startsWith("~/")) {
    if (isUnderKnownProject(clean, projectPath)) {
      return [{ path: clean, relativePath: relativeOrSelf(clean, projectPath) }];
    }
    // Outside known projects — check readable external artifacts / managed dirs.
    return tryResolveExternal();
  }

  if (!projectPath) {
    // Relative/bare token without a project root — check session external artifacts.
    return tryResolveExternal();
  }

  const norm = normalizeRel(clean);

  // 2) Project-relative path: look for an exact relativePath match.
  //    Query the basename (search matches basename OR relativePath), then
  //    pick the entry whose relativePath equals our token.
  try {
    const base = basename(norm) || norm;
    const res = await api.file.search({ projectPath, query: base, limit: SEARCH_LIMIT });
    const exact = res.files.find((f) => normalizeRel(f.relativePath) === norm);
    if (exact) {
      return [{ path: exact.path, relativePath: exact.relativePath }];
    }
    // Also try the joined absolute path as a containment check fallback —
    // some files may be excluded from search (ignored entries) but still
    // openable. We can't stat from the renderer, but if the search returned
    // a candidate whose path ends with our relative segment, treat as found.
    const suffix = norm;
    const suffixMatch = res.files.find(
      (f) => f.path.endsWith(suffix) || f.path.endsWith("/" + suffix),
    );
    if (suffixMatch) {
      return [{ path: suffixMatch.path, relativePath: suffixMatch.relativePath }];
    }
  } catch {
    // search failure -> fall through to ambiguous lookup
  }

  // 3) Ambiguous / partial path: rank search results by relevance.
  const projectHits = await resolveAmbiguous(clean, projectPath);
  if (projectHits.length > 0) return projectHits;

  // 4) Fallback: match against session external artifacts (e.g. a bare filename
  //    like `process-scroll-design.html` written outside the project root).
  return tryResolveExternal();
}

/** Substring-search and rank candidates for a partial path token. */
async function resolveAmbiguous(
  token: string,
  projectPath: string,
): Promise<ResolvedCandidate[]> {
  let files: { name: string; path: string; relativePath: string }[] = [];
  try {
    const res = await api.file.search({ projectPath, query: token, limit: SEARCH_LIMIT });
    files = res.files;
  } catch {
    return [];
  }

  const lower = token.toLowerCase();
  const base = basename(token).toLowerCase();

  const scored = files
    .map((f) => {
      const nameLower = f.name.toLowerCase();
      const relLower = normalizeRel(f.relativePath).toLowerCase();
      let score = 0;
      if (nameLower === base) score += 100; // exact basename match
      else if (nameLower.endsWith(base)) score += 60; // basename ends with token
      else if (relLower === lower) score += 90; // exact relative path
      else if (relLower.endsWith(lower)) score += 50; // relative ends with token
      else if (nameLower.includes(base)) score += 30; // basename contains
      // Tiebreak: shallower (shorter relative path) first.
      score -= Math.min(f.relativePath.length, 99) / 100;
      return { f, score };
    })
    .sort((a, b) => b.score - a.score);

  // Deduplicate by path, keep top N.
  const seen = new Set<string>();
  const out: ResolvedCandidate[] = [];
  for (const { f } of scored) {
    if (seen.has(f.path)) continue;
    seen.add(f.path);
    out.push({ path: f.path, relativePath: f.relativePath });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

/** Relative path of `abs` against `root`, falling back to `abs` itself. */
function relativeOrSelf(abs: string, root: string | null | undefined): string {
  if (!root) return abs;
  const normAbs = abs.replace(/\\/g, "/");
  const normRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normAbs.startsWith(normRoot + "/")) return normAbs.slice(normRoot.length + 1);
  return abs;
}

// ── Text splitting (render-time, synchronous) ─────────────────────────

/** A text segment is either plain text or a path token to be linkified.
 *  Path tokens carry an optional location absorbed from a `:line[:col]`
 *  suffix (`src/a.ts:42`) or a GitHub-style `#L133[-L152]` anchor
 *  (`src/a.ts#L133-L152`) so the click can jump straight to the position,
 *  mirroring the terminal panel. `endLine` turns the jump into a range
 *  highlight (GitHub's `#L133-L152` behavior). */
export type TextSegment =
  | { kind: "text"; text: string }
  | { kind: "path"; token: string; line?: number; column?: number; endLine?: number };

/** Trailing `:line[:col]` on a matched token — the Windows-absolute branch's
 *  char class admits `:`, so `D:\x\a.ts:42` matches with the suffix inside.
 *  Digits are bounded so times (`10:30`) and ports can't sneak in. */
const TRAILING_LINE_COL_RE = /:(\d{1,6})(?::(\d{1,6}))?$/;
/** Same suffix sitting in the prose right after the match (all other regex
 *  branches stop before `:`). */
const LINE_COL_PREFIX_RE = /^:(\d{1,6})(?::(\d{1,6}))?/;

/** GitHub-style line anchor immediately following a path token in prose:
 *  `src/a.ts#L133` / `src/a.ts#L133-L152` (case-insensitive `L`). */
const LINE_FRAGMENT_PREFIX_RE = /^#L(\d{1,6})(?:-L?(\d{1,6}))?(?![\d])/i;

function splitTrailingLineCol(token: string): { token: string; line?: number; column?: number } {
  const m = TRAILING_LINE_COL_RE.exec(token);
  if (!m) return { token };
  return {
    token: token.slice(0, m.index),
    line: Number(m[1]),
    column: m[2] !== undefined ? Number(m[2]) : undefined,
  };
}

/** True when the matched token sits inside a URL (`https://...`, `wss://...`)
 *  or email/SSH-style `@` token (`foo@bar.com`, `@scope/pkg/file.ts`). */
function hasUrlOrEmailPrefix(text: string, start: number): boolean {
  let i = start - 1;
  while (i >= 0 && !/[\s"'`<>()[\]{}。，、；：!?,）】》」』=]/.test(text[i])) {
    i -= 1;
  }
  const prefix = text.slice(i + 1, start);
  if (!prefix) return false;
  if (/[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(prefix)) return true;
  if (/^mailto:/i.test(prefix)) return true;
  return prefix.includes("@");
}

/**
 * Split a string into plain-text and path-token segments. Pure & synchronous
 * — safe to call during render on every text node. Only linkifies tokens that
 * pass the path-likeness checks (slash + extension, or bare filename with a
 * recognised extension, or an absolute path).
 */
export function splitTextByPathTokens(text: string): TextSegment[] {
  if (!text) return [];
  const out: TextSegment[] = [];
  let last = 0;
  PATH_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PATH_TOKEN_RE.exec(text)) !== null) {
    const rawToken = m[0];
    const start = m.index;
    // Absorb a `:line[:col]` location suffix. Windows-branch tokens can
    // swallow it into the match (their char class allows `:`); every other
    // branch stops before the colon, so pick it up from the prose that
    // follows. The suffix becomes the jump target, the token stays a clean
    // path. Stripping must leave a valid path — `D:\a:b`-style NTFS names
    // are rare enough that treating a numeric tail as a line number is the
    // better bet.
    const stripped = splitTrailingLineCol(rawToken);
    let token = rawToken;
    let line = stripped.line;
    let column = stripped.column;
    let endLine: number | undefined;
    let consumed = rawToken.length;
    if (line !== undefined && stripped.token && isLikelyPathToken(stripped.token)) {
      token = stripped.token;
    } else if (line === undefined) {
      const lc = LINE_COL_PREFIX_RE.exec(text.slice(start + rawToken.length));
      if (lc) {
        line = Number(lc[1]);
        column = lc[2] !== undefined ? Number(lc[2]) : undefined;
        consumed = rawToken.length + lc[0].length;
      } else {
        // GitHub-style `#L133[-L152]` anchor in the prose right after the
        // token (`src/a.ts#L133-L152`): absorb it into the link so the whole
        // anchor resolves as one path (a fragment left as text would render
        // as stray punctuation, and the token alone still resolves).
        const frag = LINE_FRAGMENT_PREFIX_RE.exec(text.slice(start + rawToken.length));
        if (frag) {
          const parsed = Number(frag[1]);
          const parsedEnd = frag[2] !== undefined ? Number(frag[2]) : undefined;
          if (parsed > 0) {
            line = parsed;
            if (parsedEnd !== undefined && parsedEnd >= parsed) endLine = parsedEnd;
            consumed = rawToken.length + frag[0].length;
          }
        }
      }
    }
    // An absolute POSIX match (`/KB/KC/KD`) immediately preceded by a word or
    // path char (`KA/KB/KC/KD`, `https://host/a/b/c`, `//unc/a/b`) is a tail
    // slice of a slash-separated token or URL, never an independent root path.
    if (token.startsWith("/") && start > 0 && /[A-Za-z0-9._\-@~/\\]/.test(text[start - 1])) {
      continue;
    }
    // Same guard for Windows drive letters inside identifiers (`myVarC:/a/b`).
    if (/^[A-Za-z]:[\\/]/.test(token) && start > 0 && /[A-Za-z0-9._\-]/.test(text[start - 1])) {
      continue;
    }
    // Validate the candidate so we don't linkify version strings or identifiers.
    if (!isLikelyPathToken(token)) {
      continue; // skip — but don't consume; regex will advance naturally
    }
    // Reject matches embedded inside URLs (`https://...`, `wss://...`) or
    // `@`-prefixed tokens (`foo@bar.com`, `@scope/pkg/a.ts`).
    if (hasUrlOrEmailPrefix(text, start)) {
      continue;
    }
    // Bare tokens immediately followed by `(` are method/function calls
    // (`res.json()`, `el.html()`, `el.css()`), not filenames.
    if (!/[\\/]/.test(token) && text[start + consumed] === "(") {
      continue;
    }
    if (start > last) out.push({ kind: "text", text: text.slice(last, start) });
    out.push({ kind: "path", token, line, column, endLine });
    last = start + consumed;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

/** Final validation gate for a regex match: decide if it's really a path. */
function isLikelyPathToken(token: string): boolean {
  // file:// URI — validate the decoded filesystem path underneath.
  if (/^file:\/\//i.test(token)) {
    const decoded = fileHrefToPath(token);
    return decoded !== token && isLikelyPathToken(decoded);
  }
  // Absolute POSIX: require a recognised extension (with >=2 segments) OR a
  // real POSIX root prefix when extensionless (depth >= 3), avoiding API
  // routes like `/api/v1/users`.
  if (token.startsWith("/")) {
    const segs = token.split("/").filter(Boolean);
    if (segs.length >= 2 && isBareFilenameWithExt(segs[segs.length - 1], true)) return true;
    if (segs.length >= 3 && POSIX_ROOT_PREFIXES.has(segs[0])) return true;
    return false;
  }
  // Windows absolute.
  if (/^[A-Za-z]:[\\/]/.test(token)) {
    return token.split(/[\\/]/).filter(Boolean).length >= 2;
  }
  // Relative with slash + extension.
  if (/[\\/]/.test(token)) {
    return isBareFilenameWithExt(token, true);
  }
  // Bare filename with extension.
  return isBareFilenameWithExt(token, false);
}

/** Build the absolute path a relative token would have under a project root.
 *  Exported for callers (e.g. tool cards) that already hold an absolute path
 *  and just need the join helper. */
export function joinProjectPath(projectPath: string, rel: string): string {
  return joinPath(projectPath, rel);
}
