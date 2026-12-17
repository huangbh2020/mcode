/**
 * Markdown rendering with syntax highlighting (Shiki + codeDiffs),
 * KaTeX math, and code-block output caching (FNV-1a + LRU).
 *
 * Performance layering:
 *  - react-markdown for the base markdown→React pipeline.
 *  - remark-math + rehype-katex for LaTeX math ($...$ / $$...$$).
 *  - Shiki for fenced-code-block highlighting (+ diff annotations via
 *    transformerNotationDiff).
 *  - code-html cache (fnv1a hash → shiki HTML) to avoid re-highlighting.
 *  - useDeferredValue is applied at the MessageBlocks layer, not here.
 *
 * Security: react-markdown escapes raw HTML by default, so we never need
 * DOMPurify. The only `dangerouslySetInnerHTML` usage is for shiki-generated
 * code-block HTML, which is produced from known content (the code text) and
 * is thus safe by construction.
 */
import { memo, useState, useEffect, useMemo, useRef, createContext, useContext } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { copyText } from "@renderer/lib/clipboard.js";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconArrowsMaximize, IconCheck, IconChevronDown, IconChevronUp, IconCopy, IconLoader2 } from "@renderer/lib/icons.js";
import type { Components } from "react-markdown";
import { codeCacheKey, getCodeHtml, setCodeHtml } from "@renderer/lib/markdownCache.js";
import { fileHrefToPath, isAbsolutePath, isLocalFileHref, splitLocalHrefFragment, splitTextByPathTokens } from "@renderer/lib/fileLink.js";
import { FILE_PATH_LINK_CLASS, rehypePathInline } from "@renderer/lib/markdownPathLinks.js";
import { FILE_CITATION_CLASS, rehypeFileCitations } from "@renderer/lib/markdownFileCitations.js";
import { fileCitationLocation, preprocessFileCitations, type FileCitation } from "@renderer/lib/fileCitation.js";
import { BUILT_IN_COMMANDS } from "@renderer/lib/slashCommands.js";
import { basename, resolveRelativePath } from "@renderer/lib/path.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { api } from "@renderer/lib/api.js";
import { FileLink, FILE_LINK_FACE_CLASS } from "./FileLink.js";
import { ScheduledTaskApprovalCard } from "./ScheduledTaskApprovalCard.js";
import { MermaidBlock } from "./MermaidBlock.js";
import { ImageWithPreview } from "@renderer/components/ui/image-preview.js";
import { Dialog } from "@renderer/components/ui/dialog.js";

// ── Lazy highlighter singleton ────────────────────────────────────────
// Initialised on first encounter of a fenced code block; kept alive for the
// lifetime of the page. Dual-theme (light / dark) resolved via CSS class.
import type { Highlighter, BundledLanguage, BundledTheme, ShikiTransformer } from "shiki";

type ShikiHighlighter = Highlighter;

let highlighterPromise: Promise<ShikiHighlighter> | null = null;
let highlighterInstance: ShikiHighlighter | null = null;
let diffTransformerInstance: ShikiTransformer | null = null;

/** Languages we bundle eagerly (the ones Claude uses most). */
const EAGER_LANGS: BundledLanguage[] = [
  "typescript", "javascript", "jsx", "tsx",
  "python", "bash", "shell",
  "json", "markdown", "md", "yaml", "yml",
  "html", "css", "scss", "less", "sql", "xml", "diff",
  "vue", "svelte",
  "rust", "go", "java", "c", "cpp", "csharp",
  "ruby", "php", "swift", "kotlin",
  "docker", "dockerfile",
  "graphql", "gql",
  "ini", "toml", "makefile",
];

/**
 * Map common language aliases used in markdown fences to canonical Shiki
 * language ids. When a `resolveLang` falls back to "text" the code block
 * is rendered as plain monospace (no highlighting) instead of crashing.
 */
const LANG_ALIAS: Record<string, string> = {
  sh: "shell", zsh: "shell", fish: "shell",
  powershell: "shell", ps: "shell", cmd: "shell", dos: "shell", batch: "shell",
  mjs: "javascript", cjs: "javascript", es: "javascript", es6: "javascript",
  ts: "typescript",
  py: "python",
  mdx: "markdown",
  jsonc: "json", json5: "json",
  yml: "yaml",
  scss: "css", less: "css", sass: "css", stylus: "css",
  cc: "cpp", cxx: "cpp", hh: "cpp", hpp: "cpp",
  h: "c",
  containerfile: "dockerfile",
};

/** Module-level static remark/rehype plugin lists to avoid re-instantiating the unified pipeline on every render. */
const DEFAULT_REMARK_PLUGINS = [remarkGfm, remarkMath];
/** One instance: the citation plugin closes over nothing (citations travel
 *  in FileCitationContext), so its identity is stable across renders. */
const FILE_CITATIONS_PLUGIN = rehypeFileCitations();
const PATH_INLINE_PLUGIN = rehypePathInline();
const DEFAULT_REHYPE_PLUGINS = [rehypeKatex, FILE_CITATIONS_PLUGIN];

/** Module-level cache for compiled `/skill` rehype plugins keyed by the
 *  memoized `skillNames` array reference so hundreds of message blocks share
 *  one regex + plugin instance instead of recompiling per block. */
const skillPluginCache = new WeakMap<
  ReadonlyArray<string>,
  ReturnType<typeof rehypeSkillInline>
>();

function getCachedSkillPlugin(
  skillNames: ReadonlyArray<string> | undefined,
): ReturnType<typeof rehypeSkillInline> | null {
  if (!skillNames || skillNames.length === 0) return null;
  let plugin = skillPluginCache.get(skillNames);
  if (!plugin) {
    const escaped = skillNames
      .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .sort((a, b) => b.length - a.length);
    plugin = rehypeSkillInline(new RegExp(`/(${escaped.join("|")})(?![A-Za-z0-9_-])`, "g"));
    skillPluginCache.set(skillNames, plugin);
  }
  return plugin;
}

/** Resolve a markdown code-fence language tag to a Shiki language id.
 *  Falls back to "text" when the language is unknown, effectively disabling
 *  highlighting for that block. */
function resolveLang(tag: string): string {
  if (!tag || tag === "text" || tag === "none" || tag === "plain") return "text";
  if (EAGER_LANGS.includes(tag as BundledLanguage)) return tag;
  return LANG_ALIAS[tag] ?? "text";
}

function ensureHighlighter(): Promise<ShikiHighlighter> {
  if (highlighterInstance) return Promise.resolve(highlighterInstance);
  if (highlighterPromise) return highlighterPromise;
  highlighterPromise = Promise.all([
    import("shiki"),
    import("@shikijs/transformers"),
  ]).then(async ([{ createHighlighter }, { transformerNotationDiff }]) => {
    diffTransformerInstance = transformerNotationDiff();
    const hl = await createHighlighter({
      // github-dark-default (#0d1117 bg) matches the app's deep dark surface
      // better than github-dark (#24292e), so code blocks blend into the
      // stream instead of punching out as a brighter island. Its token
      // palette is also brighter/more saturated, improving legibility.
      themes: ["github-light", "github-dark-default"],
      langs: EAGER_LANGS,
    });
    highlighterInstance = hl;
    return hl;
  });
  return highlighterPromise;
}

function currentTheme(): BundledTheme {
  if (typeof document !== "undefined") {
    return document.documentElement.classList.contains("dark") ? "github-dark-default" : "github-light";
  }
  return "github-dark-default";
}

export interface HighlightedCodeToken {
  content: string;
  color?: string;
}

const FILE_EXT_TO_SHIKI_LANG: Record<string, string> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  json5: "json",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  py: "python",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  sh: "shell",
  bash: "bash",
  zsh: "shell",
  fish: "shell",
  ps1: "shell",
  cmd: "shell",
  bat: "shell",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  env: "ini",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  css: "css",
  scss: "scss",
  less: "less",
  sql: "sql",
  vue: "vue",
  svelte: "svelte",
  graphql: "graphql",
  gql: "graphql",
  dockerfile: "dockerfile",
  diff: "diff",
  patch: "diff",
};

