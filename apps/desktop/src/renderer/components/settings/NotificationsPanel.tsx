/**
 * Notifications settings panel.
 *
 * Controls:
 *  1. OS desktop notification preferences (NotificationPrefs)
 *  2. Live-session outbound Webhook alert rules (blocking / turnComplete with
 *     min-duration anti-spam / errors / backgroundTasks / unfocused-only / target channels)
 *  3. Global Webhook channel management & recent delivery logs (WebhookChannelsSection)
 */
import { useCallback, useEffect, useState } from "react";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import type { NotificationPrefs, WebhookChannel } from "@contracts/ipc";
import { DEFAULT_NOTIFICATION_PREFS } from "@contracts/ipc";
import { cn } from "@renderer/lib/cn.js";
import { Input, Switch } from "@renderer/components/ui/index.js";
import { IconAlertTriangle, IconCheck, IconSend2 } from "@renderer/lib/icons.js";
import { PanelHeader } from "./PanelHeader.js";
import { SettingRow } from "./SettingRow.js";
import { SettingsSection } from "./SettingsSection.js";
import { WebhookChannelsSection } from "./WebhookChannelsSection.js";

export function NotificationsPanel() {
  const { t } = useI18n();
  const [prefs, setPrefs] = useState<NotificationPrefs>(DEFAULT_NOTIFICATION_PREFS);
  const [channels, setChannels] = useState<WebhookChannel[]>([]);
  const [loaded, setLoaded] = useState(false);

  const loadChannels = useCallback(() => {
    void api.notification.webhookList().then((res) => {
      setChannels(res.channels);
    });
  }, []);

  useEffect(() => {
    void Promise.all([
      api.notification.getPrefs().then((res) => setPrefs({ ...DEFAULT_NOTIFICATION_PREFS, ...res.prefs })),
      api.notification.webhookList().then((res) => setChannels(res.channels)),
    ]).finally(() => setLoaded(true));
  }, []);

  const update = (patch: Partial<NotificationPrefs>) => {
    const next = { ...prefs, ...patch };
    setPrefs(next);
    void api.notification.setPrefs(next);
  };

  const enabledChannels = channels.filter((c) => c.enabled);

  const toggleWebhookChannelId = (id: string) => {
    const cur = new Set(prefs.webhookChannelIds);
    if (cur.has(id)) {
      cur.delete(id);
    } else {
      cur.add(id);
    }
    update({ webhookChannelIds: Array.from(cur) });
  };

  return (
    <section className="mx-auto w-full max-w-3xl space-y-4">
      <PanelHeader title={t("settings.notifications.title")} />

      {/* 1. OS desktop notification toggles */}
      <SettingsSection title={t("settings.notifications.section")}>
        <SettingRow
          title={t("settings.notifications.osTitle")}
          desc={t("settings.notifications.osDesc")}
          htmlFor="setting-notif-os"
        >
          <Switch
            id="setting-notif-os"
            checked={prefs.osEnabled}
            disabled={!loaded}
            onCheckedChange={(v) => update({ osEnabled: v })}
            label={prefs.osEnabled ? t("settings.on") : t("settings.off")}
          />
        </SettingRow>

        <SettingRow
          title={t("settings.notifications.blockingTitle")}
          desc={t("settings.notifications.blockingDesc")}
        >
          <Switch
            checked={prefs.blocking}
            disabled={!loaded}
            onCheckedChange={(v) => update({ blocking: v })}
            label={prefs.blocking ? t("settings.on") : t("settings.off")}
          />
        </SettingRow>

        <SettingRow
          title={t("settings.notifications.turnTitle")}
          desc={t("settings.notifications.turnDesc")}
        >
          <Switch
            checked={prefs.turnComplete}
            disabled={!loaded}
            onCheckedChange={(v) => update({ turnComplete: v })}
            label={prefs.turnComplete ? t("settings.on") : t("settings.off")}
          />
        </SettingRow>

        <SettingRow
          title={t("settings.notifications.errorsTitle")}
          desc={t("settings.notifications.errorsDesc")}
        >
          <Switch
            checked={prefs.errors}
            disabled={!loaded}
            onCheckedChange={(v) => update({ errors: v })}
            label={prefs.errors ? t("settings.on") : t("settings.off")}
          />
        </SettingRow>

        <SettingRow
          title={t("settings.notifications.backgroundTitle")}
          desc={t("settings.notifications.backgroundDesc")}
        >
          <Switch
            checked={prefs.backgroundTasks}
            disabled={!loaded}
            onCheckedChange={(v) => update({ backgroundTasks: v })}
            label={prefs.backgroundTasks ? t("settings.on") : t("settings.off")}
          />
        </SettingRow>
      </SettingsSection>

      {/* 2. Live-session outbound Webhook alert rules */}
      <SettingsSection
        title={t("settings.notifications.webhookSessionSection")}
        desc={t("settings.notifications.webhookSessionDesc")}
        icon={IconSend2}
      >
        <SettingRow
          title={t("settings.notifications.webhookSessionEnableTitle")}
          desc={t("settings.notifications.webhookSessionEnableDesc")}
        >
          <Switch
            checked={prefs.webhookEnabled}
            disabled={!loaded}
            onCheckedChange={(v) => update({ webhookEnabled: v })}
            label={prefs.webhookEnabled ? t("settings.on") : t("settings.off")}
          />
        </SettingRow>

        {prefs.webhookEnabled && (
          <>
            {loaded && enabledChannels.length === 0 && (
              <div className="flex items-center gap-2 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-600 dark:text-amber-400">
                <IconAlertTriangle size={14} className="shrink-0" />
                <span>{t("settings.notifications.webhookSessionNoChannelsHint")}</span>
              </div>
            )}

            {enabledChannels.length > 0 && (
              <div className="space-y-2 px-4 py-3">
                <div>
                  <div className="text-[0.8571em] font-medium text-content">
                    {t("settings.notifications.webhookSessionChannelsTitle")}
                  </div>
                  <div className="text-[0.7857em] text-content-subtle">
                    {t("settings.notifications.webhookSessionChannelsDesc")}
                  </div>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => update({ webhookChannelIds: [] })}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs transition-colors",
                      prefs.webhookChannelIds.length === 0
                        ? "border-accent bg-accent/10 font-medium text-accent"
                        : "border-edge bg-surface text-content-muted hover:border-edge-strong",
                    )}
                  >
                    {prefs.webhookChannelIds.length === 0 && <IconCheck size={12} />}
                    <span>{t("settings.notifications.webhookSessionAllChannels")}</span>
                  </button>
                  {enabledChannels.map((ch) => {
                    const selected = prefs.webhookChannelIds.includes(ch.id);
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        onClick={() => toggleWebhookChannelId(ch.id)}
                        className={cn(
                          "inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs transition-colors",
                          selected
                            ? "border-accent bg-accent/10 font-medium text-accent"
                            : "border-edge bg-surface text-content-muted hover:border-edge-strong",
                        )}
                      >
                        {selected && <IconCheck size={12} />}
                        <span>{ch.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <SettingRow
              title={t("settings.notifications.webhookSessionUnfocusedTitle")}
              desc={t("settings.notifications.webhookSessionUnfocusedDesc")}
            >
              <Switch
                checked={prefs.webhookOnlyWhenUnfocused}
                disabled={!loaded}
                onCheckedChange={(v) => update({ webhookOnlyWhenUnfocused: v })}
                label={prefs.webhookOnlyWhenUnfocused ? t("settings.on") : t("settings.off")}
              />
            </SettingRow>

            <SettingRow
              title={t("settings.notifications.blockingTitle")}
              desc={t("settings.notifications.blockingDesc")}
            >
              <Switch
                checked={prefs.webhookBlocking}
                disabled={!loaded}
                onCheckedChange={(v) => update({ webhookBlocking: v })}
                label={prefs.webhookBlocking ? t("settings.on") : t("settings.off")}
              />
            </SettingRow>

            <SettingRow
              title={t("settings.notifications.turnTitle")}
              desc={t("settings.notifications.turnDesc")}
            >
              <Switch
                checked={prefs.webhookTurnComplete}
                disabled={!loaded}
                onCheckedChange={(v) => update({ webhookTurnComplete: v })}
                label={prefs.webhookTurnComplete ? t("settings.on") : t("settings.off")}
              />
            </SettingRow>

            {prefs.webhookTurnComplete && (
              <SettingRow
                title={t("settings.notifications.webhookSessionMinDurationTitle")}
                desc={t("settings.notifications.webhookSessionMinDurationDesc")}
              >
                <Input
                  type="number"
                  min={0}
                  max={86400}
                  value={String(prefs.webhookMinTurnDurationSec)}
                  onChange={(e) => {
                    const n = Math.max(0, Math.min(86400, Number.parseInt(e.target.value || "0", 10) || 0));
                    update({ webhookMinTurnDurationSec: n });
                  }}
                  className="w-24 text-right font-mono text-xs"
                />
              </SettingRow>
            )}

            <SettingRow
              title={t("settings.notifications.errorsTitle")}
              desc={t("settings.notifications.errorsDesc")}
            >
              <Switch
                checked={prefs.webhookErrors}
                disabled={!loaded}
                onCheckedChange={(v) => update({ webhookErrors: v })}
                label={prefs.webhookErrors ? t("settings.on") : t("settings.off")}
              />
            </SettingRow>

            <SettingRow
              title={t("settings.notifications.backgroundTitle")}
              desc={t("settings.notifications.backgroundDesc")}
            >
              <Switch
                checked={prefs.webhookBackgroundTasks}
                disabled={!loaded}
                onCheckedChange={(v) => update({ webhookBackgroundTasks: v })}
                label={prefs.webhookBackgroundTasks ? t("settings.on") : t("settings.off")}
              />
            </SettingRow>
          </>
        )}
      </SettingsSection>

      {/* 3. Outbound webhook channels (DingTalk / Feishu / WeCom / Generic HTTP) + delivery logs */}
      <WebhookChannelsSection onChannelsChanged={loadChannels} />
    </section>
  );
}
