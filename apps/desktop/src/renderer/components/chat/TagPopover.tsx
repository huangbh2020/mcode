import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { api } from "@renderer/lib/api.js";
import {
  IconCopy,
  IconCheck,
  IconX,
  IconArrowsMaximize,
  IconExternalLink,
  IconLoader2,
  IconPhotoOff,
} from "@renderer/lib/icons.js";
import type { SessionContextPreviewResult } from "@contracts/ipc";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { isElectron } from "@renderer/lib/platform.js";
import { appResourceUrl } from "@renderer/lib/appResource.js";
import { authenticatedMediaUrl } from "@renderer/lib/webApi.js";
import { isImageFile, isVideoFile, type ContentTag } from "@renderer/lib/contentTag.js";

/**
 * Floating preview for a single content-tag chip. Shows the full pasted
 * content in a scrollable box with a Copy button.
 *
 * Anchored to the chip that opened it: positioned at the chip's TOP-RIGHT,
 * rising above the chip when there's room, or dropping below it when the
 * chip sits too close to the top of the viewport. Right-aligned to the
 * chip's right edge so the popover reads as growing out of the chip.
 *
 * Dismiss:
 *   - Click outside (mousedown on document)
 *   - ESC key
 *   - Clicking the chip body again (handled by parent — sets openTagId=null)
 *
 * The Copy button uses `navigator.clipboard.writeText` and shows a brief
 * "已复制" state on success. Falls back to selecting the text if the
 * clipboard API is unavailable (rare in Electron, but defensive).
 */