/** Resolve a file path (basename or extension) to a canonical Shiki language id. */
export function shikiLangForFilePath(filePath: string | undefined): string {
  if (!filePath) return "text";
  const norm = filePath.replace(/\\/g, "/");
  const base = (norm.slice(norm.lastIndexOf("/") + 1) || norm).toLowerCase();
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile";
  if (base === "makefile" || base === "gnumakefile") return "makefile";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "text";
  const ext = base.slice(dot + 1);
  return resolveLang(FILE_EXT_TO_SHIKI_LANG[ext] ?? ext);
}

/** Synchronous Shiki line tokenization when the shared highlighter singleton
 *  is already warmed up. Returns `null` if the highlighter has not finished
 *  loading yet or if the language resolves to plain text. */
export function highlightCodeLinesSync(
  code: string,
  lang: string,
  isDark: boolean,
): HighlightedCodeToken[][] | null {
  if (!highlighterInstance) return null;
  const resolved = resolveLang(lang);
  if (resolved === "text") return null;
  const theme: BundledTheme = isDark ? "github-dark-default" : "github-light";
  const result = highlighterInstance.codeToTokens(code, {
    lang: resolved as BundledLanguage,
    theme,
  });
  return result.tokens.map((line) =>
    line.map((tok) => ({ content: tok.content, color: tok.color })),
  );
}

/** Highlight raw source code into per-line Shiki tokens (reusing the shared
 *  singleton highlighter). Used by the mobile FileViewer and inline chat
 *  DiffView so files containing triple backticks never break markdown code
 *  fences and render with true line numbers. */
export async function highlightCodeLines(
  code: string,
  lang: string,
  isDark: boolean,
): Promise<HighlightedCodeToken[][]> {
  const hl = await ensureHighlighter();
  const resolved = resolveLang(lang);
  const theme: BundledTheme = isDark ? "github-dark-default" : "github-light";
  const result = hl.codeToTokens(code, {
    lang: resolved as BundledLanguage,
    theme,
  });
  return result.tokens.map((line) =>
    line.map((tok) => ({ content: tok.content, color: tok.color })),
  );
}

// ── Helpers ───────────────────────────────────────────────────────────

function extractText(node: unknown): string {
  if (node == null || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (typeof node === "object" && "props" in node) {
    return extractText((node as { props: { children?: unknown } }).props.children);
  }
  return "";
}

function extractLanguage(className?: string): string {
  const match = /language-(\w+)/.exec(className ?? "");
  return match?.[1] ?? "text";
}

function isFencedCode(className?: string): boolean {
  return /language-\w+/.test(className ?? "");
}

/** Minimal HTML entity escaping for the safe fallback path. */
function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ── Copy button ───────────────────────────────────────────────────────

/** Collapsed height of a fenced code block before the user clicks 展开
 *  (taller blocks preview-scroll inside this box). */
const CODE_COLLAPSE_MAX_PX = 360;

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const { t } = useI18n();
  return (
    <button
      onClick={() => {
        void copyText(text).then((ok) => {
          if (!ok) return;
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        });
      }}
      className={cn(
        "inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors",
        "text-content-subtle hover:bg-surface-hover/60 hover:text-content-muted",
      )}
      title={t("chatStream.copyCode")}
    >
      {copied ? (<><IconCheck size={10} /> {t("common.copied")}</>) : (<><IconCopy size={10} /> {t("common.copy")}</>)}
    </button>
  );
}

// ── Rehype plugin: inline skill/command highlighting ──────────────────
//
// react-markdown v10 does NOT support a `text` component override — text
// nodes are passed through as raw strings by hast-util-to-jsx-runtime. So
// we intercept at the hast level: this plugin walks the tree, finds `text`
// nodes that contain `/skillName` references (outside code/pre), and
// replaces them with styled `<span class="skill-pill-inline">` element
// nodes. react-markdown then renders these normally.
//
// This is the standard unified/rehype pattern — the same approach used by
// rehype-katex, rehype-autolink-headings, etc.

/** Minimal hast node shape — we only need these fields. */
interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  position?: { start?: { line?: number }; end?: { line?: number } };
}

const SOURCE_LINE_TAGS = new Set([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "ul",
  "ol",
  "blockquote",
  "pre",
  "table",
  "tr",
  "th",
  "td",
]);

function walkSourceLines(nodes: HastNode[]): void {
  for (const node of nodes) {
    if (
      node.type === "element" &&
      node.tagName &&
      SOURCE_LINE_TAGS.has(node.tagName) &&
      node.position?.start?.line != null
    ) {
      node.properties = {
        ...(node.properties ?? {}),
        dataSourceStart: node.position.start.line,
        dataSourceEnd: node.position.end?.line ?? node.position.start.line,
      };
    }
    if (node.children) walkSourceLines(node.children);
  }
}

/** Annotates block elements with `data-source-start` / `data-source-end` from
 *  remark's AST position so preview annotations map back to exact .md lines. */
function rehypeSourceLines() {
  return function sourceLinesPlugin() {
    return function transformer(tree: HastNode) {
      if (tree.children) walkSourceLines(tree.children);
    };
  };
}

const SOURCE_LINES_PLUGIN = rehypeSourceLines();

/** True when the element is a `<code>` or `<pre>` — text inside should
 *  never be linkified. */
function isCodeElement(node: HastNode): boolean {
  return node.type === "element" && (node.tagName === "code" || node.tagName === "pre");
}

const BUILT_IN_COMMAND_NAMES = new Set(BUILT_IN_COMMANDS.map((c) => c.name));

/** Split a text value by skill/command references, producing an array of
 *  text nodes and styled span elements that mirror the composer's skill
 *  pill (`✦ /name` in accent color) and command pill (`⌘ /name` in violet
 *  monospace). Returns [] when nothing matched, so the caller can keep the
 *  original node untouched. */
function transformTextBySkills(value: string, skillRe: RegExp): HastNode[] {
  skillRe.lastIndex = 0;
  const nodes: HastNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = skillRe.exec(value)) !== null) {
    const start = m.index;
    const name = m[1];
    if (start > last) {
      nodes.push({ type: "text", value: value.slice(last, start) });
    }
    const isCommand = BUILT_IN_COMMAND_NAMES.has(name);
    nodes.push({
      type: "element",
      tagName: "span",
      properties: {
        className: [isCommand ? "command-pill-inline" : "skill-pill-inline"],
        title: isCommand ? `/${name}` : `Skill: /${name}`,
      },
      children: [
        {
          type: "element",
          tagName: "span",
          properties: {
            className: [isCommand ? "command-pill-inline-glyph" : "skill-pill-inline-glyph"],
            ariaHidden: true,
          },
          children: [{ type: "text", value: isCommand ? "⌘" : "✦" }],
        },
        { type: "text", value: `/${name}` },
      ],
    });
    last = start + m[0].length;
  }
  if (nodes.length === 0) return []; // no match — caller keeps original
  if (last < value.length) {
    nodes.push({ type: "text", value: value.slice(last) });
  }
  return nodes;
}

/** Recursively walk hast children, replacing text nodes (outside code/pre)
 *  with skill-highlighted element nodes. Returns a new children array. */
function walkAndTransform(children: HastNode[], skillRe: RegExp, inCode: boolean): HastNode[] {
  const out: HastNode[] = [];
  for (const child of children) {
    if (child.type === "text" && !inCode && child.value && child.value.includes("/")) {
      const transformed = transformTextBySkills(child.value, skillRe);
      if (transformed.length > 0) {
        out.push(...transformed);
      } else {
        out.push(child);
      }
    } else if (child.type === "element" && child.children) {
      out.push({
        ...child,
        children: walkAndTransform(child.children, skillRe, inCode || isCodeElement(child)),
      });
    } else if (child.children) {
      out.push({ ...child, children: walkAndTransform(child.children, skillRe, inCode) });
    } else {
      out.push(child);
    }
  }
  return out;
}

