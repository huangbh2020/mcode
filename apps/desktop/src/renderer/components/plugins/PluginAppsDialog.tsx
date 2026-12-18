/**
 * Top-toolbar App Extensions modal dialog.
 *
 * Triggered from the puzzle button in `Titlebar` so users can browse, install,
 * mount dev folders, approve permissions, configure settings, and inspect logs
 * for all Plugin Platform v2 app extensions without navigating into Settings.
 */
import { useRef } from "react";
import { Dialog } from "@renderer/components/ui/index.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";
import { IconPuzzle, IconX } from "@renderer/lib/icons.js";
import { PluginAppsPane } from "@renderer/components/settings/PluginAppsPanel.js";

export function PluginAppsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open, popupRef);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop />
        <Dialog.Popup className="w-[min(780px,92vw)] max-w-none overflow-hidden p-0">
          <div ref={popupRef} className="flex max-h-[82vh] flex-col overflow-hidden">
            <div className="flex shrink-0 items-center justify-between gap-2 border-b border-edge px-4 py-3">
              <div className="flex items-center gap-2">
                <IconPuzzle size={16} className="shrink-0 text-accent" />
                <Dialog.Title className="text-sm font-semibold text-content">
                  {t("settings.pluginApps.tabLabel")}
                </Dialog.Title>
              </div>
              <Dialog.Close
                aria-label={t("common.close")}
                className="flex h-7 w-7 items-center justify-center rounded-md text-content-subtle transition-colors hover:bg-surface-hover hover:text-content"
              >
                <IconX size={15} />
              </Dialog.Close>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
              <PluginAppsPane className="flex" />
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
