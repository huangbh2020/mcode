/**
 * Phase 3 UI Panel: External IM Channels (DingTalk Stream Mode first),
 * single-use pairing codes, authorized member/group allowlist, and linked
 * IM conversation threads.
 */
import { useCallback, useEffect, useState } from "react";
import type { Bot, BotChannelLink, BotChannelStatusView } from "@contracts/bot";
import { Button, ConfirmDialog, Input } from "@renderer/components/ui/index.js";
import { cn } from "@renderer/lib/cn.js";
import {
  IconCheck,
  IconCopy,
  IconKey,
  IconLink,
  IconLoader2,
  IconMessage,
  IconPlugConnected,
  IconPlus,
  IconRefresh,
  IconTrash,
  IconUsers,
} from "@renderer/lib/icons.js";
import { api } from "@renderer/lib/api.js";
import { useI18n } from "@renderer/lib/i18n/index.js";
import { useBotStore } from "@renderer/stores/botStore.js";
import { useToastStore } from "@renderer/stores/toastStore.js";
import { formatFullTime } from "@renderer/lib/time.js";

function statusTone(status: BotChannelStatusView["status"]): string {
  switch (status) {
    case "connected":
      return "bg-emerald-500/15 text-emerald-500";
    case "connecting":
      return "bg-amber-500/15 text-amber-500";
    case "error":
      return "bg-danger/15 text-danger";
    default:
      return "bg-surface-muted text-content-subtle";
  }
}