/** Create a rehype plugin that highlights inline skill/command references.
 *  The plugin closes over `skillRe` so it can be recreated when the set of
 *  known skills changes. */
function rehypeSkillInline(skillRe: RegExp) {
  return function skillInlinePlugin() {
    return function transformer(tree: HastNode) {
      if (tree.children) {
        tree.children = walkAndTransform(tree.children, skillRe, false);
      }
    };
  };
}

// ── Rehype plugin: inline @-file mention pills (issue #22) ────────────
//
// Same hast-level strategy as the skill pill above: user messages whose
// composer pick kept a lightweight `@<basename>` marker render that marker
// as a styled span (hover title = full path). The name→path map comes from
// the message's inlined file attachments, so only markers that actually
// reference a file of THIS message get pillified — a stray `@foo` in
// hand-typed prose stays plain text.

/** Split a text value by `@<name>` file markers, producing text nodes and
 *  styled span elements. Returns [] when nothing matched. */
function transformTextByFileMentions(
  value: string,
  fileRe: RegExp,
  titleByMarker: Map<string, string>,
): HastNode[] {
  fileRe.lastIndex = 0;
  const nodes: HastNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = fileRe.exec(value)) !== null) {
    const start = m.index;
    const marker = m[0];
    const title = titleByMarker.get(marker);
    if (title === undefined) continue; // defensive — regex only matches known names
    if (start > last) {
      nodes.push({ type: "text", value: value.slice(last, start) });
    }
    nodes.push({
      type: "element",
      tagName: "span",
      properties: { className: ["file-pill-inline"], title },
      children: [{ type: "text", value: marker }],
    });
    last = start + marker.length;
  }
  if (nodes.length === 0) return [];
  if (last < value.length) {
    nodes.push({ type: "text", value: value.slice(last) });
  }
  return nodes;
}

/** Recursive walk mirroring walkAndTransform, but for file-mention pills
 *  (the per-match title map makes a shared walker awkward). */
function walkAndTransformFileMentions(
  children: HastNode[],
  fileRe: RegExp,
  titleByMarker: Map<string, string>,
  inCode: boolean,
): HastNode[] {
  const out: HastNode[] = [];
  for (const child of children) {
    if (child.type === "text" && !inCode && child.value && child.value.includes("@")) {
      const transformed = transformTextByFileMentions(child.value, fileRe, titleByMarker);
      if (transformed.length > 0) {
        out.push(...transformed);
      } else {
        out.push(child);
      }
    } else if (child.type === "element" && child.children) {
      out.push({
        ...child,
        children: walkAndTransformFileMentions(
          child.children,
          fileRe,
          titleByMarker,
          inCode || isCodeElement(child),
        ),
      });
    } else if (child.children) {
      out.push({ ...child, children: walkAndTransformFileMentions(child.children, fileRe, titleByMarker, inCode) });
    } else {
      out.push(child);
    }
  }
  return out;
}

/** Create a rehype plugin that pillifies inline `@<name>` file-mention
 *  markers. Closes over the regex + title map, recreated when the set of
 *  inlined files changes. */
function rehypeFileInline(fileRe: RegExp, titleByMarker: Map<string, string>) {
  return function fileInlinePlugin() {
    return function transformer(tree: HastNode) {
      if (tree.children) {
        tree.children = walkAndTransformFileMentions(tree.children, fileRe, titleByMarker, false);
      }
    };
  };
}

// ── Model-emitted file citations (`::zcode-file-citation{…}`) ─────────
//
// Some third-party models cite files with the inline markup of the agent
// harness they were trained on. The citations are lifted out of the source
// before parsing (lib/fileCitation.ts — the path inside would not survive
// Markdown's backslash escapes), the rehype plugin in
// lib/markdownFileCitations.ts turns each placeholder into a placeholder
// span, and the `span` override below swaps that for this chip: file-type
// icon + name, the spreadsheet excerpt when there is one, clickable through
// the same FileLink resolution as any other path in a reply.

/** The citations lifted from the current source, by placeholder index.
 *  null wherever nothing was lifted — every Markdown surface but chat. */
const FileCitationContext = createContext<readonly FileCitation[] | null>(null);

function FileCitationChip({ citation, projectPath }: { citation: FileCitation; projectPath: string | null }) {
  const location = fileCitationLocation(citation);
  return (
    <FileLink
      chip
      token={citation.path}
      projectPath={projectPath}
      title={citation.path}
      display={
        <>
          <FileTypeIcon path={citation.path} size={12} className="shrink-0" />
          <span className="truncate underline underline-offset-2">
            {basename(citation.path)}
          </span>
          {location && <span className="shrink-0 text-content-subtle text-[11px] no-underline">· {location}</span>}
        </>
      }
    />
  );
}

// ── react-markdown component overrides ────────────────────────────────

/**
 * Project root of the session whose message is being rendered — consumed by
 * the `a`/`img` overrides to resolve local file links. A context (not a
 * `buildComponents` argument) keeps the components object identity stable
 * across project switches, so code-block collapse state survives.
 */
const MarkdownProjectContext = createContext<string | null>(null);

/** Indicates whether the markdown content is actively streaming. */
const MarkdownStreamingContext = createContext(false);

/**
 * Absolute directory that relative local paths in links/images resolve
 * against. Set ONLY by contexts that know the source file's location (the
 * IDE's .md preview passes the previewed file's directory); chat leaves it
 * null, so relative refs keep the search-based FileLink resolution and local
 * images render as chips instead of inline `<img>`.
 */
const MarkdownBaseDirContext = createContext<string | null>(null);

/** data-URL cache for local images referenced by markdown. Promise-valued so
 *  concurrent renders of the same path share one IPC read; failures are
 *  cached too (as "") so a re-render doesn't spam the backend. FIFO-capped so
 *  a long session can't grow it unboundedly. Cached data URLs may go stale if
 *  the image file is rewritten in place — acceptable for a preview pane
 *  (re-opening the file reloads the pane but reuses bytes; remount of the app
 *  clears). */
const mdImageDataUrls = new Map<string, Promise<string>>();
const MD_IMAGE_CACHE_CAP = 60;

function loadMarkdownImageDataUrl(filePath: string): Promise<string> {
  const cached = mdImageDataUrls.get(filePath);
  if (cached) return cached;
  const promise = api.file
    .readBinary({ filePath })
    .then(({ dataUrl }) => dataUrl)
    .catch(() => "");
  mdImageDataUrls.set(filePath, promise);
  if (mdImageDataUrls.size > MD_IMAGE_CACHE_CAP) {
    const oldest = mdImageDataUrls.keys().next().value;
    if (oldest !== undefined) mdImageDataUrls.delete(oldest);
  }
  return promise;
}

/**
 * Inline local image for markdown contexts that HAVE a base directory (the
 * IDE's .md preview). Loads bytes via `file.readBinary` (main-side path guard
 * applies) and renders a real `<img>` from a data: URL — the webview cannot
 * fetch drive-letter/relative URLs directly. Loading shows the alt text with
 * a spinner; a failed read (missing file / outside known roots) degrades to
 * the clickable file chip.
 */
