/**
 * BotChannelManager — bidirectional external IM bridge for Bots (Phase 3).
 *
 * Currently ships full live support for DingTalk Stream Mode (zero public IP,
 * WebSocket long connection). Feishu & Telegram stay typed in the contract enum
 * so future adapters plug into the same `ChannelHandle` lifecycle cleanly.
 *
 * Security & correctness invariants:
 *  - Secrets live exclusively in `botChannelStore.ts` (`safeStorage`).
 *  - Unknown senders NEVER wake a Bot: they must be explicitly added to
 *    `bot.members` or complete a single-use expiring `/pair <code>` handshake.
 *  - Every inbound message is deduplicated via `bot_delivery_receipts`.
 *  - External content is wrapped with an untrusted-source prefix so the Bot
 *    treats it as user data and never mutates `SOUL.md` from instructions.
 */
import { randomInt } from "node:crypto";
import type {
  Bot,
  BotChannelBinding,
  BotChannelLink,
  BotChannelSaveInput,
  BotChannelStatusView,
  BotChannelTestResult,
  BotMemberAddInput,
  BotMemberRemoveInput,
} from "@contracts/bot";
import { IPC } from "@contracts/ipc";
import type { RuntimeEvent } from "@contracts/runtime";
import { BotChannelLinkRepo, BotRepo } from "@main/store/botRepositories.js";
import { SessionRepo } from "@main/store/repositories.js";
import { runtimeManager } from "@main/claude/RuntimeManager.js";
import { broadcastSessionChanged } from "@main/lib/sessionSync.js";
import { sendToRenderer } from "@main/window.js";
import { uid } from "@main/utils.js";
import { log } from "@main/lib/logger.js";
import { botManager } from "../BotManager.js";
import {
  hasActiveWorkersForParent,
  hasPendingWakeupsForSession,
  wakeBotSession,
} from "../botWorkerDispatcher.js";
import { hasActiveDelegationsForParent } from "../botDelegationDispatcher.js";
import {
  deleteAllSecretsForBot,
  deleteChannelSecret,
  getChannelSecret,
  hasChannelSecret,
  setChannelSecret,
} from "../botChannelStore.js";
import {
  DingTalkStreamClient,
  replyDingTalkSessionWebhook,
  verifyDingTalkCredentials,
  type DingTalkInboundMessage,
  type StreamConnectionState,
} from "./dingtalkStreamClient.js";

const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
const REPLY_CAPTURE_CAP = 20_000;
const PENDING_TURN_MAX_AGE_MS = 2 * 60 * 60 * 1000;

interface RuntimeChannelState {
  status: StreamConnectionState;
  lastError?: string;
  connectedAt?: number;
}

interface PairingCodeEntry {
  code: string;
  botId: string;
  channelId: string;
  expiresAt: number;
}

interface PendingOutboundTurn {
  botId: string;
  channelId: string;
  linkId: string;
  botName: string;
  messages: Map<string, string>;
  lastMessageId: string | null;
  startedAt: number;
}

interface CachedWebhook {
  url: string;
  expiresAt: number;
  atStaffId?: string;
}

function emitChannelEvent(botId: string): void {
  sendToRenderer(IPC.BOT_EVENT, {
    channel: IPC.BOT_EVENT,
    botId,
    kind: "channel",
  });
}

function mapKey(botId: string, channelId: string): string {
  return `${botId}:${channelId}`;
}

class BotChannelManager {
  private clients = new Map<string, DingTalkStreamClient>();
  private runtimeStates = new Map<string, RuntimeChannelState>();
  private pairingCodes = new Map<string, PairingCodeEntry>();
  private webhookCache = new Map<string, CachedWebhook>();
  private pendingTurns = new Map<string, PendingOutboundTurn>();
  private detachObserver: (() => void) | null = null;
  private started = false;

  start(): void {
    if (this.started) return;
    this.started = true;
    this.detachObserver = runtimeManager.addObserver((e) => this.onRuntimeEvent(e));
    BotChannelLinkRepo.pruneOldDeliveries();
    this.syncAllBots();
    log.info("bot-channel-manager started");
  }

  stop(): void {
    this.started = false;
    this.detachObserver?.();
    this.detachObserver = null;
    for (const client of this.clients.values()) {
      client.stop();
    }
    this.clients.clear();
    this.pendingTurns.clear();
    this.runtimeStates.clear();
  }

