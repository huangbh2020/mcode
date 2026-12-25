/**
 * WebhookPushButton — compact action button in assistant message footers to
 * push a formatted reply directly to one or all configured Webhook channels.
 */
import { useEffect, useRef, useState } from "react";
import type { WebhookChannel } from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";
import { isElectron } from "@renderer/lib/platform.js";
import { cn } from "@renderer/lib/cn.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useSessionStore } from "@renderer/stores/sessionStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { IconCheck, IconSend2, IconSettings } from "@renderer/lib/icons.js";

function deriveTitle(markdown: string, fallback: string): string {
  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine
      .trim()
      .replace(/^#+\s*/, "")
      .replace(/[*_`~]/g, "")
      .trim();
    if (line.length >= 2) {
      return line.length > 72 ? `${line.slice(0, 72)}…` : line;
    }
  }
  return fallback;
}

export function WebhookPushButton({
  markdown,
  labeled = false,
}: {
  markdown: string;
  labeled?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [sentFlash, setSentFlash] = useState(false);
  const [channels, setChannels] = useState<WebhookChannel[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!isElectron) return null;

  const handleToggle = async () => {
    if (open) {
      setOpen(false);
      return;
    }
    setOpen(true);
    setLoading(true);
    try {
      const res = await api.notification.webhookList();
      setChannels(res.channels.filter((c) => c.enabled));
    } catch {
      setChannels([]);
    } finally {
      setLoading(false);
    }
  };

  const handleSend = async (channelIds: string[]) => {
    if (sending) return;
    setSending(true);
    try {
      const st = useSessionStore.getState();
      const sess = st.activeSessionId ? st.getSessionById(st.activeSessionId) : null;
      const proj = sess?.projectId ? st.projects.find((p) => p.id === sess.projectId) : null;
      const title = deriveTitle(markdown, t("chatStream.webhook.defaultTitle"));
      const res = await api.notification.webhookSend({
        channelIds,
        title,
        markdown: markdown.slice(0, 29_500),
        sessionTitle: sess?.title || undefined,
        projectName: proj?.name || undefined,
      });
      setOpen(false);
      if (res.sent > 0) {
        setSentFlash(true);
        setTimeout(() => setSentFlash(false), 1800);
        useToastStore.getState().push({
          kind: "info",
          title: t("chatStream.webhook.sentOk", { n: res.sent }),
        });
      } else {
        const firstErr = res.results.find((r) => !r.ok)?.error ?? t("settings.unknownError");
        useToastStore.getState().push({
          kind: "error",
          title: t("chatStream.webhook.sentFail", { error: firstErr }),
        });
      }
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: t("chatStream.webhook.sentFail", { error: (err as Error).message }),
      });
    } finally {
      setSending(false);
    }
  };

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        onClick={() => void handleToggle()}
        title={t("chatStream.webhook.pushTooltip")}
        aria-label={t("chatStream.webhook.pushTooltip")}
        className={cn(
          "inline-flex items-center justify-center rounded-md transition-colors hover:bg-surface-hover",
          sentFlash ? "text-accent" : "text-content-subtle hover:text-content",
          labeled ? "h-6 gap-1 px-1.5 text-[11.5px]" : "h-7 w-7",
        )}
      >
        {sentFlash ? <IconCheck size={13.5} /> : <IconSend2 size={13.5} />}
        {labeled && <span>{t("chatStream.webhook.pushButton")}</span>}
      </button>

      {open && (
        <div className="absolute bottom-full left-0 z-50 mb-1.5 w-56 overflow-hidden rounded-xl border border-edge-panel bg-surface-card shadow-lg">
          <div className="border-b border-edge/50 px-3 py-1.5 text-[11px] font-medium text-content-muted">
            {t("chatStream.webhook.pickChannel")}
          </div>
          {loading ? (
            <div className="px-3 py-2.5 text-[11px] text-content-subtle">…</div>
          ) : channels.length === 0 ? (
            <div className="space-y-2 px-3 py-2.5">
              <div className="text-[11px] text-content-subtle">
                {t("chatStream.webhook.noChannels")}
              </div>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  useSessionStore.getState().setSettingsOpen(true, "notifications");
                }}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-edge bg-surface px-2.5 py-1.5 text-[11.5px] font-medium text-content hover:border-accent/50 hover:text-accent"
              >
                <IconSettings size={12} />
                <span>{t("chatStream.webhook.goSettings")}</span>
              </button>
            </div>
          ) : (
            <div className="max-h-56 overflow-y-auto py-1">
              {channels.length > 1 && (
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => void handleSend([])}
                  className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs font-medium text-accent hover:bg-surface-hover disabled:opacity-50"
                >
                  <IconSend2 size={12} className="shrink-0" />
                  <span className="truncate">{t("chatStream.webhook.sendAll")}</span>
                </button>
              )}
              {channels.map((ch) => (
                <button
                  key={ch.id}
                  type="button"
                  disabled={sending}
                  onClick={() => void handleSend([ch.id])}
                  className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-content hover:bg-surface-hover disabled:opacity-50"
                >
                  <span className="truncate">{ch.name}</span>
                  <span className="shrink-0 rounded bg-surface-muted px-1 py-0.25 font-mono text-[10px] text-content-subtle">
                    {ch.kind}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
