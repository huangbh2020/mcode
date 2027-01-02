/**
 * Bot transparency & governance inspect tab:
 *  - Live preview of the exact `botSystemAppend` injected into the model
 *    (with section breakdown, char count, rough token estimate, copy & refresh)
 *  - Coordinator Guard & Governance Audit Log (blocked tool calls, automatic
 *    pre-edit snapshots, forget-blocklist re-add cleanups, ## Never restores)
 */
import { useCallback, useEffect, useState } from "react";
import type { BotContextPreview, BotGuardAuditEntry, BotGuardAuditKind } from "@contracts/bot";
import { Button } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCopy,
  IconRefresh,
  IconShieldCheck,
  IconShieldLock,
  IconLoader2,
} from "@renderer/lib/icons.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { formatFullTime } from "@renderer/lib/time.js";

const AUDIT_KIND_LABEL_KEYS: Record<
  BotGuardAuditKind,
  | "bots.inspect.auditKind.tool-blocked"
  | "bots.inspect.auditKind.memory-readd-stripped"
  | "bots.inspect.auditKind.memory-bot-snapshot"
  | "bots.inspect.auditKind.memory-tidy-reverted"
  | "bots.inspect.auditKind.soul-bot-snapshot"
  | "bots.inspect.auditKind.soul-never-restored"
> = {
  "tool-blocked": "bots.inspect.auditKind.tool-blocked",
  "memory-readd-stripped": "bots.inspect.auditKind.memory-readd-stripped",
  "memory-bot-snapshot": "bots.inspect.auditKind.memory-bot-snapshot",
  "memory-tidy-reverted": "bots.inspect.auditKind.memory-tidy-reverted",
  "soul-bot-snapshot": "bots.inspect.auditKind.soul-bot-snapshot",
  "soul-never-restored": "bots.inspect.auditKind.soul-never-restored",
};

function auditBadgeClass(kind: BotGuardAuditKind): string {
  switch (kind) {
    case "tool-blocked":
      return "bg-rose-500/15 text-rose-500";
    case "soul-never-restored":
    case "memory-readd-stripped":
    case "memory-tidy-reverted":
      return "bg-amber-500/15 text-amber-500";
    default:
      return "bg-sky-500/15 text-sky-500";
  }
}

export function BotInspectPanel({ botId }: { botId: string }) {
  const { t } = useI18n();
  const filesRevision = useBotStore((s) => s.filesRevisionByBot[botId] ?? 0);
  const [preview, setPreview] = useState<BotContextPreview | null>(null);
  const [audit, setAudit] = useState<BotGuardAuditEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [showRaw, setShowRaw] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [ctxRes, auditRes] = await Promise.all([
        api.bot.previewContext({ id: botId }),
        api.bot.listGuardAudit({ id: botId }),
      ]);
      setPreview(ctxRes);
      setAudit(auditRes.entries);
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [botId]);

  useEffect(() => {
    void load();
  }, [load, filesRevision]);

  const handleCopy = async () => {
    if (!preview?.assembled) return;
    try {
      await navigator.clipboard.writeText(preview.assembled);
      useToastStore.getState().push({ kind: "info", title: t("bots.inspect.copiedToast") });
    } catch {
      // ignore
    }
  };

  return (
    <div className="space-y-4 pr-1">
      {/* Effective Context Preview */}
      <section className="rounded-md border border-edge bg-surface-muted/25 p-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h4 className="text-xs font-semibold text-content">{t("bots.inspect.contextTitle")}</h4>
            <p className="mt-0.5 text-[11px] text-content-subtle">
              {t("bots.inspect.contextSubtitle")}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              {loading ? <IconLoader2 size={12} className="animate-spin" /> : <IconRefresh size={12} />}
              {t("bots.inspect.refresh")}
            </Button>
            <Button variant="outline" size="sm" onClick={() => void handleCopy()} disabled={!preview}>
              <IconCopy size={12} />
              {t("bots.inspect.copy")}
            </Button>
          </div>
        </div>

        {preview && (
          <div className="mt-3 space-y-2.5">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-medium text-content-muted">{t("bots.inspect.sectionsTitle")}</span>
              <span className="font-mono text-content-subtle">
                {t("bots.inspect.contextStats", {
                  chars: preview.totalChars,
                  tokens: preview.estTokens,
                })}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {preview.sections.map((s, idx) => (
                <div
                  key={`${s.title}-${idx}`}
                  className="rounded border border-edge/70 bg-surface px-2 py-1.5 text-[11px]"
                >
                  <div className="truncate font-medium text-content">{s.title}</div>
                  <div className="font-mono text-[10px] text-content-subtle">
                    {s.chars}c · ~{s.estTokens}t
                  </div>
                </div>
              ))}
            </div>

            <button
              type="button"
              onClick={() => setShowRaw((v) => !v)}
              className="text-[11px] font-medium text-accent hover:underline"
            >
              {showRaw ? t("bots.inspect.hideRaw") : t("bots.inspect.showRaw")}
            </button>

            {showRaw && (
              <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words rounded border border-edge bg-surface p-2.5 font-mono text-[11px] leading-relaxed text-content-muted">
                {preview.assembled}
              </pre>
            )}
          </div>
        )}
      </section>

      {/* Coordinator Guard & Governance Audit Log */}
      <section className="rounded-md border border-edge bg-surface-muted/25 p-3">
        <div className="flex items-center gap-1.5">
          {audit.some((a) => a.kind === "tool-blocked") ? (
            <IconShieldLock size={14} className="text-rose-500" />
          ) : (
            <IconShieldCheck size={14} className="text-emerald-500" />
          )}
          <h4 className="text-xs font-semibold text-content">{t("bots.inspect.auditTitle")}</h4>
          {audit.length > 0 && (
            <span className="rounded-full bg-surface-muted px-1.5 py-0.2 text-[10px] text-content-subtle">
              {audit.length}
            </span>
          )}
        </div>
        <p className="mt-0.5 text-[11px] text-content-subtle">{t("bots.inspect.auditSubtitle")}</p>

        {audit.length === 0 ? (
          <p className="mt-3 text-center text-xs text-content-subtle">{t("bots.inspect.auditEmpty")}</p>
        ) : (
          <ul className="mt-2.5 max-h-64 space-y-1.5 overflow-y-auto">
            {audit.map((entry) => (
              <li
                key={entry.id}
                className="rounded border border-edge/70 bg-surface px-2.5 py-2 text-[11px]"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        "shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium",
                        auditBadgeClass(entry.kind),
                      )}
                    >
                      {t(AUDIT_KIND_LABEL_KEYS[entry.kind])}
                    </span>
                    {entry.toolName && (
                      <span className="truncate font-mono text-[10px] font-medium text-content">
                        {entry.toolName}
                      </span>
                    )}
                    {entry.target && (
                      <span className="truncate font-mono text-[10px] text-content-subtle">
                        {entry.target}
                      </span>
                    )}
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-content-subtle">
                    {formatFullTime(entry.timestamp)}
                  </span>
                </div>
                <p className="mt-1 line-clamp-2 text-content-muted">{entry.detail}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
