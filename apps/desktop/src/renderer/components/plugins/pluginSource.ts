/**
 * Plugin Platform v2 — Source re-sync helper shared by the panel hosts.
 *
 * A local-folder / zip install is a snapshot copy under
 * `~/.mcode/plugin-apps/<key>/`; edits made in the source folder only reach
 * that copy through `pluginApps.resync` (which replays the install from the
 * recorded `sourceIdentity`). Dev mounts read the source folder directly and
 * git installs have no local source, so neither is resyncable.
 */
import type { PluginAppInfo } from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";
import type { MessageId } from "@renderer/lib/i18n/core.js";
import { useToastStore } from "@renderer/stores/toastStore.js";

type Translate = (key: MessageId, params?: Record<string, string | number>) => string;

export function isResyncablePlugin(
  p: Pick<PluginAppInfo, "isDev" | "sourceKind">,
): boolean {
  return !p.isDev && (p.sourceKind === "local" || p.sourceKind === "zip");
}

/**
 * Re-copy a local/zip install from its source folder. On success main pushes
 * `changed` + `reloadFrame`, so open `<webview>` panels reload by themselves
 * and a trusted-worker respawns lazily from the new sources. Failures and
 * "manifest changed → needs re-approval" surface as toasts.
 */
export async function resyncPluginFromPanel(key: string, t: Translate): Promise<boolean> {
  try {
    const res = await api.pluginApps.resync({ key });
    if (!res.ok) {
      useToastStore.getState().push({
        kind: "error",
        title: t("layout.pluginPanel.syncFailed"),
        body: res.error,
      });
      return false;
    }
    if (res.plugin?.needsReapproval) {
      useToastStore.getState().push({
        kind: "warning",
        title: t("layout.pluginPanel.syncNeedsApproval"),
      });
    }
    return true;
  } catch (err) {
    useToastStore.getState().push({
      kind: "error",
      title: t("layout.pluginPanel.syncFailed"),
      body: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
