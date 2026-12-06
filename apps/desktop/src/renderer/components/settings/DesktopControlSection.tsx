/**
 * Settings section for Mcode's built-in desktop computer-use proxy
 * (`mcode-desktop`, backed by `cua-driver`).
 *
 * Provides:
 *  - Driver engine status (managed vs system PATH), one-click install, update
 *    check, 2-version rollback, uninstall, and live download/smoke-gate progress
 *  - Opt-in enable switch (disabled until driver is installed)
 *  - Global trusted desktop apps allowlist editor (mirrors TrustedDomainsPanel)
 */
import { useCallback, useEffect, useState } from "react";
import type { DesktopDriverStatus, DesktopEvent } from "@contracts/ipc";
import { MCP_DESKTOP_RESERVED_NAME } from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";
import { isElectron } from "@renderer/lib/platform.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { Button, Input, Switch } from "@renderer/components/ui/index.js";
import { IconDeviceDesktop, IconDownload, IconLoader2, IconTrash, IconX } from "@renderer/lib/icons.js";
import { PanelHeader } from "./PanelHeader.js";
import { SettingsSection } from "./SettingsSection.js";
import { SettingRow } from "./SettingRow.js";

function normalizeApp(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (s.endsWith(".exe")) s = s.slice(0, -4);
  else if (s.endsWith(".app")) s = s.slice(0, -4);
  return s.trim();
}