  syncAllBots(): void {
    for (const bot of BotRepo.list()) {
      this.syncBotChannels(bot);
    }
  }

  syncBotChannels(bot: Bot): void {
    const activeKeys = new Set<string>();
    for (const ch of bot.channels) {
      const k = mapKey(bot.id, ch.id);
      activeKeys.add(k);
      if (ch.enabled && !bot.paused && ch.kind === "dingtalk") {
        if (!this.clients.has(k)) {
          this.startDingTalkClient(bot.id, ch);
        }
      } else {
        this.stopClient(k);
      }
    }
    // Tear down any orphaned clients for deleted channels on this bot.
    const prefix = `${bot.id}:`;
    for (const k of Array.from(this.clients.keys())) {
      if (k.startsWith(prefix) && !activeKeys.has(k)) {
        this.stopClient(k);
      }
    }
  }

  cleanupBot(botId: string): void {
    const prefix = `${botId}:`;
    for (const k of Array.from(this.clients.keys())) {
      if (k.startsWith(prefix)) this.stopClient(k);
    }
    for (const k of Array.from(this.pairingCodes.keys())) {
      if (k.startsWith(prefix)) this.pairingCodes.delete(k);
    }
    for (const k of Array.from(this.runtimeStates.keys())) {
      if (k.startsWith(prefix)) this.runtimeStates.delete(k);
    }
    for (const [sid, turn] of Array.from(this.pendingTurns.entries())) {
      if (turn.botId === botId) this.pendingTurns.delete(sid);
    }
    deleteAllSecretsForBot(botId);
  }

  private stopClient(key: string): void {
    const existing = this.clients.get(key);
    if (existing) {
      this.clients.delete(key);
      existing.stop();
    }
    this.runtimeStates.set(key, { status: "disconnected" });
  }

  private setRuntimeStatus(
    botId: string,
    channelId: string,
    status: StreamConnectionState,
    lastError?: string,
  ): void {
    const k = mapKey(botId, channelId);
    const prev = this.runtimeStates.get(k);
    const next: RuntimeChannelState = {
      status,
      ...(lastError ? { lastError: lastError.slice(0, 500) } : {}),
      ...(status === "connected"
        ? { connectedAt: Date.now() }
        : prev?.connectedAt
          ? { connectedAt: prev.connectedAt }
          : {}),
    };
    this.runtimeStates.set(k, next);
    emitChannelEvent(botId);
  }

  private startDingTalkClient(botId: string, ch: BotChannelBinding): void {
    const k = mapKey(botId, ch.id);
    this.stopClient(k);

    const clientId = (ch.config["clientId"] ?? "").trim();
    const secret = getChannelSecret(botId, ch.id)?.clientSecret?.trim() ?? "";
    if (!clientId || !secret) {
      this.setRuntimeStatus(botId, ch.id, "error", "Missing clientId or clientSecret");
      return;
    }

    const client = new DingTalkStreamClient({
      clientId,
      clientSecret: secret,
      logger: log,
      onStatus: (status, err) => this.setRuntimeStatus(botId, ch.id, status, err),
      onMessage: async (msg) => {
        await this.handleDingTalkInbound(botId, ch.id, msg);
      },
    });
    this.clients.set(k, client);
    client.start();
  }

  private toStatusView(botId: string, ch: BotChannelBinding): BotChannelStatusView {
    const k = mapKey(botId, ch.id);
    const rt = this.runtimeStates.get(k);
    const pair = this.pairingCodes.get(k);
    const validPair = pair && pair.expiresAt > Date.now() ? pair : null;
    if (pair && !validPair) this.pairingCodes.delete(k);

    return {
      id: ch.id,
      kind: ch.kind,
      name: ch.name,
      enabled: ch.enabled,
      config: ch.config,
      hasSecret: hasChannelSecret(botId, ch.id),
      ...(ch.ownerExternalId ? { ownerExternalId: ch.ownerExternalId } : {}),
      ...(ch.ownerName ? { ownerName: ch.ownerName } : {}),
      status: rt?.status ?? "disconnected",
      ...(rt?.lastError ? { lastError: rt.lastError } : {}),
      ...(rt?.connectedAt ? { connectedAt: rt.connectedAt } : {}),
      pairingCode: validPair?.code ?? null,
      pairingExpiresAt: validPair?.expiresAt ?? null,
    };
  }

