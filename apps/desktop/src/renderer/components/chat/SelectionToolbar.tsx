/**
 * Floating mini toolbar shown when the user selects text inside a chat
 * message: [copy] [add bookmark] [add to chat] [ask side chat]. Copy stays
 * first-class here — selecting text in a chat is usually about copying, so
 * the other affordances ride along instead of replacing it.
 *
 * Anchored above the selection rect with `position: fixed` + a portal to
 * document.body — the chat list is a LegendList whose items carry
 * `contain: paint`, which would clip an in-place absolutely-positioned
 * toolbar (the same reason TagPopover portals from MessageBlocks).
 *
 * Closing: outside mousedown / ESC / selection collapse (selectionchange) /
 * any scroll. The rect is a mouseup snapshot, so once anything scrolls the
 * anchor is stale — closing is simpler and calmer than tracking it live.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@renderer/lib/cn.js";
import { copyText } from "@renderer/lib/clipboard.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconBookmark, IconCheck, IconCopy, IconMessages, IconQuote } from "@renderer/lib/icons.js";

/** What the owning ChatPane captured at mouseup: a viewport-space snapshot of
 *  the selection plus the message it belongs to (resolved from
 *  `[data-message-id]` on the selection's anchor node). Plain numbers, not a
 *  live DOMRect — the DOM moves on, the toolbar only needs the snapshot. */
export interface SelectionToolbarState {
  rect: { top: number; bottom: number; left: number; right: number };
  text: string;
  messageId: string;
  role: "user" | "assistant";
}

export function SelectionToolbar({
  state,
  onAddBookmark,
  onAddToChat,
  onAskSideChat,
  showAddToChat = true,
  onClose,
}: {
  state: SelectionToolbarState;
  /** Called with the captured state; the owner persists the bookmark, clears
   *  the selection and closes the toolbar (which the selectionchange close
   *  would do anyway once the selection is gone). */
  onAddBookmark: (s: SelectionToolbarState) => void;
  /** Seed THIS chat's composer with the selected text as a content card. */
  onAddToChat: (s: SelectionToolbarState) => void;
  /** Send the selection to the side chat (opens the ask tab and seeds its
   *  composer with the text). */
  onAskSideChat: (s: SelectionToolbarState) => void;
  /** False hides the add-to-chat button — panes rendered without a composer
   *  (automation runs in SchedPanel) have nowhere for the text to land, and
   *  a silent no-op button is worse than an absent one. */
  showAddToChat?: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const barRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.toString().trim().length === 0) onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    document.addEventListener("selectionchange", onSelectionChange);
    // Capture phase: the chat scrolls inside the LegendList container, which
    // doesn't bubble a scroll event to document.
    document.addEventListener("scroll", onClose, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  // Reset the copy check feedback after a moment so it doesn't linger.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1200);
    return () => clearTimeout(timer);
  }, [copied]);

  const handleCopy = async () => {
    if (await copyText(state.text)) {
      setCopied(true);
    }
  };

  const centerX = (state.rect.left + state.rect.right) / 2;
  const [leftPx, setLeftPx] = useState(() =>
    Math.min(Math.max(centerX, 140), window.innerWidth - 140),
  );

  // Measure the rendered pill width so the toolbar never clips off the
  // left/right viewport edges when selecting text near a pane border.
  useLayoutEffect(() => {
    const el = barRef.current;
    if (!el) return;
    const half = el.offsetWidth / 2;
    const margin = 8;
    const minCenter = Math.min(half + margin, window.innerWidth / 2);
    const maxCenter = Math.max(window.innerWidth - half - margin, window.innerWidth / 2);
    setLeftPx(Math.min(Math.max(centerX, minCenter), maxCenter));
  }, [centerX, copied, showAddToChat]);

  const above = state.rect.top > 48;
  const style: React.CSSProperties = {
    position: "fixed",
    left: leftPx,
    transform: "translateX(-50%)",
    ...(above
      ? { top: Math.max(state.rect.top - 40, 8) }
      : { top: Math.min(state.rect.bottom + 8, window.innerHeight - 44) }),
  };

  return createPortal(
    <div
      ref={barRef}
      style={style}
      // preventDefault on mousedown keeps the text selected while the user
      // reaches for a button — without it the click collapses the selection
      // and the selectionchange close above fires before the click lands.
      onMouseDown={(e) => e.preventDefault()}
      className="animate-[bookmark-bar-in_120ms_ease-out] z-50 flex items-center gap-0.5 rounded-full border border-edge bg-surface/95 p-1 shadow-xl backdrop-blur-md"
    >
      <button
        type="button"
        onClick={() => void handleCopy()}
        title={copied ? t("chatStream.bookmark.copied") : t("chatStream.bookmark.copyTitle")}
        className={cn(
          "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors",
          "text-content-muted hover:bg-surface-hover hover:text-content",
          copied && "bg-accent/10 text-accent",
        )}
      >
        {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
        <span>{copied ? t("chatStream.bookmark.copied") : t("chatStream.bookmark.copy")}</span>
      </button>
      <span className="h-3.5 w-px shrink-0 bg-edge/60" />
      <button
        type="button"
        onClick={() => onAddBookmark(state)}
        title={t("chatStream.bookmark.add")}
        className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium text-content-muted transition-colors hover:bg-warning/10 hover:text-warning"
      >
        <IconBookmark size={12} />
        <span>{t("chatStream.bookmark.shortAdd")}</span>
      </button>
      {showAddToChat && (
        <>
          <span className="h-3.5 w-px shrink-0 bg-edge/60" />
          <button
            type="button"
            onClick={() => onAddToChat(state)}
            title={t("chatStream.bookmark.addToChat")}
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-medium text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
          >
            <IconQuote size={12} />
            <span>{t("chatStream.bookmark.shortAddToChat")}</span>
          </button>
        </>
      )}
      {isElectron && (
        <>
          <span className="h-3.5 w-px shrink-0 bg-edge/60" />
          <button
            type="button"
            onClick={() => onAskSideChat(state)}
            title={t("chatStream.bookmark.askSideChat")}
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold text-accent transition-colors hover:bg-accent/12"
          >
            <IconMessages size={12} />
            <span>{t("chatStream.bookmark.shortAskSideChat")}</span>
          </button>
        </>
      )}
    </div>,
    document.body,
  );
}
