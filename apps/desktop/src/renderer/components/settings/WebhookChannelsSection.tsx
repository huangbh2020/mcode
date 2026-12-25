/**
 * WebhookChannelsSection — outbound webhook channel management & recent
 * delivery observability inside Settings → Notifications.
 *
 * Supports DingTalk, Feishu/Lark, WeCom, and Generic HTTP JSON channels.
 */
import { useCallback, useEffect, useState } from "react";
import type {
  WebhookChannel,
  WebhookChannelKind,
  WebhookChannelSaveInput,
  WebhookChannelTestInput,
  WebhookDeliveryLogEntry,
} from "@contracts/ipc";
import { WEBHOOK_CHANNEL_KINDS } from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";
import { useI18n, type MessageId } from "@renderer/lib/i18n/index.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { cn } from "@renderer/lib/cn.js";
import { Button, ConfirmDialog, Input, Switch } from "@renderer/components/ui/index.js";
import {
  IconBell,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconEye,
  IconEyeOff,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSend2,
  IconTrash,
  IconX,
} from "@renderer/lib/icons.js";
import { SettingsSection } from "./SettingsSection.js";

interface ChannelDraft {
  id?: string;
  kind: WebhookChannelKind;
  name: string;
  enabled: boolean;
  allowAiAutoSend: boolean;
  url: string;
  secret: string;
  keyword: string;
  atMobilesText: string;
  isAtAll: boolean;
  method: "POST" | "PUT";
  headersText: string;
}

const EMPTY_DRAFT: ChannelDraft = {
  kind: "dingtalk",
  name: "",
  enabled: true,
  allowAiAutoSend: false,
  url: "",
  secret: "",
  keyword: "",
  atMobilesText: "",
  isAtAll: false,
  method: "POST",
  headersText: "",
};

function kindLabelKey(kind: WebhookChannelKind): MessageId {
  switch (kind) {
    case "dingtalk":
      return "settings.notifications.webhookKindDingtalk";
    case "feishu":
      return "settings.notifications.webhookKindFeishu";
    case "wecom":
      return "settings.notifications.webhookKindWecom";
    case "generic":
      return "settings.notifications.webhookKindGeneric";
  }
}

function urlPlaceholderKey(kind: WebhookChannelKind): MessageId {
  switch (kind) {
    case "dingtalk":
      return "settings.notifications.webhookUrlPlaceholder";
    case "feishu":
      return "settings.notifications.webhookUrlPlaceholderFeishu";
    case "wecom":
      return "settings.notifications.webhookUrlPlaceholderWecom";
    case "generic":
      return "settings.notifications.webhookUrlPlaceholderGeneric";
  }
}

function secretPlaceholderKey(kind: WebhookChannelKind): MessageId {
  switch (kind) {
    case "feishu":
      return "settings.notifications.webhookSecretPlaceholderFeishu";
    case "generic":
      return "settings.notifications.webhookSecretPlaceholderGeneric";
    default:
      return "settings.notifications.webhookSecretPlaceholder";
  }
}

function formatHeadersText(headers: Record<string, string>): string {
  return Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join("\n");
}

