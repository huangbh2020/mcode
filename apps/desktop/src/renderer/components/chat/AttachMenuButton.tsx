import { useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import { cn } from "@renderer/lib/cn.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import {
  IconAt,
  IconCommand,
  IconFileText,
  IconMessages,
  IconPaperclip,
  IconPhoto,
  IconPlus,
  IconVideo,
} from "@renderer/lib/icons.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";

/**
 * Single "+" entry for composer attachments and quick triggers.
 *
 * Replaces the two dedicated icon buttons (paperclip + image) that used to sit
 * side by side at the left of the composer's action row — one button instead of
 * two keeps the row calm. The menu carries:
 *   - attach context files (project file picker)
 *   - add images (OS picker)
 *   - slash commands: inserts a `/` at the caret, which the composer's
 *     trigger-detection (recomputePicker) turns into the inline command picker
 *     — the exact same flow as typing `/` by hand (see ChatPane's
 *     openSlashCommand).
 *
 * Direct drag-drop / paste onto the composer keeps working independently of
 * this menu, so the extra click only affects the button-initiated path.
 *
 * Built on @base-ui/react Menu like the other composer dropdowns; the popup is
 * portaled to document.body so it isn't clipped by the composer card.
 */
export function AttachMenuButton({
  disabled,
  segment = false,
  onPickFiles,
  onPickImages,
  onPickVideos,
  onPickLocalFiles,
  onPickSessions,
  onMention,
  mentionLabel,
  onSlashCommand,
}: {
  disabled: boolean;
  /** Pill-segment presentation: rendered INSIDE the composer mini pill as
   *  its first segment (ComposerToolbar pill layout) — compact square
   *  trigger with the pill's hover language instead of the freestanding
   *  icon-button look. */
  segment?: boolean;
  /** Open the project-file attach picker (same action as the old paperclip). */
  onPickFiles: () => void;
  /** Open the OS / device image picker (omit when images aren't supported). */
  onPickImages?: () => void;
  /** Open the device video picker (mobile upload). */
  onPickVideos?: () => void;
  /** Open the device generic file/attachment picker (mobile upload). */
  onPickLocalFiles?: () => void;
  /** Open the historical-session reference picker. */
  onPickSessions?: () => void;
  /** Insert an `@` trigger into the editor, opening the mention picker (Peer Bot / Project / File). */
  onMention?: () => void;
  /** Optional custom label for the `@` mention trigger row. */
  mentionLabel?: string;
  /** Insert a `/` trigger into the editor, opening the command picker. */
  onSlashCommand: () => void;
}) {
  const { t } = useI18n();
  // While the menu is open the embedded browser view is suppressed — but only
  // when the portaled popup actually reaches the browser's rect (the ref lets
  // useSuppressBrowserView measure it); otherwise the browser stays visible.
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open, popupRef);

  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      <Menu.Trigger
        disabled={disabled}
        className={cn(
          "composer-attach-btn inline-flex shrink-0 items-center justify-center rounded-full",
          segment ? "h-7 w-7" : "h-8 w-8",
        )}
        title={t("chat.attachMenu")}
        aria-label={t("chat.attachMenu")}
      >
        <IconPlus size={segment ? 15 : 17} stroke={2.2} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner
          side="top"
          align="start"
          collisionPadding={{ top: 12, right: 8, bottom: 12, left: 8 }}
          className="z-50"
        >
          <Menu.Popup
            ref={popupRef}
            className={cn(
              "z-50 max-h-[min(var(--available-height,calc(100dvh-24px)),calc(100dvh-env(safe-area-inset-top,0px)-24px))] min-w-[200px] max-w-[calc(100vw-16px)] origin-bottom-left overflow-y-auto overscroll-contain rounded-lg border border-edge bg-surface py-1.5 shadow-2xl",
              "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
              "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
              "transition-[transform,opacity] duration-100",
            )}
          >
            <Menu.Item
              onClick={onPickFiles}
              className={cn(
                "flex w-full items-center gap-2 px-3 text-left text-[13px] outline-none select-none",
                isElectron ? "py-2" : "py-2.5",
                "text-content-muted data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
              )}
            >
              <IconFileText size={14} className="shrink-0 opacity-80" />
              <span className="font-medium">{t("chat.attachFiles")}</span>
            </Menu.Item>
            {onPickImages && (
              <Menu.Item
                onClick={onPickImages}
                className={cn(
                  "flex w-full items-center gap-2 px-3 text-left text-[13px] outline-none select-none",
                  isElectron ? "py-2" : "py-2.5",
                  "text-content-muted data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                )}
              >
                <IconPhoto size={14} className="shrink-0 opacity-80" />
                <span className="font-medium">{t("chat.addImage")}</span>
              </Menu.Item>
            )}
            {onPickVideos && (
              <Menu.Item
                onClick={onPickVideos}
                className={cn(
                  "flex w-full items-center gap-2 px-3 text-left text-[13px] outline-none select-none",
                  isElectron ? "py-2" : "py-2.5",
                  "text-content-muted data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                )}
              >
                <IconVideo size={14} className="shrink-0 opacity-80" />
                <span className="font-medium">{t("chat.addVideo")}</span>
              </Menu.Item>
            )}
            {onPickLocalFiles && (
              <Menu.Item
                onClick={onPickLocalFiles}
                className={cn(
                  "flex w-full items-center gap-2 px-3 text-left text-[13px] outline-none select-none",
                  isElectron ? "py-2" : "py-2.5",
                  "text-content-muted data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                )}
              >
                <IconPaperclip size={14} className="shrink-0 opacity-80" />
                <span className="font-medium">{t("chat.uploadFile")}</span>
              </Menu.Item>
            )}
            {onPickSessions && (
              <Menu.Item
                onClick={onPickSessions}
                className={cn(
                  "flex w-full items-center gap-2 px-3 text-left text-[13px] outline-none select-none",
                  isElectron ? "py-2" : "py-2.5",
                  "text-content-muted data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                )}
              >
                <IconMessages size={14} className="shrink-0 opacity-80" />
                <span className="font-medium">{t("chat.attachSessions")}</span>
              </Menu.Item>
            )}
            <div className="my-1 border-t border-edge" />
            {onMention && (
              <Menu.Item
                onClick={onMention}
                className={cn(
                  "flex w-full items-center gap-2 px-3 text-left text-[13px] outline-none select-none",
                  isElectron ? "py-2" : "py-2.5",
                  "text-content-muted data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                )}
              >
                <IconAt size={14} className="shrink-0 opacity-80" />
                <span className="font-medium">{mentionLabel ?? t("chat.mentionMenu")}</span>
              </Menu.Item>
            )}
            <Menu.Item
              onClick={onSlashCommand}
              className={cn(
                "flex w-full items-center gap-2 px-3 text-left text-[13px] outline-none select-none",
                isElectron ? "py-2" : "py-2.5",
                "text-content-muted data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
              )}
            >
              <IconCommand size={14} className="shrink-0 opacity-80" />
              <span className="font-medium">{t("chat.slashMenu")}</span>
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
