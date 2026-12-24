/**
 * AutomationWebhookSection — per-task webhook notification picker shared by
 * `AutomationWorkbenchForm` and `AutomationEditor`.
 *
 * Allows each scheduled task to opt in/out of outbound webhook delivery, choose
 * which terminal statuses trigger delivery (`all` / `success` / `failure`), and
 * either target all enabled global channels or pick specific channels.
 */
import { useEffect, useState } from "react";
import type {
  AutomationWebhookConfig,
  AutomationWebhookStatus,
  WebhookChannel,
} from "@contracts/ipc";
import { DEFAULT_AUTOMATION_WEBHOOK_CONFIG } from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { cn } from "@renderer/lib/cn.js";
import { Switch } from "@renderer/components/ui/index.js";
import { IconAlertTriangle, IconBell, IconCheck } from "@renderer/lib/icons.js";

const STATUS_OPTIONS: Array<{
  value: AutomationWebhookStatus;
  labelKey:
    | "automation.webhook.whenAll"
    | "automation.webhook.whenSuccess"
    | "automation.webhook.whenFailure";
}> = [
  { value: "all", labelKey: "automation.webhook.whenAll" },
  { value: "success", labelKey: "automation.webhook.whenSuccess" },
  { value: "failure", labelKey: "automation.webhook.whenFailure" },
];

export function AutomationWebhookSection({
  value,
  onChange,
  compact = false,
  onBeforeNavigateSettings,
}: {
  value: AutomationWebhookConfig | null | undefined;
  onChange: (next: AutomationWebhookConfig) => void;
  /** Compact spacing for modal AutomationEditor. */
  compact?: boolean;
  /** Optional hook called right before jumping to Settings → Notifications
   *  (e.g. close the modal dialog). */
  onBeforeNavigateSettings?: () => void;
}) {
  const { t } = useI18n();
  const setSettingsOpen = useSessionStore((s) => s.setSettingsOpen);
  const setSchedPageOpen = useSessionStore((s) => s.setSchedPageOpen);

  const [channels, setChannels] = useState<WebhookChannel[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api.notification
      .webhookList()
      .then((res) => {
        if (!cancelled) {
          setChannels(res.channels);
          setLoaded(true);
        }
      })
      .catch(() => {
        if (!cancelled) setLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const cfg: AutomationWebhookConfig = value
    ? {
        enabled: Boolean(value.enabled),
        onStatus: value.onStatus ?? "all",
        channelIds: Array.isArray(value.channelIds) ? value.channelIds : [],
      }
    : DEFAULT_AUTOMATION_WEBHOOK_CONFIG;

  const enabledChannels = channels.filter((c) => c.enabled);

  const openWebhookSettings = () => {
    onBeforeNavigateSettings?.();
    setSchedPageOpen(false);
    setSettingsOpen(true, "notifications");
  };

  const toggleChannelId = (id: string) => {
    const exists = cfg.channelIds.includes(id);
    const nextIds = exists
      ? cfg.channelIds.filter((x) => x !== id)
      : [...cfg.channelIds, id];
    onChange({ ...cfg, channelIds: nextIds });
  };

  const summary = !cfg.enabled
    ? t("automation.webhook.off")
    : cfg.channelIds.length === 0
      ? t("automation.webhook.onAllChannels")
      : t("automation.webhook.onChannelCount", { n: cfg.channelIds.length });

  return (
    <div
      className={cn(
        "rounded-xl border transition-colors",
        cfg.enabled
          ? "border-accent/30 bg-surface"
          : "border-edge/70 bg-surface/70",
        compact ? "px-3 py-2" : "px-3.5 py-2.5",
      )}
    >
      {/* Top toggle header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <IconBell
            size={14}
            className={cn("shrink-0", cfg.enabled ? "text-accent" : "text-content-subtle")}
          />
          <span className="text-xs font-semibold text-content">
            {t("automation.webhook.title")}
          </span>
          <span
            className={cn(
              "truncate text-[11px]",
              cfg.enabled ? "text-accent" : "text-content-subtle",
            )}
          >
            · {summary}
          </span>
        </div>
        <Switch
          checked={cfg.enabled}
          onCheckedChange={(enabled) => onChange({ ...cfg, enabled })}
          label={cfg.enabled ? t("settings.on") : t("settings.off")}
        />
      </div>

      {!cfg.enabled && !compact && (
        <p className="mt-1 text-[11px] text-content-subtle">
          {t("automation.webhook.desc")}
        </p>
      )}

      {/* Expanded per-task options */}
      {cfg.enabled && (
        <div className="mt-2.5 space-y-2.5 border-t border-edge/60 pt-2.5">
          {/* Trigger condition */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-content-muted">
              {t("automation.webhook.whenLabel")}
            </span>
            <div className="inline-flex rounded-lg border border-edge bg-surface-muted/60 p-0.5">
              {STATUS_OPTIONS.map((opt) => {
                const active = cfg.onStatus === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => onChange({ ...cfg, onStatus: opt.value })}
                    className={cn(
                      "rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors",
                      active
                        ? "bg-surface text-accent shadow-xs"
                        : "text-content-muted hover:text-content",
                    )}
                  >
                    {t(opt.labelKey)}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Target channels */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-medium text-content-muted">
                {t("automation.webhook.channelsLabel")}
              </span>
              <button
                type="button"
                onClick={openWebhookSettings}
                className="text-[11px] font-medium text-accent hover:underline"
              >
                {t("automation.webhook.manageChannels")}
              </button>
            </div>

            {loaded && enabledChannels.length === 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/35 bg-warning/10 px-2.5 py-2 text-[11px] text-warning">
                <span className="inline-flex items-center gap-1.5">
                  <IconAlertTriangle size={12} className="shrink-0" />
                  <span>{t("automation.webhook.noChannelsWarn")}</span>
                </span>
                <button
                  type="button"
                  onClick={openWebhookSettings}
                  className="shrink-0 rounded-md border border-warning/40 bg-surface px-2 py-0.5 text-[11px] font-semibold text-warning hover:bg-warning/15"
                >
                  {t("automation.webhook.goConfigure")}
                </button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onChange({ ...cfg, channelIds: [] })}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors",
                    cfg.channelIds.length === 0
                      ? "border-accent/40 bg-accent/10 text-accent"
                      : "border-edge bg-surface text-content-muted hover:border-edge-strong hover:text-content",
                  )}
                >
                  {cfg.channelIds.length === 0 && <IconCheck size={11} />}
                  <span>{t("automation.webhook.allEnabledOption")}</span>
                </button>

                {channels.map((ch) => {
                  const picked = cfg.channelIds.includes(ch.id);
                  return (
                    <button
                      key={ch.id}
                      type="button"
                      onClick={() => toggleChannelId(ch.id)}
                      className={cn(
                        "inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors",
                        picked
                          ? "border-accent/40 bg-accent/10 text-accent"
                          : "border-edge bg-surface text-content-muted hover:border-edge-strong hover:text-content",
                        !ch.enabled && "opacity-60",
                      )}
                    >
                      {picked && <IconCheck size={11} />}
                      <span>{ch.name}</span>
                      {!ch.enabled && (
                        <span className="text-[10px] text-content-subtle">
                          ({t("automation.webhook.disabledChannelTag")})
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