function parseHeadersText(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function channelToDraft(c: WebhookChannel): ChannelDraft {
  const base: ChannelDraft = {
    ...EMPTY_DRAFT,
    id: c.id,
    kind: c.kind,
    name: c.name,
    enabled: c.enabled,
    allowAiAutoSend: Boolean(c.allowAiAutoSend),
    url: c.config.url,
  };
  switch (c.kind) {
    case "dingtalk":
      return {
        ...base,
        secret: c.config.secret,
        keyword: c.config.keyword,
        atMobilesText: c.config.atMobiles.join(", "),
        isAtAll: c.config.isAtAll,
      };
    case "feishu":
      return {
        ...base,
        secret: c.config.secret,
        keyword: c.config.keyword,
        isAtAll: c.config.isAtAll,
      };
    case "wecom":
      return {
        ...base,
        atMobilesText: c.config.atMobiles.join(", "),
        isAtAll: c.config.isAtAll,
      };
    case "generic":
      return {
        ...base,
        method: c.config.method,
        headersText: formatHeadersText(c.config.headers),
        secret: c.config.secret,
      };
  }
}

function parseMobiles(text: string): string[] {
  return text
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildSavePayload(draft: ChannelDraft): WebhookChannelSaveInput {
  const base = {
    ...(draft.id ? { id: draft.id } : {}),
    name: draft.name.trim(),
    enabled: draft.enabled,
    allowAiAutoSend: draft.allowAiAutoSend,
  };
  switch (draft.kind) {
    case "dingtalk":
      return {
        ...base,
        kind: "dingtalk",
        config: {
          url: draft.url.trim(),
          secret: draft.secret.trim(),
          keyword: draft.keyword.trim(),
          atMobiles: parseMobiles(draft.atMobilesText),
          isAtAll: draft.isAtAll,
        },
      };
    case "feishu":
      return {
        ...base,
        kind: "feishu",
        config: {
          url: draft.url.trim(),
          secret: draft.secret.trim(),
          keyword: draft.keyword.trim(),
          isAtAll: draft.isAtAll,
        },
      };
    case "wecom":
      return {
        ...base,
        kind: "wecom",
        config: {
          url: draft.url.trim(),
          atMobiles: parseMobiles(draft.atMobilesText),
          isAtAll: draft.isAtAll,
        },
      };
    case "generic":
      return {
        ...base,
        kind: "generic",
        config: {
          url: draft.url.trim(),
          method: draft.method,
          headers: parseHeadersText(draft.headersText),
          secret: draft.secret.trim(),
        },
      };
  }
}

function buildDraftTestPayload(draft: ChannelDraft): WebhookChannelTestInput {
  const saved = buildSavePayload(draft);
  switch (saved.kind) {
    case "dingtalk":
      return { name: saved.name, kind: "dingtalk", config: saved.config };
    case "feishu":
      return { name: saved.name, kind: "feishu", config: saved.config };
    case "wecom":
      return { name: saved.name, kind: "wecom", config: saved.config };
    case "generic":
      return { name: saved.name, kind: "generic", config: saved.config };
  }
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** Redact query string tokens for display in the channel list. */
function maskWebhookUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const hasQuery = Array.from(u.searchParams.keys()).length > 0;
    return `${u.origin}${u.pathname}${hasQuery ? "?***" : ""}`;
  } catch {
    return rawUrl;
  }
}

function formatLogTime(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function WebhookChannelsSection({
  onChannelsChanged,
}: {
  onChannelsChanged?: () => void;
} = {}) {
  const { t } = useI18n();
  const [channels, setChannels] = useState<WebhookChannel[]>([]);
  const [loaded, setLoaded] = useState(false);

  // Inline create/edit form state
  const [editorOpen, setEditorOpen] = useState(false);
  const [draft, setDraft] = useState<ChannelDraft>(EMPTY_DRAFT);
  const [showUrl, setShowUrl] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Test feedback
  const [testingId, setTestingId] = useState<string | null>(null);
  const [draftTesting, setDraftTesting] = useState(false);
  const [draftTestResult, setDraftTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<WebhookChannel | null>(null);

  // Delivery logs
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<WebhookDeliveryLogEntry[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const res = await api.notification.webhookLogs();
      setLogs(res.logs);
    } catch {
      /* ignore */
    } finally {
      setLogsLoading(false);
    }
  }, []);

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

  useEffect(() => {
    if (logsOpen) void loadLogs();
  }, [logsOpen, loadLogs]);

  const openCreate = () => {
    setDraft({ ...EMPTY_DRAFT });
    setShowUrl(true);
    setShowSecret(false);
    setFormError(null);
    setDraftTestResult(null);
    setEditorOpen(true);
  };

  const openEdit = (ch: WebhookChannel) => {
    setDraft(channelToDraft(ch));
    setShowUrl(false);
    setShowSecret(false);
    setFormError(null);
    setDraftTestResult(null);
    setEditorOpen(true);
  };

  const closeEditor = () => {
    setEditorOpen(false);
    setFormError(null);
    setDraftTestResult(null);
  };

  const validateDraft = (): string | null => {
    if (!draft.name.trim()) return t("settings.notifications.webhookValidationName");
    if (!isValidHttpUrl(draft.url)) return t("settings.notifications.webhookValidationUrl");
    return null;
  };

  const handleSave = async () => {
    const err = validateDraft();
    if (err) {
      setFormError(err);
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const res = await api.notification.webhookSave(buildSavePayload(draft));
      setChannels(res.channels);
      onChannelsChanged?.();
      setEditorOpen(false);
      useToastStore.getState().push({
        kind: "info",
        title: t("settings.notifications.webhookSaved"),
        body: res.channel.name,
      });
    } catch (e) {
      setFormError((e as Error).message || t("settings.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (ch: WebhookChannel, enabled: boolean) => {
    try {
      const res = await api.notification.webhookSave(
        buildSavePayload({ ...channelToDraft(ch), enabled }),
      );
      setChannels(res.channels);
      onChannelsChanged?.();
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: t("settings.saveFailed"),
        body: (e as Error).message,
      });
    }
  };

  const handleTestSaved = async (ch: WebhookChannel) => {
    setTestingId(ch.id);
    try {
      const res = await api.notification.webhookTest({ id: ch.id });
      if (logsOpen) void loadLogs();
      if (res.ok) {
        useToastStore.getState().push({
          kind: "info",
          title: ch.name,
          body: t("settings.notifications.webhookTestOk", { ms: res.latencyMs ?? 0 }),
        });
      } else {
        useToastStore.getState().push({
          kind: "error",
          title: ch.name,
          body: t("settings.notifications.webhookTestFail", {
            error: res.error ?? t("settings.unknownError"),
          }),
        });
      }
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: ch.name,
        body: t("settings.notifications.webhookTestFail", { error: (e as Error).message }),
      });
    } finally {
      setTestingId(null);
    }
  };

  const handleTestDraft = async () => {
    const err = validateDraft();
    if (err) {
      setFormError(err);
      return;
    }
    setDraftTesting(true);
    setFormError(null);
    setDraftTestResult(null);
    try {
      const res = await api.notification.webhookTest(buildDraftTestPayload(draft));
      if (logsOpen) void loadLogs();
      setDraftTestResult(
        res.ok
          ? {
              ok: true,
              message: t("settings.notifications.webhookTestOk", { ms: res.latencyMs ?? 0 }),
            }
          : {
              ok: false,
              message: t("settings.notifications.webhookTestFail", {
                error: res.error ?? t("settings.unknownError"),
              }),
            },
      );
    } catch (e) {
      setDraftTestResult({
        ok: false,
        message: t("settings.notifications.webhookTestFail", { error: (e as Error).message }),
      });
    } finally {
      setDraftTesting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    try {
      const res = await api.notification.webhookDelete({ id: target.id });
      setChannels(res.channels);
      onChannelsChanged?.();
      if (editorOpen && draft.id === target.id) {
        closeEditor();
      }
      useToastStore.getState().push({
        kind: "info",
        title: t("settings.notifications.webhookDeleted"),
        body: target.name,
      });
    } catch (e) {
      useToastStore.getState().push({
        kind: "error",
        title: t("settings.deleteFailed"),
        body: (e as Error).message,
      });
    }
  };

  const supportsSecret = draft.kind === "dingtalk" || draft.kind === "feishu" || draft.kind === "generic";
  const supportsKeyword = draft.kind === "dingtalk" || draft.kind === "feishu";
  const supportsAtMobiles = draft.kind === "dingtalk" || draft.kind === "wecom";
  const supportsAtAll = draft.kind === "dingtalk" || draft.kind === "feishu" || draft.kind === "wecom";

  return (
    <>
      <SettingsSection
        title={t("settings.notifications.webhookSection")}
        desc={t("settings.notifications.webhookSectionDesc")}
        icon={IconBell}
      >
        {/* Header action bar */}
        <div className="flex items-center justify-between gap-3 px-4 py-3">
          <p className="text-[0.7857em] text-content-subtle">
            {t("settings.notifications.webhookKindExtHint")}
          </p>
          {!editorOpen && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!loaded}
              onClick={openCreate}
              className="shrink-0 gap-1"
            >
              <IconPlus size={13} />
              <span>{t("settings.notifications.webhookAdd")}</span>
            </Button>
          )}
        </div>

        {/* Empty state */}
        {loaded && channels.length === 0 && !editorOpen && (
          <div className="flex flex-col items-center justify-center gap-1.5 px-4 py-6 text-center">
            <div className="text-xs font-medium text-content-muted">
              {t("settings.notifications.webhookEmpty")}
            </div>
            <div className="text-[11px] text-content-subtle">
              {t("settings.notifications.webhookEmptyHint")}
            </div>
          </div>
        )}

        {/* Saved channel list */}
        {channels.map((ch) => (
          <div
            key={ch.id}
            className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
          >
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="inline-flex items-center rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-accent">
                  {t(kindLabelKey(ch.kind))}
                </span>
                <span className="truncate text-[0.8571em] font-medium text-content">
                  {ch.name}
                </span>
                {"secret" in ch.config && ch.config.secret && (
                  <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] text-content-subtle">
                    {t("settings.notifications.webhookSignedBadge")}
                  </span>
                )}
                {"keyword" in ch.config && ch.config.keyword && (
                  <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] text-content-subtle">
                    {t("settings.notifications.webhookKeywordBadge")}: {ch.config.keyword}
                  </span>
                )}
                {ch.allowAiAutoSend && (
                  <span className="rounded border border-info/30 bg-info/10 px-1.5 py-0.5 text-[10px] font-medium text-info">
                    {t("settings.notifications.webhookAiAutoBadge")}
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-content-subtle">
                {maskWebhookUrl(ch.config.url)}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <Switch
                checked={ch.enabled}
                onCheckedChange={(v) => void handleToggleEnabled(ch, v)}
                label={ch.enabled ? t("settings.on") : t("settings.off")}
              />
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={testingId === ch.id}
                onClick={() => void handleTestSaved(ch)}
                title={t("settings.notifications.webhookTest")}
                className="h-7 gap-1 px-2 text-xs"
              >
                <IconSend2 size={13} />
                <span>
                  {testingId === ch.id
                    ? t("settings.notifications.webhookTesting")
                    : t("settings.notifications.webhookTest")}
                </span>
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => openEdit(ch)}
                title={t("settings.notifications.webhookEdit")}
                className="h-7 w-7 p-0"
              >
                <IconPencil size={13} />
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setDeleteTarget(ch)}
                title={t("settings.notifications.webhookDelete")}
                className="h-7 w-7 p-0 text-content-subtle hover:text-danger"
              >
                <IconTrash size={13} />
              </Button>
            </div>
          </div>
        ))}

        {/* Inline create/edit form */}
        {editorOpen && (
          <div className="space-y-3 bg-surface-muted/35 px-4 py-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-content">
                {draft.id
                  ? t("settings.notifications.webhookEdit")
                  : t("settings.notifications.webhookAdd")}
              </span>
              <button
                type="button"
                onClick={closeEditor}
                className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-content"
                aria-label={t("common.cancel")}
              >
                <IconX size={14} />
              </button>
            </div>

            {/* Channel kind switcher */}
            <div className="flex flex-col gap-1">
              <span className="text-[11.5px] font-medium text-content-muted">
                {t("settings.notifications.webhookKindLabel")}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {WEBHOOK_CHANNEL_KINDS.map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setDraft((d) => ({ ...d, kind: k }))}
                    className={cn(
                      "rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors",
                      draft.kind === k
                        ? "border-accent bg-accent/15 text-accent"
                        : "border-edge bg-surface text-content-muted hover:border-edge-strong hover:text-content",
                    )}
                  >
                    {t(kindLabelKey(k))}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="text-[11.5px] font-medium text-content-muted">
                  {t("settings.notifications.webhookNameLabel")} *
                </span>
                <Input
                  value={draft.name}
                  onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                  placeholder={t("settings.notifications.webhookNamePlaceholder")}
                />
              </label>

              {supportsKeyword && (
                <label className="flex flex-col gap-1">
                  <span className="text-[11.5px] font-medium text-content-muted">
                    {t("settings.notifications.webhookKeywordLabel")}
                  </span>
                  <Input
                    value={draft.keyword}
                    onChange={(e) => setDraft((d) => ({ ...d, keyword: e.target.value }))}
                    placeholder={t("settings.notifications.webhookKeywordPlaceholder")}
                  />
                </label>
              )}

              {draft.kind === "generic" && (
                <div className="flex flex-col gap-1">
                  <span className="text-[11.5px] font-medium text-content-muted">
                    {t("settings.notifications.webhookMethodLabel")}
                  </span>
                  <div className="flex gap-1.5">
                    {(["POST", "PUT"] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setDraft((d) => ({ ...d, method: m }))}
                        className={cn(
                          "rounded-lg border px-3 py-1.5 font-mono text-xs transition-colors",
                          draft.method === m
                            ? "border-accent bg-accent/15 font-semibold text-accent"
                            : "border-edge bg-surface text-content-muted",
                        )}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] font-medium text-content-muted">
                {t("settings.notifications.webhookUrlLabel")} *
              </span>
              <div className="relative flex items-center">
                <Input
                  type={showUrl ? "text" : "password"}
                  value={draft.url}
                  onChange={(e) => setDraft((d) => ({ ...d, url: e.target.value }))}
                  placeholder={t(urlPlaceholderKey(draft.kind))}
                  className="w-full pr-8 font-mono text-xs"
                />
                <button
                  type="button"
                  onClick={() => setShowUrl((s) => !s)}
                  title={
                    showUrl
                      ? t("settings.notifications.webhookHideSecret")
                      : t("settings.notifications.webhookShowSecret")
                  }
                  className="absolute right-2 rounded p-0.5 text-content-subtle hover:text-content"
                >
                  {showUrl ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                </button>
              </div>
            </label>

            {supportsSecret && (
              <label className="flex flex-col gap-1">
                <span className="text-[11.5px] font-medium text-content-muted">
                  {t("settings.notifications.webhookSecretLabel")}
                </span>
                <div className="relative flex items-center">
                  <Input
                    type={showSecret ? "text" : "password"}
                    value={draft.secret}
                    onChange={(e) => setDraft((d) => ({ ...d, secret: e.target.value }))}
                    placeholder={t(secretPlaceholderKey(draft.kind))}
                    className="w-full pr-8 font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSecret((s) => !s)}
                    title={
                      showSecret
                        ? t("settings.notifications.webhookHideSecret")
                        : t("settings.notifications.webhookShowSecret")
                    }
                    className="absolute right-2 rounded p-0.5 text-content-subtle hover:text-content"
                  >
                    {showSecret ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                  </button>
                </div>
                <span className="text-[11px] text-content-subtle">
                  {t("settings.notifications.webhookSecretHint")}
                </span>
              </label>
            )}

            {draft.kind === "generic" && (
              <label className="flex flex-col gap-1">
                <span className="text-[11.5px] font-medium text-content-muted">
                  {t("settings.notifications.webhookHeadersLabel")}
                </span>
                <textarea
                  rows={3}
                  value={draft.headersText}
                  onChange={(e) => setDraft((d) => ({ ...d, headersText: e.target.value }))}
                  placeholder={t("settings.notifications.webhookHeadersPlaceholder")}
                  className="w-full rounded-lg border border-edge bg-surface px-3 py-2 font-mono text-xs text-content outline-none focus:border-accent"
                />
              </label>
            )}

            {(supportsAtMobiles || supportsAtAll) && (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {supportsAtMobiles && (
                  <label className="flex flex-col gap-1">
                    <span className="text-[11.5px] font-medium text-content-muted">
                      {t("settings.notifications.webhookAtMobilesLabel")}
                    </span>
                    <Input
                      value={draft.atMobilesText}
                      onChange={(e) => setDraft((d) => ({ ...d, atMobilesText: e.target.value }))}
                      placeholder={t("settings.notifications.webhookAtMobilesPlaceholder")}
                    />
                  </label>
                )}

                {supportsAtAll && (
                  <div className="flex items-center justify-between rounded-lg border border-edge bg-surface px-3 py-2">
                    <div className="min-w-0 pr-2">
                      <div className="text-[11.5px] font-medium text-content">
                        {t("settings.notifications.webhookAtAllLabel")}
                      </div>
                      <div className="text-[10.5px] text-content-subtle">
                        {t("settings.notifications.webhookAtAllDesc")}
                      </div>
                    </div>
                    <Switch
                      checked={draft.isAtAll}
                      onCheckedChange={(v) => setDraft((d) => ({ ...d, isAtAll: v }))}
                      label={draft.isAtAll ? t("settings.on") : t("settings.off")}
                    />
                  </div>
                )}
              </div>
            )}

            {/* AI MCP auto-send toggle */}
            <div className="flex items-center justify-between rounded-lg border border-edge bg-surface px-3 py-2">
              <div className="min-w-0 pr-2">
                <div className="text-[11.5px] font-medium text-content">
                  {t("settings.notifications.webhookAllowAiAutoSendLabel")}
                </div>
                <div className="text-[10.5px] text-content-subtle">
                  {t("settings.notifications.webhookAllowAiAutoSendDesc")}
                </div>
              </div>
              <Switch
                checked={draft.allowAiAutoSend}
                onCheckedChange={(v) => setDraft((d) => ({ ...d, allowAiAutoSend: v }))}
                label={draft.allowAiAutoSend ? t("settings.on") : t("settings.off")}
              />
            </div>

            {formError && (
              <div className="rounded-lg border border-danger/35 bg-danger/10 px-3 py-2 text-xs text-danger">
                {formError}
              </div>
            )}

            {draftTestResult && (
              <div
                className={cn(
                  "rounded-lg border px-3 py-2 text-xs",
                  draftTestResult.ok
                    ? "border-accent/35 bg-accent/10 text-accent"
                    : "border-danger/35 bg-danger/10 text-danger",
                )}
              >
                {draftTestResult.message}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={draftTesting || saving}
                onClick={() => void handleTestDraft()}
                className="gap-1.5"
              >
                <IconSend2 size={13} />
                <span>
                  {draftTesting
                    ? t("settings.notifications.webhookTesting")
                    : t("settings.notifications.webhookTest")}
                </span>
              </Button>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={closeEditor}
                >
                  {t("common.cancel")}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={saving}
                  onClick={() => void handleSave()}
                  className="gap-1"
                >
                  <IconCheck size={13} />
                  <span>{saving ? t("settings.saving") : t("common.save")}</span>
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Recent delivery logs accordion */}
        <div className="px-4 py-2.5">
          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={() => setLogsOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-content-muted hover:text-content"
            >
              {logsOpen ? <IconChevronUp size={13} /> : <IconChevronDown size={13} />}
              <span>{t("settings.notifications.webhookLogsTitle")}</span>
            </button>
            {logsOpen && (
              <button
                type="button"
                disabled={logsLoading}
                onClick={() => void loadLogs()}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-content-subtle hover:bg-surface-hover hover:text-content"
              >
                <IconRefresh size={11} />
                <span>{t("settings.notifications.webhookLogsRefresh")}</span>
              </button>
            )}
          </div>
          {logsOpen && (
            <div className="mt-2 space-y-1.5">
              {logs.length === 0 ? (
                <div className="py-2 text-[11px] text-content-subtle">
                  {t("settings.notifications.webhookLogsEmpty")}
                </div>
              ) : (
                <div className="max-h-52 space-y-1 overflow-y-auto pr-1">
                  {logs.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex items-start justify-between gap-2 rounded-lg border border-edge/60 bg-surface px-2.5 py-1.5 text-[11px]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={cn(
                              "inline-block h-1.5 w-1.5 shrink-0 rounded-full",
                              entry.ok ? "bg-success" : "bg-danger",
                            )}
                          />
                          <span className="font-medium text-content">{entry.channelName}</span>
                          <span className="rounded bg-surface-muted px-1 py-0.25 font-mono text-[10px] text-content-subtle">
                            {entry.event}
                          </span>
                          <span className="truncate text-content-muted">{entry.summary}</span>
                        </div>
                        {entry.error && (
                          <div className="mt-0.5 truncate font-mono text-[10.5px] text-danger">
                            {entry.error}
                          </div>
                        )}
                      </div>
                      <div className="shrink-0 font-mono text-[10px] text-content-subtle">
                        {formatLogTime(entry.sentAt)}
                        {typeof entry.latencyMs === "number" ? ` · ${entry.latencyMs}ms` : ""}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </SettingsSection>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(o) => {
          if (!o) setDeleteTarget(null);
        }}
        title={t("settings.notifications.webhookDelete")}
        description={
          deleteTarget
            ? t("settings.notifications.webhookDeleteConfirm", { name: deleteTarget.name })
            : ""
        }
        confirmText={t("settings.notifications.webhookDelete")}
        cancelText={t("common.cancel")}
        danger
        onConfirm={() => void handleConfirmDelete()}
      />
    </>
  );
}
