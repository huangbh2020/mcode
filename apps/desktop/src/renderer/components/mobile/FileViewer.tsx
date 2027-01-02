/**
 * FileViewer — shared read-only file viewer for the mobile shell.
 *
 *  - Source files render via Shiki token lines (`highlightCodeLines`) with
 *    sticky line numbers, word-wrap toggle, copy button, and zero markdown
 *    code-fence corruption even when the file itself contains triple backticks.
 *  - Markdown and HTML files default to rendered preview with a floating pill
 *    to flip to the line-numbered source view (HTML renders inside a sandboxed
 *    iframe without `allow-same-origin` so scripts stay isolated from Mcode).
 *  - Images render inline with double-tap zoom + horizontal swipe gallery.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { authenticatedMediaUrl } from "@renderer/lib/webApi.js";
import {
  Markdown,
  highlightCodeLines,
  type HighlightedCodeToken,
} from "@renderer/components/chat/Markdown.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useIsDarkTheme } from "@renderer/lib/theme.js";
import { copyText } from "@renderer/lib/clipboard.js";
import { cn } from "@renderer/lib/cn.js";
import { basename, dirname, relativePath } from "@renderer/lib/path.js";
import { useScrollMemory } from "@renderer/lib/scrollMemory.js";
import { useMobileBackHandler } from "@renderer/hooks/useMobileBackStack.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import { useSessionStore, selectActiveEnvPath } from "@renderer/stores/sessionStore.js";
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconCode,
  IconCopy,
  IconEye,
  IconLoader2,
  IconPhoto,
} from "@renderer/lib/icons.js";

export const LANG_BY_EXT: Record<string, string> = {
  ts: "typescript", tsx: "tsx", js: "javascript", jsx: "jsx", mjs: "javascript", cjs: "javascript",
  json: "json", md: "markdown", markdown: "markdown", py: "python", go: "go", rs: "rust", java: "java", c: "c",
  h: "c", cpp: "cpp", hpp: "cpp", cs: "csharp", rb: "ruby", php: "php", sh: "bash",
  bash: "bash", yml: "yaml", yaml: "yaml", toml: "toml", html: "html", htm: "html",
  css: "css", scss: "scss", sql: "sql", xml: "xml", svg: "xml", vue: "vue", kt: "kotlin",
  swift: "swift", dockerfile: "docker", env: "ini", ini: "ini", txt: "text", log: "text",
};

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"]);
const VIDEO_EXT = new Set(["mp4", "m4v", "webm", "mov", "mkv", "ogv", "avi", "3gp"]);
const UNPREVIEWABLE_BINARY_EXT = new Set([
  "zip", "gz", "tar", "rar", "7z", "bz2", "xz",
  "exe", "dll", "so", "dylib", "wasm", "sqlite", "db",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "mp3", "m4a", "wav", "ogg", "flac", "pdf",
]);
const MARKDOWN_EXT = new Set(["md", "markdown"]);
const HTML_EXT = new Set(["html", "htm"]);

/** Cap Shiki token highlighting at large files so mobile browsers stay responsive;
 *  files above the threshold render crisp plain monospace with line numbers. */
const HIGHLIGHT_CHAR_LIMIT = 200_000;

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  if (i <= 0) return "";
  return name.slice(i + 1).toLowerCase();
}

function galleryKey(p: string): string {
  return p.replace(/\\/g, "/").toLowerCase();
}

function galleryRootFor(filePath: string, candidates: string[]): string | null {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const key = norm(filePath);
  let best: string | null = null;
  let bestLen = -1;
  for (const c of candidates) {
    if (!c) continue;
    const n = norm(c);
    if (key === n || key.startsWith(n + "/")) {
      if (n.length > bestLen) {
        best = c;
        bestLen = n.length;
      }
    }
  }
  return best;
}

export function FileViewerOverlay({
  name,
  path,
  line,
  endLine,
  onClose,
  onNavigate,
}: {
  name: string;
  path: string;
  line?: number;
  endLine?: number;
  onClose: () => void;
  onNavigate?: (entry: { name: string; path: string }) => void;
}) {
  useMobileBackHandler(true, onClose);
  return (
    <div className="pt-safe fixed inset-0 z-50 flex flex-col bg-surface">
      <FileViewerContent
        name={name}
        path={path}
        line={line}
        endLine={endLine}
        onClose={onClose}
        onNavigate={onNavigate}
      />
    </div>
  );
}