function MarkdownLocalImage({
  filePath,
  projectPath,
  alt,
}: {
  filePath: string;
  projectPath: string | null;
  alt: string;
}) {
  // null = loading, "" = failed, otherwise a data: URL.
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setDataUrl(null);
    loadMarkdownImageDataUrl(filePath).then((url) => {
      if (!cancelled) setDataUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [filePath]);

  if (dataUrl === null) {
    return (
      <span className="my-[var(--chat-md-gap-xs)] inline-flex items-center gap-1 align-middle text-content-subtle [font-size:var(--chat-fs-xs)]">
        <IconLoader2 size={12} className="animate-spin" />
        {alt}
      </span>
    );
  }
  if (!dataUrl) {
      return (
        <span className="my-[var(--chat-md-gap-xs)] inline-flex max-w-full items-center gap-1 rounded border border-edge/60 bg-surface-muted/60 px-1.5 py-0.5 align-middle text-content-muted [font-size:var(--chat-fs-xs)]">
          <FileLink
            token={filePath}
            projectPath={projectPath}
            display={alt || undefined}
          />
        </span>
      );
  }
  return (
    <span className="my-[var(--chat-md-gap-xs)] inline-block align-middle">
      <ImageWithPreview
        src={dataUrl}
        alt={alt}
        maxThumbnailHeight={420}
        maxThumbnailWidth={720}
      />
    </span>
  );
}

/**
 * Preserve local-file paths in link/image URLs. react-markdown's default
 * sanitizer treats `D:/...` as an unknown protocol (`d`) and `file://` as
 * unsafe, rewriting BOTH to "" — the anchor then carries `href=""` and
 * clicking it re-opens the app's own origin (dev: http://localhost:5173/)
 * in the system browser via the main window's window-open guard. Web URLs
 * keep the default behavior (http/https/mailto preserved, `javascript:` etc.
 * stripped).
 */
function urlTransform(url: string): string {
  if (isLocalFileHref(url)) return url;
  return defaultUrlTransform(url);
}

/**
 * Vestigial: formerly consumed by the `text` component override (now removed)
 * to skip path linkification inside code. Code-context skipping now happens
 * in the `rehypeSkillInline` plugin via {@link isCodeElement}. Kept because
 * the `code`/`pre` overrides below still wrap children in a Provider (harmless).
 */
const CodeContext = createContext(false);
const useInCode = () => useContext(CodeContext);

/** True while rendering children of a markdown `<a>` link. Inline `<code>`
 *  checks this so `` [`file.html`](https://... or file:///...) `` never wraps
 *  its label in an inner `FileLink` that swallows clicks with `stopPropagation`
 *  and discards the outer anchor's href. */
const InLinkContext = createContext(false);

/** Append unhighlighted trailing lines straight inside Shiki's `<pre><code>`
 *  so streaming characters appear at 0ms latency on the same line grid without
 *  flashing the previously highlighted lines back to monochrome. */
function appendPendingLinesToShikiHtml(baseHtml: string, pendingSuffix: string): string {
  if (!pendingSuffix) return baseHtml;
  const closeIdx = baseHtml.lastIndexOf("</code></pre>");
  if (closeIdx === -1) return baseHtml;
  const lines = pendingSuffix.split("\n");
  const escapedLines = lines
    .map((ln) => `<span class="line">${escapeHtml(ln)}</span>`)
    .join("\n");
  return `${baseHtml.slice(0, closeIdx)}\n${escapedLines}${baseHtml.slice(closeIdx)}`;
}

/** Highlight `code` with Shiki, falling back to plain text on grammar error. */
function highlightWithShiki(
  hl: ShikiHighlighter,
  code: string,
  lang: string,
  theme: BundledTheme,
): string {
  const transformers = diffTransformerInstance ? [diffTransformerInstance] : [];
  try {
    return hl.codeToHtml(code, { lang, theme, transformers });
  } catch {
    if (lang !== "text") {
      try {
        return hl.codeToHtml(code, { lang: "text", theme, transformers });
      } catch {
        /* fall through */
      }
    }
    return `<pre class="shiki fallback"><code>${escapeHtml(code)}</code></pre>`;
  }
}

/** Throttle cadence for highlighting completed prefix lines while a fenced
 *  code block is still streaming. Leading/trailing throttle (unlike debounce)
 *  keeps colors advancing steadily even under continuous 60 Hz token output. */
const STREAM_HIGHLIGHT_THROTTLE_MS = 220;

// Fenced code block: highlighted via shiki with copy button + lang label.
// Falls back to plain code when highlighting fails (unknown language etc.).
function ShikiCodeBlock({
  className,
  rawCode,
  childProps,
  sourceProps,
}: {
  className: string;
  rawCode: string;
  childProps?: { className?: string; children?: unknown };
  sourceProps?: Record<string, unknown>;
}) {
  const lang = resolveLang(extractLanguage(className));
  const streaming = useContext(MarkdownStreamingContext);

  // Lazy-init highlighter on first encounter of a fenced block.
  useMemo(() => {
    if (!highlighterInstance) {
      ensureHighlighter();
    }
  }, []);

  const theme = currentTheme();
  // Skip FNV-1a hashing and global LRU lookups while the block is actively
  // mutating every frame; settled blocks hit the cache synchronously in 0ms.
  const settledKey = useMemo(
    () => (streaming || !rawCode ? null : codeCacheKey(rawCode, lang, theme)),
    [rawCode, lang, theme, streaming],
  );

  const cachedHtml = useMemo(() => {
    if (!settledKey) return null;
    const cached = getCodeHtml(settledKey);
    return cached ? { __html: cached, key: settledKey } : null;
  }, [settledKey]);

  const [asyncHtml, setAsyncHtml] = useState<{ __html: string; key: string } | null>(null);
  // Latest highlighted prefix for streaming blocks (never written to the
  // global LRU cache so partial states don't evict completed historical blocks).
  const [streamHl, setStreamHl] = useState<{
    html: string;
    source: string;
    lang: string;
    theme: BundledTheme;
  } | null>(null);

  // Streaming throttled highlight: highlight complete lines before the final
  // newline every ~220ms and keep the previous HTML alive between ticks.
  const streamLatestRef = useRef({ stableCode: "", lang, theme });
  const streamLastDoneRef = useRef<{ source: string; lang: string; theme: BundledTheme } | null>(null);
  const streamTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const streamLastRunAtRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (streamTimerRef.current !== null) {
        clearTimeout(streamTimerRef.current);
        streamTimerRef.current = null;
      }
    };
  }, []);

  const lastNewlineIdx = streaming ? rawCode.lastIndexOf("\n") : -1;
  const stableStreamCode = lastNewlineIdx > 0 ? rawCode.slice(0, lastNewlineIdx) : "";

  useEffect(() => {
    streamLatestRef.current = { stableCode: stableStreamCode, lang, theme };
    if (!streaming) {
      if (streamTimerRef.current !== null) {
        clearTimeout(streamTimerRef.current);
        streamTimerRef.current = null;
      }
      return;
    }
    if (!stableStreamCode) return;
    const prev = streamLastDoneRef.current;
    if (prev && prev.source === stableStreamCode && prev.lang === lang && prev.theme === theme) {
      return;
    }
    if (streamTimerRef.current !== null) return;

    const elapsed = performance.now() - streamLastRunAtRef.current;
    const wait = elapsed >= STREAM_HIGHLIGHT_THROTTLE_MS ? 0 : STREAM_HIGHLIGHT_THROTTLE_MS - elapsed;
    streamTimerRef.current = setTimeout(() => {
      streamTimerRef.current = null;
      const snap = streamLatestRef.current;
      if (!snap.stableCode) return;
      streamLastRunAtRef.current = performance.now();
      void ensureHighlighter().then((hl) => {
        if (!mountedRef.current) return;
        const highlighted = highlightWithShiki(hl, snap.stableCode, snap.lang, snap.theme);
        streamLastDoneRef.current = {
          source: snap.stableCode,
          lang: snap.lang,
          theme: snap.theme,
        };
        setStreamHl({
          html: highlighted,
          source: snap.stableCode,
          lang: snap.lang,
          theme: snap.theme,
        });
      });
    }, wait);
  }, [streaming, stableStreamCode, lang, theme]);

  // Settled asynchronous highlighting: runs once when the block finishes
  // streaming (or mounts from history with a cache miss), caching the result.
  useEffect(() => {
    if (streaming || !rawCode || !settledKey || cachedHtml) return;

    let cancelled = false;
    void ensureHighlighter().then((hl) => {
      if (cancelled) return;
      const highlighted = highlightWithShiki(hl, rawCode, lang, theme);
      setCodeHtml(settledKey, highlighted);
      if (!cancelled) {
        setAsyncHtml({ __html: highlighted, key: settledKey });
      }
    });

    return () => {
      cancelled = true;
    };
  }, [streaming, rawCode, lang, theme, settledKey, cachedHtml]);

  // Merge latest streaming highlight with any newly arrived trailing lines so
  // the block never flashes back to monochrome between throttle ticks or at
  // the streaming → settled transition.
  const mergedStreamHtml = useMemo(() => {
    if (
      !streamHl ||
      streamHl.lang !== lang ||
      streamHl.theme !== theme ||
      !rawCode.startsWith(streamHl.source)
    ) {
      return null;
    }
    const restLen = rawCode.length - streamHl.source.length;
    if (restLen === 0) return { __html: streamHl.html };
    const nextCh = rawCode[streamHl.source.length];
    if (nextCh !== "\n") return null;
    const pendingSuffix = rawCode.slice(streamHl.source.length + 1);
    return {
      __html: pendingSuffix
        ? appendPendingLinesToShikiHtml(streamHl.html, pendingSuffix)
        : streamHl.html,
    };
  }, [streamHl, rawCode, lang, theme]);

  const html =
    cachedHtml ??
    (settledKey && asyncHtml?.key === settledKey ? asyncHtml : null) ??
    mergedStreamHtml;

  // Long code blocks are collapsed to a max-height preview with a 展开
  // overlay; clicking it (or the 收起 header button once expanded) toggles
  // full height. Measured via ResizeObserver (rAF-coalesced) instead of a
  // per-delta useLayoutEffect to avoid 60 Hz forced synchronous reflows.
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [clippable, setClippable] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = bodyRef.current;
    const inner = innerRef.current;
    if (!el || !inner || expanded) return;
    let rafId: number | null = null;
    const measure = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const box = bodyRef.current;
        if (!box) return;
        const next = box.scrollHeight > box.clientHeight + 1;
        setClippable((prev) => (prev === next ? prev : next));
      });
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        if (rafId !== null) cancelAnimationFrame(rafId);
      };
    }
    const ro = new ResizeObserver(measure);
    ro.observe(inner);
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [expanded]);

  return (
    <pre
      {...sourceProps}
      className="my-[var(--chat-md-gap-md)] overflow-hidden rounded-lg border border-edge/80 bg-surface-card shadow-[var(--shadow-card)]"
    >
      <div
        data-no-annotate="true"
        className="flex items-center justify-between gap-2 border-b border-edge/70 bg-surface-card-header px-2 py-0.5 text-content-subtle [font-size:var(--chat-fs-xxs)]"
      >
        <span className="truncate font-mono">{lang}</span>
        <span className="flex shrink-0 items-center gap-1">
          {clippable && expanded && (
            <button
              onClick={() => setExpanded(false)}
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-surface-hover/60 hover:text-content-muted"
              title={t("chatStream.code.collapse")}
            >
              <IconChevronUp size={10} /> {t("chatStream.code.collapse")}
            </button>
          )}
          <CopyButton text={rawCode.replace(/\n$/, "")} />
        </span>
      </div>
      <div className="relative">
        <div
          ref={bodyRef}
          className="overflow-auto"
          style={{ maxHeight: expanded ? undefined : CODE_COLLAPSE_MAX_PX }}
        >
          <div ref={innerRef}>
            {html ? (
              <div className="px-3 py-2 [font-size:var(--chat-fs-xs)]" dangerouslySetInnerHTML={html} />
            ) : (
              <code className="block px-3 py-2 font-mono leading-relaxed text-content [font-size:var(--chat-fs-xs)]">
                {childProps?.children as React.ReactNode}
              </code>
            )}
          </div>
        </div>
        {clippable && !expanded && (
          <>
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-surface-card/95 to-transparent" />
            <button
              data-no-annotate="true"
              onClick={() => setExpanded(true)}
              className="absolute bottom-1.5 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-edge bg-surface px-2.5 py-0.5 text-content-muted shadow-sm transition-colors hover:bg-surface-hover hover:text-content"
              title={t("chatStream.code.expand")}
            >
              <IconChevronDown size={12} /> {t("chatStream.code.expand")}
            </button>
          </>
        )}
      </div>
    </pre>
  );
}

