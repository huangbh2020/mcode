/**
 * Floating global Emergency Stop indicator for `mcode-desktop`.
 *
 * Appears only while an agent is actively executing a desktop mutation OR
 * while desktop control is paused by an active Emergency Stop — zero visual
 * footprint when idle.
 */
import { useEffect, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { Button } from "@renderer/components/ui/index.js";

interface BannerState {
  active: boolean;
  appName?: string;
  toolName?: string;
  emergencyStopped: boolean;
}

export function DesktopControlBanner() {
  const { t } = useI18n();
  const [state, setState] = useState<BannerState>({
    active: false,
    emergencyStopped: false,
  });

  useEffect(() => {
    if (!isElectron) return;
    void api.desktop
      .status()
      .then((s) => {
        setState({
          active: s.activeTask !== null,
          appName: s.activeTask?.appName,
          toolName: s.activeTask?.toolName,
          emergencyStopped: s.emergencyStopped,
        });
      })
      .catch(() => {});

    return api.on.desktopEvent((msg) => {
      if (msg.event.type !== "activity") return;
      setState({
        active: msg.event.active,
        appName: msg.event.appName,
        toolName: msg.event.toolName,
        emergencyStopped: msg.event.emergencyStopped,
      });
    });
  }, []);

  if (!isElectron || (!state.active && !state.emergencyStopped)) {
    return null;
  }

  return (
    <div
      role="status"
      className="fixed bottom-4 right-4 z-50 flex items-center gap-2.5 rounded-xl border border-warning/40 bg-surface px-3.5 py-2 text-xs text-content shadow-xl"
    >
      <span
        className={
          state.emergencyStopped
            ? "h-2 w-2 shrink-0 rounded-full bg-danger"
            : "h-2 w-2 shrink-0 animate-pulse rounded-full bg-warning"
        }
        aria-hidden
      />
      <span className="max-w-[260px] truncate font-medium">
        {state.emergencyStopped
          ? t("settings.desktop.bannerStopped")
          : state.appName
            ? t("settings.desktop.bannerActive", {
                target: state.appName,
                tool: state.toolName ?? "",
              })
            : t("settings.desktop.bannerActiveGeneric", {
                tool: state.toolName ?? "",
              })}
      </span>
      {state.emergencyStopped ? (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void api.desktop.resume()}
        >
          {t("settings.desktop.resume")}
        </Button>
      ) : (
        <Button
          size="sm"
          variant="danger"
          onClick={() => void api.desktop.emergencyStop()}
        >
          {t("settings.desktop.emergencyStop")}
        </Button>
      )}
    </div>
  );
}
