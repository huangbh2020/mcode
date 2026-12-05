/**
 * QuitConfirmDialog - confirm quitting while GUI chat turns are running.
 *
 * Main intercepts the native close (titlebar X / Alt+F4) when the quit probe
 * reports chat-family sessions mid-turn and pushes `app:quitRequest`. This
 * component renders the confirm dialog and answers via `app.confirmQuit`
 * (which sets main's quit-confirmed flag and quits). Desktop-only — the web /
 * mobile shells never mount it (App is not rendered there, and a browser tab
 * has no quit interception).
 *
 * Repeated `app:quitRequest` pushes while the dialog is open just refresh the
 * state (idempotent) — main re-preventDefault's and re-pushes when the user
 * clicks X again with the dialog up.
 */
import { useEffect, useState } from "react";
import { QUIT_POLICY_SETTING_KEY } from "@contracts/ipc";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { ConfirmDialog, Switch } from "@renderer/components/ui/index.js";

interface QuitRequestState {
  runningSessions: number;
  titles: string[];
}

export function QuitConfirmDialog() {
  const { t } = useI18n();
  const [request, setRequest] = useState<QuitRequestState | null>(null);
  const [remember, setRemember] = useState(false);

  // App-lifetime subscription; the component is mounted once in the desktop
  // App tree. A push with the dialog already open overwrites the state.
  useEffect(
    () =>
      window.api.on.appQuitRequest((msg) => {
        setRemember(false);
        setRequest({ runningSessions: msg.runningSessions, titles: msg.titles });
      }),
    [],
  );

  const handleConfirm = async () => {
    // Sequence the two channels deliberately: the preference write must land
    // before the quit is requested — IPC ordering across separate channels is
    // not guaranteed, and a lost write would silently drop the "don't ask
    // again" choice the user just made. Best-effort on failure: quitting still
    // proceeds (the policy is an optimization, not a gate).
    if (remember) {
      try {
        await window.api.setting.set({ key: QUIT_POLICY_SETTING_KEY, value: "force" });
      } catch {
        // ignore — quit anyway
      }
    }
    void window.api.app.confirmQuit();
    // Cosmetic reset — the app is quitting; keeps the UI correct if quit
    // somehow fails (e.g. before-quit aborted by an updater edge).
    setRequest(null);
  };

  const shown = request?.titles ?? [];
  const extra = request != null ? Math.max(0, request.runningSessions - shown.length) : 0;

  return (
    <ConfirmDialog
      open={request != null}
      danger
      title={t("layout.quitConfirmTitle")}
      description={
        // Dialog.Description renders a <p> — children must stay phrasing
        // content (span/label/button; the Switch root is a button). A <div>
        // here would trip React's validateDOMNesting.
        <>
          <span>{t("layout.quitConfirmDesc", { n: request?.runningSessions ?? 0 })}</span>
          {shown.length > 0 && (
            <span className="mt-1 block truncate text-content-subtle">
              {shown.join("、")}
              {extra > 0 && <span>{t("layout.quitConfirmMore", { n: extra })}</span>}
            </span>
          )}
          <span className="mt-3 flex items-center gap-2 text-content-muted">
            <Switch
              checked={remember}
              onCheckedChange={setRemember}
              label={t("layout.quitConfirmRemember")}
            />
            {/* Click target on the text only: a wrapping <label> can't forward
                clicks to the Switch (it's a button, not a form control), and a
                clickable ancestor would double-toggle via bubbling. */}
            <span
              className="cursor-pointer select-none hover:text-content"
              onClick={() => setRemember((v) => !v)}
            >
              {t("layout.quitConfirmRemember")}
            </span>
          </span>
        </>
      }
      confirmText={t("layout.quitConfirmButton")}
      onOpenChange={(open) => {
        if (!open) setRequest(null);
      }}
      onConfirm={() => void handleConfirm()}
    />
  );
}