export function BotChannelsPanel({
  bot,
  onAfterOpenSession,
}: {
  bot: Bot;
  onAfterOpenSession?: () => void;
}) {
  const { t } = useI18n();
  const loadBots = useBotStore((s) => s.loadBots);
  const openBotChatTab = useBotStore((s) => s.openBotChatTab);
  const closeBotDetail = useBotStore((s) => s.closeBotDetail);

  const [channels, setChannels] = useState<BotChannelStatusView[]>([]);
  const [links, setLinks] = useState<BotChannelLink[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Add/Edit form state
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [chName, setChName] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [robotCode, setRobotCode] = useState("");
  const [ownerExternalId, setOwnerExternalId] = useState("");
  const [ownerName, setOwnerName] = useState("");
  const [chEnabled, setChEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<BotChannelStatusView | null>(null);

  // Manual member add state
  const [memberSource, setMemberSource] = useState<"dingtalk" | "feishu" | "telegram">("dingtalk");
  const [memberId, setMemberId] = useState("");
  const [memberName, setMemberName] = useState("");
  const [memberKind, setMemberKind] = useState<"user" | "group">("user");

  const refresh = useCallback(async () => {
    try {
      const res = await api.bot.listChannels({ id: bot.id });
      setChannels(res.channels);
      setLinks(res.links);
    } catch {
      // ignore transient errors
    } finally {
      setLoading(false);
    }
  }, [bot.id]);

  useEffect(() => {
    setLoading(true);
    void refresh();
    const unsub = api.on.botEvent((msg) => {
      if (msg.botId === bot.id && (msg.kind === "channel" || msg.kind === "updated")) {
        void refresh();
      }
    });
    return () => unsub();
  }, [bot.id, refresh]);

  const openCreateForm = () => {
    setEditingId(null);
    setChName(t("bots.channels.defaultDingTalkName", { name: bot.name }));
    setClientId("");
    setClientSecret("");
    setRobotCode("");
    setOwnerExternalId("");
    setOwnerName("");
    setChEnabled(true);
    setFormOpen(true);
  };

  const openEditForm = (ch: BotChannelStatusView) => {
    setEditingId(ch.id);
    setChName(ch.name);
    setClientId(ch.config["clientId"] ?? "");
    setClientSecret("");
    setRobotCode(ch.config["robotCode"] ?? "");
    setOwnerExternalId(ch.ownerExternalId ?? "");
    setOwnerName(ch.ownerName ?? "");
    setChEnabled(ch.enabled);
    setFormOpen(true);
  };

  const handleSave = async () => {
    if (!chName.trim() || !clientId.trim()) return;
    setSaving(true);
    try {
      await api.bot.saveChannel({
        botId: bot.id,
        ...(editingId ? { id: editingId } : {}),
        kind: "dingtalk",
        name: chName.trim(),
        enabled: chEnabled,
        config: {
          clientId: clientId.trim(),
          ...(robotCode.trim() ? { robotCode: robotCode.trim() } : {}),
        },
        ...(clientSecret.trim() ? { secret: clientSecret.trim() } : {}),
        ownerExternalId: ownerExternalId.trim(),
        ownerName: ownerName.trim(),
      });
      setFormOpen(false);
      await Promise.all([refresh(), loadBots()]);
      useToastStore.getState().push({ kind: "info", title: t("bots.channels.savedToast") });
    } catch (err) {
      useToastStore.getState().push({
        kind: "error",
        title: (err as Error).message,
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (channelId: string) => {
    setBusyId(channelId);
    try {
      const res = await api.bot.testChannel({ botId: bot.id, channelId });
      if (res.ok) {
        useToastStore.getState().push({
          kind: "info",
          title: t("bots.channels.testOk", { ms: res.latencyMs ?? 0 }),
        });
      } else {
        useToastStore.getState().push({
          kind: "error",
          title: t("bots.channels.testFailed", { error: res.error ?? "unknown" }),
        });
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleToggle = async (ch: BotChannelStatusView) => {
    setBusyId(ch.id);
    try {
      await api.bot.toggleChannel({ botId: bot.id, channelId: ch.id, enabled: !ch.enabled });
      await Promise.all([refresh(), loadBots()]);
    } catch (err) {
      useToastStore.getState().push({ kind: "error", title: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleReconnect = async (channelId: string) => {
    setBusyId(channelId);
    try {
      const res = await api.bot.reconnectChannel({ botId: bot.id, channelId });
      if (!res.ok && res.error) {
        useToastStore.getState().push({ kind: "error", title: res.error });
      }
      await refresh();
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (channelId: string) => {
    setBusyId(channelId);
    try {
      await api.bot.deleteChannel({ botId: bot.id, channelId });
      await Promise.all([refresh(), loadBots()]);
      useToastStore.getState().push({ kind: "info", title: t("bots.channels.deletedToast") });
    } finally {
      setBusyId(null);
    }
  };

  const handlePairCode = async (channelId: string) => {
    setBusyId(channelId);
    try {
      await api.bot.createChannelPairCode({ botId: bot.id, channelId });
      await refresh();
    } catch (err) {
      useToastStore.getState().push({ kind: "error", title: (err as Error).message });
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyPair = async (code: string) => {
    try {
      await navigator.clipboard.writeText(`/pair ${code}`);
      useToastStore.getState().push({ kind: "info", title: t("bots.channels.pairCopied") });
    } catch {
      // ignore clipboard errors
    }
  };

  const handleAddMember = async () => {
    if (!memberId.trim()) return;
    try {
      await api.bot.addMember({
        botId: bot.id,
        source: memberSource,
        id: memberId.trim(),
        name: memberName.trim(),
        kind: memberKind,
      });
      setMemberId("");
      setMemberName("");
      await loadBots();
    } catch (err) {
      useToastStore.getState().push({ kind: "error", title: (err as Error).message });
    }
  };

  const handleRemoveMember = async (source: "dingtalk" | "feishu" | "telegram", id: string) => {
    try {
      await api.bot.removeMember({ botId: bot.id, source, id });
      await loadBots();
    } catch (err) {
      useToastStore.getState().push({ kind: "error", title: (err as Error).message });
    }
  };

  const statusLabel = (s: BotChannelStatusView["status"]): string => {
    if (s === "connected") return t("bots.channels.statusConnected");
    if (s === "connecting") return t("bots.channels.statusConnecting");
    if (s === "error") return t("bots.channels.statusError");
    return t("bots.channels.statusDisconnected");
  };

  return (
    <div className="space-y-4 pr-1">
      {/* Free personal DingTalk setup tip */}
      <div className="rounded-md border border-accent/25 bg-accent/5 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-content">{t("bots.channels.guideTitle")}</span>
          {!formOpen && (
            <Button variant="primary" size="sm" onClick={openCreateForm}>
              <IconPlus size={12} />
              {t("bots.channels.addDingTalk")}
            </Button>
          )}
        </div>
        <p className="mt-1 text-[11px] leading-relaxed text-content-muted">
          {t("bots.channels.guideDesc")}
        </p>
      </div>

      {/* Add / Edit DingTalk form */}
      {formOpen && (
        <div className="space-y-2.5 rounded-md border border-edge bg-surface-muted/30 p-3">
          <div className="text-xs font-semibold text-content">
            {editingId ? t("bots.channels.editChannel") : t("bots.channels.addDingTalk")}
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] text-content-muted">
                {t("bots.channels.nameLabel")}
              </label>
              <Input
                value={chName}
                onChange={(e) => setChName(e.target.value)}
                placeholder={t("bots.channels.namePlaceholder")}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-content-muted">
                {t("bots.channels.robotCodeLabel")}
              </label>
              <Input
                value={robotCode}
                onChange={(e) => setRobotCode(e.target.value)}
                placeholder="optional"
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-content-muted">
              {t("bots.channels.clientIdLabel")}
            </label>
            <Input
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder="ding..."
            />
          </div>
          <div>
            <label className="mb-1 block text-[11px] text-content-muted">
              {t("bots.channels.clientSecretLabel")}
            </label>
            <Input
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder={editingId ? t("bots.channels.clientSecretKeep") : "AppSecret"}
            />
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[11px] text-content-muted">
                {t("bots.channels.ownerIdLabel")}
              </label>
              <Input
                value={ownerExternalId}
                onChange={(e) => setOwnerExternalId(e.target.value)}
                placeholder="staffId"
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-content-muted">
                {t("bots.channels.ownerNameLabel")}
              </label>
              <Input
                value={ownerName}
                onChange={(e) => setOwnerName(e.target.value)}
                placeholder="optional"
              />
            </div>
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-xs text-content-muted">
            <input
              type="checkbox"
              checked={chEnabled}
              onChange={(e) => setChEnabled(e.target.checked)}
            />
            <span>{t("bots.channels.enabledLabel")}</span>
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setFormOpen(false)}>
              {t("bots.channels.cancel")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={saving || !chName.trim() || !clientId.trim() || (!editingId && !clientSecret.trim())}
              onClick={() => void handleSave()}
            >
              {saving && <IconLoader2 size={12} className="animate-spin" />}
              {t("bots.channels.save")}
            </Button>
          </div>
        </div>
      )}

      {/* Channel list */}
      {loading ? (
        <div className="flex h-20 items-center justify-center text-xs text-content-subtle">
          <IconLoader2 size={14} className="mr-1.5 animate-spin" />
        </div>
      ) : channels.length === 0 ? (
        <div className="flex h-24 items-center justify-center rounded-md border border-dashed border-edge p-4 text-center text-xs text-content-subtle">
          {t("bots.channels.empty")}
        </div>
      ) : (
        <div className="space-y-2">
          {channels.map((ch) => (
            <div key={ch.id} className="space-y-2 rounded-lg border border-edge bg-surface p-3">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <IconPlugConnected size={13} className="shrink-0 text-accent" />
                    <span className="truncate text-xs font-semibold text-content">{ch.name}</span>
                    <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px] uppercase text-content-muted">
                      {ch.kind}
                    </span>
                    <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", statusTone(ch.status))}>
                      {statusLabel(ch.status)}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-content-subtle">
                    <span className="font-mono">{ch.config["clientId"] || "—"}</span>
                    {ch.hasSecret && (
                      <span className="inline-flex items-center gap-0.5 text-emerald-500">
                        <IconCheck size={10} />
                        {t("bots.channels.secretSaved")}
                      </span>
                    )}
                    {ch.connectedAt && ch.status === "connected" && (
                      <span>{formatFullTime(ch.connectedAt)}</span>
                    )}
                  </div>
                  {ch.lastError && (
                    <div className="mt-1 rounded bg-danger/10 px-2 py-1 text-[11px] text-danger">
                      {ch.lastError}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busyId === ch.id}
                    onClick={() => void handleTest(ch.id)}
                  >
                    {t("bots.channels.test")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busyId === ch.id || !ch.enabled}
                    onClick={() => void handleReconnect(ch.id)}
                    title={t("bots.channels.reconnect")}
                  >
                    <IconRefresh size={12} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busyId === ch.id}
                    onClick={() => void handleToggle(ch)}
                  >
                    {ch.enabled ? t("bots.channels.disable") : t("bots.channels.enable")}
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => openEditForm(ch)}>
                    {t("bots.channels.editChannel")}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busyId === ch.id}
                    onClick={() => void handlePairCode(ch.id)}
                  >
                    <IconKey size={12} />
                    {t("bots.channels.pairBtn")}
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    disabled={busyId === ch.id}
                    onClick={() => setConfirmDelete(ch)}
                  >
                    <IconTrash size={12} />
                  </Button>
                </div>
              </div>

              {ch.pairingCode && (
                <div className="flex items-center justify-between gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-600 dark:text-amber-400">
                  <span>{t("bots.channels.pairHint", { code: ch.pairingCode })}</span>
                  <button
                    type="button"
                    onClick={() => void handleCopyPair(ch.pairingCode!)}
                    className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-500/20 px-2 py-0.5 font-mono font-semibold hover:bg-amber-500/30"
                  >
                    <IconCopy size={11} />
                    /pair {ch.pairingCode}
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Allowlist section */}
      <div className="space-y-2 rounded-md border border-edge p-3">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-content">
          <IconUsers size={13} className="text-accent" />
          <span>{t("bots.channels.membersTitle")}</span>
        </div>
        <p className="text-[11px] text-content-subtle">{t("bots.channels.membersHint")}</p>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:items-center">
          <select
            value={memberSource}
            onChange={(e) => setMemberSource(e.target.value as "dingtalk" | "feishu" | "telegram")}
            className="h-9 rounded-md border border-edge bg-surface px-2 text-xs text-content outline-none sm:h-8"
          >
            <option value="dingtalk">DingTalk</option>
            <option value="feishu">Feishu</option>
            <option value="telegram">Telegram</option>
          </select>
          <select
            value={memberKind}
            onChange={(e) => setMemberKind(e.target.value as "user" | "group")}
            className="h-9 rounded-md border border-edge bg-surface px-2 text-xs text-content outline-none sm:h-8"
          >
            <option value="user">{t("bots.channels.memberKindUser")}</option>
            <option value="group">{t("bots.channels.memberKindGroup")}</option>
          </select>
          <Input
            value={memberId}
            onChange={(e) => setMemberId(e.target.value)}
            placeholder={t("bots.channels.memberIdPlaceholder")}
            className="col-span-2 h-9 sm:col-span-1 sm:h-8 sm:flex-1"
          />
          <Input
            value={memberName}
            onChange={(e) => setMemberName(e.target.value)}
            placeholder={t("bots.channels.memberNamePlaceholder")}
            className="col-span-2 h-9 sm:col-span-1 sm:h-8 sm:w-36"
          />
          <Button
            variant="secondary"
            size="sm"
            className="col-span-2 min-h-[36px] sm:col-span-1 sm:min-h-0"
            disabled={!memberId.trim()}
            onClick={() => void handleAddMember()}
          >
            {t("bots.channels.memberAdd")}
          </Button>
        </div>
        {bot.members.length === 0 ? (
          <div className="text-[11px] text-content-subtle">{t("bots.channels.membersEmpty")}</div>
        ) : (
          <div className="space-y-1">
            {bot.members.map((m) => (
              <div
                key={`${m.source}:${m.id}`}
                className="flex items-center justify-between rounded bg-surface-muted/40 px-2.5 py-1.5 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] uppercase text-content-muted">
                    {m.source} · {m.kind === "group" ? t("bots.channels.memberKindGroup") : t("bots.channels.memberKindUser")}
                  </span>
                  <span className="truncate font-medium text-content">{m.name || m.id}</span>
                  {m.name && <span className="truncate font-mono text-[10px] text-content-subtle">{m.id}</span>}
                </div>
                <button
                  type="button"
                  onClick={() => void handleRemoveMember(m.source, m.id)}
                  className="text-content-subtle hover:text-danger"
                >
                  <IconTrash size={12} />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Linked conversations */}
      <div className="space-y-2 rounded-md border border-edge p-3">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-content">
          <IconLink size={13} className="text-accent" />
          <span>{t("bots.channels.linksTitle")}</span>
        </div>
        {links.length === 0 ? (
          <div className="text-[11px] text-content-subtle">{t("bots.channels.linksEmpty")}</div>
        ) : (
          <div className="space-y-1.5">
            {links.map((lk) => (
              <div
                key={lk.id}
                className="flex items-center justify-between gap-2 rounded bg-surface-muted/40 px-2.5 py-1.5 text-xs"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <IconMessage size={12} className="shrink-0 text-content-muted" />
                  <span className="truncate font-medium text-content">
                    {lk.placeLabel || lk.externalId}
                  </span>
                  <span className="text-[10px] text-content-subtle">
                    {formatFullTime(lk.updatedAt)}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  className="min-h-[32px] shrink-0 sm:min-h-0"
                  onClick={() => {
                    void openBotChatTab(bot.id, lk.sessionId);
                    closeBotDetail();
                    onAfterOpenSession?.();
                  }}
                >
                  {t("bots.channels.openChat")}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Upcoming adapters seam */}
      <div className="rounded-md border border-dashed border-edge p-3 text-[11px] text-content-subtle">
        <div className="flex items-center justify-between gap-2">
          <span className="font-medium text-content-muted">{t("bots.channels.upcomingTitle")}</span>
          <div className="flex gap-1.5">
            <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px]">Feishu</span>
            <span className="rounded bg-surface-muted px-1.5 py-0.5 font-mono text-[10px]">Telegram</span>
          </div>
        </div>
        <p className="mt-1">{t("bots.channels.upcomingDesc")}</p>
      </div>

      <ConfirmDialog
        open={confirmDelete != null}
        onOpenChange={(open) => {
          if (!open) setConfirmDelete(null);
        }}
        title={t("bots.channels.deleteConfirmTitle", { name: confirmDelete?.name ?? "" })}
        description={t("bots.channels.deleteConfirmDesc")}
        confirmText={t("common.delete")}
        danger
        onConfirm={() => {
          const target = confirmDelete;
          setConfirmDelete(null);
          if (target) void handleDelete(target.id);
        }}
      />
    </div>
  );
}
