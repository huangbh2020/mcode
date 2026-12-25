/**
 * Extensible webhook sender registry, rate limiter, delivery log ring buffer,
 * and unified dispatcher for automations, session events, manual shares, AI
 * MCP calls, and plugin notifications.
 */
import type { Automation } from "@contracts/automation";
import type {
  WebhookChannel,
  WebhookChannelKind,
  WebhookChannelTestInput,
  WebhookDeliveryLogEntry,
  WebhookManualSendInput,
  WebhookManualSendResult,
  WebhookSendResult,
} from "@contracts/webhook";
import { log } from "@main/lib/logger.js";
import { uid } from "@main/utils.js";
import { dingtalkSender } from "./dingtalk.js";
import { feishuSender } from "./feishu.js";
import { wecomSender } from "./wecom.js";
import { genericSender } from "./generic.js";
import { redactWebhookUrl, summarizeWebhookPayload } from "./formatters.js";
import { getWebhookChannel, listWebhookChannels } from "./store.js";
import type {
  AgentMessageWebhookPayload,
  AutomationRunWebhookPayload,
  ManualShareWebhookPayload,
  PluginNotifyWebhookPayload,
  SessionBackgroundDoneWebhookPayload,
  SessionBlockingWebhookPayload,
  SessionErrorWebhookPayload,
  SessionTurnDoneWebhookPayload,
  WebhookPayload,
  WebhookSender,
  WebhookSenderMap,
} from "./types.js";

const senders: WebhookSenderMap = {
  dingtalk: dingtalkSender,
  feishu: feishuSender,
  wecom: wecomSender,
  generic: genericSender,
};

/* ── Per-channel sliding-window rate limiter ── */
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_PER_MIN: Record<WebhookChannelKind, number> = {
  dingtalk: 18, // DingTalk hard cap is 20/min
  feishu: 18,
  wecom: 18, // WeCom hard cap is 20/min
  generic: 60,
};
const channelSendTimestamps = new Map<string, number[]>();

