import { forwardRef } from "react";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { IconBell, IconClipboard, IconDatabase, IconFile, IconFolder, IconCode, IconMessage, IconMessages, IconPhoto, IconRobot, IconVideo, IconX } from "@renderer/lib/icons.js";
import { getProviderIcon } from "@renderer/lib/providerIcon.js";
import { isImageFile, isVideoFile, type ContentTag } from "@renderer/lib/contentTag.js";

/**
 * A single content-tag chip rendered above the textarea in the composer.
 * Click the body to toggle its popover preview; click the × to remove.
 *
 * Uses the theme accent color so "interactive composer addition" reads as
 * part of the app's brand surface. Visually distinct from tool-approval
 * cards (amber) and plan-approval cards (violet), each of which represents
 * a *blocking* decision; a tag is just a piece of draft content the user
 * is composing with.
 *
 * Forwards its ref so the parent can measure the chip's bounding box and
 * anchor the preview popover to the chip's top-right corner.
 */
export const ContentTagChip = forwardRef<
  HTMLSpanElement,
  {
    tag: ContentTag;
    /** Whether this chip's popover is currently shown. Affects the
     *  visual emphasis (active chip gets a stronger border). */
    open: boolean;
    onToggle: () => void;
    onRemove: () => void;
  }
>(function ContentTagChip({ tag, open, onToggle, onRemove }, ref) {
  const { t } = useI18n();
  const isFile = tag.kind === "file";
  const isElement = tag.kind === "element";
  const isAnnotation = tag.kind === "annotation";
  const isSession = tag.kind === "session";
  const isPluginMention = tag.kind === "pluginMention";
  const isWebhookNotify = tag.kind === "webhookNotify";
  const isProject = tag.kind === "project";
  const isBot = tag.kind === "bot";
  const sessionProviderIcon = isSession && tag.sessionMeta?.providerId
    ? getProviderIcon(tag.sessionMeta.providerId)
    : null;
  const labelText =
    isSession && tag.sessionMeta
      ? tag.sessionMeta.title
      : isAnnotation && tag.annotationMeta
      ? tag.annotationMeta.fileCount <= 1
        ? t("chat.tag.annotationsSummarySingle", {
            count: tag.annotationMeta.count,
            name: tag.annotationMeta.firstFileName,
          })
        : t("chat.tag.annotationsSummary", {
            count: tag.annotationMeta.count,
            files: tag.annotationMeta.fileCount,
          })
      : isElement && tag.elementBatchMeta
        ? tag.elementBatchMeta.count <= 1
          ? t("chat.tag.elementAnnotationSingle", {
              name: tag.elementBatchMeta.firstPreview,
            })
          : tag.elementBatchMeta.annotatedCount > 0
            ? t("chat.tag.elementAnnotationsSummary", {
                count: tag.elementBatchMeta.count,
                annotated: tag.elementBatchMeta.annotatedCount,
              })
            : t("chat.tag.elementsSummary", {
                count: tag.elementBatchMeta.count,
              })
        : tag.preview;
  return (
    <span
      ref={ref}
      className={cn(
        // composer-tag-in: spring entrance when the chip mounts (paste
        // promotion, file drop, @-mention pick) — see styles.css.
        "composer-tag-in inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] transition-colors",
        open
          ? "border-accent/60 bg-accent/10 text-content ring-1 ring-accent/30 shadow-xs"
          : "border-edge/70 bg-surface-card text-content hover:bg-surface-hover/80 hover:border-edge shadow-2xs",
      )}
    >
      <button
        type="button"
        onClick={isWebhookNotify || isProject || isBot ? undefined : onToggle}
        title={
          isBot
            ? (tag.botMeta?.description || tag.botMeta?.name || tag.preview)
            : isProject
            ? (tag.projectMeta?.path ?? tag.projectMeta?.name ?? tag.preview)
            : isWebhookNotify
            ? t("chatStream.webhook.mentionChipTitle")
            : isSession
            ? (open ? t("chat.tag.hidePreview") : t("chat.tag.viewSession"))
            : isFile
            ? (tag.filePath ?? tag.preview)
            : isAnnotation
              ? (open ? t("chat.tag.hidePreview") : t("chat.tag.viewAnnotations"))
              : isElement
                ? (open ? t("chat.tag.hidePreview") : t("chat.tag.viewElement"))
                : open ? t("chat.tag.hidePreview") : t("chat.tag.viewContent")
        }
        className="flex items-center gap-1.5"
      >
        {isBot ? (
          <IconRobot
            size={12}
            className="shrink-0 opacity-90"
            style={tag.botMeta?.avatarColor ? { color: tag.botMeta.avatarColor } : undefined}
          />
        ) : isProject ? (
          <IconFolder size={12} className="shrink-0 text-accent opacity-90" />
        ) : isWebhookNotify ? (
          <IconBell size={12} className="shrink-0 text-amber-500 opacity-90" />
        ) : isSession ? (
          sessionProviderIcon ? (
            <sessionProviderIcon.Icon size={12} className={cn("shrink-0 opacity-90", sessionProviderIcon.color)} />
          ) : (
            <IconMessages size={12} className="shrink-0 text-accent opacity-90" />
          )
        ) : isPluginMention ? (
          <IconDatabase size={12} className="shrink-0 text-accent opacity-90" />
        ) : isFile ? (
          isImageFile(tag) ? (
            <IconPhoto size={12} className="shrink-0 text-violet-500 opacity-90" />
          ) : isVideoFile(tag) ? (
            <IconVideo size={12} className="shrink-0 text-purple-500 opacity-90" />
          ) : (
            <IconFile size={12} className="shrink-0 text-blue-500 opacity-90" />
          )
        ) : isAnnotation ? (
          <IconMessage size={12} className="shrink-0 text-amber-500 opacity-90" />
        ) : isElement ? (
          <IconCode size={12} className="shrink-0 text-amber-500 opacity-90" />
        ) : (
          <IconClipboard size={12} className="shrink-0 text-emerald-500 opacity-90" />
        )}
        <span className="max-w-[180px] truncate font-normal text-content">{labelText}</span>
      </button>
      <button
        type="button"
        onClick={onRemove}
        title={t("chat.tag.removeTitle")}
        aria-label={t("chat.tag.removeTitle")}
        className="ml-0.5 flex h-4 w-4 items-center justify-center rounded text-content-muted transition-colors hover:bg-surface-hover hover:text-content"
      >
        <IconX size={11} />
      </button>
    </span>
  );
});