/** True when rendering a markdown table inside the expanded modal dialog. */
const TableModalContext = createContext(false);

/** Serialize a rendered HTML table into TSV so it pastes cleanly into spreadsheets/docs. */
function extractTableTsv(table: HTMLTableElement): string {
  const rows = Array.from(table.querySelectorAll("tr"));
  return rows
    .map((row) =>
      Array.from(row.querySelectorAll("th, td"))
        .map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim())
        .join("\t"),
    )
    .join("\n");
}

function measureTableDimensions(table: HTMLTableElement): { rows: number; cols: number } | null {
  const bodyRows = table.querySelectorAll("tbody tr");
  const allRows = table.querySelectorAll("tr");
  const rows = bodyRows.length > 0 ? bodyRows.length : allRows.length;
  const firstRow = allRows[0];
  const cols = firstRow ? firstRow.querySelectorAll("th, td").length : 0;
  return rows > 0 && cols > 0 ? { rows, cols } : null;
}

const TABLE_ACTION_BTN_CLASS = cn(
  "inline-flex items-center gap-1 rounded border border-edge/60 bg-surface-muted/40 px-1.5 py-0.5 transition-colors",
  "text-content-subtle hover:border-edge hover:bg-surface-hover/70 hover:text-content",
);

function MarkdownTable({
  children,
  sourceProps,
}: {
  children?: React.ReactNode;
  sourceProps?: Record<string, unknown>;
}) {
  const { t } = useI18n();
  const tableRef = useRef<HTMLTableElement>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const [modalOpen, setModalOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [dims, setDims] = useState<{ rows: number; cols: number } | null>(null);

  useEffect(() => () => window.clearTimeout(copyTimerRef.current), []);

  const handleCopy = () => {
    const el = tableRef.current;
    if (!el) return;
    const tsv = extractTableTsv(el);
    if (!tsv) return;
    void copyText(tsv).then((ok) => {
      if (!ok) return;
      setCopied(true);
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1200);
    });
  };

  const handleOpenModal = () => {
    if (tableRef.current) {
      setDims(measureTableDimensions(tableRef.current));
    }
    setModalOpen(true);
  };

  return (
    <div {...sourceProps} className="my-[var(--chat-md-gap-md)]">
      {/* Compact top-right action strip outside the horizontal scroll container
          so controls never cover header cells or scroll out of view. */}
      <div
        data-no-annotate="true"
        className="mb-1 flex items-center justify-end gap-1 [font-size:var(--chat-fs-xxs)]"
      >
        <button
          type="button"
          onClick={handleCopy}
          className={TABLE_ACTION_BTN_CLASS}
          title={t("chatStream.table.copy")}
        >
          {copied ? (
            <>
              <IconCheck size={11} />
              {t("common.copied")}
            </>
          ) : (
            <>
              <IconCopy size={11} />
              {t("chatStream.table.copy")}
            </>
          )}
        </button>
        <button
          type="button"
          onClick={handleOpenModal}
          className={TABLE_ACTION_BTN_CLASS}
          title={t("chatStream.table.expand")}
        >
          <IconArrowsMaximize size={11} />
          {t("chatStream.table.expand")}
        </button>
      </div>

      <div className="overflow-x-auto">
        <table
          ref={tableRef}
          className="[width:max-content] [min-width:100%] border-collapse [font-size:var(--chat-fs-sm)]"
        >
          {children}
        </table>
      </div>

      <Dialog.Root open={modalOpen} onOpenChange={setModalOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop />
          <Dialog.Popup className="top-[calc(50%+1.25rem)] flex max-h-[calc(100vh-5rem)] w-[min(92vw,1400px)] max-w-[92vw] flex-col overflow-hidden">
            <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-edge/70 bg-surface-card-header px-4">
              <div className="flex min-w-0 items-center gap-2">
                <Dialog.Title className="truncate">{t("chatStream.table.dialogTitle")}</Dialog.Title>
                {dims && (
                  <span className="shrink-0 text-xs text-content-subtle tabular-nums">
                    · {t("chatStream.table.dimensions", dims)}
                  </span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopy}
                  className={cn(TABLE_ACTION_BTN_CLASS, "px-2 py-1 text-xs")}
                  title={t("chatStream.table.copy")}
                >
                  {copied ? (
                    <>
                      <IconCheck size={12} />
                      {t("common.copied")}
                    </>
                  ) : (
                    <>
                      <IconCopy size={12} />
                      {t("chatStream.table.copy")}
                    </>
                  )}
                </button>
                <Dialog.Close className="static" />
              </div>
            </div>
            <div className="flex-1 overflow-auto px-4 pb-4 pt-3">
              <div className="chat-md [font-size:var(--chat-font-size)] [line-height:var(--chat-md-leading)] [font-weight:var(--chat-font-weight)]">
                <TableModalContext.Provider value={true}>
                  <table className="[width:max-content] [min-width:100%] border-collapse [font-size:var(--chat-fs-sm)]">
                    {children}
                  </table>
                </TableModalContext.Provider>
              </div>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

/**
 * Build the react-markdown component overrides. Skill/command highlighting
 * is NOT done here — it's handled by the `rehypeSkillInline` rehype plugin
 * (see above), which operates at the hast level because react-markdown v10
 * does not call a `text` component override.
 */
function sourceLineProps(props: Record<string, unknown>): Record<string, unknown> {
  const s = props["data-source-start"];
  const e = props["data-source-end"];
  if (s == null && e == null) return {};
  return {
    ...(s != null ? { "data-source-start": s } : {}),
    ...(e != null ? { "data-source-end": e } : {}),
  };
}

function buildComponents(): Components {
  return {
  // Inline code - styled inline, no highlighting needed. Paths inside are
  // linkified when a project root is known — the rehype plugin skips code
  // elements by design, and model-emitted paths are most often wrapped in
  // backticks, so this is the highest-traffic spot for click-to-open.
  code({ className, children }) {
    const isInline = !isFencedCode(className);
    if (isInline) {
      const projectPath = useContext(MarkdownProjectContext);
      const inLink = useContext(InLinkContext);
      let content: React.ReactNode = children;
      if (projectPath && !inLink) {
        const segs = splitTextByPathTokens(extractText(children));
        if (segs.some((s) => s.kind === "path")) {
          content = segs.map((s, i) =>
            s.kind === "text" ? (
              s.text
            ) : (
              <FileLink
                key={i}
                token={s.token}
                line={s.line}
                endLine={s.endLine}
                column={s.column}
                projectPath={projectPath}
              />
            ),
          );
        }
      }
      return (
        <code className="rounded bg-surface-muted/80 px-1 py-0.5 font-mono [font-size:var(--chat-fs-xs)] [color:var(--code-fg)]">
          <CodeContext.Provider value={true}>{content}</CodeContext.Provider>
        </code>
      );
    }
    return <code className="font-mono"><CodeContext.Provider value={true}>{children}</CodeContext.Provider></code>;
  },

  // Dispatch placeholder spans produced by `rehypePathInline` to FileLink
  // and those produced by `rehypeFileCitations` to the citation chip; every
  // other span (katex internals, skill/file pills) passes through untouched.
  // `node` is react-markdown's hast reference and must be kept out of the
  // DOM spread.
  span({ node, className, children, ...rest }) {
    const projectPath = useContext(MarkdownProjectContext);
    const citations = useContext(FileCitationContext);
    if (typeof className === "string" && className.split(/\s+/).includes(FILE_CITATION_CLASS)) {
      const citation = citations?.[Number((rest as Record<string, unknown>)["data-index"])];
      if (citation) return <FileCitationChip citation={citation} projectPath={projectPath} />;
      // No citation behind it (literal U+E000 text in a source that was
      // never preprocessed): fall through and show the placeholder as it was.
    }
    if (typeof className === "string" && className.split(/\s+/).includes(FILE_PATH_LINK_CLASS)) {
      const props = rest as Record<string, unknown>;
      const token = props["data-token"];
      if (typeof token === "string" && token) {
        const line = Number(props["data-line"]);
        const column = Number(props["data-column"]);
        const endLine = Number(props["data-end-line"]);
        return (
          <FileLink
            token={token}
            projectPath={projectPath}
            line={Number.isFinite(line) && line > 0 ? line : undefined}
            column={Number.isFinite(column) && column > 0 ? column : undefined}
            endLine={Number.isFinite(endLine) && endLine > 0 ? endLine : undefined}
          />
        );
      }
    }
    return (
      <span className={className} {...rest}>
        {children}
      </span>
    );
  },

  // Fenced code block: highlighted via shiki with copy button + lang label,
  // or custom-rendered for special interactive formats (e.g. scheduled_task_proposal).
  pre({ children, ...rest }) {
    const child = Array.isArray(children) ? children[0] : children;
    const childProps = (child as { props?: { className?: string; children?: unknown } })?.props;
    const className = childProps?.className ?? "";
    const rawCode = extractText(childProps?.children);
    const rawLang = extractLanguage(className);
    if (rawLang === "scheduled_task_proposal") {
      return <ScheduledTaskApprovalCard rawJson={rawCode} />;
    }
    if (rawLang === "mermaid") {
      const streaming = useContext(MarkdownStreamingContext);
      return <MermaidBlock rawCode={rawCode} className={className} streaming={streaming} />;
    }
    return (
      <ShikiCodeBlock
        className={className}
        rawCode={rawCode}
        childProps={childProps}
        sourceProps={sourceLineProps(rest as Record<string, unknown>)}
      />
    );
  },

  a({ children, href }) {
    const projectPath = useContext(MarkdownProjectContext);
    const baseDir = useContext(MarkdownBaseDirContext);
    const raw = (href ?? "").trim();
    // Sanitized-away href (e.g. `javascript:`): an `<a href="">` would navigate
    // the app's own origin on click — render a non-navigating span instead,
    // with the same accent link face as every other clickable file path (the
    // model meant a link; it renders as one affordance, not the info color).
    if (!raw) {
      return (
        <span className={FILE_LINK_FACE_CLASS}>
          <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
        </span>
      );
    }
    // Local file path (drive-letter / file:// / scheme-less): resolve and open
    // in the IDE instead of navigating — see fileLink.ts. In a base-dir
    // context (md preview) relative refs resolve against the previewed file's
    // directory so the exact sibling file opens instead of a search match.
    // No display override: FileLink's anchor face carries the accent link
    // styling itself, so a model-emitted `[label](path)` is indistinguishable
    // from an auto-linkified bare path (was: violet `text-info` — a second,
    // clashing clickable-file color).
    if (isLocalFileHref(raw)) {
      // `#` fragments are GitHub-style line anchors (`#L133`, `#L133-L152`),
      // never part of the filesystem path — leaving them in the token would
      // poison resolution (no file named `File.java#L133-L152` exists) and the
      // click degrades to "no match" while the editor never opens. Split them
      // off here and carry the position/range to FileLink.
      const { path, line, endLine } = splitLocalHrefFragment(fileHrefToPath(raw));
      const token =
        baseDir && !isAbsolutePath(path) ? resolveRelativePath(baseDir, path) : path;
      return (
        <FileLink
          token={token}
          projectPath={projectPath}
          asLink
          line={line}
          endLine={endLine}
          display={<InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>}
        />
      );
    }
    return (
      <a href={href} target="_blank" rel="noreferrer" className="text-info underline hover:text-info">
        <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
      </a>
    );
  },
  // Local-path images can't be loaded by the webview (drive-letter "scheme"
  // / file:// / relative refs are not fetchable). With a base directory (md
  // preview) resolve against it and render inline via file.readBinary; in
  // chat (no base dir) render a clickable file chip that opens the IDE's
  // image preview. Web images pass through untouched.
  img({ src, alt }) {
    const projectPath = useContext(MarkdownProjectContext);
    const baseDir = useContext(MarkdownBaseDirContext);
    const raw = (src ?? "").trim();
    if (isLocalFileHref(raw)) {
      const path = fileHrefToPath(raw);
      const absolute =
        baseDir && !isAbsolutePath(path) ? resolveRelativePath(baseDir, path) : path;
      if (baseDir) {
        return (
          <MarkdownLocalImage filePath={absolute} projectPath={projectPath ?? null} alt={alt ?? ""} />
        );
      }
      return (
        <span className="my-[var(--chat-md-gap-xs)] inline-flex max-w-full items-center gap-1 rounded border border-edge/60 bg-surface-muted/60 px-1.5 py-0.5 align-middle text-content-muted [font-size:var(--chat-fs-xs)]">
          <FileLink
            token={absolute}
            projectPath={projectPath}
            display={alt || undefined}
          />
        </span>
      );
    }
    if (!src) return null;
    return (
      <span className="my-[var(--chat-md-gap-xs)] inline-block align-middle">
        <ImageWithPreview
          src={src}
          alt={alt ?? ""}
          maxThumbnailHeight={420}
          maxThumbnailWidth={720}
        />
      </span>
    );
  },
  ul({ children, ...rest }) {
    return <ul {...sourceLineProps(rest as Record<string, unknown>)} className="my-[var(--chat-md-gap-sm)] list-disc space-y-[var(--chat-md-gap-xs)] pl-5 text-content-muted marker:text-content-subtle">{children}</ul>;
  },
  ol({ children, ...rest }) {
    return <ol {...sourceLineProps(rest as Record<string, unknown>)} className="my-[var(--chat-md-gap-sm)] list-decimal space-y-[var(--chat-md-gap-xs)] pl-5 text-content-muted marker:text-content-subtle">{children}</ol>;
  },
  blockquote({ children, ...rest }) {
    return <blockquote {...sourceLineProps(rest as Record<string, unknown>)} className="my-[var(--chat-md-gap-md)] border-l-2 border-edge pl-3 text-content-muted">{children}</blockquote>;
  },
  hr() {
    // Model-emitted "---". Without an override the browser default renders
    // (border: 1px inset + 0.5em margins) — a faint double line with
    // unpredictable spacing that reads as an unexplained gap on dark surfaces.
    return <hr className="my-[var(--chat-md-gap-md)] border-0 border-t border-edge" />;
  },
  // Bold is full --content: in paragraphs that matches the body color (weight
  // alone marks emphasis); in muted contexts (lists / tables / blockquotes) the
  // extra brightness keeps emphasized words legible. Dark chat lists soften
  // that jump via the `.dark .chat-md li strong` rule in styles.css — see the
  // "Chat markdown list lift" block there for the rationale.
  strong({ children }) {
    return <strong className="text-content">{children}</strong>;
  },
  // Table sizing is content-first: `w-full` + auto layout squeezed text-heavy
  // columns to per-word vertical strips on narrow panes (and stretched sparse
  // tables to full width). max-content lets every column take its natural
  // width, min-width:100% keeps sparse tables filling the column (previous
  // look), and the per-cell max-width cap makes long prose wrap at a readable
  // measure instead of rendering one enormous unbroken line. The overflow-x-auto
  // wrapper scrolls whatever still exceeds the pane.
  table({ children, ...rest }) {
    return <MarkdownTable sourceProps={sourceLineProps(rest as Record<string, unknown>)}>{children}</MarkdownTable>;
  },
  th({ children, ...rest }) {
    const inModal = useContext(TableModalContext);
    return (
      <th
        {...sourceLineProps(rest as Record<string, unknown>)}
        className={cn(
          "border border-edge text-left font-semibold text-content",
          inModal
            ? "sticky top-0 z-10 max-w-[52ch] bg-surface-card-header px-3 py-2 shadow-[inset_0_-1px_0_0_rgb(var(--edge))]"
            : "max-w-[32ch] bg-surface-muted/50 px-2 py-1.5",
        )}
      >
        {children}
      </th>
    );
  },
  td({ children, ...rest }) {
    const inModal = useContext(TableModalContext);
    return (
      <td
        {...sourceLineProps(rest as Record<string, unknown>)}
        className={cn(
          "border border-edge text-content-muted",
          inModal ? "max-w-[52ch] px-3 py-2 align-top" : "max-w-[32ch] px-2 py-1.5",
        )}
      >
        {children}
      </td>
    );
  },
  h1({ children, ...rest }) {
    return <h1 {...sourceLineProps(rest as Record<string, unknown>)} className="mb-[var(--chat-md-gap-md)] mt-[var(--chat-md-gap-lg)] font-bold text-content [font-size:var(--chat-fs-lg)]">{children}</h1>;
  },
  h2({ children, ...rest }) {
    return <h2 {...sourceLineProps(rest as Record<string, unknown>)} className="mb-[var(--chat-md-gap-sm)] mt-[var(--chat-md-gap-lg)] font-bold text-content [font-size:var(--chat-font-size)]">{children}</h2>;
  },
  h3({ children, ...rest }) {
    return <h3 {...sourceLineProps(rest as Record<string, unknown>)} className="mb-[var(--chat-md-gap-xs)] mt-[var(--chat-md-gap-md)] font-semibold text-content [font-size:var(--chat-font-size)]">{children}</h3>;
  },
  };
}

const STATIC_MARKDOWN_COMPONENTS: Components = buildComponents();

/** Matches reference-style link definitions (`[id]: url`) or footnote
 *  definitions (`[^id]: text`) at the start of a line. When present, blocks
 *  can cross-reference each other so we fall back to single-pass parsing. */
const REF_OR_FOOTNOTE_DEF_RE = /^\s{0,3}\[[^\]]+\]:/m;

/** Split streaming Markdown into top-level blocks at blank lines while
 *  respecting fenced code blocks (``` / ~~~) and display math blocks ($$).
 *  Returns `null` when splitting is unnecessary (single block) or unsafe
 *  (cross-block reference definitions present). */
function splitStreamingMarkdownBlocks(source: string): string[] | null {
  if (!source.includes("\n\n") && !source.includes("\r\n\r\n")) return null;
  if (REF_OR_FOOTNOTE_DEF_RE.test(source)) return null;

  const lines = source.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  let inMathBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (fenceChar) {
      current.push(line);
      const closeMatch = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    if (inMathBlock) {
      current.push(line);
      if (trimmed === "$$" || (trimmed.endsWith("$$") && trimmed !== "$$")) {
        inMathBlock = false;
      }
      continue;
    }

    const openFence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openFence) {
      fenceChar = openFence[1][0] as "`" | "~";
      fenceLen = openFence[1].length;
      current.push(line);
      continue;
    }

    if (trimmed.startsWith("$$")) {
      // Single-line `$$ ... $$` opens and closes on the same line.
      if (trimmed === "$$" || !trimmed.endsWith("$$")) {
        inMathBlock = true;
      }
      current.push(line);
      continue;
    }

    if (trimmed === "") {
      // Don't split before an indented continuation line (loose list item body
      // or nested sub-list) — isolating an indented paragraph into its own
      // MarkdownChunk would turn a 4-space continuation into a code block.
      const nextLine = lines[i + 1];
      if (nextLine !== undefined && /^(?: {2,}|\t)\S/.test(nextLine)) {
        current.push(line);
        continue;
      }
      if (current.length > 0) {
        blocks.push(current.join("\n"));
        current = [];
      }
      continue;
    }

    current.push(line);
  }

  if (current.length > 0) {
    blocks.push(current.join("\n"));
  }

  return blocks.length > 1 ? blocks : null;
}

/** Memoized single Markdown chunk used during streaming so already-completed
 *  paragraphs skip remark/rehype re-parsing as new characters arrive at the
 *  tail. Renders directly without a wrapper element so parent `.chat-md`
 *  direct-child selectors (`[&>p]`, `:first-child`, `:last-child`) match the
 *  single-pass DOM identically. */
const MarkdownChunk = memo(function MarkdownChunk({
  text,
  rehypePlugins,
  streaming = false,
}: {
  text: string;
  rehypePlugins: Parameters<typeof ReactMarkdown>[0]["rehypePlugins"];
  streaming?: boolean;
}) {
  return (
    <MarkdownStreamingContext.Provider value={streaming}>
      <ReactMarkdown
        remarkPlugins={DEFAULT_REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        urlTransform={urlTransform}
        components={STATIC_MARKDOWN_COMPONENTS}
      >
        {text}
      </ReactMarkdown>
    </MarkdownStreamingContext.Provider>
  );
});

export const Markdown = memo(function Markdown({
  children,
  projectPath,
  skillNames,
  inlineFiles,
  baseDir,
  streaming = false,
  showCaret,
  annotateSourceLines = false,
}: {
  children: string;
  /** Project root — bare file paths in prose (and inline code) that fall
   *  under it render as clickable FileLinks (unique match opens directly,
   *  same-name matches open a candidate picker, `:line[:col]` suffixes
   *  jump to the position). Contexts without a root keep plain text. */
  projectPath?: string | null;
  /** Names of skills/commands that should be highlighted when they appear as
   *  `/name` in this text. Passed to the `rehypeSkillInline` plugin which
   *  transforms matching text nodes at the hast level. */
  skillNames?: ReadonlyArray<string>;
  /** Files referenced inline via `@<name>` markers in this text (issue #22).
   *  Matching markers render as pills titled with the file's full path;
   *  names are matched whole (with a boundary lookahead), so e-mail-style
   *  `user@host` text is left alone unless `host` is literally one of these
   *  file names. */
  inlineFiles?: ReadonlyArray<{ name: string; filePath: string }>;
  /** Absolute directory that relative local paths in links/images resolve
   *  against (the previewed .md file's directory). When set, local images
   *  render INLINE (loaded via file.readBinary) and relative links open the
   *  exact sibling file; leave unset for chat output. */
  baseDir?: string | null;
  /** The text is still arriving. Enables block-level incremental parsing and
   *  holds back an incomplete trailing file-citation directive. */
  streaming?: boolean;
  /** Whether to draw the inline blinking caret (`.chat-streaming-tail`).
   *  Defaults to `streaming`; callers whose live spine already renders a
   *  caret pass `showCaret={false}` so two carets never stack. */
  showCaret?: boolean;
  /** Annotate block elements with `data-source-start`/`data-source-end` for
   *  preview review annotations. Disabled in chat streams to avoid overhead. */
  annotateSourceLines?: boolean;
}) {
  const skillPlugin = useMemo(() => getCachedSkillPlugin(skillNames), [skillNames]);
  // Same construction for `@<fileName>` markers (issue #22), plus the
  // marker→full-path title map the pill hover shows. The match includes the
  // leading `@` so the map keys are the literal markers found in the text.
  const fileMention = useMemo(() => {
    if (!inlineFiles || inlineFiles.length === 0) return null;
    const escaped = inlineFiles
      .map((f) => f.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .sort((a, b) => b.length - a.length);
    const re = new RegExp(`@(${escaped.join("|")})(?![A-Za-z0-9_-])`, "g");
    const titleByMarker = new Map<string, string>();
    for (const f of inlineFiles) titleByMarker.set(`@${f.name}`, f.filePath);
    return { re, titleByMarker };
  }, [inlineFiles]);
  // rehype-katex and the citation plugin are always active; the
  // skill-inline and file-mention plugins are added only when there is
  // something to highlight. Recreated when the underlying regex/map
  // changes, so react-markdown re-parses. The path plugin needs a project
  // root to resolve against — contexts without one (GitHub panel, unopened
  // views) keep plain text.
  const rehypePlugins = useMemo(() => {
    if (!skillPlugin && !fileMention && !projectPath && !annotateSourceLines) return DEFAULT_REHYPE_PLUGINS;
    return [
      rehypeKatex,
      FILE_CITATIONS_PLUGIN,
      ...(skillPlugin ? [skillPlugin] : []),
      ...(fileMention ? [rehypeFileInline(fileMention.re, fileMention.titleByMarker)] : []),
      ...(projectPath ? [PATH_INLINE_PLUGIN] : []),
      ...(annotateSourceLines ? [SOURCE_LINES_PLUGIN] : []),
    ];
  }, [skillPlugin, fileMention, projectPath, annotateSourceLines]);
  // File citations are lifted out before parsing (see FileCitationContext).
  // A source without any comes back as the same string, so a memoized
  // <Markdown> keeps handing react-markdown the identical children.
  const cited = useMemo(
    () => preprocessFileCitations(children, { hideTrailingPartial: streaming }),
    [children, streaming],
  );
  // Keep FileCitationContext value reference-stable across streaming deltas
  // when the set of already-lifted citations hasn't changed, so completed
  // historical MarkdownChunks don't re-render every frame via context churn.
  const citationsKey = useMemo(() => {
    if (cited.citations.length === 0) return "";
    let k = "";
    for (const c of cited.citations) {
      k += `${c.path}\0${c.purpose ?? ""}\0${c.sheet ?? ""}\0${c.range ?? ""}\n`;
    }
    return k;
  }, [cited.citations]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by value signature `citationsKey`
  const stableCitations = useMemo(() => cited.citations, [citationsKey]);

  // Once a message has streamed in chunked mode, keep the same chunked tree
  // when `streaming` flips false so settling never unmounts/remounts the whole
  // reply (zero re-parse hitch, and expanded code blocks keep their state).
  const [keepSplit, setKeepSplit] = useState(false);
  const splitEligible = !annotateSourceLines && (streaming || keepSplit);
  const streamingBlocks = useMemo(
    () => (splitEligible ? splitStreamingMarkdownBlocks(cited.text) : null),
    [cited.text, splitEligible],
  );
  useEffect(() => {
    if (streaming && streamingBlocks && !keepSplit) {
      setKeepSplit(true);
    }
  }, [streaming, streamingBlocks, keepSplit]);
  const caretVisible = showCaret ?? streaming;
  // Block margins + line-height here are density-driven (--chat-md-gap-* /
  // --chat-md-leading, see the chat-density section in styles.css) so the
  // 对话紧凑度 setting shapes the reply body itself, not just the gaps
  // between message rows.
  //
  // Flush edges: the first/last CHILD's own margin is zeroed so this block's
  // boundary sits flush with whatever container gap surrounds it. Without
  // this, a first/last <p> (or list/code block) margin collapses OUT of this
  // div — it has no padding/border/BFC — and max()-collapses with the
  // container's row/block gap, so identical seams render at different heights
  // depending on where the block boundary falls. Internal paragraph margins
  // are untouched; the container alone controls the outer rhythm.
  return (
    <div
      className={cn(
        "chat-md break-words text-content [font-size:var(--chat-font-size)] [line-height:var(--chat-md-leading)] [font-weight:var(--chat-font-weight)] [&>p]:my-[var(--chat-md-gap-sm)] [&>:first-child]:mt-0 [&>:last-child]:mb-0",
        caretVisible && "chat-streaming-tail",
      )}
    >
      <MarkdownProjectContext.Provider value={projectPath ?? null}>
        <MarkdownBaseDirContext.Provider value={baseDir ?? null}>
          <FileCitationContext.Provider value={stableCitations}>
            {streamingBlocks ? (
              streamingBlocks.map((chunk, idx) => (
                <MarkdownChunk
                  key={idx}
                  text={chunk}
                  rehypePlugins={rehypePlugins}
                  streaming={streaming && idx === streamingBlocks.length - 1}
                />
              ))
            ) : (
              <MarkdownChunk
                text={cited.text}
                rehypePlugins={rehypePlugins}
                streaming={streaming}
              />
            )}
          </FileCitationContext.Provider>
        </MarkdownBaseDirContext.Provider>
      </MarkdownProjectContext.Provider>
    </div>
  );
});