function checkChannelRateLimit(channel: WebhookChannel): { allowed: true } | { allowed: false; retryAfterSec: number } {
  const now = Date.now();
  const cap = RATE_LIMIT_PER_MIN[channel.kind] ?? 20;
  const recent = (channelSendTimestamps.get(channel.id) ?? []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (recent.length >= cap) {
    channelSendTimestamps.set(channel.id, recent);
    const oldest = recent[0] ?? now;
    const retryAfterSec = Math.max(1, Math.ceil((RATE_WINDOW_MS - (now - oldest)) / 1000));
    return { allowed: false, retryAfterSec };
  }
  recent.push(now);
  channelSendTimestamps.set(channel.id, recent);
  return { allowed: true };
}

/* ── Delivery log ring buffer (newest first, max 50) ── */
const MAX_DELIVERY_LOGS = 50;
const deliveryLogs: WebhookDeliveryLogEntry[] = [];

function recordDeliveryLog(
  channel: WebhookChannel,
  payload: WebhookPayload,
  res: WebhookSendResult,
): void {
  deliveryLogs.unshift({
    id: uid("whlog_"),
    channelId: channel.id,
    channelName: channel.name,
    channelKind: channel.kind,
    event: payload.event,
    summary: summarizeWebhookPayload(payload).slice(0, 140),
    ok: res.ok,
    ...(res.error ? { error: res.error.slice(0, 300) } : {}),
    ...(typeof res.latencyMs === "number" ? { latencyMs: res.latencyMs } : {}),
    sentAt: Date.now(),
  });
  if (deliveryLogs.length > MAX_DELIVERY_LOGS) {
    deliveryLogs.length = MAX_DELIVERY_LOGS;
  }
}

/** Return recent webhook delivery logs (newest first). */
export function listWebhookDeliveryLogs(): WebhookDeliveryLogEntry[] {
  return [...deliveryLogs];
}

/** Register or override a sender implementation for a channel kind. */
export function registerWebhookSender<K extends WebhookChannelKind>(
  kind: K,
  sender: WebhookSender<Extract<WebhookChannel, { kind: K }>>,
): void {
  (senders as Record<WebhookChannelKind, WebhookSender<WebhookChannel> | undefined>)[kind] =
    sender as WebhookSender<WebhookChannel>;
}

function isRetryableError(error: string | undefined): boolean {
  if (!error) return false;
  return (
    /HTTP 5\d\d/.test(error) ||
    /HTTP 429/.test(error) ||
    /timeout|aborted|ECONNRESET|ETIMEDOUT|fetch failed|network/i.test(error)
  );
}

/** Dispatch a normalized payload to a single webhook channel with rate limiting,
 *  single transient retry, and delivery log recording. */
export async function sendToWebhookChannel(
  channel: WebhookChannel,
  payload: WebhookPayload,
  options?: { skipRateLimit?: boolean; skipLog?: boolean },
): Promise<WebhookSendResult> {
  const sender = senders[channel.kind] as WebhookSender<WebhookChannel> | undefined;
  if (!sender) {
    return { ok: false, error: `Unsupported webhook channel kind: ${channel.kind}` };
  }

  if (!options?.skipRateLimit && payload.event !== "test") {
    const rl = checkChannelRateLimit(channel);
    if (!rl.allowed) {
      const res: WebhookSendResult = {
        ok: false,
        error: `Rate limited (${channel.kind}, retry in ${rl.retryAfterSec}s)`,
      };
      if (!options?.skipLog) recordDeliveryLog(channel, payload, res);
      return res;
    }
  }

  let res = await sender.send(channel, payload);
  if (!res.ok && payload.event !== "test" && isRetryableError(res.error)) {
    await new Promise((r) => setTimeout(r, 800));
    res = await sender.send(channel, payload);
  }

  if (!options?.skipLog) {
    recordDeliveryLog(channel, payload, res);
  }
  return res;
}

/** Resolve enabled channels matching optional `channelIds` (empty = all enabled). */
export function resolveEnabledWebhookChannels(channelIds?: string[]): WebhookChannel[] {
  const allEnabled = listWebhookChannels().filter((c) => c.enabled);
  if (allEnabled.length === 0) return [];
  if (!channelIds || channelIds.length === 0) return allEnabled;
  const wanted = new Set(channelIds);
  return allEnabled.filter((c) => wanted.has(c.id));
}

/** Build an ephemeral unsaved channel from a draft test payload. */
function draftChannelFromTestInput(
  input: Exclude<WebhookChannelTestInput, { id: string }>,
): WebhookChannel {
  const now = Date.now();
  const base = {
    id: "draft_test",
    name: input.name || input.kind,
    enabled: true,
    allowAiAutoSend: false,
    createdAt: now,
    updatedAt: now,
  };
  switch (input.kind) {
    case "dingtalk":
      return { ...base, kind: "dingtalk", config: input.config };
    case "feishu":
      return { ...base, kind: "feishu", config: input.config };
    case "wecom":
      return { ...base, kind: "wecom", config: input.config };
    case "generic":
      return { ...base, kind: "generic", config: input.config };
  }
}

/** Send a test message to either a saved channel (by `id`) or an unsaved form draft. */
export async function testWebhookChannel(
  input: WebhookChannelTestInput,
): Promise<WebhookSendResult> {
  let channel: WebhookChannel;
  if ("id" in input) {
    const found = getWebhookChannel(input.id);
    if (!found) {
      return { ok: false, error: `Webhook channel not found: ${input.id}` };
    }
    channel = found;
  } else {
    channel = draftChannelFromTestInput(input);
  }

  const res = await sendToWebhookChannel(
    channel,
    {
      event: "test",
      channelName: channel.name,
      sentAt: Date.now(),
    },
    { skipRateLimit: true },
  );
  const redacted = redactWebhookUrl(channel.config.url);
  if (res.ok) {
    log.info(`webhook test ok: ${channel.kind} "${channel.name}" (${redacted}, ${res.latencyMs ?? 0}ms)`);
  } else {
    log.warn(`webhook test failed: ${channel.kind} "${channel.name}" (${redacted}): ${res.error}`);
  }
  return res;
}

/** Broadcast any payload to matching enabled channels and return per-channel results. */
export async function dispatchWebhookPayload(
  payload: WebhookPayload,
  channelIds?: string[],
): Promise<WebhookManualSendResult> {
  const targets = resolveEnabledWebhookChannels(channelIds);
  if (targets.length === 0) {
    return { sent: 0, failed: 0, results: [] };
  }

  const settled = await Promise.all(
    targets.map(async (channel) => {
      try {
        const res = await sendToWebhookChannel(channel, payload);
        const redacted = redactWebhookUrl(channel.config.url);
        if (res.ok) {
          log.info(
            `webhook sent: event=${payload.event} channel="${channel.name}" (${channel.kind}, ${redacted}, ${res.latencyMs ?? 0}ms)`,
          );
        } else {
          log.warn(
            `webhook failed: event=${payload.event} channel="${channel.name}" (${channel.kind}, ${redacted}): ${res.error}`,
          );
        }
        return {
          channelId: channel.id,
          channelName: channel.name,
          channelKind: channel.kind,
          ok: res.ok,
          error: res.error,
          latencyMs: res.latencyMs,
        };
      } catch (err) {
        const error = (err as Error).message || "Unexpected webhook error";
        log.warn(`webhook threw: event=${payload.event} channel="${channel.name}" (${channel.kind}): ${error}`);
        return {
          channelId: channel.id,
          channelName: channel.name,
          channelKind: channel.kind,
          ok: false,
          error,
        };
      }
    }),
  );

  const sent = settled.filter((r) => r.ok).length;
  return {
    sent,
    failed: settled.length - sent,
    results: settled,
  };
}

/** Fire-and-forget webhook notification when a scheduled task run reaches a terminal state. */
export async function dispatchAutomationWebhook(
  task: Automation,
  run: Omit<AutomationRunWebhookPayload, "event" | "automationId" | "taskTitle">,
): Promise<void> {
  const cfg = task.webhookConfig;
  if (!cfg || !cfg.enabled) return;

  if (cfg.onStatus === "success" && run.status !== "success") return;
  if (cfg.onStatus === "failure" && run.status !== "failed") return;

  const payload: AutomationRunWebhookPayload = {
    event: "automation_run",
    automationId: task.id,
    taskTitle: task.title,
    ...run,
  };
  await dispatchWebhookPayload(payload, cfg.channelIds);
}

/** Fire-and-forget session notification webhook. */
export async function dispatchSessionWebhook(
  payload:
    | SessionBlockingWebhookPayload
    | SessionTurnDoneWebhookPayload
    | SessionErrorWebhookPayload
    | SessionBackgroundDoneWebhookPayload,
  channelIds?: string[],
): Promise<void> {
  await dispatchWebhookPayload(payload, channelIds);
}

/** Manual one-click share from chat UI. */
export async function dispatchManualShareWebhook(
  input: WebhookManualSendInput,
): Promise<WebhookManualSendResult> {
  const payload: ManualShareWebhookPayload = {
    event: "manual_share",
    title: input.title,
    markdown: input.markdown,
    sessionTitle: input.sessionTitle,
    projectName: input.projectName,
    sentAt: Date.now(),
  };
  return dispatchWebhookPayload(payload, input.channelIds);
}

/** Agent-initiated webhook push (via built-in `mcode-notify` MCP tool). */
export async function dispatchAgentWebhook(input: {
  channelIds?: string[];
  title: string;
  markdown: string;
  atAll?: boolean;
}): Promise<WebhookManualSendResult> {
  const payload: AgentMessageWebhookPayload = {
    event: "agent_message",
    title: input.title,
    markdown: input.markdown,
    atAll: input.atAll,
    sentAt: Date.now(),
  };
  return dispatchWebhookPayload(payload, input.channelIds);
}

/** Plugin-initiated webhook push (via `pluginApp` Host API `notifications.sendWebhook`). */
export async function dispatchPluginWebhook(input: {
  pluginKey: string;
  pluginName: string;
  channelIds?: string[];
  title: string;
  markdown: string;
}): Promise<WebhookManualSendResult> {
  const payload: PluginNotifyWebhookPayload = {
    event: "plugin_notify",
    pluginKey: input.pluginKey,
    pluginName: input.pluginName,
    title: input.title,
    markdown: input.markdown,
    sentAt: Date.now(),
  };
  return dispatchWebhookPayload(payload, input.channelIds);
}
