import { useRef, useState } from "react";
import { Menu } from "@base-ui/react/menu";
import type { TabsFilePreviewPlacement } from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCheck,
  IconChevronDown,
  IconLayoutColumns,
  IconLayoutSidebarRight,
  IconSquare,
  type TablerIconProps,
} from "@renderer/lib/icons.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useActiveFilesWorkspace } from "@renderer/lib/activeFilesWorkspace.js";
import { useSuppressBrowserView } from "@renderer/hooks/useSuppressBrowserView.js";

export interface EditorPlacementOption {
  value: TabsFilePreviewPlacement;
  icon: React.ComponentType<TablerIconProps>;
  labelKey: MessageId;
  descKey: MessageId;
  shortLabelKey: MessageId;
  hintKey: MessageId;
}

export const EDITOR_PLACEMENT_OPTIONS: readonly EditorPlacementOption[] = [
  {
    value: "center",
    icon: IconSquare,
    labelKey: "ide.files.placementCenterAction",
    descKey: "ide.files.placementCenterDesc",
    shortLabelKey: "ide.files.placementShortCenter",
    hintKey: "ide.files.placementCenterHint",
  },
  {
    value: "center-split",
    icon: IconLayoutColumns,
    labelKey: "ide.files.placementCenterSplitAction",
    descKey: "ide.files.placementCenterSplitDesc",
    shortLabelKey: "ide.files.placementShortCenterSplit",
    hintKey: "ide.files.placementCenterSplitHint",
  },
  {
    value: "sidebar",
    icon: IconLayoutSidebarRight,
    labelKey: "ide.files.placementSidebarAction",
    descKey: "ide.files.placementSidebarDesc",
    shortLabelKey: "ide.files.placementShortSidebar",
    hintKey: "ide.files.placementSidebarHint",
  },
] as const;

export function getEditorPlacementOption(
  placement: TabsFilePreviewPlacement,
): EditorPlacementOption {
  return (
    EDITOR_PLACEMENT_OPTIONS.find((opt) => opt.value === placement) ??
    EDITOR_PLACEMENT_OPTIONS[0]
  );
}

interface EditorPlacementMenuProps {
  /** Visual density preset matching the host chrome:
   *  - `titlebar`: 16px icon button inside the top titlebar (no-drag region)
   *  - `subbar`: compact pill with icon + short current mode label + chevron
   *  - `icon`: compact 14px icon button (e.g. OpenTabsBar trailing slot) */
  variant?: "titlebar" | "subbar" | "icon";
  align?: "start" | "center" | "end";
}

export function EditorPlacementMenu({
  variant = "titlebar",
  align = "end",
}: EditorPlacementMenuProps) {
  const { t } = useI18n();
  const placement = useSessionStore((s) => s.tabsFilePreviewPlacement);
  const setPlacement = useSessionStore((s) => s.setTabsFilePreviewPlacement);
  const { bucketKey } = useActiveFilesWorkspace();
  const [open, setOpen] = useState(false);
  const popupRef = useRef<HTMLDivElement>(null);
  useSuppressBrowserView(open, popupRef);

  const current = getEditorPlacementOption(placement);
  const CurrentIcon = current.icon;
  const hint = t(current.hintKey);

  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      <Menu.Trigger
        type="button"
        title={hint}
        aria-label={hint}
        style={variant === "titlebar" ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties) : undefined}
        className={cn(
          "inline-flex shrink-0 items-center justify-center rounded-md transition-colors outline-none",
          variant === "titlebar" &&
            cn(
              "p-1.5",
              placement !== "center"
                ? "bg-accent/15 text-accent"
                : "text-content-muted hover:bg-surface-hover hover:text-content",
            ),
          variant === "subbar" &&
            "h-6 gap-1 px-2 text-[11px] text-content-subtle hover:bg-surface-hover hover:text-content",
          variant === "icon" &&
            "h-6 w-6 text-content-subtle hover:bg-surface-hover hover:text-content",
        )}
      >
        <CurrentIcon size={variant === "titlebar" ? 16 : 13} className="shrink-0" />
        {variant === "subbar" && (
          <>
            <span className="hidden sm:inline">{t(current.shortLabelKey)}</span>
            <IconChevronDown size={11} className="shrink-0 opacity-70" />
          </>
        )}
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="bottom" align={align} sideOffset={6} className="z-50">
          <Menu.Popup
            ref={popupRef}
            className={cn(
              "w-[244px] origin-top-right rounded-lg border border-edge bg-surface p-1 shadow-2xl outline-none",
              "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
              "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
              "transition-[transform,opacity] duration-100",
            )}
          >
            <div className="px-2.5 py-1.5 text-[10.5px] font-medium text-content-subtle select-none">
              {t("ide.files.placementMenuTitle")}
            </div>
            {EDITOR_PLACEMENT_OPTIONS.map((opt) => {
              const Icon = opt.icon;
              const active = opt.value === placement;
              return (
                <Menu.Item
                  key={opt.value}
                  onClick={() => setPlacement(opt.value, bucketKey)}
                  className={cn(
                    "flex w-full cursor-pointer items-start gap-2.5 rounded-md px-2.5 py-1.5 text-left outline-none select-none transition-colors",
                    active
                      ? "bg-accent/10 text-content"
                      : "text-content-muted hover:bg-surface-muted hover:text-content data-[highlighted]:bg-surface-muted data-[highlighted]:text-content",
                  )}
                >
                  <Icon
                    size={15}
                    className={cn("mt-0.5 shrink-0", active ? "text-accent" : "text-content-subtle")}
                  />
                  <div className="min-w-0 flex-1">
                    <div className={cn("text-xs leading-tight", active && "font-medium text-content")}>
                      {t(opt.labelKey)}
                    </div>
                    <div className="mt-0.5 text-[10.5px] leading-snug text-content-subtle">
                      {t(opt.descKey)}
                    </div>
                  </div>
                  {active && <IconCheck size={14} className="mt-0.5 shrink-0 text-accent" />}
                </Menu.Item>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
