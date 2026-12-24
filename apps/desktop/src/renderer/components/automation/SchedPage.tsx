/**
 * SchedPage — the full-window「定时任务」overlay, opened from the left
 * sidebar's bottom-rail icon, Ctrl+K command palette, or the right panel's
 * shortcut. Renders `SchedPanel` in its global `"page"` variant (floating
 * rounded-card master-detail layout matching SettingsPage: persistent left
 * task rail + right workspace stage that hosts task details, run output, or
 * the unified composer create/edit workbench without stacking duplicate back
 * buttons under Titlebar's single「返回工作区」).
 */
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { SchedPanel } from "./SchedPanel.js";

export function SchedPage() {
  const setSchedPageOpen = useSessionStore((s) => s.setSchedPageOpen);

  return (
    <div className="flex h-full min-h-0 w-full">
      <SchedPanel
        variant="page"
        openSessionInWorkspace={(sessionId) => {
          void useSessionStore.getState().openTab(sessionId);
          setSchedPageOpen(false);
        }}
      />
    </div>
  );
}
