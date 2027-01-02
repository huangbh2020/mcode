/**
 * Inline, clickable file-path link for chat output.
 *
 * Renders as a dotted-underlined accent-colored `<span>` inside prose. On
 * click (or Enter/Space for keyboard users) it asynchronously resolves the
 * token via {@link resolveFilePathToken}:
 *  - 1 candidate  -> opens it directly in the IDE editor (`openFileInIde`).
 *  - >1 candidate -> opens a base-ui `Menu` anchored to the span listing the
 *                    matches (file-type icon + relative path); selecting one
 *                    opens it.
 *  - 0 candidates -> opens a small menu with a disabled "未找到匹配文件" row.
 *
 * Resolution is click-triggered and IPC-bound, never at render time, so this
 * component is cheap to embed in streaming markdown text nodes.
 */
import { useMemo, useRef, useState, type MouseEvent, type KeyboardEvent, type ReactNode } from "react";
import { Menu } from "@base-ui/react/menu";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { basename } from "@renderer/lib/path.js";
import { FileTypeIcon } from "@renderer/lib/fileIcon.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import {
  getActiveFilesWorkspaceSnapshot,
  openFileInBotRightPanel,
} from "@renderer/lib/activeFilesWorkspace.js";
import { localPathToFileUrl } from "@renderer/lib/browserUrl.js";
import { isElectron } from "@renderer/lib/platform.js";
import {
  resolveFilePathToken,
  type ResolvedCandidate,
} from "@renderer/lib/fileLink.js";
import { IconLoader2, IconAlertTriangle } from "@renderer/lib/icons.js";

/** Shared menu styling - mirrors OpenTabsBar/FileTree for consistency. */
const MENU_POPUP_CLASS = cn(
  "z-50 flex max-h-[min(var(--available-height,calc(100dvh-24px)),calc(100dvh-env(safe-area-inset-top,0px)-24px))] min-w-[220px] max-w-[min(400px,calc(100vw-16px))] flex-col overflow-hidden rounded-md border border-edge bg-surface py-1 shadow-2xl",
  "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
  "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
  "transition-[transform,opacity] duration-100",
);
const MENU_ITEM_CLASS = cn(
  "flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-xs text-content-muted outline-none select-none",
  "data-[highlighted]:bg-surface-muted",
);

/**
 * Accent hyperlink face shared by the bare-span face and the `asLink` anchor
 * face. Markdown file links (the `a` override in Markdown.tsx) render through
 * `asLink`, so a model-emitted `[label](path)` link looks EXACTLY like an
 * auto-linkified path in the same reply — one clickable-file affordance, never
 * a second color.
 */
export const FILE_LINK_FACE_CLASS = cn(
  "sk-file-link rounded-[2px] underline decoration-dotted decoration-accent/60 underline-offset-2 text-accent-strong hover:bg-accent/10",
);

/** Chip face — pure text hyperlink style without background or border.
 *  Displays an icon + underlined link text, blending naturally into prose.
 *  Same accent text as {@link FILE_LINK_FACE_CLASS} (file citation chips are
 *  clickable files too — never the violet info color). */
const CHIP_CLASS = cn(
  "inline-flex max-w-full items-center gap-1 align-middle text-accent-strong transition-opacity hover:opacity-80 [font-size:var(--chat-fs-xs)]",
);

