/**
 * WebhookChannelsSection — outbound webhook channel management inside
 * Settings → Notifications.
 *
 * Currently exposes DingTalk custom robot channels, structured around the
 * discriminated `WebhookChannel.kind` union so additional providers (Feishu,
 * WeCom, Slack, generic HTTP) can slot into the same list + kind switcher.
 */
import { useEffect, useState } from "react";
import type {
  WebhookChannel,
  WebhookChannelKind,
  WebhookChannelSaveInput,
} from "@contracts/ipc";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { cn } from "@renderer/lib/cn.js";
import { Button, ConfirmDialog, Input, Switch } from "@renderer/components/ui/index.js";
import {
  IconBell,
  IconCheck,
  IconEye,
  IconEyeOff,
  IconPencil,
  IconPlus,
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
  url: string;
  secret: string;
  keyword: string;
  atMobilesText: string;
  isAtAll: boolean;
}

const EMPTY_DRAFT: ChannelDraft = {
  kind: "dingtalk",
  name: "",
  enabled: true,
  url: "",
  secret: "",
  keyword: "",
  atMobilesText: "",
  isAtAll: false,
};

function channelToDraft(c: WebhookChannel): ChannelDraft {
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    enabled: c.enabled,
    url: c.config.url,
    secret: c.config.secret,
    keyword: c.config.keyword,
    atMobilesText: c.config.atMobiles.join(", "),
    isAtAll: c.config.isAtAll,
  };
}

function parseMobiles(text: string): string[] {
  return text
    .split(/[,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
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

export function WebhookChannelsSection() {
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

  // Test feedback (supports both per-row quick test & in-form draft test)
  const [testingId, setTestingId] = useState<string | null>(null);
  const [draftTesting, setDraftTesting] = useState(false);
  const [draftTestResult, setDraftTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);

  // Delete confirmation
  const [deleteTarget, setDeleteTarget] = useState<WebhookChannel | null>(null);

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
      const payload: WebhookChannelSaveInput = {
        ...(draft.id ? { id: draft.id } : {}),
        name: draft.name.trim(),
        kind: draft.kind,
        enabled: draft.enabled,
        config: {
          url: draft.url.trim(),
          secret: draft.secret.trim(),
          keyword: draft.keyword.trim(),
          atMobiles: parseMobiles(draft.atMobilesText),
          isAtAll: draft.isAtAll,
        },
      };
      const res = await api.notification.webhookSave(payload);
      setChannels(res.channels);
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
      const res = await api.notification.webhookSave({
        id: ch.id,
        name: ch.name,
        kind: ch.kind,
        enabled,
        config: ch.config,
      });
      setChannels(res.channels);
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
      const res = await api.notification.webhookTest({
        name: draft.name.trim(),
        kind: draft.kind,
        config: {
          url: draft.url.trim(),
          secret: draft.secret.trim(),
          keyword: draft.keyword.trim(),
          atMobiles: parseMobiles(draft.atMobilesText),
          isAtAll: draft.isAtAll,
        },
      });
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
                  {t("settings.notifications.webhookKindDingtalk")}
                </span>
                <span className="truncate text-[0.8571em] font-medium text-content">
                  {ch.name}
                </span>
                {ch.config.secret && (
                  <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] text-content-subtle">
                    {t("settings.notifications.webhookSignedBadge")}
                  </span>
                )}
                {ch.config.keyword && (
                  <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[10px] text-content-subtle">
                    {t("settings.notifications.webhookKeywordBadge")}: {ch.config.keyword}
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
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-content">
                  {draft.id
                    ? t("settings.notifications.webhookEdit")
                    : t("settings.notifications.webhookAdd")}
                </span>
                <span className="inline-flex items-center rounded-md border border-accent/30 bg-accent/10 px-1.5 py-0.5 text-[10.5px] font-semibold text-accent">
                  {t("settings.notifications.webhookKindDingtalk")}
                </span>
              </div>
              <button
                type="button"
                onClick={closeEditor}
                className="rounded p-1 text-content-subtle hover:bg-surface-hover hover:text-content"
                aria-label={t("common.cancel")}
              >
                <IconX size={14} />
              </button>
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
                  placeholder={t("settings.notifications.webhookUrlPlaceholder")}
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

            <label className="flex flex-col gap-1">
              <span className="text-[11.5px] font-medium text-content-muted">
                {t("settings.notifications.webhookSecretLabel")}
              </span>
              <div className="relative flex items-center">
                <Input
                  type={showSecret ? "text" : "password"}
                  value={draft.secret}
                  onChange={(e) => setDraft((d) => ({ ...d, secret: e.target.value }))}
                  placeholder={t("settings.notifications.webhookSecretPlaceholder")}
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

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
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