export function TagPopover({
  tag,
  anchorRect,
  onClose,
  onExpand,
}: {
  tag: ContentTag;
  /** Bounding box of the chip that opened this popover, in viewport
   *  coordinates (getBoundingClientRect). Drives the fixed positioning. */
  anchorRect: DOMRect;
  onClose: () => void;
  /** Expand the tag's content back into the composer as inline text, removing
   *  the chip. Only provided for paste tags — file/element tags are path
   *  references whose "content" is an @path string, not user text. */
  onExpand?: () => void;
}) {
  const { t } = useI18n();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  // Whether the popover has room to sit ABOVE the chip; falls back to below.
  // Computed after first measure so we can read the popover's own height.
  const [placeAbove, setPlaceAbove] = useState(true);

  // Image/video preview state (file tags whose path is a previewable image or video).
  const isImage = isImageFile(tag);
  const isVideo = isVideoFile(tag);
  const isSession = tag.kind === "session" && Boolean(tag.sessionMeta?.sessionId);
  const [natural, setNatural] = useState(false);
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [sessionPreview, setSessionPreview] = useState<SessionContextPreviewResult | null | undefined>(
    undefined,
  );

  // Lazily load session context preview when the popover opens for a session tag.
  useEffect(() => {
    const sid = tag.sessionMeta?.sessionId;
    if (!isSession || !sid) return;
    let cancelled = false;
    setSessionPreview(undefined);
    api.session
      .contextPreview({
        sessionId: sid,
        untilMessageId: tag.sessionMeta?.untilMessageId,
      })
      .then((res) => {
        if (!cancelled) setSessionPreview(res);
      })
      .catch(() => {
        if (!cancelled) setSessionPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isSession, tag.sessionMeta?.sessionId, tag.sessionMeta?.untilMessageId]);

  // Lazily load the image bytes as a data URL when the popover opens for an
  // image tag. Reuses the same IPC the IDE's image preview uses
  // (api.file.readBinary), which allows both project files and paste-temp
  // paths (the latter is explicitly whitelisted in main's readBinary handler).
  useEffect(() => {
    if (!isImage || !tag.filePath) return;
    let cancelled = false;
    setDataUrl(null);
    setNatural(false);
    api.file
      .readBinary({ filePath: tag.filePath })
      .then(({ dataUrl: url }) => {
        if (!cancelled) setDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setDataUrl("");
      });
    return () => {
      cancelled = true;
    };
  }, [isImage, tag.filePath]);

  // Measure once mounted and decide above/below. Also re-check on resize so
  // a window shrink doesn't leave the popover overflowing the top edge. For
  // image tags, re-measure when the data URL arrives so placement accounts
  // for the real image height (not the small loading spinner).
  useLayoutEffect(() => {
    const recompute = () => {
      const el = popoverRef.current;
      if (!el) return;
      const h = el.offsetHeight;
      // 8px gap between popover and chip.
      setPlaceAbove(anchorRect.top - 8 - h >= 0);
    };
    recompute();
    window.addEventListener("resize", recompute);
    return () => window.removeEventListener("resize", recompute);
  }, [anchorRect.top, dataUrl, sessionPreview]);

  // Outside-click + ESC close. Mirrors ModelDropdown's pattern.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      // The chip that opened us is OUTSIDE the popover; allow clicks on
      // chips to fall through to the parent's toggle handler instead of
      // swallowing them. We treat anything not inside the popover as
      // "outside" and close — the chip's own onClick will reopen.
      if (popoverRef.current && !popoverRef.current.contains(t)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  // Reset the "copied" pill after a moment so it doesn't linger.
  useEffect(() => {
    if (copyState === "idle") return;
    const t = setTimeout(() => setCopyState("idle"), 1200);
    return () => clearTimeout(t);
  }, [copyState]);

  const handleCopy = async () => {
    const textToCopy = isSession ? (sessionPreview?.previewText ?? tag.content) : tag.content;
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  };

  // Fixed positioning relative to the viewport. Right-align to the chip's
  // right edge; clamp the left so a wide popover never overflows the left
  // edge of the viewport. Vertically: sit just above (or below) the chip
  // with an 8px gap.
  const right = window.innerWidth - anchorRect.right;
  const minLeft = 8;
  const style: React.CSSProperties = {
    position: "fixed",
    right: Math.max(right, minLeft - 0) + 0,
    // When right-clamped (popover wider than available space on the right),
    // switch to a left anchor so it stays on screen.
    ...(right < minLeft ? { left: minLeft, right: "auto" as const } : {}),
    ...(placeAbove
      ? { bottom: window.innerHeight - anchorRect.top + 8 }
      : { top: anchorRect.bottom + 8 }),
  };

  // Image tags: pop up the bare image with no frame — no header bar, border,
  // or backdrop. Just the floating image anchored near the chip, plus a small
  // unobtrusive status pill while loading / on error. Closes on outside-click
  // / ESC (handled above); click the image to toggle zoom-to-fit / enlarged.
  if (isImage) {
    return (
      <div ref={popoverRef} style={style} className="z-30">
        {dataUrl === null ? (
          <div className="flex items-center gap-1.5 rounded-md bg-surface/95 px-2.5 py-1.5 text-[11px] text-content-subtle shadow-lg">
            <IconLoader2 size={12} className="animate-spin" /> {t("chat.tagPopover.loadingImage")}
          </div>
        ) : !dataUrl ? (
          <div className="flex flex-col items-center gap-1.5 rounded-md bg-surface/95 px-4 py-3 text-center text-content-subtle shadow-lg">
            <IconPhotoOff size={24} className="opacity-70" />
            <p className="text-[11px]">{t("chat.tagPopover.imageFailed")}</p>
          </div>
        ) : (
          <img
            src={dataUrl}
            alt={tag.preview}
            onClick={() => setNatural((n) => !n)}
            title={natural ? t("chat.tagPopover.shrink") : t("chat.tagPopover.enlarge")}
            className={cn(
              "rounded-md shadow-2xl",
              natural ? "cursor-zoom-out" : "cursor-zoom-in",
            )}
            style={
              natural
                ? { maxWidth: "calc(100vw - 16px)", maxHeight: "90vh" }
                : { maxWidth: "min(32rem, calc(100vw - 16px))", maxHeight: "70vh" }
            }
          />
        )}
      </div>
    );
  }

  if (isVideo && tag.filePath) {
    const videoSrc = isElectron
      ? appResourceUrl(tag.filePath)
      : (authenticatedMediaUrl(tag.filePath) ?? "");
    return (
      <div ref={popoverRef} style={style} className="z-30">
        {videoSrc ? (
          <video
            src={videoSrc}
            controls
            playsInline
            preload="metadata"
            className="max-h-[60vh] max-w-[min(28rem,calc(100vw-16px))] rounded-md bg-black shadow-2xl"
          />
        ) : (
          <div className="flex flex-col items-center gap-1.5 rounded-md bg-surface/95 px-4 py-3 text-center text-content-subtle shadow-lg">
            <p className="text-[11px]">{t("chatStream.video.unplayable")}</p>
          </div>
        )}
      </div>
    );
  }

  if (isSession && tag.sessionMeta) {
    const refId = tag.sessionMeta.sessionId;
    return (
      <div
        ref={popoverRef}
        style={style}
        className="z-30 flex max-h-72 w-[min(30rem,calc(100vw-16px))] flex-col overflow-hidden rounded-md border border-edge bg-surface shadow-2xl"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-surface-muted px-2.5 py-1.5">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[11px] font-medium text-content">
              {tag.sessionMeta.title}
            </div>
            <div className="text-[10px] text-content-subtle">
              {sessionPreview
                ? t("chat.tagPopover.sessionStats", {
                    messages: sessionPreview.messageCount,
                    chars: sessionPreview.charCount.toLocaleString(),
                  }) + (sessionPreview.truncated ? ` · ${t("chat.tagPopover.sessionTruncated")}` : "")
                : sessionPreview === undefined
                  ? t("chat.tagPopover.loadingSession")
                  : t("chat.tagPopover.sessionUnavailable")}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => {
                onClose();
                void useSessionStore.getState().openTab(refId);
              }}
              className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-accent transition-colors hover:bg-accent/10"
              title={t("chat.tagPopover.openSession")}
            >
              <IconExternalLink size={11} /> {t("chat.tagPopover.openSession")}
            </button>
            <button
              type="button"
              onClick={handleCopy}
              disabled={!sessionPreview?.previewText}
              className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content disabled:opacity-40"
              title={t("chat.tagPopover.copyFull")}
            >
              {copyState === "copied" ? (
                <>
                  <IconCheck size={11} /> {t("common.copied")}
                </>
              ) : (
                <>
                  <IconCopy size={11} /> {t("common.copy")}
                </>
              )}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="flex h-4 w-4 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
              title={t("common.close")}
              aria-label={t("chat.tagPopover.closePreview")}
            >
              <IconX size={11} />
            </button>
          </div>
        </div>
        <div className="max-h-56 overflow-auto px-3 py-2">
          {sessionPreview === undefined ? (
            <div className="flex items-center gap-1.5 py-4 text-[11px] text-content-subtle">
              <IconLoader2 size={12} className="animate-spin" /> {t("chat.tagPopover.loadingSession")}
            </div>
          ) : !sessionPreview || !sessionPreview.previewText ? (
            <div className="py-4 text-[11px] text-content-subtle">
              {t("chat.tagPopover.sessionUnavailable")}
            </div>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-mono [font-size:var(--chat-fs-xs)] leading-relaxed text-content">
              {sessionPreview.previewText}
            </pre>
          )}
        </div>
      </div>
    );
  }

  // Paste / element tags: framed popover with header (char count + copy/close).
  return (
    <div
      ref={popoverRef}
      style={style}
      className="z-30 flex max-h-60 w-[min(28rem,calc(100vw-16px))] flex-col overflow-hidden rounded-md border border-edge bg-surface shadow-2xl"
    >
      {/* Header: char count + copy/close */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-surface-muted px-2 py-1">
        <span className="text-[10px] text-content-muted">
          {t("chat.tagPopover.charCount", { n: tag.content.length.toLocaleString() })}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={handleCopy}
            className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            title={t("chat.tagPopover.copyFull")}
          >
            {copyState === "copied" ? (
              <>
                <IconCheck size={11} /> {t("common.copied")}
              </>
            ) : copyState === "failed" ? (
              t("chat.tagPopover.copyFailed")
            ) : (
              <>
                <IconCopy size={11} /> {t("common.copy")}
              </>
            )}
          </button>
          {onExpand && (
            <button
              type="button"
              onClick={() => {
                onExpand();
                onClose();
              }}
              className="flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
              title={t("chat.tagPopover.expandTitle")}
            >
              <IconArrowsMaximize size={11} /> {t("chat.tagPopover.expand")}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="flex h-4 w-4 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
            title={t("common.close")}
            aria-label={t("chat.tagPopover.closePreview")}
          >
            <IconX size={11} />
          </button>
        </div>
      </div>
      {/* Content: scrollable, preserves whitespace, monospace so code/log
          pastes keep their original column alignment. */}
      <pre className="max-h-52 overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono [font-size:var(--chat-fs-xs)] leading-relaxed text-content">
        {tag.content}
      </pre>
    </div>
  );
}