export function FileViewerContent({
  name,
  path,
  line,
  endLine,
  onClose,
  onNavigate,
}: {
  name: string;
  path: string;
  line?: number;
  endLine?: number;
  onClose?: () => void;
  onNavigate?: (entry: { name: string; path: string }) => void;
}) {
  const { t } = useI18n();
  const isDark = useIsDarkTheme();
  const [content, setContent] = useState<string | null>(null);
  const [tokens, setTokens] = useState<HighlightedCodeToken[][] | null>(null);
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [sourceView, setSourceView] = useState(line != null);
  const [wrap, setWrap] = useState(false);
  const [copied, setCopied] = useState(false);
  const targetLineRef = useRef<HTMLDivElement | null>(null);
  const ext = extOf(name);
  const isMd = MARKDOWN_EXT.has(ext);
  const isHtml = HTML_EXT.has(ext);
  const isVideo = VIDEO_EXT.has(ext);
  const isUnpreviewable = UNPREVIEWABLE_BINARY_EXT.has(ext);
  const videoUrl = isVideo ? authenticatedMediaUrl(path) : null;
  const scrollRef = useScrollMemory(
    `${isMd && !sourceView ? "mobile-md" : "mobile-source"}:${path}`,
  );

  useEffect(() => {
    let cancelled = false;
    setContent(null);
    setTokens(null);
    setImageUrl(null);
    setZoomed(false);
    setFailed(false);
    setSourceView(line != null);
    if (isVideo) {
      if (!videoUrl) setFailed(true);
      return;
    }
    if (isUnpreviewable) {
      setFailed(true);
      return;
    }
    if (IMAGE_EXT.has(ext)) {
      void api.file
        .readBinary({ filePath: path })
        .then((res) => {
          if (cancelled) return;
          if (res.dataUrl) setImageUrl(res.dataUrl);
          else setFailed(true);
        })
        .catch(() => {
          if (!cancelled) setFailed(true);
        });
    } else {
      void api.file
        .readFile({ filePath: path })
        .then((res) => {
          if (!cancelled) setContent(res.content ?? "");
        })
        .catch(() => {
          if (!cancelled) setFailed(true);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [path, ext, isVideo, isUnpreviewable, videoUrl]);

  const lang = LANG_BY_EXT[ext] ?? "text";
  const showSource = (!isMd && !isHtml) || sourceView;

  useEffect(() => {
    if (!showSource || content === null || content.length > HIGHLIGHT_CHAR_LIMIT) {
      setTokens(null);
      return;
    }
    let cancelled = false;
    void highlightCodeLines(content, lang, isDark)
      .then((lines) => {
        if (!cancelled) setTokens(lines);
      })
      .catch(() => {
        if (!cancelled) setTokens(null);
      });
    return () => {
      cancelled = true;
    };
  }, [content, lang, isDark, showSource]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  const rawLines = useMemo(() => (content === null ? [] : content.split("\n")), [content]);
  const highlightStart = line != null && line > 0 ? line : null;
  const highlightEnd =
    highlightStart != null
      ? endLine != null && endLine >= highlightStart
        ? endLine
        : highlightStart
      : null;

  useEffect(() => {
    if (!showSource || content === null || highlightStart == null) return;
    const raf = requestAnimationFrame(() => {
      targetLineRef.current?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [showSource, content, path, highlightStart]);

  /* ── sibling-image gallery ── */
  const envPath = useSessionStore(selectActiveEnvPath);
  const activeFilesWs = useActiveFilesWorkspace();
  const projects = useSessionStore((s) => s.projects);
  const [siblings, setSiblings] = useState<string[] | null>(null);
  useEffect(() => {
    if (!onNavigate || !IMAGE_EXT.has(ext)) {
      setSiblings(null);
      return;
    }
    let cancelled = false;
    setSiblings(null);
    const root = galleryRootFor(path, [
      activeFilesWs.path ?? "",
      ...activeFilesWs.options.map((o) => o.path),
      envPath ?? "",
      ...projects.map((p) => p.path),
    ]);
    if (!root) return;
    const rel = relativePath(dirname(path), root);
    api.file
      .listDir({ projectPath: root, dirPath: rel })
      .then(({ entries }) => {
        if (cancelled) return;
        setSiblings(
          entries.filter((e) => !e.isDir && IMAGE_EXT.has(extOf(e.name))).map((e) => e.path),
        );
      })
      .catch(() => {
        if (!cancelled) setSiblings([]);
      });
    return () => {
      cancelled = true;
    };
  }, [path, ext, onNavigate, envPath, activeFilesWs.path, activeFilesWs.options, projects]);

  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const lastTapRef = useRef<number>(0);

  const renderUnifiedHeader = (showActions: boolean) =>
    onClose ? (
      <div className="flex h-[38px] shrink-0 items-center gap-1 border-b border-edge bg-surface-muted px-1.5">
        <button
          type="button"
          onClick={onClose}
          aria-label={t("layout.mobile.back")}
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-content-muted active:bg-surface-hover"
        >
          <IconChevronLeft size={17} />
        </button>
        <div className="min-w-0 flex-1 truncate font-mono text-[12px] font-semibold text-content">
          {name}
          {showActions && content !== null && (
            <span className="ml-1.5 text-[10.5px] font-normal text-content-subtle">
              · {rawLines.length} L
            </span>
          )}
        </div>
        {showActions && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setWrap((w) => !w)}
              className={cn(
                "h-6 rounded-md border px-2 text-[10.5px] font-medium active:bg-surface-hover",
                wrap
                  ? "border-accent/50 bg-accent/10 text-accent"
                  : "border-edge bg-surface text-content-muted",
              )}
            >
              {wrap ? t("layout.mobile.filesWrapOn") : t("layout.mobile.filesWrapOff")}
            </button>
            <button
              type="button"
              onClick={handleCopy}
              className="flex h-6 items-center gap-1 rounded-md border border-edge bg-surface px-2 text-[10.5px] font-medium text-content-muted active:bg-surface-hover"
            >
              {copied ? <IconCheck size={11} className="text-success" /> : <IconCopy size={11} />}
              {copied ? t("layout.mobile.filesCopied") : t("layout.mobile.filesCopyCode")}
            </button>
          </div>
        )}
      </div>
    ) : null;

  if (isVideo && videoUrl) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {renderUnifiedHeader(false)}
        <div className="pb-safe flex min-h-0 flex-1 items-center justify-center bg-black/90 p-3">
          <video
            src={videoUrl}
            controls
            playsInline
            preload="metadata"
            onError={() => setFailed(true)}
            className="max-h-full max-w-full rounded-lg"
          />
        </div>
      </div>
    );
  }

  if (imageUrl) {
    const gallery = siblings != null && siblings.length > 1 ? siblings : null;
    const idx = gallery
      ? gallery.findIndex((p) => galleryKey(p) === galleryKey(path))
      : -1;
    const step = (delta: number) => {
      if (!gallery || idx < 0 || !onNavigate) return;
      const next = gallery[idx + delta];
      if (!next) return;
      setZoomed(false);
      onNavigate({ name: basename(next), path: next });
    };
    const prevLabel = t("ide.editor.imagePrev");
    const nextLabel = t("ide.editor.imageNext");
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {renderUnifiedHeader(false)}
        <div
          className="pb-safe relative flex min-h-0 flex-1 items-center justify-center overflow-auto bg-black/35 p-4"
          onTouchStart={
            !zoomed && gallery && idx >= 0
              ? (e) => {
                  if (e.touches.length !== 1) return;
                  const touch = e.touches[0];
                  touchStart.current = { x: touch.clientX, y: touch.clientY };
                }
              : undefined
          }
          onTouchEnd={
            !zoomed && gallery && idx >= 0
              ? (e) => {
                  const start = touchStart.current;
                  touchStart.current = null;
                  if (!start || e.changedTouches.length !== 1) return;
                  const touch = e.changedTouches[0];
                  const dx = touch.clientX - start.x;
                  const dy = touch.clientY - start.y;
                  if (Math.abs(dx) < 48 || Math.abs(dx) < Math.abs(dy) * 2) return;
                  step(dx < 0 ? 1 : -1);
                }
              : undefined
          }
          onClick={() => {
            const now = Date.now();
            if (now - lastTapRef.current < 300) {
              setZoomed((z) => !z);
              lastTapRef.current = 0;
            } else {
              lastTapRef.current = now;
            }
          }}
        >
          <img
            src={imageUrl}
            alt={name}
            className={cn(
              "transition-transform duration-150",
              zoomed ? "max-w-none scale-[2] cursor-zoom-out" : "max-h-full max-w-full object-contain",
            )}
          />
          {gallery && idx >= 0 && !zoomed && (
            <>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  step(-1);
                }}
                disabled={idx <= 0}
                aria-label={prevLabel}
                className="absolute left-2 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-edge bg-surface-muted/90 text-content-muted shadow-lg backdrop-blur active:bg-surface-hover disabled:pointer-events-none disabled:opacity-30"
              >
                <IconChevronLeft size={18} />
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  step(1);
                }}
                disabled={idx >= gallery.length - 1}
                aria-label={nextLabel}
                className="absolute right-2 top-1/2 z-10 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full border border-edge bg-surface-muted/90 text-content-muted shadow-lg backdrop-blur active:bg-surface-hover disabled:pointer-events-none disabled:opacity-30"
              >
                <IconChevronRight size={18} />
              </button>
              <span className="pointer-events-none absolute bottom-4 left-1/2 z-10 -translate-x-1/2 rounded-full border border-edge bg-surface-muted/90 px-3 py-1 text-xs font-medium tabular-nums text-content-muted shadow-lg backdrop-blur">
                {idx + 1} / {gallery.length}
              </span>
            </>
          )}
        </div>
      </div>
    );
  }

  if (failed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {renderUnifiedHeader(false)}
        <div className="flex flex-1 items-center justify-center gap-1.5 text-sm text-content-subtle">
          <IconPhoto size={16} /> {t("ide.viewer.cannotPreview")}
        </div>
      </div>
    );
  }

  if (content === null) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        {renderUnifiedHeader(false)}
        <div className="flex flex-1 items-center justify-center text-content-subtle">
          <IconLoader2 size={18} className="animate-spin" />
        </div>
      </div>
    );
  }

  const handleCopy = () => {
    void copyText(content).then((ok) => {
      if (ok) setCopied(true);
    });
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {renderUnifiedHeader(showSource)}
      {/* Compact fallback toolbar only when embedded without an integrated header */}
      {!onClose && showSource && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge/60 bg-surface-muted/50 px-2.5 py-1 text-[11px] text-content-subtle">
          <span className="font-mono uppercase">{lang} · {rawLines.length} L</span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setWrap((w) => !w)}
              className={cn(
                "rounded-md border px-2 py-0.5 text-[10.5px] font-medium active:bg-surface-hover",
                wrap
                  ? "border-accent/50 bg-accent/10 text-accent"
                  : "border-edge bg-surface text-content-muted",
              )}
            >
              {wrap ? t("layout.mobile.filesWrapOn") : t("layout.mobile.filesWrapOff")}
            </button>
            <button
              type="button"
              onClick={handleCopy}
              className="flex items-center gap-1 rounded-md border border-edge bg-surface px-2 py-0.5 text-[10.5px] font-medium text-content-muted active:bg-surface-hover"
            >
              {copied ? <IconCheck size={11} className="text-success" /> : <IconCopy size={11} />}
              {copied ? t("layout.mobile.filesCopied") : t("layout.mobile.filesCopyCode")}
            </button>
          </div>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        {isHtml && !sourceView ? (
          <div className="pb-safe absolute inset-0 overflow-hidden bg-white">
            <iframe
              key={path}
              title={name}
              srcDoc={content}
              sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals"
              className="block h-full w-full border-0 bg-white"
            />
          </div>
        ) : isMd && !sourceView ? (
          <div ref={scrollRef} className="pb-safe-6 absolute inset-0 overflow-auto px-3 py-2.5">
            <Markdown baseDir={dirname(path)}>{content}</Markdown>
          </div>
        ) : (
          <div
            ref={scrollRef}
            className="pb-safe-6 absolute inset-0 overflow-auto bg-surface py-1.5 font-mono text-[11.5px] leading-[1.52]"
          >
            {rawLines.map((lineText, idx) => {
              const lineNo = idx + 1;
              const isTargetLine =
                highlightStart != null &&
                highlightEnd != null &&
                lineNo >= highlightStart &&
                lineNo <= highlightEnd;
              const lineTokens = tokens?.[idx];
              return (
                <div
                  key={idx}
                  ref={lineNo === highlightStart ? targetLineRef : undefined}
                  className={cn(
                    "flex items-start",
                    wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre",
                    isTargetLine && "bg-accent/15",
                  )}
                >
                  <span
                    className={cn(
                      "sticky left-0 z-[1] w-7 shrink-0 select-none pr-1.5 text-right text-[10px] tabular-nums",
                      isTargetLine
                        ? "bg-accent/15 font-semibold text-accent-strong"
                        : "bg-surface text-content-subtle/60",
                    )}
                  >
                    {lineNo}
                  </span>
                  <span className="min-w-0 flex-1 pr-2 text-content">
                    {lineTokens ? (
                      lineTokens.length > 0 ? (
                        lineTokens.map((tok, ti) => (
                          <span key={ti} style={tok.color ? { color: tok.color } : undefined}>
                            {tok.content}
                          </span>
                        ))
                      ) : (
                        "\u00A0"
                      )
                    ) : (
                      lineText || "\u00A0"
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        )}

        {(isMd || isHtml) && (
          <button
            type="button"
            onClick={() => setSourceView((v) => !v)}
            title={sourceView ? t("ide.viewer.mdPreview") : t("ide.viewer.mdSource")}
            className="absolute bottom-[max(1.25rem,calc(env(safe-area-inset-bottom,0px)+0.75rem))] right-4 z-10 flex h-9 items-center gap-1.5 rounded-full border border-edge bg-surface-muted/95 px-3.5 text-xs font-medium text-content-muted shadow-lg backdrop-blur active:bg-surface-hover"
          >
            {sourceView ? <IconEye size={15} /> : <IconCode size={15} />}
            {sourceView ? t("ide.viewer.mdPreview") : t("ide.viewer.mdSource")}
          </button>
        )}
      </div>
    </div>
  );
}