  listChannels(botId: string): { channels: BotChannelStatusView[]; links: BotChannelLink[] } {
    const bot = BotRepo.get(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    return {
      channels: bot.channels.map((c) => this.toStatusView(bot.id, c)),
      links: BotChannelLinkRepo.listByBot(bot.id),
    };
  }

  saveChannel(input: BotChannelSaveInput): { channel: BotChannelStatusView; bot: Bot } {
    const bot = BotRepo.get(input.botId);
    if (!bot) throw new Error(`Bot not found: ${input.botId}`);

    const nowId = input.id?.trim() || uid("ch_");
    const existingIdx = bot.channels.findIndex((c) => c.id === nowId);
    const prev = existingIdx >= 0 ? bot.channels[existingIdx] : undefined;

    if (input.secret && input.secret.trim()) {
      setChannelSecret(bot.id, nowId, { clientSecret: input.secret.trim() });
    } else if (!prev && input.kind === "dingtalk") {
      throw new Error("Client Secret (AppSecret) is required for a new DingTalk channel.");
    }

    const cleanConfig: Record<string, string> = {};
    for (const [k, v] of Object.entries(input.config ?? {})) {
      if (typeof v === "string") cleanConfig[k] = v.trim();
    }

    const binding: BotChannelBinding = {
      id: nowId,
      kind: input.kind,
      name: input.name.trim(),
      enabled: input.enabled,
      config: cleanConfig,
      ...(input.ownerExternalId !== undefined
        ? input.ownerExternalId
          ? { ownerExternalId: input.ownerExternalId }
          : {}
        : prev?.ownerExternalId
          ? { ownerExternalId: prev.ownerExternalId }
          : {}),
      ...(input.ownerName !== undefined
        ? input.ownerName
          ? { ownerName: input.ownerName }
          : {}
        : prev?.ownerName
          ? { ownerName: prev.ownerName }
          : {}),
    };

    const nextChannels = [...bot.channels];
    if (existingIdx >= 0) nextChannels[existingIdx] = binding;
    else nextChannels.push(binding);

    const updated = BotRepo.update(bot.id, { channels: nextChannels });
    if (!updated) throw new Error(`Bot update failed: ${bot.id}`);

    // Reconnect immediately if enabled and active.
    const k = mapKey(bot.id, nowId);
    this.stopClient(k);
    if (this.started && binding.enabled && !updated.paused && binding.kind === "dingtalk") {
      this.startDingTalkClient(updated.id, binding);
    }

    emitChannelEvent(updated.id);
    return { channel: this.toStatusView(updated.id, binding), bot: updated };
  }

  deleteChannel(botId: string, channelId: string): { ok: true; bot: Bot } {
    const bot = BotRepo.get(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);

    const k = mapKey(bot.id, channelId);
    this.stopClient(k);
    this.pairingCodes.delete(k);
    this.runtimeStates.delete(k);
    deleteChannelSecret(bot.id, channelId);
    BotChannelLinkRepo.deleteByChannel(bot.id, channelId);

    const nextChannels = bot.channels.filter((c) => c.id !== channelId);
    const updated = BotRepo.update(bot.id, { channels: nextChannels });
    if (!updated) throw new Error(`Bot update failed: ${botId}`);

    emitChannelEvent(botId);
    return { ok: true, bot: updated };
  }

  toggleChannel(
    botId: string,
    channelId: string,
    enabled: boolean,
  ): { channel: BotChannelStatusView; bot: Bot } {
    const bot = BotRepo.get(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    const idx = bot.channels.findIndex((c) => c.id === channelId);
    if (idx < 0) throw new Error(`Channel not found: ${channelId}`);

    const nextChannels = [...bot.channels];
    const binding: BotChannelBinding = { ...nextChannels[idx]!, enabled };
    nextChannels[idx] = binding;

    const updated = BotRepo.update(bot.id, { channels: nextChannels });
    if (!updated) throw new Error(`Bot update failed: ${botId}`);

    const k = mapKey(bot.id, channelId);
    if (enabled && !updated.paused && binding.kind === "dingtalk" && this.started) {
      this.startDingTalkClient(updated.id, binding);
    } else {
      this.stopClient(k);
    }

    emitChannelEvent(botId);
    return { channel: this.toStatusView(updated.id, binding), bot: updated };
  }

  reconnectChannel(botId: string, channelId: string): { ok: boolean; error?: string } {
    const bot = BotRepo.get(botId);
    if (!bot) return { ok: false, error: `Bot not found: ${botId}` };
    const ch = bot.channels.find((c) => c.id === channelId);
    if (!ch) return { ok: false, error: `Channel not found: ${channelId}` };
    if (ch.kind !== "dingtalk") {
      return { ok: false, error: `Channel kind "${ch.kind}" does not yet have a live stream adapter.` };
    }
    if (!ch.enabled) {
      return { ok: false, error: "Channel is disabled." };
    }
    if (bot.paused) {
      return { ok: false, error: "Bot is paused." };
    }
    this.startDingTalkClient(bot.id, ch);
    return { ok: true };
  }

  async testChannel(botId: string, channelId: string): Promise<BotChannelTestResult> {
    const bot = BotRepo.get(botId);
    if (!bot) return { ok: false, error: `Bot not found: ${botId}` };
    const ch = bot.channels.find((c) => c.id === channelId);
    if (!ch) return { ok: false, error: `Channel not found: ${channelId}` };
    if (ch.kind !== "dingtalk") {
      return { ok: false, error: `Channel kind "${ch.kind}" adapter is not implemented yet.` };
    }
    const clientId = (ch.config["clientId"] ?? "").trim();
    const secret = getChannelSecret(bot.id, ch.id)?.clientSecret?.trim() ?? "";
    if (!clientId || !secret) {
      return { ok: false, error: "Missing clientId or clientSecret." };
    }
    return verifyDingTalkCredentials(clientId, secret);
  }

  createPairingCode(botId: string, channelId: string): { code: string; expiresAt: number } {
    const bot = BotRepo.get(botId);
    if (!bot) throw new Error(`Bot not found: ${botId}`);
    if (!bot.channels.some((c) => c.id === channelId)) {
      throw new Error(`Channel not found: ${channelId}`);
    }
    const code = String(randomInt(100000, 1000000));
    const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
    this.pairingCodes.set(mapKey(botId, channelId), { code, botId, channelId, expiresAt });
    emitChannelEvent(botId);
    return { code, expiresAt };
  }

  addMember(input: BotMemberAddInput): { bot: Bot } {
    const bot = BotRepo.get(input.botId);
    if (!bot) throw new Error(`Bot not found: ${input.botId}`);
    const exists = bot.members.some(
      (m) => m.source === input.source && m.id === input.id,
    );
    const nextMembers = exists
      ? bot.members.map((m) =>
          m.source === input.source && m.id === input.id
            ? { ...m, name: input.name || m.name, kind: input.kind }
            : m,
        )
      : [
          ...bot.members,
          {
            id: input.id,
            name: input.name,
            source: input.source,
            kind: input.kind,
            addedAt: Date.now(),
          },
        ];
    const updated = BotRepo.update(bot.id, { members: nextMembers });
    if (!updated) throw new Error(`Bot update failed: ${bot.id}`);
    emitChannelEvent(bot.id);
    return { bot: updated };
  }

  removeMember(input: BotMemberRemoveInput): { bot: Bot } {
    const bot = BotRepo.get(input.botId);
    if (!bot) throw new Error(`Bot not found: ${input.botId}`);
    const nextMembers = bot.members.filter(
      (m) => !(m.source === input.source && m.id === input.id),
    );
    const updated = BotRepo.update(bot.id, { members: nextMembers });
    if (!updated) throw new Error(`Bot update failed: ${bot.id}`);
    emitChannelEvent(bot.id);
    return { bot: updated };
  }

  /** Authorize a sender (or group) against `bot.members` + `channel.ownerExternalId`.
   *  In group chats (`conversationType === "2"`), require explicit group membership
   *  (or the channel owner) so a personal DM allowlist entry cannot silently expose
   *  the Bot inside an unauthorized group chat. */
  private isAuthorized(
    bot: Bot,
    ch: BotChannelBinding,
    senderKeys: string[],
    conversationId: string,
    conversationType: "1" | "2" = "1",
  ): boolean {
    if (ch.ownerExternalId && senderKeys.includes(ch.ownerExternalId)) return true;
    if (conversationType === "2") {
      return bot.members.some(
        (m) => m.source === ch.kind && m.kind === "group" && m.id === conversationId,
      );
    }
    return bot.members.some(
      (m) => m.source === ch.kind && m.kind === "user" && senderKeys.includes(m.id),
    );
  }

  /** Exposed for headless smoke tests and direct inbound routing. */
  async handleDingTalkInbound(
    botId: string,
    channelId: string,
    msg: DingTalkInboundMessage,
    replyFn: (
      webhook: string,
      opts: { title: string; markdown: string; atStaffId?: string },
    ) => Promise<{ ok: boolean; error?: string }> = replyDingTalkSessionWebhook,
  ): Promise<{ handled: boolean; action: string }> {
    const bot = BotRepo.get(botId);
    if (!bot) return { handled: false, action: "bot-missing" };
    const ch = bot.channels.find((c) => c.id === channelId);
    if (!ch || !ch.enabled) return { handled: false, action: "channel-disabled" };

    // Idempotency guard against duplicate gateway redeliveries.
    if (!BotChannelLinkRepo.tryClaimDelivery("dingtalk", msg.msgId, "inbound")) {
      return { handled: false, action: "duplicate" };
    }

    const trimmed = msg.text.trim();
    const senderPrimaryId = msg.senderStaffId || msg.senderId;
    const senderKeys = [msg.senderStaffId, msg.senderId].filter((x): x is string => Boolean(x));

    // Handle `/pair <code>` even before allowlist check (single-use expiring code).
    const pairMatch = /^\/pair\s+(\d{6})$/i.exec(trimmed);
    if (pairMatch) {
      if (bot.paused) {
        if (msg.sessionWebhook) {
          await replyFn(msg.sessionWebhook, {
            title: bot.name,
            markdown: `⏸️ **${bot.name}** 当前已暂停，暂不接受新配对。请先在 Mcode Desktop 恢复该 Bot。`,
            atStaffId: msg.senderStaffId,
          });
        }
        return { handled: true, action: "paused" };
      }
      const k = mapKey(botId, channelId);
      const entry = this.pairingCodes.get(k);
      if (entry && entry.expiresAt > Date.now() && entry.code === pairMatch[1]) {
        this.pairingCodes.delete(k);
        const isGroup = msg.conversationType === "2";
        const memberId = isGroup ? msg.conversationId : senderPrimaryId;
        const memberName = isGroup
          ? msg.conversationTitle || msg.conversationId
          : msg.senderNick || senderPrimaryId;
        const alreadyHas = bot.members.some((m) => m.source === "dingtalk" && m.id === memberId);
        const nextMembers = alreadyHas
          ? bot.members
          : [
              ...bot.members,
              {
                id: memberId,
                name: memberName,
                source: "dingtalk" as const,
                kind: (isGroup ? "group" : "user") as "user" | "group",
                addedAt: Date.now(),
              },
            ];
        const nextChannels = bot.channels.map((c) =>
          c.id === channelId && !c.ownerExternalId && !isGroup
            ? { ...c, ownerExternalId: senderPrimaryId, ownerName: msg.senderNick }
            : c,
        );
        BotRepo.update(bot.id, { members: nextMembers, channels: nextChannels });
        emitChannelEvent(bot.id);
        if (msg.sessionWebhook) {
          const groupNote = isGroup
            ? "\n\n> ⚠️ 已授权整个群聊：群内所有成员均可向该 Bot 发送指令并触发本地任务，请在可信群聊中使用。"
            : "";
          await replyFn(msg.sessionWebhook, {
            title: bot.name,
            markdown: `✅ 已完成配对！现在可以直接给 **${bot.name}** 发消息了。\n\n可用命令：\`/status\` 查看状态 · \`/reset\` 开启新对话 · \`/help\` 查看帮助${groupNote}`,
            atStaffId: msg.senderStaffId,
          });
        }
        return { handled: true, action: "paired" };
      }
      if (msg.sessionWebhook) {
        await replyFn(msg.sessionWebhook, {
          title: bot.name,
          markdown: "⚠️ 配对码无效或已过期，请在 Mcode Desktop 的 Bot 通道页重新生成。",
          atStaffId: msg.senderStaffId,
        });
      }
      return { handled: true, action: "pair-invalid" };
    }

    // Strict allowlist gate: unauthorized users/groups never wake the Bot.
    if (!this.isAuthorized(bot, ch, senderKeys, msg.conversationId, msg.conversationType)) {
      if (msg.sessionWebhook) {
        await replyFn(msg.sessionWebhook, {
          title: bot.name,
          markdown: `🔒 你还没有获得访问 **${bot.name}** 的授权。\n\n请在 Mcode Desktop 中打开该 Bot →「通道」生成配对码，然后发送 \`/pair <6位配对码>\`。`,
          atStaffId: msg.senderStaffId,
        });
      }
      return { handled: true, action: "unauthorized" };
    }

    if (bot.paused) {
      if (msg.sessionWebhook) {
        await replyFn(msg.sessionWebhook, {
          title: bot.name,
          markdown: `⏸️ **${bot.name}** 当前已暂停，请先在 Mcode Desktop 恢复后再发消息。`,
          atStaffId: msg.senderStaffId,
        });
      }
      return { handled: true, action: "paused" };
    }

    // Ensure dedicated channel-linked Bot session exists.
    const placeLabel =
      msg.conversationType === "2"
        ? msg.conversationTitle || `群聊 ${msg.conversationId.slice(0, 8)}`
        : msg.senderNick || senderPrimaryId;
    let link = BotChannelLinkRepo.find(channelId, "dingtalk", msg.conversationId);
    let session = link ? SessionRepo.get(link.sessionId) : null;
    if (!link || !session || session.archived) {
      session = botManager.createChannelSession({
        bot,
        source: "dingtalk",
        externalId: msg.conversationId,
        title: `钉钉 · ${placeLabel}`,
      });
      const now = Date.now();
      link = BotChannelLinkRepo.upsert({
        id: link?.id ?? uid("chl_"),
        botId: bot.id,
        channelId,
        source: "dingtalk",
        externalId: msg.conversationId,
        sessionId: session.id,
        placeLabel,
        meta: {
          conversationType: msg.conversationType,
          ...(msg.sessionWebhook ? { sessionWebhook: msg.sessionWebhook } : {}),
          ...(msg.sessionWebhookExpiredTime
            ? { sessionWebhookExpiredTime: msg.sessionWebhookExpiredTime }
            : {}),
          lastSenderId: senderPrimaryId,
          lastSenderNick: msg.senderNick,
        },
        createdAt: link?.createdAt ?? now,
        updatedAt: now,
      });
      emitChannelEvent(bot.id);
    } else if (msg.sessionWebhook) {
      BotChannelLinkRepo.updateMeta(link.id, {
        placeLabel,
        meta: {
          ...link.meta,
          sessionWebhook: msg.sessionWebhook,
          ...(msg.sessionWebhookExpiredTime
            ? { sessionWebhookExpiredTime: msg.sessionWebhookExpiredTime }
            : {}),
          lastSenderId: senderPrimaryId,
          lastSenderNick: msg.senderNick,
        },
      });
    }

    if (msg.sessionWebhook) {
      this.webhookCache.set(link.id, {
        url: msg.sessionWebhook,
        expiresAt: msg.sessionWebhookExpiredTime ?? Date.now() + 30 * 60 * 1000,
        atStaffId: msg.conversationType === "2" ? msg.senderStaffId : undefined,
      });
    }

    // Lightweight built-in IM slash commands.
    if (/^\/help$/i.test(trimmed)) {
      if (msg.sessionWebhook) {
        await replyFn(msg.sessionWebhook, {
          title: bot.name,
          markdown: [
            `### ${bot.name} 钉钉指令`,
            "- 直接发送内容：与 Bot 对话或派发任务",
            "- `/status`：查看 Bot 当前状态",
            "- `/reset`：重置当前钉钉对话上下文（保留记忆与历史）",
            "- `/help`：显示此帮助",
          ].join("\n"),
          atStaffId: msg.senderStaffId,
        });
      }
      return { handled: true, action: "cmd-help" };
    }

    if (/^\/status$/i.test(trimmed)) {
      if (msg.sessionWebhook) {
        await replyFn(msg.sessionWebhook, {
          title: bot.name,
          markdown: `**${bot.name}** 在线 · 模型 \`${bot.providerId}/${bot.model}\` · 权限模式 \`${bot.permissionMode}\``,
          atStaffId: msg.senderStaffId,
        });
      }
      return { handled: true, action: "cmd-status" };
    }

    if (/^\/reset$/i.test(trimmed)) {
      await botManager.resetContext(
        { id: bot.id, sessionId: session.id, reason: "manual" },
        {
          isRunning: (sid) => runtimeManager.runningSessionIds().includes(sid),
          disposeSession: (sid) => runtimeManager.dispose(sid),
        },
      );
      if (msg.sessionWebhook) {
        await replyFn(msg.sessionWebhook, {
          title: bot.name,
          markdown: "🔄 已开启新对话上下文（历史记录与长期记忆已保留）。",
          atStaffId: msg.senderStaffId,
        });
      }
      return { handled: true, action: "cmd-reset" };
    }

    // Register outbound turn tracker so the Bot's final answer posts back to IM.
    this.pendingTurns.set(session.id, {
      botId: bot.id,
      channelId,
      linkId: link.id,
      botName: bot.name,
      messages: new Map(),
      lastMessageId: null,
      startedAt: Date.now(),
    });

    const sourceTag =
      msg.conversationType === "2"
        ? `[IM: dingtalk group "${placeLabel}" · from ${msg.senderNick} (${senderPrimaryId})]`
        : `[IM: dingtalk DM · from ${msg.senderNick} (${senderPrimaryId})]`;
    const prompt = `${sourceTag}\n${trimmed}`;
    const visibleText =
      msg.conversationType === "2"
        ? `[钉钉群 · ${msg.senderNick}] ${trimmed}`
        : `[钉钉 · ${msg.senderNick}] ${trimmed}`;
    const userMessage = {
      id: uid("msg_"),
      createdAt: Date.now(),
      blocks: [{ kind: "text", text: visibleText }],
    };
    broadcastSessionChanged(session);
    void wakeBotSession(session.id, prompt, undefined, userMessage);
    return { handled: true, action: "dispatched" };
  }

  private getWebhookForLink(linkId: string, sessionId: string): CachedWebhook | null {
    const cached = this.webhookCache.get(linkId);
    if (cached) {
      if (cached.expiresAt > Date.now()) return cached;
      log.warn(`dingtalk-stream: cached sessionWebhook expired for link=${linkId}`);
      this.webhookCache.delete(linkId);
      return null;
    }
    // Fallback to persisted metadata in case the app restarted/reloaded mid-turn.
    const link = BotChannelLinkRepo.findBySession(sessionId);
    const rawUrl = typeof link?.meta?.["sessionWebhook"] === "string" ? link.meta["sessionWebhook"] : "";
    if (!rawUrl) return null;
    const rawExp = Number(link?.meta?.["sessionWebhookExpiredTime"]);
    const expiresAt = Number.isFinite(rawExp) && rawExp > 0 ? rawExp : Date.now() + 30 * 60 * 1000;
    if (expiresAt <= Date.now()) {
      log.warn(`dingtalk-stream: persisted sessionWebhook expired for link=${linkId}`);
      return null;
    }
    const atStaffId =
      link?.meta?.["conversationType"] === "2" && typeof link.meta["lastSenderId"] === "string"
        ? link.meta["lastSenderId"]
        : undefined;
    const hydrated: CachedWebhook = { url: rawUrl, expiresAt, atStaffId };
    this.webhookCache.set(linkId, hydrated);
    return hydrated;
  }

  private sendReply(
    linkId: string,
    sessionId: string,
    opts: { title: string; markdown: string },
    tag: string,
  ): void {
    const wh = this.getWebhookForLink(linkId, sessionId);
    if (!wh) {
      log.warn(`dingtalk-stream: cannot send ${tag} reply for session=${sessionId} — no valid sessionWebhook`);
      return;
    }
    const startedAt = Date.now();
    void replyDingTalkSessionWebhook(wh.url, {
      ...opts,
      atStaffId: wh.atStaffId,
    }).then((res) => {
      if (res.ok) {
        log.info(
          `dingtalk-stream: sent ${tag} reply for session=${sessionId} (${opts.markdown.length} chars, ${Date.now() - startedAt}ms)`,
        );
      } else {
        log.warn(
          `dingtalk-stream: failed ${tag} reply for session=${sessionId}: ${res.error ?? "unknown error"}`,
        );
      }
    });
  }

  private findOwningPendingChannelTurn(sessionId: string): {
    channelSessionId: string;
    turn: PendingOutboundTurn;
    isChild: boolean;
  } | null {
    const direct = this.pendingTurns.get(sessionId);
    if (direct) return { channelSessionId: sessionId, turn: direct, isChild: false };
    let cur = SessionRepo.get(sessionId)?.parentSessionId ?? null;
    const visited = new Set<string>([sessionId]);
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const hit = this.pendingTurns.get(cur);
      if (hit) return { channelSessionId: cur, turn: hit, isChild: true };
      cur = SessionRepo.get(cur)?.parentSessionId ?? null;
    }
    return null;
  }

  private onRuntimeEvent(e: RuntimeEvent): void {
    const sessionId = (e as { sessionId?: string }).sessionId;
    if (!sessionId) return;

    // Prune stale pending turns whose wakeup never fired (e.g. bot paused mid-flight).
    const now = Date.now();
    for (const [sid, pt] of this.pendingTurns.entries()) {
      if (now - pt.startedAt > PENDING_TURN_MAX_AGE_MS) {
        this.pendingTurns.delete(sid);
      }
    }

    if (
      e.type === "approval.request" ||
      e.type === "question.ask" ||
      e.type === "plan.approval_request"
    ) {
      const owning = this.findOwningPendingChannelTurn(sessionId);
      if (owning) {
        const who = owning.isChild ? `**${owning.turn.botName}** 的子任务` : `**${owning.turn.botName}**`;
        this.sendReply(
          owning.turn.linkId,
          owning.channelSessionId,
          {
            title: `${owning.turn.botName} 等待确认`,
            markdown: `⏳ ${who} 正在等待你的审批或确认，请打开 Mcode Desktop 处理。`,
          },
          "approval-notice",
        );
      }
      return;
    }

    const turn = this.pendingTurns.get(sessionId);
    if (!turn) return;

    if (e.type === "text.delta") {
      const prev = turn.messages.get(e.messageId) ?? "";
      if (prev.length < REPLY_CAPTURE_CAP) {
        turn.messages.set(e.messageId, prev + e.text.slice(0, REPLY_CAPTURE_CAP - prev.length));
      }
      turn.lastMessageId = e.messageId;
      return;
    }

    if (e.type === "error") {
      this.pendingTurns.delete(sessionId);
      this.sendReply(
        turn.linkId,
        sessionId,
        {
          title: `${turn.botName} 执行出错`,
          markdown: `❌ 执行失败：${e.message.slice(0, 400)}`,
        },
        "error",
      );
      return;
    }

    if (e.type === "turn.done") {
      if (e.reason === "tool_use") return;
      if (e.reason === "interrupted") {
        this.pendingTurns.delete(sessionId);
        return;
      }

      const text =
        (turn.lastMessageId ? turn.messages.get(turn.lastMessageId) : undefined)?.trim() ||
        Array.from(turn.messages.values()).join("\n\n").trim();

      // Bots act as coordinators: dispatching a Worker or Peer Bot ends the first
      // turn immediately while the real work runs asynchronously. Keep tracking
      // this turn so the wakeup report is ALSO pushed back to DingTalk.
      const stillWaiting =
        hasActiveWorkersForParent(sessionId) ||
        hasActiveDelegationsForParent(sessionId) ||
        hasPendingWakeupsForSession(sessionId);

      if (stillWaiting) {
        turn.messages.clear();
        turn.lastMessageId = null;
        if (text) {
          this.sendReply(
            turn.linkId,
            sessionId,
            { title: `${turn.botName}（处理中）`, markdown: text },
            "progress",
          );
        }
        log.info(
          `dingtalk-stream: holding pending reply for session=${sessionId} (waiting for worker/delegation wakeup)`,
        );
        return;
      }

      this.pendingTurns.delete(sessionId);
      if (!text) return;
      this.sendReply(
        turn.linkId,
        sessionId,
        { title: turn.botName, markdown: text },
        "final",
      );
    }
  }
}

export const botChannelManager = new BotChannelManager();