export function DesktopControlSection({
  enabled,
  onToggle,
}: {
  enabled: boolean;
  onToggle: (next: boolean) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<DesktopDriverStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateMsg, setUpdateMsg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Extract<DesktopEvent, { type: "progress" }> | null>(null);

  const [trustedApps, setTrustedApps] = useState<string[] | null>(null);
  const [appDraft, setAppDraft] = useState("");

  const refreshStatus = useCallback(async (force = false) => {
    if (!isElectron) return;
    try {
      const s = await api.desktop.status({ force });
      setStatus(s);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (!isElectron) return;
    void refreshStatus(false);
    void api.desktop
      .trustedAppsList()
      .then((res) => setTrustedApps(res.apps))
      .catch(() => setTrustedApps([]));

    const off = api.on.desktopEvent((msg) => {
      if (msg.event.type === "progress") {
        setProgress(msg.event);
        if (msg.event.stage === "done" || msg.event.stage === "error") {
          void refreshStatus(true);
        }
      }
    });
    return off;
  }, [refreshStatus]);

  if (!isElectron) return null;

  const handleInstall = async (version?: string) => {
    setBusy(true);
    setError(null);
    setUpdateMsg(null);
    try {
      const res = await api.desktop.install(version ? { version } : undefined);
      if (!res.ok) {
        setError(res.error ?? "Install failed");
      } else {
        await refreshStatus(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCheckUpdate = async () => {
    setCheckingUpdate(true);
    setError(null);
    setUpdateMsg(null);
    try {
      const res = await api.desktop.checkUpdate();
      if (res.error) {
        setError(res.error);
      } else if (!res.updateAvailable) {
        setUpdateMsg(t("settings.desktop.upToDate"));
      }
      await refreshStatus(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleRollback = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.desktop.rollback();
      if (!res.ok) setError(res.error ?? "Rollback failed");
      await refreshStatus(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleUninstall = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.desktop.uninstall();
      if (!res.ok) setError(res.error ?? "Uninstall failed");
      if (enabled) await onToggle(false);
      await refreshStatus(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const commitTrustedApps = (next: string[]) => {
    const normalized = [...new Set(next.map(normalizeApp).filter(Boolean))].sort();
    setTrustedApps(normalized);
    void api.desktop.trustedAppsSave({ apps: normalized }).catch(() => {});
  };

  const addDraftApp = () => {
    const norm = normalizeApp(appDraft);
    if (!norm || trustedApps?.includes(norm)) {
      setAppDraft("");
      return;
    }
    commitTrustedApps([...(trustedApps ?? []), norm]);
    setAppDraft("");
  };

  const renderProgressText = () => {
    if (!progress || !busy) return null;
    if (progress.stage === "checking") return t("settings.desktop.progressChecking");
    if (progress.stage === "downloading") {
      if (progress.total && progress.total > 0 && progress.received !== undefined) {
        const pct = Math.min(100, Math.round((progress.received / progress.total) * 100));
        return t("settings.desktop.progressDownloading", { pct });
      }
      const mb = ((progress.received ?? 0) / (1024 * 1024)).toFixed(1);
      return t("settings.desktop.progressDownloadingBytes", { mb });
    }
    if (progress.stage === "verifying") return t("settings.desktop.progressVerifying");
    if (progress.stage === "extracting") return t("settings.desktop.progressExtracting");
    if (progress.stage === "probing") return t("settings.desktop.progressProbing");
    return null;
  };

  const statusLine = (() => {
    if (!status) return "…";
    if (!status.platformSupported) return t("settings.desktop.unsupported");
    if (!status.installed) return t("settings.desktop.notInstalled");
    if (status.source === "managed" && status.version) {
      return t("settings.desktop.installedManaged", { version: status.version });
    }
    if (status.version) {
      return t("settings.desktop.installedSystem", { version: status.version });
    }
    return t("settings.desktop.installedUnknown");
  })();

  const progressText = renderProgressText();

  return (
    <SettingsSection
      title={t("settings.desktop.title")}
      desc={t("settings.desktop.desc")}
    >
      {/* Enable toggle + engine status */}
      <SettingRow
        title={
          <span className="flex items-center gap-1.5">
            <span className="font-mono">{MCP_DESKTOP_RESERVED_NAME}</span>
            <span className="shrink-0 rounded bg-surface-hover px-1 text-[9px] leading-tight text-content-subtle">
              {t("settings.mcp.builtinKind")}
            </span>
          </span>
        }
        desc={
          status?.installed
            ? t("settings.desktop.securityNote")
            : t("settings.desktop.enableNeedDriver")
        }
      >
        <Switch
          checked={enabled && Boolean(status?.installed)}
          onCheckedChange={(v) => void onToggle(v)}
          disabled={busy || !status?.installed}
          label={t(
            enabled ? "settings.mcp.toggleOff" : "settings.mcp.toggleOn",
            { name: MCP_DESKTOP_RESERVED_NAME },
          )}
        />
      </SettingRow>

      {/* Driver engine management */}
      <SettingRow
        title={t("settings.desktop.engineRow")}
        desc={
          <span className="space-y-0.5">
            <span className="block">{statusLine}</span>
            {status?.updateAvailable && status.latestVersion && (
              <span className="block text-accent">
                {t("settings.desktop.updateAvailable", { version: status.latestVersion })}
              </span>
            )}
            {updateMsg && <span className="block text-emerald-500">{updateMsg}</span>}
            {progressText && (
              <span className="flex items-center gap-1 text-accent">
                <IconLoader2 size={11} className="animate-spin" />
                {progressText}
              </span>
            )}
            {error && <span className="block text-danger">{error}</span>}
          </span>
        }
      >
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          {!status?.installed && status?.platformSupported && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void handleInstall()}
              className="gap-1"
            >
              {busy ? <IconLoader2 size={12} className="animate-spin" /> : <IconDownload size={12} />}
              {t("settings.desktop.install")}
            </Button>
          )}
          {status?.installed && status.updateAvailable && status.latestVersion && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => void handleInstall(status.latestVersion!)}
              className="gap-1"
            >
              {busy ? <IconLoader2 size={12} className="animate-spin" /> : <IconDownload size={12} />}
              {t("settings.desktop.updateTo", { version: status.latestVersion })}
            </Button>
          )}
          {status?.installed && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || checkingUpdate}
              onClick={() => void handleCheckUpdate()}
            >
              {checkingUpdate ? t("settings.desktop.checking") : t("settings.desktop.checkUpdate")}
            </Button>
          )}
          {status?.canRollback && status.previousVersion && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void handleRollback()}
            >
              {t("settings.desktop.rollback", { version: status.previousVersion })}
            </Button>
          )}
          {status?.source === "managed" && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => void handleUninstall()}
              title={t("settings.desktop.uninstall")}
            >
              <IconTrash size={13} className="text-content-subtle" />
            </Button>
          )}
        </div>
      </SettingRow>

      {/* Global trusted desktop apps allowlist */}
      <SettingRow
        title={t("settings.desktop.trustedAppsTitle")}
        desc={t("settings.desktop.trustedAppsDesc")}
        layout="vertical"
      >
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {trustedApps === null ? (
              <span className="text-[11px] text-content-subtle">
                {t("settings.desktop.trustedAppsLoading")}
              </span>
            ) : trustedApps.length === 0 ? (
              <span className="text-[11px] text-content-subtle">
                {t("settings.desktop.trustedAppsEmpty")}
              </span>
            ) : (
              trustedApps.map((appName) => (
                <span
                  key={appName}
                  className="inline-flex items-center gap-1 rounded-full border border-edge bg-surface-muted/60 py-0.5 pl-2 pr-1 font-mono text-[11px] text-content"
                >
                  {appName}
                  <button
                    type="button"
                    onClick={() => commitTrustedApps(trustedApps.filter((x) => x !== appName))}
                    className="rounded-full p-0.5 text-content-muted transition-colors hover:bg-surface-hover hover:text-danger"
                    aria-label={t("settings.desktop.trustedAppsRemoveAria", { app: appName })}
                    title={t("settings.desktop.trustedAppsRemoveTitle")}
                  >
                    <IconX size={11} />
                  </button>
                </span>
              ))
            )}
          </div>
          <div className="flex items-center gap-2">
            <Input
              value={appDraft}
              onChange={(e) => setAppDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addDraftApp();
                }
              }}
              placeholder={t("settings.desktop.trustedAppsPlaceholder")}
              className="flex-1"
            />
            <Button
              size="sm"
              variant="ghost"
              onClick={addDraftApp}
              disabled={!appDraft.trim()}
            >
              {t("settings.desktop.trustedAppsAdd")}
            </Button>
          </div>
        </div>
      </SettingRow>
    </SettingsSection>
  );
}

/** Top-level settings panel for Computer Use (`mcode-desktop` / `cua-driver`). */
export function ComputerUsePanel() {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState(false);

  const loadEnabled = useCallback(async () => {
    if (!isElectron) return;
    try {
      const { servers } = await api.mcp.list({});
      const desktop = servers.find(
        (s) => s.scope === "builtin" && s.name === MCP_DESKTOP_RESERVED_NAME,
      );
      setEnabled(Boolean(desktop?.enabled));
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadEnabled();
  }, [loadEnabled]);

  const handleToggle = useCallback(
    async (next: boolean) => {
      await api.mcp.toggle({
        name: MCP_DESKTOP_RESERVED_NAME,
        scope: "builtin",
        enabled: next,
      });
      await loadEnabled();
    },
    [loadEnabled],
  );

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4">
      <PanelHeader title={t("settings.nav.computerUse")} icon={IconDeviceDesktop} />
      <DesktopControlSection enabled={enabled} onToggle={handleToggle} />
    </section>
  );
}