export function FileLink({
  token,
  projectPath,
  display,
  asLink = false,
  chip = false,
  plain = false,
  title,
  line,
  endLine,
  column,
}: {
  token: string;
  /** Project root to resolve relative tokens against. When null/undefined,
   *  only absolute-path tokens can be opened (safe degradation). */
  projectPath?: string | null;
  /** Rendered content (defaults to `token`). Lets a markdown anchor keep the
   *  model's link text instead of the raw href. */
  display?: ReactNode;
  /** Render as a real `<a href>` (markdown link position) instead of a
   *  `<span>`; clicks are intercepted and resolved exactly the same way. */
  asLink?: boolean;
  /** Chip face (see {@link CHIP_CLASS}) instead of the underlined span. */
  chip?: boolean;
  /** Neutral subdued link face for process-panel tool rows (no bright blue
   *  until hovered, keeping the process surface calm). */
  plain?: boolean;
  /** Hover tooltip. Defaults to the "click to open" hint; pass the full
   *  path when the visible text is only a file name. */
  title?: string;
  /** 1-based position jumped to after opening (from a `path:line[:col]`
   *  suffix or a GitHub-style `#L133` anchor absorbed at split time). */
  line?: number;
  /** Last line of the highlighted range (from a `#L133-L152` anchor). When
   *  present the editor selects + highlights `line..endLine` instead of
   *  placing a lone caret. */
  endLine?: number;
  column?: number;
}) {
  const elRef = useRef<HTMLElement | null>(null);
  const [loading, setLoading] = useState(false);
  const [candidates, setCandidates] = useState<ResolvedCandidate[] | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const { t } = useI18n();
  const tooltip = title ?? t("chatStream.fileLink.clickToOpen");

  /** Virtual anchor built from the element's current rect, so the candidate
   *  menu opens right below the clicked token. Recomputed each open via the
   *  controlled `open` transition (we only need it while open). */
  const anchor = useMemo(
    () => ({
      getBoundingClientRect: () => {
        const el = elRef.current;
        if (!el) {
          return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0, toJSON: () => ({}) };
        }
        return el.getBoundingClientRect();
      },
    }),
    [],
  );

  /** Open a resolved candidate: on desktop, HTML files referenced in prose
   *  (no `plain` tool-row flag and no explicit `:line` target) preview in the
   *  built-in browser first; Markdown files open in Document (WYSIWYG) mode
   *  even if previously viewed in diff/source; other files open in the IDE
   *  editor. The mobile shell has no editor column, so it opens the read-only
   *  fullscreen viewer. */
  const openCandidatePath = (c: ResolvedCandidate) => {
    const store = useSessionStore.getState();
    if (isElectron) {
      if (!plain && line == null && /\.html?$/i.test(c.path)) {
        store.openUrlInBrowser(localPathToFileUrl(c.path));
      } else {
        const viewMode =
          !plain && line == null && /\.(?:md|markdown)$/i.test(c.path)
            ? ("wysiwyg" as const)
            : undefined;
        openFileInBotRightPanel(c.path, { line, endLine, column, viewMode });
      }
    } else {
      // Sync Bot file workspace selection (if applicable) and open directly
      // in the fullscreen mobile preview with optional line highlight.
      openFileInBotRightPanel(c.path, { line, endLine, column });
    }
  };

  const resolve = async () => {
    if (loading) return;
    setLoading(true);
    setCandidates(null);
    try {
      const snap = getActiveFilesWorkspaceSnapshot();
      const effectiveProjectPath = projectPath ?? snap.path;
      let result = await resolveFilePathToken(token, effectiveProjectPath);
      // In Bot chats, a relative/bare path (e.g. `SOUL.md` or a file inside
      // another authorized project / Worker worktree) may live outside the
      // currently active workspace option — check the remaining Bot workspaces
      // when the primary root yields no match.
      if (result.length === 0 && snap.isBotContext && snap.options.length > 0) {
        const seen = new Set<string>();
        const fallbackMatches: ResolvedCandidate[] = [];
        for (const opt of snap.options) {
          if (!opt.path || opt.path === effectiveProjectPath) continue;
          const hits = await resolveFilePathToken(token, opt.path);
          for (const h of hits) {
            const key = h.path.replace(/\\/g, "/").toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);
            fallbackMatches.push(h);
          }
        }
        result = fallbackMatches;
      }
      setCandidates(result);
      if (result.length === 1) {
        // Unique match - open immediately, no menu.
        openCandidatePath(result[0]);
        setMenuOpen(false);
      } else {
        // 0 or >1 - show the picker (empty state renders a disabled row).
        setMenuOpen(true);
      }
    } catch {
      setCandidates([]);
      setMenuOpen(true);
    } finally {
      setLoading(false);
    }
  };

  const handleClick = (e: MouseEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    void resolve();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      e.stopPropagation();
      void resolve();
    }
  };

  const openCandidate = (c: ResolvedCandidate) => {
    openCandidatePath(c);
    setMenuOpen(false);
  };

  const content = (
    <>
      {display ?? token}
      {loading && <IconLoader2 size={10} className="ml-0.5 inline animate-spin align-baseline opacity-70" />}
    </>
  );

  return (
    <>
      {asLink ? (
        <a
          ref={(el) => {
            elRef.current = el;
          }}
          href={token}
          title={tooltip}
          onClick={handleClick}
          onAuxClick={(e) => e.preventDefault()}
          className={cn("cursor-pointer", FILE_LINK_FACE_CLASS, loading && "opacity-60")}
        >
          {content}
        </a>
      ) : (
        <span
          ref={(el) => {
            elRef.current = el;
          }}
          role="button"
          tabIndex={0}
          title={tooltip}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          className={cn(
            "cursor-pointer",
            chip
              ? CHIP_CLASS
              : plain
                ? "text-content-subtle transition-colors group-hover:text-content hover:text-accent-strong hover:underline hover:decoration-dotted underline-offset-2"
                : // accent-strong: small accent TEXT must sit at the 700 stop in
                  // light theme (≥4.5:1); dark theme's strong === default accent.
                  FILE_LINK_FACE_CLASS,
            loading && "opacity-60",
          )}
        >
          {content}
        </span>
      )}

      {(menuOpen || candidates !== null) && (
        <Menu.Root open={menuOpen} onOpenChange={(open) => setMenuOpen(open)}>
          <Menu.Portal>
            <Menu.Positioner
              anchor={anchor}
              side="bottom"
              align="start"
              sideOffset={4}
              collisionPadding={{ top: 12, right: 8, bottom: 12, left: 8 }}
              className="z-50"
            >
              <Menu.Popup className={MENU_POPUP_CLASS}>
                {candidates === null ? null : candidates.length === 0 ? (
                  <div className={cn(MENU_ITEM_CLASS, "cursor-default opacity-70")}>
                    <IconAlertTriangle size={14} className="shrink-0 text-content-subtle" />
                    <span>{t("chatStream.fileLink.noMatch")}</span>
                  </div>
                ) : (
                  <>
                    <div className="shrink-0 px-2.5 py-1 text-[10px] uppercase tracking-wide text-content-subtle">
                      {t("chatStream.fileLink.matchCount", { n: candidates.length })}
                    </div>
                    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                      {candidates.map((c) => (
                        <Menu.Item
                          key={c.path}
                          className={MENU_ITEM_CLASS}
                          onClick={() => openCandidate(c)}
                        >
                          <FileTypeIcon path={c.path} size={14} className="shrink-0" />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium text-content">{basename(c.path)}</span>
                            <span className="block truncate text-[10px] text-content-subtle">{c.relativePath}</span>
                          </span>
                        </Menu.Item>
                      ))}
                    </div>
                  </>
                )}
              </Menu.Popup>
            </Menu.Positioner>
          </Menu.Portal>
        </Menu.Root>
      )}
    </>
  );
}
