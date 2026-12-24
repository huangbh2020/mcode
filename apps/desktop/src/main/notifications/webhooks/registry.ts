/**
 * Extensible webhook sender registry & automation dispatcher.
 *
 * To add a new provider (e.g. Feishu, WeCom, Slack, generic HTTP):
 *  - Implement `WebhookSender<NewChannel>` in its own file.
 *  - Register it in `senders` below.
 *  - The automation scheduler and IPC layer pick it up automatically.
 */
import type { Automation } from "@contracts/automation";
import type {
  WebhookChannel,
  WebhookChannelKind,
  WebhookChannelTestInput,
  WebhookSendResult,
} from "@contracts/webhook";
import { log } from "@main/lib/logger.js";
import { dingtalkSender, redactWebhookUrl } from "./dingtalk.js";
import { getWebhookChannel, listWebhookChannels } from "./store.js";
import type {
  AutomationRunWebhookPayload,
  WebhookPayload,
  WebhookSender,
  WebhookSenderMap,
} from "./types.js";

const senders: WebhookSenderMap = {
  dingtalk: dingtalkSender,
};

/** Register or override a sender implementation for a channel kind. */
export function registerWebhookSender<K extends WebhookChannelKind>(
  kind: K,
  sender: WebhookSender<Extract<WebhookChannel, { kind: K }>>,
): void {
  senders[kind] = sender;
}

/** Dispatch a normalized payload to a single webhook channel. */
export async function sendToWebhookChannel(
  channel: WebhookChannel,
  payload: WebhookPayload,
): Promise<WebhookSendResult> {
  const sender = senders[channel.kind] as WebhookSender<WebhookChannel> | undefined;
  if (!sender) {
    return { ok: false, error: `Unsupported webhook channel kind: ${channel.kind}` };
  }
  return sender.send(channel, payload);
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
    const now = Date.now();
    channel = {
      id: "draft_test",
      name: input.name || "DingTalk",
      kind: input.kind,
      enabled: true,
      config: input.config,
      createdAt: now,
      updatedAt: now,
    };
  }

  const res = await sendToWebhookChannel(channel, {
    event: "test",
    channelName: channel.name,
    sentAt: Date.now(),
  });
  const redacted = channel.kind === "dingtalk" ? redactWebhookUrl(channel.config.url) : channel.kind;
  if (res.ok) {
    log.info(`webhook test ok: ${channel.kind} "${channel.name}" (${redacted}, ${res.latencyMs ?? 0}ms)`);
  } else {
    log.warn(`webhook test failed: ${channel.kind} "${channel.name}" (${redacted}): ${res.error}`);
  }
  return res;
}

/** Resolve which enabled global channels should receive notifications for `task`. */
function resolveTargetChannels(task: Automation): WebhookChannel[] {
  const cfg = task.webhookConfig;
  if (!cfg || !cfg.enabled) return [];

  const allEnabled = listWebhookChannels().filter((c) => c.enabled);
  if (allEnabled.length === 0) return [];

  if (!cfg.channelIds || cfg.channelIds.length === 0) {
    return allEnabled;
  }
  const wanted = new Set(cfg.channelIds);
  return allEnabled.filter((c) => wanted.has(c.id));
}

/** Fire-and-forget webhook notification when a scheduled task run reaches a
 *  terminal state. Respects the task's `enabled`, `onStatus`, and `channelIds`
 *  settings. Never throws — errors are logged cleanly without secrets. */
export async function dispatchAutomationWebhook(
  task: Automation,
  run: Omit<AutomationRunWebhookPayload, "event" | "automationId" | "taskTitle">,
): Promise<void> {
  const cfg = task.webhookConfig;
  if (!cfg || !cfg.enabled) return;

  if (cfg.onStatus === "success" && run.status !== "success") return;
  if (cfg.onStatus === "failure" && run.status !== "failed") return;

  const targets = resolveTargetChannels(task);
  if (targets.length === 0) {
    log.info(`webhook skipped for automation ${task.id} (${task.title}): no enabled matching channels`);
    return;
  }

  const payload: AutomationRunWebhookPayload = {
    event: "automation_run",
    automationId: task.id,
    taskTitle: task.title,
    ...run,
  };

  await Promise.allSettled(
    targets.map(async (channel) => {
      try {
        const res = await sendToWebhookChannel(channel, payload);
        const redacted =
          channel.kind === "dingtalk" ? redactWebhookUrl(channel.config.url) : channel.kind;
        if (res.ok) {
          log.info(
            `webhook sent: automation=${task.id} channel="${channel.name}" (${channel.kind}, ${redacted}, ${res.latencyMs ?? 0}ms)`,
          );
        } else {
          log.warn(
            `webhook failed: automation=${task.id} channel="${channel.name}" (${channel.kind}, ${redacted}): ${res.error}`,
          );
        }
      } catch (err) {
        log.warn(
          `webhook threw: automation=${task.id} channel="${channel.name}" (${channel.kind}): ${(err as Error).message}`,
        );
      }
    }),
  );
}
